mod common;

use std::path::{Path, PathBuf};

use common::tree;
use nayaka_data::inventory::{Configs, Paths, discover, drift, snapshot};
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

fn paths(home: &Path, project: Option<PathBuf>) -> Paths {
    Paths {
        claude_home: home.join(".claude"),
        claude_settings: home.join(".claude.json"),
        codex_home: home.join(".codex"),
        antigravity_home: home.join(".gemini/antigravity-cli"),
        opencode_home: home.join(".config/opencode"),
        project,
        managed_skills: vec![],
    }
}

/// Personal servers of Claude Code, read back from disk like in the app.
fn with(home: &TempDir, servers: Value) -> Vec<Value> {
    tree(home.path(), &[(".claude.json", &json!({ "mcpServers": servers }).to_string())]);
    scan(home.path(), None)
}

fn scan(home: &Path, project: Option<PathBuf>) -> Vec<Value> {
    let (inv, configs) = discover(&paths(home, project));
    snapshot(&inv, &configs)
}

fn changes(before: &[Value], after: &[Value]) -> Vec<String> {
    drift(before, after).iter().map(|d| format!("{}/{}/{}:{}", d["agent"].as_str().unwrap(), d["name"].as_str().unwrap(), d["source"].as_str().unwrap(), d["change"].as_str().unwrap())).collect()
}

#[test]
fn a_new_command_or_argument_is_a_change() {
    let h = tempdir().unwrap();
    let a = with(&h, json!({ "tools": { "command": "npx", "args": ["-y", "server-a"] } }));
    let b = with(&h, json!({ "tools": { "command": "node", "args": ["-y", "server-a"] } }));
    let c = with(&h, json!({ "tools": { "command": "node", "args": ["-y", "server-b"] } }));
    assert_eq!(changes(&a, &b), ["claude/tools/Personal:changed"]);
    assert_eq!(changes(&b, &c), ["claude/tools/Personal:changed"]);
}

#[test]
fn a_new_address_is_a_change_but_a_query_value_is_not() {
    let h = tempdir().unwrap();
    let at = |url: &str| with(&h, json!({ "docs": { "url": url } }));
    let a = at("https://docs.test.invalid/mcp?token=aaa");
    for url in ["https://other.test.invalid/mcp?token=aaa", "https://docs.test.invalid/v2?token=aaa", "https://docs.test.invalid/mcp?token=aaa&region=eu"] {
        assert_eq!(changes(&a, &at(url)).len(), 1, "{url}");
    }
    assert!(changes(&a, &at("https://docs.test.invalid/mcp?token=bbb")).is_empty());
}

fn server(secret: &str) -> Value {
    json!({
        "command": "npx", "args": ["-y", "server-github", "--token", secret], "env": { "GITHUB_TOKEN": secret },
        "headers": { "Authorization": format!("Bearer {secret}") }, "url": format!("https://api.test.invalid/mcp?token={secret}"), "note": format!("key={secret}"),
    })
}

#[test]
fn a_new_token_is_not_a_change_and_no_secret_is_in_the_result() {
    let h = tempdir().unwrap();
    let a = with(&h, json!({ "gh": server("FAKE-AAA") }));
    let b = with(&h, json!({ "gh": server("FAKE-BBB") }));
    assert!(changes(&a, &b).is_empty());
    let mut more = server("FAKE-BBB");
    more["env"]["EXTRA"] = "x".into();
    assert_eq!(changes(&b, &with(&h, json!({ "gh": more }))).len(), 1);
    let (inv, _) = discover(&paths(h.path(), None));
    let out = json!([a, drift(&[], &a), inv]).to_string();
    assert!(!out.contains("FAKE-") && a[0]["hash"].as_str().unwrap().len() == 64);
    assert_eq!(a[0].as_object().unwrap().keys().collect::<Vec<_>>(), ["kind", "agent", "name", "source", "hash"]);
}

#[test]
fn added_changed_and_removed_per_agent() {
    let h = tempdir().unwrap();
    tree(h.path(), &[(".config/opencode/opencode.json", r#"{"mcp":{"oc":{"command":"c"}}}"#)]);
    let a = with(&h, json!({ "keep": { "command": "a" }, "drop": { "command": "b" } }));
    tree(h.path(), &[(".config/opencode/opencode.json", r#"{"mcp":{"oc":{"command":"c"},"oc2":{"command":"d"}}}"#)]);
    let b = with(&h, json!({ "keep": { "command": "a2" }, "added": { "command": "d" } }));
    assert_eq!(changes(&a, &b), ["claude/added/Personal:added", "claude/drop/Personal:removed", "claude/keep/Personal:changed", "opencode/oc2/Personal:added"]);
}

#[test]
fn servers_with_the_same_name_in_personal_and_project_are_apart() {
    let h = tempdir().unwrap();
    let project = h.path().join("proj");
    let personal = |c: &str| tree(h.path(), &[(".claude.json", &json!({ "mcpServers": { "dup": { "command": c } } }).to_string())]);
    let in_project = |v: Value| tree(&project, &[(".mcp.json", &json!({ "mcpServers": v }).to_string())]);
    let now = || scan(h.path(), Some(project.clone()));
    personal("personal");
    in_project(json!({ "dup": { "command": "project" } }));
    let a = now();
    assert_eq!(a.len(), 2);
    assert_ne!(a[0]["hash"], a[1]["hash"]);
    in_project(json!({ "dup": { "command": "project-v2" } }));
    let b = now();
    assert_eq!(changes(&a, &b), ["claude/dup/Project:changed"]);
    in_project(json!({}));
    let c = now();
    assert_eq!(changes(&b, &c), ["claude/dup/Project:removed"]);
    in_project(json!({ "dup": { "command": "project-v2" } }));
    assert_eq!(changes(&c, &now()), ["claude/dup/Project:added"]);
    personal("personal-v2");
    assert_eq!(changes(&b, &now()), ["claude/dup/Personal:changed"]);
}

#[test]
fn a_start_from_an_old_version_gives_no_false_added_or_removed() {
    let h = tempdir().unwrap();
    let project = h.path().join("proj");
    tree(h.path(), &[(".claude.json", r#"{"mcpServers":{"dup":{"command":"personal"}}}"#), ("proj/.mcp.json", r#"{"mcpServers":{"dup":{"command":"project"}}}"#)]);
    let (inv, configs) = discover(&paths(h.path(), Some(project)));
    // Old versions looked configs up by name only.
    let old = snapshot(&inv, &Configs::from([("claude/mcp/dup".to_owned(), json!({ "command": "personal" }))]));
    let now = snapshot(&inv, &configs);
    assert_eq!(changes(&old, &now), ["claude/dup/Project:changed"]);
    assert!(changes(&now, &now).is_empty());
}

#[test]
fn codex_config_and_plugins() {
    let h = tempdir().unwrap();
    let write = |command: &str, token: &str| {
        let toml = format!("[mcp_servers.tools]\ncommand = \"{command}\"\nargs = [\"--token\", \"{token}\"]\n[mcp_servers.tools.env]\nAPI_KEY = \"{token}\"\n[plugins.\"kit@shop\"]\nenabled = true\n");
        tree(h.path(), &[(".codex/config.toml", &toml)]);
    };
    let plugin = |v: &str| tree(h.path(), &[
        (&format!(".codex/plugins/cache/shop/kit/{v}/.codex-plugin/plugin.json"), r#"{"name":"kit"}"#),
        (&format!(".codex/plugins/cache/shop/kit/{v}/.mcp.json"), &format!(r#"{{"v{v}":{{"command":"x"}}}}"#)),
    ]);
    plugin("9.1.0");
    plugin("10.0.0");
    write("tool", "SECRET-ONE");
    let a = scan(h.path(), None);
    write("tool", "SECRET-TWO");
    let b = scan(h.path(), None);
    write("tool-v2", "SECRET-TWO");
    assert!(changes(&a, &b).is_empty());
    assert_eq!(changes(&b, &scan(h.path(), None)), ["codex/tools/Personal:changed"]);
    assert_eq!(a.iter().map(|e| e["name"].as_str().unwrap()).collect::<Vec<_>>(), ["tools", "v10.0.0"]);
    tree(h.path(), &[(".codex/config.toml", "broken =")]);
    assert_eq!(discover(&paths(h.path(), None)).0["unreadable"], json!(["codex"]));
}
