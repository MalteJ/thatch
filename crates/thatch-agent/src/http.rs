// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The MCP server's transport: streamable HTTP (MCP specification
//! 2025-06-18, transports), on `127.0.0.1` and a port the system picks,
//! for one session.
//!
//! - Every request needs `Authorization: Bearer <token>`, a random token of
//!   the session's: one for the session's own CLI (given in its
//!   `--mcp-config`), and one, on request, for the person's own Claude Code
//!   ("Use from your terminal"). Revoking one ends what it may do at once.
//! - A request with an `Origin` header is refused, and so is one whose
//!   `Host` is not the loopback address: a web page in a browser cannot
//!   reach the server, nor rebind a name to it.
//! - A POST carries one JSON-RPC message and is answered with JSON
//!   (`application/json`), which the transport allows in place of an event
//!   stream; a notification gets `202 Accepted`. GET (the server's own
//!   stream) and DELETE are `405`: the server sends nothing unasked, and a
//!   session ends with the window's.
//! - A tool call that waits for the person (a proposal) holds its request
//!   open until they answer; the CLI's tool timeout is set above that
//!   (claude.rs).

use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::mcp::{Host, handle};

/// The largest request body: tool arguments, an object to create.
const MAX_BODY: usize = 4 * 1024 * 1024;
pub const PATH: &str = "/mcp";

type Tokens = Arc<Mutex<Vec<(String, String)>>>;

pub struct Server {
    pub port: u16,
    tokens: Tokens,
    cancel: CancellationToken,
}

fn random_token() -> String {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).expect("the system's random numbers");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// same compares in a time that does not depend on where they differ.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Server {
    /// start listens on 127.0.0.1 and a free port.
    pub async fn start(host: Arc<dyn Host>) -> std::io::Result<Server> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let tokens: Tokens = Arc::default();
        let cancel = CancellationToken::new();
        let (t, c) = (tokens.clone(), cancel.clone());
        tokio::spawn(async move {
            loop {
                let stream = tokio::select! {
                    _ = c.cancelled() => break,
                    r = listener.accept() => match r {
                        Ok((s, _)) => s,
                        Err(e) => { tracing::warn!("mcp: accept: {e}"); continue }
                    },
                };
                let (host, tokens, cancel) = (host.clone(), t.clone(), c.clone());
                tokio::spawn(async move {
                    let svc = hyper::service::service_fn(move |req| {
                        let (host, tokens) = (host.clone(), tokens.clone());
                        async move { Ok::<_, Infallible>(serve(req, host.as_ref(), &tokens, port).await) }
                    });
                    let conn = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), svc);
                    tokio::select! {
                        _ = cancel.cancelled() => {}
                        r = conn => if let Err(e) = r { tracing::debug!("mcp: connection: {e}") },
                    }
                });
            }
        });
        Ok(Server { port, tokens, cancel })
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}{PATH}", self.port)
    }

    /// token gives a new token for `via` (`panel` or `terminal`); one given
    /// before for it no longer counts.
    pub fn token(&self, via: &str) -> String {
        let t = random_token();
        let mut g = self.tokens.lock().unwrap();
        g.retain(|(_, v)| v != via);
        g.push((t.clone(), via.into()));
        t
    }

    pub fn revoke(&self, via: &str) {
        self.tokens.lock().unwrap().retain(|(_, v)| v != via);
    }

    pub fn has(&self, via: &str) -> bool {
        self.tokens.lock().unwrap().iter().any(|(_, v)| v == via)
    }

    /// stop closes the server and every connection.
    pub fn stop(&self) {
        self.tokens.lock().unwrap().clear();
        self.cancel.cancel();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}

fn reply(status: StatusCode, body: &str, ct: &str) -> Response<Full<Bytes>> {
    let mut r = Response::new(Full::new(Bytes::from(body.to_string())));
    *r.status_mut() = status;
    if let Ok(v) = ct.parse() {
        r.headers_mut().insert(CONTENT_TYPE, v);
    }
    r
}

fn refuse(status: StatusCode, why: &str) -> Response<Full<Bytes>> {
    reply(status, &serde_json::json!({"error": why}).to_string(), "application/json")
}

async fn serve(req: Request<Incoming>, host: &dyn Host, tokens: &Tokens, port: u16) -> Response<Full<Bytes>> {
    if req.uri().path() != PATH {
        return refuse(StatusCode::NOT_FOUND, "not found");
    }
    if req.headers().contains_key(ORIGIN) {
        return refuse(StatusCode::FORBIDDEN, "requests from web pages are refused");
    }
    let host_ok = req.headers().get(HOST).and_then(|h| h.to_str().ok()).is_some_and(|h| h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}"));
    if !host_ok {
        return refuse(StatusCode::FORBIDDEN, "the Host must be the loopback address");
    }
    let given = req.headers().get(AUTHORIZATION).and_then(|h| h.to_str().ok()).and_then(|h| h.strip_prefix("Bearer ")).unwrap_or("");
    let via = tokens.lock().unwrap().iter().find(|(t, _)| same(t.as_bytes(), given.as_bytes())).map(|(_, v)| v.clone());
    let Some(via) = via else {
        return refuse(StatusCode::UNAUTHORIZED, "a valid bearer token is needed");
    };
    if req.method() != Method::POST {
        let mut r = refuse(StatusCode::METHOD_NOT_ALLOWED, "only POST");
        r.headers_mut().insert(hyper::header::ALLOW, hyper::header::HeaderValue::from_static("POST"));
        return r;
    }
    let body = match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "the body is too large or broken"),
    };
    let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
        let e = serde_json::json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "parse error"}});
        return reply(StatusCode::BAD_REQUEST, &e.to_string(), "application/json");
    };
    // A batch (allowed before 2025-06-18) is answered as one.
    let answer = match &msg {
        Value::Array(all) => {
            let mut out = Vec::new();
            for m in all {
                if let Some(a) = handle(m, host, &via).await {
                    out.push(a);
                }
            }
            (!out.is_empty()).then(|| Value::Array(out))
        }
        m => handle(m, host, &via).await,
    };
    match answer {
        Some(a) => reply(StatusCode::OK, &a.to_string(), "application/json"),
        None => reply(StatusCode::ACCEPTED, "", "application/json"),
    }
}

#[cfg(test)]
pub mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::mcp::tests::Echo;

    /// post sends a raw HTTP/1.1 request, as a client would, and returns
    /// the status and the body.
    pub async fn post(port: u16, headers: &[(&str, &str)], method: &str, body: &str) -> (u16, String) {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut req = format!("{method} {PATH} HTTP/1.1\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
        for (k, v) in headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let status = out.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        let body = out.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
        (status, body)
    }

    #[tokio::test]
    async fn serves_mcp_to_the_holder_of_the_token_only() {
        let echo = Arc::new(Echo::default());
        let s = Server::start(echo.clone()).await.unwrap();
        let token = s.token("panel");
        let host = format!("127.0.0.1:{}", s.port);
        let auth = format!("Bearer {token}");
        let ok_headers = [("Host", host.as_str()), ("Authorization", auth.as_str()), ("Content-Type", "application/json"), ("Accept", "application/json, text/event-stream")];
        let init = r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#;

        let (st, body) = post(s.port, &ok_headers, "POST", init).await;
        assert_eq!(st, 200, "{body}");
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["result"]["serverInfo"]["name"], "thatch");
        let (st, _) = post(s.port, &ok_headers, "POST", r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).await;
        assert_eq!(st, 202);
        let (st, body) = post(s.port, &ok_headers, "POST", r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"x":"a"}}}"#).await;
        assert_eq!(st, 200);
        assert!(body.contains("echo a"));
        assert_eq!(post(s.port, &ok_headers, "GET", "").await.0, 405);
        assert_eq!(post(s.port, &ok_headers, "POST", "{nope").await.0, 400);

        // Without the token, with another, from a web page, or by another name.
        assert_eq!(post(s.port, &[("Host", host.as_str())], "POST", init).await.0, 401);
        assert_eq!(post(s.port, &[("Host", host.as_str()), ("Authorization", "Bearer wrong")], "POST", init).await.0, 401);
        assert_eq!(post(s.port, &[("Host", host.as_str()), ("Authorization", auth.as_str()), ("Origin", "https://evil.example")], "POST", init).await.0, 403);
        assert_eq!(post(s.port, &[("Host", "evil.example"), ("Authorization", auth.as_str())], "POST", init).await.0, 403);

        // A terminal's token is told apart, and revoked.
        let t2 = s.token("terminal");
        let auth2 = format!("Bearer {t2}");
        let h2 = [("Host", host.as_str()), ("Authorization", auth2.as_str())];
        assert_eq!(post(s.port, &h2, "POST", r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{}}}"#).await.0, 200);
        assert_eq!(echo.calls.lock().unwrap().last().unwrap().2, "terminal");
        s.revoke("terminal");
        assert_eq!(post(s.port, &h2, "POST", init).await.0, 401);
        assert_eq!(post(s.port, &ok_headers, "POST", init).await.0, 200, "the panel's still counts");

        s.stop();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", s.port)).await.is_err(), "stopped");
    }
}
