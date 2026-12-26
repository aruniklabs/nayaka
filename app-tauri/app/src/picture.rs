//! A picture of one part of a web page, as PNG.

use nayaka_services::design_pick::Rect;
use tauri::WebviewWindow;
use tokio::sync::oneshot;

/// `r` is in CSS pixels, from the top left of what the window shows.
#[cfg(target_os = "linux")]
pub async fn take(w: &WebviewWindow, r: Rect) -> Option<Vec<u8>> {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    let (tx, rx) = oneshot::channel();
    let scale = w.scale_factor().ok()?;
    w.with_webview(move |v| {
        v.inner().snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&gio::Cancellable>, move |all| {
            let cut = || {
                let part = cairo::ImageSurface::create(cairo::Format::ARgb32, (r.width * scale) as i32, (r.height * scale) as i32).ok()?;
                part.set_device_scale(scale, scale);
                let c = cairo::Context::new(&part).ok()?;
                c.set_source_surface(&all.ok()?, -r.x, -r.y).ok()?;
                c.paint().ok()?;
                drop(c);
                let mut png = vec![];
                part.write_to_png(&mut png).ok()?;
                Some(png)
            };
            let _ = tx.send(cut());
        });
    })
    .ok()?;
    rx.await.ok()?
}

#[cfg(target_os = "macos")]
pub async fn take(w: &WebviewWindow, r: Rect) -> Option<Vec<u8>> {
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSPoint, NSRect, NSSize};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

    fn png(image: &NSImage) -> Option<Vec<u8>> {
        let bits = NSBitmapImageRep::imageRepWithData(&*image.TIFFRepresentation()?)?;
        // SAFETY: there are no properties whose type could be wrong.
        let data = unsafe { bits.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
        Some(data.to_vec())
    }

    let (tx, rx) = oneshot::channel();
    w.with_webview(move |v| {
        let Some(main) = MainThreadMarker::new() else { return };
        let tx = std::cell::Cell::new(Some(tx));
        let done = RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
            // SAFETY: WebKit gives an image or null, and keeps it during this call.
            let image = unsafe { image.as_ref() };
            if let Some(tx) = tx.take() {
                let _ = tx.send(image.and_then(png));
            }
        });
        // SAFETY: Tauri gives the WKWebView of this window, on the main thread.
        unsafe {
            let part = WKSnapshotConfiguration::new(main);
            part.setRect(NSRect::new(NSPoint::new(r.x, r.y), NSSize::new(r.width, r.height)));
            let view = &*v.inner().cast::<WKWebView>();
            view.takeSnapshotWithConfiguration_completionHandler(Some(&part), &done);
        }
    })
    .ok()?;
    rx.await.ok()?
}

#[cfg(windows)]
pub async fn take(w: &WebviewWindow, r: Rect) -> Option<Vec<u8>> {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_END, STREAM_SEEK_SET};
    use windows::core::Result;

    fn read(from: &IStream) -> Result<Vec<u8>> {
        let (mut size, mut got) = (0, 0);
        // SAFETY: `all` has room for as many bytes as are asked for.
        unsafe {
            from.Seek(0, STREAM_SEEK_END, Some(&mut size))?;
            from.Seek(0, STREAM_SEEK_SET, None)?;
            let mut all = vec![0; size as usize];
            from.Read(all.as_mut_ptr().cast(), all.len() as u32, Some(&mut got)).ok()?;
            all.truncate(got as usize);
            Ok(all)
        }
    }

    let width = w.inner_size().ok()?.to_logical::<f64>(w.scale_factor().ok()?).width;
    let (tx, rx) = oneshot::channel();
    w.with_webview(move |v| {
        let start = || -> Result<()> {
            // SAFETY: called on the thread of the window. The stream frees its own memory.
            unsafe {
                let all = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
                let from = all.clone();
                let done = CapturePreviewCompletedHandler::create(Box::new(move |r| {
                    let _ = tx.send(r.and_then(|()| read(&from)).ok());
                    Ok(())
                }));
                v.controller().CoreWebView2()?.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &all, &done)
            }
        };
        let _ = start();
    })
    .ok()?;
    cut(&rx.await.ok()??, &r, width)
}

/// Cuts a part out of a picture of the whole page, which is `width` CSS pixels wide.
#[cfg(any(windows, test))]
fn cut(all: &[u8], r: &Rect, width: f64) -> Option<Vec<u8>> {
    let all = tauri::image::Image::from_bytes(all).ok()?;
    let scale = f64::from(all.width()) / width;
    let edge = |at: f64, max: u32| ((at * scale).round() as u32).min(max);
    let (left, right) = (edge(r.x, all.width()), edge(r.x + r.width, all.width()));
    let (top, bottom) = (edge(r.y, all.height()), edge(r.y + r.height, all.height()));
    if left >= right || top >= bottom {
        return None;
    }
    let rows = all.rgba().chunks_exact(all.width() as usize * 4).take(bottom as usize).skip(top as usize);
    let part: Vec<u8> = rows.flat_map(|row| &row[left as usize * 4..right as usize * 4]).copied().collect();
    let mut png = vec![];
    let mut to = png::Encoder::new(&mut png, right - left, bottom - top);
    to.set_color(png::ColorType::Rgba);
    to.set_depth(png::BitDepth::Eight);
    to.write_header().ok()?.write_image_data(&part).ok()?;
    Some(png)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_the_element_out_of_the_page() {
        // 8 × 6 points on a screen with two points for each CSS pixel. Each point carries its own place.
        let points: Vec<u8> = (0..6).flat_map(|y| (0..8).flat_map(move |x| [x, y, 0, 255])).collect();
        let mut page = vec![];
        let mut to = png::Encoder::new(&mut page, 8, 6);
        to.set_color(png::ColorType::Rgba);
        to.write_header().unwrap().write_image_data(&points).unwrap();
        let rect = |x, y, width, height| Rect { x, y, width, height };

        let part = cut(&page, &rect(1.0, 1.0, 2.0, 1.0), 4.0).unwrap();
        let part = tauri::image::Image::from_bytes(&part).unwrap();
        assert_eq!((part.width(), part.height()), (4, 2));
        assert_eq!((&part.rgba()[..4], &part.rgba()[28..]), (&[2, 2, 0, 255][..], &[5, 3, 0, 255][..]));

        let edge = cut(&page, &rect(3.0, 2.0, 9.0, 9.0), 4.0).unwrap();
        assert_eq!(tauri::image::Image::from_bytes(&edge).unwrap().width(), 2);
        assert!(cut(&page, &rect(4.0, 0.0, 2.0, 2.0), 4.0).is_none());
        assert!(cut(b"no picture", &rect(0.0, 0.0, 1.0, 1.0), 4.0).is_none());
    }
}
