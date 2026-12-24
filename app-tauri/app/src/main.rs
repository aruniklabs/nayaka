// No console window on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod channels;
mod notices;
mod old_view;
mod preview;
mod tray;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use nayaka_agents::command::{Platform, login_shell_path};
use nayaka_data::migrate::{Report, migrate};
use nayaka_data::settings::Settings;
use nayaka_data::util::lock;
use nayaka_services::{NayakaServices, cli, control};
use serde_json::{Value, json};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{Color, NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{AppHandle, DragDropEvent, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

const ID: &str = "id.aruniklabs.nayaka";
/// The folder of the Electron version, next to ours. It is only read.
const OLD_FOLDER: &str = "Nayaka";
/// How long agents get to stop before the app closes anyway.
const GOODBYE: Duration = Duration::from_secs(15);

pub struct App {
    pub services: NayakaServices,
    pub data_dir: PathBuf,
    /// The session the user is looking at.
    pub active: Mutex<Option<String>>,
    pub notices: mpsc::Sender<notices::Job>,
    pub tray: tray::Tray,
    pub picking: AtomicBool,
    /// The page can receive events, and the background services run.
    ready: AtomicBool,
    hidden: bool,
    /// Told once the window is there.
    welcome: Mutex<Option<Report>>,
    saved: AtomicBool,
}

impl App {
    pub fn settings(&self) -> Settings {
        Settings::read(&self.data_dir)
    }
}

fn data_dir() -> PathBuf {
    dirs::config_dir().unwrap_or_default().join(ID)
}

pub fn send(app: &AppHandle, channel: &str, value: Value) {
    use tauri::Emitter;
    let _ = app.emit_to(tauri::EventTarget::webview_window("main"), "nayaka", json!([channel, value]));
}

pub fn show(app: &AppHandle, session: Option<&str>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        if let Some(key) = session {
            send(app, "mao:focusSession", key.into());
        }
    }
}

/// Called by the page when it is loaded, or by the clock when that takes too long.
pub fn ready(app: &AppHandle) {
    let state = app.state::<App>();
    if state.ready.swap(true, SeqCst) {
        return;
    }
    // Without a tray a hidden window could not be opened again.
    if !(state.hidden && state.tray.set(app, state.settings().tray)) {
        show(app, None);
    }
    let welcome = lock(&state.welcome).take();
    if let (Some(r), Some(w)) = (welcome, app.get_webview_window("main")) {
        tell_moved(&w, &r);
    }
    state.services.start();
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--delegate-mcp") => return nayaka_agents::delegate_mcp::run(),
        Some(c) if cli::COMMANDS.contains(&c) => {
            let done = cli::run(&args, &control::info_file(&data_dir()), &std::env::current_dir().unwrap_or_default());
            if !done.out.is_empty() {
                println!("{}", done.out);
            }
            if !done.error.is_empty() {
                eprintln!("{}", done.error);
            }
            std::process::exit(done.code);
        }
        _ => {}
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app, None)))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![channels::call]);
    #[cfg(any(windows, target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--login"])));
    let app = builder
        .setup(move |app| {
            if let Err(e) = start(app.handle(), &args) {
                app.dialog().message(e).title("Nayaka cannot open").kind(MessageDialogKind::Error).blocking_show();
                std::process::exit(1);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the window system did not start");
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            let Some(state) = app.try_state::<App>().filter(|s| !s.saved.load(SeqCst)) else { return };
            api.prevent_exit();
            if state.saved.swap(true, SeqCst) {
                return;
            }
            let (app, services) = (app.clone(), state.services.clone());
            state.tray.set(&app, false);
            tauri::async_runtime::spawn(async move {
                let _ = tokio::time::timeout(GOODBYE, services.shutdown()).await;
                app.exit(0);
            });
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show(app, None),
        _ => {}
    });
}

fn start(app: &AppHandle, args: &[String]) -> Result<(), String> {
    let dir = data_dir();
    let mut options = nayaka_agents::Options::default();
    // Before anything writes to the new folder, or that would count as newer than the old data.
    let old = dir.with_file_name(OLD_FOLDER);
    let moved = migrate(&old, &dir, &*options.secrets).map_err(|e| format!("Your data from the earlier Nayaka could not be copied. {e}"))?;
    let view = if moved.is_some() { old_view::read(&old).unwrap_or_default() } else { vec![] };

    let path = login_shell_path(&options.env, Platform::HERE, Duration::from_secs(5));
    if let Some(path) = tauri::async_runtime::block_on(path) {
        options.env.insert("PATH".into(), path);
    }

    let (notices, jobs) = mpsc::channel();
    let (me, tell) = (app.clone(), notices.clone());
    let emit = Arc::new(move |channel: &str, v: Value| match channel {
        "nayaka:open-pdf" => preview::open_pdf(&me, &v),
        _ => {
            if channel == "mao:event" && notices::matters(&v["event"]) {
                let _ = tell.send(notices::Job::Event(v.clone()));
            }
            send(&me, channel, v);
        }
    });
    let services = NayakaServices::with(dir.clone(), emit, options, nayaka_services::voice::GEMINI_URL);
    let settings = Settings::read(&dir);
    let hidden = settings.tray && args.iter().any(|a| a == "--hidden" || a == "--login" && settings.start_hidden);
    let wants_tray = settings.tray;
    app.manage(App {
        services,
        data_dir: dir,
        active: Mutex::default(),
        notices,
        tray: tray::Tray::default(),
        picking: AtomicBool::new(false),
        ready: AtomicBool::new(false),
        hidden: hidden && moved.is_none(),
        welcome: Mutex::new(moved),
        saved: AtomicBool::new(false),
    });
    notices::run(app.clone(), jobs);
    app.state::<App>().tray.set(app, wants_tray);
    window(app, &view).map_err(|e| e.to_string())?;

    let me = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        ready(&me);
    });
    #[cfg(unix)]
    for kind in [tokio::signal::unix::SignalKind::terminate(), tokio::signal::unix::SignalKind::interrupt()] {
        let me = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Ok(mut s) = tokio::signal::unix::signal(kind) {
                s.recv().await;
                me.exit(0);
            }
        });
    }
    Ok(())
}

fn own_page(url: &Url) -> bool {
    let own = if cfg!(windows) { ("http", "tauri.localhost") } else { ("tauri", "localhost") };
    (url.scheme(), url.host_str().unwrap_or_default()) == own
}

/// `view`: choices of the earlier version, such as the theme, for the first start.
fn window(app: &AppHandle, view: &[(String, String)]) -> tauri::Result<WebviewWindow> {
    let w = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Nayaka")
        .inner_size(1200.0, 800.0)
        .min_inner_size(820.0, 560.0)
        .background_color(Color(0x16, 0x1a, 0x24, 0xff))
        .visible(false)
        // Schedules and webhooks go on while the window is hidden.
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .initialization_script(old_view::script(view))
        .on_navigation(own_page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone => PermissionResponse::Allow,
            _ => PermissionResponse::Deny,
        })
        .build()?;
    #[cfg(target_os = "linux")]
    w.with_webview(|v| {
        use webkit2gtk::{SettingsExt, WebViewExt};
        if let Some(s) = WebViewExt::settings(&v.inner()) {
            // The microphone, for voice input.
            s.set_enable_media_stream(true);
        }
    })?;
    let me = w.clone();
    w.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            closing(&me);
        }
        WindowEvent::DragDrop(d) => drag(&me, d),
        _ => {}
    });
    Ok(w)
}

/// Closing the window only hides it when the tray can bring it back; agents go on working.
fn closing(w: &WebviewWindow) {
    let app = w.app_handle();
    let state = app.state::<App>();
    let tray = state.settings().tray && state.tray.set(app, true);
    if !(tray || cfg!(target_os = "macos")) || w.hide().is_err() {
        return app.exit(0);
    }
    if tray {
        let _ = state.notices.send(notices::Job::TrayHint);
    }
}

/// Positions are sent as a part of the window, so the page needs to know neither the scale nor the zoom.
fn drag(w: &WebviewWindow, event: &DragDropEvent) {
    let (kind, at, paths) = match event {
        DragDropEvent::Enter { position, paths } => ("over", *position, &paths[..]),
        DragDropEvent::Over { position } => ("over", *position, &[][..]),
        DragDropEvent::Drop { position, paths } => ("drop", *position, &paths[..]),
        _ => ("leave", Default::default(), &[][..]),
    };
    let Ok(size) = w.inner_size() else { return };
    // GTK reports the pointer in units of the page, not in pixels.
    let scale = if cfg!(target_os = "linux") { w.scale_factor().unwrap_or(1.0) } else { 1.0 };
    let part = |v: f64, whole: u32| v * scale / f64::from(whole.max(1));
    send(w.app_handle(), "nayaka:drag", json!({ "type": kind, "x": part(at.x, size.width), "y": part(at.y, size.height), "paths": paths }));
}

fn tell_moved(w: &WebviewWindow, r: &Report) {
    let again = if r.again.is_empty() { String::new() } else { format!("\n\nPlease do these again:\n• {}", r.again.join("\n• ")) };
    let text = format!("Your data from the earlier Nayaka was copied ({} in the session list). The old data was not changed.{again}", r.sessions);
    w.dialog().message(text).title("Welcome to the new Nayaka").parent(w).show(|_| {});
}
