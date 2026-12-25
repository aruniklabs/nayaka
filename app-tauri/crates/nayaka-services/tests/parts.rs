#![cfg_attr(windows, allow(unused_imports))]
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Local, TimeZone};
use nayaka_agents::group::Candidate;
use nayaka_data::util::iso;
use nayaka_services::account_limits::{antigravity_limits_from, claude_limits_from, read_antigravity, read_claude};
use nayaka_services::design_pick::{Rect, capture_rect, clean_pick, format_pick};
use nayaka_services::notify::{Throttle, notice_for};
use nayaka_services::quick_search::{fuzzy_score, project_files, rank_files, search_files, search_transcript};
use nayaka_services::router::{self, Config, RouterStore, route};
use nayaka_services::scheduler::{ScheduleStore, clean, is_due, next_run};
use nayaka_services::usage_history::{Limit, quota_for, usage_history};
use serde_json::{Value, json};
use tempfile::tempdir;

fn who(id: &str, agent: &str, name: &str) -> Candidate {
    Candidate { id: id.into(), agent_id: agent.into(), name: name.into() }
}

#[test]
fn the_router_takes_rules_then_the_fallback() {
    let all = [who("m1", "claude", "Claude Code"), who("m2", "codex", "Codex")];
    let cost = |a: &str| if a == "claude" { (0.4, 100.0) } else { (0.1, 900.0) };
    let go = |t: &str, c: &Config, lead, last| route(t, &all, c, cost, lead, last).unwrap();
    let base = Config::default();
    let (id, why) = go("Tolong REVIEW kode login", &base, None, None);
    assert!(id == "m2" && why.contains("review"));
    assert_eq!(go("perbaiki ui form", &base, None, None).0, "m1");
    assert_eq!(go("baca guide ini", &base, None, None).0, "m2", "ui is not a word in guide");
    let with = |f: &str| router::clean(&json!({ "rules": [{ "keywords": ["dokumentasi"], "agent": "antigravity" }], "fallback": f })).unwrap();
    assert_eq!(go("tulis dokumentasi", &with("cheapest"), None, None).0, "m2", "that agent is not in the group");
    assert_eq!(go("x", &with("lead"), Some("m1"), None).0, "m1");
    assert_eq!(go("x", &with("rotate"), None, Some("m1")).0, "m2");
    assert_eq!(go("x", &with("rotate"), None, Some("m2")).0, "m1");
    assert_eq!(go("x", &with("rotate"), None, None).0, "m1");
    let (id, why) = route("x", &all, &base, |a| (0.0, cost(a).1), None, None).unwrap();
    assert!(id == "m1" && why.contains("token"));
    assert_eq!(route("x", &[], &base, cost, None, None), None);
}

#[test]
fn router_settings_are_checked_and_saved() {
    let bad = |v: Value| router::clean(&v).unwrap_err();
    assert!(bad(json!({ "rules": [{ "keywords": ["a"], "agent": "gemini" }] })).contains("Unknown agent"));
    assert!(bad(json!({ "rules": [{ "keywords": ["  "], "agent": "codex" }] })).contains("at least one"));
    assert!(bad(Value::Null).contains("Invalid"));
    let c = router::clean(&json!({ "rules": [{ "keywords": [" tes ", ""], "agent": "codex" }], "fallback": "aneh" })).unwrap();
    assert_eq!((c.rules[0].keywords.as_slice(), c.fallback.as_str()), (&["tes".to_string()][..], "cheapest"));
    let dir = tempdir().unwrap();
    let file = dir.path().join("router.json");
    let mut s = RouterStore::new(file.clone());
    assert_eq!(s.get(), &Config::default());
    s.set(&json!({ "rules": [], "fallback": "rotate" })).unwrap();
    assert_eq!(json!(RouterStore::new(file).get()), json!({ "rules": [], "fallback": "rotate" }));
}

fn schedule(more: Value) -> Value {
    let mut v = json!({ "id": "a", "name": "Tes pagi", "agentId": "codex", "cwd": "/p", "prompt": "jalankan tes", "time": "08:30", "days": [1, 2, 3, 4, 5], "enabled": true, "worktree": false });
    v.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    v
}

#[test]
fn a_schedule_runs_once_and_only_shortly_after_its_time() {
    // 7 December 2026 is a Monday.
    let at = |h, m| Local.with_ymd_and_hms(2026, 12, 7, h, m, 0).unwrap();
    let one = |more: Value| clean(&schedule(more), Some("a")).unwrap();
    let s = one(json!({}));
    assert!(!is_due(&s, at(8, 29)) && is_due(&s, at(8, 30)) && is_due(&s, at(9, 29)) && !is_due(&s, at(10, 0)));
    let ran = nayaka_services::scheduler::Schedule { last_run: Some(at(8, 30).timestamp_millis()), ..s.clone() };
    assert!(!is_due(&ran, at(8, 31)));
    assert!(!is_due(&one(json!({ "enabled": false })), at(8, 30)) && !is_due(&one(json!({ "days": [0] })), at(8, 30)));
    assert_eq!(next_run(&s, at(7, 0)), Some(at(8, 30).timestamp_millis()));
    assert_eq!(next_run(&s, at(9, 0)), Some(at(8, 30).timestamp_millis() + 86_400_000));
    assert_eq!(next_run(&one(json!({ "enabled": false })), at(7, 0)), None);
}

#[test]
fn schedules_are_checked_and_saved() {
    let bad = |v: Value| clean(&schedule(v), None).unwrap_err();
    assert!(bad(json!({ "time": "25:00" })).contains("Invalid time"));
    assert!(bad(json!({ "days": [] })).contains("at least one day"));
    assert!(bad(json!({ "prompt": " " })).contains("prompt"));
    assert_eq!(clean(&schedule(json!({ "time": "7:05" })), None).unwrap().time, "07:05");
    let dir = tempdir().unwrap();
    let file = dir.path().join("schedules.json");
    let mut st = ScheduleStore::new(file.clone());
    let s = st.save(&schedule(json!({}))).unwrap();
    assert!(s.last_run.is_some(), "a new one does not run for a time that has passed");
    let edit = st.save(&schedule(json!({ "id": s.id, "name": "Ganti nama" }))).unwrap();
    assert_eq!(edit.last_run, s.last_run);
    let again = ScheduleStore::new(file.clone());
    assert_eq!((again.list().len(), again.list()[0].name.as_str(), again.list()[0].last_run), (1, "Ganti nama", s.last_run));
    st.remove(&s.id).unwrap();
    assert!(ScheduleStore::new(file.clone()).list().is_empty());

    let now = Local::now();
    fs::write(&file, json!([schedule(json!({ "time": now.format("%H:%M").to_string(), "days": [0, 1, 2, 3, 4, 5, 6] })), { "id": "broken" }]).to_string()).unwrap();
    let mut st = ScheduleStore::new(file.clone());
    assert_eq!((st.take_due(now).len(), st.take_due(now).len(), ScheduleStore::new(file).take_due(now).len()), (1, 0, 0));
}

#[test]
fn limits_of_claude_and_antigravity() {
    let at = |s: &str| Some(DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis());
    let v = json!({ "rate_limits": { "five_hour": { "utilization": 40, "resets_at": "2026-12-22T17:10:00+00:00" }, "seven_day": { "utilization": 49, "resets_at": null }, "seven_day_opus": null } });
    let limit = |percent, window_minutes, resets_at, group: Option<&str>| Limit { percent, window_minutes, resets_at, group: group.map(Into::into) };
    assert_eq!(claude_limits_from(&v), [limit(40.0, 300, at("2026-12-22T17:10:00Z"), None), limit(49.0, 10_080, None, None)]);
    for v in [json!(null), json!({}), json!({ "rate_limits": null }), json!({ "rate_limits": { "five_hour": { "utilization": null } } }), json!({ "rate_limits": { "five_hour": { "utilization": 140 } } })] {
        assert!(claude_limits_from(&v).is_empty());
    }
    let bucket = |w: &str, left: Value| json!({ "window": w, "remaining_fraction": left, "reset_time": "2026-12-29T03:46:34Z" });
    let agy = |g: Value| json!({ "command": { "data": { "groups": [g] } } });
    let when = at("2026-12-29T03:46:34Z");
    assert_eq!(
        antigravity_limits_from(&agy(json!({ "name": "Gemini Models", "buckets": [bucket("weekly", json!(0)), bucket("5h", json!(0.75))] }))),
        [limit(100.0, 10_080, when, Some("Gemini Models")), limit(25.0, 300, when, Some("Gemini Models"))]
    );
    for v in [json!(null), json!({}), agy(json!({ "buckets": null })), agy(json!(null)), agy(json!({ "buckets": [bucket("moon", json!(1)), bucket("weekly", json!(2)), bucket("weekly", json!(null))] }))] {
        assert!(antigravity_limits_from(&v).is_empty());
    }
}

/// A program that is run instead of an agent.
#[cfg(unix)]
fn script(dir: &Path, body: &str) -> String {
    let p = dir.join("agent");
    let tmp = dir.join("agent.new");
    fs::write(&tmp, format!("#!/usr/bin/env python3\nimport sys, json, os, time\n{body}")).unwrap();
    fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fs::rename(&tmp, &p).unwrap();
    p.to_string_lossy().into()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn limits_are_asked_without_a_message() {
    let dir = tempdir().unwrap();
    let env = std::env::vars().collect();
    let seen = dir.path().join("seen");
    let answer = r#"
for line in sys.stdin:
    r = json.loads(line)
    open(SEEN, 'a').write(r['type'] + ' ' + r['request']['subtype'] + '\n')
    print(json.dumps({'type': 'system'})); print('noise')
    data = {'rate_limits': {'five_hour': {'utilization': 7}}} if r['request']['subtype'] == 'get_usage' else {}
    print(json.dumps({'type': 'control_response', 'response': {'subtype': SUB, 'request_id': r['request_id'], 'error': 'no', 'response': data}}), flush=True)
"#;
    let wait = Duration::from_secs(15);
    let own = |sub: &str| answer.replace("SEEN", &format!("{:?}", seen.to_str().unwrap())).replace("SUB", sub);
    let ok = read_claude(&script(dir.path(), &own("'success'")), &env, dir.path(), wait).await.unwrap();
    assert_eq!((ok.len(), ok[0].percent), (1, 7.0));
    assert_eq!(fs::read_to_string(&seen).unwrap(), "control_request initialize\ncontrol_request get_usage\n");
    assert_eq!(read_claude(&script(dir.path(), &own("'error'")), &env, dir.path(), wait).await.unwrap_err(), "no");
    let stuck = script(dir.path(), "open('pid', 'w').write(str(os.getpid()))\ntime.sleep(60)");
    assert!(read_claude(&stuck, &env, dir.path(), Duration::from_secs(2)).await.unwrap_err().contains("in time"));
    #[cfg(target_os = "linux")]
    if let Ok(pid) = fs::read_to_string(dir.path().join("pid")) {
        assert!(!Path::new("/proc").join(pid).exists(), "the program was stopped");
    }
    assert!(read_antigravity(&script(dir.path(), "sys.exit(1)"), &env, dir.path(), wait).await.is_err());
    assert!(read_antigravity(&script(dir.path(), "print('not json')"), &env, dir.path(), wait).await.is_err());
    let good = script(dir.path(), "print(json.dumps({'command': {'data': {'groups': [{'buckets': [{'window': '5h', 'remaining_fraction': 0.5}]}]}}} if sys.argv[1:] == ['usage', '--json'] else {}))");
    assert_eq!(read_antigravity(&good, &env, dir.path(), wait).await.unwrap()[0].percent, 50.0);
}

#[test]
fn history_of_claude_and_codex() {
    let dir = tempdir().unwrap();
    let (claude, codex) = (dir.path().join("claude"), dir.path().join("codex"));
    fs::create_dir_all(claude.join("p")).unwrap();
    fs::create_dir_all(codex.join("2026/12/01")).unwrap();
    let now = Local::now();
    let when = iso(now.timestamp_millis() as u64 - 60_000);
    let row = json!({ "type": "assistant", "timestamp": when, "requestId": "r", "message": { "id": "m", "usage": { "input_tokens": 100, "output_tokens": 50, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 5 } } });
    fs::write(claude.join("p/session.jsonl"), format!("{row}\n{row}\n{{broken \"usage\"\n")).unwrap();
    let row = json!({ "timestamp": when, "payload": { "type": "token_count", "info": { "last_token_usage": { "input_tokens": 200, "output_tokens": 80, "cached_input_tokens": 20 } }, "rate_limits": { "primary": { "used_percent": 45, "window_minutes": 300, "resets_in_seconds": 3600 } } } });
    fs::write(codex.join("2026/12/01/rollout-1.jsonl"), format!("{row}\n")).unwrap();
    let q = quota_for("claude", &claude, now.timestamp_millis());
    assert_eq!((q.tokens_5h, q.messages_5h), (160, 1), "the same message is written twice");
    assert_eq!(json!(q)["tokens5h"], 160);
    let q = quota_for("codex", &codex, now.timestamp_millis());
    assert_eq!((q.limits.len(), q.limits[0].percent, q.limits[0].window_minutes), (1, 45.0, 300));
    assert_eq!(q.limits[0].resets_at, Some(q.seen_at.unwrap() + 3_600_000));
    // Two days, so the test also works just after midnight.
    let h = usage_history(&[claude.clone(), claude], &[codex], 2, now);
    let sums: Vec<_> = h.iter().map(|d| (d.agent, d.input, d.output, d.cached, d.messages)).collect();
    assert_eq!(sums, [("claude", 110, 50, 5, 1), ("codex", 180, 80, 20, 1)]);
}

#[test]
fn notifications_for_events_that_matter() {
    let say = |v: Value| notice_for(&v, "Codex");
    let end = |why: &str| json!({ "kind": "turn_end", "stopReason": why });
    assert_eq!(say(end("end_turn")).unwrap().title, "Codex is done");
    assert_eq!(say(end("cancelled")), None);
    assert!(say(end("max_tokens")).unwrap().body.contains("max_tokens"));
    assert_eq!(say(json!({ "kind": "permission", "title": "Jalankan  npm\ntest" })).unwrap().body, "Jalankan npm test");
    assert_eq!(say(json!({ "kind": "state", "state": "ready" })), None);
    assert_eq!(say(json!({ "kind": "state", "state": "error", "detail": "putus" })).unwrap().body, "putus");
    assert_eq!(say(json!({ "kind": "notice", "level": "error", "text": "Prompt failed: quota exhausted" })).unwrap().body, "quota exhausted");
    assert_eq!(say(json!({ "kind": "notice", "level": "error", "text": "Jawaban gagal disimpan" })), None);
    assert_eq!(say(json!({ "kind": "message", "role": "agent", "text": "hai" })), None);
    let mut t = Throttle::new(3000);
    assert!(t.allow("a", 0) && !t.allow("a", 1000) && t.allow("b", 1000) && t.allow("a", 3500));
}

#[test]
fn files_are_ranked_by_how_well_they_match() {
    let score = |q: &str, p: &str| fuzzy_score(q, p);
    assert_eq!((score("xyz", "src/main/main.ts"), score("", "apa saja")), (None, Some(0.0)));
    assert!(score("main", "src/main.ts") > score("main", "main/other.ts"));
    assert_eq!(score("main zzz", "src/main.ts"), None);
    assert!(score("rnd", "src/renderer/renderer.ts") >= Some(0.0) && score("README", "docs/readme.md") > Some(0.0));
    let files: Vec<String> = ["src/a.ts", "src/main/main.ts", "README.md", "src/renderer/renderer.ts", "test/main.test.ts"].map(Into::into).into();
    let r = rank_files(&files, "main", 2);
    assert_eq!((r.len(), r[0].as_str()), (2, "src/main/main.ts"));
    assert!(rank_files(&files, "  ", 20).is_empty());
}

#[tokio::test]
async fn project_files_without_installed_ones() {
    let dir = tempdir().unwrap();
    let put = |f: &str, year: u64| {
        let p = dir.path().join(f);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        let file = fs::File::create(p).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(year * 31_557_600)).unwrap();
    };
    for (f, year) in [("old.ts", 50), ("new.ts", 54), ("src/same-b.ts", 52), ("src/same-a.ts", 52), ("node_modules/x/i.js", 55), (".git/HEAD", 55)] {
        put(f, year);
    }
    assert_eq!(search_files(dir.path(), "   ", 4).await, ["new.ts", "src/same-a.ts", "src/same-b.ts", "old.ts"]);
    assert_eq!(search_files(dir.path(), "same", 20).await, rank_files(&project_files(dir.path()).await, "same", 20));

    // In a repository the ignored files are left out too.
    let repo = tempdir().unwrap();
    let git = nayaka_git::exec::exec("git", &["init", "-q"], repo.path(), &[], None).await;
    assert!(git.ok(), "{}", git.stderr);
    for (f, body) in [(".gitignore", "secret.txt"), ("secret.txt", ""), ("app.ts", "")] {
        fs::write(repo.path().join(f), body).unwrap();
    }
    let mut files = project_files(repo.path()).await;
    files.sort();
    assert_eq!(files, [".gitignore", "app.ts"]);
}

#[test]
fn text_of_conversations_is_found() {
    let msg = |role: &str, text: &str| json!({ "event": { "kind": "message", "role": role, "text": text } });
    let all = [msg("user", "buat nomor invoice"), msg("agent", "Nomor invoice otomatis sudah dibuat\ndengan format INV/2026"), msg("thought", "invoice dipikirkan")];
    let hit = search_transcript("a", "Invoice", &all, " INVOICE ").unwrap();
    assert_eq!((hit.key.as_str(), hit.role.as_str()), ("a", "agent"));
    assert!(hit.snippet.contains("invoice otomatis") && !hit.snippet.contains('\n'));
    let long = format!("{}İ kata É{}", "x ".repeat(60), " y".repeat(60));
    let hit = search_transcript("a", "", &[msg("user", &long)], "KATA é").unwrap();
    assert!(hit.snippet.starts_with('…') && hit.snippet.ends_with('…') && hit.snippet.contains("kata É"));
    assert!(search_transcript("a", "", &all, "i").is_none() && search_transcript("a", "", &all, "tidak ada").is_none());
}

#[test]
fn a_picked_element_is_checked_and_fenced() {
    assert_eq!((clean_pick(&Value::Null), clean_pick(&json!({}))), (None, None));
    let p = clean_pick(&json!({ "html": "x".repeat(9000), "selector": "div", "tag": "d<iv>", "css": { "color": "red", "bad key!": "1", "w": 5 }, "rect": { "x": 1, "y": 2, "width": -5, "height": "a" } })).unwrap();
    assert_eq!((p.html.len(), p.tag.as_str(), p.css.as_slice()), (3500, "div", &[("color".to_string(), "red".to_string())][..]));
    assert_eq!(p.rect, Rect { x: 1.0, y: 2.0, width: 0.0, height: 0.0 });
    let t = format_pick(&p, true);
    assert!(t.contains("<element_data>") && t.contains("color: red;") && t.contains("attached") && t.ends_with("My request: "));
    let r = |x, y, width, height| Rect { x, y, width, height };
    assert_eq!(capture_rect(&r(-10.0, 5.0, 100.0, 50.0), 80.0, 200.0), Some(r(0.0, 5.0, 80.0, 50.0)));
    assert_eq!(capture_rect(&r(500.0, 0.0, 10.0, 10.0), 100.0, 100.0), None);
}
