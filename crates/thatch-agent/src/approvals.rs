// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The approval queue: what Claude proposes waits here until the person
//! answers in the window (ADR 0007, ADR 0012). A change, a plugin's
//! action, a flow, or a permission the CLI asks for; each is shown as a
//! card, and the tool call that asked waits for the answer, or for the
//! time to run out, or for the session to end.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;

/// TIMEOUT is how long a proposal waits for the person. The CLI's tool
/// timeout is set above it (claude.rs, MCP_TOOL_TIMEOUT).
pub const TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// A card in the window.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub id: String,
    /// `change`, `action`, `flow` or `permission`.
    pub kind: String,
    /// Claude's reason, in its words.
    pub reason: String,
    /// What the window shows: for a change, the object before and after
    /// the dry run; for an action, the plugin, the action and the answers.
    pub data: Value,
    /// When it was asked, RFC 3339.
    pub at: String,
}

/// The person's answer.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(tag = "decision", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Decision {
    /// Apply the change as shown.
    Apply,
    /// Apply this object or patch instead, after another dry run.
    Edit { body: Value },
    /// Do not.
    Reject {
        #[serde(default)]
        message: String,
    },
    /// The action or flow ran in the window; this is how it ended.
    Done {
        #[serde(default)]
        result: Value,
    },
    /// A permission: allowed, perhaps with changed input.
    Allow {
        #[serde(default)]
        updated_input: Option<Value>,
    },
}

/// How a wait ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Decided(Decision),
    TimedOut,
    /// The session ended, or the window went away.
    Closed,
}

/// What the queue tells the window.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum QueueEvent {
    Approval { item: Pending },
    Resolved { id: String, outcome: String },
}

type Sink = Arc<dyn Fn(QueueEvent) + Send + Sync>;
type Waiting = Arc<Mutex<HashMap<String, (Pending, oneshot::Sender<Decision>)>>>;

#[derive(Clone)]
pub struct Approvals {
    waiting: Waiting,
    sink: Sink,
    timeout: Duration,
}

impl Approvals {
    pub fn new(sink: Sink) -> Self {
        Self { waiting: Arc::default(), sink, timeout: TIMEOUT }
    }

    pub fn with_timeout(mut self, t: Duration) -> Self {
        self.timeout = t;
        self
    }

    pub fn new_id() -> String {
        uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
    }

    /// ask puts a card in the window and waits for the person. Asked again
    /// with the same id (after an edit), the card is replaced.
    pub async fn ask(&self, item: Pending) -> Outcome {
        let (tx, rx) = oneshot::channel();
        let id = item.id.clone();
        self.waiting.lock().unwrap().insert(id.clone(), (item.clone(), tx));
        (self.sink)(QueueEvent::Approval { item });
        let out = match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(d)) => Outcome::Decided(d),
            Ok(Err(_)) => Outcome::Closed,
            Err(_) => Outcome::TimedOut,
        };
        let gone = self.waiting.lock().unwrap().remove(&id).is_some();
        let word = match &out {
            Outcome::Decided(Decision::Edit { .. }) => None,
            Outcome::Decided(Decision::Apply) => Some("applied"),
            Outcome::Decided(Decision::Reject { .. }) => Some("rejected"),
            Outcome::Decided(Decision::Done { .. }) => Some("done"),
            Outcome::Decided(Decision::Allow { .. }) => Some("allowed"),
            Outcome::TimedOut => Some("timed out"),
            Outcome::Closed => Some("closed"),
        };
        if let Some(w) = word
            && (gone || !matches!(out, Outcome::Closed))
        {
            (self.sink)(QueueEvent::Resolved { id, outcome: w.into() });
        }
        out
    }

    /// decide answers a card. An id that waits no more is an error: it
    /// timed out, or was answered already.
    pub fn decide(&self, id: &str, d: Decision) -> Result<(), String> {
        let (_, tx) = self.waiting.lock().unwrap().remove(id).ok_or_else(|| format!("nothing waits for an answer as {id}: it was answered, or it timed out"))?;
        tx.send(d).map_err(|_| "the proposal is gone".to_string())
    }

    /// pending are the cards waiting now, oldest first, for a window that
    /// loads again.
    pub fn pending(&self) -> Vec<Pending> {
        let mut v: Vec<Pending> = self.waiting.lock().unwrap().values().map(|(p, _)| p.clone()).collect();
        v.sort_by(|a, b| a.at.cmp(&b.at));
        v
    }

    /// close ends every wait: the session stops.
    pub fn close(&self) {
        let all: Vec<_> = self.waiting.lock().unwrap().drain().collect();
        for (id, _) in all {
            (self.sink)(QueueEvent::Resolved { id, outcome: "closed".into() });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue() -> (Approvals, Arc<Mutex<Vec<QueueEvent>>>) {
        let seen: Arc<Mutex<Vec<QueueEvent>>> = Arc::default();
        let s = seen.clone();
        (Approvals::new(Arc::new(move |e| s.lock().unwrap().push(e))), seen)
    }

    fn item(id: &str) -> Pending {
        Pending { id: id.into(), kind: "change".into(), reason: "r".into(), data: Value::Null, at: jiff::Timestamp::now().to_string() }
    }

    async fn until_waiting(q: &Approvals, id: &str) {
        while !q.pending().iter().any(|p| p.id == id) {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn waits_for_apply_and_reject() {
        let (q, seen) = queue();
        let q2 = q.clone();
        let t = tokio::spawn(async move { q2.ask(item("a")).await });
        until_waiting(&q, "a").await;
        assert_eq!(q.pending().len(), 1);
        q.decide("a", Decision::Apply).unwrap();
        assert_eq!(t.await.unwrap(), Outcome::Decided(Decision::Apply));
        assert!(q.decide("a", Decision::Apply).is_err(), "answered once");
        assert!(matches!(seen.lock().unwrap().last(), Some(QueueEvent::Resolved { outcome, .. }) if outcome == "applied"));

        let q2 = q.clone();
        let t = tokio::spawn(async move { q2.ask(item("b")).await });
        until_waiting(&q, "b").await;
        let d: Decision = serde_json::from_str(r#"{"decision":"reject","message":"not now"}"#).unwrap();
        q.decide("b", d).unwrap();
        assert_eq!(t.await.unwrap(), Outcome::Decided(Decision::Reject { message: "not now".into() }));
        assert!(q.pending().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn times_out() {
        let (q, seen) = queue();
        let q = q.with_timeout(Duration::from_secs(60));
        assert_eq!(q.ask(item("c")).await, Outcome::TimedOut);
        assert!(q.pending().is_empty());
        assert!(matches!(seen.lock().unwrap().last(), Some(QueueEvent::Resolved { outcome, .. }) if outcome == "timed out"));
    }

    #[tokio::test]
    async fn closing_ends_every_wait() {
        let (q, _) = queue();
        let q2 = q.clone();
        let t = tokio::spawn(async move { q2.ask(item("d")).await });
        until_waiting(&q, "d").await;
        q.close();
        assert_eq!(t.await.unwrap(), Outcome::Closed);
    }

    #[test]
    fn decisions_parse_from_the_window() {
        let e: Decision = serde_json::from_str(r#"{"decision":"edit","body":{"data":{"a":"b"}}}"#).unwrap();
        assert_eq!(e, Decision::Edit { body: serde_json::json!({"data": {"a": "b"}}) });
        let a: Decision = serde_json::from_str(r#"{"decision":"allow","updatedInput":{"x":1}}"#).unwrap();
        assert_eq!(a, Decision::Allow { updated_input: Some(serde_json::json!({"x": 1})) });
        assert!(serde_json::from_str::<Decision>(r#"{"decision":"yolo"}"#).is_err());
    }
}
