//! Port of prompt-queue and invite-held-prompt tests.
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nayaka_agents::queue::{Hooks, Item, PromptQueue};
use nayaka_agents::session::Fut;
use nayaka_data::util::Result;
use serde_json::{Value, json};
use tokio::sync::Notify;

#[derive(Default)]
struct Fake {
    busy: Arc<AtomicBool>,
    over: AtomicBool,
    sent: Mutex<Vec<String>>,
    events: Mutex<Vec<Value>>,
    errors: Mutex<Vec<String>>,
    done: Arc<Notify>,
}

impl Hooks for Fake {
    fn claim(&self) -> bool {
        !self.busy.swap(true, SeqCst)
    }
    fn release(&self) {
        self.busy.store(false, SeqCst);
    }
    fn run(&self, item: Item) -> Fut<Result<()>> {
        self.sent.lock().unwrap().push(item.text.clone());
        let (busy, done) = (self.busy.clone(), self.done.clone());
        Box::pin(async move {
            if item.text != "broken" {
                done.notified().await;
            }
            busy.store(false, SeqCst);
            if item.text == "broken" { Err("failed".into()) } else { Ok(()) }
        })
    }
    fn over_budget(&self) -> bool {
        self.over.load(SeqCst)
    }
    fn emit(&self, event: Value) {
        self.events.lock().unwrap().push(event);
    }
    fn failed(&self, error: String) {
        self.errors.lock().unwrap().push(error);
    }
}

impl Fake {
    fn sent(&self) -> Vec<String> {
        self.sent.lock().unwrap().clone()
    }
    fn last(&self) -> Value {
        self.events.lock().unwrap().last().unwrap().clone()
    }
    fn texts(&self) -> Vec<String> {
        self.last()["items"].as_array().unwrap().iter().map(|i| i["text"].as_str().unwrap().into()).collect()
    }
    async fn finish(&self) {
        self.done.notify_one();
        pause().await;
    }
}

async fn pause() {
    tokio::time::sleep(Duration::from_millis(20)).await;
}

fn queue(busy: bool) -> (Arc<PromptQueue>, Arc<Fake>) {
    let f = Arc::new(Fake::default());
    f.busy.store(busy, SeqCst);
    (PromptQueue::new(f.clone(), None), f)
}

fn state(q: &PromptQueue) -> Vec<String> {
    q.save_state()["items"].as_array().unwrap().iter().map(|i| i["text"].as_str().unwrap().into()).collect()
}

#[tokio::test]
async fn messages_wait_and_go_out_in_order() {
    let (q, f) = queue(true);
    q.add("one", vec![], false).unwrap();
    q.add("two", vec!["/tmp/x/image.png".into()], false).unwrap();
    assert!(f.sent().is_empty());
    assert_eq!(f.last()["items"][1], json!({ "id": 2, "text": "two", "attachments": ["image.png"] }));
    f.release();
    q.drain();
    pause().await;
    assert_eq!(f.sent(), ["one"]);
    f.finish().await;
    assert_eq!(f.sent(), ["one", "two"]);
    f.finish().await;
    assert!(!q.has_pending_work());
}

#[tokio::test]
async fn stop_pauses_and_send_now_goes_first() {
    let (q, f) = queue(false);
    q.add("a", vec![], false).unwrap();
    let b = q.add("b", vec![], false).unwrap();
    let c = q.add("c", vec![], false).unwrap();
    q.pause("stopped");
    f.finish().await;
    assert_eq!(f.sent(), ["a"]);
    assert_eq!((&f.last()["paused"], &f.last()["reason"]), (&json!(true), &json!("stopped")));
    q.move_to_front(c).unwrap();
    pause().await;
    q.remove(b);
    f.finish().await;
    assert_eq!(f.sent(), ["a", "c"]);
    q.pause("does nothing when empty");
    assert!(!q.is_paused() && q.move_to_front(b).is_err());
}

#[tokio::test]
async fn cost_limit_failures_and_the_size_limit() {
    let (q, f) = queue(false);
    f.over.store(true, SeqCst);
    let x = q.add("x", vec![], false).unwrap();
    assert!(f.sent().is_empty() && f.last()["reason"].as_str().unwrap().contains("Daily cost limit"));
    assert!(!f.busy.load(SeqCst), "the session is given back");
    f.over.store(false, SeqCst);
    q.remove(x);
    q.add("broken", vec![], false).unwrap();
    q.resume();
    q.add("y", vec![], false).unwrap();
    pause().await;
    assert_eq!(f.sent(), ["broken", "y"]);
    assert_eq!(*f.errors.lock().unwrap(), ["failed"]);

    let (q, _) = queue(true);
    for i in 0..20 {
        q.add(&format!("p{i}"), vec![], false).unwrap();
    }
    assert!(q.add("too many", vec![], false).unwrap_err().contains("at most"));
    assert!(q.add("  ", vec![], false).unwrap_err().contains("empty"));
}

#[tokio::test]
async fn an_interrupted_prompt_is_only_sent_again_or_cancelled_by_the_user() {
    let (q, f) = queue(false);
    q.add("first", vec![], false).unwrap();
    pause().await;
    q.hold("broken off", vec!["/tmp/x/a.txt".into()], "Agent stopped.".into());
    let next = q.add("next", vec![], false).unwrap();
    f.finish().await;
    q.drain();
    q.resume();
    q.pause("another reason");
    pause().await;
    assert_eq!(f.sent(), ["first"]);
    assert_eq!(f.last()["reason"], "Agent stopped.");
    assert_eq!(f.last()["items"][0]["held"], true);
    assert_eq!(f.texts(), ["broken off", "next"]);
    assert!(q.move_to_front(next).unwrap_err().contains("interrupted"));
    let held = f.last()["items"][0]["id"].as_u64().unwrap();
    q.move_to_front(held).unwrap();
    pause().await;
    f.finish().await;
    f.finish().await;
    assert_eq!(f.sent(), ["first", "broken off", "next"]);

    q.hold("cancelled", vec![], "Connection lost.".into());
    q.add("rest", vec![], false).unwrap();
    q.remove(f.last()["items"][0]["id"].as_u64().unwrap());
    pause().await;
    assert_eq!(f.sent().len(), 3);
    assert!(q.is_paused() && !q.has_held());
    q.resume();
    pause().await;
    assert_eq!(f.sent().last().unwrap(), "rest");
}

#[tokio::test]
async fn the_queue_survives_a_restart() {
    let (q, _) = queue(true);
    q.add("one", vec![], false).unwrap();
    let plain = PromptQueue::new(Arc::new(Fake::default()), Some(&q.save_state()));
    assert!(!plain.has_held() && !plain.is_paused());
    assert_eq!(state(&plain), ["one"]);
    q.hold("broken off", vec!["/tmp/a.txt".into()], "Agent crash.".into());
    let saved = q.save_state();
    let again = PromptQueue::new(Arc::new(Fake::default()), Some(&saved));
    assert_eq!(again.save_state(), saved);
    assert!(again.has_held() && again.is_paused());

    // A prompt that was being sent is held.
    let (q, _) = queue(false);
    assert!(!q.has_pending_work());
    q.begin_external("wait", &[]);
    assert!(q.has_pending_work() && !q.has_held());
    let saved = q.save_state();
    q.end_external();
    assert!(!q.has_pending_work());
    let again = PromptQueue::new(Arc::new(Fake::default()), Some(&saved));
    assert!(again.has_held() && again.is_paused() && state(&again) == ["wait"] && again.save_state().get("running").is_none());
}
