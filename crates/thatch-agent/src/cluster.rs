// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! [`Cluster`], the one cluster a session reaches: the window's context.
//!
//! The app implements it on its `Kube` with the window's binding (ADR
//! 0002): each request takes the context from the window's current binding,
//! and one made after the window switched to another context is refused.
//! Tests implement it with canned answers.

use std::future::Future;
use std::pin::Pin;

use thatch_kube::{KubeRequest, KubeResponse};

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait Cluster: Send + Sync {
    /// request makes one request to the session's context's server, with
    /// the person's credentials, which never reach the session.
    fn request(&self, req: KubeRequest) -> BoxFut<'_, KubeResponse>;
}

/// get is a GET of a path, with a query.
pub fn get(path: &str, query: &[(&str, String)]) -> KubeRequest {
    KubeRequest {
        method: Some("GET".into()),
        path: path.into(),
        query: (!query.is_empty()).then(|| thatch_kube::request::Query::Pairs(query.iter().map(|(k, v)| (k.to_string(), v.clone())).collect())),
        headers: Some([("Accept".to_string(), "application/json".to_string())].into()),
        body: None,
    }
}

/// send is a request with a JSON body.
pub fn send(method: &str, path: &str, query: &[(&str, String)], content_type: &str, body: &serde_json::Value) -> KubeRequest {
    KubeRequest {
        method: Some(method.into()),
        path: path.into(),
        query: (!query.is_empty()).then(|| thatch_kube::request::Query::Pairs(query.iter().map(|(k, v)| (k.to_string(), v.clone())).collect())),
        headers: Some([("Accept".to_string(), "application/json".to_string()), ("Content-Type".to_string(), content_type.to_string())].into()),
        body: Some(body.to_string()),
    }
}

/// An answer read as JSON: the object, or the server's message.
pub fn json(r: &KubeResponse) -> Result<serde_json::Value, Failure> {
    let v: Option<serde_json::Value> = serde_json::from_str(&r.text).ok();
    if (200..300).contains(&r.status) {
        return v.ok_or_else(|| Failure { status: r.status, reason: String::new(), message: "the server's answer is not JSON".into() });
    }
    let (reason, message) = match &v {
        Some(s) => (s["reason"].as_str().unwrap_or("").to_string(), s["message"].as_str().unwrap_or("").to_string()),
        None => (String::new(), r.text.chars().take(500).collect()),
    };
    Err(Failure { status: r.status, reason, message })
}

/// A request the server refused, or that did not reach it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub status: u16,
    pub reason: String,
    pub message: String,
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let what = match self.status {
            502 => "Thatch cannot reach the cluster",
            403 => "Forbidden",
            404 => "Not found",
            409 => "Conflict",
            422 => "Invalid",
            401 => "Unauthorized",
            _ => "Failed",
        };
        if self.message.is_empty() { write!(f, "{what} ({})", self.status) } else { write!(f, "{what} ({}): {}", self.status, self.message) }
    }
}

#[cfg(test)]
pub mod fake {
    //! A cluster of canned answers, which records what it was asked.

    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    pub struct FakeCluster {
        /// (method, path without query) → (status, body).
        pub answers: Mutex<HashMap<(String, String), (u16, String)>>,
        pub asked: Mutex<Vec<KubeRequest>>,
    }

    impl FakeCluster {
        pub fn on(&self, method: &str, path: &str, status: u16, body: serde_json::Value) -> &Self {
            self.answers.lock().unwrap().insert((method.into(), path.into()), (status, body.to_string()));
            self
        }
        pub fn on_text(&self, method: &str, path: &str, status: u16, body: &str) -> &Self {
            self.answers.lock().unwrap().insert((method.into(), path.into()), (status, body.into()));
            self
        }
        pub fn asked(&self) -> Vec<(String, String, String)> {
            self.asked
                .lock()
                .unwrap()
                .iter()
                .map(|r| {
                    let q = match &r.query {
                        Some(thatch_kube::request::Query::Pairs(p)) => p.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&"),
                        _ => String::new(),
                    };
                    (r.method.clone().unwrap_or_default(), r.path.clone(), q)
                })
                .collect()
        }
        /// with_discovery answers discovery for a few core and apps kinds.
        pub fn with_discovery(self) -> Self {
            self.on(
                "GET",
                "/api/v1",
                200,
                serde_json::json!({"resources": [
                    {"name": "pods", "singularName": "pod", "namespaced": true, "kind": "Pod", "verbs": ["get","list","watch","create","delete","patch"], "shortNames": ["po"]},
                    {"name": "pods/log", "namespaced": true, "kind": "Pod", "verbs": ["get"]},
                    {"name": "secrets", "singularName": "secret", "namespaced": true, "kind": "Secret", "verbs": ["get","list","create","delete","patch"]},
                    {"name": "configmaps", "singularName": "configmap", "namespaced": true, "kind": "ConfigMap", "verbs": ["get","list","create","delete","patch"], "shortNames": ["cm"]},
                    {"name": "events", "singularName": "event", "namespaced": true, "kind": "Event", "verbs": ["get","list"], "shortNames": ["ev"]},
                    {"name": "namespaces", "singularName": "namespace", "namespaced": false, "kind": "Namespace", "verbs": ["get","list"], "shortNames": ["ns"]}
                ]}),
            );
            self.on("GET", "/apis", 200, serde_json::json!({"groups": [{"name": "apps", "preferredVersion": {"groupVersion": "apps/v1", "version": "v1"}}]}));
            self.on(
                "GET",
                "/apis/apps/v1",
                200,
                serde_json::json!({"resources": [
                    {"name": "deployments", "singularName": "deployment", "namespaced": true, "kind": "Deployment", "verbs": ["get","list","patch"], "shortNames": ["deploy"]},
                    {"name": "deployments/scale", "namespaced": true, "kind": "Scale", "verbs": ["get","patch"]}
                ]}),
            );
            self
        }
    }

    impl Cluster for FakeCluster {
        fn request(&self, req: KubeRequest) -> BoxFut<'_, KubeResponse> {
            let key = (req.method.clone().unwrap_or_else(|| "GET".into()), req.path.clone());
            self.asked.lock().unwrap().push(req);
            let a = self.answers.lock().unwrap().get(&key).cloned();
            Box::pin(async move {
                match a {
                    Some((status, text)) => KubeResponse { status, content_type: "application/json".into(), text },
                    None => KubeResponse::status(404, "NotFound", &format!("{} {} is not there", key.0, key.1)),
                }
            })
        }
    }
}
