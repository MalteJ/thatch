// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The kinds the session's cluster serves, read once per session from
//! discovery (the core group and each group's preferred version), and how
//! a name Claude gives (`Deployment`, `deploy`, `deployments.apps`,
//! `apps/v1 Deployment`) resolves to one of them.

use serde::Serialize;

use crate::cluster::{Cluster, get, json};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Kind {
    pub group: String,
    pub version: String,
    pub kind: String,
    pub plural: String,
    pub singular: String,
    pub namespaced: bool,
    pub verbs: Vec<String>,
    pub short_names: Vec<String>,
}

impl Kind {
    pub fn api_version(&self) -> String {
        if self.group.is_empty() { self.version.clone() } else { format!("{}/{}", self.group, self.version) }
    }

    /// path is the path of the kind's objects in a namespace (or all), or of
    /// one object.
    /// A namespace or name with a character that cannot be in one (`/`,
    /// `?`, `#`, `%`, a space) is made harmless: the server finds nothing.
    pub fn path(&self, namespace: Option<&str>, name: Option<&str>) -> String {
        let namespace = namespace.map(segment);
        let name = name.map(segment);
        let (namespace, name) = (namespace.as_deref(), name.as_deref());
        let base = if self.group.is_empty() { format!("/api/{}", self.version) } else { format!("/apis/{}/{}", self.group, self.version) };
        let mut p = match (self.namespaced, namespace.filter(|n| !n.is_empty())) {
            (true, Some(ns)) => format!("{base}/namespaces/{ns}/{}", self.plural),
            _ => format!("{base}/{}", self.plural),
        };
        if let Some(n) = name {
            p.push('/');
            p.push_str(n);
        }
        p
    }

    /// is_secret says whether this is the core Secret, whose values never
    /// reach the session.
    pub fn is_secret(&self) -> bool {
        self.group.is_empty() && self.plural == "secrets"
    }

    pub fn label(&self) -> String {
        if self.group.is_empty() { self.kind.clone() } else { format!("{}.{}", self.kind, self.group) }
    }
}

fn segment(s: &str) -> String {
    s.chars().map(|c| if matches!(c, '/' | '?' | '#' | '%' | '\\') || c.is_whitespace() || c.is_control() { '_' } else { c }).collect()
}

/// discover reads the kinds of the cluster. A group whose version cannot be
/// read is left out, as kubectl leaves it out.
pub async fn discover(c: &dyn Cluster) -> Result<Vec<Kind>, String> {
    let mut kinds = Vec::new();
    let core = json(&c.request(get("/api/v1", &[])).await).map_err(|e| format!("discovery: {e}"))?;
    add(&mut kinds, "", "v1", &core);
    let groups = json(&c.request(get("/apis", &[])).await).map_err(|e| format!("discovery: {e}"))?;
    for g in groups["groups"].as_array().into_iter().flatten() {
        let (Some(name), Some(gv)) = (g["name"].as_str(), g["preferredVersion"]["groupVersion"].as_str()) else { continue };
        let version = gv.rsplit('/').next().unwrap_or("");
        if let Ok(list) = json(&c.request(get(&format!("/apis/{gv}"), &[])).await) {
            add(&mut kinds, name, version, &list);
        }
    }
    Ok(kinds)
}

fn add(out: &mut Vec<Kind>, group: &str, version: &str, list: &serde_json::Value) {
    let strs = |v: &serde_json::Value| v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect::<Vec<_>>();
    for r in list["resources"].as_array().into_iter().flatten() {
        let Some(plural) = r["name"].as_str() else { continue };
        if plural.contains('/') {
            continue;
        }
        let kind = r["kind"].as_str().unwrap_or("").to_string();
        let singular = r["singularName"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| kind.to_lowercase());
        out.push(Kind {
            group: group.into(),
            version: version.into(),
            kind,
            plural: plural.into(),
            singular,
            namespaced: r["namespaced"].as_bool().unwrap_or(false),
            verbs: strs(&r["verbs"]),
            short_names: strs(&r["shortNames"]),
        });
    }
}

/// resolve finds the kind a name means: a kind, plural, singular or short
/// name, optionally `.group`-qualified, or an `apiVersion` and a kind
/// separated by a space. Without a group, the core group wins; else a name
/// that several groups serve is ambiguous, and the answer lists them.
pub fn resolve<'a>(kinds: &'a [Kind], name: &str) -> Result<&'a Kind, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("no kind was given".into());
    }
    let (api_version, rest) = match name.split_once(' ') {
        Some((av, k)) => (Some(av.trim()), k.trim()),
        None => (None, name),
    };
    let (word, group) = match (api_version, rest.split_once('.')) {
        (Some(av), _) => (rest, Some(av.rsplit_once('/').map_or("", |(g, _)| g))),
        (None, Some((w, g))) => (w, Some(g)),
        (None, None) => (rest, None),
    };
    let w = word.to_lowercase();
    let hits: Vec<&Kind> = kinds
        .iter()
        .filter(|k| group.is_none_or(|g| k.group == g))
        .filter(|k| k.kind.to_lowercase() == w || k.plural == w || k.singular == w || k.short_names.iter().any(|s| *s == w))
        .collect();
    match hits.as_slice() {
        [] => Err(format!("the cluster serves no kind {name:?}; list_kinds shows what it serves")),
        [one] => Ok(one),
        many => match many.iter().find(|k| k.group.is_empty()) {
            Some(core) if group.is_none() => Ok(core),
            _ => Err(format!(
                "{name:?} is ambiguous: {}; name it with its group, e.g. {:?}",
                many.iter().map(|k| k.label()).collect::<Vec<_>>().join(", "),
                format!("{}.{}", many[0].plural, many[0].group)
            )),
        },
    }
}

/// by_api_version finds a kind by an object's apiVersion and kind.
pub fn by_api_version<'a>(kinds: &'a [Kind], api_version: &str, kind: &str) -> Option<&'a Kind> {
    let (group, version) = api_version.rsplit_once('/').unwrap_or(("", api_version));
    kinds.iter().find(|k| k.group == group && k.kind == kind && k.version == version).or_else(|| kinds.iter().find(|k| k.group == group && k.kind == kind))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cluster::fake::FakeCluster;

    #[tokio::test]
    async fn discovers_and_resolves() {
        let c = FakeCluster::default().with_discovery();
        let kinds = discover(&c).await.unwrap();
        assert_eq!(kinds.len(), 6, "subresources are left out");
        assert_eq!(resolve(&kinds, "deploy").unwrap().kind, "Deployment");
        assert_eq!(resolve(&kinds, "Deployment").unwrap().group, "apps");
        assert_eq!(resolve(&kinds, "deployments.apps").unwrap().plural, "deployments");
        assert_eq!(resolve(&kinds, "apps/v1 Deployment").unwrap().plural, "deployments");
        assert_eq!(resolve(&kinds, "po").unwrap().kind, "Pod");
        assert!(resolve(&kinds, "Secret").unwrap().is_secret());
        assert!(resolve(&kinds, "Widget").unwrap_err().contains("list_kinds"));
        let d = resolve(&kinds, "deployment").unwrap();
        assert_eq!(d.path(Some("a"), Some("b")), "/apis/apps/v1/namespaces/a/deployments/b");
        assert_eq!(d.path(Some("a"), Some("b?dryRun=None")), "/apis/apps/v1/namespaces/a/deployments/b_dryRun=None");
        let ns = resolve(&kinds, "ns").unwrap();
        assert_eq!(ns.path(Some("x"), Some("y")), "/api/v1/namespaces/y");
        assert_eq!(by_api_version(&kinds, "v1", "ConfigMap").unwrap().plural, "configmaps");
    }

    #[test]
    fn an_ambiguous_name_lists_the_groups() {
        let k = |g: &str| Kind { group: g.into(), version: "v1".into(), kind: "Machine".into(), plural: "machines".into(), singular: "machine".into(), namespaced: true, verbs: vec![], short_names: vec![] };
        let kinds = vec![k("compute.ironcore.dev"), k("cluster.x-k8s.io")];
        let e = resolve(&kinds, "Machine").unwrap_err();
        assert!(e.contains("Machine.compute.ironcore.dev") && e.contains("Machine.cluster.x-k8s.io"), "{e}");
        assert_eq!(resolve(&kinds, "machines.cluster.x-k8s.io").unwrap().group, "cluster.x-k8s.io");
    }
}
