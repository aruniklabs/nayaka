use std::fs;

use nayaka_data::sessions::{SessionStore, append_item};
use serde_json::{Value, json};
use tempfile::tempdir;

fn session(key: &str, updated: u64, transcript: Value) -> Value {
    json!({ "version": 1, "key": key, "kind": "single", "title": "a", "createdAt": 1, "updatedAt": updated, "cwd": "/x", "agentCwd": "/x", "transcript": transcript })
}

fn say(role: &str, text: &str) -> Value {
    json!({ "event": { "kind": "message", "role": role, "text": text } })
}

fn texts(s: &SessionStore, key: &str, role: &str) -> Vec<String> {
    let s = s.get(key).unwrap();
    let all = s["transcript"].as_array().unwrap().iter().filter(|i| role.is_empty() || i["event"]["role"] == role);
    all.map(|i| i["event"]["text"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn pieces_are_joined_tool_steps_updated_and_status_left_out() {
    let mut l = vec![];
    append_item(&mut l, json!({ "kind": "message", "role": "user", "text": "halo" }), None);
    append_item(&mut l, json!({ "kind": "message", "role": "agent", "text": "Ha" }), Some("m1"));
    append_item(&mut l, json!({ "kind": "message", "role": "agent", "text": "lo" }), Some("m1"));
    append_item(&mut l, json!({ "kind": "message", "role": "agent", "text": "Hai" }), Some("m2"));
    append_item(&mut l, json!({ "kind": "tool", "toolCallId": "t1", "title": "Edit a.ts", "status": "pending" }), None);
    append_item(&mut l, json!({ "kind": "tool", "toolCallId": "t1", "status": "completed" }), None);
    assert!(!append_item(&mut l, json!({ "kind": "state", "state": "busy" }), None));
    assert!(!append_item(&mut l, json!({ "kind": "tokens", "tokens": {} }), None));
    assert_eq!(l.len(), 4);
    assert_eq!(l[1], json!({ "event": { "kind": "message", "role": "agent", "text": "Halo" }, "speaker": "m1" }));
    assert_eq!(l[3]["event"], json!({ "kind": "tool", "toolCallId": "t1", "title": "Edit a.ts", "status": "completed" }));
    append_item(&mut l, json!({ "kind": "group", "n": 1 }), None);
    append_item(&mut l, json!({ "kind": "group", "n": 2 }), None);
    assert_eq!((l.len(), &l[4]["event"]["n"]), (5, &json!(2)));
}

#[test]
fn save_read_list_and_remove() {
    let dir = tempdir().unwrap();
    let st = SessionStore::new(dir.path().into());
    st.save(&session("aaaaaaaa-1", 2, json!([]))).unwrap();
    st.save(&session("bbbbbbbb-2", 1, json!([]))).unwrap();
    fs::write(dir.path().join("rusak.json"), "{").unwrap();
    assert_eq!(st.list().iter().map(|s| s["key"].as_str().unwrap().to_owned()).collect::<Vec<_>>(), ["bbbbbbbb-2", "aaaaaaaa-1"]);
    assert_eq!(st.get("aaaaaaaa-1").unwrap()["title"], "a");
    st.remove("aaaaaaaa-1").unwrap();
    assert!(st.get("aaaaaaaa-1").is_none());
    assert_eq!(st.save(&session("../keluar", 1, json!([]))).unwrap_err(), "Invalid session key.");
    assert!(st.remove("../keluar").is_err());
}

#[test]
fn metadata_counts_events_without_the_conversation() {
    let dir = tempdir().unwrap();
    let mut s = session("metadata-1", 2, json!([{ "event": { "kind": "notice", "level": "info", "text": "Catatan unik" } }]));
    s["pinned"] = true.into();
    fs::write(dir.path().join("metadata-1.json"), s.to_string()).unwrap();
    fs::write(dir.path().join("broken.json"), "{").unwrap();
    let st = SessionStore::new(dir.path().into());
    let list = st.list_metadata();
    assert_eq!((list.len(), &list[0]["eventCount"], &list[0]["pinned"]), (1, &json!(1), &json!(true)));
    assert!(list[0].get("transcript").is_none());
    assert_eq!(st.get("metadata-1").unwrap()["transcript"], s["transcript"]);
    assert_eq!(st.search_keys("CATATAN UNIK"), ["metadata-1"]);
    assert!(st.search_keys("  ").is_empty());
}

#[test]
fn a_session_with_half_an_emoji_is_not_lost() {
    let dir = tempdir().unwrap();
    let s = session("emoji-0001", 1, json!([say("user", "HALF")])).to_string().replace("HALF", "\\ud83d");
    fs::write(dir.path().join("emoji-0001.json"), s).unwrap();
    assert_eq!(texts(&SessionStore::new(dir.path().into()), "emoji-0001", ""), ["\u{fffd}"]);
}

#[test]
fn prompt_queue_round_trip_and_damaged_files() {
    let dir = tempdir().unwrap();
    let st = SessionStore::new(dir.path().into());
    let state = json!({
        "items": [{ "id": 1, "text": "satu", "attachments": [] }, { "id": 3, "text": "terputus", "attachments": ["/tmp/y.txt"] }],
        "held": 3, "paused": "Prompt terputus: agent crash.", "seq": 3,
    });
    st.save_queue("sesi-abcdefgh", &state).unwrap();
    assert_eq!(st.load_queue("sesi-abcdefgh").unwrap(), state);
    assert!(fs::read_dir(dir.path()).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")));
    for bad in ["{not valid json", ""] {
        fs::write(dir.path().join("sesi-abcdefgh.queue.json"), bad).unwrap();
        assert!(st.load_queue("sesi-abcdefgh").is_none());
    }
    assert!(st.load_queue("tidak-ada").is_none());
    st.delete_queue("sesi-abcdefgh");
    assert!(!dir.path().join("sesi-abcdefgh.queue.json").exists());
    // A queue is not a session.
    st.save_queue("sesi-abcdefgh", &state).unwrap();
    assert!(st.list().is_empty());
}

#[test]
fn recovers_complete_files_that_were_not_renamed() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("recovery1.json");
    let tmp = dir.path().join("recovery1.json.tmp");
    let mut data = session("recovery1", 1, json!([]));
    data["title"] = "original".into();
    fs::write(&tmp, data.to_string()).unwrap();
    fs::write(dir.path().join("recovery2.json.tmp"), "{").unwrap();
    assert_eq!(SessionStore::new(dir.path().into()).list()[0]["title"], "original");
    assert!(file.exists() && dir.path().join("recovery2.json.tmp").exists());
    data["title"] = "replacement".into();
    fs::write(&tmp, data.to_string()).unwrap();
    assert_eq!(SessionStore::new(dir.path().into()).list()[0]["title"], "original");
}

#[test]
fn a_big_group_log_does_not_push_the_conversation_out_and_a_cut_one_is_rebuilt() {
    let dir = tempdir().unwrap();
    let st = SessionStore::new(dir.path().into());
    let say_all: Vec<Value> = (0..60).map(|i| say("user", &format!("pesan {i}"))).collect();
    let log: Vec<Value> = (0..60).flat_map(|i| [json!({ "from": "user", "text": format!("pesan {i}") }), json!({ "from": "m1", "text": format!("jawab {i}") })]).collect();
    let mut s = session("trim-test-1", 1, json!(say_all));
    s["kind"] = "group".into();
    s["group"] = json!({ "members": [], "log": log });
    let mut big = s.clone();
    big["group"]["log"].as_array_mut().unwrap().push(json!({ "from": "m1", "text": "x".repeat(9_000_000) }));
    st.save(&big).unwrap();
    assert_eq!(st.get("trim-test-1").unwrap()["transcript"].as_array().unwrap().len(), 60);

    let wanted: Vec<String> = (0..60).map(|i| format!("pesan {i}")).collect();
    let mut tail = vec![json!({ "event": { "kind": "message", "role": "agent", "text": "jawab 57" }, "speaker": "m1" })];
    tail.extend_from_slice(&say_all[58..]);
    s["transcript"] = tail.into();
    st.save(&s).unwrap();
    assert_eq!(texts(&st, "trim-test-1", "user"), wanted);
    assert_eq!(texts(&st, "trim-test-1", "").iter().filter(|t| *t == "jawab 57").count(), 1);
    s["transcript"] = json!([]);
    st.save(&s).unwrap();
    assert_eq!(texts(&st, "trim-test-1", "user"), wanted);
}

#[test]
fn a_huge_conversation_loses_its_oldest_part_only() {
    let dir = tempdir().unwrap();
    let st = SessionStore::new(dir.path().into());
    let all: Vec<Value> = (0..40).map(|i| say("user", &format!("{i} {}", "y".repeat(300_000)))).collect();
    st.save(&session("huge-0001", 1, json!(all))).unwrap();
    let left = texts(&st, "huge-0001", "");
    // 40 pieces of 300 KB: one cut of a quarter leaves 30 (over 8 MB), the second leaves 22.
    assert_eq!((left.len(), left[0].starts_with("18 "), left[21].starts_with("39 ")), (22, true, true));
}

#[test]
fn rebuilding_keeps_thoughts_and_unfinished_answers_and_leaves_a_limited_history_alone() {
    let dir = tempdir().unwrap();
    let st = SessionStore::new(dir.path().into());
    let mut s = session("trim-test-2", 1, json!([say("agent", "jawaban"), say("thought", "pikiran"), say("agent", "belum selesai")]));
    s["history"] = json!([{ "request": "kata kunci lama", "response": "jawaban lama" }]);
    st.save(&s).unwrap();
    assert_eq!(texts(&st, "trim-test-2", ""), ["kata kunci lama", "jawaban lama", "pikiran", "belum selesai"]);
    assert_eq!(st.search_keys("kata kunci"), ["trim-test-2"]);

    let full = json!([say("user", "lanjut"), say("agent", "a"), say("user", "lanjut"), say("agent", "b")]);
    s["history"] = json!([{ "request": "lanjut", "response": "b" }]);
    s["transcript"] = full.clone();
    st.save(&s).unwrap();
    assert_eq!(st.get("trim-test-2").unwrap()["transcript"], full);
}
