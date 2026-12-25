//! The official list of agents that speak ACP (https://github.com/agentclientprotocol/registry), and their installation
//! into the tools folder of Nayaka: an archive for this system, an npm package (needs Node.js) or a Python package (uv).

use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use nayaka_data::registry::Env;
use nayaka_data::util::{self, Result, by_name, cut16, inside, list, make_dir, tail16, text, trim};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::agents::npm_entry;
use crate::command::{Finder, args};

pub const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
/// Tells the newest version of an npm package at `<package>/latest`.
pub const NPM_URL: &str = "https://registry.npmjs.org/";
const MAX_REGISTRY: u64 = 1024 * 1024;
const MAX_ARCHIVE: u64 = 600 * 1024 * 1024;
const MAX_AGENTS: usize = 500;
const MAX_ICON: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Binary,
    Npx,
    Uvx,
}

impl Method {
    pub fn name(self) -> &'static str {
        match self {
            Method::Binary => "binary",
            Method::Npx => "npx",
            Method::Uvx => "uvx",
        }
    }
}

/// How to run an installed agent.
#[derive(Debug, Clone, PartialEq)]
pub struct Installed {
    pub command: String,
    pub args: Vec<String>,
    pub env: Map<String, Value>,
    /// The command is a JavaScript file.
    pub node: bool,
}

fn is(pattern: &str, s: &str) -> bool {
    Regex::new(pattern).is_ok_and(|r| r.is_match(s))
}

fn word(v: &Value, max: usize) -> Option<&str> {
    v.as_str().filter(|s| util::len16(s) <= max).map(trim).filter(|s| !s.is_empty())
}

fn https(v: &Value) -> Option<&str> {
    let s = word(v, 2048)?;
    let u = Url::parse(s).ok()?;
    (u.scheme() == "https" && u.username().is_empty() && u.password().is_none()).then_some(s)
}

/// Copies "args" and "env" when they are fine. False: something is wrong with them.
fn copy_run(from: &Value, to: &mut Value) -> bool {
    if let Some(a) = from.get("args") {
        let good = a.as_array().is_some_and(|l| l.len() <= 64 && l.iter().all(|x| x.as_str().is_some_and(|s| util::len16(s) <= 1024)));
        if !good {
            return false;
        }
        to["args"] = a.clone();
    }
    if let Some(e) = from.get("env") {
        let fine = |(k, v): (&String, &Value)| is("^[A-Za-z_][A-Za-z0-9_]{0,127}$", k) && v.as_str().is_some_and(|s| util::len16(s) <= 1024);
        if !e.as_object().is_some_and(|o| o.iter().all(fine)) {
            return false;
        }
        to["env"] = e.clone();
    }
    true
}

fn binary(v: &Value) -> Option<Value> {
    let mut out = json!({ "archive": https(&v["archive"])?, "cmd": word(&v["cmd"], 1024)? });
    if let Some(sha) = v.get("sha256") {
        out["sha256"] = sha.as_str().filter(|s| is("^[a-fA-F0-9]{64}$", s))?.to_lowercase().into();
    }
    copy_run(v, &mut out).then_some(out)
}

fn package(v: &Value, pattern: &str) -> Option<Value> {
    let mut out = json!({ "package": word(&v["package"], 256).filter(|p| is(pattern, p))? });
    copy_run(v, &mut out).then_some(out)
}

/// One entry of the registry, or None when it does not pass the checks.
pub fn parse_agent(o: &Value) -> Option<Value> {
    const NUMBER: &str = r"v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$";
    let id = word(&o["id"], 128).filter(|s| good_id(s))?;
    let version = word(&o["version"], 128).filter(|s| is("^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$", s))?;
    let d = &o["distribution"];
    let mut dist = Map::new();
    let targets: Map<String, Value> = d["binary"].as_object().into_iter().flatten().filter_map(|(t, v)| Some((t.clone(), binary(v)?))).collect();
    if !targets.is_empty() {
        dist.insert("binary".into(), targets.into());
    }
    if let Some(p) = package(&d["npx"], &format!(r"(?i)^(?:@[^/@\s]+/[^@\s]+|[a-z0-9][a-z0-9._-]*)@{NUMBER}")) {
        dist.insert("npx".into(), p);
    }
    if let Some(p) = package(&d["uvx"], &format!(r"(?i)^[a-z0-9][a-z0-9._-]*(?:@|==){NUMBER}")) {
        dist.insert("uvx".into(), p);
    }
    if dist.is_empty() {
        return None;
    }
    let about = cut16(text(o, "description").unwrap_or_default(), 1024);
    let mut out = json!({ "id": id, "name": word(&o["name"], 160)?, "version": version, "description": about });
    for key in ["website", "repository", "icon"] {
        if let Some(u) = https(&o[key]) {
            out[key] = u.into();
        }
    }
    if let Some(l) = word(&o["license"], 128) {
        out["license"] = l.into();
    }
    let authors: Vec<&Value> = list(o, "authors").iter().filter(|a| a.is_string()).take(16).collect();
    if !authors.is_empty() {
        out["authors"] = json!(authors);
    }
    out["distribution"] = dist.into();
    Some(out)
}

pub fn parse_registry(json: &str) -> Result<Vec<Value>> {
    let data: Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let all = data["agents"].as_array().ok_or("Unknown ACP Registry format.")?;
    let mut out: Vec<Value> = all.iter().take(MAX_AGENTS).filter_map(parse_agent).collect();
    out.sort_by(|a, b| by_name(text(a, "name").unwrap_or_default(), text(b, "name").unwrap_or_default()));
    Ok(out)
}

/// Name of this system in the registry, e.g. "windows-x86_64".
pub fn target() -> String {
    let os = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    format!("{os}-{}", std::env::consts::ARCH)
}

/// The archive for a system. A Mac with Apple silicon can also run the Intel one.
fn archive<'a>(agent: &'a Value, target: &str) -> Option<&'a Value> {
    let all = &agent["distribution"]["binary"];
    all.get(target).or_else(|| all.get("darwin-x86_64").filter(|_| target == "darwin-aarch64"))
}

/// An archive for this system first, then npm, then uv.
pub fn pick_method(agent: &Value, target: &str) -> Option<Method> {
    let has = |key: &str| agent["distribution"].get(key).is_some();
    if archive(agent, target).is_some() {
        Some(Method::Binary)
    } else if has("npx") {
        Some(Method::Npx)
    } else {
        has("uvx").then_some(Method::Uvx)
    }
}

/// Where the program of an agent is downloaded from.
pub fn source(agent: &Value, target: &str) -> Option<String> {
    Some(match pick_method(agent, target)? {
        Method::Binary => archive(agent, target)?["archive"].as_str()?.split('/').nth(2)?.into(),
        Method::Npx => "npmjs.com".into(),
        Method::Uvx => "pypi.org".into(),
    })
}

pub type Download<'a> = &'a dyn Fn(&str) -> Result<Vec<u8>>;

/// Downloads the registry, a logo, the facts of an npm package or an archive.
pub fn download(url: &str) -> Result<Vec<u8>> {
    let small = url == REGISTRY_URL || url.ends_with(".svg") || url.starts_with(NPM_URL);
    let (max, limit) = if small { (MAX_REGISTRY, 30) } else { (MAX_ARCHIVE, 20 * 60) };
    let agent: ureq::Agent = ureq::Agent::config_builder().https_only(true).timeout_global(Some(Duration::from_secs(limit))).build().into();
    let failed = |e: ureq::Error| format!("Failed to download {url} ({e}).");
    let mut res = agent.get(url).call().map_err(failed)?;
    res.body_mut().with_config().limit(max).read_to_vec().map_err(failed)
}

pub fn fetch(get: Download) -> Result<Vec<Value>> {
    let raw = get(REGISTRY_URL).map_err(|e| format!("Could not open the ACP Registry. Check your internet connection. ({e})"))?;
    parse_registry(&String::from_utf8_lossy(&raw))
}

fn icon_file(tools: &Path, id: &str) -> Option<PathBuf> {
    good_id(id).then(|| tools.join("icons").join(format!("{id}.svg")))
}

/// The logo of a registry agent, when it was downloaded before.
pub fn saved_icon(tools: &Path, id: &str) -> Option<String> {
    util::read(&icon_file(tools, id)?).ok()
}

/// A plain drawing: nothing that runs or loads something else.
fn clean_icon(raw: &[u8]) -> Option<&str> {
    static BAD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<script|<foreignobject|<image|<style|<!entity|<!doctype|href\s*=|javascript:|\bon[a-z]+\s*=").expect("pattern"));
    let s = std::str::from_utf8(raw).ok().map(trim).filter(|s| s.len() <= MAX_ICON && s.ends_with("</svg>"))?;
    ((s.starts_with("<svg") || s.starts_with("<?xml")) && !BAD.is_match(s)).then_some(s)
}

/// Downloads the logos of these registry agents and keeps them. One that fails is left out: the app shows a letter.
pub fn fetch_icons(agents: &[Value], tools: &Path, get: impl Fn(&str) -> Result<Vec<u8>> + Sync) -> Map<String, Value> {
    let one = |a: &Value| {
        let (id, url) = (text(a, "id")?, text(a, "icon")?);
        let raw = get(url).ok()?;
        let icon = clean_icon(&raw)?;
        let file = icon_file(tools, id)?;
        make_dir(file.parent()?).and_then(|()| util::write_atomic(&file, icon.as_bytes())).ok()?;
        Some((id.to_owned(), Value::from(icon)))
    };
    let (one, share) = (&one, agents.len().div_ceil(6).max(1));
    std::thread::scope(|s| {
        let all: Vec<_> = agents.chunks(share).map(|part| s.spawn(move || part.iter().filter_map(one).collect::<Vec<_>>())).collect();
        all.into_iter().flat_map(|t| t.join().unwrap_or_default()).collect()
    })
}

/// Runs a command and passes its output on.
pub fn run(command: &str, own: &[String], cwd: &Path, env: &Env, log: &(dyn Fn(&str) + Sync)) -> Result<()> {
    let mut cmd = std::process::Command::new(command);
    cmd.args(own).current_dir(cwd).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    let mut child = cmd.spawn().map_err(|e| format!("{command}: {e}"))?;
    let tail = std::sync::Mutex::new(String::new());
    let read = |mut from: Box<dyn Read + Send>| {
        let mut buf = [0u8; 8192];
        while let Ok(n @ 1..) = from.read(&mut buf) {
            let t = String::from_utf8_lossy(&buf[..n]);
            log(&t);
            let mut all = util::lock(&tail);
            *all = tail16(&format!("{all}{t}"), 4000).to_owned();
        }
    };
    let (out, err) = (child.stdout.take(), child.stderr.take());
    std::thread::scope(|s| {
        let read = &read;
        if let Some(out) = out {
            s.spawn(move || read(Box::new(out)));
        }
        if let Some(err) = err {
            s.spawn(move || read(Box::new(err)));
        }
    });
    let status = child.wait().map_err(|e| e.to_string())?;
    if status.success() {
        return Ok(());
    }
    let tail = util::lock(&tail);
    let lines: Vec<&str> = trim(&tail).lines().collect();
    Err(format!("{command} exited with code {}.\n{}", status.code().unwrap_or(1), lines[lines.len().saturating_sub(6)..].join("\n")))
}

fn within(root: &Path, rel: &str) -> Result<PathBuf> {
    inside(root, rel).ok_or(format!("Path \"{rel}\" is outside the agent folder."))
}

fn extract(data: &[u8], url: &str, dir: &Path, cmd: &str, env: &Env) -> Result<()> {
    let name = Url::parse(url).map(|u| u.path().to_lowercase()).unwrap_or_default();
    if name.ends_with(".zip") {
        // Refuses entries that point outside the folder.
        return zip::ZipArchive::new(Cursor::new(data)).and_then(|mut z| z.extract(dir)).map_err(|e| e.to_string());
    }
    let ends = |all: &[&str]| all.iter().any(|e| name.ends_with(e));
    let flag = if ends(&[".tar.gz", ".tgz"]) {
        "-xzf"
    } else if ends(&[".tar.bz2", ".tbz2"]) {
        "-xjf"
    } else {
        // A program without an archive.
        let p = within(dir, cmd)?;
        make_dir(p.parent().unwrap_or(dir))?;
        return fs::write(&p, data).map_err(|e| util::io_text(&e, &p));
    };
    // Windows 10 and newer have tar too. tar refuses absolute paths and "..".
    let file = dir.join(format!(".download-{}", Uuid::new_v4()));
    fs::write(&file, data).map_err(|e| util::io_text(&e, &file))?;
    let tar = if cfg!(windows) { format!("{}\\System32\\tar.exe", env.get("SystemRoot").map_or("C:\\Windows", String::as_str)) } else { "tar".into() };
    let done = run(&tar, &args(&[flag, &file.to_string_lossy(), "-C", &dir.to_string_lossy()]), dir, env, &|_| {});
    let _ = fs::remove_file(&file);
    done
}

#[cfg(unix)]
fn make_runnable(p: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(0o755)).map_err(|e| util::io_text(&e, p))
}
#[cfg(not(unix))]
fn make_runnable(_: &Path) -> Result<()> {
    Ok(())
}

/// Installs an agent of the registry. An older copy of the same version is replaced only after the new one works.
/// Blocks: run it outside async code.
pub fn install(agent: &Value, target: &str, tools: &Path, env: &Env, get: Download, log: &(dyn Fn(&str) + Sync)) -> Result<Installed> {
    let own = |key: &str| text(agent, key).unwrap_or_default();
    let (id, name, version) = (own("id"), own("name"), own("version"));
    let method = pick_method(agent, target).ok_or(format!("{name} is not available for this system yet."))?;
    let how = |v: &Value| (list(v, "args").iter().filter_map(Value::as_str).map(Into::into).collect::<Vec<String>>(), v["env"].as_object().cloned().unwrap_or_default());
    let find = Finder::here(env);
    if method == Method::Uvx {
        let d = &agent["distribution"]["uvx"];
        let uvx = find.resolve("uvx", vec![]).map_err(|_| format!("{name} runs with uv. Install uv first (https://docs.astral.sh/uv/), then reopen Nayaka."))?;
        let (more, env) = how(d);
        return Ok(Installed { command: uvx.command, args: [args(&[text(d, "package").unwrap_or_default()]), more].concat(), env, node: false });
    }
    let root = tools.join(id);
    let (last, tmp) = (root.join(version), root.join(format!(".install-{}", Uuid::new_v4())));
    make_dir(&tmp)?;
    let work = || {
        let out = if method == Method::Binary {
            let b = archive(agent, target).ok_or("Unknown ACP Registry format.")?;
            let (url, cmd) = (text(b, "archive").unwrap_or_default(), text(b, "cmd").unwrap_or_default());
            log(&format!("Downloading {url}\n"));
            let data = get(url)?;
            if let Some(want) = text(b, "sha256") {
                let got: String = Sha256::digest(&data).iter().map(|x| format!("{x:02x}")).collect();
                if got != want {
                    return Err(format!("Downloaded file {name} does not match the SHA-256 in the registry. Installation cancelled."));
                }
            }
            extract(&data, url, &tmp, cmd, env)?;
            let exe = within(&tmp, cmd)?;
            if !exe.is_file() {
                return Err(format!("Program {cmd} was not found in the {name} archive."));
            }
            make_runnable(&exe)?;
            let (args, env) = how(b);
            Installed { command: within(&last, cmd)?.to_string_lossy().into_owned(), args, env, node: false }
        } else {
            let d = &agent["distribution"]["npx"];
            let spec = text(d, "package").unwrap_or_default();
            util::write_atomic(&tmp.join("package.json"), br#"{"name":"nayaka-agent","private":true}"#)?;
            let own = args(&["install", "--no-audit", "--no-fund", "--omit=dev", "--prefix", &tmp.to_string_lossy(), spec]);
            log(&format!("npm {}\n", own.join(" ")));
            let npm = find
                .resolve("npm", own)
                .map_err(|_| format!("{name} is installed through npm. Install Node.js from https://nodejs.org (LTS version), then try again."))?;
            run(&npm.command, &npm.args, &tmp, env, log)?;
            let package = npm_name(spec);
            let bin = npm_entry(&tmp.join("node_modules").join(package), package)?;
            let node = runs_on_node(&bin)?;
            let rel = bin.strip_prefix(&tmp).map_err(|e| e.to_string())?;
            let (args, env) = how(d);
            Installed { command: last.join(rel).to_string_lossy().into_owned(), args, env, node }
        };
        util::remove(&last)?;
        fs::rename(&tmp, &last).map_err(|e| util::io_text(&e, &last))?;
        log(&format!("{name} {version} installed.\n"));
        Ok(out)
    };
    let done = work();
    if done.is_err() {
        let _ = util::remove(&tmp);
    }
    done
}

fn runs_on_node(bin: &Path) -> Result<bool> {
    static SHEBANG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#!.*\bnode\b").expect("pattern"));
    let ext = bin.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    if ["js", "cjs", "mjs"].contains(&ext.as_str()) {
        return Ok(true);
    }
    let mut start = vec![];
    fs::File::open(bin).and_then(|f| f.take(200).read_to_end(&mut start)).map_err(|e| util::io_text(&e, bin))?;
    Ok(SHEBANG.is_match(&String::from_utf8_lossy(&start)))
}

/// "@scope/name@1.2.3" without the version.
pub fn npm_name(spec: &str) -> &str {
    spec.rfind('@').filter(|at| *at > 0).map_or(spec, |at| &spec[..at])
}

fn good_id(id: &str) -> bool {
    is("^[a-z0-9][a-z0-9._-]{0,127}$", id)
}

/// Deletes an agent, or only one version of it, from the tools folder.
pub fn remove_files(tools: &Path, id: &str, version: Option<&str>) {
    if good_id(id) && version.is_none_or(|v| is("^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$", v)) {
        let dir = tools.join(id);
        let _ = util::remove(&version.map_or(dir.clone(), |v| dir.join(v)));
    }
}
