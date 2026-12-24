//! The parts of Nayaka around the agents: costs, automatic choice of an agent, schedules, webhooks, remote access, the
//! `nayaka` command, voice, usage and search. [`NayakaServices`] also puts the other crates together: it answers every
//! channel of the window that needs no window of its own.

pub mod account_limits;
pub mod agent_usage;
pub mod cli;
pub mod control;
pub mod costs;
pub mod design_pick;
pub mod desk;
pub mod http;
pub mod notify;
pub mod quick_search;
pub mod remote;
pub mod router;
pub mod scheduler;
pub mod speech;
pub mod usage_history;
pub mod voice;
pub mod webhooks;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use chrono::{Days, Local};
use nayaka_agents::group::Candidate;
use nayaka_agents::session::Fut;
use nayaka_agents::{Emit, NayakaAgents};
use nayaka_data::accounts::write_private;
use nayaka_data::foreign::{claude_dir, codex_dir};
use nayaka_data::settings::Settings;
use nayaka_data::util::{Result, cut16, iso, len16, lock, now_ms, read_json, text};
use serde_json::{Value, json};

use control::ControlServer;
use costs::{CostTracker, External};
use desk::{Desk, Row, Run};
use quick_search::{search_files, search_transcript};
use remote::{PAIRING_MS, RemoteServer};
use router::RouterStore;
use scheduler::{Schedule, ScheduleStore, next_run};
use speech::Speech;
use usage_history::{Limit, quota_for, usage_history};
use voice::VoiceStore;
use webhooks::{WebhookServer, WebhookStore, send_outgoing};

const REMOTE_PORT: u16 = 47_822;
const REMOTE_OFF: &str = "Remote access is off. Turn it on in Settings first.";
/// Reading limits starts a program for a moment, and logs can be large: both are used again for a minute.
const FRESH: Duration = Duration::from_secs(60);

type Limits = HashMap<String, (Instant, Vec<Limit>)>;

struct Inner {
    me: Weak<Inner>,
    emit: Emit,
    data_dir: PathBuf,
    agents: NayakaAgents,
    costs: Mutex<CostTracker>,
    external: Mutex<Option<(Instant, External)>>,
    router: Mutex<RouterStore>,
    schedules: Mutex<ScheduleStore>,
    hooks: Arc<Mutex<WebhookStore>>,
    hook_server: WebhookServer,
    remote: RemoteServer,
    /// One change of the settings at a time.
    remote_change: tokio::sync::Mutex<()>,
    control: ControlServer,
    voice: Mutex<VoiceStore>,
    speech: Arc<Speech>,
    limits: tokio::sync::Mutex<Limits>,
}

/// Must be used inside a tokio runtime; `new` itself does not need one.
#[derive(Clone)]
pub struct NayakaServices {
    inner: Arc<Inner>,
}

/// Connects the agents with the costs, the router and the outgoing webhook.
struct Link(Weak<Inner>);

impl nayaka_agents::Host for Link {
    fn over_budget(&self) -> Option<(f64, f64)> {
        lock(&self.0.upgrade()?.costs).over_budget()
    }

    fn observe(&self, source: &str, agent: &str, event: &Value) {
        let Some(i) = self.0.upgrade() else { return };
        lock(&i.costs).observe(source, agent, event);
        if event["kind"] == "turn_end" {
            // A failed write is tried again after the next turn.
            tokio::task::spawn_blocking(move || lock(&i.costs).save());
        }
    }

    fn forget(&self, source: &str) {
        if let Some(i) = self.0.upgrade() {
            lock(&i.costs).forget(source);
        }
    }

    fn route(&self, message: &str, members: &[Candidate], lead: &str, last: Option<&str>) -> Option<(String, String)> {
        let i = self.0.upgrade()?;
        let today = lock(&i.costs).today_lines();
        let spent = |agent: &str| {
            let line = today.iter().find(|l| l.agent == agent);
            line.map_or((0.0, 0.0), |l| (l.costs.get("USD").copied().or(l.measured_usd).or(l.est_usd).unwrap_or(0.0), l.tokens))
        };
        router::route(message, members, lock(&i.router).get(), spent, Some(lead), last)
    }

    fn turn_done(&self, payload: Value) {
        let Some(i) = self.0.upgrade() else { return };
        let url = lock(&i.hooks).outgoing().to_owned();
        if !url.is_empty() {
            tokio::task::spawn_blocking(move || {
                if let Err(error) = send_outgoing(&url, &payload) {
                    i.agents.log(text(&payload, "session").unwrap_or_default(), "webhook_out_failed", json!({ "url": url, "error": error }));
                }
            });
        }
    }
}

struct Sessions(Weak<Inner>);

impl Sessions {
    fn inner(&self) -> Result<Arc<Inner>> {
        self.0.upgrade().ok_or("Nayaka is closing.".into())
    }
}

impl Desk for Sessions {
    fn list(&self) -> Vec<Row> {
        let all = self.0.upgrade().map(|i| i.agents.sessions()).unwrap_or_default();
        let row = |s: nayaka_agents::SessionView| Row { key: s.key, title: s.title, agent: s.agent, cwd: s.cwd, busy: s.busy, terminal: s.terminal, pending: s.asked };
        all.into_iter().map(row).collect()
    }

    fn messages(&self, key: &str, limit: usize) -> Result<Vec<Value>> {
        let one = |i: &Value| {
            let e = &i["event"];
            let role = text(e, "role").filter(|r| e["kind"] == "message" && ["user", "agent"].contains(r))?;
            Some(json!({ "role": role, "text": cut16(text(e, "text")?, 6000) }))
        };
        self.inner()?.agents.conversation(key, |all| {
            let mut last: Vec<Value> = all.iter().rev().filter_map(one).take(limit).collect();
            last.reverse();
            last
        })
    }

    fn questions(&self, key: &str) -> Result<Vec<Value>> {
        self.inner()?.agents.questions(key)
    }

    fn send(&self, key: &str, message: &str, no_wait: bool) -> Fut<Result<()>> {
        let (inner, key, message) = (self.inner(), key.to_owned(), message.to_owned());
        Box::pin(async move {
            let i = inner?;
            let s = i.agents.session(&key).ok_or("Session not found.")?;
            if s.terminal {
                return Err("Terminal sessions do not accept prompts here.".into());
            }
            if s.busy {
                return Err("The agent is still working.".into());
            }
            if lock(&i.costs).over_budget().is_some() {
                return Err("Daily cost limit exceeded.".into());
            }
            let work = async move {
                let done = i.agents.call("sendPrompt", &[key.clone().into(), message.into()]).await.unwrap_or(Ok(Value::Null));
                if let (true, Err(e)) = (no_wait, &done) {
                    i.agents.show(&key, json!({ "kind": "notice", "level": "error", "text": format!("Could not send prompt: {e}") }));
                }
                done.map(drop)
            };
            if no_wait {
                tokio::spawn(work);
                return Ok(());
            }
            work.await
        })
    }

    fn cancel(&self, key: &str) -> Fut<Result<()>> {
        let (inner, key) = (self.inner(), Value::from(key));
        Box::pin(async move { inner?.agents.call("cancel", &[key]).await.unwrap_or(Ok(Value::Null)).map(drop) })
    }

    fn answer(&self, key: &str, id: &str, option: Option<&str>) -> Fut<Result<()>> {
        let (inner, args) = (self.inner(), [key.into(), id.into(), json!(option)]);
        Box::pin(async move { inner?.agents.call("answerPermission", &args).await.unwrap_or(Ok(Value::Null)).map(drop) })
    }

    fn run(&self, r: Run) -> Result<()> {
        let due = json!({ "name": "CLI", "agentId": r.agent, "cwd": r.cwd, "worktree": r.worktree, "prompt": r.prompt, "origin": "cli" });
        (self.inner()?.emit)("mao:automationDue", due);
        Ok(())
    }

    fn wait(&self, key: &str, output: Option<&str>, limit: Duration) -> Fut<Result<&'static str>> {
        let (inner, key, output) = (self.inner(), key.to_owned(), output.map(str::to_owned));
        Box::pin(async move {
            let i = inner?;
            i.agents.session(&key).ok_or("Session not found.")?;
            let said = |all: &[Value], wanted: &str| {
                let hit = |i: &Value| i["event"]["kind"] == "message" && i["event"]["role"] == "agent" && text(&i["event"], "text").is_some_and(|t| t.contains(wanted));
                all.iter().rev().take(200).any(hit)
            };
            let end = Instant::now() + limit;
            loop {
                let Some(s) = i.agents.session(&key) else { return Ok("closed") };
                if output.as_ref().is_some_and(|o| i.agents.conversation(&key, |all| said(all, o)).unwrap_or(false)) {
                    return Ok("output");
                }
                if s.asked > 0 {
                    return Ok("permission");
                }
                if !s.busy {
                    return Ok("idle");
                }
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok("timeout");
                }
                tokio::time::sleep(left.min(Duration::from_millis(100))).await;
            }
        })
    }

    fn pair(&self) -> Result<Value> {
        self.inner()?.pair()
    }
}

/// `remote.json`.
struct RemoteConfig {
    enabled: bool,
    lan: bool,
    port: u16,
    token: String,
}

impl RemoteConfig {
    fn read(file: &Path) -> Self {
        let v = read_json(file).unwrap_or_default();
        RemoteConfig {
            enabled: v["enabled"] == true,
            lan: v["lan"] == true,
            port: v["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p >= 1024).unwrap_or(REMOTE_PORT),
            token: text(&v, "token").filter(|t| len16(t) >= 32).map_or_else(|| http::token(24), Into::into),
        }
    }
    fn write(&self, file: &Path) -> Result<()> {
        write_private(file, &json!({ "enabled": self.enabled, "lan": self.lan, "port": self.port, "token": self.token }))
    }
    fn hosts(&self) -> Vec<String> {
        let mut hosts = vec!["localhost".to_owned()];
        if self.lan {
            let all = if_addrs::get_if_addrs().unwrap_or_default().into_iter();
            hosts.extend(all.filter(|a| !a.is_loopback() && a.ip().is_ipv4()).map(|a| a.ip().to_string()));
        }
        hosts.iter().map(|h| format!("http://{h}:{}", self.port)).collect()
    }
}

fn valid_dir(v: &Value) -> Result<()> {
    text(v, "cwd").map(Path::new).filter(|p| p.is_absolute() && p.is_dir()).map(drop).ok_or("Invalid working folder.".into())
}

fn view_schedule(s: &Schedule) -> Value {
    let mut v = json!(s);
    v["nextRun"] = json!(next_run(s, Local::now()));
    v
}

fn to_json(v: &impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

impl NayakaServices {
    /// The whole app without its window. `emit` gets every message for the window.
    pub fn new(data_dir: PathBuf, emit: Emit) -> Self {
        Self::with(data_dir, emit, nayaka_agents::Options::default(), voice::GEMINI_URL, Default::default())
    }

    /// `options.host` is replaced.
    pub fn with(data_dir: PathBuf, emit: Emit, options: nayaka_agents::Options, gemini: &str, speech: speech::Setup) -> Self {
        let file = |name: &str| data_dir.join(name);
        let inner = Arc::new_cyclic(|me: &Weak<Inner>| {
            let desk: Arc<dyn Desk> = Arc::new(Sessions(me.clone()));
            let hooks = Arc::new(Mutex::new(WebhookStore::new(file("webhooks.json"))));
            let due = emit.clone();
            let on_hit = Arc::new(move |h: &webhooks::Hook, prompt: String| {
                due("mao:automationDue", json!({ "name": h.name, "agentId": h.agent_id, "cwd": h.cwd, "worktree": h.worktree, "prompt": prompt, "origin": "webhook" }));
            });
            Inner {
                me: me.clone(),
                costs: Mutex::new(CostTracker::new(file("costs.json"), &options.home)),
                external: Mutex::default(),
                router: Mutex::new(RouterStore::new(file("router.json"))),
                schedules: Mutex::new(ScheduleStore::new(file("schedules.json"))),
                hook_server: WebhookServer::new(hooks.clone(), on_hit),
                hooks,
                remote: RemoteServer::new(desk.clone(), RemoteConfig::read(&file("remote.json")).token),
                remote_change: Default::default(),
                control: ControlServer::new(desk, &data_dir),
                voice: Mutex::new(VoiceStore::new(file("voice.json"), options.secrets.clone(), gemini)),
                speech: Arc::new(Speech::new(file("speech"), speech, emit.clone())),
                limits: Default::default(),
                agents: NayakaAgents::with(data_dir.clone(), emit.clone(), nayaka_agents::Options { host: Arc::new(Link(me.clone())), ..options }),
                emit,
                data_dir: data_dir.clone(),
            }
        });
        NayakaServices { inner }
    }

    pub fn agents(&self) -> &NayakaAgents {
        &self.inner.agents
    }

    /// Answers a channel of the window, with or without "mao:". None when only the app itself can answer it.
    pub async fn call(&self, channel: &str, args: &[Value]) -> Option<Result<Value>> {
        let name = channel.strip_prefix("mao:").unwrap_or(channel);
        let i = &self.inner;
        if let Some(r) = i.answer(name, args).await {
            return Some(r);
        }
        if let Some(r) = i.agents.call(name, args).await {
            return Some(r);
        }
        if let Some(r) = i.agents.data().call(name, args).await {
            return Some(r);
        }
        i.agents.git().call(&format!("mao:{name}"), args).await
    }

    /// `wav`: 16 kHz, one channel, 16 bit.
    pub async fn transcribe(&self, wav: Vec<u8>) -> Result<String> {
        self.inner.transcribe(wav).await
    }

    /// The sound file of these words.
    pub async fn speak(&self, words: String) -> Result<Vec<u8>> {
        self.inner.speak(words).await
    }

    /// Starts what runs in the background. A server that cannot start does not stop the others.
    pub fn start(&self) {
        let i = self.inner.clone();
        tokio::spawn(async move {
            let _ = i.apply_remote().await;
            let _ = i.control.start().await;
            let _ = i.hook_server.apply().await;
        });
        let me = self.inner.me.clone();
        tokio::spawn(async move {
            while let Some(i) = me.upgrade() {
                i.check_schedules();
                drop(i);
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
        let me = self.inner.me.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if let Some(i) = me.upgrade().filter(|i| Settings::read(&i.data_dir).cleanup_days.as_f64().is_some_and(|d| d > 0.0)) {
                let _ = i.agents.data().cleanup_worktrees(i.agents.git()).await;
            }
        });
    }

    /// Before the app closes: saves everything and stops agents and servers.
    pub async fn shutdown(&self) {
        let i = &self.inner;
        i.hook_server.stop().await;
        i.control.stop().await;
        i.remote.stop().await;
        i.agents.shutdown().await;
        i.speech.close();
        let _ = lock(&i.costs).save();
    }
}

impl Inner {
    /// Runs work that waits for the disk or the network outside the async threads.
    async fn blocking<T: Send + 'static>(&self, f: impl FnOnce(&Inner) -> Result<T> + Send + 'static) -> Result<T> {
        let me = self.me.upgrade().ok_or("Nayaka is closing.")?;
        tokio::task::spawn_blocking(move || f(&me)).await.map_err(|e| e.to_string())?
    }

    async fn answer(&self, name: &str, args: &[Value]) -> Option<Result<Value>> {
        let a = args.first().unwrap_or(&Value::Null).clone();
        let b = args.get(1).unwrap_or(&Value::Null);
        Some(match name {
            "getCosts" => self.blocking(|i| i.costs_view()).await,
            "setBudget" if !a.is_null() && !a.is_number() => Err("Invalid daily limit.".into()),
            "setBudget" => {
                self.blocking(move |i| {
                    lock(&i.costs).set_budget(a.as_f64())?;
                    i.costs_view()
                })
                .await
            }
            "getRouter" => to_json(lock(&self.router).get()),
            "setRouter" => lock(&self.router).set(&a).and_then(to_json),
            "listSchedules" => Ok(lock(&self.schedules).list().iter().map(view_schedule).collect()),
            "saveSchedule" => valid_dir(&a).and_then(|()| lock(&self.schedules).save(&a)).map(|s| view_schedule(&s)),
            "removeSchedule" => a.as_str().map_or(Ok(()), |id| lock(&self.schedules).remove(id)).map(|()| Value::Null),
            "getAgentUsage" => {
                self.blocking(|i| {
                    let own = |agent: &str| i.log_dirs(agent).into_iter().map(|(_, dir)| dir).collect::<Vec<_>>();
                    to_json(&usage_history(&own("claude"), &own("codex"), 14, Local::now()))
                })
                .await
            }
            "getQuota" => {
                self.blocking(|i| {
                    let now = now_ms() as i64;
                    let all = ["claude", "codex"].into_iter().flat_map(|agent| i.log_dirs(agent).into_iter().map(move |(id, dir)| (agent, id, dir)));
                    Ok(all.map(|(agent, id, dir)| (format!("{agent}:{id}"), json!(quota_for(agent, &dir, now)))).collect::<serde_json::Map<_, _>>().into())
                })
                .await
            }
            "getAccountLimits" => self.account_limits().await,
            "getVoice" => Ok(lock(&self.voice).view()),
            "setVoice" => self.blocking(move |i| lock(&i.voice).set(&a)).await,
            // Sound goes over the bridge as base64.
            "transcribe" => {
                let wav = BASE64_STANDARD.decode(a.as_str().unwrap_or_default()).map_err(|_| "The recording is empty or too long.".to_string());
                match wav {
                    Ok(wav) => self.transcribe(wav).await.map(Value::from),
                    Err(e) => Err(e),
                }
            }
            "speak" => {
                self.speak(a.as_str().unwrap_or_default().into()).await.map(|s| BASE64_STANDARD.encode(s).into())
            }
            "getDictation" => Ok(self.dictation_view()),
            "setDictation" => self.blocking(move |i| i.set_dictation(&a)).await,
            "downloadSpeechModel" => {
                self.blocking(move |i| {
                    let id = a.as_str().unwrap_or_default().to_owned();
                    let me = i.me.clone();
                    i.speech.download(&id.clone(), move |end| {
                        let Some(i) = me.upgrade() else { return };
                        // The first model is the one to use.
                        let kept = if end == Ok(true) && !i.speech.installed(&lock(&i.voice).dictation().model) { i.set_dictation(&json!({ "model": id })).map(drop) } else { Ok(()) };
                        (i.emit)(speech::EVENT, json!({ "id": id, "end": true, "error": end.and(kept).err() }));
                    })?;
                    Ok(i.dictation_view())
                })
                .await
            }
            "cancelSpeechModel" => self.blocking(move |i| i.speech.cancel(a.as_str().unwrap_or_default()).map(|()| i.dictation_view())).await,
            "deleteSpeechModel" => {
                self.blocking(move |i| {
                    i.speech.delete(a.as_str().unwrap_or_default())?;
                    if !i.speech.installed(&lock(&i.voice).dictation().model) {
                        lock(&i.voice).set_dictation(&json!({ "model": i.speech.any().unwrap_or_default() }))?;
                    }
                    Ok(i.dictation_view())
                })
                .await
            }
            "prepareSpeech" => {
                self.blocking(|i| {
                    let d = lock(&i.voice).dictation().clone();
                    if d.local { i.speech.prepare(&d.model) } else { Ok(()) }.map(|()| Value::Null)
                })
                .await
            }
            "getRemote" => Ok(self.remote_view()),
            "createRemotePair" => self.pair(),
            "setRemote" => self.set_remote(&a).await,
            "getWebhooks" => Ok(self.hooks_view().await),
            "setWebhookServer" => self.set_hook_server(&a).await,
            "saveWebhook" | "removeWebhook" | "setOutgoingWebhook" => {
                // Its own statement: the lock must be free before the view takes it again.
                let changed = self.change_hooks(name, &a);
                match changed {
                    Ok(()) => Ok(self.hooks_view().await),
                    Err(e) => Err(e),
                }
            }
            "testOutgoingWebhook" => {
                self.blocking(|i| {
                    let url = lock(&i.hooks).outgoing().to_owned();
                    if url.is_empty() {
                        return Err("Enter the outgoing webhook address first.".into());
                    }
                    send_outgoing(&url, &json!({ "event": "test", "app": "Nayaka", "at": iso(now_ms()) })).map_err(|e| format!("Test failed: {e}"))?;
                    Ok(Value::Null)
                })
                .await
            }
            "quickSearch" => Ok(self.quick_search(a.as_str(), b.as_str().unwrap_or_default()).await),
            _ => return None,
        })
    }

    // ---------- Dictation ----------

    /// Makes text of a sound file, here or in the cloud as the user chose.
    async fn transcribe(&self, wav: Vec<u8>) -> Result<String> {
        self.blocking(move |i| {
            let (voice, d) = {
                let v = lock(&i.voice);
                (v.client(), v.dictation().clone())
            };
            let language = Some(d.language.as_str()).filter(|l| !l.is_empty());
            if d.local { i.speech.transcribe(&d.model, language, &wav) } else { voice.transcribe(&wav) }
        })
        .await
    }

    async fn speak(&self, words: String) -> Result<Vec<u8>> {
        self.blocking(move |i| {
            let voice = lock(&i.voice).client();
            voice.speak(&words)
        })
        .await
    }

    fn dictation_view(&self) -> Value {
        let (d, key) = {
            let v = lock(&self.voice);
            (v.dictation().clone(), v.has_key())
        };
        let mut out = d.view();
        out["ready"] = (if d.local { self.speech.installed(&d.model) } else { key }).into();
        out["speech"] = self.speech.view();
        out
    }

    fn set_dictation(&self, v: &Value) -> Result<Value> {
        if text(v, "model").is_some_and(|m| !self.speech.installed(m)) {
            return Err("Download this speech model first.".into());
        }
        lock(&self.voice).set_dictation(v)?;
        Ok(self.dictation_view())
    }

    // ---------- Costs and usage ----------

    fn costs_view(&self) -> Result<Value> {
        let mut external = lock(&self.external);
        if external.as_ref().is_none_or(|(at, _)| at.elapsed() > FRESH) {
            let since = Local::now().checked_sub_days(Days::new(14)).map(agent_usage::day_of).unwrap_or_default();
            let changed = SystemTime::now() - Duration::from_secs(14 * 24 * 3600);
            let home = self.agents.home();
            let dsh = agent_usage::dsh_usage(&home.join(".dsh/sessions"), &since, changed);
            let router = agent_usage::router_usage(&home.join(".9router/db/data.sqlite"), &since);
            *external = Some((Instant::now(), External { router, agents: [("deepseek".into(), dsh)].into() }));
        }
        let none = External::default();
        to_json(&lock(&self.costs).view(external.as_ref().map_or(&none, |(_, e)| e)))
    }

    /// Where an agent keeps its logs: account id ("" is the default account) and folder.
    fn log_dirs(&self, agent: &str) -> Vec<(String, PathBuf)> {
        let (env, home) = (self.agents.env(), self.agents.home());
        let (first, name) = if agent == "claude" { (claude_dir(env, home), "projects") } else { (codex_dir(env, home), "sessions") };
        let accounts = lock(self.agents.data().accounts());
        let own = accounts.accounts(agent).iter().filter_map(|a| Some((a.id.clone(), accounts.dir(agent, &a.id).ok()?.join(name))));
        [(String::new(), first)].into_iter().chain(own).collect()
    }

    /// An account whose limits cannot be read is left out; the window then says so.
    async fn account_limits(&self) -> Result<Value> {
        let mut known = self.limits.lock().await;
        known.retain(|_, (at, _)| at.elapsed() < FRESH);
        let mut wanted: Vec<(&'static str, String)> = vec![];
        for agent in ["claude", "antigravity"] {
            wanted.push((agent, String::new()));
            wanted.extend(lock(self.agents.data().accounts()).accounts(agent).iter().map(|a| (agent, a.id.clone())));
        }
        let mut reads = tokio::task::JoinSet::new();
        for (agent, id) in wanted.iter().filter(|(agent, id)| !known.contains_key(&format!("{agent}:{id}"))).cloned() {
            let me = self.me.clone();
            reads.spawn(async move {
                let i = me.upgrade()?;
                let account = id.clone();
                let (program, env) = i
                    .blocking(move |i| {
                        let more = if account.is_empty() { vec![] } else { lock(i.agents.data().accounts()).env_for(agent, &account)? };
                        i.agents.program(agent, &more)
                    })
                    .await
                    .ok()?;
                let home = i.agents.home();
                let read = match agent {
                    "claude" => account_limits::read_claude(&program, &env, home, account_limits::WAIT).await,
                    _ => account_limits::read_antigravity(&program, &env, home, account_limits::WAIT).await,
                };
                Some((format!("{agent}:{id}"), read.ok()?))
            });
        }
        while let Some(done) = reads.join_next().await {
            if let Ok(Some((key, limits))) = done {
                known.insert(key, (Instant::now(), limits));
            }
        }
        let all = wanted.iter().map(|(agent, id)| format!("{agent}:{id}"));
        Ok(all.filter_map(|k| known.get(&k).map(|(_, l)| (k, json!(l)))).collect::<serde_json::Map<_, _>>().into())
    }

    // ---------- Schedules ----------

    fn check_schedules(&self) {
        for s in lock(&self.schedules).take_due(Local::now()) {
            (self.emit)("mao:scheduleDue", view_schedule(&s));
        }
    }

    // ---------- Remote access ----------

    fn remote_file(&self) -> PathBuf {
        self.data_dir.join("remote.json")
    }

    async fn apply_remote(&self) -> Result<()> {
        let c = RemoteConfig::read(&self.remote_file());
        self.remote.set_token(c.token);
        if c.enabled {
            return self.remote.start(c.port, c.lan).await;
        }
        self.remote.stop().await;
        Ok(())
    }

    fn remote_view(&self) -> Value {
        let c = RemoteConfig::read(&self.remote_file());
        let running = self.remote.is_running();
        let urls: Vec<String> = if running { c.hosts().iter().map(|h| format!("{h}/?t={}", c.token)).collect() } else { vec![] };
        json!({ "enabled": c.enabled, "lan": c.lan, "port": c.port, "running": running, "urls": urls })
    }

    async fn set_remote(&self, v: &Value) -> Result<Value> {
        let _one = self.remote_change.lock().await;
        let file = self.remote_file();
        let mut c = RemoteConfig::read(&file);
        c.enabled = v["enabled"].as_bool().unwrap_or(c.enabled);
        c.lan = v["lan"].as_bool().unwrap_or(c.lan);
        if v["newToken"] == true {
            c.token = http::token(24);
        }
        c.write(&file)?;
        if let Err(e) = self.apply_remote().await {
            c.enabled = false;
            c.write(&file)?;
            self.remote.stop().await;
            return Err(format!("Server could not start on port {}: {e}", c.port));
        }
        Ok(self.remote_view())
    }

    fn pair(&self) -> Result<Value> {
        if !self.remote.is_running() {
            return Err(REMOTE_OFF.into());
        }
        let ends = now_ms() + PAIRING_MS;
        let code = self.remote.create_pairing(ends);
        let urls: Vec<String> = RemoteConfig::read(&self.remote_file()).hosts().iter().map(|h| format!("{h}/#pair={code}")).collect();
        Ok(json!({ "expiresAt": ends, "urls": urls }))
    }

    // ---------- Webhooks ----------

    fn change_hooks(&self, channel: &str, v: &Value) -> Result<()> {
        let mut hooks = lock(&self.hooks);
        match channel {
            "saveWebhook" => valid_dir(v).and_then(|()| hooks.save_hook(v)).map(drop),
            "removeWebhook" => v.as_str().map_or(Ok(()), |id| hooks.remove_hook(id)),
            _ => hooks.set_outgoing(v),
        }
    }

    async fn hooks_view(&self) -> Value {
        let running = self.hook_server.is_running().await;
        let store = lock(&self.hooks);
        let server = store.server();
        let host = if server.public { "<this-computer-address>" } else { "127.0.0.1" };
        let hook = |h: &webhooks::Hook| {
            let mut v = json!(h);
            if let Some(o) = v.as_object_mut() {
                o.shift_remove("secret");
                o.shift_remove("token");
                o.insert("hasSecret".into(), h.secret.is_some().into());
                o.insert("url".into(), format!("http://{host}:{}/hook/{}", server.port, h.token).into());
            }
            v
        };
        json!({ "server": server, "running": running, "hooks": store.hooks().iter().map(hook).collect::<Vec<_>>(), "outgoing": store.outgoing() })
    }

    async fn set_hook_server(&self, v: &Value) -> Result<Value> {
        let want = webhooks::clean_server(v)?;
        lock(&self.hooks).set_server(want)?;
        if let Err(e) = self.hook_server.apply().await {
            // Saved as off, or it would fail again at every start.
            lock(&self.hooks).set_server(webhooks::Settings { enabled: false, ..want })?;
            return Err(e);
        }
        Ok(self.hooks_view().await)
    }

    // ---------- Search ----------

    async fn quick_search(&self, key: Option<&str>, query: &str) -> Value {
        let query = cut16(query, 120);
        let folder = key.and_then(|k| self.agents.session(k)).filter(|s| !s.terminal).map(|s| s.agent_cwd);
        let files = match folder {
            Some(dir) => search_files(&dir, query, 8).await,
            None => vec![],
        };
        let mut open = self.agents.sessions();
        open.sort_by_key(|s| std::cmp::Reverse(s.created_at));
        let hit = |s: &nayaka_agents::SessionView| self.agents.conversation(&s.key, |all| search_transcript(&s.key, &s.title, all, query)).ok()?;
        let texts: Vec<_> = open.iter().filter_map(hit).take(6).collect();
        json!({ "files": files, "texts": texts })
    }
}

