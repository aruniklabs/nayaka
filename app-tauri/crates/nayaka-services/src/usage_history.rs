//! Tokens per day and the 5-hour window, from the logs Claude Code and Codex keep themselves. Also counts what was done
//! outside Nayaka.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Days, Local};
use nayaka_data::util::{parse_json, text};
use serde::Serialize;
use serde_json::Value;

use crate::agent_usage::day_of;

const HOUR: i64 = 3_600_000;
/// Only the end of a larger file is read.
const MAX_READ: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsageDay {
    pub day: String,
    pub agent: &'static str,
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub messages: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// Used, 0 to 100.
    pub percent: f64,
    pub window_minutes: u64,
    /// Milliseconds since 1970.
    pub resets_at: Option<i64>,
    /// Models that share this limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    pub limits: Vec<Limit>,
    #[serde(rename = "tokens5h")]
    pub tokens_5h: u64,
    #[serde(rename = "messages5h")]
    pub messages_5h: u64,
    pub window_reset_at: Option<i64>,
    pub seen_at: Option<i64>,
}

fn num(v: &Value) -> u64 {
    v.as_f64().map_or(0, |n| n as u64)
}

pub fn time_of(v: &Value) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(v.as_str()?).ok().map(Into::into)
}

fn files_since(dir: &Path, depth: u32, since: SystemTime, out: &mut Vec<(SystemTime, PathBuf)>) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let (Ok(kind), path) = (e.file_type(), e.path()) else { continue };
        if kind.is_dir() && depth > 0 {
            files_since(&path, depth - 1, since, out);
        } else if kind.is_file()
            && path.extension().is_some_and(|x| x == "jsonl")
            && let Some(at) = e.metadata().and_then(|m| m.modified()).ok().filter(|t| *t >= since)
        {
            out.push((at, path));
        }
    }
}

fn recent(dir: &Path, depth: u32, since_ms: i64) -> Vec<PathBuf> {
    let mut out = vec![];
    files_since(dir, depth, UNIX_EPOCH + Duration::from_millis(since_ms.max(0) as u64), &mut out);
    out.sort_by(|a, b| b.cmp(a));
    out.into_iter().map(|(_, p)| p).collect()
}

fn read(file: &Path) -> String {
    let all = || -> std::io::Result<Vec<u8>> {
        let mut f = File::open(file)?;
        let skip = f.metadata()?.len().saturating_sub(MAX_READ);
        f.seek(SeekFrom::Start(skip))?;
        let mut buf = vec![];
        f.take(MAX_READ).read_to_end(&mut buf)?;
        Ok(buf)
    };
    String::from_utf8_lossy(&all().unwrap_or_default()).into_owned()
}

/// Answers of Claude Code with their time and usage; the same message is written more than once.
fn claude_rows(log: &str, seen: &mut HashSet<String>, wanted: impl Fn(DateTime<Local>) -> bool) -> Vec<(DateTime<Local>, Value)> {
    let row = |line: &str| {
        let mut v = parse_json(line).ok().filter(|v| v["type"] == "assistant" && v["message"]["usage"].is_object())?;
        let at = time_of(&v["timestamp"]).filter(|t| wanted(*t))?;
        let id = format!("{}:{}", text(&v["message"], "id").unwrap_or_default(), text(&v, "requestId").unwrap_or_default());
        (id == ":" || seen.insert(id)).then(|| (at, v["message"]["usage"].take()))
    };
    log.lines().filter(|l| l.contains(r#""usage""#)).filter_map(row).collect()
}

/// Tokens per day for the last `days` days, newest first.
pub fn usage_history(claude: &[PathBuf], codex: &[PathBuf], days: u64, now: DateTime<Local>) -> Vec<UsageDay> {
    let first = now.date_naive().checked_sub_days(Days::new(days - 1)).unwrap_or(now.date_naive());
    let since = first.format("%Y-%m-%d").to_string();
    let start = first.and_time(Default::default()).and_local_timezone(Local).earliest().map_or(0, |t| t.timestamp_millis());
    let mut all: HashMap<(String, &'static str), UsageDay> = HashMap::new();
    let mut add = |at: DateTime<Local>, agent: &'static str, input: u64, output: u64, cached: u64| {
        let day = day_of(at);
        let b = all.entry((day.clone(), agent)).or_insert(UsageDay { day, agent, input: 0, output: 0, cached: 0, messages: 0 });
        b.input += input;
        b.output += output;
        b.cached += cached;
        b.messages += 1;
    };
    let once = |dirs: &[PathBuf], depth: u32| -> Vec<PathBuf> {
        let dirs: HashSet<&PathBuf> = dirs.iter().collect();
        dirs.into_iter().flat_map(|d| recent(d, depth, start)).collect()
    };
    let wanted = |t: DateTime<Local>| day_of(t) >= since;
    let mut seen = HashSet::new();
    for f in once(claude, 2) {
        for (at, u) in claude_rows(&read(&f), &mut seen, wanted) {
            add(at, "claude", num(&u["input_tokens"]) + num(&u["cache_creation_input_tokens"]), num(&u["output_tokens"]), num(&u["cache_read_input_tokens"]));
        }
    }
    for f in once(codex, 4) {
        for v in read(&f).lines().filter(|l| l.contains("token_count")).filter_map(|l| parse_json(l).ok()) {
            let u = &v["payload"]["info"]["last_token_usage"];
            let Some(at) = time_of(&v["timestamp"]).filter(|t| u.is_object() && v["payload"]["type"] == "token_count" && wanted(*t)) else { continue };
            let cached = num(&u["cached_input_tokens"]);
            add(at, "codex", num(&u["input_tokens"]).saturating_sub(cached), num(&u["output_tokens"]), cached);
        }
    }
    let mut out: Vec<UsageDay> = all.into_values().collect();
    out.sort_by(|a, b| b.day.cmp(&a.day).then(a.agent.cmp(b.agent)));
    out
}

fn codex_limit(v: &Value, at: i64) -> Option<Limit> {
    let n = |k: &str| v[k].as_f64().filter(|n| *n != 0.0);
    let (percent, window) = (n("used_percent"), n("window_minutes").or(n("windowMinutes")));
    percent.or(window)?;
    let resets_at = match (n("resets_at"), n("resets_in_seconds")) {
        (Some(t), _) => Some(if t < 1e12 { t * 1000.0 } else { t } as i64),
        (None, Some(s)) => Some(at + (s * 1000.0) as i64),
        _ => None,
    };
    Some(Limit { percent: percent.unwrap_or(0.0).clamp(0.0, 100.0), window_minutes: window.unwrap_or(0.0) as u64, resets_at, group: None })
}

/// The latest limits in a log of Codex, and when they were written.
fn codex_limits(log: &str, now: i64) -> Option<(Vec<Limit>, i64)> {
    log.lines().rev().filter(|l| l.contains("rate_limits")).find_map(|l| {
        let v = parse_json(l).ok()?;
        let at = time_of(&v["timestamp"]).map_or(now, |t| t.timestamp_millis());
        let r = &v["payload"]["rate_limits"];
        let all: Vec<Limit> = [&r["primary"], &r["secondary"]].into_iter().filter_map(|w| codex_limit(w, at)).collect();
        (!all.is_empty()).then_some((all, at))
    })
}

pub fn quota_for(agent: &str, dir: &Path, now: i64) -> Quota {
    if agent == "codex" {
        let found = recent(dir, 4, now - 8 * 24 * HOUR).iter().take(5).find_map(|f| codex_limits(&read(f), now));
        return found.map_or_else(Quota::default, |(limits, at)| Quota { limits, seen_at: Some(at), ..Default::default() });
    }
    // Claude Code writes no limits: the tokens of the last 5 hours are an estimate.
    let since = now - 5 * HOUR;
    let (mut out, mut first, mut seen) = (Quota::default(), None::<i64>, HashSet::new());
    for f in recent(dir, 2, since) {
        for (at, u) in claude_rows(&read(&f), &mut seen, |t| (since..=now + 60_000).contains(&t.timestamp_millis())) {
            out.tokens_5h += num(&u["input_tokens"]) + num(&u["cache_creation_input_tokens"]) + num(&u["output_tokens"]);
            out.messages_5h += 1;
            let at = at.timestamp_millis();
            first = Some(first.map_or(at, |f| f.min(at)));
        }
    }
    out.window_reset_at = first.map(|t| t + 5 * HOUR);
    out.seen_at = first.map(|_| now);
    out
}
