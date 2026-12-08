// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Against a real cluster, read only: contexts, connect, a list, a watch
//! that is cancelled, the allowlist, and an exec plugin, faked here, that
//! hands out the kubeconfig's own token.
//!
//! It runs only when `THATCH_IT_KUBECONFIG` names a kubeconfig whose
//! current context's user has a static token, and its server's CA in
//! `certificate-authority-data`:
//!
//! ```text
//! THATCH_IT_KUBECONFIG=~/.kube/feos-sandboxes.yaml cargo test -p thatch-kube --test cluster -- --nocapture
//! ```
//!
//! It only GETs, watches, and POSTs a `SelfSubjectReview`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use thatch_kube::env::Env;
use thatch_kube::{CancellationToken, ExecSink, Kube, KubeOptions, KubeRequest, NoKeyStore, StreamEvent};

fn kubeconfig() -> Option<String> {
    std::env::var("THATCH_IT_KUBECONFIG").ok().filter(|s| !s.is_empty())
}

async fn kube(kubeconfig: &str, data: &std::path::Path) -> Kube {
    let mut env = Env::from_process();
    env.set("KUBECONFIG", kubeconfig);
    let mut o = KubeOptions::new(data.to_path_buf(), Arc::new(NoKeyStore));
    o.env = Some(env);
    o.wsl = false;
    o.watch = false;
    Kube::new(o).await
}

fn get(path: &str) -> KubeRequest {
    KubeRequest { path: path.into(), headers: Some([("Accept".to_string(), "application/json".to_string())].into()), ..Default::default() }
}

fn lines() -> (ExecSink, Arc<Mutex<Vec<String>>>) {
    let l: Arc<Mutex<Vec<String>>> = Arc::default();
    let l2 = l.clone();
    (Arc::new(move |s: &str| l2.lock().unwrap().push(s.to_string())), l)
}

/// The current context's server, CA and token, from the kubeconfig.
fn server_ca_token(path: &str) -> (String, String, String) {
    let kc = kube::config::Kubeconfig::read_from(path).unwrap();
    let cur = kc.current_context.clone().unwrap();
    let ctx = kc.contexts.iter().find(|c| c.name == cur).unwrap().context.clone().unwrap();
    let cl = kc.clusters.iter().find(|c| c.name == ctx.cluster).unwrap().cluster.clone().unwrap();
    let user = kc.auth_infos.iter().find(|u| Some(&u.name) == ctx.user.as_ref()).unwrap().auth_info.clone().unwrap();
    use secrecy::ExposeSecret;
    let token = user.token.expect("a static token").expose_secret().to_string();
    (cl.server.unwrap(), cl.certificate_authority_data.unwrap(), token)
}

#[tokio::test]
async fn against_a_real_cluster() {
    let Some(path) = kubeconfig() else {
        eprintln!("THATCH_IT_KUBECONFIG is not set; skipped");
        return;
    };
    let data = tempfile::tempdir().unwrap();
    let k = kube(&path, data.path()).await;
    let (server, ca, token) = server_ca_token(&path);

    // The contexts, without the token.
    let st = k.state();
    let name = st.current.clone().expect("a current context");
    println!("contexts: {:?}", st.contexts.iter().map(|c| &c.name).collect::<Vec<_>>());
    let json = serde_json::to_string(&st).unwrap();
    assert!(!json.contains(&token), "the token is in ContextsState");
    assert!(!json.contains(&ca), "the CA data is in ContextsState");
    let ctx = st.contexts.iter().find(|c| c.name == name).unwrap();
    assert_eq!(ctx.server, server);
    assert!(!ctx.exec);

    // Connect.
    let sink = thatch_kube::no_sink();
    let c = k.connect(&name, &sink).await;
    println!("connect: {}", serde_json::to_string(&c).unwrap());
    match &c {
        thatch_kube::ConnectResult::Ok { version, .. } => assert!(version.as_deref().is_some_and(|v| v.starts_with('v'))),
        other => panic!("connect failed: {other:?}"),
    }

    // A list.
    let r = k.request(&name, &get("/api/v1/namespaces"), &sink).await;
    assert_eq!(r.status, 200, "{}", r.text);
    assert!(r.content_type.starts_with("application/json"));
    let list: serde_json::Value = serde_json::from_str(&r.text).unwrap();
    assert_eq!(list["kind"], "NamespaceList");
    println!("namespaces: {}", list["items"].as_array().unwrap().len());

    // A watch of events: a chunk, then cancelled.
    let cancel = CancellationToken::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = {
        let (k, name, cancel) = (k.clone(), name.clone(), cancel.clone());
        tokio::spawn(async move {
            let req = KubeRequest { path: "/api/v1/events".into(), query: Some(serde_json::from_value(serde_json::json!({"watch": true})).unwrap()), ..Default::default() };
            k.stream(&name, &req, &thatch_kube::no_sink(), &cancel, |e| tx.send(e).is_ok()).await;
        })
    };
    let first = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.unwrap().unwrap();
    assert!(matches!(first, StreamEvent::Start { status: 200, .. }), "{first:?}");
    let chunk = tokio::time::timeout(Duration::from_secs(30), rx.recv()).await.expect("a chunk of the watch").unwrap();
    match &chunk {
        StreamEvent::Chunk { text } => {
            println!("watch chunk: {}…", text.chars().take(80).collect::<String>());
            assert!(text.contains("\"type\":\"ADDED\""));
        }
        other => panic!("{other:?}"),
    }
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("the watch ends when cancelled").unwrap();
    let mut rest = Vec::new();
    while let Ok(e) = rx.try_recv() {
        rest.push(e);
    }
    assert_eq!(rest.last(), Some(&StreamEvent::End));

    // Paths outside the allowlist.
    for p in ["/metrics", "/healthz", "/api/../logs"] {
        let r = k.request(&name, &get(p), &sink).await;
        assert_eq!(r.status, 400, "{p}");
        assert!(r.text.contains("is not allowed"));
    }

    exec_plugin(&server, &ca, &token).await;
}

/// A fake exec plugin hands out the kubeconfig's token: a wrong one at
/// its first run, so that the 401 runs it again, then the right one with
/// an hour to live, which is cached.
async fn exec_plugin(server: &str, ca: &str, token: &str) {
    let dir = tempfile::tempdir().unwrap();
    let counter = dir.path().join("runs");
    let info = dir.path().join("exec-info.json");
    let plugin = dir.path().join("fake-plugin");
    let expires = (jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1)).to_string();
    std::fs::write(
        &plugin,
        format!(
            r#"#!/bin/sh
n=$(cat "$COUNTER" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$COUNTER"
printf '%s' "$KUBERNETES_EXEC_INFO" > "$INFO"
echo "fake-plugin: run $n" >&2
echo "fake-plugin: open https://login.example/device and enter ABCD-1234" >&2
if [ $n -eq 1 ]; then t=not-the-token; else t="$FAKE_TOKEN"; fi
printf '{{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1","status":{{"token":"%s","expirationTimestamp":"{expires}"}}}}\n' "$t"
"#
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&plugin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let kc = dir.path().join("exec.yaml");
    std::fs::write(
        &kc,
        serde_json::json!({
            "apiVersion": "v1", "kind": "Config", "current-context": "exec",
            "clusters": [{"name": "c", "cluster": {"server": server, "certificate-authority-data": ca}}],
            "users": [{"name": "u", "user": {"exec": {
                "apiVersion": "client.authentication.k8s.io/v1",
                "command": "./fake-plugin",
                "interactiveMode": "IfAvailable",
                "provideClusterInfo": true,
                "env": [
                    {"name": "FAKE_TOKEN", "value": token},
                    {"name": "COUNTER", "value": counter.to_str().unwrap()},
                    {"name": "INFO", "value": info.to_str().unwrap()},
                ],
            }}}],
            "contexts": [{"name": "exec", "context": {"cluster": "c", "user": "u"}}],
        })
        .to_string(),
    )
    .unwrap();

    let data = tempfile::tempdir().unwrap();
    let k = kube(kc.to_str().unwrap(), data.path()).await;
    let st = k.state();
    assert!(st.contexts[0].exec);
    assert_eq!(st.contexts[0].exec_command.as_deref(), Some("fake-plugin"));
    assert!(!serde_json::to_string(&st).unwrap().contains(token));

    let runs = || std::fs::read_to_string(&counter).unwrap_or_default().trim().parse::<u32>().unwrap_or(0);
    let (sink, seen) = lines();
    let c = k.connect("exec", &sink).await;
    println!("exec connect: {}", serde_json::to_string(&c).unwrap());
    assert!(matches!(c, thatch_kube::ConnectResult::Ok { .. }), "{c:?}");
    assert_eq!(runs(), 2, "the 401 of the first token runs the plugin again");
    println!("exec stderr: {:?}", seen.lock().unwrap());
    assert_eq!(seen.lock().unwrap().len(), 4);
    assert!(seen.lock().unwrap().contains(&"fake-plugin: open https://login.example/device and enter ABCD-1234".to_string()));

    let info: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&info).unwrap()).unwrap();
    assert_eq!(info["spec"]["cluster"]["server"], server);
    assert_eq!(info["spec"]["interactive"], false);

    // Cached: more requests, no more runs.
    for _ in 0..3 {
        let r = k.request("exec", &get("/api/v1/namespaces?limit=1"), &sink).await;
        assert_eq!(r.status, 200, "{}", r.text);
    }
    assert_eq!(runs(), 2);
}
