// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! An object's life as text (ADR 0005), for the `timeline` tool: what its
//! metadata, its conditions, its containers and its events say happened,
//! in order. The window draws the same from the same sources; this is the
//! part that reads well as lines.

use serde_json::Value;

struct Moment {
    at: String,
    what: String,
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str().filter(|x| !x.is_empty())
}

/// life is the object's moments, oldest first, one per line, and what
/// holds now.
pub fn life(obj: &Value, events: &[Value]) -> String {
    let mut m: Vec<Moment> = Vec::new();
    let meta = &obj["metadata"];
    if let Some(t) = s(meta, "creationTimestamp") {
        let owner = meta["ownerReferences"].as_array().and_then(|o| o.first()).map(|o| format!(" by {} {}", o["kind"].as_str().unwrap_or(""), o["name"].as_str().unwrap_or(""))).unwrap_or_default();
        m.push(Moment { at: t.into(), what: format!("created{owner}") });
    }
    if let Some(t) = s(meta, "deletionTimestamp") {
        let fin = meta["finalizers"].as_array().map(|f| f.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default();
        m.push(Moment { at: t.into(), what: if fin.is_empty() { "deletion requested".into() } else { format!("deletion requested; held by finalizers {fin}") } });
    }
    let st = &obj["status"];
    for c in st["conditions"].as_array().into_iter().flatten() {
        let Some(t) = s(c, "lastTransitionTime") else { continue };
        let mut what = format!("condition {} became {}", c["type"].as_str().unwrap_or("?"), c["status"].as_str().unwrap_or("?"));
        if let Some(r) = s(c, "reason") {
            what.push_str(&format!(" ({r})"));
        }
        if let Some(msg) = s(c, "message") {
            what.push_str(&format!(": {msg}"));
        }
        m.push(Moment { at: t.into(), what });
    }
    let mut now: Vec<String> = Vec::new();
    for key in ["initContainerStatuses", "containerStatuses"] {
        for cs in st[key].as_array().into_iter().flatten() {
            let name = cs["name"].as_str().unwrap_or("?");
            for (state, word) in [(&cs["lastState"], "before"), (&cs["state"], "now")] {
                if let Some(r) = state.get("running")
                    && let Some(t) = s(r, "startedAt")
                {
                    m.push(Moment { at: t.into(), what: format!("container {name} started") });
                }
                if let Some(x) = state.get("terminated") {
                    if let Some(t) = s(x, "startedAt") {
                        m.push(Moment { at: t.into(), what: format!("container {name} started") });
                    }
                    if let Some(t) = s(x, "finishedAt") {
                        let mut what = format!("container {name} ended: {} (exit code {})", x["reason"].as_str().unwrap_or("?"), x["exitCode"]);
                        if let Some(msg) = s(x, "message") {
                            what.push_str(&format!(": {msg}"));
                        }
                        m.push(Moment { at: t.into(), what });
                    }
                }
                if word == "now"
                    && let Some(w) = state.get("waiting")
                {
                    now.push(format!("container {name} waits: {}{}", w["reason"].as_str().unwrap_or("?"), s(w, "message").map(|x| format!(": {x}")).unwrap_or_default()));
                }
            }
            if let Some(r) = cs["restartCount"].as_u64().filter(|r| *r > 0) {
                now.push(format!("container {name} restarted {r} times"));
            }
        }
    }
    for e in events {
        let at = s(e, "lastTimestamp").or_else(|| s(e, "eventTime")).or_else(|| s(e, "firstTimestamp")).or_else(|| s(&e["metadata"], "creationTimestamp"));
        let Some(at) = at else { continue };
        let count = e["count"].as_u64().filter(|c| *c > 1).map(|c| format!(" (×{c})")).unwrap_or_default();
        let from = s(&e["source"], "component").or_else(|| s(e, "reportingComponent")).map(|c| format!(" from {c}")).unwrap_or_default();
        m.push(Moment {
            at: at.into(),
            what: format!("event {} {}{from}: {}{count}", e["type"].as_str().unwrap_or("Normal"), e["reason"].as_str().unwrap_or(""), e["message"].as_str().unwrap_or("").trim()),
        });
    }
    m.sort_by(|a, b| a.at.cmp(&b.at));
    let mut out: Vec<String> = m.into_iter().map(|x| format!("{}  {}", x.at, x.what)).collect();
    if let Some(p) = s(st, "phase") {
        now.insert(0, format!("phase {p}"));
    }
    if !now.is_empty() {
        out.push(format!("now: {}", now.join("; ")));
    }
    if out.is_empty() {
        return "Nothing is known of its life: no times in its metadata or status, and no events.".into();
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tells_a_crashing_pods_life_in_order() {
        let pod = json!({
            "metadata": {"creationTimestamp": "2026-12-08T10:00:00Z", "ownerReferences": [{"kind": "ReplicaSet", "name": "web-1"}]},
            "status": {"phase": "Running",
                "conditions": [{"type": "Ready", "status": "False", "reason": "ContainersNotReady", "lastTransitionTime": "2026-12-08T10:00:05Z"}],
                "containerStatuses": [{"name": "app", "restartCount": 3,
                    "lastState": {"terminated": {"reason": "Error", "exitCode": 1, "startedAt": "2026-12-08T10:00:02Z", "finishedAt": "2026-12-08T10:00:04Z"}},
                    "state": {"waiting": {"reason": "CrashLoopBackOff", "message": "back-off 40s"}}}]}
        });
        let events = vec![json!({"type": "Warning", "reason": "BackOff", "message": "Back-off restarting failed container", "count": 5, "lastTimestamp": "2026-12-08T10:03:00Z", "source": {"component": "kubelet"}})];
        let t = life(&pod, &events);
        let lines: Vec<&str> = t.lines().collect();
        assert_eq!(lines[0], "2026-12-08T10:00:00Z  created by ReplicaSet web-1");
        assert_eq!(lines[1], "2026-12-08T10:00:02Z  container app started");
        assert_eq!(lines[2], "2026-12-08T10:00:04Z  container app ended: Error (exit code 1)");
        assert!(lines[3].contains("condition Ready became False (ContainersNotReady)"));
        assert!(lines[4].contains("event Warning BackOff from kubelet") && lines[4].ends_with("(×5)"));
        assert_eq!(lines[5], "now: phase Running; container app waits: CrashLoopBackOff: back-off 40s; container app restarted 3 times");
        assert!(life(&json!({}), &[]).starts_with("Nothing"));
    }
}
