//! Notifications and the number of agents at work. One thread does both, so an event never waits for the desktop.

use std::collections::HashSet;
use std::sync::mpsc::Receiver;
use std::thread;

use nayaka_data::util::{cut16, lock, now_ms, text};
use nayaka_services::notify::{Notice, Throttle, notice_for, tray_hint};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::App;

pub enum Job {
    /// `{ sessionKey, event, speaker? }`
    Event(Value),
    /// A session is gone.
    Closed,
    /// The window was hidden: says once where it went.
    TrayHint,
}

/// Most events are pieces of an answer and need nothing here.
pub fn matters(event: &Value) -> bool {
    matches!(event["kind"].as_str(), Some("turn_start" | "turn_end" | "permission" | "auth" | "state" | "notice"))
}

pub fn run(app: AppHandle, jobs: Receiver<Job>) {
    thread::spawn(move || {
        let mut working = HashSet::new();
        let mut throttle = Throttle::new(3000);
        for job in jobs {
            let state = app.state::<App>();
            match job {
                Job::Event(v) => {
                    track(&mut working, &v);
                    tell(&app, &v, &mut throttle);
                }
                Job::Closed => {}
                Job::TrayHint => {
                    let mut s = state.settings();
                    if !s.tray_hint_shown {
                        s.tray_hint_shown = true;
                        let _ = s.write(&state.data_dir);
                        notify(&app, tray_hint(), None);
                    }
                }
            }
            working.retain(|(key, _): &(String, String)| state.services.agents().session(key).is_some());
            state.tray.count(&app, working.len());
        }
    });
}

fn track(working: &mut HashSet<(String, String)>, v: &Value) {
    let own = |v: &Value, k: &str| text(v, k).unwrap_or_default().to_owned();
    let id = (own(v, "sessionKey"), own(v, "speaker"));
    match (own(&v["event"], "kind").as_str(), own(&v["event"], "state").as_str()) {
        ("turn_start", _) => drop(working.insert(id)),
        ("turn_end", _) | ("state", "ready" | "error" | "closed") => drop(working.remove(&id)),
        _ => {}
    }
}

/// Tells about an event when the user is not looking at that session.
fn tell(app: &AppHandle, v: &Value, throttle: &mut Throttle) {
    let state = app.state::<App>();
    let settings = state.settings();
    let key = text(v, "sessionKey").unwrap_or_default();
    let seen = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if !settings.notify || seen && (!settings.notify_others || lock(&state.active).as_deref() == Some(key)) {
        return;
    }
    let Some(s) = state.services.agents().session(key).filter(|s| !s.terminal) else { return };
    let speaker = text(v, "speaker").unwrap_or_default();
    let who = if speaker.is_empty() { &s.agent } else { speaker };
    let Some(mut n) = notice_for(&v["event"], who) else { return };
    if !throttle.allow(&format!("{key}:{speaker}:{}", v["event"]["kind"]), now_ms()) {
        return;
    }
    if s.title != s.agent {
        n.body = format!("{} · {}", cut16(&s.title, 60), n.body);
    }
    notify(app, n, Some(key.into()));
}

/// Shows a notification; a click opens the session.
#[cfg(target_os = "linux")]
fn notify(app: &AppHandle, n: Notice, session: Option<String>) {
    let mut shown = notify_rust::Notification::new();
    shown.appname("Nayaka").summary(&n.title).body(&n.body);
    shown.icon("nayaka").action("default", "Open").hint(notify_rust::Hint::DesktopEntry("nayaka".into()));
    let app = app.clone();
    // Waits until the notification is gone.
    thread::spawn(move || {
        if let Ok(shown) = shown.show() {
            shown.wait_for_action(|action| {
                if action == "default" {
                    crate::show(&app, session.as_deref());
                }
            });
        }
    });
}

/// Shows a notification; a click opens the session.
/// Windows finds the name and icon through the Start menu entry, which the installer marks with the same ID.
#[cfg(windows)]
fn notify(app: &AppHandle, n: Notice, session: Option<String>) {
    let app = app.clone();
    let clicked = move |_| {
        crate::show(&app, session.as_deref());
        Ok(())
    };
    let _ = tauri_winrt_notification::Toast::new(crate::ID).title(&n.title).text1(&n.body).on_activated(clicked).show();
}

/// Shows a notification; a click opens the session.
#[cfg(target_os = "macos")]
fn notify(app: &AppHandle, n: Notice, session: Option<String>) {
    let me = app.clone();
    let _ = app.run_on_main_thread(move || macos::show(&me, &n, session.as_deref()));
}

/// The older notification center: the newer UserNotifications framework is made for apps with a developer signature.
#[cfg(target_os = "macos")]
#[allow(deprecated)]
mod macos {
    use std::cell::OnceCell;

    use nayaka_services::notify::Notice;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
    use objc2_foundation::{NSDictionary, NSString, NSUserNotification, NSUserNotificationCenter, NSUserNotificationCenterDelegate, ns_string};
    use tauri::AppHandle;

    thread_local! {
        /// The center does not keep its delegate alive.
        static CLICKS: OnceCell<Retained<Clicks>> = const { OnceCell::new() };
    }

    define_class!(
        // SAFETY: NSObject has no rules for subclasses, and Clicks does not implement Drop.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = AppHandle]
        struct Clicks;

        // SAFETY: NSObjectProtocol has no rules.
        unsafe impl NSObjectProtocol for Clicks {}

        // SAFETY: the methods have the types of the protocol.
        unsafe impl NSUserNotificationCenterDelegate for Clicks {
            #[unsafe(method(userNotificationCenter:didActivateNotification:))]
            fn clicked(&self, center: &NSUserNotificationCenter, n: &NSUserNotification) {
                let session = n.userInfo().and_then(|i| i.objectForKey(ns_string!("session")));
                let session = session.and_then(|s| s.downcast::<NSString>().ok()).map(|s| s.to_string());
                center.removeDeliveredNotification(n);
                crate::show(self.ivars(), session.as_deref());
            }

            /// Otherwise macOS hides a notification about another session while Nayaka is in front.
            #[unsafe(method(userNotificationCenter:shouldPresentNotification:))]
            fn present(&self, _: &NSUserNotificationCenter, _: &NSUserNotification) -> bool {
                true
            }
        }
    );

    impl Clicks {
        fn new(app: AppHandle, here: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(here).set_ivars(app);
            // SAFETY: `init` of NSObject takes nothing and returns the object.
            unsafe { msg_send![super(this), init] }
        }
    }

    pub fn show(app: &AppHandle, n: &Notice, session: Option<&str>) {
        let Some(here) = MainThreadMarker::new() else { return };
        // SAFETY: the types are right. There is no center when the program runs outside its .app.
        let center: Option<Retained<NSUserNotificationCenter>> = unsafe { msg_send![objc2::class!(NSUserNotificationCenter), defaultUserNotificationCenter] };
        let Some(center) = center else { return };
        let shown = NSUserNotification::new();
        shown.setTitle(Some(&NSString::from_str(&n.title)));
        shown.setInformativeText(Some(&NSString::from_str(&n.body)));
        if let Some(key) = session {
            let info = NSDictionary::<NSString, AnyObject>::from_slices(&[ns_string!("session")], &[NSString::from_str(key).as_ref()]);
            // SAFETY: a dictionary with only text can be saved, as the center requires.
            unsafe { shown.setUserInfo(Some(&info)) };
        }
        CLICKS.with(|c| {
            let clicks = c.get_or_init(|| Clicks::new(app.clone(), here));
            // SAFETY: CLICKS keeps the delegate alive as long as the main thread.
            unsafe { center.setDelegate(Some(ProtocolObject::from_ref(&**clicks))) };
        });
        center.deliverNotification(&shown);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn agents_at_work() {
        let mut w = HashSet::new();
        let mut on = |key: &str, who: &str, event: Value| {
            track(&mut w, &json!({ "sessionKey": key, "speaker": who, "event": event }));
            w.len()
        };
        assert_eq!(on("a", "Claude", json!({ "kind": "turn_start" })), 1);
        assert_eq!(on("a", "Codex", json!({ "kind": "turn_start" })), 2);
        assert_eq!(on("a", "Codex", json!({ "kind": "state", "state": "working" })), 2);
        assert_eq!(on("a", "Codex", json!({ "kind": "turn_end" })), 1);
        assert_eq!(on("b", "Claude", json!({ "kind": "turn_end" })), 1);
        assert_eq!(on("a", "Claude", json!({ "kind": "state", "state": "error" })), 0);
        assert!(matters(&json!({ "kind": "auth" })) && !matters(&json!({ "kind": "text" })));
    }
}
