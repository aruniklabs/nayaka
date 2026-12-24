//! Local control for the `nayaka` command: a socket (a named pipe on Windows) that takes one line of JSON with the token
//! from `control.json`, a file only the user can read. No request can run a shell command.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nayaka_data::accounts::write_private;
use nayaka_data::util::{Result, len16, lock, parse_json, text, trim};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::task::{JoinHandle, JoinSet};

use crate::desk::{Desk, Run};
use crate::http::{same, token};

const MAX_LINE: u64 = 256 * 1024;
const MAX_PROMPT: usize = 100_000;
const MAX_WAIT_MS: f64 = 600_000.0;

fn word<'a>(v: &'a Value, key: &str, max: usize) -> Result<&'a str> {
    let s = text(v, key).ok_or("Invalid request body.")?;
    if len16(s) > max { Err("Request body is too long.".into()) } else { Ok(s) }
}

fn prompt<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    let s = word(v, key, MAX_PROMPT)?;
    if trim(s).is_empty() { Err("Prompt is empty.".into()) } else { Ok(s) }
}

async fn run(req: &Value, desk: &dyn Desk) -> Result<Value> {
    Ok(match text(req, "cmd").unwrap_or_default() {
        "ping" => "pong".into(),
        "list" => desk.list().iter().map(|r| json!({ "key": r.key, "title": r.title, "agent": r.agent, "cwd": r.cwd, "state": r.state() })).collect(),
        "send" => {
            let (key, message) = (word(req, "key", 200)?, prompt(req, "text")?);
            desk.send(key, message, req["noWait"] == true).await?;
            Value::Null
        }
        "cancel" => desk.cancel(word(req, "key", 200)?).await.map(|()| Value::Null)?,
        "run" => {
            let own = |k, max| word(req, k, max).map(str::to_owned);
            desk.run(Run { prompt: prompt(req, "prompt")?.into(), agent: own("agent", 60)?, cwd: own("cwd", 1000)?, worktree: req["worktree"] == true })?;
            Value::Null
        }
        "wait" => {
            let key = word(req, "key", 200)?;
            let output = req.get("output").map(|_| word(req, "output", 10_000)).transpose()?;
            if output.is_some_and(|o| trim(o).is_empty()) {
                return Err("Output match text is empty.".into());
            }
            let ms = req.get("timeoutMs").map_or(Some(120_000.0), Value::as_f64).filter(|t| (0.0..=MAX_WAIT_MS).contains(t)).ok_or("Invalid timeout.")?;
            json!({ "reason": desk.wait(key, output, Duration::from_millis(ms as u64)).await? })
        }
        "pair" => desk.pair()?,
        _ => return Err("Unknown command.".into()),
    })
}

/// Answers one request.
pub async fn handle(req: &Value, token: &str, desk: &dyn Desk) -> Value {
    let done = if text(req, "token").is_some_and(|t| same(t, token)) { run(req, desk).await } else { Err("Invalid token.".into()) };
    match done {
        Ok(Value::Null) => json!({ "ok": true }),
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

async fn serve(stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin, token: String, desk: Arc<dyn Desk>) {
    let mut stream = BufReader::new(stream);
    let mut line = vec![];
    // Nobody types here: a client that sends nothing for this long is gone.
    let read = tokio::time::timeout(Duration::from_secs(60), (&mut stream).take(MAX_LINE).read_until(b'\n', &mut line)).await;
    if !matches!(read, Ok(Ok(1..))) || line.last() != Some(&b'\n') {
        return;
    }
    let reply = match parse_json(&String::from_utf8_lossy(&line)) {
        Ok(req) if req.is_object() => handle(&req, &token, &*desk).await,
        _ => json!({ "ok": false, "error": "Request is not JSON." }),
    };
    let _ = stream.write_all(format!("{reply}\n").as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(unix)]
mod door {
    use std::path::Path;

    use nayaka_data::util::{Result, io_text};
    use tokio::net::{UnixListener, UnixStream};

    pub struct Door(UnixListener);

    pub fn address(data_dir: &Path) -> String {
        data_dir.join("control.sock").to_string_lossy().into_owned()
    }
    pub async fn open(address: &str) -> Result<Door> {
        let path = Path::new(address);
        if path.exists() {
            if UnixStream::connect(path).await.is_ok() {
                return Err("Another Nayaka is already running.".into());
            }
            std::fs::remove_file(path).map_err(|e| io_text(&e, path))?;
        }
        let door = UnixListener::bind(path).map_err(|e| io_text(&e, path))?;
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(|e| io_text(&e, path))?;
        Ok(Door(door))
    }
    impl Door {
        pub async fn next(&mut self) -> std::io::Result<UnixStream> {
            Ok(self.0.accept().await?.0)
        }
    }
    pub fn close(address: &str) {
        let _ = std::fs::remove_file(address);
    }
}

#[cfg(windows)]
mod door {
    use std::path::Path;

    use nayaka_data::memory::sha256;
    use nayaka_data::util::Result;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    pub struct Door(String, NamedPipeServer);

    /// Pipe names are shared by the whole computer, so each data folder has its own.
    pub fn address(data_dir: &Path) -> String {
        format!(r"\\.\pipe\id.aruniklabs.nayaka-{}", &sha256(&data_dir.to_string_lossy())[..32])
    }
    pub async fn open(address: &str) -> Result<Door> {
        // Fails when another program already has this name.
        let first = ServerOptions::new().first_pipe_instance(true).create(address).map_err(|e| e.to_string())?;
        Ok(Door(address.into(), first))
    }
    impl Door {
        pub async fn next(&mut self) -> std::io::Result<NamedPipeServer> {
            self.1.connect().await?;
            let next = ServerOptions::new().create(&self.0)?;
            Ok(std::mem::replace(&mut self.1, next))
        }
    }
    pub fn close(_: &str) {}
}

/// Where the command line finds a running app.
pub fn info_file(data_dir: &Path) -> PathBuf {
    data_dir.join("control.json")
}

pub struct ControlServer {
    desk: Arc<dyn Desk>,
    info: PathBuf,
    address: String,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl ControlServer {
    pub fn new(desk: Arc<dyn Desk>, data_dir: &Path) -> Self {
        ControlServer { desk, info: info_file(data_dir), address: door::address(data_dir), task: Mutex::default() }
    }

    pub async fn start(&self) -> Result<()> {
        if lock(&self.task).is_some() {
            return Ok(());
        }
        let mut door = door::open(&self.address).await?;
        let token = token(24);
        write_private(&self.info, &json!({ "address": self.address, "token": token }))?;
        let desk = self.desk.clone();
        *lock(&self.task) = Some(tokio::spawn(async move {
            let mut open = JoinSet::new();
            loop {
                while open.try_join_next().is_some() {}
                match door.next().await {
                    Ok(stream) => drop(open.spawn(serve(stream, token.clone(), desk.clone()))),
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        }));
        Ok(())
    }

    pub async fn stop(&self) {
        let task = lock(&self.task).take();
        if let Some(t) = task {
            t.abort();
            let _ = t.await;
            door::close(&self.address);
            let _ = std::fs::remove_file(&self.info);
        }
    }
}
