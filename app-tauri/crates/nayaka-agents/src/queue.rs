//! Messages that wait for their turn. One is sent after the other; Stop or the cost limit pauses the queue.

use std::path::Path;
use std::sync::{Arc, Mutex};

use nayaka_data::util::{Result, list, lock, text, trim};
use serde_json::{Value, json};

use crate::session::Fut;

pub const MAX_QUEUE: usize = 20;

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: u64,
    pub text: String,
    pub attachments: Vec<String>,
}

impl Item {
    fn save(&self) -> Value {
        json!({ "id": self.id, "text": self.text, "attachments": self.attachments })
    }
    fn load(v: &Value) -> Option<Item> {
        let attachments = list(v, "attachments").iter().filter_map(Value::as_str).map(Into::into).collect();
        Some(Item { id: v["id"].as_u64()?, text: text(v, "text")?.into(), attachments })
    }
}

/// What the queue needs from the session.
pub trait Hooks: Send + Sync {
    /// Takes the session for one message. False when the agent works or is not ready.
    fn claim(&self) -> bool;
    /// Gives a claimed session back unused.
    fn release(&self);
    /// Sends one message on a claimed session, waits for the end of the turn and gives the session back.
    fn run(&self, item: Item) -> Fut<Result<()>>;
    /// The daily cost limit is reached.
    fn over_budget(&self) -> bool;
    /// The queue changed.
    fn emit(&self, event: Value);
    fn failed(&self, error: String);
}

#[derive(Default)]
struct State {
    items: Vec<Item>,
    seq: u64,
    paused: Option<String>,
    draining: bool,
    /// Asked to drain while already draining: look once more before stopping.
    again: bool,
    /// Being sent now.
    running: Option<Item>,
    /// An interrupted prompt that waits for the user. The queue stands still as long as it is there.
    held: Option<u64>,
}

pub struct PromptQueue {
    hooks: Arc<dyn Hooks>,
    st: Mutex<State>,
}

const GONE: &str = "This message is no longer in the queue.";

impl PromptQueue {
    /// `saved` is the queue from before a restart, see [`PromptQueue::save_state`]. Call [`PromptQueue::show`] after.
    pub fn new(hooks: Arc<dyn Hooks>, saved: Option<&Value>) -> Arc<Self> {
        let mut st = State::default();
        if let Some(v) = saved {
            st.items = list(v, "items").iter().filter_map(Item::load).collect();
            st.held = v["held"].as_u64();
            st.paused = text(v, "paused").map(Into::into);
            st.seq = v["seq"].as_u64().unwrap_or(0);
            // A prompt that was being sent when the app stopped is held, not sent again on its own.
            if let Some(running) = v.get("running").and_then(Item::load) {
                st.seq = st.seq.max(running.id);
                if st.held.is_none() {
                    st.held = Some(running.id);
                    st.paused.get_or_insert("Prompt interrupted while running. Resend or cancel.".into());
                }
                st.items.insert(0, running);
            }
        }
        Arc::new(PromptQueue { hooks, st: Mutex::new(st) })
    }

    pub fn save_state(&self) -> Value {
        let st = lock(&self.st);
        let mut v = json!({ "items": st.items.iter().map(Item::save).collect::<Vec<_>>() });
        if let Some(held) = st.held {
            v["held"] = held.into();
        }
        if let Some(paused) = &st.paused {
            v["paused"] = paused.clone().into();
        }
        v["seq"] = st.seq.into();
        if let Some(r) = &st.running {
            v["running"] = r.save();
        }
        v
    }

    pub fn has_pending_work(&self) -> bool {
        let st = lock(&self.st);
        !st.items.is_empty() || st.running.is_some() || st.held.is_some()
    }
    pub fn is_paused(&self) -> bool {
        lock(&self.st).paused.is_some()
    }
    pub fn has_held(&self) -> bool {
        lock(&self.st).held.is_some()
    }
    pub fn is_held(&self, id: u64) -> bool {
        lock(&self.st).held == Some(id)
    }
    pub fn find(&self, id: u64) -> Option<Item> {
        lock(&self.st).items.iter().find(|q| q.id == id).cloned()
    }

    /// Sends the queue to the window.
    pub fn show(&self) {
        let event = {
            let st = lock(&self.st);
            let view = |q: &Item| {
                let names: Vec<_> = q.attachments.iter().map(|p| Path::new(p).file_name().unwrap_or_default().to_string_lossy()).collect();
                let mut v = json!({ "id": q.id, "text": q.text, "attachments": names });
                if st.held == Some(q.id) {
                    v["held"] = true.into();
                }
                v
            };
            let mut e = json!({ "kind": "queue", "items": st.items.iter().map(view).collect::<Vec<_>>(), "paused": st.paused.is_some() });
            if let Some(why) = st.paused.as_ref().filter(|p| !p.is_empty()) {
                e["reason"] = why.clone().into();
            }
            e
        };
        self.hooks.emit(event);
    }

    fn change<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let out = f(&mut lock(&self.st));
        self.show();
        out
    }

    pub fn add(self: &Arc<Self>, message: &str, attachments: Vec<String>, front: bool) -> Result<u64> {
        if trim(message).is_empty() && attachments.is_empty() {
            return Err("Message is empty.".into());
        }
        let id = {
            let mut st = lock(&self.st);
            if st.items.len() >= MAX_QUEUE {
                return Err(format!("The queue holds at most {MAX_QUEUE} messages."));
            }
            st.seq += 1;
            let item = Item { id: st.seq, text: message.into(), attachments };
            let at = if front { 0 } else { st.items.len() };
            st.items.insert(at, item);
            st.seq
        };
        self.show();
        self.drain();
        Ok(id)
    }

    /// Puts an interrupted prompt first and pauses. It is sent again only with [`PromptQueue::move_to_front`].
    pub fn hold(&self, message: &str, attachments: Vec<String>, reason: String) {
        self.change(|st| {
            st.seq += 1;
            let item = Item { id: st.seq, text: message.into(), attachments };
            st.items.insert(0, item);
            st.held = Some(st.seq);
            st.paused = Some(reason);
        });
    }

    pub fn remove(&self, id: u64) {
        self.change(|st| {
            st.items.retain(|q| q.id != id);
            if st.held == Some(id) {
                st.held = None;
                st.paused = (!st.items.is_empty()).then(|| "Interrupted prompt cancelled. Resume the queue to send the rest.".into());
            }
        });
    }

    /// A prompt that is sent past the queue is written down too, so it is not lost when the app stops.
    pub fn begin_external(&self, message: &str, attachments: &[String]) {
        self.change(|st| {
            st.seq += 1;
            st.running = Some(Item { id: st.seq, text: message.into(), attachments: attachments.to_vec() });
        });
    }

    pub fn end_external(&self) {
        if lock(&self.st).running.is_some() {
            self.change(|st| st.running = None);
        }
    }

    /// This message goes first, and the queue continues.
    pub fn move_to_front(self: &Arc<Self>, id: u64) -> Result<()> {
        {
            let mut st = lock(&self.st);
            let at = st.items.iter().position(|q| q.id == id).ok_or(GONE)?;
            if st.held.is_some_and(|h| h != id) {
                return Err("Resend or cancel the interrupted prompt first.".into());
            }
            st.held = None;
            let item = st.items.remove(at);
            st.items.insert(0, item);
        }
        self.resume();
        Ok(())
    }

    pub fn pause(&self, reason: &str) {
        let waits = {
            let st = lock(&self.st);
            !st.items.is_empty() && st.held.is_none()
        };
        if waits {
            self.change(|st| st.paused = Some(reason.into()));
        }
    }

    pub fn resume(self: &Arc<Self>) {
        // An interrupted prompt is only let go with move_to_front (send again) or remove (cancel).
        let held = self.change(|st| {
            if st.held.is_none() {
                st.paused = None;
            }
            st.held.is_some()
        });
        if !held {
            self.drain();
        }
    }

    /// Sends the next message when the agent does not work, and goes on until the queue is empty or paused.
    pub fn drain(self: &Arc<Self>) {
        {
            let mut st = lock(&self.st);
            if st.draining {
                st.again = true;
                return;
            }
            st.draining = true;
        }
        let Some(first) = self.next() else { return };
        let me = self.clone();
        tokio::spawn(async move {
            let mut item = Some(first);
            while let Some(now) = item {
                if let Err(e) = me.hooks.run(now).await {
                    me.hooks.failed(e);
                }
                me.change(|st| st.running = None);
                item = me.next();
            }
        });
    }

    /// The next message on a claimed session. None ends the draining.
    fn next(&self) -> Option<Item> {
        let waits = |st: &State| !st.items.is_empty() && st.paused.is_none();
        lock(&self.st).again = false;
        let ready = waits(&lock(&self.st)) && self.hooks.claim();
        if ready && self.hooks.over_budget() {
            self.hooks.release();
            lock(&self.st).draining = false;
            self.pause("Daily cost limit reached. Resume the queue to keep sending.");
            return None;
        }
        let item = {
            let mut st = lock(&self.st);
            // Cancelled or paused in the meantime.
            if ready && waits(&st) {
                let item = st.items.remove(0);
                st.running = Some(item.clone());
                Some(item)
            } else if !ready && st.again {
                drop(st);
                return self.next();
            } else {
                st.draining = false;
                None
            }
        };
        match item {
            Some(_) => self.show(),
            None if ready => self.hooks.release(),
            None => {}
        }
        item
    }
}
