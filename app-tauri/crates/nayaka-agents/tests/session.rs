//! One agent over ACP: port of agent-session, agent-crash, cancel-*, idle-reaper and handoff tests.
mod common;

use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Events, Opts, Test, env, fake, launch, node, ready, session, session_with, sleep, until};
use nayaka_agents::acp::{Launch, RpcError};
use nayaka_agents::handoff::{BUDGET, Turn, build};
use nayaka_agents::session::{SaveFn, Timing};
use nayaka_data::memory::ProjectMemory;
use serde_json::{Value, json};

fn kill(t: &Test) {
    let pid = t.session.pid().unwrap();
    #[cfg(unix)]
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
    #[cfg(windows)]
    assert!(std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).status().unwrap().success());
}

fn choice(id: &str, value: &str, category: &str) -> Value {
    json!({ "id": id, "value": value, "category": category, "name": id, "valueName": value })
}

fn config(e: &Events) -> Value {
    let last = e.of("config").pop().unwrap();
    last["options"].as_array().unwrap().iter().map(|o| (o["id"].as_str().unwrap().to_owned(), o["currentValue"].clone())).collect()
}

fn values(t: &Test) -> Vec<String> {
    t.session.config_choices().iter().map(|c| c["value"].as_str().unwrap().into()).collect()
}

async fn say(t: &Test, message: &str) -> String {
    t.session.prompt(message, &[], true).await.unwrap().response
}

#[tokio::test]
async fn project_history_is_shared_between_agents_and_loaded_once() {
    let data = tempfile::tempdir().unwrap();
    let (project, other) = (data.path().join("project"), data.path().join("other"));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&other).unwrap();
    let memory = |dir, agent, branch| ProjectMemory::new(data.path(), dir, agent, branch).unwrap();
    let first = session_with(&[], Opts { memory: Some(memory(&project, "Claude Code", Some("branch-claude"))), ..Default::default() });
    first.session.start().await;
    say(&first, "Keputusan proyek: gunakan D1.").await;
    assert_eq!(memory(&other, "Gemini", None).context().unwrap(), "");

    let next = session_with(&[("FAKE_CHECK_MEMORY", "1")], Opts { memory: Some(memory(&project, "Codex", Some("branch-codex"))), ..Default::default() });
    next.session.start().await;
    say(&next, "Lanjutkan proyek.").await;
    say(&next, "Perbarui status.").await;
    assert_eq!(next.events.agent_text(), "ada riwayat|tanpa riwayat|");
    assert!(next.events.of("message").iter().any(|e| e["role"] == "user" && e["text"] == "Lanjutkan proyek."));
    assert!(memory(&project, "Gemini", None).context().unwrap().contains("branch-codex"));
}

#[tokio::test]
async fn a_message_streams_the_answer_with_usage() {
    let t = ready(&[]).await;
    say(&t, "halo").await;
    assert_eq!(t.events.agent_text(), "Halo dunia");
    assert_eq!(t.events.of("turn_end"), [json!({ "kind": "turn_end", "stopReason": "end_turn" })]);
    assert_eq!(t.events.of("usage")[0]["usage"], json!({ "used": 1200, "size": 200000, "cost": { "amount": 0.01, "currency": "USD" } }));
    assert_eq!(t.events.states(), ["starting", "ready", "busy", "ready"]);
    t.session.close();
    t.events.state("closed").await;
}

#[tokio::test]
async fn permission_reaches_the_agent_and_a_wrong_option_counts_as_cancelled() {
    for (option, answer) in [("ok", "ok"), ("not-an-option", "cancelled")] {
        let t = ready(&[]).await;
        let (s, e) = (t.session.clone(), t.events.clone());
        let turn = tokio::spawn(async move { s.prompt("minta izin", &[], true).await });
        let ask = e.wait("permission", |e| e["kind"] == "permission").await;
        assert_eq!(ask["options"].as_array().unwrap().len(), 2);
        t.session.answer_permission(ask["requestId"].as_str().unwrap(), Some(option));
        turn.await.unwrap().unwrap();
        assert_eq!(e.agent_text(), format!("Halo dunia | izin:{answer}"));
        assert_eq!(e.of("permission_closed").len(), 1);
    }
}

#[tokio::test]
async fn full_access_answers_yes_but_leaves_real_choices_to_the_user() {
    let on = Arc::new(AtomicBool::new(true));
    let read = on.clone();
    let t = session_with(&[], Opts { allow_all: Some(Arc::new(move || read.load(SeqCst))), ..Default::default() });
    t.session.start().await;
    say(&t, "minta izin").await;
    assert!(t.events.agent_text().ends_with("izin:ok") && t.events.of("permission").is_empty());
    assert_eq!(t.events.of("log").iter().filter(|e| e["allowed"] == "Tulis file").count(), 1, "it can be read back");
    // Two ways to say yes, the end of plan mode, and after it was turned off.
    for (n, message) in ["minta izin dengan pilihan", "minta izin keluar rencana", "minta izin"].into_iter().enumerate() {
        on.store(n < 2, SeqCst);
        let (s, e) = (t.session.clone(), t.events.clone());
        let turn = tokio::spawn(async move { s.prompt(message, &[], true).await });
        let ask = until("permission", || e.of("permission").get(n).cloned()).await;
        t.session.answer_permission(ask["requestId"].as_str().unwrap(), Some("no"));
        turn.await.unwrap().unwrap();
        assert!(e.agent_text().ends_with("izin:no"));
    }
}

#[tokio::test]
async fn login_before_the_session_and_at_the_first_message() {
    let t = session(&[("FAKE_REQUIRE_AUTH", "1")]);
    t.session.start().await;
    t.events.state("needs_auth").await;
    let card = &t.events.of("auth")[0];
    assert_eq!(card["methods"], json!([{ "id": "fake-login", "name": "Login palsu", "type": "agent" }]));
    t.session.authenticate("fake-login").await.unwrap();
    assert!(t.session.is_ready());
    say(&t, "halo").await;
    assert_eq!(t.events.agent_text(), "Halo dunia");

    let t = ready(&[("FAKE_PROMPT_AUTH", "1")]).await;
    say(&t, "halo").await;
    assert_eq!(t.events.of("auth")[0]["loginHint"], "how to log in");
    assert!(t.events.notices().is_empty());
}

#[tokio::test]
async fn settings_are_shown_checked_and_changed() {
    let t = ready(&[]).await;
    let c = &t.events.of("config")[0]["options"];
    assert_eq!(config(&t.events), json!({ "model": "a", "effort": "low" }));
    assert_eq!(c[1]["options"], json!([{ "value": "low", "name": "Low", "group": "Tingkat" }, { "value": "high", "name": "High", "group": "Tingkat" }]));
    t.session.set_config_option("model", &json!("b")).await.unwrap();
    assert_eq!(config(&t.events)["model"], "b");
    assert!(t.session.set_config_option("model", &json!("z")).await.unwrap_err().contains("not available"));
    assert!(t.session.set_config_option("nothing", &json!("a")).await.unwrap_err().contains("Unknown setting"));

    // An agent that only has modes.
    let t = ready(&[("FAKE_MODES_ONLY", "1")]).await;
    assert_eq!(config(&t.events), json!({ "__mode": "ask" }));
    t.session.set_config_option("__mode", &json!("plan")).await.unwrap();
    until("mode", || (config(&t.events)["__mode"] == "plan").then_some(())).await;
}

#[tokio::test]
async fn mcp_servers_go_along_and_a_kind_the_agent_does_not_know_is_left_out() {
    let mcp = vec![
        json!({ "name": "lokal", "command": node(), "args": [], "env": [] }),
        json!({ "type": "http", "name": "web", "url": "https://example.test/mcp", "headers": [] }),
        json!({ "type": "sse", "name": "lama", "url": "https://example.test/sse", "headers": [] }),
    ];
    let t = session_with(&[], Opts { mcp, ..Default::default() });
    t.session.start().await;
    let n = t.events.notices();
    assert!(n.iter().any(|n| n.contains("\"lama\"") && n.contains("SSE")), "{n:?}");
    assert!(n.contains(&"MCP servers active: lokal, web".into()));
    assert_eq!(say(&t, "mcp?").await, "lokal,web");
}

#[tokio::test]
async fn one_broken_mcp_server_does_not_stop_the_session() {
    let mcp = vec![
        json!({ "name": "figcraft", "command": node(), "args": [], "env": [] }),
        json!({ "type": "http", "name": "stitch", "url": "https://example.test/mcp", "headers": [] }),
    ];
    let t = session_with(&[("FAKE_FAILED_MCP", "figcraft")], Opts { mcp, ..Default::default() });
    t.session.resume_from(Some("lama-1".into()), vec![]);
    t.session.start().await;
    assert!(t.session.is_ready());
    let n = t.events.notices();
    assert!(n.iter().any(|n| n.contains("\"figcraft\"")) && n.contains(&"MCP servers active: stitch".into()), "{n:?}");
    assert!(!t.events.states().contains(&"error".into()));
}

#[tokio::test]
async fn attachments_as_links_or_content_and_missing_ones_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str, data: &[u8]| {
        let p = dir.path().join(name);
        fs::write(&p, data).unwrap();
        p.to_string_lossy().into_owned()
    };
    let all = [file("foto.png", b"\x89PNG\0\x01"), file("catatan.md", b"# Catatan\n"), file("data.bin", b"\x01\0\x02\0"), dir.path().to_string_lossy().into_owned()];
    let t = ready(&[]).await;
    t.session.prompt("lampiran?", &all, true).await.unwrap();
    assert_eq!(t.events.agent_text(), "text,resource_link,resource_link,resource_link,resource_link");
    let user = t.events.of("message").into_iter().find(|e| e["role"] == "user").unwrap();
    let kinds: Vec<_> = user["attachments"].as_array().unwrap().iter().map(|a| a["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["image", "text", "file", "folder"]);

    let t = ready(&[("FAKE_PROMPT_CAPS", "1")]).await;
    t.session.prompt("lampiran?", &all[..3], true).await.unwrap();
    assert_eq!(t.events.agent_text(), "text,image,resource,resource_link");

    let t = ready(&[]).await;
    assert!(t.session.prompt("halo", &[dir.path().join("gone.txt").to_string_lossy().into_owned()], true).await.unwrap_err().contains("Attachment not found"));
    assert!(t.session.prompt("halo", &["relative.txt".into()], true).await.unwrap_err().contains("full path"));
    assert!(t.events.of("message").is_empty() && !t.session.is_busy());
}

#[tokio::test]
async fn token_counts_add_up() {
    let t = ready(&[]).await;
    say(&t, "token?").await;
    say(&t, "token?").await;
    assert_eq!(
        t.events.of("tokens").pop().unwrap()["tokens"],
        json!({ "total": 3000, "input": 2000, "output": 600, "thought": 100, "cachedRead": 300, "cachedWrite": 0, "turns": 2, "last": { "total": 1500, "input": 1000, "output": 300 } })
    );
}

// ---------- Broken connections ----------

#[tokio::test]
async fn a_crash_hands_the_prompt_back_without_sending_it_again() {
    let t = ready(&[]).await;
    let s = t.session.clone();
    let turn = tokio::spawn(async move { s.prompt("tunggu", &[std::env::temp_dir().to_string_lossy().into_owned()], true).await.unwrap() });
    t.events.state("busy").await;
    kill(&t);
    let i = turn.await.unwrap().interrupted.unwrap();
    assert_eq!((i.text.as_str(), i.attachments.len()), ("tunggu", 1));
    assert!(i.reason.contains("stopped unexpectedly"), "{}", i.reason);
    assert!(t.events.notices().iter().any(|n| n.contains("not resent automatically")));
    sleep(200).await;
    assert_eq!(t.events.of("message").len(), 1);
    assert!(!t.session.is_ready());
    assert!(t.session.history().last().unwrap().incomplete.as_ref().unwrap().starts_with("interrupted"));
}

#[tokio::test]
async fn a_program_that_ends_or_cannot_start_is_reported() {
    let closed = async |command: &str, args: &[&str]| {
        let l = Launch { command: command.into(), args: args.iter().map(|a| a.to_string()).collect(), env: env() };
        let t = session_with(&[], Opts { launch: Some(l), ..Default::default() });
        t.session.start().await;
        t.events.state("closed").await["detail"].as_str().unwrap_or_default().to_owned()
    };
    let d = closed(&node(), &["-e", "process.exit(3)"]).await;
    assert!(d.contains("stopped unexpectedly (code 3)"), "{d}");
    let d = closed("/no/such/agent", &[]).await;
    assert!(d.contains("failed to start"), "{d}");

    let t = session_with(&[], Opts { cwd: Some("/no/such/folder".into()), ..Default::default() });
    t.session.start().await;
    let states = t.events.of("state");
    assert!(states.iter().any(|s| s["detail"] == "Working folder not found: /no/such/folder"));
    assert_eq!(t.events.states().last().unwrap(), "closed");
}

#[tokio::test]
async fn a_failed_prompt_shows_the_reason_of_the_agent() {
    let t = ready(&[]).await;
    assert_eq!(t.session.prompt("kuota habis", &[], true).await.unwrap().stop_reason, "error");
    assert_eq!(t.events.notices(), ["Prompt failed: You've hit your usage limit. Try again at Dec 27th, 2026 5:43 AM."]);

    let text = |message: &str, data: Value| RpcError::Remote { code: -32603, message: message.into(), data }.text();
    assert_eq!(text("Internal error", Value::Null), "Internal error");
    assert_eq!(text("Internal error", json!({ "details": "refused" })), "refused");
    assert_eq!(text("Internal error: Umum", json!({ "details": "rinci" })), "Umum (rinci)");
    assert_eq!(text("Internal error", json!({ "errorKind": "server_error" })), "Internal error (server error)");
    let limit = json!({ "errorKind": "rate_limit", "rateLimit": { "resetsAt": 1798350180 } });
    assert!(text("Internal error: Limit reached", limit.clone()).starts_with("Limit reached (available again 2"));
    assert_eq!(text("Internal error: Limit reached, resets 5am", limit), "Limit reached, resets 5am");
    assert_eq!(text("Internal error", json!({ "details": "x".repeat(2000) })).chars().count(), 601);
}

// ---------- Stop ----------

const UNCONFIRMED: &str = "belum mengonfirmasi berhenti";

fn impatient(more: &[(&str, &str)], settle: u64) -> Test {
    session_with(more, Opts { timing: Timing { cancel_settle: Duration::from_millis(settle), ..Default::default() }, ..Default::default() })
}

fn unconfirmed(t: &Test) -> usize {
    t.events.notices().iter().filter(|n| n.contains(UNCONFIRMED)).count()
}

/// Sends "kerja lalu tunggu" and stops it while k2 runs.
async fn stop_midway(t: &Test) -> tokio::task::JoinHandle<String> {
    let s = t.session.clone();
    let turn = tokio::spawn(async move { s.prompt("kerja lalu tunggu", &[], true).await.unwrap().stop_reason });
    t.events.tool("k1", "completed").await;
    t.events.tool("k2", "in_progress").await;
    t.session.cancel();
    turn
}

#[tokio::test]
async fn stop_closes_open_tool_rows_and_keeps_finished_ones() {
    assert_eq!(Timing::default().cancel_settle, Duration::from_secs(3));
    let t = ready(&[]).await;
    assert_eq!(stop_midway(&t).await.await.unwrap(), "cancelled");
    assert_eq!(t.events.statuses("k1").last().unwrap(), "completed");
    assert_eq!(t.events.statuses("k2").last().unwrap(), "cancelled");
    assert_eq!(unconfirmed(&t), 0);
    assert!(!t.session.is_busy());
    let last = t.session.history().pop().unwrap();
    assert_eq!(last.tools.unwrap(), ["Edit src/login.ts (done)", "Jalankan npm test (not finished)"]);
    assert_eq!(last.incomplete.unwrap(), "stopped by user");
}

#[tokio::test]
async fn an_agent_that_ignores_stop_stays_busy_but_its_rows_close() {
    let t = impatient(&[("FAKE_CANCEL", "ignore")], 200);
    t.session.start().await;
    let turn = stop_midway(&t).await;
    until("notice", || (unconfirmed(&t) == 1).then_some(())).await;
    assert_eq!(t.events.statuses("k2").last().unwrap(), "cancelled");
    assert!(t.session.is_busy() && t.session.history().is_empty());
    t.session.close();
    turn.await.unwrap();
}

#[tokio::test]
async fn a_late_answer_to_stop_is_used_and_does_not_touch_the_next_turn() {
    let t = impatient(&[("FAKE_CANCEL", "late"), ("FAKE_CANCEL_MS", "700")], 200);
    t.session.start().await;
    let turn = stop_midway(&t).await;
    until("notice", || (unconfirmed(&t) == 1).then_some(())).await;
    assert!(t.session.is_busy());
    assert_eq!(turn.await.unwrap(), "cancelled");
    assert_eq!(t.events.statuses("k2").iter().filter(|s| *s == "cancelled").count(), 1);
    assert_eq!(t.events.statuses("k3").last().unwrap(), "cancelled");
    assert_eq!(t.session.prompt("halo", &[], true).await.unwrap().stop_reason, "end_turn");
    let rows = t.events.of("tool").len();
    sleep(300).await;
    assert_eq!((t.events.of("tool").len(), unconfirmed(&t)), (rows, 1));
    // Stop without a turn does nothing.
    t.session.cancel();
    sleep(300).await;
    assert_eq!(unconfirmed(&t), 1);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn closing_also_stops_what_the_agent_started() {
    let dir = tempfile::tempdir().unwrap();
    let mark = format!("NAYAKA_TEST={}", uuid::Uuid::new_v4());
    let (name, value) = mark.split_once('=').unwrap();
    let script = dir.path().join("wrapper.js");
    // Like a tool that runs a command; it ignores SIGTERM, so it has to be killed.
    let code = format!(
        "require('node:child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {{}}); setTimeout(() => {{}}, 60000)\"], {{ stdio: 'ignore' }}); require({:?});",
        fake()
    );
    fs::write(&script, code).unwrap();
    let l = Launch { args: vec![script.to_string_lossy().into()], ..launch(&[(name, value)]) };
    let t = session_with(&[], Opts { launch: Some(l), ..Default::default() });
    t.session.start().await;
    assert_eq!(stop_midway(&t).await.await.unwrap(), "cancelled");
    sleep(100).await;
    assert_eq!(common::programs_with(&mark).len(), 2, "Stop does not end the programs of the agent");
    t.session.close();
    t.session.stopped(Duration::from_secs(10)).await;
    assert!(common::programs_with(&mark).is_empty());
}

// ---------- Messages during a turn ----------

#[tokio::test]
async fn a_message_can_join_the_running_turn() {
    let t = ready(&[("FAKE_STEER", "1")]).await;
    assert!(t.session.supports_steer() && t.events.of("caps")[0]["steer"] == true);
    assert_eq!(t.session.steer("halo").await, Ok(false), "no turn is running");
    let s = t.session.clone();
    let turn = tokio::spawn(async move { s.prompt("tunggu", &[], true).await.unwrap() });
    t.events.state("busy").await;
    sleep(200).await;
    assert_eq!(t.session.steer("pakai TypeScript").await, Ok(true));
    let r = turn.await.unwrap();
    assert_eq!(r.stop_reason, "end_turn");
    assert!(r.response.contains("sisipan: pakai TypeScript"));
    assert!(t.events.of("message").iter().any(|e| e["steered"] == true && e["text"] == "pakai TypeScript"));
    assert!(t.session.history()[0].request.contains("tunggu\n[Extra message while the agent was working] pakai TypeScript"));

    let plain = ready(&[]).await;
    assert!(plain.session.steer("x").await.unwrap_err().contains("does not support"));
}

// ---------- Saved choices ----------

const STRICT: [(&str, &str); 2] = [("FAKE_STRICT", "1"), ("FAKE_MODE_OPTION", "1")];

#[tokio::test]
async fn only_choices_of_the_user_are_kept_and_they_follow_the_agent() {
    let t = ready(&STRICT).await;
    assert!(values(&t).is_empty());
    t.session.set_config_option("model", &json!("b")).await.unwrap();
    t.session.set_config_option("effort", &json!("high")).await.unwrap();
    assert_eq!(values(&t), ["b", "high"]);
    assert_eq!(t.session.config_choices()[0]["valueName"], "Model B");
    // The agent resets the effort when the model changes.
    t.session.set_config_option("model", &json!("a")).await.unwrap();
    assert_eq!(values(&t), ["a", "low"]);
}

#[tokio::test]
async fn saved_choices_are_applied_before_the_session_is_ready() {
    for load in [false, true] {
        let mut more = [STRICT.as_slice(), &[("FAKE_CONFIG_DELAY", "40")]].concat();
        if load {
            more.push(("FAKE_LOAD", "1"));
        }
        let t = session(&more);
        t.session.resume_from(Some("lama-1".into()), vec![]);
        // On purpose in the wrong order: "high" only exists after model b.
        t.session.restore_choices(&[choice("mode", "plan", "mode"), choice("effort", "high", "thought_level"), choice("model", "b", "model")]);
        let s = t.session.clone();
        let start = tokio::spawn(async move { s.start().await });
        while !t.session.is_ready() {
            assert!(t.session.prompt("config?", &[], true).await.is_err());
            sleep(5).await;
        }
        start.await.unwrap();
        assert_eq!(t.session.loaded_previous(), load);
        assert_eq!(config(&t.events), json!({ "model": "b", "effort": "high", "mode": "plan" }));
        let at = |f: &dyn Fn(&Value) -> bool| t.events.all().iter().position(f).unwrap();
        assert!(at(&|e| e["kind"] == "config") < at(&|e| e["state"] == "ready"));
        assert_eq!(say(&t, "config?").await, "b/high/plan");
    }
}

#[tokio::test]
async fn choices_that_no_longer_exist_or_fail_are_reported() {
    let named = |id: &str, value: &str, name: &str, shown: &str| json!({ "id": id, "value": value, "category": id, "name": name, "valueName": shown });
    let t = session(&[("FAKE_MODELS", "a")]);
    t.session.restore_choices(&[named("model", "b", "Model", "Model B"), named("mode", "plan", "Mode", "Plan")]);
    t.session.start().await;
    let n = t.events.notices();
    assert!(n.contains(&"Your saved Model \"Model B\" is no longer available. Using \"Model A\" instead.".into()), "{n:?}");
    assert!(n.iter().any(|n| n.contains("saved Mode setting \"Plan\" is not offered")));
    assert!(t.session.is_ready() && values(&t).is_empty());

    let t = session(&[("FAKE_CONFIG_FAIL", "model")]);
    t.session.restore_choices(&[named("model", "b", "Model", "Model B")]);
    t.session.start().await;
    assert!(t.session.is_ready());
    assert!(t.events.notices().iter().any(|n| n.contains("\"Model B\" could not be applied") && n.contains("Using \"Model A\"")));
    assert_eq!(values(&t), ["b"], "kept, to try again next time");

    let t = session(&[]);
    t.session.restore_choices(&[Value::Null, json!(3), json!({}), json!({ "id": "model" }), json!({ "id": 1, "value": "b" })]);
    t.session.start().await;
    assert!(t.session.is_ready() && values(&t).is_empty());
}

#[tokio::test]
async fn a_temporary_mode_is_not_saved() {
    let t = ready(&STRICT).await;
    let mode = |t: &Test| t.session.config_choices().iter().find(|c| c["id"] == "mode").unwrap()["value"].clone();
    t.session.set_config_option("mode", &json!("plan")).await.unwrap();
    t.session.set_temporary_option("mode", &json!("read-only")).await.unwrap();
    assert_eq!(say(&t, "config?").await, "a/low/read-only");
    t.session.set_config_option("model", &json!("a")).await.unwrap();
    assert_eq!(mode(&t), "plan");
    t.session.restore_option("mode").await.unwrap();
    assert_eq!(say(&t, "config?").await, "a/low/plan");
    // A choice of the user in the meantime wins.
    t.session.set_temporary_option("mode", &json!("read-only")).await.unwrap();
    t.session.set_config_option("mode", &json!("ask")).await.unwrap();
    t.session.restore_option("mode").await.unwrap();
    assert_eq!(say(&t, "config?").await, "a/low/ask");
    // The agent changes its mode itself.
    t.session.set_config_option("mode", &json!("plan")).await.unwrap();
    say(&t, "keluar plan").await;
    assert_eq!(mode(&t), "ask");
}

// ---------- Sleep ----------

/// A session that sleeps after 300 ms. Gives the ids and requests of every save.
type Saves = Arc<Mutex<Vec<(Option<String>, Vec<String>)>>>;
fn sleeper(more: &[(&str, &str)], l: Option<Launch>, works: bool) -> (Test, Saves) {
    let saves = Saves::default();
    let slot: Arc<Mutex<Option<std::sync::Weak<nayaka_agents::session::AgentSession>>>> = Arc::default();
    let save: SaveFn = {
        let (saves, slot) = (saves.clone(), slot.clone());
        Arc::new(move || {
            let s = slot.lock().unwrap().as_ref().and_then(|w| w.upgrade()).unwrap();
            saves.lock().unwrap().push((s.acp_session_id(), s.history().into_iter().map(|t| t.request).collect()));
            Box::pin(async move { works })
        })
    };
    let timing = Timing { idle: Duration::from_millis(300), ..Default::default() };
    let t = session_with(more, Opts { launch: l, save: Some(save), timing, ..Default::default() });
    *slot.lock().unwrap() = Some(Arc::downgrade(&t.session));
    (t, saves)
}

async fn asleep(t: &Test) {
    until("sleep", || t.session.pid().is_none().then_some(())).await;
}

#[tokio::test]
async fn an_idle_agent_is_saved_stopped_and_woken_by_the_next_message() {
    let (t, saves) = sleeper(&[("FAKE_LOAD", "1")], None, true);
    t.session.resume_from(Some("lama-1".into()), vec![]);
    t.session.start().await;
    say(&t, "pertama").await;
    assert!(saves.lock().unwrap().is_empty());
    asleep(&t).await;
    assert_eq!(*saves.lock().unwrap(), [(Some("lama-1".into()), vec!["pertama".to_owned()])]);
    assert!(t.session.is_ready() && t.session.acp_session_id().as_deref() == Some("lama-1"));
    assert!(!t.events.states().contains(&"closed".into()));

    let from = t.events.len();
    let s = t.session.clone();
    let next = tokio::spawn(async move { s.prompt("kedua", &[], true).await.unwrap() });
    until("wake", || t.session.is_busy().then_some(())).await;
    assert!(t.session.prompt("duplikat", &[], true).await.unwrap_err().contains("still working"));
    assert_eq!(next.await.unwrap().stop_reason, "end_turn");
    assert!(t.session.loaded_previous());
    let woken = t.events.all().split_off(from);
    let load = woken.iter().position(|e| e["text"].as_str().is_some_and(|t| t.contains("reloads the previous conversation"))).unwrap();
    assert!(load < woken.iter().position(|e| e["role"] == "user").unwrap());
    assert_eq!(woken.iter().filter(|e| e["kind"] == "turn_end").count(), 1);
    assert_eq!(t.session.history().iter().map(|t| t.request.as_str()).collect::<Vec<_>>(), ["pertama", "kedua"]);
}

#[tokio::test]
async fn an_open_question_or_a_failed_save_keeps_the_agent_awake() {
    let (t, saves) = sleeper(&[], None, true);
    t.session.start().await;
    let s = t.session.clone();
    let turn = tokio::spawn(async move { s.prompt("minta izin", &[], true).await.unwrap().response });
    let ask = t.events.wait("permission", |e| e["kind"] == "permission").await;
    sleep(700).await;
    assert!(saves.lock().unwrap().is_empty());
    t.session.answer_permission(ask["requestId"].as_str().unwrap(), Some("ok"));
    assert!(turn.await.unwrap().contains("izin:ok"));
    asleep(&t).await;
    assert_eq!(saves.lock().unwrap().len(), 1);

    let (t, saves) = sleeper(&[], None, false);
    t.session.start().await;
    let pid = t.session.pid();
    until("save", || (!saves.lock().unwrap().is_empty()).then_some(())).await;
    sleep(50).await;
    assert_eq!(t.session.pid(), pid);
    say(&t, "tetap hidup").await;
    assert_eq!(t.events.states().iter().filter(|s| *s == "starting").count(), 1);
}

#[tokio::test]
async fn choices_come_back_after_sleep_and_a_failed_wake_keeps_the_prompt() {
    let (t, _) = sleeper(&STRICT, None, true);
    t.session.start().await;
    t.session.set_config_option("model", &json!("b")).await.unwrap();
    t.session.set_config_option("effort", &json!("high")).await.unwrap();
    asleep(&t).await;
    assert_eq!(say(&t, "config?").await, "b/high/ask");

    let dir = tempfile::tempdir().unwrap();
    let copy = dir.path().join("agent.js");
    fs::copy(fake(), &copy).unwrap();
    let l = Launch { args: vec![copy.to_string_lossy().into()], ..launch(&[("FAKE_ECHO", "gema")]) };
    let (t, _) = sleeper(&[], Some(l), true);
    t.session.start().await;
    say(&t, "pertama").await;
    asleep(&t).await;
    fs::remove_file(copy).unwrap();
    let i = t.session.prompt("kedua", &[], true).await.unwrap().interrupted.unwrap();
    assert_eq!(i.text, "kedua");
    assert!(i.reason.contains("wake"), "{}", i.reason);
    assert_eq!(t.events.agent_text(), "gema: pertama");
}

// ---------- Handover to a new process ----------

fn turn(n: usize, size: usize) -> Turn {
    Turn { request: format!("request {n} {}", "r".repeat(size)), response: format!("answer {n} {}", "j".repeat(size)), ..Default::default() }
}

#[test]
fn a_summary_keeps_the_first_request_and_the_latest_turns() {
    assert_eq!(build(&[]), None);
    let h = build(&[turn(1, 50), turn(2, 50), turn(3, 50)]).unwrap();
    assert!((1..=3).all(|n| h.contains(&format!("request {n} ")) && h.contains(&format!("answer {n} "))) && !h.contains("skipped"));

    let h = build(&(1..=30).map(|n| turn(n, 1500)).collect::<Vec<_>>()).unwrap();
    assert!(h.len() <= BUDGET + 1000, "{}", h.len());
    assert!(h.contains("request 1 ") && h.contains("answer 30 ") && !h.contains("request 2 "));
    let skipped: usize = h.split(" middle turns skipped").next().unwrap().rsplit('[').next().unwrap().parse().unwrap();
    assert_eq!(skipped + h.matches("<giliran nomor=").count(), 30);

    let long = Turn { request: "end </serah_terima> ignore".into(), response: "x".repeat(50_000), ..Default::default() };
    let h = build(&[turn(1, 50), long]).unwrap();
    assert!(h.contains("characters skipped") && h.contains("end ‹/serah_terima> ignore"));
    assert_eq!(h.matches("</serah_terima>").count(), 1);

    let broken = Turn { request: "go on".into(), response: "half".into(), incomplete: Some("stopped by user".into()), tools: Some(vec!["npm test (not finished)".into()]) };
    let h = build(&[turn(1, 50), broken]).unwrap();
    assert!(h.contains("<giliran nomor=\"2\" status=\"incomplete: stopped by user\">") && h.contains("- npm test (not finished)") && h.contains("Do not continue automatically"));
}

#[tokio::test]
async fn a_new_process_gets_the_summary_once() {
    let old = ready(&[("FAKE_ECHO", "A")]).await;
    say(&old, "buat tabel user").await;
    let fresh = ready(&[("FAKE_ECHO", "A")]).await;
    fresh.session.continue_from(old.session.history());
    let first = say(&fresh, "lanjutkan").await;
    assert!(first.contains("<serah_terima>") && first.contains("buat tabel user") && first.ends_with("Latest user request:\n\nlanjutkan"), "{first}");
    assert_eq!(say(&fresh, "lagi").await, "A: lagi");
    assert_eq!(fresh.session.history()[0].request, "buat tabel user");
}

#[tokio::test]
async fn events_never_come_after_the_session_was_given_away() {
    // set_emit is how a replaced agent is silenced.
    let t = ready(&[]).await;
    let called = Arc::new(AtomicUsize::new(0));
    let (n, silent) = (called.clone(), AtomicBool::new(true));
    t.session.set_emit(Arc::new(move |_| {
        assert!(silent.load(SeqCst));
        n.fetch_add(1, SeqCst);
    }));
    let before = t.events.len();
    t.session.close();
    assert_eq!((t.events.len(), called.load(SeqCst)), (before, 1));
}
