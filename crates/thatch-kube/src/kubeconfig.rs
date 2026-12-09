// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Reading kubeconfigs and merging them as kubectl does (ADR 0003).
//!
//! A source's text is parsed into kube-rs's own `Kubeconfig`, its file
//! paths are resolved where the source lives, and the sources are merged
//! into the list of contexts. What leaves for the window is a
//! [`ContextsState`], which carries no token, key or certificate.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use kube::config::{AuthInfo, Cluster, Kubeconfig};
use serde::{Deserialize, Serialize};

use crate::env::Os;
use crate::wsl;

/// Where an exec plugin runs: here, or inside a WSL distribution.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Runner {
    Local,
    Wsl { distro: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// A file `KUBECONFIG` names.
    Env,
    /// `~/.kube/config`, when `KUBECONFIG` names none.
    Default,
    /// A file the person added.
    File,
    /// A kubeconfig the person pasted, kept encrypted.
    Pasted,
    /// A WSL distribution's `~/.kube/config`.
    Wsl,
    /// A linked context's recipe (linked.rs): its credentials are asked
    /// for through another context.
    Linked,
    /// A kubeconfig of the person's Thatch account (thatch-account), kept
    /// sealed in the vault as well, so that it works offline.
    Account,
}

impl SourceKind {
    /// Sources of the kubeconfig group (`KUBECONFIG`'s files, or the
    /// default file) are merged as kubectl merges them; any other source
    /// is a kubeconfig of its own.
    pub fn in_group(self) -> bool {
        matches!(self, SourceKind::Env | SourceKind::Default)
    }
}

/// Where a pasted kubeconfig came from, and how long it is kept: one a
/// plugin added (ADR 0011, `addKubeconfig`) names it; one kept for the
/// session only goes when the app quits, or at `expires_at` (seconds
/// since the epoch), when its credentials end.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SourceOrigin {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub session: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

/// A source after reading: its parsed, resolved kubeconfig, or why it
/// could not be read.
#[derive(Debug, Clone)]
pub struct LoadedSource {
    pub id: String,
    pub kind: SourceKind,
    pub path: Option<String>,
    pub label: String,
    pub error: Option<String>,
    pub config: Option<Kubeconfig>,
    pub runner: Runner,
    pub origin: SourceOrigin,
}

/// read_text reads a kubeconfig file. Windows PowerShell's `>` writes
/// UTF-16LE with a BOM, which kubectl reads as well.
pub fn read_text(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(decode_text(&bytes))
}

pub fn decode_text(bytes: &[u8]) -> String {
    match bytes {
        [0xff, 0xfe, rest @ ..] => wsl::utf16le(rest),
        [0xef, 0xbb, 0xbf, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// parse parses a kubeconfig's text. An empty text is an empty
/// kubeconfig, as for kubectl.
pub fn parse(text: &str) -> Result<Kubeconfig, String> {
    let kc = Kubeconfig::from_yaml(text).map_err(|e| crate::error::error_chain(&e))?;
    if let Some(kind) = &kc.kind
        && kind != "Config"
    {
        return Err(format!("its kind is {kind}, not Config"));
    }
    Ok(kc)
}

/// check_text says why a text a person pasted or a file they added is not
/// a kubeconfig, or returns it parsed.
pub fn check_text(text: &str) -> Result<Kubeconfig, String> {
    if text.trim().is_empty() {
        return Err("The text is empty.".into());
    }
    let kc = parse(text).map_err(|e| format!("This is not a kubeconfig ({e})."))?;
    if kc.contexts.is_empty() {
        return Err("This is not a kubeconfig: it has no contexts.".into());
    }
    Ok(kc)
}

/// check_plugin_text is check_text for a kubeconfig a plugin hands the
/// window (`addKubeconfig`): it must carry its credentials. A plugin's
/// kubeconfig may not run a command (an exec or auth-provider user), nor
/// name a file to read (a token file, a certificate, a key or a CA by
/// path): that would let a plugin's text run code on the person's machine
/// or send a file's content to a server it chose.
pub fn check_plugin_text(text: &str) -> Result<Kubeconfig, String> {
    let kc = check_text(text)?;
    for u in &kc.auth_infos {
        let Some(a) = &u.auth_info else { continue };
        let name = &u.name;
        if a.exec.is_some() || a.auth_provider.is_some() {
            return Err(format!("The user {name} runs a command to get its credentials; a plugin's kubeconfig must carry them."));
        }
        if a.token_file.is_some() || a.client_certificate.is_some() || a.client_key.is_some() {
            return Err(format!("The user {name} reads its credentials from a file; a plugin's kubeconfig must carry them."));
        }
    }
    for c in &kc.clusters {
        if c.cluster.as_ref().is_some_and(|c| c.certificate_authority.is_some()) {
            return Err(format!("The cluster {} reads its CA from a file; a plugin's kubeconfig must carry it (certificate-authority-data).", c.name));
        }
    }
    Ok(kc)
}

/// What the window may show of a kubeconfig before it is added: its
/// contexts, as they would be named, with their servers and users, and
/// when a bearer token in it ends; no token, key or certificate.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Described {
    pub contexts: Vec<DescribedContext>,
    /// The earliest `exp` of a JWT bearer token of its users, in seconds
    /// since the epoch.
    pub token_expires_at: Option<u64>,
    /// Why it would not be added; then `contexts` may be empty.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DescribedContext {
    pub name: String,
    /// Its name in the text, when it is taken and it would get another.
    pub renamed_from: Option<String>,
    pub cluster: String,
    pub server: String,
    pub user: String,
    pub namespace: Option<String>,
    /// The cluster's TLS is not checked (insecure-skip-tls-verify).
    pub insecure: bool,
}

/// describe tells what a kubeconfig a plugin hands the window holds, with
/// the names its contexts would get beside the taken ones.
pub fn describe(text: &str, taken: &std::collections::HashSet<String>) -> Described {
    let mut kc = match check_plugin_text(text) {
        Ok(kc) => kc,
        Err(e) => return Described { problem: Some(e), ..Default::default() },
    };
    let before: Vec<String> = kc.contexts.iter().map(|c| c.name.clone()).collect();
    rename_taken(&mut kc, taken);
    let contexts = kc
        .contexts
        .iter()
        .zip(before)
        .map(|(nc, was)| {
            let ctx = nc.context.clone().unwrap_or_default();
            let cl = kc.clusters.iter().find(|c| c.name == ctx.cluster).and_then(|c| c.cluster.as_ref());
            DescribedContext {
                renamed_from: (was != nc.name).then_some(was),
                name: nc.name.clone(),
                cluster: ctx.cluster.clone(),
                server: cl.and_then(|c| c.server.clone()).unwrap_or_default(),
                user: ctx.user.clone().unwrap_or_default(),
                namespace: ctx.namespace.clone().filter(|n| !n.is_empty()),
                insecure: cl.and_then(|c| c.insecure_skip_tls_verify).unwrap_or(false),
            }
        })
        .collect();
    let token_expires_at = kc
        .auth_infos
        .iter()
        .filter_map(|u| serde_json::to_value(u.auth_info.as_ref()?).ok())
        .filter_map(|a| jwt_exp(a.get("token")?.as_str()?))
        .min();
    Described { contexts, token_expires_at, problem: None }
}

/// jwt_exp reads a JWT's `exp` claim, without checking its signature: only
/// to tell the person when it ends.
pub(crate) fn jwt_exp(token: &str) -> Option<u64> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice::<serde_json::Value>(&bytes).ok()?.get("exp")?.as_u64()
}

/// rename_taken gives each context of a kubeconfig whose name is taken
/// (by another source's context, or twice in it) the next free name,
/// "name (2)", "name (3)", …, so that none is hidden by another (the first
/// source wins). It returns the contexts' names.
pub fn rename_taken(kc: &mut Kubeconfig, taken: &std::collections::HashSet<String>) -> Vec<String> {
    let mut used = taken.clone();
    let mut names = Vec::new();
    for nc in &mut kc.contexts {
        if used.contains(&nc.name) {
            let mut n = 2;
            let fresh = loop {
                let c = format!("{} ({n})", nc.name);
                if !used.contains(&c) {
                    break c;
                }
                n += 1;
            };
            if kc.current_context.as_deref() == Some(nc.name.as_str()) {
                kc.current_context = Some(fresh.clone());
            }
            nc.name = fresh;
        }
        used.insert(nc.name.clone());
        names.push(nc.name.clone());
    }
    names
}

/// Where a kubeconfig lives, which says how its relative paths resolve.
#[derive(Debug, Clone)]
pub enum Location {
    /// A file here, or a pasted text (`None`), whose relative paths stay
    /// as they are.
    Local(Option<PathBuf>),
    /// A WSL distribution's file, by its Linux path.
    Wsl { distro: String, linux_path: String },
}

impl Location {
    fn file(&self, f: &str) -> String {
        match self {
            Location::Local(Some(file)) => {
                let p = Path::new(f);
                match file.parent() {
                    Some(dir) if p.is_relative() => dir.join(p).to_string_lossy().into_owned(),
                    _ => f.to_string(),
                }
            }
            Location::Local(None) => f.to_string(),
            Location::Wsl { distro, linux_path } => wsl::resolve_file(distro, linux_path, f),
        }
    }

    fn command(&self, c: &str) -> String {
        match self {
            Location::Local(Some(file)) => {
                let has_sep = c.contains('/') || (Os::current() == Os::Windows && c.contains('\\'));
                let p = Path::new(c);
                match file.parent() {
                    Some(dir) if has_sep && p.is_relative() => dir.join(p).to_string_lossy().into_owned(),
                    _ => c.to_string(),
                }
            }
            Location::Local(None) => c.to_string(),
            Location::Wsl { linux_path, .. } => wsl::resolve_command(linux_path, c),
        }
    }
}

/// resolve_paths makes a kubeconfig's file paths absolute as kubectl
/// does: relative to the directory of the file that names them. An exec
/// plugin's command is resolved only when it has a path separator; a bare
/// name is looked up on `PATH` when it runs.
pub fn resolve_paths(kc: &mut Kubeconfig, loc: &Location) {
    let f = |v: &mut Option<String>| {
        if let Some(s) = v.as_mut().filter(|s| !s.is_empty()) {
            *s = loc.file(s);
        }
    };
    for c in &mut kc.clusters {
        if let Some(cl) = c.cluster.as_mut() {
            f(&mut cl.certificate_authority);
        }
    }
    for u in &mut kc.auth_infos {
        if let Some(a) = u.auth_info.as_mut() {
            f(&mut a.client_certificate);
            f(&mut a.client_key);
            f(&mut a.token_file);
            if let Some(cmd) = a.exec.as_mut().and_then(|e| e.command.as_mut()) {
                *cmd = loc.command(cmd);
            }
        }
    }
}

/// A context with what it connects with: its cluster and user entries,
/// with their credentials. It never leaves the backend.
#[derive(Debug, Clone)]
pub struct ResolvedContext {
    pub name: String,
    pub namespace: Option<String>,
    pub cluster_name: String,
    pub user_name: String,
    pub cluster: Option<Cluster>,
    pub user: Option<AuthInfo>,
    pub source: String,
    /// Where the exec plugin runs: in WSL for a distribution's kubeconfig.
    pub runner: Runner,
    /// A linked context's source and badge.
    pub linked: Option<crate::linked::LinkedInfo>,
}

impl ResolvedContext {
    /// fingerprint identifies what a context connects with, so that its
    /// client is made anew when its kubeconfig changes.
    pub fn fingerprint(&self) -> String {
        serde_json::to_string(&(&self.cluster, &self.user, &self.runner, &self.namespace)).unwrap_or_default()
    }
}

/// What the window sees of a source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub id: String,
    pub kind: SourceKind,
    pub path: Option<String>,
    pub label: String,
    pub error: Option<String>,
    pub contexts: usize,
    #[serde(flatten)]
    pub origin: SourceOrigin,
}

/// The contexts of all sources, merged.
#[derive(Debug, Clone, Default)]
pub struct Merged {
    pub contexts: Vec<ResolvedContext>,
    pub current: Option<String>,
    pub sources: Vec<SourceInfo>,
}

/// merge merges loaded sources, given in order of precedence, into the
/// contexts.
///
/// - A context's name is unique: the first source wins.
/// - Sources of the kubeconfig group are merged exactly as kubectl merges
///   `KUBECONFIG`: a context finds its cluster and user by name among all
///   of the group's files, the first file winning.
/// - Any other source is a kubeconfig of its own: its contexts find their
///   clusters and users in it only, so that a pasted user's credentials
///   never go to another file's cluster of the same name.
pub fn merge(sources: &[LoadedSource]) -> Merged {
    let mut group_clusters: HashMap<&str, (&Cluster, &LoadedSource)> = HashMap::new();
    let mut group_users: HashMap<&str, (&AuthInfo, &LoadedSource)> = HashMap::new();
    for s in sources.iter().filter(|s| s.kind.in_group()) {
        let Some(kc) = &s.config else { continue };
        for c in &kc.clusters {
            if let Some(cl) = &c.cluster {
                group_clusters.entry(c.name.as_str()).or_insert((cl, s));
            }
        }
        for u in &kc.auth_infos {
            if let Some(a) = &u.auth_info {
                group_users.entry(u.name.as_str()).or_insert((a, s));
            }
        }
    }

    let mut out = Merged::default();
    let mut seen = std::collections::HashSet::new();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for s in sources {
        let Some(kc) = &s.config else { continue };
        if out.current.is_none() {
            out.current = kc.current_context.clone().filter(|c| !c.is_empty());
        }
        for nc in &kc.contexts {
            if nc.name.is_empty() || !seen.insert(nc.name.clone()) {
                continue;
            }
            *counts.entry(s.id.as_str()).or_default() += 1;
            let ctx = nc.context.clone().unwrap_or_default();
            let user_name = ctx.user.clone().unwrap_or_default();
            let (cl, us) = if s.kind.in_group() {
                (group_clusters.get(ctx.cluster.as_str()).copied(), group_users.get(user_name.as_str()).copied())
            } else {
                let cl = kc.clusters.iter().find(|c| c.name == ctx.cluster).and_then(|c| c.cluster.as_ref()).map(|c| (c, s));
                let us = kc.auth_infos.iter().find(|u| u.name == user_name).and_then(|u| u.auth_info.as_ref()).map(|u| (u, s));
                (cl, us)
            };
            out.contexts.push(ResolvedContext {
                name: nc.name.clone(),
                namespace: ctx.namespace.clone().filter(|n| !n.is_empty()),
                cluster_name: ctx.cluster.clone(),
                user_name,
                cluster: cl.map(|(c, _)| c.clone()),
                user: us.map(|(u, _)| u.clone()),
                source: s.id.clone(),
                runner: us.map(|(_, src)| src.runner.clone()).unwrap_or_else(|| s.runner.clone()),
                linked: None,
            });
        }
    }
    out.sources = sources
        .iter()
        .map(|s| SourceInfo {
            id: s.id.clone(),
            kind: s.kind,
            path: s.path.clone(),
            label: s.label.clone(),
            error: s.error.clone(),
            contexts: counts.get(s.id.as_str()).copied().unwrap_or(0),
            origin: s.origin.clone(),
        })
        .collect();
    out
}

/// exec_command_name is the name of an exec plugin's command, for the
/// window: `gardenlogin` for `/usr/local/bin/gardenlogin` or
/// `C:\bin\gardenlogin.exe`.
pub fn exec_command_name(command: &str) -> Option<String> {
    let base = command.rsplit(['/', '\\']).next().filter(|b| !b.is_empty())?;
    let lower = base.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com"] {
        if lower.ends_with(ext) {
            return Some(base[..base.len() - ext.len()].to_string());
        }
    }
    Some(base.to_string())
}

/// A person's preferences for a context.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContextPrefs {
    pub read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// What a window may see of a context: no token, key or certificate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicContext {
    pub name: String,
    pub cluster: String,
    pub server: String,
    pub user: String,
    pub namespace: Option<String>,
    pub exec: bool,
    pub exec_command: Option<String>,
    pub source: String,
    pub read_only: bool,
    pub color: Option<String>,
    /// A linked context's source, plugin and badge (linked.rs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked: Option<crate::linked::LinkedInfo>,
}

/// The state of the contexts, as `contexts()` and `contexts-changed` give
/// it to the window (docs/bridge.md).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextsState {
    pub contexts: Vec<PublicContext>,
    pub current: Option<String>,
    pub sources: Vec<SourceInfo>,
    pub encryption: bool,
}

pub fn public_context(ctx: &ResolvedContext, prefs: Option<&ContextPrefs>) -> PublicContext {
    let exec = ctx.user.as_ref().and_then(|u| u.exec.as_ref());
    PublicContext {
        name: ctx.name.clone(),
        cluster: ctx.cluster_name.clone(),
        server: ctx.cluster.as_ref().and_then(|c| c.server.clone()).unwrap_or_default(),
        user: ctx.user_name.clone(),
        namespace: ctx.namespace.clone(),
        exec: exec.is_some(),
        exec_command: exec.and_then(|e| e.command.as_deref()).and_then(exec_command_name),
        source: ctx.source.clone(),
        read_only: prefs.is_some_and(|p| p.read_only),
        color: prefs.and_then(|p| p.color.clone()).filter(|c| !c.is_empty()),
        linked: ctx.linked.clone(),
    }
}

pub fn contexts_state(merged: &Merged, prefs: &BTreeMap<String, ContextPrefs>, encryption: bool) -> ContextsState {
    ContextsState {
        contexts: merged.contexts.iter().map(|c| public_context(c, prefs.get(&c.name))).collect(),
        current: merged.current.clone(),
        sources: merged.sources.clone(),
        encryption,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = r#"
apiVersion: v1
kind: Config
current-context: a
clusters:
- name: c1
  cluster:
    server: https://a.example:6443
    certificate-authority: ca.crt
contexts:
- name: a
  context: { cluster: c1, user: u1, namespace: ns-a }
- name: shared
  context: { cluster: c2, user: u2 }
users:
- name: u1
  user:
    token: secret-token-a
    client-key: keys/a.key
"#;

    const B: &str = r#"
current-context: b
clusters:
- name: c1
  cluster: { server: https://ignored.example }
- name: c2
  cluster: { server: https://b.example }
contexts:
- name: shared
  context: { cluster: c1, user: u1 }
- name: b
  context: { cluster: c2, user: u2 }
users:
- name: u2
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: /usr/local/bin/gardenlogin
      args: [get-client-certificate]
"#;

    fn src(id: &str, kind: SourceKind, text: &str, file: Option<&str>) -> LoadedSource {
        let mut kc = parse(text).unwrap();
        resolve_paths(&mut kc, &Location::Local(file.map(PathBuf::from)));
        LoadedSource { id: id.into(), kind, path: file.map(str::to_string), label: id.into(), error: None, config: Some(kc), runner: Runner::Local, origin: SourceOrigin::default() }
    }

    #[test]
    fn merges_kubeconfig_files_as_kubectl() {
        let m = merge(&[src("env:/k/a", SourceKind::Env, A, Some("/k/a")), src("env:/k/b", SourceKind::Env, B, Some("/k/b"))]);
        let names: Vec<_> = m.contexts.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["a", "shared", "b"]);
        assert_eq!(m.current.as_deref(), Some("a"));
        // The first file's cluster c1 wins over the second's.
        let a = &m.contexts[0];
        assert_eq!(a.cluster.as_ref().unwrap().server.as_deref(), Some("https://a.example:6443"));
        // Relative paths resolve against the file's directory, joined with
        // the platform's separator.
        let under_k = |rel: &str| PathBuf::from("/k").join(rel).to_string_lossy().into_owned();
        assert_eq!(a.cluster.as_ref().unwrap().certificate_authority.as_deref(), Some(under_k("ca.crt").as_str()));
        assert_eq!(a.user.as_ref().unwrap().client_key.as_deref(), Some(under_k("keys/a.key").as_str()));
        // `shared` is the first file's, and finds u2 and c2 in the second.
        let shared = &m.contexts[1];
        assert_eq!(shared.source, "env:/k/a");
        assert_eq!(shared.cluster.as_ref().unwrap().server.as_deref(), Some("https://b.example"));
        assert!(shared.user.as_ref().unwrap().exec.is_some());
        assert_eq!(m.sources[0].contexts, 2);
        assert_eq!(m.sources[1].contexts, 1);
    }

    #[test]
    fn a_source_outside_the_group_is_its_own() {
        let m = merge(&[src("env:/k/a", SourceKind::Env, A, Some("/k/a")), src("pasted:x", SourceKind::Pasted, B, None)]);
        let b = m.contexts.iter().find(|c| c.name == "b").unwrap();
        assert_eq!(b.cluster.as_ref().unwrap().server.as_deref(), Some("https://b.example"));
        // The pasted `shared` is left out: the name is the first file's.
        assert_eq!(m.contexts.iter().filter(|c| c.name == "shared").count(), 1);
        assert_eq!(m.sources[1].contexts, 1);
    }

    #[test]
    fn the_window_sees_no_secret() {
        let m = merge(&[src("env:/k/a", SourceKind::Env, A, Some("/k/a")), src("env:/k/b", SourceKind::Env, B, Some("/k/b"))]);
        let mut prefs = BTreeMap::new();
        prefs.insert("a".to_string(), ContextPrefs { read_only: true, color: Some("#c00".into()) });
        let st = contexts_state(&m, &prefs, true);
        let json = serde_json::to_string(&st).unwrap();
        assert!(!json.contains("secret-token-a"), "{json}");
        assert!(!json.contains("a.key"), "{json}");
        let a = &st.contexts[0];
        assert!(a.read_only);
        assert_eq!(a.color.as_deref(), Some("#c00"));
        assert_eq!(a.namespace.as_deref(), Some("ns-a"));
        let b = st.contexts.iter().find(|c| c.name == "b").unwrap();
        assert!(b.exec);
        assert_eq!(b.exec_command.as_deref(), Some("gardenlogin"));
        assert!(json.contains("\"execCommand\":\"gardenlogin\""));
        assert!(json.contains("\"readOnly\":true"));
    }

    #[test]
    fn checks_pasted_text() {
        assert!(check_text("  ").unwrap_err().contains("empty"));
        assert!(check_text("hello").unwrap_err().contains("not a kubeconfig"));
        assert!(check_text("apiVersion: v1\nkind: Pod\n").unwrap_err().contains("Pod"));
        assert!(check_text("clusters: []\n").unwrap_err().contains("no contexts"));
        assert!(check_text(A).is_ok());
        assert!(parse("").unwrap().contexts.is_empty());
    }

    #[test]
    fn reads_utf16_files() {
        let mut bytes = vec![0xff, 0xfe];
        for u in "clusters: []\n".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode_text(&bytes), "clusters: []\n");
        assert_eq!(decode_text(b"\xef\xbb\xbfa: 1"), "a: 1");
    }

    #[test]
    fn resolves_wsl_paths() {
        let mut kc = parse(A).unwrap();
        let mut b = parse(B).unwrap();
        let loc = Location::Wsl { distro: "Ubuntu".into(), linux_path: "/home/m/.kube/config".into() };
        resolve_paths(&mut kc, &loc);
        resolve_paths(&mut b, &loc);
        assert_eq!(kc.clusters[0].cluster.as_ref().unwrap().certificate_authority.as_deref(), Some(r"\\wsl.localhost\Ubuntu\home\m\.kube\ca.crt"));
        let exec = b.auth_infos[0].auth_info.as_ref().unwrap().exec.as_ref().unwrap();
        assert_eq!(exec.command.as_deref(), Some("/usr/local/bin/gardenlogin"));
    }

    #[test]
    fn names_exec_commands() {
        assert_eq!(exec_command_name("/usr/local/bin/gardenlogin").as_deref(), Some("gardenlogin"));
        assert_eq!(exec_command_name(r"C:\bin\kubectl-oidc_login.EXE").as_deref(), Some("kubectl-oidc_login"));
        assert_eq!(exec_command_name("aws").as_deref(), Some("aws"));
    }
}
