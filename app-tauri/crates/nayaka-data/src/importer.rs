//! Finds plugins and skills in a folder, a zip file or a Git address. Scanning changes nothing.
//!
//! Known forms: one skill (SKILL.md), a Claude Code plugin or marketplace (.claude-plugin/), an Antigravity plugin
//! (plugin.json), a Gemini CLI extension (gemini-extension.json), and a folder with several of these.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};
use url::Url;

use crate::registry::{McpInput, skill_meta, skill_name, url_transport};
use crate::util::{Result, inside, io_text, js_string, make_dir, parse_jsonc, read, resolve, text, truthy};

pub struct SkillScan {
    pub dir: PathBuf,
    pub name: String,
    pub description: String,
}

pub struct McpScan {
    pub input: McpInput,
    /// Environment variables it needs (`${NAME}`), read when the agent starts.
    pub env_vars: Vec<String>,
}

pub struct PluginScan {
    pub name: String,
    pub description: String,
    pub root: PathBuf,
    /// "claude", "antigravity" or "gemini".
    pub format: &'static str,
    pub skills: Vec<SkillScan>,
    pub mcp: Vec<McpScan>,
    pub notes: Vec<String>,
}

#[derive(Default)]
pub struct ScanResult {
    pub title: String,
    pub plugins: Vec<PluginScan>,
    /// Skills that are not part of a plugin.
    pub skills: Vec<SkillScan>,
    pub notes: Vec<String>,
}

const MAX_ZIP_BYTES: u64 = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 5000;
const SKIP_DIRS: [&str; 2] = ["node_modules", "__pycache__"];
const TEMP_PREFIX: &str = "aruniklabs-impor-";

fn read_object(path: &Path) -> Result<Option<Value>> {
    if !path.exists() {
        return Ok(None);
    }
    let bad = || format!("File {} could not be read (not valid JSON).", base(path));
    parse_jsonc(&read(path)?).ok().filter(Value::is_object).map(Some).ok_or_else(bad)
}

fn base(p: &Path) -> String {
    p.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// Real folders only: a link is not followed.
fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let all = fs::read_dir(dir).into_iter().flatten().flatten();
    let mut out: Vec<PathBuf> = all
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.') && !SKIP_DIRS.iter().any(|s| e.file_name() == *s))
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

fn skill_at(dir: &Path) -> Result<Option<SkillScan>> {
    let md = dir.join("SKILL.md");
    if !md.exists() {
        return Ok(None);
    }
    let (name, description) = skill_meta(&read(&md)?);
    Ok(Some(SkillScan { dir: dir.into(), name: skill_name(name, dir), description: description.unwrap_or_default() }))
}

fn skills_in(dir: &Path) -> Result<Vec<SkillScan>> {
    subdirs(dir).iter().filter_map(|d| skill_at(d).transpose()).collect()
}

/// Variables that must be set. `${NAME:-default}` has a value already, and CLAUDE_PLUGIN_ROOT is filled on import.
fn vars_in<'a>(values: impl Iterator<Item = &'a String>) -> Vec<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}").expect("pattern is valid"));
    let mut out: Vec<String> = vec![];
    for v in values {
        for m in RE.captures_iter(v) {
            let name = m[1].to_owned();
            if name != "CLAUDE_PLUGIN_ROOT" && m.get(2).is_none() && !out.contains(&name) {
                out.push(name);
            }
        }
    }
    out
}

fn text_map(v: Option<&Value>) -> Vec<(String, String)> {
    v.and_then(Value::as_object).into_iter().flatten().map(|(k, v)| (k.clone(), js_string(v))).collect()
}

/// MCP servers from `{"name": {...}}`, as in .mcp.json, mcp_config.json or gemini-extension.json.
pub fn mcp_from_object(obj: &Value, file: &str, notes: &mut Vec<String>) -> Vec<McpScan> {
    let root = obj.get("mcpServers").filter(|v| v.is_object()).unwrap_or(obj);
    let mut out = vec![];
    for (name, c) in root.as_object().into_iter().flatten().filter(|(_, c)| c.is_object()) {
        if c["disabled"] == true || c["enabled"] == false {
            notes.push(format!("MCP server \"{name}\" in {file} is disabled by its author, so it was skipped."));
            continue;
        }
        let args = c["args"].as_array().into_iter().flatten().map(js_string);
        let url = ["url", "httpUrl", "serverUrl"].iter().find_map(|k| text(c, k)).filter(|u| !u.is_empty());
        let mut input = McpInput { name: name.clone(), ..Default::default() };
        // OpenCode writes the command as a list: ["npx", "-y", "package"].
        let command: Option<Vec<String>> = match &c["command"] {
            Value::String(s) => Some(vec![s.clone()]),
            Value::Array(a) => Some(a.iter().map(js_string).collect()),
            _ => None,
        };
        if let Some(cmd) = command {
            input.transport = "stdio".into();
            input.command = cmd.first().cloned();
            input.args = cmd.into_iter().skip(1).chain(args).collect();
            input.env = text_map(c.get("env"));
            for (k, v) in text_map(c.get("environment")) {
                input.env.retain(|(old, _)| *old != k);
                input.env.push((k, v));
            }
        } else if let Some(url) = url {
            (input.transport, input.url, input.headers) = (url_transport(c), Some(url.into()), text_map(c.get("headers")));
        } else {
            notes.push(format!("MCP server \"{name}\" in {file} has no command or URL, so it was skipped."));
            continue;
        }
        let i = &input;
        let env_vars = vars_in(i.command.iter().chain(&i.args).chain(&i.url).chain(i.env.iter().chain(&i.headers).map(|x| &x.1)));
        out.push(McpScan { input, env_vars });
    }
    out
}

fn mcp_file(path: &Path, notes: &mut Vec<String>) -> Result<Vec<McpScan>> {
    Ok(read_object(path)?.map_or(vec![], |v| mcp_from_object(&v, &base(path), notes)))
}

fn plugin(root: &Path, manifest: &Value, format: &'static str) -> PluginScan {
    let or = |k: &str, d: String| manifest.get(k).filter(|v| !v.is_null()).map_or(d, js_string);
    PluginScan {
        name: or("name", base(root)), description: or("description", String::new()), root: root.into(), format, skills: vec![], mcp: vec![], notes: vec![],
    }
}

fn scan_claude(root: &Path, manifest: &Value) -> Result<PluginScan> {
    let mut p = plugin(root, manifest, "claude");
    let declared = match &manifest["skills"] {
        Value::Array(a) => a.iter().map(js_string).collect(),
        Value::String(s) => vec![s.clone()],
        _ => vec![],
    };
    let mut dirs: Vec<PathBuf> = declared.iter().filter_map(|rel| inside(root, rel)).collect();
    if dirs.is_empty() {
        dirs.push(root.join("skills"));
    }
    for d in dirs {
        match skill_at(&d)? {
            Some(s) => p.skills.push(s),
            None => p.skills.extend(skills_in(&d)?),
        }
    }
    p.mcp = match &manifest["mcpServers"] {
        Value::String(rel) => inside(root, rel).map_or(Ok(vec![]), |f| mcp_file(&f, &mut p.notes))?,
        m if m.is_object() || m.is_array() => mcp_from_object(m, "plugin.json", &mut p.notes),
        _ => mcp_file(&root.join(".mcp.json"), &mut p.notes)?,
    };
    let only = [("commands", "slash commands"), ("agents", "subagents"), ("hooks", "hooks")];
    let only: Vec<&str> = only.iter().filter(|(d, _)| root.join(d).is_dir() || manifest.get(d).is_some()).map(|x| x.1).collect();
    if !only.is_empty() {
        p.notes.push(format!(
            "Plugin \"{}\" also contains {}. Those parts are Claude Code-specific, so they are not shared with other agents.",
            p.name,
            only.join(", ")
        ));
    }
    Ok(p)
}

fn plugin_at(dir: &Path) -> Result<Option<PluginScan>> {
    if let Some(m) = read_object(&dir.join(".claude-plugin").join("plugin.json"))? {
        return scan_claude(dir, &m).map(Some);
    }
    if let Some(m) = read_object(&dir.join("gemini-extension.json"))? {
        let mut p = plugin(dir, &m, "gemini");
        p.mcp = mcp_from_object(&m["mcpServers"], "gemini-extension.json", &mut p.notes);
        if truthy(m.get("contextFileName")) || dir.join("GEMINI.md").exists() {
            p.notes.push(format!("The GEMINI.md context file from \"{}\" is not shared.", p.name));
        }
        p.skills = skills_in(&dir.join("skills"))?;
        return Ok(Some(p));
    }
    if let Some(m) = read_object(&dir.join("plugin.json"))?.filter(|m| m["name"].is_string()) {
        let mut p = plugin(dir, &m, "antigravity");
        p.mcp = mcp_file(&dir.join("mcp_config.json"), &mut p.notes)?;
        p.skills = skills_in(&dir.join("skills"))?;
        return Ok(Some(p));
    }
    Ok(None)
}

/// Recognizes the plugins and skills in a folder.
pub fn scan_folder(dir: &Path, title: Option<&str>) -> Result<ScanResult> {
    let mut out = ScanResult { title: title.map_or_else(|| base(dir), str::to_owned), ..Default::default() };
    if let Some(s) = skill_at(dir)? {
        out.title = s.name.clone();
        out.skills.push(s);
        return Ok(out);
    }
    if let Some(p) = plugin_at(dir)? {
        out.title = p.name.clone();
        out.plugins.push(p);
        return Ok(out);
    }
    let market = read_object(&dir.join(".claude-plugin").join("marketplace.json"))?;
    if let Some((market, entries)) = market.as_ref().and_then(|m| Some((m, m["plugins"].as_array()?))) {
        for e in entries {
            let Some(p) = text(e, "source").and_then(|s| inside(dir, s)) else {
                let name = e.get("name").filter(|n| !n.is_null()).map_or("?".into(), js_string);
                out.notes.push(format!("Plugin \"{name}\" lives in another repo, so it was skipped. Import that repo separately."));
                continue;
            };
            out.plugins.push(match plugin_at(&p)? {
                Some(found) => found,
                // A marketplace may describe the plugin in its own entry, without plugin.json.
                None => {
                    let keys = ["name", "description", "skills", "mcpServers"];
                    scan_claude(&p, &Value::Object(keys.iter().filter_map(|k| Some((k.to_string(), e.get(k)?.clone()))).collect::<Map<_, _>>()))?
                }
            });
        }
        if let Some(name) = market.get("name").filter(|n| !n.is_null()) {
            out.title = js_string(name);
        }
        return Ok(out);
    }
    out.skills = skills_in(dir)?;
    out.skills.extend(skills_in(&dir.join("skills"))?);
    out.plugins = subdirs(dir).iter().filter_map(|d| plugin_at(d).transpose()).collect::<Result<_>>()?;
    if out.skills.is_empty() && out.plugins.is_empty() {
        return Err("No recognizable skill (SKILL.md) or plugin (plugin.json) in this source.".into());
    }
    Ok(out)
}

// ---------- Sources: zip and Git ----------

pub fn new_temp_dir(parent: Option<&Path>) -> Result<PathBuf> {
    let mut b = tempfile::Builder::new();
    b.prefix(TEMP_PREFIX);
    let dir = match parent {
        Some(p) => b.tempdir_in(p),
        None => b.tempdir(),
    };
    Ok(dir.map_err(|e| e.to_string())?.keep())
}

/// Deletes a temporary import folder, given that folder or one below it. Any other folder is left alone.
pub fn remove_temp(dir: &Path) {
    if let Some(top) = dir.ancestors().filter(|d| base(d).starts_with(TEMP_PREFIX)).last() {
        let _ = fs::remove_dir_all(top);
    }
}

/// Unpacks a .zip, .skill or .plugin file to a new temporary folder. Nothing is written outside that folder.
pub fn extract_zip(file: &Path, parent: Option<&Path>) -> Result<PathBuf> {
    let f = File::open(file).map_err(|e| io_text(&e, file))?;
    if f.metadata().map_err(|e| io_text(&e, file))?.len() > MAX_ZIP_BYTES {
        return Err("Zip file is too large (100 MB maximum).".into());
    }
    let mut zip = zip::ZipArchive::new(f).map_err(|_| "This file is not a valid zip.")?;
    if zip.len() > MAX_ZIP_ENTRIES {
        return Err("Zip file contains too many files.".into());
    }
    let out = new_temp_dir(parent)?;
    if let Err(e) = unpack(&mut zip, &out) {
        remove_temp(&out);
        return Err(e);
    }
    // A zip often has one folder around everything.
    let items: Vec<_> = fs::read_dir(&out).map_err(|e| io_text(&e, &out))?.flatten().filter(|e| e.file_name() != "__MACOSX" && e.file_name() != ".DS_Store").collect();
    Ok(match &items[..] {
        [one] if one.path().is_dir() => one.path(),
        _ => out,
    })
}

fn unpack(zip: &mut zip::ZipArchive<File>, out: &Path) -> Result<()> {
    let mut left = MAX_ZIP_BYTES * 3;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|_| "This file is not a valid zip.")?;
        let name = entry.name().map_err(|_| "This file is not a valid zip.")?.into_owned();
        if name.ends_with('/') {
            continue;
        }
        let target = safe_target(out, &name).ok_or_else(|| format!("Unsafe zip contents: {name}"))?;
        // Counted while unpacking: the size written in the zip can be a lie.
        let mut data = vec![];
        entry.take(left + 1).read_to_end(&mut data).map_err(|_| "This file is not a valid zip.")?;
        left = left.checked_sub(data.len() as u64).ok_or("Zip contents are too large after extraction.")?;
        make_dir(target.parent().unwrap_or(out))?;
        // A link in a zip becomes a normal file, so it cannot point outside.
        fs::write(&target, data).map_err(|e| io_text(&e, &target))?;
    }
    Ok(())
}

/// Absolute names lose their leading slash; a name that climbs out of the folder is refused.
fn safe_target(out: &Path, name: &str) -> Option<PathBuf> {
    let rel = Path::new(name.trim_start_matches(['/', '\\']));
    let mut depth = 0i32;
    for c in rel.components() {
        match c {
            Component::Normal(_) => depth += 1,
            Component::ParentDir => depth -= 1,
            Component::CurDir => {}
            _ => return None,
        }
        if depth < 0 {
            return None;
        }
    }
    (depth > 0).then(|| resolve(out, rel))
}

#[derive(Debug, PartialEq)]
pub struct GitSource {
    pub url: String,
    pub branch: Option<String>,
    pub subdir: Option<String>,
}

/// Only https addresses. A GitHub address like …/tree/<branch>/<folder> is split into its parts.
pub fn parse_git_url(address: &str) -> Result<GitSource> {
    let u = Url::parse(crate::util::trim(address)).map_err(|_| "Invalid address. Example: https://github.com/owner/repo")?;
    if u.scheme() != "https" {
        return Err("Only https:// addresses are supported.".into());
    }
    if !u.username().is_empty() || u.password().is_some_and(|p| !p.is_empty()) {
        return Err("Do not include a username or password in the address.".into());
    }
    let parts: Vec<&str> = u.path().split('/').filter(|p| !p.is_empty()).collect();
    if let (Some("github.com"), [owner, repo, rest @ ..]) = (u.host_str(), &parts[..]) {
        let url = format!("https://github.com/{owner}/{}.git", repo.strip_suffix(".git").unwrap_or(repo));
        let plain = |s: &str| decode(s).ok_or("Invalid address. Example: https://github.com/owner/repo");
        if let ["tree", branch, dir @ ..] = rest {
            let dir = dir.iter().map(|d| plain(d)).collect::<std::result::Result<Vec<_>, _>>()?.join("/");
            return Ok(GitSource { url, branch: Some(plain(branch)?), subdir: Some(dir).filter(|d| !d.is_empty()) });
        }
        return Ok(GitSource { url, branch: None, subdir: None });
    }
    Ok(GitSource { url: u.into(), branch: None, subdir: None })
}

/// `decodeURIComponent`.
fn decode(s: &str) -> Option<String> {
    let mut out = vec![];
    let mut b = s.bytes();
    while let Some(c) = b.next() {
        if c == b'%' {
            let hex = [b.next()?, b.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(c);
        }
    }
    String::from_utf8(out).ok()
}

/// The folder in a downloaded repo. One outside the repo is refused.
pub fn git_subdir(clone: &Path, subdir: Option<&str>) -> Result<PathBuf> {
    let Some(sub) = subdir.filter(|s| !s.is_empty()) else { return Ok(clone.into()) };
    inside(clone, sub).filter(|p| p.is_dir()).ok_or_else(|| format!("Folder \"{sub}\" does not exist in that repo."))
}

/// What the import window shows.
pub fn preview(id: &str, scan: &ScanResult, source: &str, marks: Value) -> Value {
    json!({ "id": id, "title": scan.title, "source": source, "notes": scan.notes, "skills": marks["skills"], "plugins": marks["plugins"] })
}
