//! Port of group-session and coordinator tests.
mod common;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use common::{Test, ready, session, until};
use nayaka_agents::group::{Candidate, GroupSession, Layout, MAX_MEMBERS, Router, Verdict, Workspaces, parse_choice, parse_plan, parse_verdict};
use nayaka_agents::session::Fut;
use serde_json::{Value, json};

/// Every folder has the same diff; remembers what was asked.
#[derive(Default)]
struct Folder {
    diff: Option<&'static str>,
    asked: Mutex<Vec<String>>,
}

impl Workspaces for Folder {
    fn snapshot(&self, member: &str) -> Fut<Option<String>> {
        let out = self.diff.map(|_| format!("tree-{member}"));
        Box::pin(async move { out })
    }
    fn diff(&self, member: &str, since: Option<String>) -> Fut<Option<String>> {
        self.asked.lock().unwrap().push(format!("{member}<{}", since.unwrap_or_default()));
        let out = self.diff.map(Into::into);
        Box::pin(async move { out })
    }
}

type Seen = Arc<Mutex<Vec<(Value, Option<String>)>>>;

struct G {
    group: Arc<GroupSession>,
    seen: Seen,
    folder: Arc<Folder>,
    /// Kept, so the programs stop with the test.
    agents: Vec<Test>,
}

fn group_with(layout: Layout, diff: Option<&'static str>, router: Option<Router>) -> G {
    let (seen, folder) = (Seen::default(), Arc::new(Folder { diff, ..Default::default() }));
    let to = seen.clone();
    let emit = Arc::new(move |e, s: Option<&str>| to.lock().unwrap().push((e, s.map(Into::into))));
    G { group: GroupSession::new(emit, folder.clone(), layout, router), seen, folder, agents: vec![] }
}

fn group() -> G {
    group_with(Layout::Shared, None, None)
}

impl G {
    async fn add(&mut self, id: &str, name: &str, more: &[(&str, &str)]) -> String {
        let t = session(more);
        let m = self.group.add_member(id, name, t.session.clone(), None).unwrap();
        t.session.start().await;
        assert!(t.session.is_ready());
        self.agents.push(t);
        m
    }
    async fn ask(&self, message: &str) {
        self.group.prompt(message, vec![], vec![]).await.unwrap();
    }
    fn events(&self, kind: &str) -> Vec<Value> {
        self.seen.lock().unwrap().iter().filter(|(e, _)| e["kind"] == kind).map(|(e, _)| e.clone()).collect()
    }
    fn steps(&self) -> Vec<String> {
        self.events("step").iter().map(|e| e["text"].as_str().unwrap().into()).collect()
    }
    fn clear(&self) {
        self.seen.lock().unwrap().clear();
    }
    /// Whole answer of every turn: member and text.
    fn replies(&self) -> Vec<(String, String)> {
        let (mut out, mut last): (Vec<(String, String)>, Option<String>) = (vec![], None);
        for (e, who) in self.seen.lock().unwrap().iter() {
            if e["kind"] == "message" && e["role"] == "agent" {
                let t = e["text"].as_str().unwrap();
                match out.last_mut().filter(|_| last == *who) {
                    Some(o) => o.1.push_str(t),
                    None => out.push((who.clone().unwrap_or_default(), t.into())),
                }
                last = who.clone();
            } else if e["kind"] == "turn_end" {
                last = None;
            }
        }
        out
    }
    fn who(&self) -> Vec<String> {
        self.replies().into_iter().map(|r| r.0).collect()
    }
}

#[test]
fn answers_of_agents_are_read_from_the_last_line() {
    assert!(matches!(parse_verdict("ok\nDECISION: PASS"), Verdict::Pass));
    assert!(matches!(parse_verdict("**DECISION:** NEEDS FIXES"), Verdict::Fix));
    assert!(matches!(parse_verdict("ok\nKEPUTUSAN: LULUS"), Verdict::Pass));
    assert!(matches!(parse_verdict("**KEPUTUSAN:** PERLU PERBAIKAN"), Verdict::Fix));
    assert!(matches!(parse_verdict("KEPUTUSAN: PERLU PERBAIKAN\n...\nKEPUTUSAN: LULUS"), Verdict::Pass));
    assert!(matches!(parse_verdict("nothing"), Verdict::None));
    let names = ["Claude Code".to_owned(), "Codex".into()];
    assert_eq!(parse_choice("**CHOICE:** Codex", &names).as_deref(), Some("Codex"));
    assert_eq!(parse_choice("PILIHAN: Codex", &names).as_deref(), Some("Codex"));
    assert_eq!(parse_choice("**PILIHAN:** claude code.", &names).as_deref(), Some("Claude Code"));
    assert_eq!(parse_choice("PILIHAN: Codex\nthen\nPILIHAN: Claude", &names).as_deref(), Some("Claude Code"));
    assert_eq!(parse_choice("no choice", &names), None);
}

#[test]
fn a_plan_is_matched_with_the_members_and_limited() {
    let team = [("m1", "Claude Code", "claude"), ("m2", "Codex", "codex"), ("m3", "OpenCode", "opencode")]
        .map(|(id, name, agent)| Candidate { id: id.into(), name: name.into(), agent_id: agent.into() });
    let plan = |v: Value| parse_plan(&format!("My plan...\nTASKS:\n{v}"), &team);
    let p = plan(json!([{ "untuk": "Codex", "tugas": "Buat migrasi" }, { "untuk": "opencode", "tugas": "Buat API" }, { "untuk": "Siapa", "tugas": "Tulis tes" }]));
    assert_eq!(p.iter().map(|t| t.member.as_str()).collect::<Vec<_>>(), ["m2", "m3", "m1"]);
    assert_eq!(p[0].task, "Buat migrasi");
    assert!(parse_plan("no plan", &team).is_empty() && parse_plan("TUGAS: [broken", &team).is_empty());
    assert_eq!(plan((0..20).map(|i| json!({ "untuk": "Codex", "tugas": format!("t{i}") })).collect()).len(), 8);
    let long = |n: usize| plan(json!([{ "untuk": "Codex", "tugas": format!("{}END", "x".repeat(n)) }])).remove(0);
    assert!(long(15_000).task.ends_with("END") && !long(15_000).cut);
    assert!(long(20_000).cut && long(20_000).task.contains("The app cut this task here"));
}

#[tokio::test]
async fn members_are_checked() {
    let g = group();
    let idle: Vec<Test> = (0..=MAX_MEMBERS).map(|_| session(&[])).collect();
    g.group.add_member("a0", "A", idle[0].session.clone(), None).unwrap();
    assert!(g.group.add_member("a0", "A", idle[1].session.clone(), None).unwrap_err().contains("already in this group"));
    assert!(g.group.set_settings(&json!({ "rounds": 5 })).unwrap_err().contains("1 to 3"));
    assert!(g.group.set_settings(&json!({ "lead": "m9" })).unwrap_err().contains("not found"));
    assert!(g.group.answer_permission("m9:1", None).unwrap_err().contains("not found"));
    for (i, t) in idle.iter().enumerate().skip(1) {
        let r = g.group.add_member(&format!("a{i}"), "A", t.session.clone(), None);
        assert_eq!(r.is_ok(), i < MAX_MEMBERS);
    }
}

#[tokio::test]
async fn discussion_every_agent_reads_the_others() {
    let mut g = group();
    let a = g.add("claude", "Alfa", &[("FAKE_ECHO", "A")]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B")]).await;
    g.ask("halo semua").await;
    let r = g.replies();
    assert_eq!(g.who(), [a.clone(), b.clone()]);
    assert!(r[0].1.contains("You are Alfa") && r[0].1.contains("from=\"User\">\nhalo semua"));
    assert!(r[1].1.contains("from=\"Alfa\""));
    assert_eq!(g.events("message").iter().filter(|e| e["role"] == "user").count(), 1);

    g.clear();
    g.ask("lanjut").await;
    let r = g.replies();
    assert!(!r[0].1.starts_with("A: You are"), "explained only once");
    assert!(r[0].1.contains("from=\"Beta\"") && !r[0].1.contains("\n<message from=\"Alfa\""));
    let states = g.events("state");
    assert!(states.iter().any(|s| s["state"] == "busy"));
    assert_eq!(states.last().unwrap(), &json!({ "kind": "state", "state": "ready" }));

    // Only the agent that is named answers.
    g.clear();
    assert_eq!(g.group.mentioned("please @beta look"), std::slice::from_ref(&b));
    assert_eq!(g.group.mentioned("@alfa and @Beta"), [a.clone(), b.clone()]);
    g.ask("@Beta lanjutkan").await;
    assert_eq!(g.who(), std::slice::from_ref(&b));
    assert!(g.replies()[0].1.contains("mentioned you directly"));

    // A member that is started again gets the whole conversation.
    let fresh = session(&[("FAKE_ECHO", "A")]);
    g.group.replace_member(&a, fresh.session.clone()).unwrap();
    fresh.session.start().await;
    g.clear();
    g.ask("@alfa lanjut").await;
    let r = g.replies();
    assert_eq!(g.who(), [a]);
    assert!(r[0].1.starts_with("A: You are Alfa") && r[0].1.contains("Group conversation so far") && r[0].1.contains("<message from=\"User\">\nhalo semua"));
}

#[tokio::test]
async fn work_and_review_until_every_reviewer_passes() {
    let mut g = group_with(Layout::Shared, Some("diff --git a/x b/x\n+new line"), None);
    let a = g.add("claude", "Alfa", &[("FAKE_ECHO", "A")]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B"), ("FAKE_VERDICTS", "fix,pass")]).await;
    g.group.set_settings(&json!({ "mode": "review", "fixRounds": 1, "lead": a })).unwrap();
    g.ask("buat fitur x").await;
    let r = g.replies();
    assert_eq!(g.who(), [a.clone(), b.clone(), a, b]);
    assert!(r[0].1.contains("You are the implementer") && r[2].1.contains("reviewers wrote the findings") && r[2].1.contains("NEEDS FIXES"));
    assert_eq!(*g.folder.asked.lock().unwrap(), ["m1<tree-m1", "m1<tree-m1"]);
    let steps = g.steps();
    assert!(steps.iter().any(|s| s.contains("Beta reviews the work of Alfa")), "{steps:?}");
    assert!(steps.last().unwrap().contains("Every reviewer passed"));
}

#[tokio::test]
async fn review_stops_at_the_limit_and_the_reviewer_only_reads() {
    let mut g = group_with(Layout::Shared, Some("diff"), None);
    g.add("claude", "Alfa", &[("FAKE_ECHO", "A")]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B"), ("FAKE_VERDICTS", "fix"), ("FAKE_MODE_OPTION", "1"), ("FAKE_DELAY", "300")]).await;
    let reviewer = g.agents[1].session.clone();
    reviewer.set_config_option("mode", &json!("plan")).await.unwrap();
    g.group.set_settings(&json!({ "mode": "review", "fixRounds": 0 })).unwrap();
    let live = || reviewer.config_options().iter().find(|o| o["id"] == "mode").unwrap()["currentValue"].clone();
    let saved = || g.group.snapshot()["members"][1]["config"][0]["value"].clone();
    let (_, during) = tokio::join!(g.ask("buat"), until("review", || reviewer.is_busy().then(|| (live(), saved()))));
    assert_eq!(during, (json!("read-only"), json!("plan")));
    assert_eq!((live(), saved()), (json!("plan"), json!("plan")));
    assert_eq!(g.who().last(), Some(&b));
    let last = g.events("step").pop().unwrap();
    assert_eq!(last["tone"], "warn");
    assert!(last["text"].as_str().unwrap().contains("There are still findings from Beta"));
}

#[tokio::test]
async fn a_single_session_brings_its_history_into_the_group() {
    let solo = ready(&[("FAKE_ECHO", "A")]).await;
    solo.session.prompt("rancang tabel user", &[], true).await.unwrap();
    let mut g = group();
    let a = g.group.add_member("claude", "Alfa", solo.session.clone(), None).unwrap();
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B")]).await;
    g.ask("@beta periksa rancangan tadi").await;
    let r = g.replies();
    assert_eq!(g.who(), [b]);
    assert!(["Group conversation so far", "rancang tabel user", "from=\"Alfa\""].iter().all(|t| r[0].1.contains(t)));
    g.clear();
    g.ask("@alfa tanggapi").await;
    let r = g.replies();
    assert_eq!(g.who(), [a]);
    assert!(!r[0].1.contains("\n<message from=\"User\">\nrancang tabel user"), "it knows its own history");
    assert!(r[0].1.contains("‹/message>"), "a closing tag inside a message is made harmless");
}

#[tokio::test]
async fn auto_mode_asks_the_router() {
    let router: Router = Arc::new(|t, members, _, _| {
        assert_eq!(t, "tolong periksa");
        members.iter().find(|m| m.agent_id == "codex").map(|m| (m.id.clone(), "test".into()))
    });
    let mut g = group_with(Layout::Shared, None, Some(router));
    g.add("claude", "Alfa", &[("FAKE_ECHO", "A")]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B")]).await;
    g.group.set_settings(&json!({ "mode": "auto" })).unwrap();
    g.ask("tolong periksa").await;
    assert_eq!(g.who(), [b]);
    assert!(g.replies()[0].1.contains("picked you for this message"));
    assert!(g.steps().iter().any(|s| s.contains("Selected Beta: test")));
}

#[tokio::test]
async fn parallel_mode_works_at_the_same_time_and_a_judge_compares() {
    let mut g = group_with(Layout::Separate, Some("diff"), None);
    assert_eq!(g.group.snapshot()["settings"]["mode"], "parallel");
    assert!(g.group.set_settings(&json!({ "mode": "review" })).unwrap_err().contains("same folder"));
    let a = g.add("claude", "Alfa", &[("FAKE_ECHO", "A"), ("FAKE_DELAY", "300"), ("FAKE_PICK", "Beta")]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B"), ("FAKE_DELAY", "300")]).await;
    g.group.set_settings(&json!({ "judge": a })).unwrap();
    let start = Instant::now();
    g.ask("buat fitur").await;
    assert!(start.elapsed().as_millis() < 1150, "{:?}", start.elapsed());
    let r = g.replies();
    assert_eq!(r[..2].iter().map(|r| r.0.clone()).collect::<BTreeSet<_>>(), BTreeSet::from([a.clone(), b]));
    assert!(!r[0].1.contains("from=\"Beta\"") && !r[1].1.contains("from=\"Alfa\""));
    assert!(r[2].0 == a && r[2].1.contains("CHOICE: Beta"));
    assert!(g.steps().last().unwrap().contains("Suggestion from Alfa: use the result of Beta"));
}

#[tokio::test]
async fn a_coordinator_plans_hands_out_and_sums_up() {
    let mut g = group_with(Layout::Shared, Some("diff --git a/y b/y\n+text"), None);
    let plan = json!([{ "agent": "Beta", "task": "Buat migrasi tabel invoice" }, { "agent": "Alfa", "task": "Tulis tes nomor invoice" }]).to_string();
    let a = g.add("claude", "Alfa", &[("FAKE_ECHO", "A"), ("FAKE_PLAN", &plan)]).await;
    let b = g.add("codex", "Beta", &[("FAKE_ECHO", "B")]).await;
    g.group.set_settings(&json!({ "mode": "coordinator", "lead": a })).unwrap();
    g.ask("buat modul invoice").await;
    let r = g.replies();
    assert_eq!(g.who(), [a.clone(), b, a.clone(), a]);
    assert!(r[1].1.contains("Buat migrasi tabel invoice") && r[2].1.contains("Tulis tes nomor invoice") && r[3].1.contains("All tasks are done"));
    let steps = g.steps();
    assert!(steps.iter().any(|s| s.contains("Task 1 for Beta")));
    assert!(steps.last().unwrap().contains("Coordinator mode finished"));
}

#[tokio::test]
async fn a_restarted_member_keeps_its_model() {
    let mut g = group();
    let a = g.add("claude", "Alfa", &[]).await;
    g.agents[0].session.set_config_option("model", &json!("b")).await.unwrap();
    let next = session(&[]);
    g.group.replace_member(&a, next.session.clone()).unwrap();
    next.session.start().await;
    assert_eq!(next.session.prompt("config?", &[], true).await.unwrap().response, "b/low/ask");
}
