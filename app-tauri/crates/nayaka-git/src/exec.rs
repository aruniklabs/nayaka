//! Runs git, gh and glab directly, without a shell, so file names and messages are never read as commands.

use std::ffi::OsStr;
use std::io::ErrorKind;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

/// Larger output is treated as a failure instead of filling the memory.
const MAX_OUTPUT: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct Output {
    /// 127 when the program is not installed, 1 when it was stopped.
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    /// Why the program did not run to its end.
    pub problem: Option<String>,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    fn failed(code: i32, problem: String) -> Self {
        Output { code, problem: Some(problem), ..Default::default() }
    }
}

/// No console window for child programs on Windows.
pub fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    #[cfg(not(windows))]
    let _ = cmd;
}

async fn read_all(from: impl AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    from.take(MAX_OUTPUT + 1).read_to_end(&mut buf).await?;
    if buf.len() as u64 > MAX_OUTPUT {
        return Err(std::io::Error::other("the output is larger than 64 MB"));
    }
    Ok(buf)
}

pub async fn exec<S: AsRef<OsStr>>(program: &str, args: &[S], cwd: &Path, env: &[(&str, &OsStr)], timeout: Option<Duration>) -> Output {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    for (k, v) in env {
        cmd.env(k, v);
    }
    hide_window(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        // A missing working folder gives the same error as a missing program.
        Err(_) if !cwd.is_dir() => return Output::failed(1, format!("ENOENT: no such file or directory, '{}'", cwd.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => return Output::failed(127, format!("{program} was not found")),
        Err(e) => return Output::failed(1, e.to_string()),
    };
    let (out, err) = (child.stdout.take().expect("piped"), child.stderr.take().expect("piped"));
    let work = async {
        let (out, err) = tokio::try_join!(read_all(out), read_all(err))?;
        Ok::<_, std::io::Error>((child.wait().await?, out, err))
    };
    let done = match timeout {
        Some(t) => tokio::time::timeout(t, work).await.unwrap_or_else(|_| Err(std::io::Error::other("it took too long and was stopped"))),
        None => work.await,
    };
    match done {
        Ok((status, out, err)) => Output {
            code: status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out).into_owned(),
            stderr: String::from_utf8_lossy(&err).into_owned(),
            problem: None,
        },
        Err(e) => Output::failed(1, e.to_string()),
    }
}
