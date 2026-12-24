//! Speech to text on this computer. The models are files the user downloads from their source on Hugging Face; the engine
//! runs in a process of its own (`nayaka --speech-worker <file>`), so its memory is free again when nobody dictates, and a
//! crash of it does not end the sessions.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use indexmap::IndexMap;
use nayaka_agents::Emit;
use nayaka_data::util::{Result, io_text, lock, make_dir, with_suffix};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `{ id, done }` while a model is downloaded, `{ id, end, error }` after that.
pub const EVENT: &str = "mao:speechModel";
/// The memory of the model is given back after this long without dictation.
const IDLE: Duration = Duration::from_secs(5 * 60);
/// Loading a model from a slow disk, or a long recording on a slow processor.
const ANSWER: Duration = Duration::from_secs(5 * 60);
/// A download without any data for this long has failed.
const STALL: Duration = Duration::from_secs(60);
const TICK: Duration = Duration::from_millis(300);
const NONE: &str = "Download a speech model in Settings › Voice first.";

/// Sizes and checksums were compared with Hugging Face on 2026-12-24. The errors per language are those of the FLEURS test,
/// published by Handy for exactly these files; null: works, but was not measured.
#[derive(Deserialize)]
struct Model {
    id: String,
    name: String,
    about: String,
    license: String,
    repo: String,
    revision: String,
    file: String,
    size: u64,
    sha256: String,
    /// Seconds of speech per second, on the processor of a laptop from 2020 (measured by Handy as well).
    speed: f64,
    languages: IndexMap<String, Option<f64>>,
}

/// The engine is built for processors since 2013 to 2015: older ones would stop in the middle of it.
fn problem() -> Option<&'static str> {
    #[cfg(target_arch = "x86_64")]
    if !(is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") && is_x86_feature_detected!("f16c") && is_x86_feature_detected!("bmi2")) {
        return Some("The processor of this computer is too old for these models (they need AVX2). Use the cloud instead.");
    }
    None
}

pub struct Setup {
    pub source: String,
    /// JSON.
    pub models: String,
    /// Program and arguments, before the model file.
    pub worker: (PathBuf, Vec<String>),
}

impl Default for Setup {
    fn default() -> Self {
        Setup {
            source: "https://huggingface.co".into(),
            models: include_str!("speech-models.json").into(),
            worker: (std::env::current_exe().unwrap_or_default(), vec!["--speech-worker".into()]),
        }
    }
}

#[derive(Default)]
struct Job {
    done: AtomicU64,
    stop: AtomicBool,
}

struct Worker {
    model: String,
    child: Child,
    ask: ChildStdin,
    answers: Receiver<String>,
    used: Instant,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Speech {
    dir: PathBuf,
    models: Vec<Arc<Model>>,
    setup: Setup,
    emit: Emit,
    downloads: Mutex<HashMap<String, Arc<Job>>>,
    worker: Mutex<Option<Worker>>,
}

impl Speech {
    pub fn new(dir: PathBuf, setup: Setup, emit: Emit) -> Self {
        let models: Vec<Model> = serde_json::from_str(&setup.models).expect("the list of speech models");
        Speech { dir, models: models.into_iter().map(Arc::new).collect(), setup, emit, downloads: Mutex::default(), worker: Mutex::default() }
    }

    fn model(&self, id: &str) -> Result<Arc<Model>> {
        self.models.iter().find(|m| m.id == id).cloned().ok_or("Unknown speech model.".into())
    }

    fn path(&self, m: &Model) -> PathBuf {
        self.dir.join(&m.file)
    }

    pub fn installed(&self, id: &str) -> bool {
        self.model(id).is_ok_and(|m| self.path(&m).is_file())
    }

    /// Another model to use when the chosen one is not there.
    pub fn any(&self) -> Option<&str> {
        self.models.iter().find(|m| self.path(m).is_file()).map(|m| m.id.as_str())
    }

    pub fn view(&self) -> Value {
        let downloads = lock(&self.downloads);
        let models: Vec<_> = self.models.iter().map(|m| {
            let part = fs::metadata(with_suffix(&self.path(m), ".part")).map_or(0, |f| f.len());
            json!({
                "id": m.id, "name": m.name, "about": m.about, "license": m.license, "size": m.size, "speed": m.speed, "languages": m.languages,
                "source": format!("{}/{}", self.setup.source, m.repo),
                "installed": self.path(m).is_file(),
                "loading": downloads.contains_key(&m.id),
                "done": downloads.get(&m.id).map_or(part, |j| j.done.load(SeqCst)),
            })
        }).collect();
        json!({ "models": models, "problem": problem() })
    }

    // ---------- Download ----------

    /// Downloads in the background. `end` hears whether the model is here, or false when the user stopped it. A part stays
    /// after a failure, and the next try goes on from it.
    pub fn download(self: &Arc<Self>, id: &str, end: impl FnOnce(Result<bool>) + Send + 'static) -> Result<()> {
        let m = self.model(id)?;
        if let Some(p) = problem() {
            return Err(p.into());
        }
        let job = Arc::new(Job::default());
        {
            let mut all = lock(&self.downloads);
            if all.contains_key(&m.id) || self.path(&m).is_file() {
                return Ok(());
            }
            all.insert(m.id.clone(), job.clone());
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let part = with_suffix(&me.path(&m), ".part");
            let result = me.fetch(&m, &part, &job);
            let stopped = job.stop.load(SeqCst);
            if stopped {
                let _ = fs::remove_file(&part);
            }
            lock(&me.downloads).remove(&m.id);
            end(if stopped { Ok(false) } else { result.map(|()| true) });
        });
        Ok(())
    }

    fn fetch(&self, m: &Model, part: &Path, job: &Arc<Job>) -> Result<()> {
        make_dir(&self.dir)?;
        let disk = |e: std::io::Error| match e.kind() {
            std::io::ErrorKind::StorageFull => format!("There is not enough free space for this model ({} MB).", m.size / 1_000_000),
            _ => io_text(&e, part),
        };
        let mut out = OpenOptions::new().create(true).truncate(false).write(true).open(part).map_err(disk)?;
        let mut have = out.seek(SeekFrom::End(0)).map_err(disk)?;
        if have > m.size {
            out.set_len(0).map_err(disk)?;
            out.seek(SeekFrom::Start(0)).map_err(disk)?;
            have = 0;
        }
        job.done.store(have, SeqCst);
        if have < m.size {
            let url = format!("{}/{}/resolve/{}/{}?download=true", self.setup.source, m.repo, m.revision, m.file);
            let (put, chunks) = sync_channel::<Result<(bool, Vec<u8>)>>(4);
            // Its own thread: a connection that hangs cannot be stopped from outside.
            std::thread::spawn(move || {
                if let Err(e) = read_from(&url, have, &put) {
                    let _ = put.send(Err(e));
                }
            });
            let (mut told, mut heard) = (Instant::now(), Instant::now());
            loop {
                if job.stop.load(SeqCst) {
                    return Ok(());
                }
                match chunks.recv_timeout(TICK) {
                    Ok(Ok((from_start, data))) => {
                        if from_start {
                            out.set_len(0).map_err(disk)?;
                            out.seek(SeekFrom::Start(0)).map_err(disk)?;
                            have = 0;
                        }
                        out.write_all(&data).map_err(disk)?;
                        have += data.len() as u64;
                        job.done.store(have, SeqCst);
                        heard = Instant::now();
                        if have > m.size {
                            break;
                        }
                    }
                    Ok(Err(e)) => return Err(e),
                    Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) if heard.elapsed() > STALL => break,
                    Err(RecvTimeoutError::Timeout) => {}
                }
                if told.elapsed() > TICK {
                    told = Instant::now();
                    (self.emit)(EVENT, json!({ "id": m.id, "done": have }));
                }
            }
            if have < m.size {
                return Err("The connection was lost. Download it again to go on from here.".into());
            }
        }
        out.sync_all().map_err(disk)?;
        drop(out);
        (self.emit)(EVENT, json!({ "id": m.id, "done": m.size }));
        if have != m.size || checksum(part).map_err(disk)? != m.sha256 {
            let _ = fs::remove_file(part);
            return Err("The file that arrived is not the one the source published, so it was deleted. Try again later.".into());
        }
        if job.stop.load(SeqCst) {
            return Ok(());
        }
        fs::rename(part, self.path(m)).map_err(disk)
    }

    /// Also throws away the part of a download that failed.
    pub fn cancel(&self, id: &str) -> Result<()> {
        let m = self.model(id)?;
        match lock(&self.downloads).get(&m.id) {
            Some(job) => job.stop.store(true, SeqCst),
            None => drop(fs::remove_file(with_suffix(&self.path(&m), ".part"))),
        }
        Ok(())
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let m = self.model(id)?;
        // Windows deletes no file that is in use.
        let mut worker = lock(&self.worker);
        if worker.as_ref().is_some_and(|w| w.model == m.id) {
            *worker = None;
        }
        let file = self.path(&m);
        fs::remove_file(&file).map_err(|e| io_text(&e, &file))
    }

    // ---------- Speech to text ----------

    fn worker<'a>(&self, slot: &'a mut Option<Worker>, m: &Model) -> Result<&'a mut Worker> {
        if slot.as_mut().is_some_and(|w| w.model != m.id || !matches!(w.child.try_wait(), Ok(None))) {
            *slot = None;
        }
        if slot.is_none() {
            let file = self.path(m);
            if !file.is_file() {
                return Err(NONE.into());
            }
            let (program, args) = &self.setup.worker;
            let mut cmd = Command::new(program);
            cmd.args(args).arg(&file).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            #[cfg(windows)]
            std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
            let mut child = cmd.spawn().map_err(|e| format!("Speech to text did not start: {e}"))?;
            let (ask, out) = (child.stdin.take().expect("piped"), child.stdout.take().expect("piped"));
            let (put, answers) = channel();
            std::thread::spawn(move || {
                // Lines the engine itself may print are no answers.
                for line in BufReader::new(out).lines().map_while(|l| l.ok()).filter(|l| l.starts_with('{')) {
                    if put.send(line).is_err() {
                        break;
                    }
                }
            });
            *slot = Some(Worker { model: m.id.clone(), child, ask, answers, used: Instant::now() });
        }
        let w = slot.as_mut().expect("set above");
        w.used = Instant::now();
        Ok(w)
    }

    /// Loads the model while the user still speaks.
    pub fn prepare(self: &Arc<Self>, id: &str) -> Result<()> {
        let m = self.model(id)?;
        self.worker(&mut lock(&self.worker), &m)?;
        self.rest_later();
        Ok(())
    }

    /// `wav`: 16 kHz, one channel, 16 bit, as the window records it. `language`: a code, or nothing to find out.
    pub fn transcribe(self: &Arc<Self>, id: &str, language: Option<&str>, wav: &[u8]) -> Result<String> {
        const BAD: &str = "The recording is empty or has an unknown format.";
        let word = |at: usize| wav.get(at..at + 4).and_then(|b| b.try_into().ok()).map(u32::from_le_bytes);
        if wav.len() <= 44 || &wav[..4] != b"RIFF" || &wav[8..16] != b"WAVEfmt " || word(24) != Some(16_000) || word(20) != Some(0x1_0001) || &wav[36..40] != b"data" {
            return Err(BAD.into());
        }
        let sound = &wav[44..];
        let m = self.model(id).map_err(|_| NONE)?;
        let mut slot = lock(&self.worker);
        let w = self.worker(&mut slot, &m)?;
        let sent = writeln!(w.ask, "{}", json!({ "language": language, "bytes": sound.len() })).and_then(|()| w.ask.write_all(sound)).and_then(|()| w.ask.flush());
        // When it could not be sent, the worker said why before it stopped.
        let answer = w.answers.recv_timeout(if sent.is_ok() { ANSWER } else { TICK }).ok().and_then(|l| serde_json::from_str::<Value>(&l).ok());
        w.used = Instant::now();
        if let Some(text) = answer.as_ref().and_then(|a| a["text"].as_str()) {
            let text = text.trim().to_owned();
            drop(slot);
            self.rest_later();
            return Ok(text);
        }
        *slot = None;
        Err(match answer.as_ref().and_then(|a| a["error"].as_str()) {
            Some(why) => format!("The speech model could not do this: {why}"),
            None => "Speech to text stopped unexpectedly. Try again, or choose another model.".into(),
        })
    }

    fn rest_later(self: &Arc<Self>) {
        let me = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(IDLE).await;
            // A recording that is being worked on holds the lock, and is newer.
            if let Some(me) = me.upgrade()
                && let Ok(mut slot) = me.worker.try_lock()
                && slot.as_ref().is_some_and(|w| w.used.elapsed() >= IDLE)
            {
                *slot = None;
            }
        });
    }

    /// Nayaka closes. Parts of downloads stay for the next time.
    pub fn close(&self) {
        if let Ok(mut slot) = self.worker.try_lock() {
            *slot = None;
        }
    }
}

/// Sends what arrives; the bool tells that it begins at the start of the file again.
fn read_from(url: &str, have: u64, put: &std::sync::mpsc::SyncSender<Result<(bool, Vec<u8>)>>) -> Result<()> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .https_only(url.starts_with("https:"))
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .timeout_recv_body(Some(Duration::from_secs(24 * 3600)))
        .build()
        .into();
    let mut req = agent.get(url);
    if have > 0 {
        req = req.header("range", format!("bytes={have}-"));
    }
    let res = req.call().map_err(|e| format!("The download failed. Check your internet connection. ({e})"))?;
    let mut again = match res.status().as_u16() {
        206 => false,
        200 => have > 0,
        code => return Err(format!("The source of the model answered with error {code}. Try again later.")),
    };
    let mut body = res.into_body().into_reader();
    loop {
        let mut data = vec![0; 256 * 1024];
        // A connection that breaks ends like one that is closed: too early, which the size tells.
        let n = body.read(&mut data).unwrap_or(0);
        if n == 0 {
            return Ok(());
        }
        data.truncate(n);
        if put.send(Ok((std::mem::take(&mut again), data))).is_err() {
            return Ok(());
        }
    }
}

fn checksum(file: &Path) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    let mut from = File::open(file)?;
    let mut data = vec![0; 1024 * 1024];
    loop {
        let n = from.read(&mut data)?;
        if n == 0 {
            return Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        hash.update(&data[..n]);
    }
}
