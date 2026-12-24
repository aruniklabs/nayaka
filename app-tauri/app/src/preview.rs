//! Windows for pages and files that are not ours. They cannot call the app: only the main window has that permission.

use std::sync::atomic::Ordering::SeqCst;
use std::time::{Duration, Instant};

use nayaka_data::util::Result;
use nayaka_services::design_pick::{CANCEL_SCRIPT, PICK_SCRIPT, POLL_SCRIPT, Rect, capture_rect, clean_pick, format_pick};
use serde_json::{Value, json};
use tauri::webview::{NewWindowResponse, PermissionResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};

const PAGE: &str = "preview";
const PDF: &str = "pdf";
/// Our scripts run apart from those of the page, which then cannot touch the picker.
#[cfg(target_os = "linux")]
const WORLD: &str = "nayaka";
const PICK_TIME: Duration = Duration::from_secs(120);

fn front(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// The address to open, or why it cannot be opened.
fn address(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw.trim()).map_err(|_| "Invalid address. Example: http://localhost:3000")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Preview only supports http or https addresses.".into());
    }
    if url.host_str() == Some("0.0.0.0") {
        url.set_host(Some("localhost")).map_err(|e| e.to_string())?;
    }
    Ok(url)
}

/// Pages may go anywhere on the web, but not to files or to the pages of the app.
fn web_page(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => !url.host_str().is_some_and(|h| h == "tauri.localhost" || h == "ipc.localhost"),
        scheme => matches!(scheme, "about" | "blob" | "data"),
    }
}

pub async fn open(app: &AppHandle, raw: &Value) -> Result<()> {
    let url = address(raw.as_str().ok_or("Invalid address.")?)?;
    // The window shows its own error page and does not report it, so a server that is off is found here.
    let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']).to_owned();
    let port = url.port_or_known_default().unwrap_or(80);
    let why = match timeout(Duration::from_secs(10), TcpStream::connect((host.as_str(), port))).await {
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(e.to_string()),
        Err(_) => Some("no answer".into()),
    };
    if let Some(why) = why {
        return Err(format!("Page could not be opened: {why}. Make sure the server is running."));
    }
    let w = match app.get_webview_window(PAGE) {
        Some(w) => {
            w.navigate(url).map_err(|e| e.to_string())?;
            w
        }
        None => {
            let me = app.clone();
            let w = WebviewWindowBuilder::new(app, PAGE, WebviewUrl::External(url))
                .title("Preview")
                .inner_size(1180.0, 820.0)
                // Its cookies are its own and are not kept.
                .incognito(true)
                .on_navigation(web_page)
                .on_permission_request(|_, _| PermissionResponse::Deny)
                .on_new_window(move |url, _| {
                    if let Some(w) = me.get_webview_window(PAGE).filter(|_| web_page(&url)) {
                        let _ = w.navigate(url);
                    }
                    NewWindowResponse::Deny
                })
                .build()
                .map_err(|e| e.to_string())?;
            #[cfg(target_os = "linux")]
            let _ = w.with_webview(|v| {
                use webkit2gtk::{UserContentInjectedFrames, UserContentManagerExt, UserScript, UserScriptInjectionTime, WebViewExt};
                // WebKit forgets a world that nothing uses, so an empty script holds on to it.
                let hold = UserScript::for_world("", UserContentInjectedFrames::TopFrame, UserScriptInjectionTime::Start, WORLD, &[], &[]);
                if let Some(m) = v.inner().user_content_manager() {
                    m.add_script(&hold);
                }
            });
            w
        }
    };
    front(&w);
    Ok(())
}

/// `{ path, title }`
pub fn open_pdf(app: &AppHandle, v: &Value) {
    let (Some(path), Some(title)) = (v["path"].as_str(), v["title"].as_str()) else { return };
    let Ok(url) = Url::from_file_path(path) else { return };
    if let Some(w) = app.get_webview_window(PDF) {
        let _ = w.set_title(title);
        let _ = w.navigate(url);
        return front(&w);
    }
    let made = WebviewWindowBuilder::new(app, PDF, WebviewUrl::External(url))
        .title(title)
        .inner_size(900.0, 1000.0)
        .incognito(true)
        .on_navigation(|url| url.scheme() == "file" && url.path().to_ascii_lowercase().ends_with(".pdf"))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .build();
    match made {
        Ok(w) => front(&w),
        Err(e) => eprintln!("The PDF window did not open: {e}"),
    }
}

/// Runs a script that returns a text. None when the page is gone.
async fn ask(w: &WebviewWindow, script: &'static str) -> Option<String> {
    let (tx, rx) = oneshot::channel();
    #[cfg(target_os = "linux")]
    w.with_webview(move |v| {
        use webkit2gtk::WebViewExt;
        v.inner().evaluate_javascript(script, Some(WORLD), None, None::<&gio::Cancellable>, move |r| {
            let _ = tx.send(r.ok().map(|v| v.to_string()));
        });
    })
    .ok()?;
    // shortcut: here the picker shares the page's world, whose scripts could change the result. It is checked as untrusted either way.
    #[cfg(not(target_os = "linux"))]
    {
        let tx = std::sync::Mutex::new(Some(tx));
        w.eval_with_callback(script, move |r| {
            if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
                let _ = tx.send(serde_json::from_str::<String>(&r).ok());
            }
        })
        .ok()?;
    }
    timeout(Duration::from_secs(5), rx).await.ok()?.ok()?
}

/// The user points at an element: `{ text, attachment? }`, or null when nothing was picked.
pub async fn pick(app: &AppHandle) -> Result<Value> {
    let w = app.get_webview_window(PAGE).ok_or("Open the preview first, then pick an element.")?;
    let state = app.state::<crate::App>();
    if state.picking.swap(true, SeqCst) {
        return Err("The element picker is running in the preview.".into());
    }
    let done = picked(app, &w).await;
    state.picking.store(false, SeqCst);
    Ok(done.unwrap_or(Value::Null))
}

async fn picked(app: &AppHandle, w: &WebviewWindow) -> Option<Value> {
    front(w);
    ask(w, PICK_SCRIPT).await;
    let end = Instant::now() + PICK_TIME;
    let raw = loop {
        sleep(Duration::from_millis(250)).await;
        app.get_webview_window(PAGE)?;
        if Instant::now() > end {
            ask(w, CANCEL_SCRIPT).await;
            return None;
        }
        let v: Value = serde_json::from_str(&ask(w, POLL_SCRIPT).await?).ok()?;
        if v["state"] == "done" {
            break v["result"].clone();
        }
    };
    let pick = clean_pick(&raw)?;
    let size = w.inner_size().ok()?.to_logical::<f64>(w.scale_factor().ok()?);
    // The picture is an extra; the text goes without it too.
    let picture = match capture_rect(&pick.rect, size.width, size.height) {
        Some(r) => picture(app, w, r).await,
        None => None,
    };
    let mut out = json!({ "text": format_pick(&pick, picture.is_some()) });
    if let Some(p) = picture {
        out["attachment"] = p;
    }
    Some(out)
}

#[cfg(target_os = "linux")]
async fn picture(app: &AppHandle, w: &WebviewWindow, r: Rect) -> Option<Value> {
    let dir = app.state::<crate::App>().data_dir.join("pastes");
    nayaka_data::util::make_dir(&dir).ok()?;
    let file = dir.join(format!("element-{}.png", nayaka_data::util::iso(nayaka_data::util::now_ms()).replace([':', '.'], "-")));
    let (tx, rx) = oneshot::channel();
    let (to, scale) = (file.clone(), w.scale_factor().ok()?);
    w.with_webview(move |v| {
        use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
        v.inner().snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&gio::Cancellable>, move |all| {
            let cut = || {
                let part = cairo::ImageSurface::create(cairo::Format::ARgb32, (r.width * scale) as i32, (r.height * scale) as i32).ok()?;
                part.set_device_scale(scale, scale);
                let c = cairo::Context::new(&part).ok()?;
                c.set_source_surface(&all.ok()?, -r.x, -r.y).ok()?;
                c.paint().ok()?;
                drop(c);
                part.write_to_png(&mut std::fs::File::create(&to).ok()?).ok()
            };
            let _ = tx.send(cut());
        });
    })
    .ok()?;
    timeout(Duration::from_secs(5), rx).await.ok()?.ok()??;
    nayaka_data::attachments::describe(file.to_str()?).ok()
}

/// shortcut: no picture on Windows and macOS, add CapturePreview and takeSnapshot when those packages are built and tested.
#[cfg(not(target_os = "linux"))]
async fn picture(_: &AppHandle, _: &WebviewWindow, _: Rect) -> Option<Value> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(address(" http://0.0.0.0:3000/a?b ").unwrap().as_str(), "http://localhost:3000/a?b");
        assert_eq!(address("localhost").unwrap_err(), "Invalid address. Example: http://localhost:3000");
        assert_eq!(address("file:///etc/passwd").unwrap_err(), "Preview only supports http or https addresses.");
        let go = |u: &str| web_page(&Url::parse(u).unwrap());
        assert!(go("https://example.com") && go("about:blank"));
        assert!(!go("tauri://localhost/index.html") && !go("http://tauri.localhost/") && !go("file:///etc/passwd") && !go("ipc://localhost/call"));
    }
}
