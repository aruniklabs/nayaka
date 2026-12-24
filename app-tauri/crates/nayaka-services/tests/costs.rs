use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, Ordering::SeqCst};
use std::sync::Arc;

use chrono::NaiveDate;
use indexmap::IndexMap;
use nayaka_services::agent_usage::{MeasuredDay, Usage, add_dsh_session, dsh_usage, is_nayaka_dsh, router_usage};
use nayaka_services::costs::{CostLine, CostTracker, CostView, External, detect_local_agents};
use serde_json::{Value, json};
use tempfile::TempDir;

const TODAY: &str = "2026-12-19";

fn day(s: &str) -> NaiveDate {
    s.parse().unwrap()
}
fn before(days: u64) -> String {
    (day(TODAY) - chrono::Days::new(days)).to_string()
}
fn usage(amount: f64) -> Value {
    money(amount, "USD")
}
fn money(amount: f64, currency: &str) -> Value {
    json!({ "kind": "usage", "usage": { "used": 1, "size": 10, "cost": { "amount": amount, "currency": currency } } })
}
fn used(n: u64) -> Value {
    json!({ "kind": "usage", "usage": { "used": n, "size": 128000 } })
}
fn tokens(total: u64, input: u64, output: u64, cached: u64) -> Value {
    json!({ "kind": "tokens", "tokens": { "total": total, "input": input, "output": output, "thought": 0, "cachedRead": cached, "cachedWrite": 0, "turns": 1 } })
}
fn end() -> Value {
    json!({ "kind": "turn_end", "stopReason": "end_turn" })
}
fn near(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-9, "{a} is not {b}");
}

struct Costs {
    _dir: TempDir,
    file: PathBuf,
}

impl Costs {
    fn empty() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Costs { file: dir.path().join("costs.json"), _dir: dir }
    }
    fn with(v: Value) -> Self {
        let c = Self::empty();
        c.put(&v);
        c
    }
    fn put(&self, v: &Value) {
        fs::write(&self.file, v.to_string()).unwrap();
    }
    fn open(&self) -> CostTracker {
        self.local(&[])
    }
    fn local(&self, local: &[(&str, &str)]) -> CostTracker {
        let local = local.iter().map(|(a, u)| (a.to_string(), u.to_string())).collect();
        CostTracker::with(self.file.clone(), Arc::new(|| day(TODAY)), local)
    }
    fn saved(&self) -> Value {
        serde_json::from_str(&fs::read_to_string(&self.file).unwrap()).unwrap()
    }
}

fn view(c: &CostTracker) -> CostView {
    c.view(&External::default())
}
fn line(c: &CostTracker, agent: &str) -> CostLine {
    view(c).days[0].lines.iter().find(|l| l.agent == agent).unwrap().clone()
}
fn one_day(m: MeasuredDay) -> Usage {
    [(TODAY.to_string(), m)].into()
}

#[test]
fn steps_add_up_per_agent_and_day() {
    let f = Costs::empty();
    let shift = Arc::new(AtomicI32::new(0));
    let open = || {
        let s = shift.clone();
        CostTracker::with(f.file.clone(), Arc::new(move || day(TODAY) + chrono::Days::new(s.load(SeqCst) as u64)), IndexMap::new())
    };
    let mut c = open();
    for (source, agent, e) in [
        ("s1:", "claude", usage(0.1)), ("s1:", "claude", usage(0.25)), ("s1:", "claude", usage(0.25)), ("s2:m1", "claude", usage(0.05)),
        ("s2:m2", "codex", tokens(1000, 0, 0, 0)), ("s2:m2", "codex", tokens(1500, 0, 0, 0)), ("s2:m2", "codex", end()),
    ] {
        c.observe(source, agent, &e);
    }
    let v = view(&c);
    assert_eq!(v.days[0].date, TODAY);
    near(v.today_usd, 0.3);
    assert_eq!(v.today_tokens, 1500.0);
    assert_eq!(v.days[0].lines.iter().map(|l| l.agent.as_str()).collect::<Vec<_>>(), ["claude", "codex"]);
    assert_eq!(v.days[0].lines[1].prompts, 1);
    c.set_budget(Some(0.3)).unwrap();
    assert!(c.over_budget().is_some());
    assert!(c.set_budget(Some(-1.0)).unwrap_err().contains("lebih dari 0"));
    let again = open();
    assert_eq!(again.budget(), Some(0.3));
    near(again.today_usd(), 0.3);
    // The next day starts at zero and keeps this one.
    shift.store(1, SeqCst);
    assert_eq!(again.today_usd(), 0.0);
    assert!(again.over_budget().is_none());
    assert_eq!(view(&again).days[0].date, TODAY);
}

#[test]
fn estimates_stay_apart_from_reported_cost() {
    let f = Costs::empty();
    let mut c = f.open();
    c.observe("s:m1", "claude", &usage(2.0));
    c.observe("s:m2", "codex", &tokens(2_000_000, 0, 0, 0));
    c.observe("s:m3", "opencode", &tokens(500_000, 0, 0, 0));
    c.observe("s:m4", "pi", &end());
    assert_eq!(line(&c, "claude").est_usd, None);
    near(line(&c, "codex").est_usd.unwrap(), 2.5);
    assert_eq!(line(&c, "codex").rate, Some(1.25));
    assert_eq!(line(&c, "opencode").est_usd, None, "no price for a model the user chose");
    assert_eq!(line(&c, "pi").tokens, 0.0);
    let v = view(&c);
    assert_eq!(v.today_usd, 2.0);
    near(v.today_est_usd, 2.5);
    assert_eq!(v.days[0].lines[0].agent, "codex");
}

#[test]
fn context_size_counts_only_without_real_tokens() {
    let f = Costs::empty();
    let mut c = f.open();
    for e in [used(10_000), used(30_000), end(), used(50_000), end()] {
        c.observe("s:d", "deepseek", &e);
    }
    for e in [used(90_000), tokens(1000, 0, 0, 0), end()] {
        c.observe("s:x", "claude", &e);
    }
    let ds = line(&c, "deepseek");
    assert_eq!((ds.tokens, ds.tokens_approx), (80_000.0, true));
    near(ds.est_usd.unwrap(), 0.0224);
    let cl = line(&c, "claude");
    assert_eq!((cl.tokens, cl.tokens_approx), (1000.0, false));
}

#[test]
fn an_old_file_reads_unchanged_and_rates_survive() {
    let days = json!({ TODAY: { "claude": { "costs": { "USD": 800.5 }, "tokens": 148000000, "prompts": 25 }, "opencode": { "costs": {}, "tokens": 4374168, "prompts": 33 }, "deepseek": { "costs": {}, "tokens": 0, "prompts": 2 } } });
    let f = Costs::with(json!({ "days": days, "budget": null, "rates": { "opencode": 0.5, "bad": "x" } }));
    let mut c = f.open();
    assert_eq!(line(&c, "claude").usd(), 800.5);
    near(line(&c, "opencode").est_usd.unwrap(), 2.187084);
    assert_eq!(line(&c, "deepseek").est_usd, None);
    c.set_budget(Some(900.0)).unwrap();
    assert_eq!(f.saved()["rates"], json!({ "opencode": 0.5 }));
    assert_eq!(f.saved()["days"], days);
}

#[test]
fn agents_on_a_local_server_have_no_price_of_their_own() {
    let home = tempfile::tempdir().unwrap();
    let put = |file: &str, body: &str| {
        let p = home.path().join(file);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    };
    assert!(detect_local_agents(home.path()).is_empty());
    put(".pi/agent/settings.json", r#"{"defaultProvider":"r"}"#);
    put(".pi/agent/models.json", r#"{"providers":{"r":{"baseUrl":"http://localhost:20128/v1"}}}"#);
    put(".config/opencode/opencode.jsonc", "{\n // comment\n \"provider\": { \"r\": { \"options\": { \"baseURL\": \"http://127.0.0.1:20128/v1\", }, }, },\n \"model\": \"r/m\",\n}\n");
    put(".dsh/profiles/acp/cordis.patch.yml", "- id: acp\n  config:\n    provider: deepseek-official\n    model: \"custom-model\"\n");
    let local = detect_local_agents(home.path());
    assert_eq!(json!(local), json!({ "pi": "http://localhost:20128/v1", "opencode": "http://127.0.0.1:20128/v1", "deepseek": "a custom endpoint (model custom-model)" }));
    put(".dsh/profiles/acp/cordis.patch.yml", "    model: deepseek-chat\n");
    assert!(!detect_local_agents(home.path()).contains_key("deepseek"));

    let f = Costs::empty();
    let own = [("pi", "http://localhost:20128/v1"), ("opencode", "http://127.0.0.1:20128/v1")];
    let mut c = f.local(&own);
    c.observe("s:p", "pi", &used(40_000));
    c.observe("s:p", "pi", &end());
    c.observe("s:o", "opencode", &tokens(500_000, 0, 0, 0));
    assert_eq!((line(&c, "pi").local.as_deref(), line(&c, "pi").tokens, line(&c, "pi").est_usd), (Some("http://localhost:20128/v1"), 40_000.0, None));
    c.save().unwrap();
    let mut v = f.saved();
    v["rates"] = json!({ "opencode": 1 });
    f.put(&v);
    let d = f.local(&own);
    assert_eq!(line(&d, "opencode").local, None);
    near(line(&d, "opencode").est_usd.unwrap(), 0.5);
}

#[test]
fn a_token_split_is_priced_by_its_parts() {
    let f = Costs::empty();
    let mut c = f.open();
    c.observe("s:a", "antigravity", &tokens(1_150_000, 1_100_000, 50_000, 100_000));
    c.observe("s:a", "antigravity", &tokens(1_250_000, 1_200_000, 50_000, 100_000));
    let l = line(&c, "antigravity");
    assert_eq!((l.input, l.output, l.cached), (Some(1_100_000.0), Some(50_000.0), Some(100_000.0)));
    near(l.measured_usd.unwrap(), 2.82);
    assert_eq!(l.est_usd, None);
    let v = view(&c);
    assert_eq!((v.today_measured_usd, v.today_usd), (None, 0.0));
    near(v.today_est_usd, 2.82);
    // A cost from the agent wins over any calculation.
    c.observe("s:a", "antigravity", &usage(7.0));
    let l = line(&c, "antigravity");
    assert_eq!((l.usd(), l.est_usd, l.measured_usd), (7.0, None, None));
}

#[test]
fn the_router_has_its_own_line() {
    let f = Costs::empty();
    let mut c = f.local(&[("deepseek", "a custom endpoint (model m)")]);
    c.observe("s:d", "deepseek", &used(70_000));
    c.observe("s:d", "deepseek", &end());
    let router = one_day(MeasuredDay { input: 1_000_000.0, output: 20_000.0, cached: 600_000.0, requests: 40, cost: Some(1.5) });
    let log = one_day(MeasuredDay { input: 1000.0, output: 50.0, cached: 69_000.0, requests: 1, cost: None });
    let v = c.view(&External { router, agents: [("deepseek".to_string(), log)].into() });
    let r = v.days[0].lines.iter().find(|l| l.router).unwrap();
    assert_eq!((r.input, r.output, r.cached, r.prompts, r.measured_usd), (Some(400_000.0), Some(20_000.0), Some(600_000.0), 40, Some(1.5)));
    let d = v.days[0].lines.iter().find(|l| l.agent == "deepseek").unwrap();
    assert_eq!((d.input, d.output, d.cached, d.tokens, d.tokens_approx), (Some(1000.0), Some(50.0), Some(69_000.0), 70_050.0, false));
    assert_eq!(d.local.as_deref(), Some("a custom endpoint (model m)"));
    assert_eq!((v.today_tokens, v.today_measured_usd), (70_050.0, Some(1.5)));
}

#[test]
fn unknown_zero_and_tiny_costs_stay_different() {
    let f = Costs::empty();
    let c = f.open();
    for cost in [None, Some(0.0), Some(0.00001)] {
        let v = c.view(&External { router: one_day(MeasuredDay { input: 100.0, output: 12.0, requests: 1, cost, ..Default::default() }), ..Default::default() });
        assert_eq!((v.days[0].lines[0].measured_usd, v.today_measured_usd, v.today_usd), (cost, cost, 0.0));
        let shown = serde_json::to_value(&v).unwrap();
        assert_eq!(shown["days"][0]["lines"][0].get("measuredUsd").is_some(), cost.is_some());
    }
    let mut c = f.open();
    c.observe("a:", "claude", &usage(0.0));
    c.observe("b:", "opencode", &tokens(500_000, 500_000, 0, 0));
    assert_eq!(line(&c, "claude").costs.get("USD"), Some(&0.0));
    assert!(line(&c, "opencode").costs.is_empty());
    c.observe("a:", "claude", &usage(0.0004));
    near(c.today_usd(), 0.0004);
}

#[test]
fn an_agent_log_alone_gives_a_day() {
    let c = Costs::empty().open();
    let log = one_day(MeasuredDay { input: 100.0, output: 12.0, requests: 1, ..Default::default() });
    let v = c.view(&External { agents: [("antigravity".to_string(), log)].into(), ..Default::default() });
    assert_eq!(v.days[0].lines[0].tokens, 112.0);
    assert!(v.today_est_usd > 0.0);
    assert_eq!((v.today_usd, v.today_measured_usd), (0.0, None));
}

#[test]
fn broken_files_and_reports_do_not_stop_the_count() {
    for body in ["{rusak".to_string(), json!({ "days": {}, "budget": null }).to_string(), json!({ "days": {}, "reports": { "s:": { "cost": "x" }, "bad": 7 } }).to_string()] {
        let f = Costs::empty();
        fs::write(&f.file, body).unwrap();
        let mut c = f.open();
        c.observe("s:", "claude", &usage(1.25));
        assert_eq!(c.today_usd(), 1.25);
    }
    let f = Costs::with(json!({ "days": {}, "reports": { "neg": { "cost": -1, "currency": "USD" }, "bare": { "cost": 5, "currency": "" } } }));
    let mut c = f.open();
    c.observe("neg", "claude", &usage(1.0));
    c.observe("bare", "claude", &usage(1.0));
    assert_eq!(c.today_usd(), 2.0);
}

#[test]
fn a_restart_does_not_count_twice() {
    let f = Costs::empty();
    let mut c = f.open();
    c.observe("s:a", "claude", &usage(1.25));
    c.observe("s:b", "codex", &tokens(1000, 1000, 0, 0));
    c.save().unwrap();
    // Saving the settings first must keep the last reports.
    let mut c = f.open();
    c.set_budget(Some(2.0)).unwrap();
    c.observe("s:a", "claude", &usage(1.25));
    let mut c = f.open();
    c.observe("s:a", "claude", &usage(1.25));
    c.observe("s:b", "codex", &tokens(1500, 1500, 0, 0));
    assert_eq!((c.today_usd(), line(&c, "codex").tokens), (1.25, 1500.0));
    assert!(c.over_budget().is_none());
    c.observe("s:a", "claude", &usage(2.0));
    assert_eq!(c.over_budget(), Some((2.0, 2.0)));
}

#[test]
fn a_new_session_of_the_agent_starts_again() {
    let f = Costs::empty();
    let mut c = f.open();
    c.observe("s:", "claude", &usage(5.0));
    c.observe("s:", "claude", &usage(1.0));
    assert_eq!(c.today_usd(), 6.0);
    c.observe("s:", "claude", &money(2.0, "EUR"));
    assert_eq!(c.today_usd(), 6.0);
    c.forget("s");
    c.save().unwrap();
    assert_eq!(f.saved().get("reports"), None);
    let mut c = f.open();
    c.observe("s:", "claude", &usage(2.0));
    assert_eq!(c.today_usd(), 8.0);
}

#[test]
fn silent_sources_are_forgotten_after_90_days() {
    let report = |cost: f64, at: Option<String>| {
        let mut r = json!({ "cost": cost, "currency": "USD" });
        if let Some(at) = at {
            r["at"] = at.into();
        }
        r
    };
    let f = Costs::with(json!({ "days": {}, "reports": { "old:": report(5.0, Some(before(91))), "fresh:": report(1.0, Some(before(89))), "bare:": report(1.25, None) } }));
    let mut c = f.open();
    c.observe("fresh:", "claude", &usage(1.0));
    c.observe("bare:", "claude", &usage(1.5));
    near(c.today_usd(), 0.25);
    c.save().unwrap();
    let r = &f.saved()["reports"];
    assert_eq!((r.get("old:"), &r["fresh:"]["at"], &r["bare:"]["at"]), (None, &json!(TODAY), &json!(TODAY)));
}

#[test]
fn corrections_change_past_days_once() {
    let past = before(1);
    let f = Costs::with(json!({
        "days": { &past: { "claude": { "costs": { "USD": 900 }, "tokens": 7, "prompts": 2 } }, TODAY: { "claude": { "costs": { "USD": 5 }, "tokens": 1, "prompts": 1 } } },
        "budget": 3, "reports": { "s:": { "cost": 50, "currency": "USD", "tokens": 9, "at": TODAY } },
    }));
    let fix = f.file.with_file_name("costs-corrections.json");
    fs::write(&fix, json!({ &past: { "claude": { "USD": 20.5 }, "codex": { "USD": 1 } }, before(2): { "claude": { "USD": 1 } }, TODAY: { "claude": { "USD": 1 } } }).to_string()).unwrap();
    f.open();
    let v = f.saved();
    assert_eq!(v["days"][&past], json!({ "claude": { "costs": { "USD": 20.5 }, "tokens": 7, "prompts": 2 } }));
    assert_eq!((v["days"].get(before(2)), &v["days"][TODAY]["claude"]["costs"]["USD"]), (None, &json!(5)));
    assert_eq!((&v["reports"]["s:"]["cost"], &v["budget"]), (&json!(50), &json!(3)));
    assert!(!fix.exists() && fix.with_file_name("costs-corrections.json.applied").exists());
    fs::write(&fix, "{broken").unwrap();
    f.open();
    assert_eq!(f.saved()["days"][&past]["claude"]["costs"]["USD"], 20.5);
    assert!(fix.with_file_name("costs-corrections.json.invalid").exists());
}

#[test]
fn deepseek_harness_logs_and_router_totals() {
    let t = 1_797_476_400_000i64;
    let log = [
        json!({ "type": "session", "version": 4, "id": "x", "cwd": "/w/worktrees/project-deepseek-9ace39" }).to_string(),
        json!({ "type": "user/message", "time": t, "data": { "content": [{ "type": "text", "text": "usage" }] } }).to_string(),
        json!({ "type": "assistant/message", "time": t, "data": { "message": { "source": { "model": "custom-model" } }, "usage": { "inputTokens": 71303, "outputTokens": 1 } } }).to_string(),
        json!({ "type": "assistant/message", "time": t + 1000, "data": { "message": {}, "usage": { "inputTokens": 600, "outputTokens": 20, "cacheReadTokens": 400 } } }).to_string(),
        "{broken".into(),
    ];
    let mut days = Usage::new();
    assert_eq!(add_dsh_session(&log.join("\n"), &mut days, "2026-12-01"), ("/w/worktrees/project-deepseek-9ace39".into(), "custom-model".into()));
    let total = MeasuredDay { input: 71903.0, output: 21.0, cached: 400.0, requests: 2, cost: None };
    assert_eq!(days.values().collect::<Vec<_>>(), [&total]);

    // The real files are compressed in pieces, one after the other.
    let dir = tempfile::tempdir().unwrap();
    let put = |id: &str, parts: &[&str]| {
        let p = dir.path().join("p").join(id);
        fs::create_dir_all(&p).unwrap();
        let all: Vec<u8> = parts.iter().flat_map(|t| zstd::encode_all(t.as_bytes(), 3).unwrap()).collect();
        fs::write(p.join("session.v4.jsonl.zstd"), all).unwrap();
    };
    put("a", &[&format!("{}\n", log[0]), &log[2..].join("\n")]);
    put("cli", &[&log.join("\n").replace("worktrees", "src")]);
    let found = dsh_usage(dir.path(), "2026-12-01", std::time::UNIX_EPOCH);
    assert_eq!(found.values().collect::<Vec<_>>(), [&total]);

    assert!(is_nayaka_dsh("/home/u/.config/Nayaka/worktrees/project-deepseek-9ace39/sub"));
    assert!(!is_nayaka_dsh("/home/u") && !is_nayaka_dsh("/home/u/src/project-deepseek-9ace39"));

    let file = dir.path().join("data.sqlite");
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch("CREATE TABLE usageDaily (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL)").unwrap();
    for (d, v) in [
        ("2026-12-17", json!({ "requests": 3, "promptTokens": 900, "completionTokens": 30, "cachedTokens": 500, "cost": 0.25, "byApiKey": { "secret": 1 } })),
        ("2026-12-18", json!({ "requests": 1 })),
        ("2026-12-19", json!({ "requests": 1, "cost": 0 })),
        ("2026-11-01", json!({ "requests": 9, "cost": 9 })),
    ] {
        db.execute("INSERT INTO usageDaily VALUES (?, ?)", [d, &v.to_string()]).unwrap();
    }
    let all = router_usage(&file, "2026-12-01");
    assert_eq!(all.len(), 3);
    assert_eq!(all["2026-12-17"], MeasuredDay { input: 900.0, output: 30.0, cached: 500.0, requests: 3, cost: Some(0.25) });
    assert_eq!((all["2026-12-18"].cost, all["2026-12-19"].cost), (None, Some(0.0)));
    assert!(router_usage(Path::new("/nowhere/x.sqlite"), "2026-12-01").is_empty());
}
