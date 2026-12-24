//! Agent programs and the Agent Client Protocol: JSON-RPC 2.0, one message per line, over stdin and stdout.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nayaka_data::registry::Env;
use nayaka_data::util::{cut16, lock, squeeze, text, trim};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, watch};

pub const PROTOCOL_VERSION: u64 = 1;
/// JSON-RPC code that ACP uses for "log in first".
pub const AUTH_REQUIRED: i64 = -32000;
pub const INTERNAL_ERROR: i64 = -32603;

/// How to run an agent program. The environment is complete, nothing is added from the app.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Launch {
    pub command: String,
    pub args: Vec<String>,
    pub env: Env,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RpcError {
    /// The agent answered with an error.
    Remote { code: i64, message: String, data: Value },
    /// No answer: the connection or the program is gone.
    Lost(String),
}

impl RpcError {
    pub fn is_auth(&self) -> bool {
        matches!(self, RpcError::Remote { code: AUTH_REQUIRED, .. })
    }

    /// Text for the user. Agents often only write "Internal error" and put the real reason in `data`.
    pub fn text(&self) -> String {
        let (message, data) = match self {
            RpcError::Lost(m) => return m.clone(),
            RpcError::Remote { message, data, .. } => (message, data),
        };
        let own = match message.get(..14) {
            Some(start) if start.eq_ignore_ascii_case("Internal error") && (message.len() == 14 || message[14..].starts_with(':')) => trim(message[14..].trim_start_matches(':')),
            _ => trim(message),
        };
        let extra = [&data["message"], &data["details"], &data["additionalDetails"], data].into_iter().filter_map(Value::as_str).map(trim).find(|x| !x.is_empty());
        let mut out = match (own, extra) {
            ("", Some(e)) => e.to_owned(),
            ("", None) => match text(data, "errorKind") {
                Some(kind) => format!("{message} ({})", kind.replace('_', " ")),
                None => message.clone(),
            },
            (own, Some(e)) if !own.contains(e) => format!("{own} ({e})"),
            (own, _) => own.to_owned(),
        };
        // A message that already names the time gets no second one.
        let mentions = squeeze(&out.to_lowercase(), " ").split(|c: char| !c.is_alphanumeric()).any(|w| w.starts_with("reset"));
        if let Some(at) = data["rateLimit"]["resetsAt"].as_f64().filter(|_| !mentions)
            && let Some(at) = chrono::DateTime::from_timestamp(at as i64, 0)
        {
            let at = at.with_timezone(&chrono::Local).format("%-d %b %Y, %H:%M").to_string().replace(" Sep ", " Sept ");
            out.push_str(&format!(" (available again {at})"));
        }
        let short = cut16(&out, 600);
        if short.len() < out.len() { format!("{short}…") } else { out }
    }
}

/// What the agent sends on its own.
pub enum Incoming {
    Notification { method: String, params: Value },
    /// Must be answered with [`Conn::answer`].
    Request { id: Value, method: String, params: Value },
}

pub type Answer = Result<Value, RpcError>;
/// Runs with the answer before the next message of the agent is handled, so an update that follows it is not missed.
type Then = Box<dyn FnOnce(&Answer) + Send>;

#[derive(Default)]
struct Waiting {
    next: u64,
    all: HashMap<u64, (oneshot::Sender<Answer>, Option<Then>)>,
    closed: bool,
}

pub struct Conn {
    /// None after closing; the writer then lets go of stdin.
    out: Mutex<Option<mpsc::UnboundedSender<String>>>,
    waiting: Mutex<Waiting>,
}

const CLOSED: &str = "ACP connection closed";

impl Conn {
    pub fn open(stdin: ChildStdin, stdout: ChildStdout, incoming: impl Fn(&Arc<Conn>, Incoming) + Send + 'static) -> Arc<Conn> {
        let (tx, rx) = mpsc::unbounded_channel();
        let conn = Arc::new(Conn { out: Mutex::new(Some(tx)), waiting: Mutex::default() });
        tokio::spawn(write_lines(stdin, rx));
        let me = conn.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).split(b'\n');
            while let Ok(Some(line)) = lines.next_segment().await {
                // A line that is not JSON is output of some other program; the agent goes on.
                if let Ok(msg) = serde_json::from_slice::<Value>(&line) {
                    me.receive(msg, &incoming);
                }
                if me.is_closed() {
                    break;
                }
            }
            me.close();
        });
        conn
    }

    fn receive(self: &Arc<Self>, mut msg: Value, incoming: &impl Fn(&Arc<Conn>, Incoming)) {
        let id = msg.get("id").cloned().filter(|i| !i.is_null());
        let method = text(&msg, "method").map(str::to_owned);
        let params = msg.get_mut("params").map(Value::take).unwrap_or_default();
        match (method, id) {
            (Some(method), Some(id)) => incoming(self, Incoming::Request { id, method, params }),
            (Some(method), None) => incoming(self, Incoming::Notification { method, params }),
            (None, Some(id)) => {
                let Some((tx, then)) = id.as_u64().and_then(|id| lock(&self.waiting).all.remove(&id)) else { return };
                let answer = match msg.get_mut("error").map(Value::take) {
                    Some(mut e) => Err(RpcError::Remote {
                        code: e["code"].as_i64().unwrap_or(INTERNAL_ERROR),
                        message: text(&e, "message").unwrap_or("Internal error").into(),
                        data: e.get_mut("data").map(Value::take).unwrap_or_default(),
                    }),
                    None => Ok(msg.get_mut("result").map(Value::take).unwrap_or_default()),
                };
                if let Some(then) = then {
                    then(&answer);
                }
                let _ = tx.send(answer);
            }
            (None, None) => {}
        }
    }

    fn send(&self, msg: Value) -> bool {
        lock(&self.out).as_ref().is_some_and(|tx| tx.send(format!("{msg}\n")).is_ok())
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    pub fn answer(&self, id: &Value, result: Value) {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }

    pub fn refuse(&self, id: &Value, code: i64, message: &str) {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }));
    }

    pub async fn request(&self, method: &str, params: Value) -> Answer {
        self.request_then(method, params, None).await
    }

    pub async fn request_then(&self, method: &str, params: Value, then: Option<Then>) -> Answer {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut w = lock(&self.waiting);
            if w.closed {
                return Err(RpcError::Lost(CLOSED.into()));
            }
            w.next += 1;
            let id = w.next;
            w.all.insert(id, (tx, then));
            id
        };
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        rx.await.unwrap_or_else(|_| Err(RpcError::Lost(CLOSED.into())))
    }

    pub fn is_closed(&self) -> bool {
        lock(&self.waiting).closed
    }

    /// Every request that still waits fails.
    pub fn close(&self) {
        lock(&self.out).take();
        let mut w = lock(&self.waiting);
        w.closed = true;
        w.all.clear();
    }
}

async fn write_lines(mut stdin: ChildStdin, mut rx: mpsc::UnboundedReceiver<String>) {
    while let Some(line) = rx.recv().await {
        if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
            break;
        }
    }
}

/// How a program ended.
#[derive(Debug, Clone, PartialEq)]
pub struct Exit {
    /// "code 1" or "signal SIGKILL"; None after a normal end.
    pub crash: Option<String>,
}

/// A running agent program with everything it starts.
pub struct Process {
    pid: u32,
    exit: watch::Receiver<Option<Exit>>,
}

/// How long programs get to stop on their own after SIGTERM.
#[cfg(unix)]
const GRACE: Duration = Duration::from_secs(3);

impl Process {
    pub fn spawn(launch: &Launch, cwd: &Path) -> std::io::Result<(Process, ChildStdin, ChildStdout, ChildStderr)> {
        let mut cmd = Command::new(&launch.command);
        cmd.args(&launch.args).current_dir(cwd).env_clear().envs(&launch.env);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // Its own process group, so the programs of the agent stop with it.
        #[cfg(unix)]
        cmd.process_group(0);
        nayaka_git::exec::hide_window(&mut cmd);
        let mut child = cmd.spawn()?;
        let pid = child.id().unwrap_or_default();
        let missing = || std::io::Error::other("no pipe");
        let (stdin, stdout, stderr) =
            (child.stdin.take().ok_or_else(missing)?, child.stdout.take().ok_or_else(missing)?, child.stderr.take().ok_or_else(missing)?);
        let (tx, exit) = watch::channel(None);
        tokio::spawn(async move {
            let crash = child.wait().await.map_or(Some("code unknown".into()), |s| crash_of(&s));
            // An agent that ended by itself can leave programs behind.
            // shortcut: on Windows those keep running, use a job object when that is reported.
            #[cfg(unix)]
            stop_group(pid, libc::SIGTERM);
            let _ = tx.send(Some(Exit { crash }));
        });
        Ok((Process { pid, exit }, stdin, stdout, stderr))
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn exited(&self) -> Option<Exit> {
        self.exit.borrow().clone()
    }

    pub async fn wait(&self) -> Exit {
        let mut rx = self.exit.clone();
        rx.wait_for(Option::is_some).await.ok().and_then(|e| e.clone()).unwrap_or(Exit { crash: None })
    }

    pub fn stop(&self) {
        if self.exited().is_none() {
            #[cfg(windows)]
            stop_tree(self.pid);
            #[cfg(not(windows))]
            stop_group(self.pid, libc::SIGTERM);
        }
    }

    /// After [`Process::stop`]: waits until everything the agent started is gone, and kills what is left after `limit`.
    pub async fn finish(&self, limit: Duration) {
        let _ = tokio::time::timeout(limit, async {
            self.wait().await;
            #[cfg(unix)]
            while signal(self.pid, 0) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        #[cfg(unix)]
        signal(self.pid, libc::SIGKILL);
    }
}

#[cfg(unix)]
fn crash_of(s: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let name = |n: i32| match n {
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGHUP => "SIGHUP".into(),
        n => n.to_string(),
    };
    s.signal().map(|n| format!("signal {}", name(n))).or_else(|| s.code().filter(|c| *c != 0).map(|c| format!("code {c}")))
}
#[cfg(not(unix))]
fn crash_of(s: &std::process::ExitStatus) -> Option<String> {
    s.code().filter(|c| *c != 0).map(|c| format!("code {c}"))
}

/// Signals a whole process group. False when nothing is left of it.
#[cfg(unix)]
fn signal(pid: u32, sig: i32) -> bool {
    // 0 and 1 would reach this app or every program of the user.
    pid > 1 && unsafe { libc::kill(-(pid as i32), sig) } == 0
}

/// Asks the group to stop, and kills what is still there after [`GRACE`].
#[cfg(unix)]
pub(crate) fn stop_group(pid: u32, sig: i32) {
    if signal(pid, sig) {
        std::thread::spawn(move || {
            let end = std::time::Instant::now() + GRACE;
            while std::time::Instant::now() < end {
                std::thread::sleep(Duration::from_millis(50));
                if !signal(pid, 0) {
                    return;
                }
            }
            signal(pid, libc::SIGKILL);
        });
    }
}
#[cfg(windows)]
fn stop_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("taskkill");
    let _ = cmd.args(["/pid", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// Passes on what an agent writes to stderr.
pub async fn read_log(mut stderr: ChildStderr, log: impl Fn(&str)) {
    let mut buf = [0u8; 8192];
    while let Ok(n @ 1..) = stderr.read(&mut buf).await {
        let chunk = String::from_utf8_lossy(&buf[..n]);
        let t = trim(&chunk);
        if !t.is_empty() {
            log(cut16(t, 4000));
        }
    }
}
