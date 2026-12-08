// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the window asks of its cluster, and what it gets back
//! (docs/bridge.md, "The transport"): a request, its response as text, and
//! the events of a stream.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::error::status_json;

/// A request as the window sends it to `kube_request` and `kube_stream`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KubeRequest {
    #[serde(default)]
    pub method: Option<String>,
    pub path: String,
    #[serde(default)]
    pub query: Option<Query>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub body: Option<String>,
}

/// A query: pairs, as `URLSearchParams` gives them, or an object whose
/// `null`, `''` and `false` values are left out, as `transport.js` does.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Query {
    Pairs(Vec<(String, String)>),
    Map(BTreeMap<String, serde_json::Value>),
}

impl Query {
    fn pairs(&self) -> Vec<(String, String)> {
        match self {
            Query::Pairs(p) => p.clone(),
            Query::Map(m) => m
                .iter()
                .filter_map(|(k, v)| match v {
                    serde_json::Value::Null | serde_json::Value::Bool(false) => None,
                    serde_json::Value::String(s) if s.is_empty() => None,
                    serde_json::Value::String(s) => Some((k.clone(), s.clone())),
                    other => Some((k.clone(), other.to_string())),
                })
                .collect(),
        }
    }
}

/// The response to a request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KubeResponse {
    pub status: u16,
    pub content_type: String,
    pub text: String,
}

impl KubeResponse {
    /// A `Status` that Thatch answers itself.
    pub fn status(code: u16, reason: &str, message: &str) -> Self {
        Self { status: code, content_type: "application/json".into(), text: status_json(code, reason, message) }
    }
}

/// A message of a stream's channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum StreamEvent {
    Start { status: u16, content_type: String },
    Chunk { text: String },
    End,
    Error { message: String },
}

/// The paths the window may ask for: the API, its OpenAPI documents, and
/// the version. Nothing else of the server (`/logs`, `/metrics`, `/debug`)
/// and no proxying to a pod.
const ALLOWED: &[&str] = &["/api", "/apis", "/openapi", "/version"];

/// check_path says why a path is refused, or `None`.
pub fn check_path(path: &str) -> Option<String> {
    let p = path.split_once('?').map_or(path, |(p, _)| p);
    let refuse = |why: &str| Some(format!("the path {path:?} is not allowed: {why}"));
    if !ALLOWED.iter().any(|a| p == *a || p.starts_with(&format!("{a}/"))) {
        return refuse("it must start with /api, /apis, /openapi or /version");
    }
    if path.chars().any(|c| c.is_control() || c == ' ' || c == '\\' || c == '#') {
        return refuse("it holds a character that is not allowed");
    }
    if p.contains("//") || p.split('/').any(|s| s == "." || s == "..") {
        return refuse("it holds an empty, . or .. segment");
    }
    let lower = p.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return refuse("it holds an encoded dot or slash");
    }
    None
}

/// The methods the window may use. The API server decides what is
/// allowed; Thatch only passes these on.
pub fn check_method(m: &str) -> Option<http::Method> {
    match m.to_ascii_uppercase().as_str() {
        "GET" => Some(http::Method::GET),
        "POST" => Some(http::Method::POST),
        "PUT" => Some(http::Method::PUT),
        "PATCH" => Some(http::Method::PATCH),
        "DELETE" => Some(http::Method::DELETE),
        _ => None,
    }
}

/// form_encode encodes as `URLSearchParams` does.
pub fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// A request checked and ready to send.
#[derive(Debug, Clone)]
pub struct Outgoing {
    pub method: http::Method,
    /// The path and its query.
    pub uri: String,
    pub accept: Option<String>,
    pub content_type: Option<String>,
    pub body: Option<Vec<u8>>,
}

impl Outgoing {
    /// from_request checks a window's request, or gives the `400` it gets.
    pub fn from_request(req: &KubeRequest) -> Result<Outgoing, KubeResponse> {
        if let Some(why) = check_path(&req.path) {
            return Err(KubeResponse::status(400, "BadRequest", &why));
        }
        let m = req.method.as_deref().unwrap_or("GET");
        let Some(method) = check_method(m) else {
            return Err(KubeResponse::status(400, "BadRequest", &format!("the method {m} is not allowed")));
        };
        let mut uri = req.path.clone();
        let q: Vec<String> = req.query.as_ref().map(Query::pairs).unwrap_or_default().iter().map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v))).collect();
        if !q.is_empty() {
            uri.push(if uri.contains('?') { '&' } else { '?' });
            uri.push_str(&q.join("&"));
        }
        if uri.parse::<http::Uri>().is_err() {
            return Err(KubeResponse::status(400, "BadRequest", &format!("the path {:?} is not a valid URI", req.path)));
        }
        let header = |name: &str| req.headers.as_ref().and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone()));
        Ok(Outgoing { method, uri, accept: header("accept"), content_type: header("content-type"), body: req.body.clone().map(String::into_bytes) })
    }

    pub fn get(path: &str) -> Outgoing {
        Outgoing { method: http::Method::GET, uri: path.into(), accept: Some("application/json".into()), content_type: None, body: None }
    }

    pub fn build(&self) -> Result<http::Request<kube::client::Body>, http::Error> {
        let mut b = http::Request::builder().method(self.method.clone()).uri(&self.uri);
        if let Some(a) = &self.accept {
            b = b.header(http::header::ACCEPT, a);
        }
        if let Some(c) = &self.content_type {
            b = b.header(http::header::CONTENT_TYPE, c);
        }
        b.body(kube::client::Body::from(self.body.clone().unwrap_or_default()))
    }
}

/// Utf8Stream decodes a body that comes in pieces which may cut a
/// character in two: the cut bytes wait for the next piece.
#[derive(Default)]
pub struct Utf8Stream {
    rest: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.rest.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.rest) {
                Ok(s) => {
                    out.push_str(s);
                    self.rest.clear();
                    return out;
                }
                Err(e) => {
                    let good = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.rest[..good]).expect("valid up to here"));
                    match e.error_len() {
                        // An incomplete character at the end: keep it.
                        None => {
                            self.rest.drain(..good);
                            return out;
                        }
                        Some(n) => {
                            out.push('\u{fffd}');
                            self.rest.drain(..good + n);
                        }
                    }
                }
            }
        }
    }

    /// finish gives what is left when the body ends.
    pub fn finish(&mut self) -> String {
        let s = String::from_utf8_lossy(&self.rest).into_owned();
        self.rest.clear();
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_the_api() {
        for ok in ["/api", "/api/v1/pods", "/apis/apps/v1/deployments?watch=1", "/openapi/v3", "/version", "/api/v1/namespaces/a/pods/b/log?follow=true"] {
            assert_eq!(check_path(ok), None, "{ok}");
        }
        for bad in [
            "/",
            "/healthz",
            "/apifoo",
            "/logs/x",
            "api/v1",
            "/api/../logs",
            "/api/v1/./x",
            "/api//v1",
            "/api/%2e%2e/logs",
            "/api/v1%2Fx",
            "/api/v1 x",
            "/api/v1\\x",
            "/api/v1#x",
        ] {
            assert!(check_path(bad).is_some(), "{bad}");
        }
    }

    #[test]
    fn builds_the_query() {
        let req: KubeRequest = serde_json::from_value(serde_json::json!({
            "path": "/api/v1/pods?limit=5",
            "query": {"labelSelector": "app in (a,b)", "watch": true, "skip": false, "none": null, "empty": ""},
            "headers": {"Accept": "application/json", "Authorization": "Bearer stolen"},
        }))
        .unwrap();
        let o = Outgoing::from_request(&req).unwrap();
        assert_eq!(o.uri, "/api/v1/pods?limit=5&labelSelector=app+in+%28a%2Cb%29&watch=true");
        assert_eq!(o.method, http::Method::GET);
        assert_eq!(o.accept.as_deref(), Some("application/json"));
        let built = o.build().unwrap();
        assert!(built.headers().get("authorization").is_none());

        let req: KubeRequest = serde_json::from_value(serde_json::json!({"path": "/api/v1/pods", "query": [["fieldSelector", "a=b"], ["fieldSelector", "c=d"]]})).unwrap();
        assert_eq!(Outgoing::from_request(&req).unwrap().uri, "/api/v1/pods?fieldSelector=a%3Db&fieldSelector=c%3Dd");

        let req = KubeRequest { path: "/metrics".into(), ..Default::default() };
        let e = Outgoing::from_request(&req).unwrap_err();
        assert_eq!(e.status, 400);
        assert!(e.text.contains("\"kind\":\"Status\""));
        let req = KubeRequest { path: "/api".into(), method: Some("CONNECT".into()), ..Default::default() };
        assert_eq!(Outgoing::from_request(&req).unwrap_err().status, 400);
    }

    #[test]
    fn stream_events_are_shaped_as_the_bridge_says() {
        let s = serde_json::to_string(&StreamEvent::Start { status: 200, content_type: "application/json".into() }).unwrap();
        assert_eq!(s, r#"{"event":"start","status":200,"contentType":"application/json"}"#);
        assert_eq!(serde_json::to_string(&StreamEvent::End).unwrap(), r#"{"event":"end"}"#);
        assert_eq!(serde_json::to_string(&StreamEvent::Chunk { text: "x".into() }).unwrap(), r#"{"event":"chunk","text":"x"}"#);
    }

    #[test]
    fn decodes_characters_cut_in_two() {
        let mut d = Utf8Stream::default();
        let bytes = "aä€😀".as_bytes();
        let mut out = String::new();
        for b in bytes {
            out.push_str(&d.push(&[*b]));
        }
        out.push_str(&d.finish());
        assert_eq!(out, "aä€😀");
        assert_eq!(d.push(b"a\xffb"), "a\u{fffd}b");
    }
}
