// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Linked contexts (ADR 0011): a context whose credentials the backend
//! gets, when it needs them, with a request through another context, its
//! source. A plugin hands the window the recipe (`addLinkedContext`), the
//! person confirms it once, and Thatch keeps the recipe: the source
//! context's name, a POST to a subresource with its JSON body, and where in
//! the answer the kubeconfig is. Never the kubeconfig: what the request
//! answers is kept in memory only, and asked for again shortly before its
//! credentials end, when the server answers 401, and after a restart. The
//! source connects as it always does (its exec plugin, its OIDC login), so
//! once the source's own credentials are gone, the linked context fails
//! with the source's error.

use base64::Engine;
use kube::config::{AuthInfo, Cluster};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::kubeconfig::check_plugin_text;

/// A linked context's recipe, as the settings keep it. It holds no secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedEntry {
    pub id: String,
    /// The context's name.
    pub name: String,
    /// The context its credentials are asked through.
    pub source: String,
    /// The plugin that handed the recipe.
    pub plugin: String,
    /// A word the window shows beside it: the role, `viewer`, `admin`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    /// The path of the request: a POST to a subresource (check_recipe).
    pub path: String,
    /// Its JSON body.
    #[serde(default)]
    pub body: Value,
    /// Where in the answer the kubeconfig is: `.status.kubeconfig`, base64
    /// or as text.
    pub kubeconfig_path: String,
    /// Where in the answer its credentials' end is, an RFC 3339 time:
    /// `.status.expirationTimestamp`. Without it, a JWT's `exp`, or ten
    /// minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_path: Option<String>,
}

/// What the window sees of a linked context, beside the context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedInfo {
    pub id: String,
    pub from: String,
    pub plugin: String,
    pub badge: Option<String>,
}

impl LinkedEntry {
    pub fn info(&self) -> LinkedInfo {
        LinkedInfo { id: self.id.clone(), from: self.source.clone(), plugin: self.plugin.clone(), badge: self.badge.clone() }
    }
}

/// What a request answered, kept in memory only.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub cluster: Cluster,
    pub user: AuthInfo,
    pub namespace: Option<String>,
    /// Seconds since the epoch.
    pub expires_at: u64,
    pub fetched_at: u64,
}

impl Fetched {
    /// fresh says whether its credentials last a while yet: more than a
    /// tenth of their life, and at least a minute (at most five).
    pub fn fresh(&self, now: u64) -> bool {
        let life = self.expires_at.saturating_sub(self.fetched_at);
        let margin = (life / 10).clamp(60, 300);
        self.expires_at > now + margin
    }
}

/// The longest a kubeconfig without a known end is taken to last.
pub const DEFAULT_LIFE: u64 = 600;

/// check_recipe says why a request may not be a linked context's recipe:
/// it must be a path of the API server's resources, to one object's
/// subresource (`/apis/<group>/<version>/namespaces/<ns>/<resource>/<name>/<sub>`,
/// or without the namespace), with no query and nothing to escape it.
pub fn check_recipe(method: &str, path: &str, kubeconfig_path: &str) -> Result<(), String> {
    if method != "POST" {
        return Err(format!("a linked context's request is a POST, not {method}"));
    }
    let bad = |c: char| c.is_control() || matches!(c, ' ' | '\\' | '#' | '?' | '%');
    if path.chars().any(bad) {
        return Err(format!("the path {path} holds a character that is not allowed"));
    }
    let seg: Vec<&str> = path.split('/').collect();
    if seg.first() != Some(&"") || seg[1..].iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return Err(format!("{path} is not a path of the API server"));
    }
    let rest = match seg.get(1) {
        Some(&"api") if seg.len() > 2 => &seg[3..],
        Some(&"apis") if seg.len() > 3 => &seg[4..],
        _ => return Err(format!("{path} is not a path of the API server's resources")),
    };
    let rest = if rest.first() == Some(&"namespaces") && rest.len() == 5 { &rest[2..] } else { rest };
    if rest.len() != 3 || rest[0] == "namespaces" {
        return Err(format!("{path} is not the path of an object's subresource"));
    }
    if !simple_path(kubeconfig_path) {
        return Err(format!("{kubeconfig_path} is not a path into the answer, like .status.kubeconfig"));
    }
    Ok(())
}

/// simple_path: `.a.b.c`, names only.
pub fn simple_path(p: &str) -> bool {
    p.starts_with('.') && p[1..].split('.').all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
}

fn at<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    path[1..].split('.').try_fold(v, |v, k| v.get(k))
}

/// read_answer reads what the recipe's request answered: the kubeconfig at
/// its path (base64, or as text), which must carry its credentials
/// (check_plugin_text), and its current context, or its first.
pub fn read_answer(text: &str, e: &LinkedEntry, now: u64) -> Result<Fetched, String> {
    let json: Value = serde_json::from_str(text).map_err(|_| "the answer is not JSON".to_string())?;
    let raw = at(&json, &e.kubeconfig_path)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("the answer has no kubeconfig at {}", e.kubeconfig_path))?;
    let kc_text = base64::engine::general_purpose::STANDARD
        .decode(raw.trim())
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_else(|| raw.to_string());
    let kc = check_plugin_text(&kc_text)?;
    let nc = kc
        .current_context
        .as_deref()
        .and_then(|c| kc.contexts.iter().find(|x| x.name == c))
        .or_else(|| kc.contexts.first())
        .ok_or("the kubeconfig has no context")?;
    let ctx = nc.context.clone().unwrap_or_default();
    let cluster = kc
        .clusters
        .iter()
        .find(|c| c.name == ctx.cluster)
        .and_then(|c| c.cluster.clone())
        .ok_or_else(|| format!("the kubeconfig has no cluster {}", ctx.cluster))?;
    let user_name = ctx.user.clone().unwrap_or_default();
    let user = kc
        .auth_infos
        .iter()
        .find(|u| u.name == user_name)
        .and_then(|u| u.auth_info.clone())
        .ok_or_else(|| format!("the kubeconfig has no user {user_name}"))?;
    let from_answer = e.expires_path.as_deref().and_then(|p| at(&json, p)).and_then(Value::as_str).and_then(rfc3339_secs);
    let from_token = serde_json::to_value(&user).ok().and_then(|u| crate::kubeconfig::jwt_exp(u.get("token")?.as_str()?));
    let expires_at = from_answer.or(from_token).unwrap_or(now + DEFAULT_LIFE);
    Ok(Fetched { cluster, user, namespace: ctx.namespace.filter(|n| !n.is_empty()), expires_at, fetched_at: now })
}

/// rfc3339_secs reads `2026-12-08T20:15:00Z` (or with an offset, or
/// fractions of a second) as seconds since the epoch.
pub fn rfc3339_secs(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        i += 1;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    let off = match b.get(i)? {
        b'Z' | b'z' => 0,
        b'+' | b'-' => {
            let sign = if b[i] == b'+' { 1 } else { -1 };
            sign * (n(i + 1..i + 3)? * 3600 + n(i + 4..i + 6)? * 60)
        }
        _ => return None,
    };
    // days from the civil date (Howard Hinnant's algorithm)
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + h * 3600 + mi * 60 + se - off).ok()
}

/// pattern_matches says whether a path is one a pattern allows: the same
/// segments, `*` standing for any one segment.
pub fn pattern_matches(pattern: &str, path: &str) -> bool {
    let p: Vec<&str> = pattern.split('/').collect();
    let s: Vec<&str> = path.split('/').collect();
    p.len() == s.len() && p.iter().zip(&s).all(|(p, s)| (*p == "*" && !s.is_empty()) || p == s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> LinkedEntry {
        LinkedEntry {
            id: "x".into(),
            name: "garden › a".into(),
            source: "garden".into(),
            plugin: "p.q".into(),
            badge: Some("viewer".into()),
            path: "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig".into(),
            body: serde_json::json!({"spec": {"expirationSeconds": 600}}),
            kubeconfig_path: ".status.kubeconfig".into(),
            expires_path: Some(".status.expirationTimestamp".into()),
        }
    }

    #[test]
    fn a_recipe_is_a_post_to_an_objects_subresource() {
        let ok = |m: &str, p: &str| check_recipe(m, p, ".status.kubeconfig");
        assert!(ok("POST", "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig").is_ok());
        assert!(ok("POST", "/apis/x.io/v1/things/a/token").is_ok());
        assert!(ok("POST", "/api/v1/namespaces/n/serviceaccounts/s/token").is_ok());
        assert!(ok("GET", "/apis/x.io/v1/things/a/token").is_err());
        assert!(ok("POST", "/apis/x.io/v1/namespaces/n/things/a").is_err(), "not a subresource");
        assert!(ok("POST", "/apis/x.io/v1/namespaces/n/things").is_err());
        assert!(ok("POST", "/apis/x.io/v1/namespaces/n/things/a/token?x=1").is_err());
        assert!(ok("POST", "/apis/x.io/v1/namespaces/n/things/../token").is_err());
        assert!(ok("POST", "/apis/x.io/v1/namespaces/n/things/a/%2e").is_err());
        assert!(ok("POST", "/version").is_err());
        assert!(check_recipe("POST", "/apis/x.io/v1/things/a/token", "status.kubeconfig").is_err());
        assert!(check_recipe("POST", "/apis/x.io/v1/things/a/token", ".status[0]").is_err());
    }

    #[test]
    fn patterns_stand_for_one_segment_each() {
        let p = "/apis/core.gardener.cloud/v1beta1/namespaces/*/shoots/*/viewerkubeconfig";
        assert!(pattern_matches(p, "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig"));
        assert!(!pattern_matches(p, "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/adminkubeconfig"));
        assert!(!pattern_matches(p, "/apis/core.gardener.cloud/v1beta1/namespaces//shoots/a/viewerkubeconfig"));
        assert!(!pattern_matches(p, "/apis/core.gardener.cloud/v1beta1/namespaces/x/y/shoots/a/viewerkubeconfig"));
    }

    #[test]
    fn reads_the_answer_and_when_it_ends() {
        let kc = "clusters: [{name: s, cluster: {server: 'https://api.a'}}]\nusers: [{name: u, user: {token: t1}}]\ncontexts: [{name: c, context: {cluster: s, user: u, namespace: kube-system}}]\ncurrent-context: c\n";
        let b64 = base64::engine::general_purpose::STANDARD.encode(kc);
        let answer = serde_json::json!({"status": {"kubeconfig": b64, "expirationTimestamp": "2026-12-08T20:10:00Z"}}).to_string();
        let f = read_answer(&answer, &entry(), 1_000).unwrap();
        assert_eq!(f.cluster.server.as_deref(), Some("https://api.a"));
        assert_eq!(f.namespace.as_deref(), Some("kube-system"));
        assert_eq!(f.expires_at, 1_796_760_600);
        // No end in the answer: ten minutes.
        let mut e = entry();
        e.expires_path = None;
        assert_eq!(read_answer(&answer, &e, 1_000).unwrap().expires_at, 1_000 + DEFAULT_LIFE);
        // It must carry its credentials.
        let exec = kc.replace("{token: t1}", "{exec: {command: sh, apiVersion: client.authentication.k8s.io/v1}}");
        let answer = serde_json::json!({"status": {"kubeconfig": base64::engine::general_purpose::STANDARD.encode(exec)}}).to_string();
        assert!(read_answer(&answer, &e, 1).unwrap_err().contains("runs a command"));
        assert!(read_answer("{}", &e, 1).unwrap_err().contains("no kubeconfig at .status.kubeconfig"));
    }

    #[test]
    fn reads_rfc3339() {
        assert_eq!(rfc3339_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(rfc3339_secs("2026-12-08T20:10:00Z"), Some(1_796_760_600));
        assert_eq!(rfc3339_secs("2026-12-08T21:10:00.123+01:00"), Some(1_796_760_600));
        assert_eq!(rfc3339_secs("2000-02-29T12:00:00Z"), Some(951_825_600));
        assert_eq!(rfc3339_secs("yesterday"), None);
    }

    #[test]
    fn fresh_until_shortly_before_the_end() {
        let f = |fetched_at, expires_at| Fetched { cluster: Cluster::default(), user: AuthInfo::default(), namespace: None, expires_at, fetched_at };
        assert!(f(0, 600).fresh(500));
        assert!(!f(0, 600).fresh(541));
        assert!(!f(0, 86_400).fresh(86_400 - 299));
    }
}
