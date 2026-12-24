//! Files and folders attached to a message, and the ACP content made from them.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use url::Url;

use crate::util::{Result, io_text, iso, len16, make_dir, now_ms, read};

pub const MAX_ATTACHMENTS: usize = 10;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_TEXT_BYTES: u64 = 200 * 1024;

/// What the agent said it accepts. Every agent accepts links to files.
#[derive(Debug, Clone, Copy, Default)]
pub struct PromptCaps {
    pub image: bool,
    pub embedded_context: bool,
}

fn image_type(path: &Path) -> Option<&'static str> {
    Some(match path.extension()?.to_str()?.to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// No zero byte in the first 8 KB.
fn looks_like_text(path: &Path) -> Result<bool> {
    let mut head = vec![];
    File::open(path).and_then(|f| f.take(8192).read_to_end(&mut head)).map_err(|e| io_text(&e, path))?;
    Ok(!head.contains(&0))
}

pub fn describe(path: &str) -> Result<Value> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("Attachment must be a full path.".into());
    }
    let meta = fs::metadata(p).map_err(|_| format!("Attachment not found: {path}"))?;
    let name = p.file_name().map_or(path.into(), |n| n.to_string_lossy().into_owned());
    if meta.is_dir() {
        return Ok(json!({ "path": path, "name": name, "kind": "folder" }));
    }
    if !meta.is_file() {
        return Err(format!("Not a regular file: {name}"));
    }
    let kind = if image_type(p).is_some() {
        "image"
    } else if meta.len() <= MAX_TEXT_BYTES && looks_like_text(p)? {
        "text"
    } else {
        "file"
    };
    Ok(json!({ "path": path, "name": name, "kind": kind, "size": meta.len() }))
}

/// ACP content blocks and the views for the window. An image or small text goes along when the agent accepts it;
/// everything else becomes a link.
pub fn blocks(paths: &[String], caps: PromptCaps) -> Result<(Vec<Value>, Vec<Value>)> {
    if paths.len() > MAX_ATTACHMENTS {
        return Err(format!("At most {MAX_ATTACHMENTS} attachments per message."));
    }
    let (mut blocks, mut views) = (vec![], vec![]);
    for path in paths {
        let (view, p) = (describe(path)?, Path::new(path));
        let uri = Url::from_file_path(p).map_err(|()| "Attachment must be a full path.")?.to_string();
        let (kind, size) = (view["kind"].as_str().unwrap_or_default(), view["size"].as_u64().unwrap_or(0));
        blocks.push(match (kind, image_type(p)) {
            ("image", Some(mime)) if caps.image && size <= MAX_IMAGE_BYTES => {
                let data = fs::read(p).map_err(|e| io_text(&e, p))?;
                json!({ "type": "image", "data": STANDARD.encode(data), "mimeType": mime, "uri": uri })
            }
            ("image", Some(mime)) => json!({ "type": "resource_link", "uri": uri, "name": view["name"], "size": size, "mimeType": mime }),
            ("text", _) if caps.embedded_context => {
                json!({ "type": "resource", "resource": { "uri": uri, "mimeType": "text/plain", "text": read(p)? } })
            }
            ("folder", _) => json!({ "type": "resource_link", "uri": uri, "name": view["name"], "description": "Folder attached by the user" }),
            _ => json!({ "type": "resource_link", "uri": uri, "name": view["name"], "size": size }),
        });
        views.push(view);
    }
    Ok((blocks, views))
}

fn save(data_dir: &Path, name: &str, ext: &str, data: &[u8]) -> Result<Value> {
    let dir = data_dir.join("pastes");
    make_dir(&dir)?;
    let file = dir.join(format!("{name}-{}.{ext}", iso(now_ms()).replace([':', '.'], "-")));
    fs::write(&file, data).map_err(|e| io_text(&e, &file))?;
    describe(&file.to_string_lossy())
}

/// A long pasted text becomes a file.
pub fn save_text(data_dir: &Path, text: Option<&str>) -> Result<Value> {
    let text = text.filter(|t| !t.is_empty()).ok_or("Empty text.")?;
    if len16(text) > 5_000_000 {
        return Err("Text is too long (over 5 MB).".into());
    }
    save(data_dir, "tempelan", "txt", text.as_bytes())
}

/// A pasted image. Only PNG, checked by its first bytes.
pub fn save_image(data_dir: &Path, base64: Option<&str>) -> Result<Value> {
    let base64 = base64.filter(|t| !t.is_empty()).ok_or("Empty image.")?;
    if base64.len() > 20 * 1024 * 1024 / 3 * 4 + 8 {
        return Err("Image is too large (over 20 MB).".into());
    }
    let data = STANDARD.decode(base64).unwrap_or_default();
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("Image must be PNG.".into());
    }
    save(data_dir, "image", "png", &data)
}
