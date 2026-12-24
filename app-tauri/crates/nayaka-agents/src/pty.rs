//! A program in a real terminal inside the app: a shell, a login or an installation. The app does not read what it
//! says; the screen goes to the window and the keys go to the program.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use nayaka_data::util::{Result, lock};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::json;

use crate::acp::Launch;
use crate::session::{EventFn, notice};

pub type DataFn = Arc<dyn Fn(&str) + Send + Sync>;

struct Running {
    master: Box<dyn MasterPty + Send>,
    /// A thread writes, so a program that does not read its input holds up nobody.
    input: Sender<Vec<u8>>,
    #[cfg(unix)]
    pid: Option<u32>,
    #[cfg(not(unix))]
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
}

#[derive(Default)]
struct State {
    started: bool,
    closed: bool,
    /// Size of the terminal, for the next step.
    size: (u16, u16),
    running: Option<Running>,
}

pub struct PtySession {
    me: Weak<PtySession>,
    /// Run one after the other, as long as each one succeeds.
    steps: Vec<Launch>,
    cwd: PathBuf,
    on_data: DataFn,
    emit: EventFn,
    st: Mutex<State>,
}

/// A program on Windows ignores Ctrl+C when the one that started it did, and passes that on. Ours must react to it.
#[cfg(windows)]
fn heed_interrupts() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: *const std::ffi::c_void, add: i32) -> i32;
    }
    unsafe { SetConsoleCtrlHandler(std::ptr::null(), 0) };
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols, rows, pixel_width: 0, pixel_height: 0 }
}

/// Reads text in pieces; a letter that is split over two pieces waits for its second half.
fn read_text(mut from: impl Read, on_text: impl Fn(&str)) {
    let (mut buf, mut rest) = ([0u8; 16 * 1024], Vec::new());
    while let Ok(n @ 1..) = from.read(&mut buf) {
        rest.extend_from_slice(&buf[..n]);
        let end = match std::str::from_utf8(&rest) {
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            _ => rest.len(),
        };
        if end > 0 {
            on_text(&String::from_utf8_lossy(&rest[..end]));
            rest.drain(..end);
        }
    }
}

impl PtySession {
    pub fn new(steps: Vec<Launch>, cwd: PathBuf, on_data: DataFn, emit: EventFn) -> Arc<Self> {
        Arc::new_cyclic(|me| PtySession { me: me.clone(), steps, cwd, on_data, emit, st: Mutex::default() })
    }

    pub fn is_running(&self) -> bool {
        let st = lock(&self.st);
        st.running.is_some() && !st.closed
    }

    /// Starts when the window knows the size of the terminal, so no output is lost.
    pub fn resize(&self, cols: u16, rows: u16) {
        {
            let mut st = lock(&self.st);
            st.size = (cols, rows);
            if st.closed {
                return;
            }
            if std::mem::replace(&mut st.started, true) {
                if let Some(r) = &st.running {
                    // The program can have ended just now.
                    let _ = r.master.resize(size(cols, rows));
                }
                return;
            }
        }
        (self.emit)(json!({ "kind": "state", "state": "starting" }));
        if self.run(0) {
            (self.emit)(json!({ "kind": "state", "state": "ready" }));
        }
    }

    fn run(&self, step: usize) -> bool {
        let done = self.spawn(step);
        if let Err(e) = &done {
            lock(&self.st).closed = true;
            (self.emit)(json!({ "kind": "state", "state": "error", "detail": format!("Program can't be run: {e}") }));
        }
        done.is_ok()
    }

    fn spawn(&self, step: usize) -> Result<()> {
        let launch = self.steps.get(step).ok_or("nothing to run")?;
        let mut cmd = CommandBuilder::new(&launch.command);
        cmd.args(&launch.args);
        cmd.cwd(&self.cwd);
        cmd.env_clear();
        for (k, v) in launch.env.iter().filter(|(k, _)| !matches!(k.as_str(), "TERM" | "COLORTERM")) {
            cmd.env(k, v);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        let mut st = lock(&self.st);
        if st.closed {
            return Ok(());
        }
        let pair = native_pty_system().openpty(size(st.size.0, st.size.1)).map_err(|e| format!("{e:#}"))?;
        #[cfg(windows)]
        heed_interrupts();
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("{e:#}"))?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(|e| format!("{e:#}"))?;
        let mut writer = pair.master.take_writer().map_err(|e| format!("{e:#}"))?;
        let (input, keys) = channel::<Vec<u8>>();
        std::thread::spawn(move || {
            for k in keys {
                if writer.write_all(&k).and_then(|()| writer.flush()).is_err() {
                    break;
                }
            }
        });
        st.running = Some(Running {
            master: pair.master,
            input,
            #[cfg(unix)]
            pid: child.process_id(),
            #[cfg(not(unix))]
            killer: child.clone_killer(),
        });
        let (me, on_data) = (self.me.clone(), self.on_data.clone());
        let (read_done, all_read) = channel::<()>();
        std::thread::spawn(move || {
            read_text(reader, |t| {
                if me.upgrade().is_some_and(|s| !lock(&s.st).closed) {
                    on_data(t);
                }
            });
            drop(read_done);
        });
        let me = self.me.clone();
        std::thread::spawn(move || {
            let code = child.wait().map_or(1, |s| s.exit_code());
            // The last output comes before the end. A program left in the background can keep the terminal open.
            let _ = all_read.recv_timeout(Duration::from_millis(300));
            if let Some(s) = me.upgrade() {
                s.ended(step, code);
            }
        });
        Ok(())
    }

    fn ended(&self, step: usize, code: u32) {
        let more = code == 0 && step + 1 < self.steps.len();
        {
            let mut st = lock(&self.st);
            if st.closed {
                return;
            }
            st.running = None;
            st.closed = !more;
        }
        if more {
            self.run(step + 1);
            return;
        }
        (self.emit)(notice(if code == 0 { "info" } else { "error" }, format!("Program finished (exit code {code}).")));
        (self.emit)(json!({ "kind": "state", "state": "closed" }));
    }

    pub fn write(&self, data: &str) {
        if let Some(r) = &lock(&self.st).running {
            let _ = r.input.send(data.into());
        }
    }

    /// Ctrl+C, for the Stop button.
    pub fn interrupt(&self) {
        self.write("\x03");
    }

    /// Stops the program and what it started.
    pub fn close(&self) {
        let running = {
            let mut st = lock(&self.st);
            st.closed = true;
            st.running.take()
        };
        let Some(r) = running else { return };
        #[cfg(unix)]
        if let Some(pid) = r.pid {
            crate::acp::stop_group(pid, libc::SIGHUP);
        }
        #[cfg(not(unix))]
        {
            let mut r = r;
            let _ = r.killer.kill();
        }
    }
}
