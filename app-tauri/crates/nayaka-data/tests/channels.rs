mod common;

use std::fs;
use std::sync::Arc;
use std::sync::Mutex;

use common::{all, read, setup, tree};
use nayaka_data::Host;
use nayaka_data::accounts::AccountStore;
use nayaka_data::attachments::{PromptCaps, blocks};
use nayaka_data::foreign::{parse_claude, parse_codex};
use nayaka_data::memory::{ActionLog, ProjectMemory};
use nayaka_git::NayakaGit;
use serde_json::{Map, Value, json};
use tempfile::tempdir;

#[derive(Default)]
struct TestHost(Mutex<Vec<String>>);
impl Host for TestHost {
    fn is_open(&self, key: &str) -> bool {
        self.0.lock().unwrap().iter().any(|k| k == key)
    }
    fn agent_problem(&self, id: &str) -> Option<String> {
        (id == "codex").then(|| "Codex is not installed on this computer.".into())
    }
}

fn saved(key: &str, agent: &str, cwd: &str) -> Value {
    json!({ "version": 1, "key": key, "kind": "single", "title": "t", "createdAt": 1, "updatedAt": 1, "cwd": cwd, "agentCwd": cwd, "agentId": agent, "transcript": [] })
}

#[test]
fn accounts_have_their_own_folder_and_environment() {
    let dir = tempdir().unwrap();
    let load = || AccountStore::new(dir.path(), dir.path().join("home"));
    let mut st = load();
    assert!(st.env_active("claude").unwrap().is_empty());
    let office = st.add("claude", " Kantor ").unwrap();
    assert_eq!(st.add("claude", "kantor").unwrap_err(), "That account name is already in use.");
    st.set_active("claude", Some(&office.id)).unwrap();
    let folder = st.dir("claude", &office.id).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(dir.path().join("accounts.json")).unwrap().permissions().mode() & 0o777, 0o600);
    }
    assert_eq!(load().env_active("claude").unwrap(), [("CLAUDE_CONFIG_DIR".to_owned(), folder.to_string_lossy().into_owned())]);
    assert!(st.env_active("opencode").unwrap().is_empty());
    let own = st.add("codex", "Pribadi").unwrap();
    assert_eq!(st.env_for("codex", &own.id).unwrap()[0].0, "CODEX_HOME");
    st.remove("claude", &office.id).unwrap();
    assert!(!folder.exists() && st.active("claude").is_none());
    assert_eq!(st.dir("claude", "../../etc").unwrap_err(), "Invalid account.");
}

#[test]
fn antigravity_profiles_never_touch_the_login_file() {
    let dir = tempdir().unwrap();
    let load = || AccountStore::new(dir.path(), dir.path().join("home"));
    let mut st = load();
    let (work, own) = (st.add("antigravity", "Work").unwrap(), st.add("antigravity", "Personal").unwrap());
    st.set_active("antigravity", Some(&work.id)).unwrap();
    let session = st.env_active("antigravity").unwrap();
    assert!(session.contains(&("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into())));
    let login = "accounts/antigravity/ID/.gemini/antigravity-cli/antigravity-oauth-token-unified-session".replace("ID", &work.id);
    tree(dir.path(), &[(&login, "SYNTHETIC_PRIVATE_VALUE")]);
    assert!(st.has_antigravity_file(st.active("antigravity")));
    st.set_active("antigravity", Some(&own.id)).unwrap();
    let mut again = load();
    assert_eq!(again.active("antigravity"), Some(own.id.as_str()));
    assert!(!again.has_antigravity_file(Some(&own.id)));
    assert_eq!(again.env_for("antigravity", &work.id).unwrap(), session);
    let view = again.list("antigravity");
    assert_eq!((&view[0]["credentialFilePresent"], &view[1]["credentialFilePresent"]), (&json!(true), &json!(false)));
    assert!(!(view.to_string() + &read(dir.path().join("accounts.json"))).contains("SYNTHETIC"));
    assert_eq!(again.set_active("antigravity", Some("unknown")).unwrap_err(), "Account not found.");
    again.set_active("antigravity", None).unwrap();
    assert!(load().env_active("antigravity").unwrap().is_empty());
    again.remove("antigravity", &own.id).unwrap();
    assert_eq!(load().accounts("antigravity").len(), 1);
}

fn jsonl(rows: &[Value]) -> String {
    rows.iter().map(|r| format!("{r}\n")).collect()
}

fn claude_file() -> String {
    let user = |c: Value| json!({ "type": "user", "sessionId": "abc-123", "cwd": "/proyek/web", "message": { "role": "user", "content": c } });
    let agent = |c: Value| json!({ "type": "assistant", "message": { "role": "assistant", "content": [c] } });
    let mut meta = user(json!("Caveat: abaikan"));
    meta["isMeta"] = true.into();
    let mut side = agent(json!({ "type": "text", "text": "dari sub-agent" }));
    side["isSidechain"] = true.into();
    jsonl(&[
        json!({ "type": "summary", "summary": "x" }),
        user(json!("<command-name>/init</command-name><command-args></command-args>")),
        meta,
        user(json!([{ "type": "text", "text": "Perbaiki tombol login" }])),
        agent(json!({ "type": "thinking", "thinking": "rahasia" })),
        agent(json!({ "type": "tool_use", "name": "Read", "input": { "file_path": "src/login.tsx" } })),
        user(json!([{ "type": "tool_result", "content": "isi file" }])),
        agent(json!({ "type": "text", "text": "Sudah diperbaiki." })),
        side,
        user(json!("Tambahkan tes")),
        agent(json!({ "type": "tool_use", "name": "Bash", "input": { "command": "npm test" } })),
    ]) + "{\"cut off"
}

#[test]
fn old_claude_session() {
    let p = parse_claude(&claude_file());
    assert_eq!((p.id.as_str(), p.cwd.as_str()), ("abc-123", "/proyek/web"));
    assert_eq!(serde_json::to_value(&p.history).unwrap(), json!([
        { "request": "/init", "response": "" },
        { "request": "Perbaiki tombol login", "response": "Sudah diperbaiki." },
        { "request": "Tambahkan tes", "response": "", "incomplete": "no text reply", "tools": ["Bash npm test"] },
    ]));
}

#[test]
fn old_codex_session_in_both_forms() {
    let msg = |role: &str, text: &str| json!({ "type": "message", "role": role, "content": [{ "type": "input_text", "text": text }] });
    let item = |p: Value| json!({ "type": "response_item", "payload": p });
    let p = parse_codex(&jsonl(&[
        json!({ "type": "session_meta", "payload": { "id": "019a-x", "cwd": "C:\\proyek\\api" } }),
        item(msg("user", "<environment_context><cwd>C:\\lain</cwd></environment_context>")),
        item(msg("user", "Buat endpoint /health")),
        json!({ "type": "event_msg", "payload": { "type": "user_message", "message": "Buat endpoint /health" } }),
        item(json!({ "type": "function_call", "name": "shell", "arguments": "{\"command\":[\"ls\"]}" })),
        item(msg("assistant", "Endpoint sudah dibuat.")),
    ]));
    assert_eq!((p.id.as_str(), p.cwd.as_str(), p.history.len()), ("019a-x", "C:\\proyek\\api", 1));
    assert_eq!((p.history[0].request.as_str(), p.history[0].response.as_str()), ("Buat endpoint /health", "Endpoint sudah dibuat."));
    let p = parse_codex(&jsonl(&[
        json!({ "id": "lama-1", "timestamp": "2025-05-01" }),
        msg("user", "<environment_context><cwd>/home/a/proj</cwd></environment_context>"),
        msg("user", "halo"),
        msg("assistant", "hai"),
    ]));
    assert_eq!((p.id.as_str(), p.cwd.as_str(), p.history.len()), ("lama-1", "/home/a/proj", 1));
}

#[tokio::test]
async fn foreign_sessions_are_listed_imported_once_and_only_from_the_agent_folder() {
    let s = setup();
    tree(&s.home, &[(".claude/projects/-web/abc-123.jsonl", &claude_file()), (".claude/projects/-web/kosong.jsonl", "{\"type\":\"summary\"}\n"), ("luar.jsonl", &claude_file())]);
    let (app, _) = s.app(Arc::new(TestHost::default()));
    let list = app.call("listForeignSessions", &[]).await.unwrap().unwrap();
    assert_eq!((all(&list, "title"), &list[0]["agent"]), (vec!["/init"], &json!("claude")));
    let file = list[0]["file"].clone();
    let key = app.call("importForeignSession", &[file.clone(), "claude".into()]).await.unwrap().unwrap();
    let got = app.store().get(key.as_str().unwrap()).unwrap();
    assert_eq!((&got["acpSessionId"], &got["importedFrom"], &got["title"]), (&json!("abc-123"), &file, &json!("/init")));
    assert_eq!(got["transcript"][5]["event"]["text"], "1 tool steps without a text answer");
    let list = app.call("listForeignSessions", &[]).await.unwrap().unwrap();
    assert_eq!(list[0]["imported"], key);
    let outside = s.home.join("luar.jsonl").to_string_lossy().into_owned();
    let climb = s.home.join(".claude/projects/../../luar.jsonl").to_string_lossy().into_owned();
    for bad in [json!(outside), json!(climb)] {
        assert_eq!(app.call("importForeignSession", &[bad, "claude".into()]).await.unwrap().unwrap_err(), "Session file isn't in the agent's session folder.");
    }
    assert_eq!(app.call("importForeignSession", &[file, "opencode".into()]).await.unwrap().unwrap_err(), "Invalid data.");
}

#[tokio::test]
async fn saved_sessions_reopen_rename_and_warn() {
    let s = setup();
    let host = Arc::new(TestHost::default());
    let (app, events) = s.app(host.clone());
    let here = s.home.to_str().unwrap();
    let cost = json!({ "amount": 0.04, "currency": "USD" });
    let mut paid = saved("claude-0001", "claude", here);
    paid["cost"] = cost.clone();
    for v in [paid, saved("codex-00001", "codex", here), saved("gone-000001", "claude", "/does/not/exist"), saved("opened-0001", "claude", here)] {
        app.save_session(&v).unwrap();
    }
    host.0.lock().unwrap().push("opened-0001".into());
    let list = app.call("listSaved", &[]).await.unwrap().unwrap();
    assert_eq!(list.as_array().unwrap().iter().filter_map(|x| x.get("cost")).collect::<Vec<_>>(), [&cost]);
    let blocked: Map<String, Value> = list.as_array().unwrap().iter().map(|x| (x["key"].as_str().unwrap().into(), x["blocked"].clone())).collect();
    assert_eq!(Value::Object(blocked), json!({ "claude-0001": null, "codex-00001": "Codex is not installed on this computer.", "gone-000001": "This session's working folder no longer exists." }));

    let reopen = json!(["claude-0001", "codex-00001", "gone-000001", "opened-0001", 5]);
    fs::write(s.data.join("reopen.json"), reopen.to_string()).unwrap();
    assert_eq!(app.call("takeReopen", &[]).await.unwrap().unwrap(), json!(["claude-0001"]));
    assert_eq!(app.call("takeReopen", &[]).await.unwrap().unwrap(), json!([]));

    let update = |k: &'static str, v: Value| app.call("updateSession", Box::leak(Box::new([Value::from(k), v])));
    update("claude-0001", json!({ "title": " Baru ", "pinned": true })).await.unwrap().unwrap();
    update("claude-0001", json!({ "pinned": false, "archived": true })).await.unwrap().unwrap();
    let got = app.store().get("claude-0001").unwrap();
    assert_eq!((&got["title"], got.get("pinned"), &got["archived"]), (&json!("Baru"), None, &json!(true)));
    assert_eq!(events.lock().unwrap()[0], ("mao:event".to_owned(), json!({ "sessionKey": "claude-0001", "event": { "kind": "meta", "title": "Baru", "pinned": true } })));
    assert_eq!(update("claude-0001", json!({ "title": " " })).await.unwrap().unwrap_err(), "Title cannot be empty.");
    assert!(update("opened-0001", json!({ "title": "x" })).await.is_none(), "an open session belongs to its owner");
    assert!(app.call("startSession", &[]).await.is_none());

    // The folder becomes a file: saving fails, and the warning comes once.
    events.lock().unwrap().clear();
    fs::remove_dir_all(s.data.join("sessions")).unwrap();
    fs::write(s.data.join("sessions"), "").unwrap();
    for _ in 0..2 {
        assert!(app.save_session(&saved("claude-0001", "claude", here)).is_err());
    }
    assert_eq!(events.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn forgetting_and_cleaning_keep_unmerged_work() {
    let s = setup();
    let (app, _) = s.app(Arc::new(TestHost::default()));
    let git = NayakaGit::new(s.data.clone(), Arc::new(|_, _| {}));
    let repo = s.base.path().join("repo");
    tree(&repo, &[("a.txt", "a")]);
    let run = |args: &[&str]| assert!(std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.test"]).args(args).current_dir(&repo).output().unwrap().status.success());
    run(&["init", "-q"]);
    run(&["add", "."]);
    run(&["commit", "-qm", "a"]);
    let mut paths = vec![];
    for (key, dirty, archived) in [("clean-00001", false, true), ("dirty-00001", true, true), ("fresh-00001", false, false)] {
        let w = git.prepare_workspace(&repo, true, "x").await.unwrap();
        let wt = w.wt.unwrap();
        if dirty {
            fs::write(wt.path.join("new.txt"), "x").unwrap();
        }
        let mut v = saved(key, "claude", repo.to_str().unwrap());
        v["updatedAt"] = nayaka_data::util::now_ms().into();
        v["archived"] = archived.into();
        v["wt"] = serde_json::to_value(&wt).unwrap();
        app.save_session(&v).unwrap();
        paths.push(wt);
    }
    let r = app.cleanup_worktrees(&git).await.unwrap();
    assert_eq!(r, json!({ "removed": [paths[0].branch], "kept": [paths[1].branch], "days": 7 }));
    assert_eq!(paths.iter().map(|w| w.path.exists()).collect::<Vec<_>>(), [false, true, true]);
    assert_eq!(app.store().get("clean-00001").unwrap()["cleaned"], true);
    for key in ["dirty-00001", "fresh-00001"] {
        app.forget_session(&git, key).await.unwrap();
        assert!(app.store().get(key).is_none());
    }
    assert_eq!(paths.iter().map(|w| w.path.exists()).collect::<Vec<_>>(), [false, true, false]);
}

#[tokio::test]
async fn settings_and_import_channels() {
    let s = setup();
    let (app, _) = s.app(Arc::new(TestHost::default()));
    let call = async |c: &str, a: &[Value]| app.call(c, a).await.unwrap();
    assert_eq!(call("getBackground", &[]).await.unwrap(), json!({ "tray": true, "notify": true, "restore": true, "notifyOthers": false }));
    call("setBackground", &[json!({ "tray": false })]).await.unwrap();
    call("setDelegation", &[true.into()]).await.unwrap();
    assert_eq!(call("setCleanupDays", &[30.into()]).await.unwrap(), 30);
    for bad in [json!(-1), json!(1.5), json!(366), json!("7")] {
        assert_eq!(call("setCleanupDays", &[bad]).await.unwrap_err(), "Enter a number of days from 0 to 365.");
    }
    let saved: Value = serde_json::from_str(&read(s.data.join("settings.json"))).unwrap();
    assert_eq!(saved, json!({ "cleanupDays": 30, "delegation": true, "tray": false, "restore": true, "startHidden": true, "notifyOthers": false, "notify": true, "trayHintShown": false }));

    let src = common::source(&[("a/SKILL.md", "---\nname: a\n---\n")]);
    let view = call("importPick", &["folder".into(), src.path().to_str().into()]).await.unwrap();
    assert_eq!(call("importApply", &["old".into(), json!(["a"])]).await.unwrap_err(), "The import preview has expired. Import again.");
    let res = call("importApply", &[view["id"].clone(), json!(["a"])]).await.unwrap();
    assert_eq!((&res["addedSkills"], &res["registry"]["skills"][0]["name"]), (&json!(["a"]), &json!("a")));
    assert!(call("importApply", &[view["id"].clone(), json!(["a"])]).await.is_err());
    assert_eq!(call("importPick", &["folder".into()]).await.unwrap(), Value::Null);

    assert_eq!(call("addMcp", &[json!({ "name": "x", "command": "y", "agents": { "codex": false } })]).await.unwrap()["mcpServers"][0]["agents"]["codex"], false);
    let inv = call("getExtensionInventory", &[]).await.unwrap();
    assert_eq!(inv["drift"], json!([]));
    tree(&s.home, &[(".claude.json", r#"{"mcpServers":{"n":{"command":"c"}}}"#)]);
    assert_eq!(all(&call("getExtensionInventory", &[]).await.unwrap()["drift"], "change"), ["added"]);
    call("ackExtensionDrift", &[]).await.unwrap();
    assert_eq!(call("getExtensionInventory", &[]).await.unwrap()["drift"], json!([]));
}

#[tokio::test]
async fn attachments() {
    let s = setup();
    let (app, _) = s.app(Arc::new(TestHost::default()));
    let call = async |c: &str, a: Value| app.call(c, &[a]).await.unwrap();
    let text = call("saveTextAttachment", "halo".into()).await.unwrap();
    assert_eq!((&text["kind"], &text["size"]), (&json!("text"), &json!(4)));
    let png = call("saveImageAttachment", "iVBORw0KGgo=".into()).await.unwrap();
    assert_eq!(png["kind"], "image");
    assert_eq!(call("saveImageAttachment", "R0lGODlh".into()).await.unwrap_err(), "Image must be PNG.");
    assert_eq!(call("saveTextAttachment", "".into()).await.unwrap_err(), "Empty text.");
    assert_eq!(call("describeAttachments", json!(["relative"])).await.unwrap_err(), "Attachment must be a full path.");
    fs::write(s.home.join("data.bin"), [0, 1]).unwrap();
    let p = |v: &Value| v["path"].as_str().unwrap().to_owned();
    let paths = [p(&text), p(&png), s.home.join("data.bin").to_string_lossy().into_owned(), s.home.to_string_lossy().into_owned()];
    let kinds = |caps| blocks(&paths, caps).unwrap().0.iter().map(|b| b["type"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(kinds(PromptCaps::default()), ["resource_link"; 4]);
    assert_eq!(kinds(PromptCaps { image: true, embedded_context: true }), ["resource", "image", "resource_link", "resource_link"]);
    assert!(blocks(&vec![p(&text); 11], PromptCaps::default()).is_err());
}

#[test]
fn project_memory_is_per_folder_and_limited() {
    let dir = tempdir().unwrap();
    let other = tempdir().unwrap();
    let m = ProjectMemory::new(dir.path(), dir.path(), "Claude Code", Some("b1")).unwrap();
    for i in 0..6 {
        m.save(&format!("request {i} <x>"), "response").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    let context = m.context().unwrap();
    let lines: Vec<Value> = context.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!((lines.len(), &lines[2]["request"], &lines[0]["branch"]), (3, &json!("request 5 <x>"), &json!("b1")));
    assert!(!context.contains('<'));
    for _ in 0..3 {
        m.save("check", &"x".repeat(9000)).unwrap();
    }
    assert!(m.context().unwrap().len() <= 6000);
    assert_eq!(ProjectMemory::new(dir.path(), other.path(), "Codex", None).unwrap().context().unwrap(), "");
}

#[test]
fn action_log_is_one_line_per_action() {
    let dir = tempdir().unwrap();
    let log = ActionLog::new(dir.path(), "0123456789", "codex").unwrap();
    log.write("prompt", Map::from_iter([("n".to_owned(), 1.into())]));
    log.write("end", Map::new());
    assert!(log.file.to_string_lossy().ends_with("_codex_01234567.jsonl"));
    let rows: Vec<Value> = read(&log.file).lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!((rows.len(), &rows[0]["type"], &rows[0]["n"]), (2, &json!("prompt"), &json!(1)));
}

#[test]
fn choices_for_new_sessions() {
    use nayaka_data::sessions::SessionStore;
    use nayaka_data::settings::{default_choices, remember_default};
    let dir = tempdir().unwrap();
    let store = SessionStore::new(dir.path().join("sessions"));
    let c = |id: &str, cat: &str, v: &str| json!({ "id": id, "category": cat, "value": v });
    let mut s = saved("choice-0001", "claude", "/x");
    s["config"] = json!([c("model", "model", "a"), c("effort", "thought_level", "low"), c("mode", "mode", "yolo")]);
    store.save(&s).unwrap();
    assert_eq!(default_choices(dir.path(), &store)["claude"], json!([c("model", "model", "a"), c("effort", "thought_level", "low")]));
    remember_default(dir.path(), &store, "claude", &[c("model", "model", "a"), c("effort", "thought_level", "high")], "effort").unwrap();
    assert_eq!(default_choices(dir.path(), &store)["claude"][1]["value"], "high");
}
