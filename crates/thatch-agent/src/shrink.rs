// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What a tool answers about an object: without `managedFields`, without a
//! Secret's values, and within a budget of characters, with a hint how to
//! get more.

use serde_json::{Map, Value, json};

/// BUDGET is the most characters a tool answers with, about 6k tokens: the
/// CLI warns above 10k tokens (MAX_MCP_OUTPUT_TOKENS, docs env-vars).
pub const BUDGET: usize = 24_000;

/// The annotation `kubectl apply` keeps the whole object in, values and
/// all.
const LAST_APPLIED: &str = "kubectl.kubernetes.io/last-applied-configuration";

/// clean takes `managedFields` out of an object.
pub fn clean(obj: &mut Value) {
    if let Some(m) = obj.get_mut("metadata").and_then(Value::as_object_mut) {
        m.remove("managedFields");
    }
}

/// redact_secret leaves of a Secret its metadata, its type and the keys of
/// its data, never a value: `data` and `stringData` become the list of
/// their keys, and the annotation of `kubectl apply`, which holds them, is
/// taken out.
pub fn redact_secret(obj: &mut Value) {
    let Some(o) = obj.as_object_mut() else { return };
    let mut keys: Vec<String> = Vec::new();
    for field in ["data", "stringData"] {
        if let Some(Value::Object(m)) = o.remove(field) {
            keys.extend(m.keys().cloned());
        }
    }
    keys.sort();
    keys.dedup();
    o.insert("keys".into(), json!(keys));
    o.insert("values".into(), json!("not shown: Thatch never gives a Secret's values to Claude"));
    if let Some(a) = o.get_mut("metadata").and_then(|m| m.get_mut("annotations")).and_then(Value::as_object_mut) {
        a.remove(LAST_APPLIED);
    }
}

/// MASK starts a Secret's value as a diff shows it (src/plugin-host/diff.js,
/// maskSecrets): "••• (N bytes)", "••• (N bytes, changed)".
pub const MASK: &str = "•••";

fn value_bytes(v: &Value, field: &str) -> usize {
    let s = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
    if field == "data" {
        let t: String = s.chars().filter(|c| !c.is_whitespace()).collect();
        t.trim_end_matches('=').len() * 3 / 4
    } else {
        s.len()
    }
}

fn mask_of(v: &Value, field: &str, changed: bool) -> Value {
    if v.as_str().is_some_and(|s| s.starts_with(MASK)) {
        return v.clone();
    }
    Value::String(format!("{MASK} ({} bytes{})", value_bytes(v, field), if changed { ", changed" } else { "" }))
}

/// mask_secrets masks the values under `data` and `stringData` of a
/// Secret's before and after (either may be missing or null), as the
/// window's diff does: a value that changed is marked so after, without
/// either value. Other objects are left as they are.
pub fn mask_secrets(before: &mut Value, after: &mut Value) {
    let old: Map<String, Value> = ["data", "stringData"]
        .iter()
        .filter_map(|f| before.get(*f).and_then(Value::as_object).map(|m| m.iter().map(|(k, v)| (format!("{f}/{k}"), v.clone())).collect::<Vec<_>>()))
        .flatten()
        .collect();
    for (obj, is_after) in [(before, false), (after, true)] {
        let Some(o) = obj.as_object_mut() else { continue };
        for field in ["data", "stringData"] {
            if let Some(Value::Object(m)) = o.get_mut(field) {
                for (k, v) in m.iter_mut() {
                    let changed = is_after && old.get(&format!("{field}/{k}")).is_some_and(|b| b != v);
                    *v = mask_of(v, field, changed);
                }
            }
        }
    }
}

/// for_session is an object as the session sees it.
pub fn for_session(mut obj: Value, secret: bool) -> Value {
    clean(&mut obj);
    if secret {
        redact_secret(&mut obj);
    }
    obj
}

/// cut shortens a text to the budget, at a line's end, and says what was
/// left out and how to get it.
pub fn cut(text: &str, budget: usize, hint: &str) -> String {
    if text.len() <= budget {
        return text.to_string();
    }
    let mut end = budget;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let end = text[..end].rfind('\n').unwrap_or(end);
    let left = text[end..].lines().count();
    format!("{}\n… {left} more lines left out ({} of {} characters shown). {hint}", &text[..end], end, text.len())
}

/// cut_head is cut for a log: the last lines are what matter.
pub fn cut_head(text: &str, budget: usize, hint: &str) -> String {
    if text.len() <= budget {
        return text.to_string();
    }
    let mut start = text.len() - budget;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let start = text[start..].find('\n').map_or(start, |i| start + i + 1);
    let left = text[..start].lines().count();
    format!("… {left} earlier lines left out. {hint}\n{}", &text[start..])
}

/// age is how long ago an RFC 3339 time was, as kubectl says it: 5m, 3h, 2d.
pub fn age(ts: &str, now: jiff::Timestamp) -> String {
    let Ok(t) = ts.parse::<jiff::Timestamp>() else { return String::new() };
    let s = (now.as_second() - t.as_second()).max(0);
    match s {
        0..120 => format!("{s}s"),
        120..7200 => format!("{}m", s / 60),
        7200..172_800 => format!("{}h", s / 3600),
        _ => format!("{}d", s / 86_400),
    }
}

/// summary is one line of state for an object in a list: its phase, its
/// Ready condition, its replicas, or a container that waits or failed.
pub fn summary(obj: &Value) -> String {
    let st = &obj["status"];
    let mut parts: Vec<String> = Vec::new();
    if obj["metadata"]["deletionTimestamp"].is_string() {
        parts.push("Terminating".into());
    }
    if let Some(p) = st["phase"].as_str() {
        parts.push(p.into());
    }
    for cs in st["containerStatuses"].as_array().into_iter().flatten() {
        if let Some(w) = cs["state"]["waiting"]["reason"].as_str() {
            parts.push(format!("{}: {w}", cs["name"].as_str().unwrap_or("?")));
        }
        if let Some(r) = cs["restartCount"].as_u64().filter(|r| *r > 0) {
            parts.push(format!("{}: {r} restarts", cs["name"].as_str().unwrap_or("?")));
        }
    }
    if let (Some(want), have) = (obj["spec"]["replicas"].as_u64(), st["readyReplicas"].as_u64().unwrap_or(0)) {
        parts.push(format!("{have}/{want} ready"));
    }
    for c in st["conditions"].as_array().into_iter().flatten() {
        let t = c["type"].as_str().unwrap_or("");
        if matches!(t, "Ready" | "Available") || (c["status"] == "False" && t.ends_with("Ready")) {
            let mut s = format!("{t}={}", c["status"].as_str().unwrap_or("?"));
            if c["status"] != "True"
                && let Some(r) = c["reason"].as_str()
            {
                s.push_str(&format!(" ({r})"));
            }
            parts.push(s);
        }
    }
    parts.join(", ")
}

/// list_rows is a list as rows: namespace, name, age and summary; Secrets
/// with the keys of their data.
pub fn list_rows(items: &[Value], secret: bool, now: jiff::Timestamp) -> Vec<Map<String, Value>> {
    items
        .iter()
        .map(|it| {
            let m = &it["metadata"];
            let mut row = Map::new();
            if let Some(ns) = m["namespace"].as_str() {
                row.insert("namespace".into(), json!(ns));
            }
            row.insert("name".into(), m["name"].clone());
            row.insert("age".into(), json!(age(m["creationTimestamp"].as_str().unwrap_or(""), now)));
            if secret {
                row.insert("type".into(), it["type"].clone());
                let mut keys: Vec<&String> = it["data"].as_object().map(|d| d.keys().collect()).unwrap_or_default();
                keys.sort();
                row.insert("keys".into(), json!(keys));
            } else {
                let s = summary(it);
                if !s.is_empty() {
                    row.insert("status".into(), json!(s));
                }
            }
            row
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret() -> Value {
        json!({
            "apiVersion": "v1", "kind": "Secret", "type": "Opaque",
            "metadata": {"name": "db", "namespace": "a", "managedFields": [{"manager": "x"}],
                "annotations": {LAST_APPLIED: "{\"data\":{\"password\":\"aHVudGVyMg==\"}}", "team": "x"}},
            "data": {"password": "aHVudGVyMg==", "user": "YWRtaW4="},
            "stringData": {"token": "plain-secret"}
        })
    }

    #[test]
    fn a_secret_keeps_its_keys_and_loses_its_values() {
        let s = for_session(secret(), true);
        let text = s.to_string();
        for v in ["aHVudGVyMg==", "YWRtaW4=", "plain-secret", "managedFields", LAST_APPLIED] {
            assert!(!text.contains(v), "{v} is in {text}");
        }
        assert_eq!(s["keys"], json!(["password", "token", "user"]));
        assert_eq!(s["metadata"]["annotations"]["team"], "x");
        let rows = list_rows(&[secret()], true, jiff::Timestamp::now());
        let text = serde_json::to_string(&rows).unwrap();
        assert!(!text.contains("aHVudGVyMg==") && text.contains("password"), "{text}");
    }

    #[test]
    fn other_objects_lose_only_managed_fields() {
        let o = for_session(json!({"kind": "ConfigMap", "metadata": {"name": "c", "managedFields": []}, "data": {"a": "b"}}), false);
        assert_eq!(o, json!({"kind": "ConfigMap", "metadata": {"name": "c"}, "data": {"a": "b"}}));
    }

    #[test]
    fn cuts_within_the_budget() {
        let text: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        let c = cut(&text, 100, "Ask for less.");
        assert!(c.len() < 200 && c.contains("more lines left out") && c.ends_with("Ask for less."), "{c}");
        let h = cut_head(&text, 100, "Use tail.");
        assert!(h.starts_with("…") && h.trim_end().ends_with("line 999"), "{h}");
        assert_eq!(cut("short", 100, "x"), "short");
    }

    #[test]
    fn summarises_states() {
        let pod = json!({"metadata": {}, "status": {"phase": "Running", "containerStatuses": [{"name": "app", "restartCount": 4, "state": {"waiting": {"reason": "CrashLoopBackOff"}}}],
            "conditions": [{"type": "Ready", "status": "False", "reason": "ContainersNotReady"}]}});
        assert_eq!(summary(&pod), "Running, app: CrashLoopBackOff, app: 4 restarts, Ready=False (ContainersNotReady)");
        let d = json!({"metadata": {}, "spec": {"replicas": 3}, "status": {"readyReplicas": 2}});
        assert_eq!(summary(&d), "2/3 ready");
        let now: jiff::Timestamp = "2026-12-08T12:00:00Z".parse().unwrap();
        assert_eq!(age("2026-12-08T11:00:00Z", now), "60m");
        assert_eq!(age("2026-12-01T12:00:00Z", now), "7d");
    }
}
