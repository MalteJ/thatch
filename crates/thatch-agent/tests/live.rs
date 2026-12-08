// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The tools against a real cluster, ignored by default:
//!
//! ```text
//! THATCH_LIVE_KUBECONFIG=~/.kube/x.yaml THATCH_LIVE_NAMESPACE=ns \
//!   cargo test -p thatch-agent --test live -- --ignored --nocapture
//! ```
//!
//! It reads, runs `propose_change` as dry runs, rejects one and sees that
//! nothing was made, then applies and deletes one ConfigMap of its own,
//! `zz-thatch-claude`, in that namespace.

use std::sync::{Arc, Mutex};

use http_body_util::BodyExt;
use serde_json::{json, Value};
use thatch_agent::approvals::QueueEvent;
use thatch_agent::cluster::BoxFut;
use thatch_agent::tools::Toolbox;
use thatch_agent::{Approvals, Cluster, Decision};
use thatch_kube::request::Outgoing;
use thatch_kube::{KubeRequest, KubeResponse};

struct Live(kube::Client);

impl Cluster for Live {
    fn request(&self, req: KubeRequest) -> BoxFut<'_, KubeResponse> {
        Box::pin(async move {
            let out = match Outgoing::from_request(&req) {
                Ok(o) => o,
                Err(r) => return r,
            };
            let res = self.0.send(out.build().unwrap()).await.expect("the cluster answers");
            let status = res.status().as_u16();
            let ct = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
            let body = res.into_body().collect().await.unwrap().to_bytes();
            KubeResponse { status, content_type: ct, text: String::from_utf8_lossy(&body).into_owned() }
        })
    }
}

const NAME: &str = "zz-thatch-claude";

#[tokio::test]
#[ignore]
async fn against_a_cluster() {
    let path = std::env::var("THATCH_LIVE_KUBECONFIG").expect("THATCH_LIVE_KUBECONFIG");
    let ns = std::env::var("THATCH_LIVE_NAMESPACE").expect("THATCH_LIVE_NAMESPACE");
    let kc = kube::config::Kubeconfig::read_from(&path).unwrap();
    let config = kube::Config::from_custom_kubeconfig(kc, &Default::default()).await.unwrap();
    let cluster = Arc::new(Live(kube::Client::try_from(config).unwrap()));

    let seen: Arc<Mutex<Vec<QueueEvent>>> = Arc::default();
    let s = seen.clone();
    let q = Approvals::new(Arc::new(move |e| s.lock().unwrap().push(e)));
    let t = Arc::new(Toolbox::new(cluster.clone(), "live", &ns, false, true, vec![], None, vec![], q.clone()));
    let call = |name: &'static str, a: Value| {
        let t = t.clone();
        async move {
            let r = t.call(name, &a).await;
            println!("--- {name} {a}\n{}{}\n", if r.is_error { "ERROR " } else { "" }, r.text.chars().take(700).collect::<String>());
            r
        }
    };
    // The next card, once it is asked.
    let card = |seen: Arc<Mutex<Vec<QueueEvent>>>| async move {
        for _ in 0..200 {
            if let Some(QueueEvent::Approval { item }) = seen.lock().unwrap().drain(..).find(|e| matches!(e, QueueEvent::Approval { .. })) {
                return item;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("no card");
    };

    // reads
    assert!(!call("who_am_i", json!({})).await.is_error);
    assert!(call("list_kinds", json!({})).await.text.contains("configmaps"));
    assert!(!call("list", json!({"kind": "pods", "namespace": ns})).await.is_error);
    let secrets = call("list", json!({"kind": "secrets", "namespace": ns})).await;
    assert!(!secrets.is_error);
    assert!(!call("events", json!({"namespace": ns, "warningsOnly": true})).await.is_error);
    assert!(call("can_i", json!({"verb": "create", "kind": "configmaps", "namespace": ns})).await.text.contains("yes"));
    // A Secret's values never come back.
    let list: Value = cluster_get(&cluster, &format!("/api/v1/namespaces/{ns}/secrets")).await;
    if let Some(sec) = list["items"].as_array().and_then(|a| a.first()) {
        let name = sec["metadata"]["name"].as_str().unwrap();
        let got = call("get", json!({"kind": "Secret", "name": name, "namespace": ns})).await;
        for v in sec["data"].as_object().into_iter().flat_map(|m| m.values()) {
            let v = v.as_str().unwrap();
            if v.len() > 3 {
                assert!(!got.text.contains(v), "a Secret value leaked");
            }
        }
        assert!(got.text.contains("keys"));
    }

    // propose_change: a create, as a dry run; rejected, nothing is made.
    let create = json!({"op": "create", "reason": "A test of Thatch's Claude Agent; it is deleted again.",
        "object": {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": NAME, "namespace": ns}, "data": {"made-by": "thatch-agent live test"}}});
    let t1 = t.clone();
    let c1 = create.clone();
    let h = tokio::spawn(async move { t1.call("propose_change", &c1).await });
    let item = card(seen.clone()).await;
    assert_eq!(item.kind, "change");
    assert!(item.data["after"]["metadata"]["uid"].is_string(), "the dry run's answer is the object the server would make");
    q.decide(&item.id, Decision::Reject { message: "only a test".into() }).unwrap();
    let r = h.await.unwrap();
    assert!(r.is_error && r.text.contains("rejected"), "{}", r.text);
    assert_eq!(status(&cluster, &format!("/api/v1/namespaces/{ns}/configmaps/{NAME}")).await, 404, "a rejected create made nothing");

    // a patch of an object that is there, as a dry run only: rejected.
    let p = json!({"op": "patch", "reason": "Only a dry run.", "target": {"kind": "Namespace", "name": ns},
        "patch": {"metadata": {"labels": {"thatch-claude-dry-run": "yes"}}}});
    let t2 = t.clone();
    let h = tokio::spawn(async move { t2.call("propose_change", &p).await });
    let item = card(seen.clone()).await;
    assert_eq!(item.data["after"]["metadata"]["labels"]["thatch-claude-dry-run"], "yes");
    q.decide(&item.id, Decision::Reject { message: String::new() }).unwrap();
    assert!(h.await.unwrap().is_error);
    let nsobj: Value = cluster_get(&cluster, &format!("/api/v1/namespaces/{ns}")).await;
    assert!(nsobj["metadata"]["labels"]["thatch-claude-dry-run"].is_null(), "the dry run changed nothing");

    // Applied: made; then deleted.
    let t3 = t.clone();
    let h = tokio::spawn(async move { t3.call("propose_change", &create).await });
    let item = card(seen.clone()).await;
    q.decide(&item.id, Decision::Apply).unwrap();
    let r = h.await.unwrap();
    println!("--- applied\n{}\n", r.text);
    assert!(!r.is_error, "{}", r.text);
    assert_eq!(status(&cluster, &format!("/api/v1/namespaces/{ns}/configmaps/{NAME}")).await, 200);
    let del = json!({"op": "delete", "reason": "Clean up the test's ConfigMap.", "target": {"kind": "ConfigMap", "name": NAME, "namespace": ns}});
    let t4 = t.clone();
    let h = tokio::spawn(async move { t4.call("propose_change", &del).await });
    let item = card(seen.clone()).await;
    q.decide(&item.id, Decision::Apply).unwrap();
    let r = h.await.unwrap();
    println!("--- deleted\n{}\n", r.text);
    assert!(!r.is_error, "{}", r.text);
    assert_eq!(status(&cluster, &format!("/api/v1/namespaces/{ns}/configmaps/{NAME}")).await, 404);

    // A read-only toolbox proposes nothing.
    let ro = Toolbox::new(cluster.clone(), "live", &ns, true, true, vec![], None, vec![], Approvals::new(Arc::new(|_| {})));
    let r = ro.call("propose_change", &json!({"op": "delete", "reason": "x", "target": {"kind": "ConfigMap", "name": NAME, "namespace": ns}})).await;
    assert!(r.is_error && r.text.contains("read-only"));
}

async fn cluster_get(c: &Arc<Live>, path: &str) -> Value {
    let r = c.request(thatch_agent::cluster::get(path, &[])).await;
    serde_json::from_str(&r.text).unwrap()
}

async fn status(c: &Arc<Live>, path: &str) -> u16 {
    c.request(thatch_agent::cluster::get(path, &[])).await.status
}
