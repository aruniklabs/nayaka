//! The icon in the system tray.

use std::sync::Mutex;

use nayaka_data::util::lock;
use nayaka_services::notify::working;
use tauri::AppHandle;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

const ID: &str = "nayaka";

#[derive(Default)]
pub struct Tray {
    /// The line with the number of agents at work; there while the tray is.
    working: Mutex<Option<MenuItem<tauri::Wry>>>,
}

impl Tray {
    /// Adds or removes the icon. True when the user can see it.
    pub fn set(&self, app: &AppHandle, on: bool) -> bool {
        if !on || !can_show() {
            *lock(&self.working) = None;
            app.remove_tray_by_id(ID);
            return false;
        }
        let mut working = lock(&self.working);
        if working.is_none() {
            *working = build(app).inspect_err(|e| eprintln!("No tray icon: {e}")).ok();
        }
        working.is_some()
    }

    pub fn count(&self, app: &AppHandle, n: usize) {
        let item = lock(&self.working).clone();
        if let Some(item) = item {
            let _ = item.set_text(working(n));
            if let Some(t) = app.tray_by_id(ID) {
                let _ = t.set_tooltip(Some(format!("Nayaka · {}", working(n))));
            }
        }
    }
}

fn build(app: &AppHandle) -> tauri::Result<MenuItem<tauri::Wry>> {
    let open = MenuItem::with_id(app, "open", "Open Nayaka", true, None::<&str>)?;
    let count = MenuItem::with_id(app, "working", working(0), false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &count, &PredefinedMenuItem::separator(app)?, &quit])?;
    let icon = app.default_window_icon().cloned().ok_or(tauri::Error::InvalidIcon(std::io::Error::other("no icon")))?;
    TrayIconBuilder::with_id(ID)
        .icon(icon)
        .menu(&menu)
        .tooltip(format!("Nayaka · {}", working(0)))
        // On macOS a click opens the menu; a window that comes up as well would close it.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, e| match e.id().as_ref() {
            "open" => crate::show(app, None),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|t, e| {
            if let (false, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }) = (cfg!(target_os = "macos"), e) {
                crate::show(t.app_handle(), None);
            }
        })
        .build(app)?;
    Ok(count)
}

/// On some Linux desktops an icon can be made but nothing shows it.
#[cfg(target_os = "linux")]
fn can_show() -> bool {
    use gio::prelude::ToVariant;
    const WATCHER: &str = "org.kde.StatusNotifierWatcher";
    let ask = || {
        let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()?;
        let args = (WATCHER, "IsStatusNotifierHostRegistered").to_variant();
        let flags = gio::DBusCallFlags::NO_AUTO_START;
        let reply = bus.call_sync(Some(WATCHER), "/StatusNotifierWatcher", "org.freedesktop.DBus.Properties", "Get", Some(&args), None, flags, 250, gio::Cancellable::NONE);
        reply.ok()?.get::<(gio::glib::Variant,)>()?.0.get::<bool>()
    };
    ask() == Some(true)
}

#[cfg(not(target_os = "linux"))]
fn can_show() -> bool {
    true
}
