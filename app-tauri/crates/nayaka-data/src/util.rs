//! Small helpers that make text, JSON and files behave as in the Electron version.

use std::cmp::Ordering;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

pub type Result<T> = std::result::Result<T, String>;

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------- Text, counted like JavaScript strings (UTF-16 units) ----------

pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The first `max` units.
pub fn cut16(s: &str, max: usize) -> &str {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        n += c.len_utf16();
        if n > max {
            return &s[..i];
        }
    }
    s
}

/// The last `max` units.
pub fn tail16(s: &str, max: usize) -> &str {
    let mut n = 0;
    for (i, c) in s.char_indices().rev() {
        n += c.len_utf16();
        if n > max {
            return &s[i + c.len_utf8()..];
        }
    }
    s
}

/// `String.prototype.trim`: also removes a byte order mark.
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// `text.replace(/\s+/g, with)`.
pub fn squeeze(s: &str, with: &str) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in s.chars() {
        if c.is_whitespace() || c == '\u{feff}' {
            if !space {
                out.push_str(with);
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

/// Close to `localeCompare`: punctuation, digits, letters, ignoring case first. Same order as in nayaka-git.
/// shortcut: accented and non-Latin letters follow their code point, use icu_collator if that order matters.
pub fn by_name(a: &str, b: &str) -> Ordering {
    const FIRST: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";
    let weight = |c: char| match FIRST.find(c) {
        _ if c.is_whitespace() => (0, 0),
        Some(i) => (1, i as u32),
        None => (2, c as u32),
    };
    let key = |s: &str| s.chars().flat_map(char::to_lowercase).map(weight).collect::<Vec<_>>();
    // Same letters: lowercase first.
    key(a).cmp(&key(b)).then_with(|| b.cmp(a))
}

// ---------- JSON ----------

/// `JSON.parse`. JavaScript can save half of an emoji (`"\ud83d"`), for example where a text was cut.
/// That half becomes a replacement character; the rest of the file stays readable.
pub fn parse_json(text: &str) -> Result<Value> {
    serde_json::from_str(text).or_else(|e| serde_json::from_str(&mend_surrogates(text)).map_err(|_| e.to_string()))
}

fn mend_surrogates(text: &str) -> String {
    let b = text.as_bytes();
    let unit = |i: usize| -> Option<u32> {
        (b.get(i) == Some(&b'\\') && b.get(i + 1) == Some(&b'u')).then(|| text.get(i + 2..i + 6))?.and_then(|h| u32::from_str_radix(h, 16).ok())
    };
    let mut out = String::with_capacity(text.len());
    let (mut i, mut done) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        match unit(i) {
            Some(0xD800..=0xDBFF) if matches!(unit(i + 6), Some(0xDC00..=0xDFFF)) => i += 12,
            Some(0xD800..=0xDFFF) => {
                out.push_str(&text[done..i]);
                out.push_str("\\ufffd");
                i += 6;
                done = i;
            }
            _ => i += 2,
        }
    }
    out.push_str(text.get(done..).unwrap_or_default());
    out
}

/// JSON with comments and trailing commas, as in the config files of the agents.
pub fn parse_jsonc(text: &str) -> Result<Value> {
    let b = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match (b[i], b.get(i + 1)) {
            (b'"', _) => {
                let start = i;
                i += 1;
                while i < b.len() && b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i = (i + 1).min(b.len());
                out.extend_from_slice(&b[start..i]);
            }
            (b'/', Some(b'/')) => {
                while i < b.len() && b[i] != b'\n' && b[i] != b'\r' {
                    i += 1;
                }
            }
            (b'/', Some(b'*')) => {
                let end = text[i + 2..].find("*/").ok_or("Comment is not closed.")?;
                i += end + 4;
                out.push(b' ');
            }
            (c @ (b']' | b'}'), _) => {
                let last = out.iter().rposition(|x| !x.is_ascii_whitespace());
                if let Some(n) = last.filter(|n| out[*n] == b',') {
                    out.remove(n);
                }
                out.push(c);
                i += 1;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    parse_json(&String::from_utf8_lossy(&out))
}

pub fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

pub fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `Boolean(value)`.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(value)`.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(_) => whole(v).to_string(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        v => v.to_string(),
    }
}

/// 1.0 as 1, the way JavaScript writes numbers.
pub fn whole(v: &Value) -> Value {
    match v.as_f64() {
        Some(f) if v.is_f64() && f.fract() == 0.0 && f.abs() < 9e15 => Value::from(f as i64),
        _ => v.clone(),
    }
}

/// The given keys of an object, without the missing ones.
pub fn pick(v: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| Some((k.to_string(), v.get(k)?.clone()))).collect()
}

// ---------- Time ----------

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// `new Date(ms).toISOString()`.
pub fn iso(ms: u64) -> String {
    let (days, rest) = ((ms / 86_400_000) as i64, ms % 86_400_000);
    // Days to a calendar date, counted from 1 March of year 0 (leap days fall at the end of the year).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let day = doy - (153 * mp + 2) / 5 + 1;
    let (h, m, s) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{:03}Z", rest % 1000)
}

// ---------- Files ----------

pub fn io_text(e: &io::Error, path: &Path) -> String {
    let code = match e.kind() {
        io::ErrorKind::NotFound => "ENOENT: no such file or directory".into(),
        io::ErrorKind::PermissionDenied => "EACCES: permission denied".into(),
        io::ErrorKind::StorageFull => "ENOSPC: no space left on device".into(),
        _ => e.to_string(),
    };
    format!("{code}, '{}'", path.display())
}

pub fn read(path: &Path) -> Result<String> {
    fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| io_text(&e, path))
}

pub fn read_json(path: &Path) -> Result<Value> {
    parse_json(&read(path)?)
}

pub fn make_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|e| io_text(&e, path))
}

/// A file with `.tmp` added to its name.
pub fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut s = file.as_os_str().to_owned();
    s.push(suffix);
    s.into()
}

/// Writes next to the file, then renames: a crash never leaves half a file.
pub fn write_atomic(file: &Path, data: &[u8]) -> Result<()> {
    let tmp = with_suffix(file, ".tmp");
    fs::write(&tmp, data).map_err(|e| io_text(&e, &tmp))?;
    fs::rename(&tmp, file).map_err(|e| io_text(&e, file))
}

pub fn write_pretty(file: &Path, v: &impl serde::Serialize) -> Result<()> {
    write_atomic(file, &serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?)
}

/// Deletes a file, link or folder. A missing one is fine; a link is never followed.
pub fn remove(path: &Path) -> Result<()> {
    let res = match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) => Err(e),
    };
    match res {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(io_text(&e, path)),
        _ => Ok(()),
    }
}

/// Joins and removes `.` and `..` without touching the disk (like path.resolve in Node).
pub fn resolve(base: &Path, rel: impl AsRef<Path>) -> PathBuf {
    let mut out = PathBuf::new();
    for c in base.join(rel).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// A path inside `root`, or None when it leaves that folder.
pub fn inside(root: &Path, rel: &str) -> Option<PathBuf> {
    let root = resolve(root, "");
    let p = resolve(&root, rel);
    p.starts_with(&root).then_some(p)
}

/// Copies a folder. `.git` and `node_modules` below it are left out when `clean`.
pub fn copy_tree(from: &Path, to: &Path, clean: bool) -> Result<()> {
    copy_level(from, to, from, clean)
}

fn copy_level(from: &Path, to: &Path, root: &Path, clean: bool) -> Result<()> {
    make_dir(to)?;
    for entry in fs::read_dir(from).map_err(|e| io_text(&e, from))? {
        let entry = entry.map_err(|e| io_text(&e, from))?;
        let (name, src) = (entry.file_name(), entry.path());
        if clean && (name == ".git" || name == "node_modules") {
            continue;
        }
        let dest = to.join(&name);
        let kind = entry.file_type().map_err(|e| io_text(&e, &src))?;
        if kind.is_dir() {
            copy_level(&src, &dest, root, clean)?;
        } else if kind.is_symlink() {
            copy_link(&src, &dest, root)?;
        } else if kind.is_file() {
            fs::copy(&src, &dest).map_err(|e| io_text(&e, &src))?;
        }
    }
    Ok(())
}

/// A link within the copied folder stays relative; a link that points elsewhere gets the full path.
pub fn copy_link(src: &Path, dest: &Path, root: &Path) -> Result<()> {
    let target = fs::read_link(src).map_err(|e| io_text(&e, src))?;
    let full = resolve(src.parent().unwrap_or(root), &target);
    let target = if target.is_relative() && full.starts_with(resolve(root, "")) { target } else { full };
    remove(dest)?;
    #[cfg(unix)]
    return std::os::unix::fs::symlink(&target, dest).map_err(|e| io_text(&e, dest));
    // shortcut: a link to a folder is skipped on Windows, use a junction when a skill needs it.
    #[cfg(not(unix))]
    return match fs::metadata(src) {
        Ok(m) if m.is_file() => fs::copy(src, dest).map(|_| ()).map_err(|e| io_text(&e, dest)),
        _ => {
            let _ = target;
            Ok(())
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates_match_javascript() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
        assert_eq!(iso(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
    }

    #[test]
    fn half_an_emoji_does_not_break_the_file() {
        let v = parse_json(r#"{"a":"x\ud83d","b":"\ud83d\ude00","c":"\\ud83d","d":"\ude00y"}"#).unwrap();
        assert_eq!(v, json!({ "a": "x\u{fffd}", "b": "😀", "c": "\\ud83d", "d": "\u{fffd}y" }));
        assert!(parse_json(r#"{"a":"\ud83d"#).is_err());
        assert!(parse_json("\"\\ud8").is_err());
    }

    #[test]
    fn json_with_comments() {
        let v = parse_jsonc("{ // one\n \"a\": [1, 2, ], /* two */ \"b\": \"// ,] no\\\" /* comment\", \n}").unwrap();
        assert_eq!(v, json!({ "a": [1, 2], "b": "// ,] no\" /* comment" }));
        assert!(parse_jsonc("{ \"a\": 1 /* open").is_err());
        assert!(parse_jsonc("").is_err());
        assert!(parse_jsonc("{\"a\\").is_err());
    }
}
