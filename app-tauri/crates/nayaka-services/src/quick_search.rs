//! Search in the command palette: files of the project and text of the open conversations.

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use nayaka_data::util::{by_name, len16, lock, squeeze, text, trim};
use nayaka_git::exec::exec;
use serde::Serialize;
use serde_json::Value;

const MAX_FILES: usize = 30_000;
const SKIP: [&str; 15] = [
    ".git", "node_modules", "dist", "build", "out", ".next", ".nuxt", "target", "__pycache__", ".venv", "venv", ".cache", "coverage", ".idea",
    ".vscode",
];

fn boundary(c: Option<&char>) -> bool {
    c.is_none_or(|c| "/\\._- ".contains(*c))
}

fn find(hay: &[char], word: &[char], from: usize) -> Option<usize> {
    hay.get(from..)?.windows(word.len()).position(|w| w == word).map(|i| i + from)
}

/// How well a text matches, or None. Every word must be there, at least as letters in the same order; letters next to
/// each other, at the start of a word or in the file name count more.
pub fn fuzzy_score(query: &str, path: &str) -> Option<f64> {
    let lower = |s: &str| s.chars().flat_map(char::to_lowercase).collect::<Vec<char>>();
    let hay = lower(path);
    let name = hay.iter().rposition(|c| "/\\".contains(*c)).map_or(0, |i| i + 1);
    let before = |i: usize| if i == 0 { None } else { hay.get(i - 1) };
    let words: Vec<Vec<char>> = query.split_whitespace().map(lower).collect();
    if words.is_empty() {
        return Some(0.0);
    }
    let mut total = 0;
    for w in &words {
        if let Some(i) = find(&hay, w, name) {
            total += 60 + w.len() * 4 + if i == name { 20 } else { 0 };
        } else if let Some(i) = find(&hay, w, 0) {
            total += 30 + w.len() * 3 + if boundary(before(i)) { 10 } else { 0 };
        } else {
            let (mut at, mut streak, mut score) = (0, 0, 0);
            for c in w {
                let i = find(&hay, &[*c], at)?;
                streak = if i == at && score > 0 { streak + 1 } else { 0 };
                score += 1 + streak * 2 + if boundary(before(i)) { 4 } else { 0 } + usize::from(i >= name);
                at = i + 1;
            }
            total += score;
        }
    }
    // Shorter paths first.
    Some(total as f64 - hay.len().min(200) as f64 / 50.0)
}

fn walk(root: &Path) -> Vec<String> {
    let mut out = vec![];
    let mut todo = VecDeque::from([(root.to_path_buf(), String::new(), 0)]);
    while let Some((dir, rel, depth)) = todo.pop_front() {
        for e in fs::read_dir(dir).into_iter().flatten().flatten() {
            if out.len() >= MAX_FILES {
                return out;
            }
            let (Ok(kind), name) = (e.file_type(), e.file_name().to_string_lossy().into_owned()) else { continue };
            let next = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if kind.is_dir() && depth < 8 && !SKIP.contains(&name.as_str()) {
                todo.push_back((e.path(), next, depth + 1));
            } else if kind.is_file() {
                out.push(next);
            }
        }
    }
    out
}

type Listed = (PathBuf, Instant, Vec<String>);

/// Files of a project with "/" in their paths. In a repository: tracked and new files, without the ignored ones.
pub async fn project_files(dir: &Path) -> Vec<String> {
    static CACHE: LazyLock<Mutex<Vec<Listed>>> = LazyLock::new(Mutex::default);
    let fresh = |c: &Listed| c.0 == dir && c.1.elapsed() < Duration::from_secs(20);
    if let Some(hit) = lock(&CACHE).iter().find(|c| fresh(c)) {
        return hit.2.clone();
    }
    let git = exec("git", &["ls-files", "-z", "--cached", "--others", "--exclude-standard"], dir, &[], Some(Duration::from_secs(15))).await;
    let files: Vec<String> = if git.ok() {
        let mut seen = HashSet::new();
        git.stdout.split('\0').filter(|f| !f.is_empty() && seen.insert(*f)).take(MAX_FILES).map(Into::into).collect()
    } else {
        let dir = dir.to_owned();
        tokio::task::spawn_blocking(move || walk(&dir)).await.unwrap_or_default()
    };
    let mut cache = lock(&CACHE);
    cache.retain(|c| c.0 != dir);
    if cache.len() >= 20 {
        cache.remove(0);
    }
    cache.push((dir.into(), Instant::now(), files.clone()));
    files
}

pub fn rank_files(files: &[String], query: &str, limit: usize) -> Vec<String> {
    if trim(query).is_empty() {
        return vec![];
    }
    let mut hits: Vec<(f64, &String)> = files.iter().filter_map(|f| Some((fuzzy_score(query, f)?, f))).collect();
    hits.sort_by(|(a, x), (b, y)| b.total_cmp(a).then(len16(x).cmp(&len16(y))).then_with(|| by_name(x, y)));
    hits.into_iter().take(limit).map(|(_, f)| f.clone()).collect()
}

/// Best matches; without a query the files that changed last.
pub async fn search_files(dir: &Path, query: &str, limit: usize) -> Vec<String> {
    let files = project_files(dir).await;
    let (dir, query) = (dir.to_owned(), query.to_owned());
    let work = move || {
        if !trim(&query).is_empty() {
            return rank_files(&files, &query, limit);
        }
        let changed = |f: String| Some((fs::metadata(dir.join(&f)).ok().filter(|m| m.is_file())?.modified().ok()?, f));
        let mut all: Vec<(SystemTime, String)> = files.into_iter().filter_map(changed).collect();
        all.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| by_name(&a.1, &b.1)));
        all.into_iter().take(limit).map(|(_, f)| f).collect()
    };
    tokio::task::spawn_blocking(work).await.unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TextHit {
    pub key: String,
    pub title: String,
    pub role: String,
    /// The text around the match.
    pub snippet: String,
}

fn snippet(message: &str, query: &str) -> String {
    let flat: Vec<char> = squeeze(message, " ").chars().collect();
    // One letter stays one letter, so the place of the match is the same.
    let low = |all: &[char]| all.iter().map(|c| c.to_lowercase().next().unwrap_or(*c)).collect::<Vec<char>>();
    let word: Vec<char> = low(&query.chars().collect::<Vec<_>>());
    let at = find(&low(&flat), &word, 0).unwrap_or(0);
    let (from, to) = (at.saturating_sub(40), (at + word.len() + 70).min(flat.len()));
    let cut: String = flat[from..to].iter().collect();
    format!("{}{}{}", if from > 0 { "…" } else { "" }, trim(&cut), if to < flat.len() { "…" } else { "" })
}

/// The newest message of a conversation that contains the query.
pub fn search_transcript(key: &str, title: &str, transcript: &[Value], query: &str) -> Option<TextHit> {
    let q = trim(query).to_lowercase();
    if len16(&q) < 2 {
        return None;
    }
    transcript.iter().rev().map(|i| &i["event"]).find_map(|e| {
        let role = text(e, "role").filter(|r| e["kind"] == "message" && *r != "thought")?;
        let said = text(e, "text").filter(|t| t.to_lowercase().contains(&q))?;
        Some(TextHit { key: key.into(), title: title.into(), role: role.into(), snippet: snippet(said, &q) })
    })
}
