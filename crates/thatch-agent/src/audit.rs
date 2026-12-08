// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The audit of a session: every tool call, with its parameters and its
//! result, in order, shown in the panel. Kept in memory for the session,
//! without secrets: a Secret's values in a proposal are left out, and so
//! are long results.

use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Value, json};

/// Entries kept per session; the oldest go first.
const KEEP: usize = 500;
/// A result is kept up to this many characters.
const RESULT: usize = 2_000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: u64,
    pub at: String,
    pub tool: String,
    pub params: Value,
    pub result: String,
    pub is_error: bool,
    pub ms: u64,
}

#[derive(Clone, Default)]
pub struct Audit {
    entries: Arc<Mutex<(u64, Vec<Entry>)>>,
}

/// redact leaves a Secret's values out of parameters: wherever an object
/// says it is a Secret, its `data` and `stringData` keep only their keys.
pub fn redact(v: &Value) -> Value {
    match v {
        Value::Object(m) => {
            let secret = m.get("kind").and_then(Value::as_str) == Some("Secret");
            let mut out = serde_json::Map::new();
            for (k, x) in m {
                if secret && (k == "data" || k == "stringData") {
                    let keys: Vec<&String> = x.as_object().map(|o| o.keys().collect()).unwrap_or_default();
                    out.insert(k.clone(), json!({ "keys": keys, "values": "left out" }));
                } else {
                    out.insert(k.clone(), redact(x));
                }
            }
            Value::Object(out)
        }
        Value::Array(a) => Value::Array(a.iter().map(redact).collect()),
        other => other.clone(),
    }
}

impl Audit {
    pub fn record(&self, tool: &str, params: &Value, result: &str, is_error: bool, ms: u64) -> Entry {
        let mut g = self.entries.lock().unwrap();
        g.0 += 1;
        let mut r: String = result.chars().take(RESULT).collect();
        if r.len() < result.len() {
            r.push_str(" …");
        }
        let e = Entry { seq: g.0, at: jiff::Timestamp::now().to_string(), tool: tool.into(), params: redact(params), result: r, is_error, ms };
        g.1.push(e.clone());
        if g.1.len() > KEEP {
            let n = g.1.len() - KEEP;
            g.1.drain(..n);
        }
        e
    }

    pub fn entries(&self) -> Vec<Entry> {
        self.entries.lock().unwrap().1.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_without_secret_values() {
        let a = Audit::default();
        let p = json!({"op": "create", "object": {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "s"}, "data": {"pw": "aHVudGVy"}, "stringData": {"t": "plain"}}, "reason": "r"});
        let e = a.record("propose_change", &p, &"x".repeat(5000), false, 3);
        let text = e.params.to_string();
        assert!(!text.contains("aHVudGVy") && !text.contains("plain") && text.contains("pw"), "{text}");
        assert!(e.result.len() < 2100);
        assert_eq!(a.entries().len(), 1);
        for i in 0..600 {
            a.record("get", &json!({"i": i}), "", false, 0);
        }
        assert_eq!(a.entries().len(), 500);
        assert_eq!(a.entries().last().unwrap().seq, 601);
    }
}
