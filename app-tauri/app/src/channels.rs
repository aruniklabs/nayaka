//! What the window asks for. Dialogs, windows and the system are answered here; everything else by the services.

use std::path::{Path, PathBuf};

use nayaka_data::attachments::{MAX_ATTACHMENTS, describe};
use nayaka_data::util::{Result, lock, make_dir};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};

use crate::{App, notices::Job, preview, sound};

#[tauri::command]
pub async fn call(app: AppHandle, channel: String, args: Vec<Value>) -> Result<Value> {
    let name = channel.strip_prefix("mao:").unwrap_or(&channel);
    if let Some(done) = window(&app, name, &args).await {
        return done;
    }
    let state = app.state::<App>();
    let done = state.services.call(name, &args).await.unwrap_or_else(|| Err(format!("Unknown request: {channel}")));
    match name {
        "setBackground" => {
            let on = state.settings().tray;
            state.tray.set(&app, on);
        }
        "closeSession" | "forgetSession" => drop(state.notices.send(Job::Closed)),
        _ => {}
    }
    done
}

/// None: not a request for the window.
async fn window(app: &AppHandle, name: &str, args: &[Value]) -> Option<Result<Value>> {
    let a = args.first().unwrap_or(&Value::Null);
    let state = app.state::<App>();
    Some(match name {
        "nayaka:ready" => {
            crate::ready(app);
            Ok(Value::Null)
        }
        "pickFolder" => match pick(app, None, FileDialogBuilder::blocking_pick_folder).await {
            Some(dir) => {
                state.services.agents().data().set_project(Some(dir.clone()));
                Ok(json!(dir))
            }
            None => Ok(Value::Null),
        },
        "pickAttachments" => {
            let files = pick(app, Some("Attach file"), |d| Some(d.blocking_pick_files()?.into_iter().filter_map(|f| f.into_path().ok()).collect::<Vec<_>>()));
            files.await.unwrap_or_default().iter().take(MAX_ATTACHMENTS).map(|f| describe(&f.to_string_lossy())).collect()
        }
        "pickAttachmentFolder" => match pick(app, Some("Attach folder"), FileDialogBuilder::blocking_pick_folder).await {
            Some(dir) => describe(&dir.to_string_lossy()),
            None => Ok(Value::Null),
        },
        "addSkill" => match pick(app, Some("Choose a skill folder (containing SKILL.md)"), FileDialogBuilder::blocking_pick_folder).await {
            Some(dir) => state.services.call(name, &[json!(dir)]).await?,
            None => Ok(Value::Null),
        },
        "importPick" => {
            let file = if a == "folder" {
                pick(app, Some("Choose a plugin or skill folder"), FileDialogBuilder::blocking_pick_folder).await
            } else {
                let only = |d: FileDialogBuilder<_>| d.add_filter("Plugin or skill (.zip, .skill, .plugin)", &["zip", "skill", "plugin"]).blocking_pick_file();
                pick(app, Some("Choose a plugin or skill file"), only).await
            };
            match file {
                Some(file) => state.services.call(name, &[a.clone(), json!(file)]).await?,
                None => Ok(Value::Null),
            }
        }
        "openSessionFolder" => match a.as_str().and_then(|key| state.services.agents().session(key)) {
            Some(s) => open_path(&s.agent_cwd),
            None => Err("Session not found.".into()),
        },
        "openLogsFolder" => {
            let dir = state.data_dir.join("logs");
            make_dir(&dir).and_then(|()| open_path(&dir))
        }
        "openExternal" => match a.as_str().and_then(|u| Url::parse(u).ok()).filter(|u| matches!(u.scheme(), "http" | "https")) {
            Some(url) => open::that_detached(url.as_str()).map(|()| Value::Null).map_err(|e| e.to_string()),
            None => Ok(Value::Null),
        },
        "openPreview" => preview::open(app, a).await.map(|()| Value::Null),
        "designPick" => preview::pick(app).await,
        "startRecording" | "recordingState" | "cancelRecording" | "finishRecording" | "playSound" | "loadReading" | "playReading" | "stopReading" => {
            hear_and_play(&state, name, a.as_str().unwrap_or_default().to_owned()).await
        }
        "setZoom" => {
            let zoom = a.as_f64().filter(|z| (0.8..=1.5).contains(z)).unwrap_or(1.0);
            app.get_webview_window("main").map_or(Ok(()), |w| w.set_zoom(zoom)).map(|()| Value::Null).map_err(|e| e.to_string())
        }
        "getLogin" => Ok(login(app)),
        "setLogin" => set_login(app, a),
        "appInfo" => Ok(info(&state.data_dir)),
        "setUiLang" => Ok(Value::Null),
        "setActiveSession" => {
            *lock(&state.active) = a.as_str().map(Into::into);
            Ok(Value::Null)
        }
        _ => return None,
    })
}

trait IntoPicked<T> {
    fn picked(self) -> Option<T>;
}
impl IntoPicked<PathBuf> for Option<FilePath> {
    fn picked(self) -> Option<PathBuf> {
        self?.into_path().ok()
    }
}
impl IntoPicked<Vec<PathBuf>> for Option<Vec<PathBuf>> {
    fn picked(self) -> Self {
        self
    }
}

/// The microphone and the speaker.
async fn hear_and_play(state: &App, name: &str, words: String) -> Result<Value> {
    match name {
        "startRecording" => {
            let mic = blocking(sound::Microphone::listen).await?;
            *lock(&state.microphone) = Some(mic);
        }
        "recordingState" => return lock(&state.microphone).as_ref().map_or(Ok(Value::Null), sound::Microphone::state),
        "cancelRecording" => *lock(&state.microphone) = None,
        // The text; null when the recording was too short to be meant.
        "finishRecording" => {
            let Some(mic) = lock(&state.microphone).take() else { return Ok(Value::Null) };
            return match blocking(move || Ok(mic.finish())).await? {
                None => Ok(Value::Null),
                Some(wav) if wav.is_empty() => Ok("".into()),
                Some(wav) => state.services.transcribe(wav).await.map(Value::from),
            };
        }
        "playSound" => blocking(move || sound::beep(&words)).await?,
        "loadReading" => state.speaker.load(state.services.speak(words).await?)?,
        // Answers when it is over. False: it was stopped.
        "playReading" => {
            let speaker = state.speaker.clone();
            return blocking(move || speaker.play()).await.map(Value::from);
        }
        _ => state.speaker.stop(),
    }
    Ok(Value::Null)
}

/// Work that waits for a device.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Shows a dialog over the main window. None when the user cancels.
async fn pick<T, D>(app: &AppHandle, title: Option<&str>, ask: impl FnOnce(FileDialogBuilder<tauri::Wry>) -> D + Send + 'static) -> Option<T>
where
    D: IntoPicked<T>,
    T: Send + 'static,
{
    let mut dialog = app.dialog().file().set_parent(&app.get_webview_window("main")?);
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    tauri::async_runtime::spawn_blocking(move || ask(dialog).picked()).await.ok()?
}

fn open_path(path: &Path) -> Result<Value> {
    open::that_detached(path).map(|()| Value::Null).map_err(|e| e.to_string())
}

fn info(data_dir: &Path) -> Value {
    let engine = if cfg!(target_os = "linux") { "WebKitGTK" } else if cfg!(windows) { "WebView2" } else { "WebKit" };
    // The names the Electron version shows.
    let system = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let cpu = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        cpu => cpu,
    };
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "tauri": tauri::VERSION,
        "webview": format!("{engine} {}", tauri::webview_version().unwrap_or_default()),
        "platform": format!("{system} {cpu}"),
        "dataDir": data_dir,
        "changelog": include_str!("../../../app-v3/CHANGELOG.md"),
    })
}

/// Opening the app with the computer. On Linux the desktop does this.
#[cfg(not(any(windows, target_os = "macos")))]
fn login(app: &AppHandle) -> Value {
    json!({ "supported": false, "enabled": false, "hidden": app.state::<App>().settings().start_hidden })
}
#[cfg(any(windows, target_os = "macos"))]
fn login(app: &AppHandle) -> Value {
    use tauri_plugin_autostart::ManagerExt;
    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
    json!({ "supported": true, "enabled": enabled, "hidden": app.state::<App>().settings().start_hidden })
}

fn set_login(app: &AppHandle, v: &Value) -> Result<Value> {
    let state = app.state::<App>();
    let mut s = state.settings();
    if let Some(hidden) = v["hidden"].as_bool() {
        s.start_hidden = hidden;
        s.write(&state.data_dir)?;
    }
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(on) = v["enabled"].as_bool() {
        use tauri_plugin_autostart::ManagerExt;
        let auto = app.autolaunch();
        if on { auto.enable() } else { auto.disable() }.map_err(|e| e.to_string())?;
    }
    Ok(login(app))
}
