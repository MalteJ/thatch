// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Exec credential plugins, run as kubectl runs them (ADR 0003).
//!
//! Thatch runs them itself rather than letting kube-rs do it, so that:
//! - they get the login shell's environment, with the kubeconfig's `env`
//!   over it, and are found on its `PATH` (with `PATHEXT` on Windows);
//! - a WSL distribution's plugins run in the distribution;
//! - each line they write to stderr (a device code, a URL to open) reaches
//!   the window that waits for them;
//! - their credential is cached until it expires or the API server answers
//!   401, and shared by the windows of contexts with the same user;
//! - they are given five minutes, the time to sign in in a browser.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kube::config::{Cluster, ExecConfig, ExecInteractiveMode};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::env::{Env, find_on_path, is_executable};
use crate::error::{Error, Result};
use crate::kubeconfig::Runner;
use crate::wsl;

pub const EXEC_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Where an exec plugin's stderr goes, line by line.
pub type ExecSink = Arc<dyn Fn(&str) + Send + Sync>;

/// A sink that drops what it is given.
pub fn no_sink() -> ExecSink {
    Arc::new(|_| {})
}

pub const DEFAULT_API_VERSION: &str = "client.authentication.k8s.io/v1beta1";

/// The exec extension a cluster may carry for its plugin, given to it as
/// `spec.cluster.config`.
const EXEC_EXTENSION: &str = "client.authentication.k8s.io/exec";

/// exec_info is `KUBERNETES_EXEC_INFO` as client-go sets it. `cluster` is
/// given when the plugin asks for it with `provideClusterInfo`; its CA is
/// `ca_data` (base64), read from the cluster's file when it has one.
/// `interactive` is false: Thatch gives plugins no terminal.
pub fn exec_info(exec: &ExecConfig, cluster: Option<&Cluster>, ca_data: Option<&str>) -> String {
    let mut spec = serde_json::json!({ "interactive": false });
    if exec.provide_cluster_info
        && let Some(c) = cluster
    {
        let mut cl = serde_json::Map::new();
        cl.insert("server".into(), c.server.clone().unwrap_or_default().into());
        if let Some(n) = c.tls_server_name.as_ref().filter(|n| !n.is_empty()) {
            cl.insert("tls-server-name".into(), n.clone().into());
        }
        if c.insecure_skip_tls_verify == Some(true) {
            cl.insert("insecure-skip-tls-verify".into(), true.into());
        }
        if let Some(ca) = ca_data.map(str::to_string).or_else(|| c.certificate_authority_data.clone()).filter(|s| !s.is_empty()) {
            cl.insert("certificate-authority-data".into(), ca.into());
        }
        if let Some(p) = c.proxy_url.as_ref().filter(|p| !p.is_empty()) {
            cl.insert("proxy-url".into(), p.clone().into());
        }
        if c.disable_compression == Some(true) {
            cl.insert("disable-compression".into(), true.into());
        }
        if let Some(ext) = c.extensions.iter().flatten().find(|e| e.name == EXEC_EXTENSION) {
            cl.insert("config".into(), ext.extension.clone());
        }
        spec["cluster"] = serde_json::Value::Object(cl);
    }
    serde_json::json!({
        "kind": "ExecCredential",
        "apiVersion": exec.api_version.as_deref().unwrap_or(DEFAULT_API_VERSION),
        "spec": spec,
    })
    .to_string()
}

/// A credential an exec plugin printed.
#[derive(Clone, PartialEq, Eq)]
pub struct Credential {
    pub token: Option<String>,
    /// The client certificate and its key, PEM.
    pub cert_pem: Option<String>,
    pub key_pem: Option<String>,
    pub expires_at: Option<jiff::Timestamp>,
}

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credential")
            .field("token", &self.token.as_ref().map(|_| "…"))
            .field("cert", &self.cert_pem.as_ref().map(|_| "…"))
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecCredentialDoc {
    kind: Option<String>,
    api_version: Option<String>,
    status: Option<ExecCredentialStatus>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ExecCredentialStatus {
    token: Option<String>,
    client_certificate_data: Option<String>,
    client_key_data: Option<String>,
    expiration_timestamp: Option<String>,
}

/// parse_credential reads the `ExecCredential` a plugin prints.
pub fn parse_credential(stdout: &[u8], api_version: &str) -> Result<Credential> {
    let doc: ExecCredentialDoc = serde_json::from_slice(stdout).map_err(|_| {
        let text = String::from_utf8_lossy(stdout);
        let head: String = text.trim().chars().take(200).collect();
        if head.is_empty() { Error::exec("the exec plugin printed no ExecCredential") } else { Error::exec(format!("the exec plugin printed no ExecCredential: {head}")) }
    })?;
    if doc.kind.as_deref() != Some("ExecCredential") {
        return Err(Error::exec("the exec plugin printed no ExecCredential (its kind is not ExecCredential)"));
    }
    if doc.api_version.as_deref() != Some(api_version) {
        return Err(Error::exec(format!(
            "the exec plugin is configured for {api_version} but printed {}",
            doc.api_version.as_deref().unwrap_or("no apiVersion")
        )));
    }
    let st = doc.status.unwrap_or_default();
    let expires_at = match st.expiration_timestamp.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => Some(t.parse::<jiff::Timestamp>().map_err(|_| Error::exec(format!("the exec plugin's expirationTimestamp is not a time: {t}")))?),
        None => None,
    };
    let nonempty = |s: Option<String>| s.filter(|s| !s.is_empty());
    let (token, cert, key) = (nonempty(st.token), nonempty(st.client_certificate_data), nonempty(st.client_key_data));
    if cert.is_some() != key.is_some() {
        return Err(Error::exec("the exec plugin printed a client certificate without its key, or a key without its certificate"));
    }
    if token.is_none() && cert.is_none() {
        return Err(Error::exec("the exec plugin printed an ExecCredential without a token or a client certificate"));
    }
    Ok(Credential { token, cert_pem: cert, key_pem: key, expires_at })
}

type Slot = Arc<tokio::sync::Mutex<Option<Arc<Credential>>>>;

/// ExecCache keeps a credential per plugin until it expires, and runs a
/// plugin only once for the requests that wait for it at the same time.
pub struct ExecCache {
    slots: Mutex<HashMap<String, Slot>>,
    /// A credential is renewed this long before it expires.
    skew: Duration,
    now: Box<dyn Fn() -> jiff::Timestamp + Send + Sync>,
}

impl Default for ExecCache {
    fn default() -> Self {
        Self::new(Duration::from_secs(10), Box::new(jiff::Timestamp::now))
    }
}

impl ExecCache {
    pub fn new(skew: Duration, now: Box<dyn Fn() -> jiff::Timestamp + Send + Sync>) -> Self {
        Self { slots: Mutex::new(HashMap::new()), skew, now }
    }

    fn slot(&self, key: &str) -> Slot {
        self.slots.lock().unwrap().entry(key.to_string()).or_default().clone()
    }

    fn valid(&self, c: &Credential) -> bool {
        match c.expires_at {
            None => true,
            Some(t) => {
                let skew = jiff::SignedDuration::try_from(self.skew).unwrap_or_default();
                t.checked_sub(skew).is_ok_and(|t| t > (self.now)())
            }
        }
    }

    /// get returns the cached credential, or runs `run` for a new one.
    pub async fn get<F>(&self, key: &str, run: F) -> Result<Arc<Credential>>
    where
        F: Future<Output = Result<Credential>>,
    {
        let slot = self.slot(key);
        let mut guard = slot.lock().await;
        if let Some(c) = guard.as_ref().filter(|c| self.valid(c)) {
            return Ok(c.clone());
        }
        let c = Arc::new(run.await?);
        *guard = Some(c.clone());
        Ok(c)
    }

    /// invalidate forgets `cred` after a 401. A newer credential that
    /// another request got meanwhile is kept.
    pub async fn invalidate(&self, key: &str, cred: &Arc<Credential>) {
        let slot = self.slot(key);
        let mut guard = slot.lock().await;
        if guard.as_ref().is_some_and(|c| Arc::ptr_eq(c, cred)) {
            *guard = None;
        }
    }
}

/// A plugin's command line, ready to run.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub program: String,
    pub args: Vec<String>,
    pub env: Env,
    /// The plugin's name, for messages.
    pub name: String,
}

/// prepare makes the command line of a user's exec plugin. `env` is the
/// login shell's environment, `info` is `KUBERNETES_EXEC_INFO`.
pub fn prepare(exec: &ExecConfig, runner: &Runner, env: &Env, info: &str) -> Result<Prepared> {
    prepare_with(exec, runner, env, info, &is_executable)
}

pub fn prepare_with(exec: &ExecConfig, runner: &Runner, env: &Env, info: &str, exists: &dyn Fn(&std::path::Path) -> bool) -> Result<Prepared> {
    let command = exec.command.clone().filter(|c| !c.is_empty()).ok_or_else(|| Error::config("the user's exec plugin has no command"))?;
    if exec.interactive_mode == Some(ExecInteractiveMode::Always) {
        return Err(Error::exec(format!(
            "the exec plugin {command} needs a terminal (interactiveMode: Always), which Thatch does not give it yet; sign in with kubectl first"
        )));
    }
    let mut vars: Vec<(String, String)> = Vec::new();
    for e in exec.env.iter().flatten() {
        if let Some(name) = e.get("name").filter(|n| !n.is_empty()) {
            vars.push((name.clone(), e.get("value").cloned().unwrap_or_default()));
        }
    }
    vars.push(("KUBERNETES_EXEC_INFO".into(), info.to_string()));
    let args = exec.args.clone().unwrap_or_default();
    let name = crate::kubeconfig::exec_command_name(&command).unwrap_or_else(|| command.clone());

    if let Runner::Wsl { distro } = runner {
        return Ok(Prepared { program: "wsl.exe".into(), args: wsl::exec_args(distro, &command, &args, &vars), env: env.clone(), name });
    }
    let mut cmd_env = env.clone();
    for (k, v) in &vars {
        cmd_env.set(k, v);
    }
    let Some(file) = find_on_path(&command, &cmd_env, exists) else {
        let hint = exec.install_hint.as_deref().map(|h| format!("\n{}", h.trim())).unwrap_or_default();
        return Err(Error::exec(format!("the exec plugin {command} is not found on PATH{hint}")));
    };
    Ok(Prepared { program: file.to_string_lossy().into_owned(), args, env: cmd_env, name })
}

/// run runs a prepared plugin. Each line it writes to stderr goes to
/// `sink` as it comes. It returns its stdout, or an error of the kind
/// `exec` when it cannot start, fails, or takes longer than `timeout`.
pub async fn run(cmd: &Prepared, sink: &ExecSink, timeout: Duration) -> Result<Vec<u8>> {
    let mut c = tokio::process::Command::new(&cmd.program);
    c.args(&cmd.args)
        .env_clear()
        .envs(cmd.env.iter())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = c.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::exec(format!("the exec plugin {} is not found", cmd.program))
        } else {
            Error::exec(format!("the exec plugin {} cannot start: {e}", cmd.program))
        }
    })?;
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let tail = Arc::new(Mutex::new(Vec::<String>::new()));

    let work = async {
        let read_out = async {
            let mut out = Vec::new();
            let _ = stdout.read_to_end(&mut out).await;
            out
        };
        let read_err = async {
            let mut r = BufReader::new(stderr);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buf);
                        let line = line.trim_end_matches(['\n', '\r']);
                        {
                            let mut t = tail.lock().unwrap();
                            t.push(line.to_string());
                            if t.len() > 20 {
                                t.remove(0);
                            }
                        }
                        sink(line);
                    }
                }
            }
        };
        let (out, ()) = tokio::join!(read_out, read_err);
        let status = child.wait().await;
        (out, status)
    };
    let (out, status) = tokio::time::timeout(timeout, work)
        .await
        .map_err(|_| Error::exec(format!("the exec plugin {} did not finish within {} s", cmd.name, timeout.as_secs())))?;
    let status = status.map_err(|e| Error::exec(format!("the exec plugin {}: {e}", cmd.name)))?;
    if !status.success() {
        let tail = tail.lock().unwrap();
        let last: Vec<&str> = tail.iter().map(String::as_str).filter(|l| !l.trim().is_empty()).collect();
        let last = last[last.len().saturating_sub(3)..].join("\n");
        let how = match status.code() {
            Some(c) => format!("exit code {c}"),
            None => "killed".to_string(),
        };
        return Err(Error::exec(format!("the exec plugin {} failed ({how}){}", cmd.name, if last.is_empty() { String::new() } else { format!(": {last}") })));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Os;

    fn exec(yaml: &str) -> ExecConfig {
        let kc = kube::config::Kubeconfig::from_yaml(yaml).unwrap();
        kc.auth_infos[0].auth_info.clone().unwrap().exec.unwrap()
    }

    const EXEC: &str = r#"
users:
- name: u
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: kubelogin
      args: [get-token]
      env: [{name: A, value: "1"}]
      provideClusterInfo: true
      interactiveMode: IfAvailable
"#;

    #[test]
    fn makes_exec_info_with_the_cluster() {
        let e = exec(EXEC);
        let kc = kube::config::Kubeconfig::from_yaml(
            r#"
clusters:
- name: c
  cluster:
    server: https://k.example
    certificate-authority-data: Q0E=
    tls-server-name: k.internal
    extensions:
    - name: client.authentication.k8s.io/exec
      extension: {audience: x}
"#,
        )
        .unwrap();
        let cl = kc.clusters[0].cluster.clone().unwrap();
        let info: serde_json::Value = serde_json::from_str(&exec_info(&e, Some(&cl), None)).unwrap();
        assert_eq!(info["apiVersion"], "client.authentication.k8s.io/v1");
        assert_eq!(info["spec"]["interactive"], false);
        assert_eq!(info["spec"]["cluster"]["server"], "https://k.example");
        assert_eq!(info["spec"]["cluster"]["certificate-authority-data"], "Q0E=");
        assert_eq!(info["spec"]["cluster"]["tls-server-name"], "k.internal");
        assert_eq!(info["spec"]["cluster"]["config"]["audience"], "x");
        let mut e2 = e.clone();
        e2.provide_cluster_info = false;
        let info: serde_json::Value = serde_json::from_str(&exec_info(&e2, Some(&cl), None)).unwrap();
        assert!(info["spec"].get("cluster").is_none());
    }

    #[test]
    fn parses_credentials() {
        let v1 = "client.authentication.k8s.io/v1";
        let c = parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{"token":"t","expirationTimestamp":"2030-01-01T00:00:00Z"}}"#, v1).unwrap();
        assert_eq!(c.token.as_deref(), Some("t"));
        assert!(c.expires_at.is_some());
        assert!(!format!("{c:?}").contains("\"t\""));
        let c = parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{"clientCertificateData":"C","clientKeyData":"K"}}"#, v1).unwrap();
        assert_eq!(c.cert_pem.as_deref(), Some("C"));
        assert!(parse_credential(b"oops", v1).unwrap_err().message.contains("oops"));
        assert!(parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1beta1","status":{"token":"t"}}"#, v1).unwrap_err().message.contains("configured for"));
        assert!(parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{"clientKeyData":"K"}}"#, v1).is_err());
        assert!(parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{}}"#, v1).is_err());
        assert!(parse_credential(br#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{"token":"t","expirationTimestamp":"soon"}}"#, v1).is_err());
    }

    #[test]
    fn prepares_local_and_wsl_commands() {
        let e = exec(EXEC);
        let mut env = Env::new(Os::Unix);
        env.set("PATH", "/usr/bin:/opt/bin");
        env.set("A", "0");
        let p = prepare_with(&e, &Runner::Local, &env, "{}", &|p| p == std::path::Path::new("/opt/bin/kubelogin")).unwrap();
        assert_eq!(p.program, "/opt/bin/kubelogin");
        assert_eq!(p.args, ["get-token"]);
        assert_eq!(p.env.get("A"), Some("1"));
        assert_eq!(p.env.get("KUBERNETES_EXEC_INFO"), Some("{}"));
        assert!(prepare_with(&e, &Runner::Local, &env, "{}", &|_| false).unwrap_err().message.contains("not found on PATH"));

        let p = prepare_with(&e, &Runner::Wsl { distro: "Ubuntu".into() }, &env, "{}", &|_| false).unwrap();
        assert_eq!(p.program, "wsl.exe");
        assert!(p.args.contains(&"A=1".to_string()) && p.args.contains(&"KUBERNETES_EXEC_INFO={}".to_string()));
        assert_eq!(p.env.get("A"), Some("0"));

        let mut always = e.clone();
        always.interactive_mode = Some(ExecInteractiveMode::Always);
        assert!(prepare_with(&always, &Runner::Local, &env, "{}", &|_| true).unwrap_err().message.contains("terminal"));
    }

    #[tokio::test]
    async fn caches_until_expiry_and_invalidates() {
        let now = Arc::new(Mutex::new("2030-01-01T00:00:00Z".parse::<jiff::Timestamp>().unwrap()));
        let n = now.clone();
        let cache = ExecCache::new(Duration::from_secs(10), Box::new(move || *n.lock().unwrap()));
        let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let make = |exp: &str| {
            let runs = runs.clone();
            let exp = exp.parse().ok();
            async move {
                runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(Credential { token: Some("t".into()), cert_pem: None, key_pem: None, expires_at: exp })
            }
        };
        let a = cache.get("k", make("2030-01-01T00:01:00Z")).await.unwrap();
        let b = cache.get("k", make("2030-01-01T00:01:00Z")).await.unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
        // Within the skew of its expiry, it is renewed.
        *now.lock().unwrap() = "2030-01-01T00:00:55Z".parse().unwrap();
        let c = cache.get("k", make("2030-01-01T01:00:00Z")).await.unwrap();
        assert!(!Arc::ptr_eq(&a, &c));
        // A stale credential's 401 does not drop the newer one.
        cache.invalidate("k", &a).await;
        assert!(Arc::ptr_eq(&c, &cache.get("k", make("x")).await.unwrap()));
        cache.invalidate("k", &c).await;
        cache.get("k", make("2030-01-01T01:00:00Z")).await.unwrap();
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_a_plugin_and_streams_its_stderr() {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let l = lines.clone();
        let sink: ExecSink = Arc::new(move |s| l.lock().unwrap().push(s.to_string()));
        let mut env = Env::new(Os::Unix);
        env.set("PATH", "/usr/bin:/bin");
        let cmd = Prepared {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "echo 'open https://x' >&2; printf 'code 1234\\r\\n' >&2; echo '{\"ok\":1}'".into()],
            env: env.clone(),
            name: "sh".into(),
        };
        let out = run(&cmd, &sink, Duration::from_secs(10)).await.unwrap();
        assert_eq!(String::from_utf8(out).unwrap().trim(), "{\"ok\":1}");
        assert_eq!(*lines.lock().unwrap(), ["open https://x", "code 1234"]);

        let fail = Prepared { args: vec!["-c".into(), "echo first >&2; echo 'no such user' >&2; exit 3".into()], ..cmd.clone() };
        let e = run(&fail, &no_sink(), Duration::from_secs(10)).await.unwrap_err();
        assert_eq!(e.message, "the exec plugin sh failed (exit code 3): first\nno such user");

        let slow = Prepared { args: vec!["-c".into(), "sleep 20".into()], ..cmd.clone() };
        let e = run(&slow, &no_sink(), Duration::from_millis(200)).await.unwrap_err();
        assert!(e.message.contains("did not finish"));

        let missing = Prepared { program: "/nonexistent/plugin".into(), ..cmd };
        assert!(run(&missing, &no_sink(), Duration::from_secs(1)).await.unwrap_err().message.contains("not found"));
    }
}
