//! The small web server behind webhooks and remote access.

use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use getrandom::fill;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use nayaka_data::util::Result;
use serde_json::Value;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};

pub type Request = hyper::Request<Body>;
pub type Reply = hyper::Response<Full<Bytes>>;

const HEADER_WAIT: Duration = Duration::from_secs(10);
const BODY_WAIT: Duration = Duration::from_secs(15);

/// Compares secrets without telling by the time how much is right.
pub fn same(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

/// Random bytes as hex.
pub fn token(bytes: usize) -> String {
    let mut all = vec![0u8; bytes];
    fill(&mut all).expect("the system gives random numbers");
    hex(&all)
}

pub fn hex(all: &[u8]) -> String {
    all.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn header<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.headers().get(name)?.to_str().ok()
}

#[derive(Debug, PartialEq)]
pub enum Body {
    Whole(Vec<u8>),
    TooLarge,
    Broken,
}

/// Reads at most `max` bytes. Of a larger body a bit more is read and dropped, so the sender gets to see the answer.
async fn read_body(mut from: Incoming, max: usize) -> Body {
    let work = async {
        let (mut out, mut size) = (vec![], 0);
        while let Some(frame) = from.frame().await {
            let Ok(frame) = frame else { return Body::Broken };
            let Some(data) = frame.data_ref() else { continue };
            size += data.len();
            if size > max * 8 {
                break;
            }
            if size <= max {
                out.extend_from_slice(data);
            }
        }
        if size > max { Body::TooLarge } else { Body::Whole(out) }
    };
    tokio::time::timeout(BODY_WAIT, work).await.unwrap_or(Body::Broken)
}

pub fn reply(status: u16, headers: &[(&str, &str)], body: impl Into<Bytes>) -> Reply {
    let mut r = hyper::Response::builder().status(status);
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    r.body(Full::new(body.into())).expect("fixed headers")
}

pub fn json(status: u16, headers: &[(&str, &str)], v: Value) -> Reply {
    let all = [&[("content-type", "application/json; charset=utf-8")], headers].concat();
    reply(status, &all, v.to_string())
}

/// A running server. It stops with its open connections when this is dropped.
pub struct Server(JoinHandle<()>);

impl Server {
    pub async fn stop(mut self) {
        self.0.abort();
        // The port is free only after this.
        let _ = (&mut self.0).await;
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// `public`: reachable from other computers. A body has at most `max` bytes. It is read before the answer, also for a
/// request that is refused: closing with unread data breaks the connection, and the sender would not see why.
pub async fn serve<F, A>(port: u16, public: bool, max: usize, answer: F) -> Result<Server>
where
    F: Fn(Request, IpAddr) -> A + Send + Sync + 'static,
    A: Future<Output = Reply> + Send + 'static,
{
    let host = if public { "0.0.0.0" } else { "127.0.0.1" };
    let listener = TcpListener::bind((host, port)).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => format!("Port {port} is used by another program. Pick another port."),
        _ => e.to_string(),
    })?;
    let answer = Arc::new(answer);
    Ok(Server(tokio::spawn(async move {
        let mut open = JoinSet::new();
        loop {
            while open.try_join_next().is_some() {}
            let Ok((stream, from)) = listener.accept().await else {
                // Too many open files, for example: try again a little later.
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let answer = answer.clone();
            open.spawn(async move {
                let service = service_fn(move |req: hyper::Request<Incoming>| {
                    let answer = answer.clone();
                    async move {
                        let (head, body) = req.into_parts();
                        let body = read_body(body, max).await;
                        Ok::<_, Infallible>(answer(Request::from_parts(head, body), from.ip()).await)
                    }
                });
                let _ = http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(HEADER_WAIT).serve_connection(TokioIo::new(stream), service).await;
            });
        }
    })))
}
