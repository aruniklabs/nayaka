//! The channels of this crate. Each one checks what the window sent.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering::SeqCst;
use std::time::{Duration, Instant};

use nayaka_data::attachments::describe;
use nayaka_data::sessions::resume_blocker;
use nayaka_data::settings::{default_choices, remember_default, set_default};
use nayaka_data::util::{self, Result, cut16, len16, list, lock, text, trim};
use nayaka_git::git::{self, Worktree};
use nayaka_git::{MemberCopy, SessionInfo};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::acp_registry::{self, NPM_URL, fetch_icons, pick_method, remove_files, saved_icon, source, target};
use crate::agents::{Agent, Custom, Source, builtin_name, clean_input};
use crate::entry::{Entry, State, Work};
use crate::group::{GroupSession, Layout, MAX_MEMBERS};
use crate::known::{KNOWN, Known, known, newer, updater};
use crate::session::{AgentSession, offers, to_choice};
use crate::{Draft, Inner, Made, saved_info};

const CHANNELS: [&str; 40] = [
    "listAgents", "startSession", "startGroup", "inviteAgent", "setGroupSettings", "sendPrompt", "queuePrompt", "steerPrompt",
    "removeQueued", "sendQueuedNow", "resumeQueue", "editPrompt", "cancel", "answerPermission", "authenticate", "setConfigOption",
    "restartAgent", "closeSession", "resumeSession", "forgetSession", "cleanupWorktrees", "updateSession", "openShell", "startLogin",
    "startAuthTerminal", "installAgent", "addAcpAgent", "addSshAgent", "removeCustomAgent", "listRegistry", "installRegistryAgent",
    "attachProjectFile", "startCli", "setAgentSettings", "setAgentDefault", "agentIcons", "getAgentUpdates", "setAgentUpdates",
    "checkAgentUpdates", "updateAgent",
];
const MAX_CUSTOM: usize = 20;
const HELD: &str = "Resend or cancel the interrupted prompt first.";

fn paths(v: &Value) -> Result<Vec<String>> {
    match v {
        Value::Null => Ok(vec![]),
        Value::Array(all) => all.iter().map(|p| p.as_str().map(Into::into)).collect::<Option<_>>().ok_or("Invalid attachment.".into()),
        _ => Err("Invalid attachment.".into()),
    }
}

fn valid_dir(v: &Value) -> Result<PathBuf> {
    v.as_str().map(PathBuf::from).filter(|p| p.is_absolute() && p.is_dir()).ok_or("Invalid working folder.".into())
}

fn start(s: Arc<AgentSession>) {
    tokio::spawn(async move { s.start().await });
}

fn started(key: &str, group: bool, wt: Option<&Worktree>, into: &Option<String>) -> Value {
    let mut v = json!({ "key": key });
    if group {
        v["group"] = true.into();
    }
    if let Some(w) = wt {
        v["worktree"] = json!({ "branch": w.branch, "into": into });
    }
    v
}

fn group_name(g: &GroupSession) -> String {
    let snap = g.snapshot();
    let names: Vec<&str> = list(&snap, "members").iter().filter_map(|m| text(m, "name")).collect();
    format!("Group {}", names.join(", "))
}

/// Removes a mark of `Inner::once` when the work ends.
struct Once<'a>(&'a Inner, String);
impl Drop for Once<'_> {
    fn drop(&mut self) {
        lock(&self.0.once).remove(&self.1);
    }
}

impl Inner {
    fn once(&self, mark: String, error: &str) -> Result<Once<'_>> {
        if lock(&self.once).insert(mark.clone()) { Ok(Once(self, mark)) } else { Err(error.into()) }
    }

    pub(crate) async fn answer(&self, name: &str, args: &[Value]) -> Option<Result<Value>> {
        let a = |i: usize| args.get(i).unwrap_or(&Value::Null);
        match name {
            // Not in a task of their own: keys must arrive in order.
            "ptyWrite" => return Some(self.pty_write(a(0), a(1)).map(|()| Value::Null)),
            "ptyResize" => return Some(self.pty_resize(a(0), a(1), a(2)).map(|()| Value::Null)),
            // A saved session is changed by the data crate.
            "updateSession" if a(0).as_str().is_some_and(|k| self.find(k).is_none()) => return None,
            _ if !CHANNELS.contains(&name) => return None,
            _ => {}
        }
        let me = match self.arc() {
            Ok(me) => me,
            Err(e) => return Some(Err(e)),
        };
        let (name, args) = (name.to_owned(), args.to_vec());
        // The work goes on when the window reloads and no longer waits for the answer.
        Some(tokio::spawn(async move { me.handle(&name, &args).await }).await.unwrap_or_else(|e| Err(e.to_string())))
    }

    async fn handle(&self, name: &str, args: &[Value]) -> Result<Value> {
        let a = |i: usize| args.get(i).unwrap_or(&Value::Null);
        let none = |()| Value::Null;
        match name {
            "listAgents" => self.agents().await,
            "startSession" => self.start_session(a(0), a(1), *a(2) == true, *a(3) == true).await,
            "startGroup" => self.start_group(a(0), a(1), *a(2) == true, a(3)).await,
            "inviteAgent" => self.invite(a(0), a(1)).await.map(none),
            "setGroupSettings" => self.group_settings(a(0), a(1)).map(none),
            "sendPrompt" => self.send_prompt(a(0), a(1), a(2), *a(3) == true).await.map(none),
            "queuePrompt" => self.queue_prompt(a(0), a(1), a(2)).map(none),
            "steerPrompt" => self.steer(a(0), a(1)).await,
            "removeQueued" => self.entry(a(0))?.queue().map(|q| a(1).as_u64().into_iter().for_each(|id| q.remove(id))).map(none),
            "sendQueuedNow" => self.send_queued_now(a(0), a(1)).await.map(none),
            "resumeQueue" => self.entry(a(0))?.queue().map(|q| q.resume()).map(none),
            "editPrompt" => self.edit_prompt(a(0), a(1), a(2), *a(3) == true).await.map(none),
            "cancel" => self.cancel(a(0)).map(none),
            "answerPermission" => self.answer_permission(a(0), a(1), a(2).as_str()).map(none),
            "authenticate" => {
                let method = a(1).as_str().ok_or("Invalid methodId.")?;
                self.entry(a(0))?.agent_session(a(2))?.authenticate(method).await.map(none)
            }
            "setConfigOption" => self.set_config(a(0), a(1), a(2), a(3)).await.map(none),
            "restartAgent" => self.restart(a(0), a(1)).await.map(none),
            "closeSession" => serde_json::to_value(self.close(&self.entry(a(0))?).await).map_err(|e| e.to_string()),
            "resumeSession" => {
                let key = a(0).as_str().ok_or("Invalid session key.")?;
                let _once = self.once(format!("resume:{key}"), "This session is already being resumed.")?;
                self.resume(key).await
            }
            "forgetSession" => self.data.forget_session(&self.git, a(0).as_str().ok_or("Invalid session key.")?).await.map(none),
            "cleanupWorktrees" => self.data.cleanup_worktrees(&self.git).await,
            "updateSession" => self.update(a(0), a(1)).await.map(none),
            "openShell" => self.open_shell(a(0), a(1)),
            "startLogin" => self.start_login(a(0), a(1)).await,
            "startAuthTerminal" => self.auth_terminal(a(0), a(1), a(2)).await,
            "installAgent" => {
                let agent = self.agent(a(0), "Unknown agent.")?;
                let (title, log) = (format!("Install {}", agent.name), format!("install-{}", agent.id));
                let steps = self.blocking(move |i| i.catalog.install(&agent)).await?;
                Ok(self.start_terminal(title, steps, self.catalog.home().into(), log))
            }
            "addAcpAgent" => self.add_agent(a(0).clone()).await,
            "addSshAgent" => {
                let s = nayaka_git::ssh::build_ssh_agent(a(0))?;
                self.add_agent(json!({ "name": s.name, "command": s.command, "args": s.args })).await
            }
            "removeCustomAgent" => self.remove_agent(a(0)).await,
            "listRegistry" => self.list_registry(*a(0) == true).await,
            "installRegistryAgent" => {
                let id = a(0).as_str().ok_or("Invalid agent.")?;
                let _once = self.once(format!("install:{id}"), "This agent is being installed.")?;
                self.install_registry(id.to_owned()).await
            }
            "attachProjectFile" => self.attach(a(0), a(1)),
            "startCli" => self.start_cli(a(0), a(1), *a(2) == true).await,
            "setAgentSettings" => {
                let (agent, patch) = (self.agent(a(0), "Unknown agent.")?, a(1).clone());
                self.blocking(move |i| i.catalog.prefs.set(&agent.id, &patch)).await?;
                self.agents().await
            }
            "setAgentDefault" => self.set_agent_default(a(0), a(1), a(2)).await,
            "agentIcons" => self.agent_icons(*a(0) == true).await,
            "getAgentUpdates" => Ok(self.catalog.prefs.updates().into()),
            "setAgentUpdates" => self.catalog.prefs.set_updates(a(0).as_str().unwrap_or_default()).map(none),
            "checkAgentUpdates" => {
                let _once = self.once("updates".into(), "Nayaka is already checking for updates.")?;
                self.check_updates(*a(0) == true).await
            }
            "updateAgent" => {
                let agent = self.agent(a(0), "Unknown agent.")?;
                let (title, log) = (format!("Update {}", agent.name), format!("update-{}", agent.id.replace(':', "-")));
                let step = self.blocking(move |i| i.catalog.update(&agent)).await?;
                Ok(self.start_terminal(title, vec![step], self.catalog.home().into(), log))
            }
            _ => Err(format!("Unknown channel: {name}")),
        }
    }

    // ---------- New sessions ----------

    /// Closes what was made for a session that could not start.
    async fn undo(&self, key: &str, copies: Vec<Worktree>, error: String) -> String {
        self.hub.drop_session(key);
        self.git.clean_worktrees(copies).await;
        error
    }

    async fn start_session(&self, agent: &Value, cwd: &Value, separate: bool, share_memory: bool) -> Result<Value> {
        let agent = self.agent(agent, "Unknown agent.")?;
        let cwd = valid_dir(cwd)?;
        let agent = self.blocking(move |i| i.catalog.launch(&agent, &[]).map(|_| agent)).await?;
        let ws = self.git.prepare_workspace(&cwd, separate, &agent.id).await?;
        let key = Uuid::new_v4().to_string();
        let e = self.draft(Draft {
            key: key.clone(),
            agent_id: Some(agent.id.clone()),
            agent_name: agent.name.clone(),
            cwd: cwd.clone(),
            agent_cwd: ws.agent_cwd.clone(),
            into: ws.into,
            share_memory,
            log: agent.id.clone(),
            state: State { info: SessionInfo { wt: ws.wt.clone(), ..Default::default() }, ..Default::default() },
            ..Default::default()
        });
        let made = async {
            let branch = ws.wt.as_ref().map(|w| w.branch.clone());
            let memory = if share_memory { Some(self.memory(&cwd, &agent.name, branch).await?) } else { None };
            self.make(&agent.id, &e.agent_cwd, self.events(&e), memory, Some(&e)).await
        };
        let Made { session, notes, mcp } = match made.await {
            Ok(m) => m,
            Err(error) => return Err(self.undo(&key, ws.wt.into_iter().collect(), error).await),
        };
        session.restore_choices(&self.first_choices(&agent.id).await);
        e.write_log("session_start", json!({ "agent": agent.id, "cwd": cwd, "agentCwd": e.agent_cwd, "worktreeBranch": ws.wt.as_ref().map(|w| &w.branch), "mcpServers": mcp }));
        self.open(&e, Work::Solo(session.clone()));
        notes.into_iter().for_each(|n| self.agent_event(&e, n, None));
        start(session);
        if ws.wt.is_some() {
            self.git.start_setup(&key, &e.agent_cwd);
        }
        Ok(started(&key, false, ws.wt.as_ref(), &e.into))
    }

    /// Opens the program of an agent itself, in a terminal.
    async fn start_cli(&self, agent: &Value, cwd: &Value, separate: bool) -> Result<Value> {
        let agent = self.agent(agent, "Unknown agent.")?;
        let cwd = valid_dir(cwd)?;
        let (agent, launch) = self.blocking(move |i| i.catalog.terminal(&agent, &i.variables(&agent.id)?).map(|l| (agent, l))).await?;
        let ws = self.git.prepare_workspace(&cwd, separate, &agent.id).await?;
        let mut v = self.open_terminal(
            Draft {
                agent_id: Some(agent.id.clone()),
                agent_name: agent.name.clone(),
                cwd,
                agent_cwd: ws.agent_cwd.clone(),
                into: ws.into.clone(),
                log: format!("cli-{}", agent.id.replace(':', "-")),
                state: State { info: SessionInfo { wt: ws.wt.clone(), ..Default::default() }, ..Default::default() },
                ..Default::default()
            },
            vec![launch],
        );
        if let Some(w) = &ws.wt {
            v["worktree"] = json!({ "branch": w.branch, "into": ws.into });
            self.git.start_setup(text(&v, "key").unwrap_or_default(), &ws.agent_cwd);
        }
        Ok(v)
    }

    async fn start_group(&self, ids: &Value, cwd: &Value, separate: bool, layout: &Value) -> Result<Value> {
        let layout = if layout == "separate" { Layout::Separate } else { Layout::Shared };
        let ids = ids.as_array().filter(|a| (2..=MAX_MEMBERS).contains(&a.len())).ok_or(format!("Choose 2 to {MAX_MEMBERS} agents for a group."))?;
        if ids.iter().enumerate().any(|(n, id)| ids[..n].contains(id)) {
            return Err("The same agent was selected twice.".into());
        }
        let only = "A group can only contain ACP agents (Claude Code, Codex, Antigravity, OpenCode).";
        let agents = ids.iter().map(|id| self.agent(id, only)).collect::<Result<Vec<Agent>>>()?;
        let cwd = valid_dir(cwd)?;
        let agents = self.blocking(move |i| agents.iter().try_for_each(|a| i.catalog.launch(a, &[]).map(drop)).map(|()| agents)).await?;
        if layout == Layout::Separate && !git::repo_info(&cwd).await?.is_some_and(|i| i.has_commits) {
            return Err("Per-agent copies need a folder that uses Git. Enable Git in this folder first.".into());
        }
        let ws = self.git.prepare_workspace(&cwd, layout == Layout::Shared && separate, "group").await?;
        let key = Uuid::new_v4().to_string();
        let names: Vec<&str> = agents.iter().map(|a| a.name.as_str()).collect();
        let info = SessionInfo { wt: ws.wt.clone(), members: (layout == Layout::Separate).then(Vec::new), ..Default::default() };
        let e = self.draft(Draft {
            key: key.clone(),
            agent_name: format!("Group {}", names.join(", ")),
            cwd: cwd.clone(),
            agent_cwd: ws.agent_cwd.clone(),
            into: ws.into.clone(),
            log: "group".into(),
            state: State { info, ..Default::default() },
            ..Default::default()
        });
        // Every copy and agent is made before the group opens, so a failure leaves nothing behind.
        let mut copies: Vec<Worktree> = ws.wt.iter().cloned().collect();
        let mut made = vec![];
        let all = async {
            for (n, a) in agents.iter().enumerate() {
                let (mut dir, mut own) = (e.agent_cwd.clone(), None);
                if layout == Layout::Separate {
                    let w = self.git.prepare_workspace(&cwd, true, &a.id).await?;
                    let wt = w.wt.ok_or("This folder does not use Git yet, so a separate copy cannot be made.")?;
                    copies.push(wt.clone());
                    own = Some(json!({ "branch": wt.branch, "into": w.into }));
                    dir = w.agent_cwd.clone();
                    let copy = MemberCopy { id: format!("m{}", n + 1), name: a.name.clone(), cwd: w.agent_cwd, wt };
                    lock(&e.st).info.members.get_or_insert_default().push(copy);
                }
                let m = self.make(&a.id, &dir, Arc::new(|_| {}), None, Some(&e)).await?;
                m.session.restore_choices(&self.first_choices(&a.id).await);
                made.push((a, m, own, dir));
            }
            Ok(())
        };
        if let Err(error) = all.await {
            return Err(self.undo(&key, copies, error).await);
        }
        e.write_log("session_start", json!({ "agents": ids, "kind": "group", "layout": layout, "cwd": cwd, "agentCwd": e.agent_cwd, "worktreeBranch": ws.wt.as_ref().map(|w| &w.branch) }));
        let group = self.new_group(&e, layout);
        self.open(&e, Work::Group(group.clone()));
        for (a, m, own, dir) in made {
            self.join(&e, &group, a, m, own)?;
            if layout == Layout::Separate {
                self.git.start_setup(&key, &dir);
            }
        }
        Ok(started(&key, true, ws.wt.as_ref(), &e.into))
    }

    /// Adds an agent to a group and starts it.
    fn join(&self, e: &Arc<Entry>, group: &GroupSession, a: &Agent, m: Made, own: Option<Value>) -> Result<()> {
        let branch = own.as_ref().map(|o| o["branch"].clone());
        let id = group.add_member(&a.id, &a.name, m.session.clone(), own)?;
        e.write_log("group_join", json!({ "agent": a.id, "member": id, "mcpServers": m.mcp, "worktreeBranch": branch }));
        m.notes.into_iter().for_each(|n| self.send(e, n, Some(&id)));
        start(m.session);
        Ok(())
    }

    async fn invite(&self, key: &Value, agent: &Value) -> Result<()> {
        let e = self.entry(key)?;
        let agent = self.agent(agent, "Only ACP agents can join a group.")?;
        if e.is_terminal() {
            return Err("A terminal agent session cannot become a group.".into());
        }
        let _claim = e.claim(&self.git)?;
        // A held prompt can only be sent again by the single agent.
        if e.has_held() {
            return Err("Resend or cancel the interrupted prompt first, then add another agent.".into());
        }
        let (mut dir, mut own, mut copy) = (e.agent_cwd.clone(), None, None);
        let old = match e.work() {
            Some(Work::Group(g)) => {
                if g.has(&agent.id) {
                    return Err(format!("{} is already in this group.", agent.name));
                }
                if g.size() >= MAX_MEMBERS {
                    return Err(format!("A group can have at most {MAX_MEMBERS} agent."));
                }
                if g.layout == Layout::Separate {
                    // shortcut: the Git side has no way to add a copy to an open session, so it is opened again; that
                    // must not happen while a script runs. Add `add_member` to nayaka-git when this gets in the way.
                    self.git.wait_setup(&e.key).await;
                    if e.jobs.load(SeqCst) > 0 {
                        return Err("Wait for the project action to finish first.".into());
                    }
                    let w = self.git.prepare_workspace(&e.cwd, true, &agent.id).await?;
                    let wt = w.wt.ok_or("This folder does not use Git yet, so a separate copy cannot be made.")?;
                    own = Some(json!({ "branch": wt.branch, "into": w.into }));
                    dir = w.agent_cwd.clone();
                    copy = Some(MemberCopy { id: g.peek_id(), name: agent.name.clone(), cwd: w.agent_cwd, wt });
                }
                Ok(g)
            }
            _ if e.agent_id.as_ref() == Some(&agent.id) => return Err(format!("{} is already in this session.", agent.name)),
            _ => Err(e.solo()?),
        };
        let made = match self.make(&agent.id, &dir, Arc::new(|_| {}), None, Some(&e)).await {
            Ok(m) => m,
            Err(error) => {
                self.git.clean_worktrees(copy.into_iter().map(|c| c.wt).collect()).await;
                return Err(error);
            }
        };
        made.session.restore_choices(&self.first_choices(&agent.id).await);
        let group = match old {
            Ok(g) => g,
            // The old agent goes on with its history, and the new one gets to read it.
            Err(solo) => {
                let g = self.new_group(&e, Layout::Shared);
                let (id, name) = (e.agent_id.as_deref().ok_or("The agent for this session is unknown.")?, lock(&e.st).agent_name.clone());
                lock(&e.st).work = Some(Work::Group(g.clone()));
                g.add_member(id, &name, solo, None)?;
                e.write_log("group_start", json!({ "from": id }));
                g
            }
        };
        let setup = copy.is_some();
        if let Some(c) = copy
            && let Some(mut info) = self.git.snapshot(&e.key).await
        {
            info.members.get_or_insert_default().push(c);
            lock(&e.st).info = info.clone();
            self.git.open(&e.key, info);
            self.git.set_busy(&e.key, true);
        }
        self.join(&e, &group, &agent, made, own)?;
        lock(&e.st).agent_name = group_name(&group);
        if setup {
            self.git.start_setup(&e.key, &dir);
        }
        self.schedule_save(&e);
        Ok(())
    }

    fn group_settings(&self, key: &Value, settings: &Value) -> Result<()> {
        let e = self.entry(key)?;
        let g = e.group()?;
        if !settings.is_object() && !settings.is_array() {
            return Err("Invalid group settings.".into());
        }
        g.set_settings(settings)?;
        e.write_log("group_settings", json!(g.settings()));
        Ok(())
    }

    // ---------- Messages ----------

    async fn send_prompt(&self, key: &Value, message: &Value, files: &Value, force: bool) -> Result<()> {
        let message = message.as_str().ok_or("Invalid prompt.")?;
        if let Some((today, budget)) = self.host.over_budget().filter(|_| !force) {
            return Err(format!("BATAS_BIAYA: Today's cost is already US${today:.2}, over the daily limit of US${budget:.2}."));
        }
        let files = paths(files)?;
        if trim(message).is_empty() && files.is_empty() {
            return Err("Empty prompt.".into());
        }
        let e = self.entry(key)?;
        let q = e.queue().map_err(|_| "Terminal agent sessions do not support this. Type directly in the terminal.")?;
        let claim = e.claim(&self.git).map_err(|_| "The agent is still working.")?;
        if q.has_held() {
            drop(claim);
            return q.add(message, files, false).map(drop);
        }
        q.begin_external(message, &files);
        let done = self.turn(&e, message, &files).await;
        q.end_external();
        drop(claim);
        // A normal message also continues a paused queue.
        if q.is_paused() { q.resume() } else { q.drain() }
        done
    }

    fn queue_prompt(&self, key: &Value, message: &Value, files: &Value) -> Result<()> {
        let e = self.entry(key)?;
        let q = e.queue()?;
        let (message, files) = (message.as_str().ok_or("Invalid message.")?, paths(files)?);
        q.add(message, files.clone(), false)?;
        e.write_log("queue_add", json!({ "text": message, "attachments": files }));
        Ok(())
    }

    async fn steer(&self, key: &Value, message: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let message = message.as_str().filter(|t| !trim(t).is_empty()).ok_or("Empty message.")?;
        let session = e.solo().map_err(|_| "Message inserts are only for single-agent sessions.")?;
        let q = e.queue()?;
        if q.has_held() {
            q.add(message, vec![], false)?;
            return Ok("queued".into());
        }
        e.write_log("steer", json!({ "text": message }));
        if session.steer(message).await? {
            return Ok("injected".into());
        }
        // The agent is done already: sent as a normal message, before the others.
        let id = q.add(message, vec![], true)?;
        if q.find(id).is_some() {
            q.move_to_front(id)?;
        }
        Ok("queued".into())
    }

    async fn send_queued_now(&self, key: &Value, id: &Value) -> Result<()> {
        let e = self.entry(key)?;
        let q = e.queue()?;
        let item = id.as_u64().and_then(|id| q.find(id)).ok_or("This message is no longer in the queue.")?;
        if q.has_held() {
            if !q.is_held(item.id) {
                return Err(HELD.into());
            }
            let claim = e.claim(&self.git)?;
            let session = e.solo()?;
            if !session.is_ready() {
                let next = self.swap(&e, session.history()).await?;
                next.start().await;
                if !next.is_ready() {
                    return Err("Agent not ready. The prompt is still held.".into());
                }
            }
            drop(claim);
            if !e.gone.load(SeqCst) && q.is_held(item.id) {
                q.move_to_front(item.id)?;
            }
            return Ok(());
        }
        if e.is_busy() {
            let later = "This agent cannot accept inserts while working. The message will be sent after the turn finishes.";
            let session = e.solo().ok().filter(|s| s.supports_steer()).ok_or(later)?;
            if !item.attachments.is_empty() {
                return Err("Messages with attachments cannot be inserted. This message will be sent after the turn finishes.".into());
            }
            if session.steer(&item.text).await? {
                q.remove(item.id);
                e.write_log("steer", json!({ "text": item.text, "fromQueue": true }));
                return Ok(());
            }
        }
        q.move_to_front(item.id)
    }

    async fn edit_prompt(&self, key: &Value, turn: &Value, message: &Value, revert: bool) -> Result<()> {
        let e = self.entry(key)?;
        let session = e.solo().map_err(|_| "Editing messages is only for single-agent sessions.")?;
        if e.has_held() {
            return Err(HELD.into());
        }
        let claim = e.claim(&self.git)?;
        let message = message.as_str().filter(|t| !trim(t).is_empty()).ok_or("Empty message.")?;
        let at = turn.as_u64().map(|n| n as usize);
        let mark = at.and_then(|n| lock(&e.st).turns.get(n).cloned());
        let (Some(at), Some(mark)) = (at, mark) else { return Err("This message can no longer be edited.".into()) };
        if let Some(cp) = mark.cp_id.filter(|_| revert) {
            // The Git side refuses while the agent works, and it is only claimed here.
            self.git.set_busy(&e.key, false);
            let done = self.git.call("mao:restoreCheckpoint", &[key.clone(), cp.into()]).await;
            self.git.set_busy(&e.key, true);
            if let Some(Err(error)) = done
                && error != nayaka_git::checkpoints::NOTHING_TO_RESTORE
            {
                return Err(error);
            }
        }
        let mut history = session.history();
        history.truncate(mark.history_index);
        lock(&e.st).turns.truncate(at);
        e.write_log("edit_prompt", json!({ "turn": at, "revertFiles": revert }));
        self.send(&e, json!({ "kind": "rewind", "turn": at }), None);
        self.swap(&e, history).await?.start().await;
        let done = self.turn(&e, message, &[]).await;
        drop(claim);
        e.queue()?.drain();
        done
    }

    fn cancel(&self, key: &Value) -> Result<()> {
        let e = self.entry(key)?;
        // Stop also holds the queue, so the next message does not start unasked.
        if let Some(q) = &e.queue {
            q.pause("Queue paused because the work was stopped.");
        }
        // The questions end with the work; nobody waits for their answer any more.
        lock(&e.st).asked.clear();
        match e.work() {
            Some(Work::Solo(s)) => s.cancel(),
            Some(Work::Group(g)) => g.cancel(),
            Some(Work::Terminal(p)) => p.interrupt(),
            None => {}
        }
        Ok(())
    }

    fn answer_permission(&self, key: &Value, request: &Value, option: Option<&str>) -> Result<()> {
        let request = request.as_str().ok_or("Invalid requestId.")?;
        let e = self.entry(key)?;
        let helper = lock(&self.delegated).remove(request);
        e.log_answer(request, option, helper.is_some());
        if let Some((session, id)) = helper {
            session.answer_permission(&id, option);
            return Ok(());
        }
        match e.work() {
            Some(Work::Group(g)) => g.answer_permission(request, option),
            _ => e.solo().map(|s| s.answer_permission(request, option)),
        }
    }

    async fn set_config(&self, key: &Value, id: &Value, value: &Value, member: &Value) -> Result<()> {
        let id = id.as_str().filter(|_| value.is_string() || value.is_boolean()).ok_or("Invalid settings.")?;
        let e = self.entry(key)?;
        let session = e.agent_session(member)?;
        session.set_config_option(id, value).await?;
        self.schedule_save(&e);
        if let Some(agent) = e.agent_of(member.as_str()) {
            let (choices, changed) = (session.config_choices(), id.to_owned());
            // This session has its setting already; only the default for new sessions is not saved.
            if let Err(error) = self.blocking(move |i| remember_default(&i.data_dir, i.data.store(), &agent, &choices, &changed)).await {
                e.write_log("defaults_save_failed", json!({ "error": error }));
            }
        }
        let mut row = json!({ "configId": id, "value": value });
        if member.is_string() {
            row["member"] = member.clone();
        }
        e.write_log("config_change", row);
        Ok(())
    }

    // ---------- Restart, resume, update ----------

    async fn restart(&self, key: &Value, member: &Value) -> Result<()> {
        let e = self.entry(key)?;
        if e.is_terminal() {
            return Err("A terminal agent session cannot be restarted from here.".into());
        }
        let _claim = e.claim(&self.git)?;
        let Some(Work::Group(g)) = e.work() else {
            let session = self.swap(&e, e.solo()?.history()).await?;
            e.write_log("agent_restart", json!({ "agent": e.agent_id }));
            // A failure shows as the state of the session.
            start(session);
            return Ok(());
        };
        let id = member.as_str().unwrap_or_default();
        let (agent, _) = g.member_info(id).ok_or("Group member not found.")?;
        let dir = self.git.folder_of(&e.key, Some(id)).unwrap_or_else(|| e.agent_cwd.clone());
        let made = self.make(&agent, &dir, Arc::new(|_| {}), None, Some(&e)).await?;
        g.replace_member(id, made.session.clone())?;
        self.host.forget(&format!("{}:{id}", e.key));
        e.write_log("agent_restart", json!({ "member": id, "agent": agent }));
        made.notes.into_iter().for_each(|n| self.send(&e, n, Some(id)));
        start(made.session);
        Ok(())
    }

    async fn resume(&self, key: &str) -> Result<Value> {
        if let Some(old) = self.find(key) {
            // Its agent ended (closed or lost): the rest is stopped, the copies stay.
            if old.is_terminal() {
                return Err("A terminal agent session cannot be resumed.".into());
            }
            if old.is_busy() {
                return Err("This session is still working.".into());
            }
            if old.has_held() {
                return Err(HELD.into());
            }
            self.hub.drop_session(key);
            self.save(&old, true).await;
            crate::stop(&old).await;
            lock(&self.sessions).remove(key);
        }
        let id = key.to_owned();
        let saved = self
            .blocking(move |i| {
                let s = i.data.store().get(&id).ok_or("Session notes not found.")?;
                resume_blocker(&s, |id| i.catalog.problem(id)).map_or(Ok(s), Err)
            })
            .await?;
        let mut info = saved_info(&saved);
        for wt in info.wt.iter_mut().chain(info.members.iter_mut().flatten().map(|m| &mut m.wt)) {
            git::restore_worktree(wt).await?;
        }
        let own = |k: &str| text(&saved, k).map(str::to_owned);
        let agent_cwd = PathBuf::from(own("agentCwd").unwrap_or_default());
        let dirs: Vec<&Path> = match &info.members {
            Some(all) if !all.is_empty() => all.iter().map(|m| m.cwd.as_path()).collect(),
            _ => vec![&agent_cwd],
        };
        // A subfolder that is not in Git does not come back with the copy.
        if dirs.iter().any(|d| !d.exists()) {
            return Err("This session's working folder no longer exists.".into());
        }
        let group = saved.get("group").filter(|_| saved["kind"] == "group");
        let members = group.map_or(&[][..], |g| list(g, "members"));
        let agent = match (group, own("agentId")) {
            (Some(_), _) => None,
            (None, id) => Some(self.agent(&json!(id), "The agent for this session is unknown.")?),
        };
        let agent_name = agent.as_ref().map_or_else(|| format!("Group {}", members.iter().filter_map(|m| text(m, "name")).collect::<Vec<_>>().join(", ")), |a| a.name.clone());
        let wt = info.wt.clone();
        let e = self.draft(Draft {
            key: key.into(),
            agent_id: agent.as_ref().map(|a| a.id.clone()),
            agent_name,
            cwd: own("cwd").unwrap_or_default().into(),
            agent_cwd,
            into: own("into"),
            created_at: saved.get("createdAt").cloned(),
            share_memory: saved["shareMemory"] == true,
            imported_from: saved.get("importedFrom").cloned(),
            log: agent.as_ref().map_or("group".into(), |a| a.id.clone()),
            terminal: false,
            state: State {
                title: own("title"),
                pinned: saved["pinned"] == true,
                transcript: list(&saved, "transcript").to_vec(),
                cost: saved.get("cost").cloned(),
                turns: list(&saved, "turns").iter().filter_map(|t| serde_json::from_value(t.clone()).ok()).collect(),
                info: info.clone(),
                ..Default::default()
            },
        });
        // Every agent is made before the session opens, so a failure changes nothing.
        let all = async {
            if let Some(a) = &agent {
                let memory = if e.share_memory { Some(self.memory(&e.cwd, &a.name, wt.as_ref().map(|w| w.branch.clone())).await?) } else { None };
                let m = self.make(&a.id, &e.agent_cwd, self.events(&e), memory, Some(&e)).await?;
                let history = list(&saved, "history").iter().filter_map(|t| serde_json::from_value(t.clone()).ok()).collect();
                m.session.resume_from(own("acpSessionId"), history);
                m.session.restore_choices(list(&saved, "config"));
                return Ok(vec![m]);
            }
            let mut out = vec![];
            for m in members {
                let dir = info.members.iter().flatten().find(|c| m["id"] == *c.id).map_or(&e.agent_cwd, |c| &c.cwd);
                let made = self.make(text(m, "agentId").unwrap_or_default(), dir, Arc::new(|_| {}), None, Some(&e)).await?;
                made.session.resume_from(text(m, "acpSessionId").map(Into::into), vec![]);
                out.push(made);
            }
            Ok(out)
        };
        let made: Vec<Made> = match all.await {
            Ok(m) => m,
            Err(error) => {
                self.hub.drop_session(key);
                return Err(error);
            }
        };
        e.write_log("session_resume", json!({ "kind": saved["kind"] }));
        if let Some(g) = group {
            let layout = if g["layout"] == "separate" { Layout::Separate } else { Layout::Shared };
            let session = self.new_group(&e, layout);
            session.restore(g)?;
            self.open(&e, Work::Group(session.clone()));
            self.resumed(&e, &saved);
            for (m, made) in members.iter().zip(made) {
                session.restore_member(m, made.session.clone());
                start(made.session);
            }
        } else if let Some(m) = made.into_iter().next() {
            self.open(&e, Work::Solo(m.session.clone()));
            self.resumed(&e, &saved);
            m.notes.into_iter().for_each(|n| self.send(&e, n, None));
            start(m.session);
        }
        Ok(started(key, group.is_some(), wt.as_ref(), &e.into))
    }

    fn resumed(&self, e: &Arc<Entry>, saved: &Value) {
        if saved["archived"] == true {
            self.send(e, json!({ "kind": "meta", "archived": false }), None);
        }
        // The queue from before, with a prompt that was running when the app stopped.
        if let Some(q) = e.queue.as_ref().filter(|q| q.has_pending_work()) {
            q.show();
        }
    }

    /// Title, pin and archive of an open session.
    async fn update(&self, key: &Value, meta: &Value) -> Result<()> {
        let meta = meta.as_object().filter(|_| key.is_string()).ok_or("Invalid data.")?;
        let e = self.entry(key)?;
        let mut event = Map::from_iter([("kind".to_owned(), Value::from("meta"))]);
        if let Some(t) = meta.get("title").and_then(Value::as_str) {
            let t = cut16(trim(t), 120);
            if t.is_empty() {
                return Err("Title cannot be empty.".into());
            }
            lock(&e.st).title = Some(t.into());
            event.insert("title".into(), t.into());
        }
        {
            let mut guard = lock(&e.st);
            let st = &mut *guard;
            for (name, slot) in [("pinned", &mut st.pinned), ("archived", &mut st.archived)] {
                if let Some(on) = meta.get(name).and_then(Value::as_bool) {
                    *slot = on;
                    event.insert(name.into(), on.into());
                }
            }
        }
        self.save(&e, false).await;
        self.send(&e, event.into(), None);
        Ok(())
    }

    // ---------- Terminals ----------

    fn pty_write(&self, key: &Value, data: &Value) -> Result<()> {
        let data = data.as_str().filter(|d| len16(d) <= 1_000_000).ok_or("Invalid input.")?;
        self.entry(key)?.terminal()?.write(data);
        Ok(())
    }

    fn pty_resize(&self, key: &Value, cols: &Value, rows: &Value) -> Result<()> {
        let size = |v: &Value, max: u64| util::whole(v).as_u64().filter(|n| (2..=max).contains(n)).map(|n| n as u16);
        let (cols, rows) = size(cols, 1000).zip(size(rows, 500)).ok_or("Invalid terminal size.")?;
        self.entry(key)?.terminal()?.resize(cols, rows);
        Ok(())
    }

    fn open_shell(&self, key: &Value, member: &Value) -> Result<Value> {
        let e = self.entry(key)?;
        let cwd = self.git.folder_of(&e.key, member.as_str()).filter(|d| d.exists()).ok_or("The session folder no longer exists.")?;
        let mut v = self.start_terminal("Terminal".into(), vec![self.catalog.shell()], cwd.clone(), "shell".into());
        v["cwd"] = json!(cwd);
        Ok(v)
    }

    async fn start_login(&self, agent: &Value, account: &Value) -> Result<Value> {
        let agent = self.agent(agent, "Unknown agent.")?;
        let account = account.as_str().map(str::to_owned);
        let (title, log) = (format!("Login {}", agent.name), format!("login-{}", agent.id));
        let launch = self
            .blocking(move |i| {
                let env = {
                    let store = lock(i.data.accounts());
                    account.map_or_else(|| store.env_active(&agent.id), |id| store.env_for(&agent.id, &id))?
                };
                i.catalog.login(&agent, &[env, i.catalog.prefs.env(&agent.id)?].concat())
            })
            .await?;
        Ok(self.start_terminal(title, vec![launch], self.catalog.home().into(), log))
    }

    /// A login that the agent offers itself: the agent runs in a terminal with the arguments it gave.
    async fn auth_terminal(&self, key: &Value, method: &Value, member: &Value) -> Result<Value> {
        let gone = "This login method is not available.";
        let e = self.entry(key)?;
        let (args, more) = e.agent_session(member)?.auth_method(method.as_str().unwrap_or_default()).ok_or(gone)?;
        let agent = self.agent(&json!(e.agent_of(member.as_str())), gone)?;
        let (title, log) = (format!("Login {}", agent.name), format!("login-{}", agent.id.replace(':', "-")));
        let launch = self
            .blocking(move |i| {
                let env = [i.variables(&agent.id)?, more].concat();
                i.catalog.launch_with(&agent, Some(&args), &env).map(|l| i.catalog.for_terminal(l))
            })
            .await?;
        Ok(self.start_terminal(title, vec![launch], self.catalog.home().into(), log))
    }

    // ---------- Agents of the user and the ACP Registry ----------

    async fn agents(&self) -> Result<Value> {
        self.blocking(|i| {
            let (mut all, offered) = (i.catalog.list(), lock(&i.offered).clone());
            let chosen = default_choices(&i.data_dir, i.data.store());
            for a in &mut all {
                let id = text(a, "id").unwrap_or_default().to_owned();
                let mut options = list(&Value::Object(offered.clone()), &id).to_vec();
                for o in &mut options {
                    let now = chosen.get(&id).and_then(Value::as_array).and_then(|c| c.iter().find(|c| c["id"] == o["id"]));
                    o["currentValue"] = now.map_or(Value::Null, |c| c["value"].clone());
                }
                if !options.is_empty() {
                    a["options"] = options.into();
                }
            }
            Ok(all.into())
        })
        .await
    }

    /// The model or effort for new sessions. Null: the agent decides.
    async fn set_agent_default(&self, agent: &Value, id: &Value, value: &Value) -> Result<Value> {
        let agent = self.agent(agent, "Unknown agent.")?.id;
        let id = id.as_str().ok_or("Invalid settings.")?.to_owned();
        let choice = if value.is_null() {
            None
        } else {
            let offered = Value::Object(lock(&self.offered).clone());
            let mut o = list(&offered, &agent).iter().find(|o| o["id"] == *id && offers(o, value)).cloned().ok_or("Invalid settings.")?;
            o["currentValue"] = value.clone();
            Some(to_choice(&o))
        };
        self.blocking(move |i| set_default(&i.data_dir, i.data.store(), &agent, &id, choice)).await?;
        self.agents().await
    }

    /// Logos of the registry agents that are not on this computer yet.
    async fn agent_icons(&self, fresh: bool) -> Result<Value> {
        let all = self.registry_agents(false).await?;
        self.blocking(move |i| {
            let missing = |a: &Value| text(a, "id").is_some_and(|id| known(&format!("acp:{id}")).is_none() && (fresh || saved_icon(&i.catalog.tools, id).is_none()));
            let want: Vec<Value> = all.into_iter().filter(missing).collect();
            Ok(fetch_icons(&want, &i.catalog.tools, &*i.download).into())
        })
        .await
    }

    /// Looks for newer versions of the installed agents. `install`: also installs those that no open session uses.
    async fn check_updates(&self, install: bool) -> Result<Value> {
        let agents = self.blocking(|i| Ok(i.catalog.list())).await?;
        let mine: Vec<Value> = agents.into_iter().filter(|a| a["installed"] == true && a["off"] != true).collect();
        let registry = if mine.iter().any(|a| a["registry"].is_object()) { self.registry_agents(true).await? } else { vec![] };
        let (found, failed) = self
            .blocking(move |i| {
                let look = |a: &Value| -> Option<Result<Value>> {
                    let id = text(a, "id")?;
                    let (now, new) = if let Some(now) = text(&a["registry"], "version") {
                        (now.to_owned(), text(registry.iter().find(|r| r["id"] == a["registry"]["id"])?, "version")?.to_owned())
                    } else {
                        let package = updater(id)?.1?;
                        let raw = match (i.download)(&format!("{NPM_URL}{package}/latest")) {
                            Ok(raw) => raw,
                            Err(e) => return Some(Err(e)),
                        };
                        let latest: Value = serde_json::from_slice(&raw).unwrap_or_default();
                        (i.catalog.version(&i.catalog.get(id)?)?, text(&latest, "version")?.to_owned())
                    };
                    newer(&new, &now).then(|| Ok(json!({ "id": id, "name": a["name"], "from": now, "to": new, "registry": a["registry"]["id"] })))
                };
                let look = &look;
                let all: Vec<Result<Value>> = std::thread::scope(|s| {
                    let jobs: Vec<_> = mine.iter().map(|a| s.spawn(move || look(a))).collect();
                    jobs.into_iter().filter_map(|j| j.join().ok().flatten()).collect()
                });
                let (good, bad): (Vec<_>, Vec<_>) = all.into_iter().partition(Result::is_ok);
                Ok((good.into_iter().flatten().collect::<Vec<Value>>(), bad.into_iter().filter_map(Result::err).next()))
            })
            .await?;
        if let Some(e) = failed.filter(|_| found.is_empty()) {
            return Err(format!("Could not look for updates. Check your internet connection. ({e})"));
        }
        let (mut updates, mut done) = (vec![], vec![]);
        for mut u in found {
            let id = text(&u, "id").unwrap_or_default().to_owned();
            let used = lock(&self.sessions).values().any(|e| e.uses(&id));
            if !install || used {
                u["inUse"] = used.into();
                updates.push(u);
                continue;
            }
            let work = async {
                if let Some(r) = text(&u, "registry") {
                    return self.install_registry(r.to_owned()).await.map(drop);
                }
                let agent = self.agent(&json!(id), "Unknown agent.")?;
                let run = self.blocking(move |i| {
                    let l = i.catalog.update(&agent)?;
                    acp_registry::run(&l.command, &l.args, i.catalog.home(), &l.env, &|_| {})
                });
                tokio::time::timeout(Duration::from_secs(600), run).await.map_err(|_| "The update did not finish within 10 minutes.")?
            };
            match work.await {
                Ok(()) => done.push(u),
                Err(e) => {
                    u["error"] = e.into();
                    updates.push(u);
                }
            }
        }
        Ok(json!({ "updates": updates, "done": done }))
    }

    async fn add_agent(&self, input: Value) -> Result<Value> {
        let mut all = self.catalog.custom();
        if all.len() >= MAX_CUSTOM {
            return Err(format!("At most {MAX_CUSTOM} custom ACP agents."));
        }
        all.push(clean_input(&input, &all)?);
        self.catalog.save_custom(&all)?;
        self.agents().await
    }

    async fn remove_agent(&self, id: &Value) -> Result<Value> {
        let id = id.as_str().filter(|i| i.starts_with("acp:")).ok_or("This agent cannot be deleted.")?.to_owned();
        self.blocking(move |i| {
            let (gone, rest): (Vec<Custom>, Vec<Custom>) = i.catalog.custom().into_iter().partition(|c| c.id == id);
            i.catalog.save_custom(&rest)?;
            gone.iter().try_for_each(|c| i.catalog.prefs.set(&c.id, &Value::Null))?;
            gone.iter().filter_map(|c| c.registry.as_ref()).for_each(|r| remove_files(&i.catalog.tools, &r.id, None));
            Ok(())
        })
        .await?;
        self.agents().await
    }

    async fn registry_agents(&self, fresh: bool) -> Result<Vec<Value>> {
        if let Some((at, all)) = lock(&self.registry).as_ref().filter(|(at, _)| !fresh && at.elapsed() < Duration::from_secs(300)) {
            let _ = at;
            return Ok(all.clone());
        }
        let all = self.blocking(|i| acp_registry::fetch(&*i.download)).await?;
        *lock(&self.registry) = Some((Instant::now(), all.clone()));
        Ok(all)
    }

    async fn list_registry(&self, fresh: bool) -> Result<Value> {
        let (all, here) = (self.registry_agents(fresh).await?, target());
        let mine = self.blocking(|i| Ok(i.catalog.mine())).await?;
        let view = |a: &Value| {
            let id = text(a, "id").unwrap_or_default();
            let mut v = Value::Object(util::pick(a, &["id", "name", "version", "description"]));
            if let Some(site) = a.get("website").or_else(|| a.get("repository")) {
                v["website"] = site.clone();
            }
            if let Value::Object(o) = &mut v {
                o.extend(util::pick(a, &["license", "authors"]));
            }
            v["method"] = json!(pick_method(a, &here).map(|m| m.name()));
            v["from"] = json!(source(a, &here));
            if let Some((c, r)) = mine.iter().find_map(|(c, _)| c.registry.as_ref().filter(|r| r.id == id).map(|r| (c, r))) {
                v["installedVersion"] = r.version.clone().into();
                v["agentId"] = c.id.clone().into();
            } else if let Some((c, _)) = mine.iter().find(|(c, found)| *found && c.id.strip_prefix("acp:") == Some(id)) {
                v["agentId"] = c.id.clone().into();
            }
            if let Some(icon) = known(&format!("acp:{id}")).map(|k| k.icon.to_owned()).or_else(|| saved_icon(&self.catalog.tools, id)) {
                v["icon"] = icon.into();
            }
            if let Some(name) = builtin_name(id) {
                v["builtinName"] = name.into();
            }
            v
        };
        // Agents that are not in the registry come from their own website.
        let there = |k: &&Known| all.iter().any(|a| a["id"] == k.id) || mine.iter().any(|(c, _)| c.id.strip_prefix("acp:") == Some(k.id));
        let others = KNOWN.iter().filter(|k| !there(k)).map(|k| json!({ "id": k.id, "name": k.name, "website": k.site, "icon": k.icon }));
        Ok(all.iter().map(view).chain(others).collect())
    }

    async fn install_registry(&self, id: String) -> Result<Value> {
        let all = self.registry_agents(true).await?;
        let agent = all.into_iter().find(|a| a["id"] == *id).ok_or("Agent is not in the ACP Registry.")?;
        self.blocking(move |i| {
            let own = |key: &str| text(&agent, key).unwrap_or_default().to_owned();
            let (agent_id, version) = (format!("acp:{id}"), own("version"));
            if let Some(clash) = i.catalog.custom().iter().find(|c| c.id == agent_id && c.registry.is_none()) {
                return Err(format!("There is already a custom agent \"{}\" with the same name. Delete that agent first.", clash.name));
            }
            let log = |t: &str| (i.emit)("mao:registryLog", json!({ "id": id, "text": t }));
            // The logo comes along; without it the app shows a letter.
            if known(&agent_id).is_none() {
                fetch_icons(std::slice::from_ref(&agent), &i.catalog.tools, &*i.download);
            }
            let done = acp_registry::install(&agent, &target(), &i.catalog.tools, i.catalog.env(), &*i.download, &log)?;
            let rec = Custom {
                id: agent_id,
                name: own("name"),
                command: done.command,
                args: done.args,
                env: Some(done.env).filter(|e| !e.is_empty()),
                runtime: done.node.then(|| "node".into()),
                registry: Some(Source { id: id.clone(), version: version.clone() }),
                terminal: false,
            };
            // Read again: the installation took time.
            let mut mine = i.catalog.custom();
            let old = mine.iter().position(|c| c.id == rec.id);
            let before = match old {
                Some(at) => std::mem::replace(&mut mine[at], rec).registry,
                None => {
                    mine.push(rec);
                    None
                }
            };
            i.catalog.save_custom(&mine)?;
            // The old version goes once the new one is ready.
            if let Some(r) = before.filter(|r| r.version != version) {
                remove_files(&i.catalog.tools, &r.id, Some(&r.version));
            }
            Ok(())
        })
        .await?;
        self.agents().await
    }

    fn attach(&self, key: &Value, rel: &Value) -> Result<Value> {
        let e = self.entry(key).ok().filter(|e| !e.is_terminal()).ok_or("Session not found.")?;
        let rel = rel.as_str().filter(|r| !r.is_empty() && !r.contains('\0')).ok_or("Invalid file.")?;
        let file = util::inside(&e.agent_cwd, rel).ok_or("File is outside the working folder.")?;
        if !file.exists() {
            return Err("File not found.".into());
        }
        describe(&file.to_string_lossy())
    }
}
