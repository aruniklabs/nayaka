//! Speech models from a source that is made up here, and a speech process that only tells what it got.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nayaka_data::secrets::SecretBox;
use nayaka_data::util::Result;
use nayaka_services::{NayakaServices, speech};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

struct Plain;
impl SecretBox for Plain {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plain: &str) -> Result<String> {
        Ok(plain.chars().rev().collect())
    }
    fn decrypt(&self, cipher: &str) -> Result<String> {
        self.encrypt(cipher)
    }
}

const SIZE: usize = 3_000_000;
/// What the source does with the next request.
const WHOLE: u8 = 0;
const CUT: u8 = 1;
const DAMAGED: u8 = 2;
const HANGS: u8 = 3;
const GONE: u8 = 4;
const NO_PARTS: u8 = 5;

/// Answers each request with its language, its length and the name of the model file.
const WORKER: &str = r#"
let got = Buffer.alloc(0);
process.stdin.on("data", (d) => {
  got = Buffer.concat([got, d]);
  for (;;) {
    const end = got.indexOf(10);
    if (end < 0) return;
    const ask = JSON.parse(got.subarray(0, end));
    if (got.length < end + 1 + ask.bytes) return;
    got = got.subarray(end + 1 + ask.bytes);
    if (ask.language === "xx") process.exit(1);
    if (ask.language === "yy") console.log(JSON.stringify({ error: "not this one" }));
    else console.log("noise\n" + JSON.stringify({ text: ` ${process.pid} ${ask.language} ${ask.bytes} ${require("path").basename(process.argv[1])} ` }));
  }
});
process.stdin.on("end", () => process.exit());
"#;

struct App {
    dir: TempDir,
    all: NayakaServices,
    sent: Arc<Mutex<Vec<Value>>>,
    how: Arc<AtomicU8>,
    asked: Arc<Mutex<Vec<String>>>,
}

fn body(id: &str) -> Vec<u8> {
    (0..SIZE).map(|i| (i * 7 + i / 251 + id.len()) as u8).collect()
}

impl App {
    fn new(voice: Option<Value>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for d in ["data", "home"] {
            std::fs::create_dir(dir.path().join(d)).unwrap();
        }
        if let Some(v) = voice {
            std::fs::write(dir.path().join("data/voice.json"), v.to_string()).unwrap();
        }
        let (how, asked) = (Arc::new(AtomicU8::new(WHOLE)), Arc::new(Mutex::new(vec![])));
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = source.local_addr().unwrap().port();
        let (h, a) = (how.clone(), asked.clone());
        std::thread::spawn(move || {
            for s in source.incoming() {
                let (mut s, h, a) = (s.unwrap(), h.clone(), a.clone());
                std::thread::spawn(move || {
                    let head: Vec<String> = BufReader::new(&s).lines().map_while(|l| l.ok()).take_while(|l| !l.is_empty()).collect();
                    let from: usize = head.iter().find_map(|l| l.to_lowercase().strip_prefix("range: bytes=")?.trim_end_matches('-').parse().ok()).unwrap_or(0);
                    a.lock().unwrap().push(format!("{} {from}", head[0]));
                    let how = h.load(SeqCst);
                    let mut all = body(if head[0].contains("/two/") { "two" } else { "first" });
                    if how == DAMAGED {
                        all[SIZE / 2] ^= 1;
                    }
                    let (status, all) = match how {
                        GONE => ("503 Busy", &b""[..]),
                        NO_PARTS => ("200 OK", &all[..]),
                        _ if from > 0 => ("206 Partial Content", &all[from..]),
                        _ => ("200 OK", &all[..]),
                    };
                    let _ = s.write_all(format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", all.len()).as_bytes());
                    let _ = s.write_all(if how == CUT || how == HANGS { &all[..SIZE / 3] } else { all });
                    if how == HANGS {
                        let _ = s.read(&mut [0; 1]);
                    }
                });
            }
        });
        let one = |id: &str, languages: Value| {
            let sha: String = Sha256::digest(body(id)).iter().map(|b| format!("{b:02x}")).collect();
            json!({ "id": id, "name": id, "about": "", "license": "MIT", "repo": format!("x/{id}"), "revision": "abc", "file": format!("{id}.gguf"), "size": SIZE, "sha256": sha, "speed": 1, "languages": languages })
        };
        let home = dir.path().join("home");
        let options = nayaka_agents::Options {
            env: [("HOME".to_string(), home.to_string_lossy().into_owned())].into_iter().collect(),
            home,
            secrets: Arc::new(Plain),
            download: Arc::new(|_| Err("offline".into())),
            ..Default::default()
        };
        let speech = speech::Setup {
            source: format!("http://127.0.0.1:{port}"),
            models: json!([one("first", json!({ "en": 4.1, "id": null })), one("two", json!({ "en": 9 }))]).to_string(),
            worker: ("node".into(), vec!["-e".into(), WORKER.into()]),
        };
        let sent = Arc::new(Mutex::new(vec![]));
        let log = sent.clone();
        let emit = Arc::new(move |channel: &str, v| if channel == speech::EVENT { log.lock().unwrap().push(v) });
        App { all: NayakaServices::with(dir.path().join("data"), emit, options, "http://127.0.0.1:1", speech), dir, sent, how, asked }
    }
    async fn try_call(&self, channel: &str, args: Value) -> Result<Value> {
        self.all.call(channel, args.as_array().unwrap()).await.expect(channel)
    }
    async fn call(&self, channel: &str, args: Value) -> Value {
        self.try_call(channel, args).await.unwrap_or_else(|e| panic!("{channel}: {e}"))
    }
    /// The error of the download that ends next, if it has one.
    async fn end(&self) -> Value {
        let limit = Instant::now() + Duration::from_secs(30);
        loop {
            {
                let mut sent = self.sent.lock().unwrap();
                if let Some(at) = sent.iter().position(|v| v["end"] == true) {
                    return sent.drain(..=at).next_back().unwrap()["error"].clone();
                }
            }
            assert!(Instant::now() < limit, "no end");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    async fn download(&self, id: &str, how: u8) -> Value {
        self.how.store(how, SeqCst);
        self.call("downloadSpeechModel", json!([id])).await;
        self.end().await
    }
    async fn model(&self, id: &str) -> Value {
        let v = self.call("getDictation", json!([])).await;
        v["speech"]["models"].as_array().unwrap().iter().find(|m| m["id"] == id).unwrap().clone()
    }
    fn files(&self) -> Vec<String> {
        let mut all: Vec<_> = std::fs::read_dir(self.dir.path().join("data/speech")).map_or(vec![], |d| d.map(|f| f.unwrap().file_name().into_string().unwrap()).collect());
        all.sort();
        all
    }
}

/// `bytes` of silence as the window records it.
fn wav(bytes: u32) -> String {
    let mut w = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data".to_vec();
    w.extend(bytes.to_le_bytes());
    w.resize(44 + bytes as usize, 0);
    base64::Engine::encode(&base64::prelude::BASE64_STANDARD, w)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_is_downloaded_only_when_asked_and_goes_on_after_a_failure() {
    let app = App::new(None);
    let v = app.call("getDictation", json!([])).await;
    assert_eq!((&v["on"], &v["mode"], &v["source"], &v["model"], &v["language"], &v["ready"]), (&json!(true), &json!("auto"), &json!("local"), &json!(""), &json!(""), &json!(false)));
    assert!(v["speech"]["models"][0]["source"].as_str().unwrap().ends_with("/x/first"));
    assert_eq!(v["speech"]["models"][0]["languages"], json!({ "en": 4.1, "id": null }));
    assert_eq!((app.files(), app.asked.lock().unwrap().len()), (vec![], 0), "nothing comes by itself");
    assert_eq!(app.try_call("transcribe", json!([wav(4)])).await, Err("Download a speech model in Settings › Voice first.".into()));

    assert!(app.download("first", CUT).await.as_str().unwrap().contains("connection was lost"));
    assert_eq!(app.files(), ["first.gguf.part"]);
    assert_eq!((app.model("first").await["done"].as_u64(), app.model("first").await["loading"].clone()), (Some(SIZE as u64 / 3), json!(false)));
    assert!(app.download("first", GONE).await.as_str().unwrap().contains("503"));
    assert_eq!(app.download("first", WHOLE).await, Value::Null);
    assert_eq!(app.asked.lock().unwrap().last().unwrap(), &format!("GET /x/first/resolve/abc/first.gguf?download=true HTTP/1.1 {}", SIZE / 3));
    assert_eq!(app.files(), ["first.gguf"]);
    let v = app.call("getDictation", json!([])).await;
    assert_eq!((&v["model"], &v["ready"]), (&json!("first"), &json!(true)), "the first model is used");

    // A source that cannot go on sends everything again.
    app.download("two", CUT).await;
    assert_eq!(app.download("two", NO_PARTS).await, Value::Null);
    assert_eq!(app.call("getDictation", json!([])).await["model"], "first");
    assert_eq!(app.call("setDictation", json!([{ "model": "two" }])).await["model"], "two");
    assert_eq!(app.call("deleteSpeechModel", json!(["two"])).await["model"], "first", "another one takes its place");
    let v = app.call("deleteSpeechModel", json!(["first"])).await;
    assert_eq!((&v["model"], &v["ready"], app.files()), (&json!(""), &json!(false), vec![]));
    assert!(app.try_call("setDictation", json!([{ "model": "two" }])).await.is_err());
    assert!(app.try_call("downloadSpeechModel", json!(["../x"])).await.is_err());
    app.all.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_model_is_thrown_away_and_a_download_can_be_stopped() {
    let app = App::new(None);
    assert!(app.download("first", DAMAGED).await.as_str().unwrap().contains("deleted"));
    assert_eq!(app.files(), Vec::<String>::new());

    app.how.store(HANGS, SeqCst);
    let v = app.call("downloadSpeechModel", json!(["first"])).await;
    assert_eq!(v["speech"]["models"][0]["loading"], true);
    let begun = Instant::now();
    while app.model("first").await["done"] != SIZE / 3 {
        assert!(begun.elapsed() < Duration::from_secs(10));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // A second click changes nothing.
    app.call("downloadSpeechModel", json!(["first"])).await;
    app.call("cancelSpeechModel", json!(["first"])).await;
    assert_eq!(app.end().await, Value::Null);
    assert_eq!((app.files(), app.model("first").await["loading"].clone()), (vec![], json!(false)));

    // What is left of a failed one can be thrown away too.
    app.download("first", CUT).await;
    app.call("cancelSpeechModel", json!(["first"])).await;
    assert_eq!(app.files(), Vec::<String>::new());
    app.all.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn recordings_go_to_one_process_that_is_started_again_when_it_stops() {
    let app = App::new(None);
    app.download("first", WHOLE).await;
    app.download("two", WHOLE).await;
    app.call("prepareSpeech", json!([])).await;
    let said = async |v: Value| -> Vec<String> { v.as_str().unwrap().split(' ').map(Into::into).collect() };
    let first = said(app.call("transcribe", json!([wav(200_000)])).await).await;
    assert_eq!(first[1..], ["null", "200000", "first.gguf"]);
    app.call("setDictation", json!([{ "language": "id" }])).await;
    let second = said(app.call("transcribe", json!([wav(2)])).await).await;
    assert_eq!((&second[0], &second[1]), (&first[0], &"id".to_string()), "the same process");

    app.call("setDictation", json!([{ "language": "yy" }])).await;
    assert_eq!(app.try_call("transcribe", json!([wav(2)])).await, Err("The speech model could not do this: not this one".into()));
    app.call("setDictation", json!([{ "language": "xx" }])).await;
    assert!(app.try_call("transcribe", json!([wav(2)])).await.unwrap_err().contains("stopped unexpectedly"));
    app.call("setDictation", json!([{ "language": "", "model": "two" }])).await;
    let third = said(app.call("transcribe", json!([wav(2)])).await).await;
    assert_ne!(third[0], first[0]);
    assert_eq!(third[3], "two.gguf");
    for bad in ["", "UklGRg==", &wav(0)] {
        assert!(app.try_call("transcribe", json!([bad])).await.is_err(), "{bad}");
    }
    app.all.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn who_dictated_with_a_key_goes_on_with_it() {
    let app = App::new(Some(json!({ "provider": "openai", "url": "http://127.0.0.1:1", "sttModel": "a", "ttsModel": "b", "voice": "", "sounds": true, "key": "k" })));
    let v = app.call("getDictation", json!([])).await;
    assert_eq!((&v["source"], &v["ready"]), (&json!("cloud"), &json!(true)));
    let v = app.call("setDictation", json!([{ "on": false, "mode": "hold", "language": "id", "source": "nowhere" }])).await;
    assert_eq!((&v["on"], &v["mode"], &v["language"], &v["source"]), (&json!(false), &json!("hold"), &json!("id"), &json!("cloud")));
    let v = app.call("setDictation", json!([{ "mode": "loud", "language": "in/../" }])).await;
    assert_eq!((&v["mode"], &v["language"]), (&json!("hold"), &json!("id")));
    // The settings of the service leave those of dictation alone.
    app.call("setVoice", json!([{ "provider": "gemini" }])).await;
    let file: Value = serde_json::from_slice(&std::fs::read(app.dir.path().join("data/voice.json")).unwrap()).unwrap();
    assert_eq!(file["dictation"], json!({ "on": false, "mode": "hold", "source": "cloud", "model": "", "language": "id" }));
    assert_eq!(app.call("getDictation", json!([])).await["ready"], false, "the key belonged to the other service");
    app.all.shutdown().await;
}

#[test]
fn the_list_of_models_is_complete() {
    let all: Vec<Value> = serde_json::from_str(&speech::Setup::default().models).unwrap();
    assert_eq!(all.len(), 8);
    for m in &all {
        let of = |k: &str| m[k].as_str().unwrap();
        assert!(of("repo").starts_with("handy-computer/") && of("file").ends_with(".gguf") && PathBuf::from(of("file")).components().count() == 1, "{m}");
        assert!(of("revision").len() == 40 && of("sha256").len() == 64 && m["size"].as_u64().unwrap() > 40_000_000 && m["languages"]["en"].is_number(), "{m}");
    }
}
