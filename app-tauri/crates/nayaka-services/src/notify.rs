//! System notifications: for which events, and what they say.

use std::collections::HashMap;

use nayaka_data::util::{cut16, len16, squeeze, text, trim};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub title: String,
    pub body: String,
}

/// Shown once, when the window is closed for the first time while the app keeps running.
pub fn tray_hint() -> Notice {
    Notice {
        title: "Nayaka is still running in the tray".into(),
        body: "Agents keep working and you will be notified when something finishes. Right-click the tray icon to quit.".into(),
    }
}

pub fn working(n: usize) -> String {
    match n {
        0 => "No agents working".into(),
        1 => "1 agent working".into(),
        n => format!("{n} agents working"),
    }
}

fn clip(s: &str) -> String {
    let t = squeeze(s, " ");
    let t = trim(&t);
    if len16(t) > 120 { format!("{}…", cut16(t, 119)) } else { t.into() }
}

/// The notification for an event of a session, or None when it needs none.
pub fn notice_for(event: &Value, who: &str) -> Option<Notice> {
    let own = |k: &str| text(event, k).unwrap_or_default();
    let say = |what: &str, body: String| Some(Notice { title: format!("{who} {what}"), body });
    match own("kind") {
        "turn_end" => match own("stopReason") {
            "cancelled" => None,
            "end_turn" => say("is done", "The answer is ready. Click to open the session.".into()),
            why => say("stopped", format!("The turn stopped ({why}). Click to open the session.")),
        },
        "permission" => say("needs permission", clip(own("title"))),
        "auth" => say("needs to sign in", "The agent needs to sign in before it can be used.".into()),
        // Small problems stay in the session; only a prompt that failed is worth a notification.
        "notice" if own("level") == "error" => {
            let why = ["Prompt gagal", "Prompt failed"].iter().find_map(|p| own("text").strip_prefix(p))?;
            say("ran into a problem", clip(why.strip_prefix(':').unwrap_or(own("text"))))
        }
        "state" if own("state") == "error" => {
            let body = match own("detail") {
                "" => "The session stopped because of an error. Click to see the details.".into(),
                why => clip(why),
            };
            say("ran into a problem", body)
        }
        _ => None,
    }
}

/// Holds back repeated notifications, for example when several members of a group finish together.
pub struct Throttle {
    gap_ms: u64,
    last: HashMap<String, u64>,
}

impl Throttle {
    pub fn new(gap_ms: u64) -> Self {
        Throttle { gap_ms, last: HashMap::new() }
    }
    pub fn allow(&mut self, key: &str, now: u64) -> bool {
        let gap = self.gap_ms;
        self.last.retain(|_, at| now.saturating_sub(*at) < gap);
        if self.last.contains_key(key) {
            return false;
        }
        self.last.insert(key.into(), now);
        true
    }
}
