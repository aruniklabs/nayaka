mod common;

use std::fs;
use std::sync::atomic::Ordering;

use common::{EMPTY, FAILS, LOCKED, all, env, read, setup, source, tree};
use nayaka_data::inventory::{Paths, discover};
use nayaka_data::registry::{MANAGED_MARKER, McpInput, Registry, expand_vars, skill_meta};
use nayaka_data::secrets::NOT_SAVED;
use serde_json::{Map, Value, json};

fn local(name: &str, vars: &[(&str, &str)]) -> McpInput {
    let env = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    McpInput { name: name.into(), transport: "stdio".into(), command: Some("demo".into()), env, ..Default::default() }
}

fn web(name: &str, url: &str) -> McpInput {
    McpInput { name: name.into(), transport: "http".into(), url: Some(url.into()), ..Default::default() }
}

fn only(agent: &str, on: bool) -> Map<String, Value> {
    Map::from_iter([(agent.to_owned(), on.into())])
}

#[test]
fn a_secret_is_encrypted_on_disk_hidden_in_the_view_and_open_for_the_agent() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let v = reg.add_mcp(local("github", &[("TOKEN", "rahasia123")])).unwrap();
    assert_eq!(v["envKeys"], json!(["TOKEN"]));
    assert!(!reg.view().to_string().contains("rahasia123"));
    assert!(!read(s.data.join("registry.json")).contains("rahasia123"));
    assert_eq!(reg.mcp_for("claude")[0].as_ref().unwrap().env, [("TOKEN".to_owned(), "rahasia123".to_owned())]);
}

#[test]
fn json_import_is_all_or_nothing() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let text = json!({ "mcpServers": {
        "fs": { "command": "npx", "args": ["-y", "server-filesystem", "C:\\\\data"] },
        "web": { "type": "http", "url": "https://contoh.test/mcp", "headers": { "Authorization": "Bearer abc" } },
    } });
    assert_eq!(reg.import_json(&text.to_string()).unwrap(), ["fs", "web"]);
    assert_eq!(reg.view()["mcpServers"][1]["transport"], "http");
    let twice = json!({ "baru": { "command": "x" }, "fs": { "command": "y" } });
    assert!(reg.import_json(&twice.to_string()).unwrap_err().contains("already exists"));
    assert_eq!(reg.view()["mcpServers"].as_array().unwrap().len(), 2);
    assert_eq!(reg.import_json("bukan json").unwrap_err(), "The pasted text isn't valid JSON.");
    assert_eq!(reg.import_json(r#"{"aneh":{"foo":1}}"#).unwrap_err(), "Server \"aneh\" must have a \"command\" or \"url\".");
}

#[test]
fn the_choice_per_agent_decides_which_servers_are_sent() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let v = reg.add_mcp(web("a", "https://a.test/mcp")).unwrap();
    reg.set_mcp_agents(v["id"].as_str().unwrap(), &only("codex", false)).unwrap();
    assert_eq!((reg.mcp_for("claude").len(), reg.mcp_for("codex").len()), (1, 0));
    assert_eq!(reg.add_mcp(web("b", "file:///etc/passwd")).unwrap_err(), "MCP server URL must be http or https.");
    reg.remove_mcp(v["id"].as_str().unwrap()).unwrap();
    assert!(reg.mcp_for("claude").is_empty());
}

#[test]
fn a_skill_is_installed_per_agent_and_never_replaces_one_of_the_user() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let src = source(&[("SKILL.md", "---\nname: nota-pdf\ndescription: Membuat nota PDF\n---\nIsi\n"), (".git/x", ""), ("node_modules/y/z", ""), ("sub/a.txt", "a")]);
    let own = s.home.join(".gemini/antigravity-cli/skills/nota-pdf/SKILL.md");
    tree(&s.home, &[(".gemini/antigravity-cli/skills/nota-pdf/SKILL.md", "punya user\n")]);

    let v = reg.add_skill(src.path()).unwrap();
    assert_eq!((&v["description"], &v["blockedFor"]), (&json!("Membuat nota PDF"), &json!(["antigravity"])));
    let (claude, codex) = (s.home.join(".claude/skills/nota-pdf"), s.home.join(".codex/skills/nota-pdf"));
    assert!(claude.join(MANAGED_MARKER).exists() && codex.join("sub/a.txt").exists());
    assert!(!codex.join(".git").exists() && !codex.join("node_modules").exists());
    assert_eq!(read(&own), "punya user\n");

    reg.set_skill_agents("nota-pdf", &only("claude", false)).unwrap();
    assert!(!claude.exists());
    reg.remove_skill("nota-pdf").unwrap();
    assert!(!codex.exists() && own.exists());
}

#[cfg(unix)]
#[test]
fn links_in_a_skill_keep_working_after_the_copy() {
    let s = setup();
    let src = source(&[("SKILL.md", "---\nname: tautan\n---\n"), ("a.txt", "isi")]);
    std::os::unix::fs::symlink("a.txt", src.path().join("b.txt")).unwrap();
    s.registry(&[]).add_skill(src.path()).unwrap();
    drop(src);
    assert_eq!(read(s.home.join(".codex/skills/tautan/b.txt")), "isi");
}

#[test]
fn agent_folders() {
    let s = setup();
    let ch = s.base.path().join("ch");
    let reg = Registry::new(s.data.clone(), s.home.clone(), env(&[("CODEX_HOME", ch.to_str().unwrap())]), s.secrets.clone()).unwrap();
    assert_eq!(reg.skill_dir("codex"), ch.join("skills"));
    assert_eq!(reg.skill_dir("opencode"), s.home.join(".config/opencode/skills"));
}

#[test]
fn a_folder_without_skill_md_is_refused_and_the_header_is_read() {
    let s = setup();
    assert_eq!(s.registry(&[]).add_skill(s.base.path()).unwrap_err(), "This folder has no SKILL.md file.");
    assert_eq!(skill_meta("---\r\nname: 'abc'\r\ndescription: Hai\r\n---\r\n"), (Some("abc".into()), Some("Hai".into())));
    assert_eq!(skill_meta("name: abc"), (None, None));
}

#[test]
fn inventory_shows_names_without_secrets_or_managed_skills() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let shared = source(&[("SKILL.md", "---\nname: cloudflare\n---\n")]);
    reg.add_skill(shared.path()).unwrap();
    let project = s.base.path().join("workspace");
    tree(&s.home, &[
        (".claude.json", r#"{"mcpServers":{"docs":{"url":"https://test.invalid/mcp?token=internal-value"}}}"#),
        (".codex/config.toml", "[mcp_servers.\"local.tools\"]\ncommand = \"tool\"\nenabled = false\n[mcp_servers.\"local.tools\".env]\nTOKEN = \"internal-value\"\n"),
        (".codex/skills/.system/built-in/SKILL.md", "---\nname: built-in\n---\n"),
        (".gemini/config/mcp_config.json", "{ // komentar lokal\n \"mcpServers\": {\"agyServer\": {\"serverUrl\": \"https://test.invalid/\", \"disabled\": true}},\n}"),
        (".gemini/config/skills/review/SKILL.md", "---\nname: review\n---\n"),
        (".gemini/antigravity-cli/plugins/kit/plugin.json", r#"{"name": "kit"}"#),
        (".gemini/antigravity-cli/plugins/kit/mcp_config.json", r#"{"mcpServers":{"kitTools":{"command":"tool","env":{"KEY":"internal-value"}}}}"#),
        (".config/opencode/opencode.jsonc", "{ // komentar\n \"mcp\": {\"ocTools\": {\"type\": \"local\", \"command\": [\"tool\", \"internal-value\"], \"enabled\": false}},\n}"),
        (".config/opencode/skills/oc-skill/SKILL.md", "---\nname: oc-skill\n---\n"),
    ]);
    tree(&project, &[
        (".mcp.json", r#"{"mcpServers":{"projectDocs":{"command":"tool","args":["internal-value"]}}}"#),
        (".agents/mcp_config.json", r#"{"mcpServers":{"localAgy":{"command":"tool"}}}"#),
        ("opencode.json", r#"{"mcp":{"ocProject":{"type":"remote","url":"https://test.invalid/?k=internal-value"}}}"#),
        (".agents/skills/work/SKILL.md", "---\nname: work\n---\n"),
    ]);
    let (inv, _) = discover(&Paths {
        claude_home: s.home.join(".claude"),
        claude_settings: s.home.join(".claude.json"),
        codex_home: s.home.join(".codex"),
        antigravity_home: s.home.join(".gemini/antigravity-cli"),
        opencode_home: s.home.join(".config/opencode"),
        project: Some(project),
        managed_skills: vec!["cloudflare".into()],
    });
    assert_eq!(inv["unreadable"], json!([]));
    let rows = |list: &str, keys: &[&str]| -> Value { inv[list].as_array().unwrap().iter().map(|r| keys.iter().map(|k| r[k].clone()).collect::<Value>()).collect() };
    assert_eq!(rows("mcpServers", &["agent", "name", "enabled", "source"]), json!([
        ["antigravity", "agyServer", false, "Personal"], ["claude", "docs", true, "Personal"], ["antigravity", "kitTools", true, "kit"],
        ["codex", "local.tools", false, "Personal"], ["antigravity", "localAgy", true, "Project"], ["opencode", "ocProject", true, "Project"],
        ["opencode", "ocTools", false, "Personal"], ["claude", "projectDocs", true, "Project"],
    ]));
    assert_eq!(rows("skills", &["name", "agent", "enabled"]), json!([
        ["built-in", "codex", true], ["oc-skill", "opencode", true], ["review", "antigravity", true], ["work", "codex", true], ["work", "antigravity", true],
    ]));
    assert_eq!(reg.view()["skills"][0]["installedFor"], json!(["claude", "codex", "antigravity", "opencode"]));
    assert!(!inv.to_string().contains("internal-value"));
}

#[test]
fn old_gemini_choices_move_to_antigravity() {
    let s = setup();
    tree(&s.data, &[
        ("skills/nota-pdf/SKILL.md", "---\nname: nota-pdf\n---\n"),
        ("registry.json", r#"{"version":1,
            "mcpServers":[{"id":"m1","name":"docs","transport":"http","url":"https://test.invalid/","headers":{},"agents":{"claude":true,"codex":false,"gemini":true}}],
            "skills":[{"name":"nota-pdf","description":"","agents":{"claude":false,"codex":false,"gemini":true}}]}"#),
    ]);
    let old = s.home.join(".gemini/skills");
    tree(&old, &[("nota-pdf/SKILL.md", "lama\n"), (&format!("nota-pdf/{MANAGED_MARKER}"), ""), ("milik-user/SKILL.md", "punya user\n")]);
    let reg = s.registry(&[]);
    assert_eq!(reg.view()["mcpServers"][0]["agents"], json!({ "claude": true, "codex": false, "antigravity": true, "opencode": false }));
    assert_eq!(reg.mcp_for("antigravity").len(), 1);
    assert!(!old.join("nota-pdf").exists() && old.join("milik-user/SKILL.md").exists());
    assert!(s.home.join(".gemini/antigravity-cli/skills/nota-pdf").join(MANAGED_MARKER).exists());
    assert!(!read(s.data.join("registry.json")).contains("gemini"));
}

#[test]
fn a_locked_keyring_refuses_secrets_but_not_other_servers_or_old_values() {
    let s = setup();
    s.secrets.0.store(LOCKED, Ordering::SeqCst);
    let mut reg = s.registry(&[]);
    let file = s.data.join("registry.json");
    assert_eq!(reg.add_mcp(local("local", &[("TOKEN", "synthetic")])).unwrap_err(), format!("{NOT_SAVED} The system says: Wrong password."));
    assert_eq!(reg.view()["secretsProblem"], "Wrong password.");
    assert!(!file.exists());
    reg.add_mcp(local("local", &[])).unwrap();
    let mut old: Value = serde_json::from_str(&read(&file)).unwrap();
    old["mcpServers"][0]["env"] = json!({ "TOKEN": { "plain": "legacy" } });
    fs::write(&file, old.to_string()).unwrap();
    assert_eq!(s.registry(&[]).mcp_for("claude")[0].as_ref().unwrap().env, [("TOKEN".to_owned(), "legacy".to_owned())]);
}

#[test]
fn a_failure_at_the_second_server_changes_nothing() {
    let s = setup();
    let mut reg = s.registry(&[]);
    reg.add_mcp(local("existing", &[])).unwrap();
    let before = read(s.data.join("registry.json"));
    let batch = json!({
        "first": { "command": "demo", "env": { "KEY": "one" } },
        "second": { "url": "https://example.test", "headers": { "Authorization": "synthetic-refused" } },
    });
    assert_eq!(reg.import_json(&batch.to_string()).unwrap_err(), NOT_SAVED);
    assert_eq!(read(s.data.join("registry.json")), before);
    assert_eq!(all(&reg.view()["mcpServers"], "name"), ["existing"]);
}

#[test]
fn secrets_encrypted_follows_the_real_state_of_the_keyring() {
    let s = setup();
    let mut reg = s.registry(&[]);
    assert_eq!(reg.view()["secretsEncrypted"], true);
    for state in [FAILS, EMPTY] {
        s.secrets.0.store(state, Ordering::SeqCst);
        assert_eq!(reg.view()["secretsEncrypted"], false);
        assert_eq!(reg.add_mcp(local("demo", &[("KEY", "synthetic")])).unwrap_err(), NOT_SAVED);
    }
    s.secrets.0.store(0, Ordering::SeqCst);
    assert_eq!(reg.view()["secretsEncrypted"], true);
    assert!(!s.data.join("registry.json").exists());
    reg.add_mcp(local("demo", &[("KEY", "synthetic")])).unwrap();
    assert_eq!(reg.mcp_for("claude")[0].as_ref().unwrap().env[0].1, "synthetic");
}

#[test]
fn a_secret_that_cannot_be_opened_is_named_without_its_value() {
    let s = setup();
    tree(&s.data, &[("registry.json", r#"{"version":1,"skills":[],"mcpServers":[{"id":"m1","name":"docs","transport":"stdio","command":"x",
        "env":{"GOOD":{"enc":"Xkoo"},"BAD":{"enc":"from-another-computer"}},"agents":{"claude":true}}]}"#)]);
    let reg = s.registry(&[]);
    let text = "MCP server \"docs\", BAD: The saved secret cannot be opened. Enter it again.";
    assert_eq!(reg.secret_problems(), [text]);
    assert_eq!(reg.mcp_for("claude").remove(0).err().unwrap(), text);
}

#[test]
fn variables() {
    assert_eq!(expand_vars("a=${A} b=${B:-dua} c=${C}", &env(&[("A", "satu")])), "a=satu b=dua c=");
}

#[test]
fn a_secret_that_does_not_open_keeps_out_only_its_own_server() {
    let s = setup();
    let mut reg = s.registry(&[]);
    reg.add_mcp(local("broken", &[("TOKEN", "synthetic")])).unwrap();
    reg.add_mcp(local("fine", &[])).unwrap();
    let file = s.data.join("registry.json");
    let mut all: Value = serde_json::from_str(&read(&file)).unwrap();
    all["mcpServers"][0]["env"]["TOKEN"] = json!({ "enc": "djEwb2xk" });
    fs::write(&file, all.to_string()).unwrap();
    let got = s.registry(&[]).mcp_for("claude");
    assert_eq!(got[0].as_ref().err().unwrap(), "MCP server \"broken\", TOKEN: The saved secret cannot be opened. Enter it again.");
    assert_eq!(got[1].as_ref().unwrap().name, "fine");
}
