//! MCP servers and skills: one list, handed to every agent in its own form.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;
use uuid::Uuid;

use crate::importer::{PluginScan, ScanResult, SkillScan};
use crate::secrets::SecretBox;
use crate::util::{Result, copy_tree, io_text, js_string, make_dir, parse_json, read, remove, squeeze, text, trim, write_pretty};

pub const AGENT_IDS: [&str; 4] = ["claude", "codex", "antigravity", "opencode"];
/// Only a skill folder with this file may be changed or deleted by the app.
pub const MANAGED_MARKER: &str = ".aruniklabs-managed";
const MARKER_TEXT: &str = "Installed by Nayaka. This folder is removed/replaced automatically when the skill is removed.\n";
const PLUGIN_ROOT: &str = "${CLAUDE_PLUGIN_ROOT}";

pub type Env = HashMap<String, String>;
type Texts = Vec<(String, String)>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Secret {
    Enc { enc: String },
    /// Only in old files.
    Plain { plain: String },
}

type Secrets = Map<String, Value>;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredMcp {
    id: String,
    name: String,
    transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<Secrets>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<Secrets>,
    agents: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSkill {
    name: String,
    #[serde(default)]
    description: String,
    agents: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredPlugin {
    name: String,
    description: String,
    format: String,
    source: String,
    skills: Vec<String>,
    /// Ids of the MCP servers of this plugin.
    mcp: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    version: u32,
    mcp_servers: Vec<StoredMcp>,
    skills: Vec<StoredSkill>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plugins: Option<Vec<StoredPlugin>>,
}

/// An MCP server as the user or a config file describes it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct McpInput {
    pub name: String,
    /// "stdio", "http" or "sse".
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: Texts,
    pub url: Option<String>,
    pub headers: Texts,
    /// Agents that differ from "on".
    pub agents: Map<String, Value>,
}

/// An MCP server for one agent, with its secrets opened. Never sent to the window.
#[derive(Clone, PartialEq)]
pub struct ResolvedMcp {
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: Texts,
    pub url: Option<String>,
    pub headers: Texts,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub added_skills: Vec<String>,
    pub added_mcp: Vec<String>,
    pub skipped: Vec<String>,
}

fn all_agents(value: bool) -> Map<String, Value> {
    AGENT_IDS.iter().map(|a| (a.to_string(), value.into())).collect()
}

/// `{ ...base, ...changes }`, with only known agents and true or false.
fn merged(mut base: Map<String, Value>, changes: &Map<String, Value>) -> Map<String, Value> {
    for a in AGENT_IDS {
        if let Some(v) = changes.get(a).filter(|v| v.is_boolean()) {
            base.insert(a.into(), v.clone());
        }
    }
    base
}

fn regex(re: &str) -> Regex {
    Regex::new(re).expect("pattern is valid")
}

/// Name and description from the start of SKILL.md.
pub fn skill_meta(md: &str) -> (Option<String>, Option<String>) {
    static HEAD: LazyLock<Regex> = LazyLock::new(|| regex(r"^---\r?\n((?s:.*?))\r?\n---"));
    static LINE: LazyLock<Regex> = LazyLock::new(|| regex(r"^(name|description)\s*:\s*(.*)$"));
    let (mut name, mut description) = (None, None);
    for line in HEAD.captures(md).map_or("", |m| m.get(1).map_or("", |g| g.as_str())).lines() {
        if let Some(kv) = LINE.captures(line) {
            let v = trim(&kv[2]);
            let v = v.strip_prefix(['"', '\'']).unwrap_or(v);
            let v = v.strip_suffix(['"', '\'']).unwrap_or(v).to_owned();
            *(if &kv[1] == "name" { &mut name } else { &mut description }) = Some(v);
        }
    }
    (name, description)
}

/// The name a skill gets: from SKILL.md, or else its folder.
pub fn skill_name(meta: Option<String>, dir: &Path) -> String {
    let name = meta.unwrap_or_else(|| dir.file_name().unwrap_or_default().to_string_lossy().into_owned());
    squeeze(&trim(&name).to_lowercase(), "-")
}

fn good_name(name: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[a-z0-9][a-z0-9._-]{0,63}$"));
    RE.is_match(name)
}

/// Fills `${NAME}` and `${NAME:-default}` from the environment. A missing one becomes empty (or its default).
pub fn expand_vars(value: &str, env: &Env) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| regex(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}"));
    RE.replace_all(value, |m: &Captures| env.get(&m[1]).cloned().unwrap_or_else(|| m.get(2).map_or("", |d| d.as_str()).to_owned())).into_owned()
}

/// Folder name for a plugin. A name of only dots would point at the folder above, so it is replaced.
fn safe_dir_name(name: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| regex(r"[^a-z0-9._-]+"));
    let name = RE.replace_all(&name.to_lowercase(), "-").trim_matches('-').to_owned();
    if name.chars().all(|c| c == '.') { "plugin".into() } else { name }
}

fn same_name(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

pub struct Registry {
    data_dir: PathBuf,
    home: PathBuf,
    env: Env,
    secrets: Arc<dyn SecretBox>,
    data: Stored,
}

impl Registry {
    pub fn new(data_dir: PathBuf, home: PathBuf, env: Env, secrets: Arc<dyn SecretBox>) -> Result<Self> {
        make_dir(&data_dir)?;
        let file = data_dir.join("registry.json");
        let (raw, moved) = if file.exists() {
            let mut raw = parse_json(&read(&file)?)?;
            let moved = drop_gemini(&mut raw);
            (raw, moved)
        } else {
            (json!({ "version": 1, "mcpServers": [], "skills": [] }), false)
        };
        let data = serde_json::from_value(raw).map_err(|e| format!("registry.json could not be read: {e}"))?;
        let reg = Registry { data_dir, home, env, secrets, data };
        if moved {
            for s in &reg.data.skills {
                let old = reg.home.join(".gemini").join("skills").join(&s.name);
                if good_name(&s.name) && old.join(MANAGED_MARKER).exists() {
                    remove(&old)?;
                }
                if reg.skill_store(&s.name).exists() {
                    reg.sync_skill(s)?;
                }
            }
            reg.save(&reg.data)?;
        }
        Ok(reg)
    }

    fn skill_store(&self, name: &str) -> PathBuf {
        self.data_dir.join("skills").join(name)
    }

    pub fn agent_config_dir(&self, agent: &str) -> PathBuf {
        let set = |k: &str| self.env.get(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        match agent {
            "claude" => set("CLAUDE_CONFIG_DIR").unwrap_or_else(|| self.home.join(".claude")),
            "codex" => set("CODEX_HOME").unwrap_or_else(|| self.home.join(".codex")),
            "opencode" => self.home.join(".config").join("opencode"),
            _ => self.home.join(".gemini").join("antigravity-cli"),
        }
    }

    pub fn skill_dir(&self, agent: &str) -> PathBuf {
        self.agent_config_dir(agent).join("skills")
    }

    /// Where Claude Code keeps its personal MCP servers.
    pub fn claude_settings(&self) -> PathBuf {
        let own = self.env.get("CLAUDE_CONFIG_DIR").is_some_and(|v| !v.is_empty());
        if own { self.agent_config_dir("claude").join(".claude.json") } else { self.home.join(".claude.json") }
    }

    pub fn skill_names(&self) -> Vec<String> {
        self.data.skills.iter().map(|s| s.name.clone()).collect()
    }

    fn save(&self, data: &Stored) -> Result<()> {
        write_pretty(&self.data_dir.join("registry.json"), data)
    }

    // ---------- Secrets ----------

    /// Errors of the keyring are dropped: they can contain the value.
    fn try_encrypt(&self, value: &str) -> Option<String> {
        if !self.secrets.available() {
            return None;
        }
        self.secrets.encrypt(value).ok().filter(|c| !c.is_empty())
    }

    fn seal(&self, values: &Texts) -> Result<Secrets> {
        values
            .iter()
            .map(|(k, v)| {
                let enc = self.try_encrypt(v).ok_or(crate::secrets::NOT_SAVED)?;
                Ok((k.clone(), json!({ "enc": enc })))
            })
            .collect()
    }

    fn open(&self, server: &str, values: &Option<Secrets>) -> Result<Texts> {
        let one = |(k, v): (&String, &Value)| {
            let secret = serde_json::from_value(v.clone()).map_err(|_| crate::secrets::UNREADABLE.to_owned());
            let opened = secret.and_then(|s| match s {
                Secret::Enc { enc } => self.secrets.decrypt(&enc),
                Secret::Plain { plain } => Ok(plain),
            });
            opened.map(|v| (k.clone(), expand_vars(&v, &self.env))).map_err(|e| format!("MCP server \"{server}\", {k}: {e}"))
        };
        values.iter().flatten().map(one).collect()
    }

    // ---------- View ----------

    pub fn view(&self) -> Value {
        let d = &self.data;
        let plugins = d.plugins.iter().flatten().map(|p| {
            json!({
                "name": p.name, "description": p.description, "format": p.format, "source": p.source,
                "skills": p.skills.iter().filter(|n| d.skills.iter().any(|s| s.name == **n)).collect::<Vec<_>>(),
                "mcpServers": p.mcp.iter().filter_map(|id| d.mcp_servers.iter().find(|m| m.id == *id)).map(|m| &m.name).collect::<Vec<_>>(),
            })
        });
        json!({
            // The keyring can be there and still be locked, so this really encrypts something.
            "secretsEncrypted": self.try_encrypt("nayaka-keyring-check").is_some(),
            "plugins": plugins.collect::<Vec<_>>(),
            "mcpServers": d.mcp_servers.iter().map(server_view).collect::<Vec<_>>(),
            "skills": d.skills.iter().map(|s| self.skill_view(s)).collect::<Vec<_>>(),
        })
    }

    fn skill_view(&self, s: &StoredSkill) -> Value {
        let installed = |a: &&str| {
            let dir = self.skill_dir(a).join(&s.name);
            dir.join(MANAGED_MARKER).exists() && dir.join("SKILL.md").exists()
        };
        json!({
            "name": s.name, "description": s.description, "agents": merged(all_agents(false), &s.agents),
            "blockedFor": AGENT_IDS.iter().filter(|a| self.foreign_skill(a, &s.name)).collect::<Vec<_>>(),
            "installedFor": AGENT_IDS.iter().copied().filter(installed).collect::<Vec<_>>(),
        })
    }

    // ---------- MCP ----------

    pub fn add_mcp(&mut self, input: McpInput) -> Result<Value> {
        Ok(server_view(&self.add_servers(vec![input])?[0]))
    }

    /// All or nothing: one bad server keeps the others out as well.
    fn add_servers(&mut self, inputs: Vec<McpInput>) -> Result<Vec<StoredMcp>> {
        let mut added: Vec<StoredMcp> = vec![];
        for input in inputs {
            let name = trim(&input.name).to_owned();
            if name.is_empty() {
                return Err("MCP server name is required.".into());
            }
            if self.data.mcp_servers.iter().chain(&added).any(|m| same_name(&m.name, &name)) {
                return Err(format!("An MCP server named \"{name}\" already exists."));
            }
            added.push(self.prepare(input, name)?);
        }
        let mut next = self.data.clone();
        next.mcp_servers.extend(added.clone());
        self.save(&next)?;
        self.data = next;
        Ok(added)
    }

    fn prepare(&self, input: McpInput, name: String) -> Result<StoredMcp> {
        let mut m = StoredMcp { id: Uuid::new_v4().to_string(), name, agents: merged(all_agents(true), &input.agents), ..Default::default() };
        if input.transport == "stdio" {
            let command = input.command.as_deref().map(trim).filter(|c| !c.is_empty());
            m.command = Some(command.ok_or("A command to run the MCP server is required.")?.into());
            m.args = Some(input.args.into_iter().filter(|a| !a.is_empty()).collect());
            m.env = Some(self.seal(&input.env)?);
        } else {
            let url = Url::parse(trim(input.url.as_deref().unwrap_or_default())).map_err(|_| "Invalid MCP server URL.")?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err("MCP server URL must be http or https.".into());
            }
            m.url = Some(url.into());
            m.headers = Some(self.seal(&input.headers)?);
        }
        m.transport = input.transport;
        Ok(m)
    }

    /// Adds servers from the JSON that MCP documentation shows: `{"mcpServers": {"name": {...}}}` or the inner object.
    pub fn import_json(&mut self, json: &str) -> Result<Vec<String>> {
        let parsed = parse_json(json).map_err(|_| "The pasted text isn't valid JSON.")?;
        let root = parsed.get("mcpServers").unwrap_or(&parsed).as_object().ok_or("The JSON must contain an \"mcpServers\" object.")?;
        let mut inputs = vec![];
        for (name, c) in root {
            if !c.is_object() && !c.is_array() {
                return Err(format!("Server \"{name}\" content is invalid."));
            }
            let map = |what: &str| match c.get(what) {
                None => Ok(vec![]),
                Some(Value::Object(o)) => Ok(o.iter().map(|(k, v)| (k.clone(), js_string(v))).collect()),
                Some(_) => Err(format!("\"{what}\" on server \"{name}\" must be an object.")),
            };
            let mut input = McpInput { name: name.clone(), ..Default::default() };
            if let Some(command) = text(c, "command") {
                input.args = match c.get("args") {
                    None => vec![],
                    Some(Value::Array(a)) => a.iter().map(js_string).collect(),
                    Some(_) => return Err(format!("\"args\" on server \"{name}\" must be a list.")),
                };
                (input.transport, input.command, input.env) = ("stdio".into(), Some(command.into()), map("env")?);
            } else if let Some(url) = text(c, "url") {
                (input.transport, input.url, input.headers) = (url_transport(c), Some(url.into()), map("headers")?);
            } else {
                return Err(format!("Server \"{name}\" must have a \"command\" or \"url\"."));
            }
            inputs.push(input);
        }
        if inputs.is_empty() {
            return Err("No MCP servers in that JSON.".into());
        }
        Ok(self.add_servers(inputs)?.into_iter().map(|m| m.name).collect())
    }

    pub fn set_mcp_agents(&mut self, id: &str, agents: &Map<String, Value>) -> Result<()> {
        let m = self.data.mcp_servers.iter_mut().find(|m| m.id == id).ok_or("MCP server not found.")?;
        m.agents = merged(std::mem::take(&mut m.agents), agents);
        self.save(&self.data)
    }

    pub fn remove_mcp(&mut self, id: &str) -> Result<()> {
        self.data.mcp_servers.retain(|m| m.id != id);
        self.save(&self.data)
    }

    /// The servers that are on for an agent. `${NAME}` is filled from the environment, like in Claude Code's .mcp.json.
    /// One answer per server: a secret that does not open keeps out only its own server.
    pub fn mcp_for(&self, agent: &str) -> Vec<Result<ResolvedMcp>> {
        let x = |v: &String| expand_vars(v, &self.env);
        let on = self.data.mcp_servers.iter().filter(|m| m.agents.get(agent) == Some(&Value::Bool(true)));
        on.map(|m| {
            Ok(ResolvedMcp {
                name: m.name.clone(),
                transport: m.transport.clone(),
                command: m.command.as_ref().map(x),
                args: m.args.iter().flatten().map(x).collect(),
                env: self.open(&m.name, &m.env)?,
                url: m.url.as_ref().map(x),
                headers: self.open(&m.name, &m.headers)?,
            })
        })
        .collect()
    }

    /// Saved secrets that cannot be opened now, as a text per value ("MCP server …, TOKEN: …"). Never the value.
    pub fn secret_problems(&self) -> Vec<String> {
        let all = self.data.mcp_servers.iter().flat_map(|m| [(&m.name, &m.env), (&m.name, &m.headers)]);
        let each = all.flat_map(|(n, s)| s.iter().flatten().map(move |(k, v)| (n, Some(Map::from_iter([(k.clone(), v.clone())])))));
        each.filter_map(|(name, one)| self.open(name, &one).err()).collect()
    }

    // ---------- Import of plugins and skills ----------

    fn has_skill(&self, name: &str) -> bool {
        self.data.skills.iter().any(|s| s.name == name)
    }
    fn has_mcp(&self, name: &str) -> bool {
        self.data.mcp_servers.iter().any(|m| same_name(&m.name, name))
    }
    fn has_plugin(&self, name: &str) -> bool {
        self.data.plugins.iter().flatten().any(|p| same_name(&p.name, name))
    }

    /// The found items as a preview, with a mark on those that exist already.
    pub fn preview(&self, scan: &ScanResult) -> Value {
        let skill = |s: &SkillScan| json!({ "key": s.name, "name": s.name, "description": s.description, "exists": self.has_skill(&s.name) });
        let plugin = |p: &PluginScan| {
            let mcp = p.mcp.iter().map(|m| {
                let missing: Vec<_> = m.env_vars.iter().filter(|v| self.env.get(*v).is_none_or(String::is_empty)).collect();
                json!({
                    "key": format!("{}::{}", p.name, m.input.name), "name": m.input.name, "transport": m.input.transport,
                    "exists": self.has_mcp(&m.input.name), "missingEnv": missing,
                })
            });
            json!({
                "name": p.name, "description": p.description, "format": p.format, "exists": self.has_plugin(&p.name),
                "skills": p.skills.iter().map(skill).collect::<Vec<_>>(), "mcp": mcp.collect::<Vec<_>>(), "notes": p.notes,
            })
        };
        json!({
            "skills": scan.skills.iter().map(skill).collect::<Vec<_>>(),
            "plugins": scan.plugins.iter().map(plugin).collect::<Vec<_>>(),
        })
    }

    /// Installs the found items for all agents: those in `pick`, or everything. A plugin is copied to the data folder,
    /// so an MCP server that points into it keeps working.
    pub fn import_scan(&mut self, scan: &ScanResult, source: &str, pick: Option<&[String]>) -> Result<Imported> {
        let chosen = |key: &str| pick.is_none_or(|p| p.iter().any(|k| k == key));
        let mut out = Imported::default();
        for s in scan.skills.iter().filter(|s| chosen(&s.name)) {
            self.take_skill(s, &mut out);
        }
        for p in &scan.plugins {
            if self.has_plugin(&p.name) {
                out.skipped.push(format!("Plugin \"{}\" was already imported. Remove it first to reinstall.", p.name));
                continue;
            }
            let mut rec = StoredPlugin {
                name: p.name.clone(), description: p.description.clone(), format: p.format.into(), source: source.into(), skills: vec![], mcp: vec![],
            };
            for s in p.skills.iter().filter(|s| chosen(&s.name)) {
                if self.take_skill(s, &mut out) {
                    rec.skills.push(s.name.clone());
                }
            }
            let mcp: Vec<_> = p.mcp.iter().filter(|m| chosen(&format!("{}::{}", p.name, m.input.name))).collect();
            if !mcp.is_empty() {
                let dest = self.data_dir.join("plugins").join(safe_dir_name(&p.name));
                remove(&dest)?;
                copy_tree(&p.root, &dest, true)?;
                let fill = |v: &String| v.replace(PLUGIN_ROOT, &dest.to_string_lossy());
                for m in mcp {
                    let i = &m.input;
                    if self.has_mcp(&i.name) {
                        out.skipped.push(format!("MCP server \"{}\" already exists, so it was skipped.", i.name));
                        continue;
                    }
                    let filled = McpInput {
                        command: i.command.as_ref().map(fill),
                        args: i.args.iter().map(fill).collect(),
                        env: i.env.iter().map(|(k, v)| (k.clone(), fill(v))).collect(),
                        url: i.url.as_ref().map(fill),
                        ..i.clone()
                    };
                    rec.mcp.push(self.add_servers(vec![filled])?.remove(0).id);
                    out.added_mcp.push(i.name.clone());
                }
            }
            if !rec.skills.is_empty() || !rec.mcp.is_empty() {
                self.data.plugins.get_or_insert_default().push(rec);
                self.save(&self.data)?;
            }
        }
        Ok(out)
    }

    fn take_skill(&mut self, s: &SkillScan, out: &mut Imported) -> bool {
        if self.has_skill(&s.name) {
            out.skipped.push(format!("Skill \"{}\" already exists, so it was skipped.", s.name));
            return false;
        }
        match self.add_skill(&s.dir) {
            Ok(_) => out.added_skills.push(s.name.clone()),
            Err(e) => {
                out.skipped.push(format!("Skill \"{}\": {e}", s.name));
                return false;
            }
        }
        true
    }

    /// Deletes a plugin with the skills and MCP servers that came with it.
    pub fn remove_plugin(&mut self, name: &str) -> Result<()> {
        let Some(p) = self.data.plugins.iter().flatten().find(|p| p.name == name).cloned() else { return Ok(()) };
        for s in &p.skills {
            self.remove_skill(s)?;
        }
        self.data.mcp_servers.retain(|m| !p.mcp.contains(&m.id));
        remove(&self.data_dir.join("plugins").join(safe_dir_name(name)))?;
        self.data.plugins.iter_mut().for_each(|all| all.retain(|x| x.name != name));
        self.save(&self.data)
    }

    // ---------- Skills ----------

    /// Copies a skill folder to the data folder, then installs it for all agents.
    pub fn add_skill(&mut self, source: &Path) -> Result<Value> {
        let md = source.join("SKILL.md");
        if !md.exists() {
            return Err("This folder has no SKILL.md file.".into());
        }
        let (name, description) = skill_meta(&read(&md)?);
        let name = skill_name(name, source);
        if !good_name(&name) {
            return Err(format!("Skill name \"{name}\" is invalid. Use lowercase letters, digits, and hyphens."));
        }
        if self.has_skill(&name) {
            return Err(format!("Skill \"{name}\" already exists. Remove it first to replace it."));
        }
        remove(&self.skill_store(&name))?;
        copy_tree(source, &self.skill_store(&name), true)?;
        let skill = StoredSkill { name, description: description.unwrap_or_default(), agents: all_agents(true) };
        self.data.skills.push(skill.clone());
        self.save(&self.data)?;
        self.sync_skill(&skill)?;
        Ok(self.skill_view(&skill))
    }

    pub fn set_skill_agents(&mut self, name: &str, agents: &Map<String, Value>) -> Result<()> {
        let s = self.data.skills.iter_mut().find(|s| s.name == name).ok_or("Skill not found.")?;
        s.agents = merged(std::mem::take(&mut s.agents), agents);
        let s = s.clone();
        self.save(&self.data)?;
        self.sync_skill(&s)
    }

    pub fn remove_skill(&mut self, name: &str) -> Result<()> {
        if !self.has_skill(name) {
            return Ok(());
        }
        for a in AGENT_IDS {
            self.uninstall(a, name)?;
        }
        remove(&self.skill_store(name))?;
        self.data.skills.retain(|s| s.name != name);
        self.save(&self.data)
    }

    fn sync_skill(&self, s: &StoredSkill) -> Result<()> {
        for a in AGENT_IDS {
            if s.agents.get(a) == Some(&Value::Bool(true)) { self.install(a, &s.name)? } else { self.uninstall(a, &s.name)? }
        }
        Ok(())
    }

    fn foreign_skill(&self, agent: &str, name: &str) -> bool {
        let target = self.skill_dir(agent).join(name);
        target.exists() && !target.join(MANAGED_MARKER).exists()
    }

    fn install(&self, agent: &str, name: &str) -> Result<()> {
        // A skill of the user with the same name is never replaced.
        if self.foreign_skill(agent, name) {
            return Ok(());
        }
        let target = self.skill_dir(agent).join(name);
        remove(&target)?;
        copy_tree(&self.skill_store(name), &target, false)?;
        let marker = target.join(MANAGED_MARKER);
        fs::write(&marker, MARKER_TEXT).map_err(|e| io_text(&e, &marker))
    }

    fn uninstall(&self, agent: &str, name: &str) -> Result<()> {
        let target = self.skill_dir(agent).join(name);
        if target.join(MANAGED_MARKER).exists() { remove(&target) } else { Ok(()) }
    }
}

/// "sse" or "http", from the `type` or `transport` of a config.
pub fn url_transport(c: &Value) -> String {
    let t = ["type", "transport"].iter().find_map(|k| c.get(k).filter(|v| !v.is_null())).map(js_string).unwrap_or_default();
    if t.eq_ignore_ascii_case("sse") { "sse".into() } else { "http".into() }
}

fn server_view(m: &StoredMcp) -> Value {
    let keys = |s: &Option<Secrets>| s.iter().flatten().map(|(k, _)| k.clone()).collect::<Vec<_>>();
    let mut v = json!({ "id": m.id, "name": m.name, "transport": m.transport });
    if let Some(c) = &m.command {
        v["command"] = c.clone().into();
    }
    if let Some(a) = &m.args {
        v["args"] = a.clone().into();
    }
    v["envKeys"] = keys(&m.env).into();
    if let Some(u) = &m.url {
        v["url"] = u.clone().into();
    }
    v["headerKeys"] = keys(&m.headers).into();
    v["agents"] = merged(all_agents(false), &m.agents).into();
    v
}

/// Gemini CLI became Antigravity: its choices move along. Returns whether something changed.
fn drop_gemini(raw: &mut Value) -> bool {
    let mut moved = false;
    for list in ["mcpServers", "skills"] {
        for item in raw.get_mut(list).and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(agents) = item.get_mut("agents").and_then(Value::as_object_mut) else { continue };
            let Some(old) = agents.shift_remove("gemini") else { continue };
            moved = true;
            if !agents.get("antigravity").is_some_and(Value::is_boolean) {
                agents.insert("antigravity".into(), (old == true).into());
            }
        }
    }
    moved
}
