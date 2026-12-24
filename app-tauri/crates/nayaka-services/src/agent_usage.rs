//! Usage that DeepSeek Harness and the local model router (9router) record themselves. Only totals are read, never keys.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

use chrono::{DateTime, Local};
use indexmap::IndexMap;
use nayaka_data::util::{js_string, lock, parse_json, text};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MeasuredDay {
    pub input: f64,
    pub output: f64,
    pub cached: f64,
    pub requests: u64,
    /// US dollars as the router recorded them.
    pub cost: Option<f64>,
}

/// Day (YYYY-MM-DD) to its totals.
pub type Usage = IndexMap<String, MeasuredDay>;

pub fn day_of(t: DateTime<Local>) -> String {
    t.format("%Y-%m-%d").to_string()
}

fn num(v: &Value) -> f64 {
    v.as_f64().filter(|n| *n >= 0.0).unwrap_or(0.0)
}

/// Totals per day of `~/.9router/db/data.sqlite`, for all clients of the router. Nothing when it cannot be read.
pub fn router_usage(file: &Path, since: &str) -> Usage {
    let read = || -> rusqlite::Result<Usage> {
        let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        let mut q = db.prepare("SELECT dateKey, data FROM usageDaily WHERE dateKey >= ?")?;
        let rows = q.query_map([since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = Usage::new();
        for row in rows {
            let (day, data) = row?;
            let Ok(d) = parse_json(&data) else { continue };
            let day_total = MeasuredDay {
                input: num(&d["promptTokens"]),
                output: num(&d["completionTokens"]),
                cached: num(&d["cachedTokens"]),
                requests: num(&d["requests"]) as u64,
                cost: d["cost"].as_f64().filter(|c| *c >= 0.0),
            };
            out.insert(day, day_total);
        }
        Ok(out)
    };
    if file.exists() { read().unwrap_or_default() } else { Usage::new() }
}

/// Adds one session log of DeepSeek Harness to `days`. Returns its folder and the last model.
pub fn add_dsh_session(log: &str, days: &mut Usage, since: &str) -> (String, String) {
    let (mut cwd, mut model) = (String::new(), String::new());
    for line in log.lines() {
        if cwd.is_empty() && line.contains(r#""type":"session""#) {
            if let Ok(v) = parse_json(line) {
                cwd = v.get("cwd").map(js_string).unwrap_or_default();
            }
            continue;
        }
        if !line.contains(r#""usage""#) || !line.contains(r#""assistant/message""#) {
            continue;
        }
        let Ok(v) = parse_json(line) else { continue };
        let (u, Some(time)) = (&v["data"]["usage"], v["time"].as_f64()) else { continue };
        if !u.is_object() {
            continue;
        }
        if let Some(m) = text(&v["data"]["message"]["source"], "model") {
            model = m.into();
        }
        let Some(day) = DateTime::from_timestamp_millis(time as i64).map(|t| day_of(t.into())).filter(|d| d.as_str() >= since) else { continue };
        let b = days.entry(day).or_default();
        // Writing to the cache is input too.
        b.input += num(&u["inputTokens"]) + num(&u["cacheWriteTokens"]);
        b.cached += num(&u["cacheReadTokens"]);
        b.output += num(&u["outputTokens"]);
        b.requests += 1;
    }
    (cwd, model)
}

/// A DeepSeek session that Nayaka started in a working copy; use outside Nayaka does not count.
/// shortcut: a session without a working copy is not found, match its folder too when that is needed.
pub fn is_nayaka_dsh(cwd: &str) -> bool {
    static COPY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\\/]worktrees[\\/][^\\/]+-deepseek-[0-9a-f]{6}([\\/]|$)").expect("pattern"));
    COPY.is_match(cwd)
}

/// Session logs that were read already, by file and time of change. None: not a session of Nayaka.
type Cache = HashMap<PathBuf, (SystemTime, Option<Usage>)>;

/// Usage of DeepSeek Harness from `~/.dsh/sessions/<project>/<id>/session.v4.jsonl.zstd`.
pub fn dsh_usage(sessions: &Path, since: &str, changed_since: SystemTime) -> Usage {
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
    let mut cache = lock(&CACHE);
    let mut out = Usage::new();
    let folders = |dir: &Path| fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).collect::<Vec<_>>();
    for file in folders(sessions).iter().flat_map(|p| folders(p)).map(|s| s.join("session.v4.jsonl.zstd")) {
        let Some(changed) = fs::metadata(&file).and_then(|m| m.modified()).ok().filter(|t| *t >= changed_since) else { continue };
        if cache.get(&file).is_none_or(|(at, _)| *at != changed) {
            let Some(log) = fs::File::open(&file).ok().and_then(|f| zstd::decode_all(f).ok()) else { continue };
            let mut days = Usage::new();
            let (cwd, _) = add_dsh_session(&String::from_utf8_lossy(&log), &mut days, since);
            cache.insert(file.clone(), (changed, is_nayaka_dsh(&cwd).then_some(days)));
        }
        for (day, v) in cache.get(&file).and_then(|c| c.1.as_ref()).into_iter().flatten().filter(|(d, _)| d.as_str() >= since) {
            let b = out.entry(day.clone()).or_default();
            b.input += v.input;
            b.output += v.output;
            b.cached += v.cached;
            b.requests += v.requests;
        }
    }
    out
}
