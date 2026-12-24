//! The choices the window itself remembers (theme, zoom, shortcuts), from the Electron version.

use std::path::Path;

use rusty_leveldb::{DB, LdbIterator, Options};

/// How Chromium names the values of pages opened from a file.
const PAGE: &[u8] = b"_file://\0";

/// None when they cannot be read; the user then chooses again.
pub fn read(old: &Path) -> Option<Vec<(String, String)>> {
    // Opening a database writes to its folder, so a copy is opened. The old app may still be running.
    let copy = tempfile::tempdir().ok()?;
    for e in std::fs::read_dir(old.join("Local Storage/leveldb")).ok()?.flatten().filter(|e| e.file_name() != "LOCK") {
        std::fs::copy(e.path(), copy.path().join(e.file_name())).ok()?;
    }
    let mut db = DB::open(copy.path(), Options { create_if_missing: false, ..Default::default() }).ok()?;
    let mut it = db.new_iter().ok()?;
    let mut out = vec![];
    while let Some((k, v)) = it.next() {
        if let Some((k, v)) = k.strip_prefix(PAGE).and_then(|k| Some((text(k)?, text(&v)?))) {
            out.push((k, v));
        }
    }
    Some(out)
}

/// The first byte says how the rest is written.
fn text(raw: &[u8]) -> Option<String> {
    match raw.split_first()? {
        (1, latin) => Some(latin.iter().map(|b| char::from(*b)).collect()),
        (0, wide) => String::from_utf16(&wide.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect::<Vec<_>>()).ok(),
        _ => None,
    }
}

/// Runs before the page. Choices made in this version stay.
pub fn script(view: &[(String, String)]) -> String {
    if view.is_empty() {
        return String::new();
    }
    let all = serde_json::json!(view);
    format!("try {{ for (const [k, v] of {all}) if (localStorage.getItem(k) === null) localStorage.setItem(k, v); }} catch {{}}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_of_the_old_window() {
        let old = tempfile::tempdir().unwrap();
        let dir = old.path().join("Local Storage/leveldb");
        std::fs::create_dir_all(&dir).unwrap();
        let mut db = DB::open(&dir, Options::default()).unwrap();
        let wide: Vec<u8> = [0].into_iter().chain("日本".encode_utf16().flat_map(u16::to_le_bytes)).collect();
        for (k, v) in [
            (&b"_file://\0\x01theme"[..], &b"\x01caf\xe9"[..]),
            (b"_file://\0\x01name", &wide),
            (b"_https://example.com\0\x01theme", b"\x01other"),
            (b"META:file://", b"\x08"),
        ] {
            db.put(k, v).unwrap();
        }
        db.flush().unwrap();
        db.close().unwrap();
        let before: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        let mut got = read(old.path()).unwrap();
        got.sort();
        assert_eq!(got, [("name".into(), "日本".into()), ("theme".into(), "café".into())]);
        assert_eq!(before, std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect::<Vec<_>>());
        assert!(read(&old.path().join("none")).is_none());
        assert!(script(&got).contains(r#"[["name","日本"],["theme","café"]]"#) && script(&[]).is_empty());
    }
}
