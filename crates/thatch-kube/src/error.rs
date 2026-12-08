// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! An error with the kind `connect()` reports (docs/bridge.md):
//! `unreachable`, `unauthorized`, `exec` or `config`. A request that fails
//! with one becomes a `502` whose body is a `Status` with the reason
//! `ThatchConnect`.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ErrorKind {
    /// The server, or its proxy, cannot be reached, or did not answer.
    Unreachable,
    /// The server does not accept the credentials.
    Unauthorized,
    /// The exec plugin is not found, fails, or prints no credential.
    Exec,
    /// The kubeconfig is incomplete or names a file that cannot be read.
    Config,
}

#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }
    pub fn config(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Config, message)
    }
    pub fn exec(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Exec, message)
    }
    pub fn unreachable(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Unreachable, message)
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// The text of a `Status`, as an API server sends it, for an answer that
/// Thatch makes itself: `code` 502 with the reason `ThatchConnect` when
/// the server cannot be reached, 400 for a path the window may not ask.
pub fn status_json(code: u16, reason: &str, message: &str) -> String {
    serde_json::json!({
        "kind": "Status",
        "apiVersion": "v1",
        "metadata": {},
        "status": "Failure",
        "message": message,
        "reason": reason,
        "code": code,
    })
    .to_string()
}

/// The reason of a `Status` for a request that never reached the server.
pub const REASON_CONNECT: &str = "ThatchConnect";

/// error_chain joins an error and its sources, which hyper and rustls
/// nest deeply: "client error (Connect): tcp connect error: Connection
/// refused (os error 111)".
pub fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut out = e.to_string();
    let mut cur = e.source();
    while let Some(s) = cur {
        let t = s.to_string();
        if !out.contains(&t) {
            out.push_str(": ");
            out.push_str(&t);
        }
        cur = s.source();
    }
    out
}
