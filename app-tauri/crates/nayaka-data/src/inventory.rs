//! Which skills and MCP servers every agent has already, and what changed since the user last looked.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::{Map, Value, json};
use url::Url;

use crate::memory::sha256;
use crate::registry::{MANAGED_MARKER, skill_meta};
use crate::util::{by_name, inside, list, parse_jsonc, read, text, truthy, whole};

pub struct Paths {
    pub claude_home: PathBuf,
    pub claude_settings: PathBuf,
    pub codex_home: PathBuf,
    /// ~/.gemini/antigravity-cli
    pub antigravity_home: PathBuf,
    /// ~/.config/opencode
    pub opencode_home: PathBuf,
    pub project: Option<PathBuf>,
    pub managed_skills: Vec<String>,
}

/// Raw MCP configs by `agent/mcp/source/name`, only to make a hash. They can hold secrets: never send them on.
pub type Configs = BTreeMap<String, Value>;

fn file_text(file: &Path) -> Option<String> {
    let t = fs::metadata(file).ok().filter(|m| m.is_file()).and_then(|_| read(file).ok())?;
    Some(t.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(t))
}

/// Names of real folders; links are not followed.
fn dirs(dir: &Path) -> Vec<String> {
    let all = fs::read_dir(dir).into_iter().flatten().flatten();
    let mut out: Vec<String> = all.filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).filter_map(|e| e.file_name().into_string().ok()).collect();
    out.sort();
    out
}

fn skill_files(root: &Path) -> Vec<PathBuf> {
    let own = root.join("SKILL.md");
    if own.is_file() {
        return vec![own];
    }
    dirs(root).iter().filter(|n| !n.starts_with('.')).flat_map(|n| skill_files(&root.join(n))).collect()
}

fn toml_json(v: toml::Value) -> Value {
    match v {
        toml::Value::Table(t) => t.into_iter().map(|(k, v)| (k, toml_json(v))).collect::<Map<_, _>>().into(),
        toml::Value::Array(a) => a.into_iter().map(toml_json).collect(),
        // A date has no fields of its own in the Electron version; the hash must stay the same.
        toml::Value::Datetime(_) => json!({}),
        toml::Value::String(s) => s.into(),
        toml::Value::Integer(i) => i.into(),
        toml::Value::Float(f) => json!(f),
        toml::Value::Boolean(b) => b.into(),
    }
}

/// "10.2.0" after "9.1.0": numbers inside a name count as numbers.
fn version_key(name: &str) -> Vec<(u64, String)> {
    let mut out = vec![];
    for part in name.split(|c: char| !c.is_ascii_alphanumeric()) {
        let end = part.find(|c: char| !c.is_ascii_digit()).unwrap_or(part.len());
        out.push((part[..end].parse().unwrap_or(0), part[end..].to_lowercase()));
    }
    out
}

#[derive(Default)]
struct Found {
    mcp: Vec<Value>,
    skills: Vec<Value>,
    unreadable: Vec<&'static str>,
    configs: Configs,
}

struct Scan<'a> {
    found: RefCell<Found>,
    managed: &'a [String],
}

impl Scan<'_> {
    fn config(&self, file: &Path, agent: &'static str) -> Value {
        let Some(t) = file_text(file) else { return Value::Null };
        let parsed = if file.extension().is_some_and(|e| e == "toml") { toml::from_str(&t).ok().map(toml_json) } else { parse_jsonc(&t).ok() };
        parsed.unwrap_or_else(|| {
            let bad = &mut self.found.borrow_mut().unreadable;
            if !bad.contains(&agent) {
                bad.push(agent);
            }
            Value::Null
        })
    }

    fn mcp(&self, agent: &str, source: &str, servers: &Value, disabled: &Value) {
        let mut f = self.found.borrow_mut();
        for (name, c) in servers.as_object().into_iter().flatten() {
            if name.trim().is_empty() || c.as_object().is_none_or(Map::is_empty) {
                continue;
            }
            let off = c["enabled"] == false || c["disabled"] == true || disabled.as_array().is_some_and(|d| d.iter().any(|x| x == name));
            f.mcp.push(json!({ "agent": agent, "name": name, "source": source, "enabled": !off }));
            f.configs.insert(format!("{agent}/mcp/{source}/{name}"), c.clone());
        }
    }

    /// `own`: a folder where Nayaka installs skills; those are shown elsewhere and left out here.
    fn skills(&self, agent: &str, source: &str, dir: &Path, own: bool) {
        for file in skill_files(dir) {
            let folder = file.parent().unwrap_or(dir);
            let folder_name = folder.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if own && self.managed.contains(&folder_name) && folder.join(MANAGED_MARKER).is_file() {
                continue;
            }
            let Some(md) = file_text(&file) else { continue };
            let (name, description) = skill_meta(&md);
            let name = name.unwrap_or(folder_name);
            if name.is_empty() {
                continue;
            }
            let mut v = json!({ "agent": agent, "name": name, "source": source });
            if let Some(d) = description {
                v["description"] = d.into();
            }
            v["enabled"] = true.into();
            self.found.borrow_mut().skills.push(v);
        }
    }

    fn plugin(&self, agent: &'static str, root: &Path, source: &str, manifest: &Value) {
        if let Some(dir) = inside(root, text(manifest, "skills").unwrap_or("skills")) {
            self.skills(agent, source, &dir, false);
        }
        let servers = &manifest["mcpServers"];
        if servers.as_object().is_some_and(|s| !s.is_empty()) {
            self.mcp(agent, source, servers, &Value::Null);
        } else if let Some(file) = inside(root, servers.as_str().unwrap_or(".mcp.json")) {
            let c = self.config(&file, agent);
            self.mcp(agent, source, c.get("mcpServers").filter(|v| !v.is_null()).unwrap_or(&c), &Value::Null);
        }
    }

    fn opencode(&self, dir: &Path) -> Value {
        let jsonc = dir.join("opencode.jsonc");
        let file = if jsonc.is_file() { jsonc } else { dir.join("opencode.json") };
        self.config(&file, "opencode")["mcp"].take()
    }
}

/// `{ ...a, ...b }`.
fn both(a: &Value, b: &Value) -> Value {
    let all = [a, b].into_iter().filter_map(Value::as_object).flatten();
    all.map(|(k, v)| (k.clone(), v.clone())).collect::<Map<_, _>>().into()
}

/// The inventory for the window (without configs) and the raw configs for [`snapshot`].
pub fn discover(p: &Paths) -> (Value, Configs) {
    let s = Scan { found: RefCell::default(), managed: &p.managed_skills };
    let none = &Value::Null;
    // ~/.gemini/config holds what all Antigravity products share.
    let shared = p.antigravity_home.parent().unwrap_or(&p.antigravity_home).join("config");
    let claude = s.config(&p.claude_settings, "claude");
    let claude_user = s.config(&p.claude_home.join("settings.json"), "claude");
    let codex = s.config(&p.codex_home.join("config.toml"), "codex");
    s.mcp("claude", "Personal", &claude["mcpServers"], &claude["disabledMcpServers"]);
    s.mcp("codex", "Personal", &codex["mcp_servers"], none);
    s.mcp("antigravity", "Personal", &s.config(&shared.join("mcp_config.json"), "antigravity")["mcpServers"], none);
    s.skills("claude", "Personal", &p.claude_home.join("skills"), true);
    s.skills("codex", "Personal", &p.codex_home.join("skills"), true);
    s.skills("codex", "Built-in", &p.codex_home.join("skills").join(".system"), false);
    s.skills("antigravity", "Personal", &p.antigravity_home.join("skills"), true);
    s.mcp("opencode", "Personal", &s.opencode(&p.opencode_home), none);
    s.skills("opencode", "Personal", &p.opencode_home.join("skills"), true);
    s.skills("antigravity", "Shared", &shared.join("skills"), false);

    let installed = s.config(&p.claude_home.join("plugins").join("installed_plugins.json"), "claude");
    for (id, _) in claude_user["enabledPlugins"].as_object().into_iter().flatten().filter(|x| x.1 == true) {
        for i in list(&installed["plugins"], id).iter().filter(|i| i["scope"] == "user") {
            if let Some(root) = text(i, "installPath").map(Path::new).filter(|r| r.is_absolute()) {
                s.plugin("claude", root, id, &s.config(&root.join(".claude-plugin").join("plugin.json"), "claude"));
            }
        }
    }

    let cache = p.codex_home.join("plugins").join("cache");
    for market in dirs(&cache) {
        for name in dirs(&cache.join(&market)) {
            if codex["plugins"][format!("{name}@{market}")]["enabled"] != true {
                continue;
            }
            let root = cache.join(&market).join(&name);
            let mut versions = dirs(&root);
            versions.sort_by_key(|v| std::cmp::Reverse(version_key(v)));
            // The newest version with a manifest.
            for v in versions {
                let manifest = s.config(&root.join(&v).join(".codex-plugin").join("plugin.json"), "codex");
                if truthy(manifest.get("name")) {
                    s.plugin("codex", &root.join(&v), &name, &manifest);
                    break;
                }
            }
        }
    }

    for plugins in [p.antigravity_home.join("plugins"), shared.join("plugins")] {
        for name in dirs(&plugins) {
            let root = plugins.join(&name);
            if !root.join("plugin.json").is_file() {
                continue;
            }
            let manifest = s.config(&root.join("plugin.json"), "antigravity");
            let source = text(&manifest, "name").filter(|n| !n.is_empty()).unwrap_or(&name);
            s.mcp("antigravity", source, &s.config(&root.join("mcp_config.json"), "antigravity")["mcpServers"], none);
            s.skills("antigravity", source, &root.join("skills"), false);
        }
    }

    if let Some(dir) = &p.project {
        let local = &claude["projects"][dir.to_string_lossy().as_ref()];
        let agents = dir.join(".agents");
        s.mcp("claude", "Project", &both(&s.config(&dir.join(".mcp.json"), "claude")["mcpServers"], &local["mcpServers"]), &local["disabledMcpServers"]);
        s.mcp("codex", "Project", &s.config(&dir.join(".codex").join("config.toml"), "codex")["mcp_servers"], none);
        s.mcp("antigravity", "Project", &s.config(&agents.join("mcp_config.json"), "antigravity")["mcpServers"], none);
        s.skills("claude", "Project", &dir.join(".claude").join("skills"), false);
        s.skills("codex", "Project", &agents.join("skills"), false);
        s.skills("antigravity", "Project", &agents.join("skills"), false);
        s.mcp("opencode", "Project", &both(&s.opencode(dir), &s.opencode(&dir.join(".opencode"))), none);
        s.skills("opencode", "Project", &dir.join(".opencode").join("skills"), false);
    }

    let f = s.found.into_inner();
    (json!({ "mcpServers": unique(f.mcp), "skills": unique(f.skills), "unreadable": f.unreadable }), f.configs)
}

/// One row per agent, name and source (the last one counts), by name.
fn unique(all: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = vec![];
    for v in all {
        match out.iter_mut().find(|o| ["agent", "name", "source"].iter().all(|k| o[k] == v[k])) {
            Some(old) => *old = v,
            None => out.push(v),
        }
    }
    out.sort_by(|a, b| by_name(text(a, "name").unwrap_or_default(), text(b, "name").unwrap_or_default()));
    out
}

// ---------- Changes ----------

fn re(p: &str) -> Regex {
    Regex::new(p).expect("pattern is valid")
}

/// Scheme, host, path and the names in the query: no login and no values.
fn url_shape(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    let mut keys: Vec<String> = url.query_pairs().map(|(k, _)| format!("{k}=")).collect();
    keys.sort();
    keys.dedup();
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let query = if keys.is_empty() { String::new() } else { format!("?{}", keys.join("&")) };
    Some(format!("{}://{}{port}{}{query}", url.scheme(), url.host_str().unwrap_or_default(), url.path()))
}

/// Secrets are replaced before the hash, so a new token is not a change but a new command or address is.
/// The patterns are those of the Electron version: another pattern gives another hash.
fn clean(value: &str) -> String {
    static URL: LazyLock<Regex> = LazyLock::new(|| re(r#"https?://[^\s"'`]+"#));
    static FLAG: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(^|\s)(--?[a-z-]*(?:token|key|secret|password|auth|cookie)[a-z-]*)(=|\s+)(\S+)"));
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| re(r#"(?i)(?-u:\b)(bearer|basic|token)\s+[^\s"',]+"#));
    static ASSIGN: LazyLock<Regex> = LazyLock::new(|| re(r#"(?i)(?-u:\b)([a-z0-9_]*(?:token|key|secret|password|auth))\s*[=:]\s*[^\s"',]+"#));
    let v = URL.replace_all(value, |m: &Captures| url_shape(&m[0]).unwrap_or_else(|| m[0].to_owned()));
    let v = FLAG.replace_all(&v, "${1}${2}${3}<redacted>");
    let v = SCHEME.replace_all(&v, "${1} <redacted>");
    ASSIGN.replace_all(&v, "${1}=<redacted>").into_owned()
}

fn normalized(value: &Value, key: &str) -> Value {
    static FLAG: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^--?[a-z-]*(?:token|key|secret|password|auth|cookie)[a-z-]*$"));
    let secret = ["env", "headers", "environment"].iter().any(|k| key.eq_ignore_ascii_case(k));
    let hidden = || Value::from("<redacted>");
    match value {
        // Only the names count: a new variable is a change, a new value is not.
        Value::Array(a) if secret => (0..a.len()).map(|i| (i.to_string(), hidden())).collect::<Map<_, _>>().into(),
        Value::Array(a) => {
            // In args, "--token X" is often two items.
            let after_flag = |i: usize| i > 0 && a[i].is_string() && a[i - 1].as_str().is_some_and(|p| FLAG.is_match(p));
            a.iter().enumerate().map(|(i, v)| if after_flag(i) { hidden() } else { normalized(v, "") }).collect()
        }
        Value::Object(o) => {
            let sorted: BTreeMap<_, _> = o.iter().collect();
            sorted.into_iter().map(|(k, v)| (k.clone(), if secret { hidden() } else { normalized(v, k) })).collect::<Map<_, _>>().into()
        }
        Value::String(s) => clean(s).into(),
        v => whole(v),
    }
}

fn entry_key(e: &Value) -> String {
    json!([e["agent"], e["kind"], e["name"], e["source"]]).to_string()
}

fn by_key(mut all: Vec<Value>) -> Vec<Value> {
    all.sort_by(|a, b| by_name(&entry_key(a), &entry_key(b)));
    all
}

/// Names, sources and a hash per extension. Safe to save: no config is in it.
pub fn snapshot(inventory: &Value, configs: &Configs) -> Vec<Value> {
    let mut out = vec![];
    for (kind, key) in [("skill", "skills"), ("mcp", "mcpServers")] {
        for item in list(inventory, key) {
            let t = |k| text(item, k).unwrap_or_default();
            let config = configs
                .get(&format!("{}/{kind}/{}/{}", t("agent"), t("source"), t("name")))
                .or_else(|| configs.get(&format!("{}/{kind}/{}", t("agent"), t("name"))));
            let mut about = json!({ "enabled": item["enabled"] });
            if let Some(d) = item.get("description") {
                about["description"] = d.clone();
            }
            if let Some(c) = config {
                about["config"] = c.clone();
            }
            let hash = sha256(&normalized(&about, "").to_string());
            out.push(json!({ "kind": kind, "agent": item["agent"], "name": item["name"], "source": item["source"], "hash": hash }));
        }
    }
    by_key(out)
}

/// What was added, removed or changed between two snapshots.
pub fn drift(before: &[Value], after: &[Value]) -> Vec<Value> {
    let index = |all: &[Value]| all.iter().map(|e| (entry_key(e), e["hash"].clone())).collect::<BTreeMap<_, _>>();
    let (old, now) = (index(before), index(after));
    let row = |e: &Value, change: &str| json!({ "agent": e["agent"], "kind": e["kind"], "name": e["name"], "source": e["source"], "change": change });
    let mut out = vec![];
    for e in after {
        match old.get(&entry_key(e)) {
            None => out.push(row(e, "added")),
            Some(h) if *h != e["hash"] => out.push(row(e, "changed")),
            Some(_) => {}
        }
    }
    out.extend(before.iter().filter(|e| !now.contains_key(&entry_key(e))).map(|e| row(e, "removed")));
    by_key(out)
}
