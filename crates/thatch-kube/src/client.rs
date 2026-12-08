// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A client for one context. It makes the window's requests to the
//! context's API server with kube-rs, the TLS and the credentials of its
//! kubeconfig, through a proxy when there is one.
//!
//! The kube-rs `Config` is built here rather than by kube-rs from the
//! kubeconfig: an exec plugin's credential is filled in, so that kube-rs
//! does not run the plugin itself (Thatch's runner does, see `exec`), and
//! the proxy comes from the login shell's environment.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use http_body_util::BodyExt;
use rustls::pki_types::CertificateDer;
use rustls::pki_types::pem::PemObject;
use serde::Serialize;
use tokio_util::sync::CancellationToken;

use crate::env::Env;
use crate::error::{Error, ErrorKind, REASON_CONNECT, Result, error_chain};
use crate::exec::{self, Credential, ExecCache, ExecSink};
use crate::kubeconfig::ResolvedContext;
use crate::request::{KubeRequest, KubeResponse, Outgoing, StreamEvent, Utf8Stream};

/// How long a server may take to answer a request's headers.
pub const RESPONSE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a whole response may take to arrive (not a stream's).
pub const BODY_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// What `connect()` returns (docs/bridge.md).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ConnectResult {
    Ok {
        ok: bool,
        server: String,
        version: Option<String>,
        user: UserInfo,
        namespace: String,
    },
    Failed {
        ok: bool,
        error: String,
        kind: ErrorKind,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UserInfo {
    pub username: Option<String>,
    pub groups: Vec<String>,
}

/// Endpoint is where a context's cluster is and how it is verified: its
/// server, its certificate authority (base64 PEM) and whether TLS is
/// verified at all. It holds nothing of the user: no token, no client
/// certificate or key, no exec configuration (ADR 0002: the window holds
/// no credential; the CA is public). A flow's kubeconfig for a service
/// account is made of it (ADR 0011).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub server: String,
    pub ca_data: Option<String>,
    pub insecure: bool,
}

/// endpoint_of is a cluster entry's endpoint: its certificate-authority-
/// data, or the file certificate-authority, read with `read` and encoded.
pub fn endpoint_of(cluster: &kube::config::Cluster, read: impl Fn(&str) -> std::io::Result<Vec<u8>>) -> Result<Endpoint> {
    let server = cluster.server.clone().unwrap_or_default();
    let ca_data = if let Some(d) = cluster.certificate_authority_data.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(d.to_string())
    } else if let Some(f) = cluster.certificate_authority.as_deref().filter(|f| !f.is_empty()) {
        let bytes = read(f).map_err(|e| Error::config(format!("cannot read the certificate authority {f}: {e}")))?;
        Some(B64.encode(bytes))
    } else {
        None
    };
    Ok(Endpoint { server, ca_data, insecure: cluster.insecure_skip_tls_verify == Some(true) })
}

impl ConnectResult {
    fn failed(e: Error) -> Self {
        ConnectResult::Failed { ok: false, error: e.message, kind: e.kind }
    }
}

struct Built {
    cred: Option<Arc<Credential>>,
    client: kube::Client,
}

/// The client of one context.
pub struct ContextClient {
    ctx: ResolvedContext,
    fingerprint: String,
    env: Arc<Env>,
    cache: Arc<ExecCache>,
    built: tokio::sync::Mutex<Option<Built>>,
}

fn pem_certs(bytes: &[u8], what: &str) -> Result<Vec<Vec<u8>>> {
    let certs: Vec<Vec<u8>> = CertificateDer::pem_slice_iter(bytes).filter_map(|c| c.ok()).map(|c| c.to_vec()).collect();
    if certs.is_empty() {
        return Err(Error::config(format!("the {what} holds no PEM certificate")));
    }
    Ok(certs)
}

fn map_send_error(server: &str, e: &kube::Error) -> Error {
    match e {
        kube::Error::Auth(a) => Error::config(format!("cannot authenticate to {server}: {}", error_chain(a))),
        other => Error::unreachable(format!("cannot reach {server}: {}", error_chain(other))),
    }
}

impl ContextClient {
    pub fn new(ctx: ResolvedContext, env: Arc<Env>, cache: Arc<ExecCache>) -> Self {
        let fingerprint = ctx.fingerprint();
        Self { ctx, fingerprint, env, cache, built: tokio::sync::Mutex::new(None) }
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn context(&self) -> &ResolvedContext {
        &self.ctx
    }

    pub fn server(&self) -> String {
        self.ctx.cluster.as_ref().and_then(|c| c.server.clone()).unwrap_or_default()
    }

    /// endpoint is the context's cluster's endpoint (endpoint_of).
    pub async fn endpoint(&self) -> Result<Endpoint> {
        let cluster = self.cluster()?.clone();
        tokio::task::spawn_blocking(move || endpoint_of(&cluster, |f| std::fs::read(f)))
            .await
            .map_err(|e| Error::config(e.to_string()))?
    }

    fn cluster(&self) -> Result<&kube::config::Cluster> {
        self.ctx.cluster.as_ref().ok_or_else(|| {
            Error::config(format!(
                "the cluster {} of the context {} is not in its kubeconfig",
                if self.ctx.cluster_name.is_empty() { "(none)" } else { &self.ctx.cluster_name },
                self.ctx.name
            ))
        })
    }

    /// uses_exec says whether the context's user gets its credential from
    /// an exec plugin: one is configured, and no token is given besides.
    fn uses_exec(&self) -> bool {
        self.ctx.user.as_ref().is_some_and(|u| u.exec.is_some() && u.token.is_none() && u.token_file.is_none())
    }

    /// exec_key identifies a plugin's credential: the same plugin, run the
    /// same way for the same cluster, gives the same credential.
    fn exec_key(&self) -> String {
        let user = self.ctx.user.as_ref().and_then(|u| u.exec.as_ref());
        let provide = user.is_some_and(|e| e.provide_cluster_info);
        serde_json::to_string(&(&self.ctx.runner, user, if provide { self.ctx.cluster.as_ref() } else { None })).unwrap_or_default()
    }

    async fn run_plugin(&self, sink: ExecSink) -> Result<Credential> {
        let user = self.ctx.user.as_ref().expect("uses_exec");
        let ex = user.exec.as_ref().expect("uses_exec");
        let cluster = self.ctx.cluster.as_ref();
        let mut ca_data = None;
        if ex.provide_cluster_info
            && let Some(c) = cluster
            && c.certificate_authority_data.as_deref().unwrap_or("").is_empty()
            && let Some(f) = c.certificate_authority.as_deref().filter(|f| !f.is_empty())
        {
            let bytes = tokio::fs::read(f).await.map_err(|e| Error::config(format!("cannot read the certificate authority {f}: {e}")))?;
            ca_data = Some(B64.encode(bytes));
        }
        let info = exec::exec_info(ex, cluster, ca_data.as_deref());
        let cmd = exec::prepare(ex, &self.ctx.runner, &self.env, &info)?;
        let out = exec::run(&cmd, &sink, exec::EXEC_TIMEOUT).await?;
        exec::parse_credential(&out, ex.api_version.as_deref().unwrap_or(exec::DEFAULT_API_VERSION))
    }

    async fn credential(&self, sink: &ExecSink) -> Result<Option<Arc<Credential>>> {
        if !self.uses_exec() {
            return Ok(None);
        }
        let key = self.exec_key();
        self.cache.get(&key, self.run_plugin(sink.clone())).await.map(Some)
    }

    /// config builds kube-rs's `Config` for the context, with `cred` as
    /// its user's credential.
    async fn config(&self, cred: Option<&Credential>) -> Result<kube::Config> {
        let cluster = self.cluster()?;
        let server = cluster.server.clone().filter(|s| !s.is_empty()).ok_or_else(|| Error::config(format!("the cluster {} has no server", self.ctx.cluster_name)))?;
        let uri: http::Uri = server.parse().map_err(|_| Error::config(format!("the server of the cluster {} is not a URL: {server}", self.ctx.cluster_name)))?;
        if !matches!(uri.scheme_str(), Some("https") | Some("http")) {
            return Err(Error::config(format!("the server {server} is not https://")));
        }
        let mut cfg = kube::Config::new(uri.clone());
        cfg.default_namespace = self.ctx.namespace.clone().unwrap_or_else(|| "default".into());
        if let Some(data) = cluster.certificate_authority_data.as_deref().filter(|d| !d.is_empty()) {
            let pem = B64.decode(data.trim()).map_err(|e| Error::config(format!("the certificate-authority-data of the cluster {} is not base64: {e}", self.ctx.cluster_name)))?;
            cfg.root_cert = Some(pem_certs(&pem, "certificate-authority-data")?);
        } else if let Some(f) = cluster.certificate_authority.as_deref().filter(|f| !f.is_empty()) {
            let pem = tokio::fs::read(f).await.map_err(|e| Error::config(format!("cannot read the certificate authority {f}: {e}")))?;
            cfg.root_cert = Some(pem_certs(&pem, &format!("certificate authority {f}"))?);
        }
        cfg.accept_invalid_certs = cluster.insecure_skip_tls_verify == Some(true);
        cfg.tls_server_name = cluster.tls_server_name.clone().filter(|n| !n.is_empty());
        cfg.disable_compression = cluster.disable_compression == Some(true);
        cfg.proxy_url = crate::proxy::choose_proxy(&uri, cluster.proxy_url.as_deref(), &self.env)?;
        // The window retries as it sees fit; a watch is not repeated behind
        // its back.
        cfg.default_retry = false;

        let mut auth = self.ctx.user.clone().unwrap_or_default();
        if let Some(p) = &auth.auth_provider {
            return Err(Error::config(format!(
                "the user {} signs in with the auth provider {}, which is not supported; an exec plugin is (kubelogin, gke-gcloud-auth-plugin)",
                self.ctx.user_name, p.name
            )));
        }
        auth.exec = None;
        if let Some(c) = cred {
            if let Some(t) = &c.token {
                auth.token = Some(t.clone().into());
            }
            if let (Some(cert), Some(key)) = (&c.cert_pem, &c.key_pem) {
                auth.client_certificate = None;
                auth.client_key = None;
                auth.client_certificate_data = Some(B64.encode(cert));
                auth.client_key_data = Some(B64.encode(key).into());
            }
        }
        cfg.auth_info = auth;
        Ok(cfg)
    }

    async fn client_for(&self, cred: &Option<Arc<Credential>>) -> Result<kube::Client> {
        let mut built = self.built.lock().await;
        if let Some(b) = built.as_ref() {
            let same = match (&b.cred, cred) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            };
            if same {
                return Ok(b.client.clone());
            }
        }
        let cfg = self.config(cred.as_deref()).await?;
        let client = kube::Client::try_from(cfg).map_err(|e| Error::config(format!("cannot make a client for {}: {}", self.server(), error_chain(&e))))?;
        *built = Some(Built { cred: cred.clone(), client: client.clone() });
        Ok(client)
    }

    /// send sends a request. With an exec plugin, a 401 runs the plugin
    /// again and repeats the request once.
    pub async fn send(&self, out: &Outgoing, sink: &ExecSink) -> Result<http::Response<kube::client::Body>> {
        let server = self.server();
        let mut retried = false;
        loop {
            let cred = self.credential(sink).await?;
            let client = self.client_for(&cred).await?;
            let req = out.build().map_err(|e| Error::config(format!("cannot build the request: {e}")))?;
            let res = tokio::time::timeout(RESPONSE_TIMEOUT, client.send(req))
                .await
                .map_err(|_| Error::unreachable(format!("{server} did not answer within {} s", RESPONSE_TIMEOUT.as_secs())))?
                .map_err(|e| map_send_error(&server, &e))?;
            if res.status() == http::StatusCode::UNAUTHORIZED
                && !retried
                && let Some(c) = &cred
            {
                self.cache.invalidate(&self.exec_key(), c).await;
                retried = true;
                continue;
            }
            return Ok(res);
        }
    }

    /// read sends a request and reads its whole body.
    async fn read(&self, out: &Outgoing, sink: &ExecSink) -> Result<(u16, String, Vec<u8>)> {
        let res = self.send(out, sink).await?;
        let status = res.status().as_u16();
        let ct = content_type(&res);
        let body = tokio::time::timeout(BODY_TIMEOUT, res.into_body().collect())
            .await
            .map_err(|_| Error::unreachable(format!("{} did not send its answer within {} s", self.server(), BODY_TIMEOUT.as_secs())))?
            .map_err(|e| Error::unreachable(format!("the answer of {} broke off: {}", self.server(), error_chain(&e))))?;
        Ok((status, ct, body.to_bytes().to_vec()))
    }

    /// request_raw makes one request and gives its status and body, or the
    /// error that kept it from being made (with its kind: an exec plugin
    /// that failed, a server that cannot be reached).
    pub async fn request_raw(&self, req: &KubeRequest, sink: &ExecSink) -> Result<(u16, String)> {
        let out = Outgoing::from_request(req).map_err(|r| Error::config(r.text))?;
        let (status, _, body) = self.read(&out, sink).await?;
        Ok((status, String::from_utf8_lossy(&body).into_owned()))
    }

    /// request makes one request of the window's.
    pub async fn request(&self, req: &KubeRequest, sink: &ExecSink) -> KubeResponse {
        let out = match Outgoing::from_request(req) {
            Ok(o) => o,
            Err(r) => return r,
        };
        match self.read(&out, sink).await {
            Ok((status, content_type, body)) => KubeResponse { status, content_type, text: String::from_utf8_lossy(&body).into_owned() },
            Err(e) => KubeResponse::status(502, REASON_CONNECT, &e.message),
        }
    }

    /// stream makes a request whose body streams, a watch or a log that
    /// follows, and gives it to `emit` as it comes: `start`, the chunks,
    /// and `end`, or `error` when the body breaks off. A request that
    /// cannot be made gives its `Status` as the body of a `400` or `502`,
    /// as the window's fetch transport does. It ends when the server ends
    /// the body, when `cancel` is cancelled, or when `emit` returns false
    /// because no one listens anymore.
    pub async fn stream(&self, req: &KubeRequest, sink: &ExecSink, cancel: &CancellationToken, mut emit: impl FnMut(StreamEvent) -> bool) {
        let answer = |r: KubeResponse, emit: &mut dyn FnMut(StreamEvent) -> bool| {
            let _ = emit(StreamEvent::Start { status: r.status, content_type: r.content_type }) && emit(StreamEvent::Chunk { text: r.text }) && emit(StreamEvent::End);
        };
        let out = match Outgoing::from_request(req) {
            Ok(o) => o,
            Err(r) => return answer(r, &mut emit),
        };
        let res = tokio::select! {
            _ = cancel.cancelled() => { emit(StreamEvent::End); return; }
            r = self.send(&out, sink) => r,
        };
        let res = match res {
            Ok(r) => r,
            Err(e) => return answer(KubeResponse::status(502, REASON_CONNECT, &e.message), &mut emit),
        };
        if !emit(StreamEvent::Start { status: res.status().as_u16(), content_type: content_type(&res) }) {
            return;
        }
        let mut body = res.into_body();
        let mut text = Utf8Stream::default();
        loop {
            let frame = tokio::select! {
                _ = cancel.cancelled() => break,
                f = body.frame() => f,
            };
            match frame {
                None => break,
                Some(Err(e)) => {
                    emit(StreamEvent::Error { message: format!("the stream from {} broke off: {}", self.server(), error_chain(&e)) });
                    return;
                }
                Some(Ok(f)) => {
                    if let Ok(data) = f.into_data() {
                        let t = text.push(&data);
                        if !t.is_empty() && !emit(StreamEvent::Chunk { text: t }) {
                            return;
                        }
                    }
                }
            }
        }
        let t = text.finish();
        if !t.is_empty() && !emit(StreamEvent::Chunk { text: t }) {
            return;
        }
        emit(StreamEvent::End);
    }

    /// connect checks the context as docs/bridge.md says: `/version`, then
    /// who the person is from a `SelfSubjectReview`.
    pub async fn connect(&self, sink: &ExecSink) -> ConnectResult {
        match self.try_connect(sink).await {
            Ok(r) => r,
            Err(e) => ConnectResult::failed(e),
        }
    }

    async fn try_connect(&self, sink: &ExecSink) -> Result<ConnectResult> {
        let server = self.server();
        let who = if self.ctx.user_name.is_empty() { "this context".to_string() } else { self.ctx.user_name.clone() };
        let message = |body: &[u8]| -> String {
            serde_json::from_slice::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_string))
                .unwrap_or_else(|| String::from_utf8_lossy(body).chars().take(300).collect())
        };
        let unauthorized = |body: &[u8]| {
            let m = message(body);
            Error::new(ErrorKind::Unauthorized, format!("{server} does not accept the credentials of {who} (401{})", if m.is_empty() { String::new() } else { format!(": {m}") }))
        };

        let (status, _, body) = self.read(&Outgoing::get("/version"), sink).await?;
        if status == 401 {
            return Err(unauthorized(&body));
        }
        let version = if (200..300).contains(&status) {
            serde_json::from_slice::<serde_json::Value>(&body).ok().and_then(|v| v.get("gitVersion").and_then(|g| g.as_str()).map(str::to_string))
        } else if status == 403 {
            None
        } else {
            let m = message(&body);
            return Err(Error::unreachable(format!("{server} answered /version with {status}{}", if m.is_empty() { String::new() } else { format!(": {m}") })));
        };

        let review = Outgoing {
            method: http::Method::POST,
            uri: "/apis/authentication.k8s.io/v1/selfsubjectreviews".into(),
            accept: Some("application/json".into()),
            content_type: Some("application/json".into()),
            body: Some(br#"{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview"}"#.to_vec()),
        };
        let (status, _, body) = self.read(&review, sink).await?;
        if status == 401 {
            return Err(unauthorized(&body));
        }
        let mut user = UserInfo { username: None, groups: Vec::new() };
        if (200..300).contains(&status)
            && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&body)
            && let Some(ui) = v.pointer("/status/userInfo")
        {
            user.username = ui.get("username").and_then(|u| u.as_str()).map(str::to_string);
            user.groups = ui.get("groups").and_then(|g| g.as_array()).map(|a| a.iter().filter_map(|g| g.as_str().map(str::to_string)).collect()).unwrap_or_default();
        }
        Ok(ConnectResult::Ok { ok: true, server, version, user, namespace: self.ctx.namespace.clone().unwrap_or_else(|| "default".into()) })
    }
}

fn content_type<B>(res: &http::Response<B>) -> String {
    res.headers().get(http::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Os;
    use crate::kubeconfig::{Location, Runner, merge, parse, resolve_paths};

    #[test]
    fn an_endpoint_has_the_server_and_ca_and_nothing_of_the_user() {
        let cluster = |ca_data: Option<&str>, ca_file: Option<&str>, insecure: Option<bool>| kube::config::Cluster {
            server: Some("https://api.example:6443".into()),
            certificate_authority_data: ca_data.map(str::to_string),
            certificate_authority: ca_file.map(str::to_string),
            insecure_skip_tls_verify: insecure,
            ..Default::default()
        };
        let none = |_: &str| -> std::io::Result<Vec<u8>> { Err(std::io::Error::other("no file")) };
        let e = endpoint_of(&cluster(Some(" Q0E= "), Some("/x"), None), none).unwrap();
        assert_eq!(e, Endpoint { server: "https://api.example:6443".into(), ca_data: Some("Q0E=".into()), insecure: false });
        let e = endpoint_of(&cluster(None, Some("/ca.pem"), None), |f| Ok(format!("pem of {f}").into_bytes())).unwrap();
        assert_eq!(e.ca_data.as_deref(), Some(B64.encode("pem of /ca.pem").as_str()));
        let e = endpoint_of(&cluster(None, None, Some(true)), none).unwrap();
        assert_eq!((e.ca_data, e.insecure), (None, true));
        assert!(endpoint_of(&cluster(Some(""), Some("/missing"), None), none).unwrap_err().message.contains("/missing"));
        let json = serde_json::to_value(endpoint_of(&cluster(None, None, None), none).unwrap()).unwrap();
        assert_eq!(json, serde_json::json!({ "server": "https://api.example:6443", "caData": null, "insecure": false }));
    }

    fn ctx(yaml: &str) -> ResolvedContext {
        let mut kc = parse(yaml).unwrap();
        resolve_paths(&mut kc, &Location::Local(None));
        let src = crate::kubeconfig::LoadedSource {
            id: "pasted:x".into(),
            kind: crate::kubeconfig::SourceKind::Pasted,
            path: None,
            label: "x".into(),
            error: None,
            config: Some(kc),
            runner: Runner::Local,
            origin: Default::default(),
        };
        merge(&[src]).contexts.remove(0)
    }

    fn client(yaml: &str) -> ContextClient {
        ContextClient::new(ctx(yaml), Arc::new(Env::new(Os::current())), Arc::new(ExecCache::default()))
    }

    #[tokio::test]
    async fn an_unreachable_server_is_a_502() {
        crate::init_tls();
        let c = client(
            r#"
clusters: [{name: c, cluster: {server: "https://127.0.0.1:9"}}]
users: [{name: u, user: {token: t}}]
contexts: [{name: x, context: {cluster: c, user: u}}]
"#,
        );
        let r = c.request(&KubeRequest { path: "/version".into(), ..Default::default() }, &exec::no_sink()).await;
        assert_eq!(r.status, 502);
        assert!(r.text.contains("ThatchConnect"), "{}", r.text);
        assert!(r.text.contains("cannot reach https://127.0.0.1:9"), "{}", r.text);
        match c.connect(&exec::no_sink()).await {
            ConnectResult::Failed { kind, .. } => assert_eq!(kind, ErrorKind::Unreachable),
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn config_errors_are_reported() {
        crate::init_tls();
        let c = client("contexts: [{name: x, context: {cluster: nope, user: u}}]\n");
        match c.connect(&exec::no_sink()).await {
            ConnectResult::Failed { kind, error, .. } => {
                assert_eq!(kind, ErrorKind::Config);
                assert!(error.contains("nope"), "{error}");
            }
            other => panic!("{other:?}"),
        }
        let c = client(
            r#"
clusters: [{name: c, cluster: {server: "https://k", certificate-authority-data: "bm90IGEgY2VydA=="}}]
users: [{name: u, user: {auth-provider: {name: oidc}}}]
contexts: [{name: x, context: {cluster: c, user: u}}]
"#,
        );
        let r = c.request(&KubeRequest { path: "/version".into(), ..Default::default() }, &exec::no_sink()).await;
        assert_eq!(r.status, 502);
        assert!(r.text.contains("no PEM certificate"), "{}", r.text);
    }

    #[tokio::test]
    async fn an_exec_failure_is_of_the_kind_exec() {
        crate::init_tls();
        let c = client(
            r#"
clusters: [{name: c, cluster: {server: "https://127.0.0.1:9"}}]
users: [{name: u, user: {exec: {apiVersion: client.authentication.k8s.io/v1, command: thatch-no-such-plugin, installHint: "Install it."}}}]
contexts: [{name: x, context: {cluster: c, user: u}}]
"#,
        );
        match c.connect(&exec::no_sink()).await {
            ConnectResult::Failed { kind, error, .. } => {
                assert_eq!(kind, ErrorKind::Exec);
                assert!(error.contains("not found on PATH\nInstall it."), "{error}");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn connect_results_are_shaped_as_the_bridge_says() {
        let ok = ConnectResult::Ok { ok: true, server: "https://k".into(), version: Some("v1.33.1".into()), user: UserInfo { username: Some("m".into()), groups: vec!["g".into()] }, namespace: "default".into() };
        assert_eq!(
            serde_json::to_string(&ok).unwrap(),
            r#"{"ok":true,"server":"https://k","version":"v1.33.1","user":{"username":"m","groups":["g"]},"namespace":"default"}"#
        );
        let f = ConnectResult::failed(Error::exec("x"));
        assert_eq!(serde_json::to_string(&f).unwrap(), r#"{"ok":false,"error":"x","kind":"exec"}"#);
    }
}
