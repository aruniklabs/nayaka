//! Opens a page with one red element and takes its picture with the webview of this system.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;

use nayaka_services::design_pick::Rect;
use tauri::webview::PageLoadEvent;
use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

// Its own tests run with those of the program.
#[allow(dead_code, unused_imports)]
#[path = "../src/picture.rs"]
mod picture;

const PAGE: &str = "<!doctype html><body style='margin:0;background:#00f'>\
    <div style='position:absolute;left:40px;top:60px;width:120px;height:80px;background:#f00'></div>";

/// One CSS pixel of blue on each side, so a picture from the wrong place or in the wrong size is found.
async fn check(w: &WebviewWindow) -> Result<(), String> {
    let part = Rect { x: 39.0, y: 59.0, width: 122.0, height: 82.0 };
    let png = tokio::time::timeout(Duration::from_secs(10), picture::take(w, part)).await.ok().flatten().ok_or("no picture")?;
    let image = tauri::image::Image::from_bytes(&png).map_err(|e| e.to_string())?;
    let (width, height) = (image.width(), image.height());
    let scale = w.scale_factor().map_err(|e| e.to_string())?;
    println!("{width} × {height} points, scale {scale}");
    if (f64::from(width) - 122.0 * scale).abs() > 1.0 || (f64::from(height) - 82.0 * scale).abs() > 1.0 {
        return Err("wrong size".into());
    }
    // Screens on macOS have their own colors, so only the strongest one counts.
    let red = |x: u32, y: u32| {
        let at = ((y * width + x) * 4) as usize;
        image.rgba()[at] > image.rgba()[at + 2]
    };
    let inner = (2.0 * scale).ceil() as u32;
    let (right, bottom) = (width - 1, height - 1);
    let blue = [(0, 0), (right, 0), (0, bottom), (right, bottom), (width / 2, 0), (width / 2, bottom), (0, height / 2), (right, height / 2)];
    let inside = [(inner, inner), (right - inner, inner), (inner, bottom - inner), (right - inner, bottom - inner), (width / 2, height / 2)];
    match (blue.iter().find(|p| red(p.0, p.1)), inside.iter().find(|p| !red(p.0, p.1))) {
        (None, None) => Ok(()),
        (out, inn) => Err(format!("wrong place: red outside at {out:?}, blue inside at {inn:?}")),
    }
}

fn main() {
    let server = TcpListener::bind("127.0.0.1:0").expect("server");
    let url = format!("http://{}/", server.local_addr().expect("address"));
    std::thread::spawn(move || {
        for mut s in server.incoming().flatten() {
            let _ = s.read(&mut [0; 4096]);
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{PAGE}", PAGE.len());
        }
    });
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(60));
        eprintln!("The page did not load");
        std::process::exit(1);
    });
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "page", WebviewUrl::External(url.parse()?))
                .inner_size(600.0, 400.0)
                .on_page_load(|w, load| {
                    if load.event() != PageLoadEvent::Finished {
                        return;
                    }
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        let done = check(&w).await;
                        println!("Picture of an element: {done:?}");
                        std::process::exit(done.is_err().into());
                    });
                })
                .build()?;
            Ok(())
        })
        .run(context)
        .expect("window");
}
