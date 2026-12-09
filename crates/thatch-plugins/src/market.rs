// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The marketplace (ADR 0010), without the network: its index checked,
//! where a package may be downloaded from, its SHA-256 against the
//! index's, and which installed plugins an index has a newer version of.
//! The app fetches and downloads (src-tauri, marketplace.rs).
//!
//! The index is `thatch2000/thatch-plugins`'s `site/index.json`:
//! `{ schema: 1, generated, signed, plugins: [{ id, name, publisher:
//! { id, name, github, keys }, description, repository, license,
//! activation: { apiGroups }, suggestion?, versions: [{ version, url,
//! sha256, permissions?, engines? }] }] }`. A version without url and
//! sha256 is listed but not released yet.

use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

use crate::engines::{compare_versions, satisfies};
use crate::{Manifest, covers, is_plugin_id};

/// Where Thatch reads the index.
pub const INDEX_URL: &str = "https://thatch2000.github.io/thatch-plugins/index.json";
/// An index is small: one larger is refused.
pub const MAX_INDEX: u64 = 5 * 1024 * 1024;
/// A download follows at most this many redirects.
pub const MAX_REDIRECTS: usize = 5;

fn is_semver(v: &str) -> bool {
    let (core, pre) = match v.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (v, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && pre.is_none_or(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'))
}

/// is_sha256 says whether a text is a SHA-256 as the index writes it: 64
/// lower case hex digits.
pub fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// released says whether an index's version has a package: its url and
/// its SHA-256.
pub fn released(version: &Value) -> bool {
    version.get("url").and_then(Value::as_str).is_some() && version.get("sha256").and_then(Value::as_str).is_some()
}

fn check_version(v: &Value) -> Result<(), String> {
    let o = v.as_object().ok_or("a version is not an object")?;
    let ver = o.get("version").and_then(Value::as_str).ok_or("a version has no version")?;
    if !is_semver(ver) {
        return Err(format!("version {ver:?} is not semver"));
    }
    let url = o.get("url").filter(|u| !u.is_null());
    let sha = o.get("sha256").filter(|s| !s.is_null());
    match (url, sha) {
        (None, None) => Ok(()), // not released yet
        (Some(u), Some(s)) => {
            let u = u.as_str().ok_or_else(|| format!("version {ver}: url is not text"))?;
            if !Url::parse(u).is_ok_and(|u| u.scheme() == "https") {
                return Err(format!("version {ver}: url is not https"));
            }
            if !s.as_str().is_some_and(is_sha256) {
                return Err(format!("version {ver}: sha256 is not 64 hex digits"));
            }
            Ok(())
        }
        _ => Err(format!("version {ver}: url and sha256 come together")),
    }
}

fn check_plugin(p: &Value) -> Result<Value, String> {
    let o = p.as_object().ok_or("an entry is not an object")?;
    let id = o.get("id").and_then(Value::as_str).ok_or("an entry has no id")?;
    if !is_plugin_id(id) {
        return Err(format!("{id:?} is not publisher.name"));
    }
    let publisher = match o.get("publisher") {
        Some(Value::String(s)) => s.as_str(),
        Some(Value::Object(p)) => p.get("id").and_then(Value::as_str).unwrap_or_default(),
        _ => "",
    };
    if id.split('.').next() != Some(publisher) {
        return Err(format!("{id}: its publisher is not {}", id.split('.').next().unwrap_or_default()));
    }
    if !o.get("name").and_then(Value::as_str).is_some_and(|n| !n.trim().is_empty()) {
        return Err(format!("{id} has no name"));
    }
    let versions = o.get("versions").and_then(Value::as_array).ok_or_else(|| format!("{id} has no versions"))?;
    let mut out = o.clone();
    let kept: Vec<Value> = versions
        .iter()
        .filter(|v| match check_version(v) {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("the marketplace's {id}: {e}; left out");
                false
            }
        })
        .cloned()
        .collect();
    out.insert("versions".into(), Value::Array(kept));
    Ok(Value::Object(out))
}

/// check_index checks an index and keeps what of it is sound: an entry
/// without a sound id, publisher, name or versions is left out, and so is
/// a version without a semver, or with a url that is not https or a
/// SHA-256 that is not one. A version with neither url nor SHA-256 stays:
/// it is not released yet. An index that is not one is refused.
pub fn check_index(v: Value) -> Result<Value, String> {
    let Value::Object(mut o) = v else { return Err("the index is not a JSON object".into()) };
    if o.get("schema").and_then(Value::as_u64) != Some(1) {
        return Err("the index is not of schema 1".into());
    }
    let Some(Value::Array(plugins)) = o.remove("plugins") else { return Err("the index has no list of plugins".into()) };
    let kept: Vec<Value> = plugins
        .iter()
        .filter_map(|p| match check_plugin(p) {
            Ok(p) => Some(p),
            Err(e) => {
                tracing::warn!("the marketplace's index: {e}; left out");
                None
            }
        })
        .collect();
    o.insert("plugins".into(), Value::Array(kept));
    Ok(Value::Object(o))
}

/// parse_index reads an index's bytes and checks it.
pub fn parse_index(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_INDEX {
        return Err(format!("the index is larger than {} MB", MAX_INDEX / 1024 / 1024));
    }
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("the index is not valid JSON: {e}"))?;
    check_index(v)
}

fn plain_https(u: &Url) -> bool {
    u.scheme() == "https" && u.username().is_empty() && u.password().is_none() && u.port().is_none()
}

/// is_package_url says whether a package may be downloaded from a URL: a
/// release asset of a GitHub repository,
/// `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`.
pub fn is_package_url(u: &Url) -> bool {
    if !plain_https(u) || u.host_str() != Some("github.com") || u.query().is_some() || u.fragment().is_some() {
        return false;
    }
    let segs: Vec<&str> = u.path_segments().map(|s| s.collect()).unwrap_or_default();
    segs.len() == 6 && segs[2] == "releases" && segs[3] == "download" && segs.iter().all(|s| !s.is_empty() && *s != "." && *s != "..")
}

/// is_redirect_url says whether a download may be redirected to a URL:
/// GitHub's storage for release assets. GitHub sends them from
/// objects.githubusercontent.com and, since 2025, from
/// release-assets.githubusercontent.com; a redirect to another release
/// URL of github.com is followed too.
pub fn is_redirect_url(u: &Url) -> bool {
    is_package_url(u) || (plain_https(u) && matches!(u.host_str(), Some("objects.githubusercontent.com" | "release-assets.githubusercontent.com")))
}

/// sha256_hex is the SHA-256 of bytes, as 64 lower case hex digits.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// check_sha256 refuses bytes whose SHA-256 is not the index's.
pub fn check_sha256(bytes: &[u8], want: &str) -> Result<(), String> {
    let got = sha256_hex(bytes);
    if got == want.to_ascii_lowercase() {
        Ok(())
    } else {
        Err(format!("the package's SHA-256 is {got}, the index says {want}: it is not installed"))
    }
}

/// entry is the index's entry of a plugin.
pub fn entry<'a>(index: &'a Value, id: &str) -> Option<&'a Value> {
    index.get("plugins")?.as_array()?.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(id))
}

/// version_of is an entry's version, by its version.
pub fn version_of<'a>(entry: &'a Value, version: &str) -> Option<&'a Value> {
    entry.get("versions")?.as_array()?.iter().find(|v| v.get("version").and_then(Value::as_str) == Some(version))
}

/// fits says whether a version of the index takes this Thatch, by the
/// engines.thatch the index has for it; one it does not say fits here,
/// and the package's own manifest decides when it is installed.
pub fn fits(version: &Value, thatch: &str) -> bool {
    match version.get("engines").and_then(|e| e.get("thatch")).and_then(Value::as_str) {
        Some(range) => satisfies(thatch, range),
        None => true,
    }
}

/// newest is an entry's newest version that is released and takes this
/// Thatch.
pub fn newest<'a>(entry: &'a Value, thatch: &str) -> Option<&'a Value> {
    let vs = entry.get("versions")?.as_array()?;
    vs.iter()
        .filter(|v| released(v) && fits(v, thatch))
        .filter(|v| v.get("version").and_then(Value::as_str).is_some())
        .max_by(|a, b| {
            let (x, y) = (a["version"].as_str().unwrap_or_default(), b["version"].as_str().unwrap_or_default());
            compare_versions(x, y).unwrap_or(std::cmp::Ordering::Equal)
        })
}

/// update_for is the version an installed plugin can be updated to: the
/// index's newest that is newer than the installed one, or `None`.
pub fn update_for<'a>(index: &'a Value, id: &str, installed: &str, thatch: &str) -> Option<&'a Value> {
    let n = newest(entry(index, id)?, thatch)?;
    let v = n.get("version")?.as_str()?;
    (compare_versions(v, installed)? == std::cmp::Ordering::Greater).then_some(n)
}

/// may_update_alone says whether an update may be installed without
/// asking: its manifest is sound, and the person granted the plugin
/// already all that it declares. Otherwise the window offers "Update" and
/// asks.
pub fn may_update_alone(m: &Manifest, granted: Option<&Value>) -> bool {
    let Some(granted) = granted else { return false };
    if !m.problems.is_empty() {
        return false;
    }
    let declared = m.manifest.get("permissions").cloned().unwrap_or_else(|| serde_json::json!({}));
    covers(granted, &declared).is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SHA: &str = "a3b1e5c6f2d4a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2";

    fn index() -> Value {
        json!({
            "schema": 1, "generated": "2026-12-08T00:00:00Z", "signed": false,
            "plugins": [
                { "id": "maltej.feos", "name": "FeOS", "publisher": { "id": "maltej", "name": "Malte Janduda", "keys": [] },
                  "description": "d", "repository": "https://github.com/thatch2000/thatch-plugin-feos", "license": "Apache-2.0",
                  "activation": { "apiGroups": ["sandbox.feos.neonephos.org"] },
                  "versions": [
                      { "version": "0.2.0", "url": "https://github.com/thatch2000/thatch-plugin-feos/releases/download/v0.2.0/maltej.feos-0.2.0.thatch", "sha256": SHA, "engines": { "thatch": ">=0.1.2" } },
                      { "version": "0.3.0-rc.1", "url": "https://github.com/thatch2000/thatch-plugin-feos/releases/download/v0.3.0-rc.1/p.thatch", "sha256": SHA },
                      { "version": "0.4.0", "url": "https://github.com/x/y/releases/download/v/p.thatch", "sha256": SHA, "engines": { "thatch": ">=9.0.0" } },
                      { "version": "0.5.0" },
                      { "version": "zero", "url": "https://github.com/x/y/releases/download/v/p.thatch", "sha256": SHA },
                      { "version": "0.6.0", "url": "http://github.com/x/y/releases/download/v/p.thatch", "sha256": SHA },
                      { "version": "0.7.0", "url": "https://github.com/x/y/releases/download/v/p.thatch", "sha256": "ABC" },
                      { "version": "0.8.0", "url": "https://github.com/x/y/releases/download/v/p.thatch" }
                  ] },
                { "id": "acme.none", "name": "None", "publisher": "acme", "versions": [] },
                { "id": "Bad.id", "name": "x", "publisher": "Bad", "versions": [] },
                { "id": "acme.other", "name": "x", "publisher": { "id": "evil" }, "versions": [] },
                { "id": "acme.noname", "publisher": "acme", "versions": [] },
                { "id": "acme.noversions", "name": "x", "publisher": "acme" },
                "not an object"
            ]
        })
    }

    #[test]
    fn checks_an_index_and_keeps_what_is_sound() {
        let i = check_index(index()).unwrap();
        let ids: Vec<&str> = i["plugins"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["maltej.feos", "acme.none"]);
        let vs: Vec<&str> = i["plugins"][0]["versions"].as_array().unwrap().iter().map(|v| v["version"].as_str().unwrap()).collect();
        assert_eq!(vs, ["0.2.0", "0.3.0-rc.1", "0.4.0", "0.5.0"]);
        assert_eq!(i["signed"], false);
        assert!(check_index(json!({ "schema": 2, "plugins": [] })).is_err());
        assert!(check_index(json!({ "schema": 1 })).is_err());
        assert!(check_index(json!([])).is_err());
        assert!(parse_index(b"{").unwrap_err().contains("JSON"));
        assert!(parse_index(&vec![b' '; (MAX_INDEX + 1) as usize]).unwrap_err().contains("larger"));
    }

    #[test]
    fn downloads_only_release_assets_of_github() {
        let ok = |s: &str| is_package_url(&Url::parse(s).unwrap());
        assert!(ok("https://github.com/thatch2000/thatch-plugin-feos/releases/download/v0.2.0/maltej.feos-0.2.0.thatch"));
        for bad in [
            "http://github.com/MalteJ/p/releases/download/v1/p.thatch",
            "https://github.com:8443/MalteJ/p/releases/download/v1/p.thatch",
            "https://github.com@evil.io/MalteJ/p/releases/download/v1/p.thatch",
            "https://user:pw@github.com/MalteJ/p/releases/download/v1/p.thatch",
            "https://evil.io/MalteJ/p/releases/download/v1/p.thatch",
            "https://github.com.evil.io/MalteJ/p/releases/download/v1/p.thatch",
            "https://gist.github.com/MalteJ/p/releases/download/v1/p.thatch",
            "https://github.com/MalteJ/p/raw/main/p.thatch",
            "https://github.com/MalteJ/p/releases/latest",
            "https://github.com/MalteJ/p/releases/download/v1/x/p.thatch",
            "https://github.com/MalteJ/p/releases/download/v1/p.thatch?x=1",
            "https://objects.githubusercontent.com/github-production-release-asset/1/2",
        ] {
            assert!(!ok(bad), "{bad}");
        }
        let hop = |s: &str| is_redirect_url(&Url::parse(s).unwrap());
        assert!(hop("https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2?X-Amz-Signature=x"));
        assert!(hop("https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x"));
        assert!(hop("https://github.com/MalteJ/p/releases/download/v1/p.thatch"));
        for bad in [
            "http://objects.githubusercontent.com/x",
            "https://objects.githubusercontent.com:444/x",
            "https://raw.githubusercontent.com/x",
            "https://evil.io/x",
            "https://x@release-assets.githubusercontent.com/x",
            "https://release-assets.githubusercontent.com.evil.io/x",
        ] {
            assert!(!hop(bad), "{bad}");
        }
    }

    #[test]
    fn checks_a_package_against_its_sha256() {
        let want = sha256_hex(b"package");
        assert_eq!(want.len(), 64);
        assert!(is_sha256(&want));
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        check_sha256(b"package", &want).unwrap();
        check_sha256(b"package", &want.to_uppercase()).unwrap();
        let e = check_sha256(b"packagf", &want).unwrap_err();
        assert!(e.starts_with("the package's SHA-256 is ") && e.ends_with(&format!("the index says {want}: it is not installed")), "{e}");
    }

    #[test]
    fn finds_updates() {
        let i = check_index(index()).unwrap();
        let up = |installed: &str, thatch: &str| update_for(&i, "maltej.feos", installed, thatch).map(|v| v["version"].as_str().unwrap().to_string());
        // 0.4.0 needs Thatch >= 9, 0.5.0 is not released: the newest for 0.1.2 is the rc
        assert_eq!(up("0.1.0", "0.1.2").as_deref(), Some("0.3.0-rc.1"));
        assert_eq!(up("0.2.0", "0.1.2").as_deref(), Some("0.3.0-rc.1"));
        assert_eq!(up("0.3.0-rc.1", "0.1.2"), None);
        assert_eq!(up("0.3.0", "0.1.2"), None, "older");
        assert_eq!(up("0.3.5", "9.0.0").as_deref(), Some("0.4.0"));
        assert_eq!(update_for(&i, "acme.none", "0.0.1", "0.1.2"), None, "nothing released");
        assert_eq!(update_for(&i, "acme.unknown", "0.0.1", "0.1.2"), None);
        assert!(version_of(entry(&i, "maltej.feos").unwrap(), "0.5.0").is_some_and(|v| !released(v)));
    }

    #[test]
    fn updates_alone_only_what_is_granted_already() {
        let m = |perms: Value| Manifest { id: "a.b".into(), version: "1.0.0".into(), manifest: json!({ "permissions": perms }), problems: vec![] };
        let read = json!({ "kube": [{ "group": "", "resources": ["pods"], "verbs": ["get", "list"] }] });
        let more = json!({ "kube": [{ "group": "", "resources": ["pods"], "verbs": ["get", "list", "delete"] }] });
        assert!(may_update_alone(&m(read.clone()), Some(&read)));
        assert!(may_update_alone(&m(json!({})), Some(&read)), "less is covered");
        assert!(!may_update_alone(&m(more), Some(&read)), "more asks");
        assert!(!may_update_alone(&m(read.clone()), None), "nothing granted asks");
        let mut bad = m(read.clone());
        bad.problems.push("x".into());
        assert!(!may_update_alone(&bad, Some(&read)));
    }
}
