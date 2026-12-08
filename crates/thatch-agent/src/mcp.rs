// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The Model Context Protocol's messages that Thatch's server answers:
//! JSON-RPC 2.0, `initialize`, `notifications/initialized`, `ping`,
//! `tools/list` and `tools/call` (modelcontextprotocol.io, specification
//! 2025-06-18: lifecycle, tools). Nothing else is offered: no resources,
//! no prompts, no sampling. The transport is http.rs.

use serde_json::{Value, json};

use crate::cluster::BoxFut;
use crate::plugins::ToolDef;
use crate::tools::Answer;

/// The protocol versions this server speaks, newest first. A client's
/// version among them is answered with itself; else with the newest.
pub const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// What the server serves: a session's tools.
pub trait Host: Send + Sync {
    fn tools(&self) -> Vec<ToolDef>;
    /// call runs a tool; `via` says who called: `panel` (the session's own
    /// CLI) or `terminal` (the person's own Claude Code).
    fn call<'a>(&'a self, name: &'a str, args: &'a Value, via: &'a str) -> BoxFut<'a, Answer>;
    fn instructions(&self) -> String;
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn result(id: &Value, r: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": r})
}

/// handle answers one message; a notification or a response has none.
pub async fn handle(msg: &Value, host: &dyn Host, via: &str) -> Option<Value> {
    if msg["jsonrpc"] != "2.0" {
        return Some(error(&msg["id"], -32600, "not a JSON-RPC 2.0 message"));
    }
    let Some(method) = msg["method"].as_str() else {
        // A response to a request of ours: the server makes none.
        return None;
    };
    let id = msg.get("id")?.clone();
    let p = &msg["params"];
    Some(match method {
        "initialize" => {
            let asked = p["protocolVersion"].as_str().unwrap_or("");
            let v = VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(VERSIONS[0]);
            result(
                &id,
                json!({
                    "protocolVersion": v,
                    "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": {"name": "thatch", "title": "Thatch", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": host.instructions(),
                }),
            )
        }
        "ping" => result(&id, json!({})),
        "tools/list" => result(&id, json!({"tools": host.tools()})),
        "tools/call" => {
            let Some(name) = p["name"].as_str() else {
                return Some(error(&id, -32602, "tools/call needs params.name"));
            };
            if !host.tools().iter().any(|t| t.name == name) {
                return Some(error(&id, -32602, &format!("unknown tool: {name}")));
            }
            let args = if p["arguments"].is_object() { p["arguments"].clone() } else { json!({}) };
            let a = host.call(name, &args, via).await;
            result(&id, json!({"content": [{"type": "text", "text": a.text}], "isError": a.is_error}))
        }
        other => error(&id, -32601, &format!("method not found: {other}")),
    })
}

#[cfg(test)]
pub mod tests {
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    pub struct Echo {
        pub calls: Mutex<Vec<(String, Value, String)>>,
    }

    impl Host for Echo {
        fn tools(&self) -> Vec<ToolDef> {
            vec![ToolDef { name: "echo".into(), title: "Echo".into(), description: "says it again".into(), input_schema: json!({"type": "object", "properties": {"x": {"type": "string"}}}), annotations: json!({}) }]
        }
        fn call<'a>(&'a self, name: &'a str, args: &'a Value, via: &'a str) -> BoxFut<'a, Answer> {
            self.calls.lock().unwrap().push((name.into(), args.clone(), via.into()));
            Box::pin(async move { Answer { text: format!("echo {}", args["x"].as_str().unwrap_or("")), is_error: false } })
        }
        fn instructions(&self) -> String {
            "Thatch's tools.".into()
        }
    }

    #[tokio::test]
    async fn speaks_the_lifecycle_and_tools() {
        let h = Echo::default();
        let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "claude-code", "version": "2"}}});
        let r = handle(&init, &h, "panel").await.unwrap();
        assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(r["result"]["capabilities"]["tools"]["listChanged"], false);
        assert_eq!(r["result"]["serverInfo"]["name"], "thatch");
        let old = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}});
        assert_eq!(handle(&old, &h, "panel").await.unwrap()["result"]["protocolVersion"], VERSIONS[0]);

        assert!(handle(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}), &h, "panel").await.is_none());
        assert_eq!(handle(&json!({"jsonrpc": "2.0", "id": "p", "method": "ping"}), &h, "panel").await.unwrap(), json!({"jsonrpc": "2.0", "id": "p", "result": {}}));

        let l = handle(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}), &h, "panel").await.unwrap();
        assert_eq!(l["result"]["tools"][0]["name"], "echo");
        assert_eq!(l["result"]["tools"][0]["inputSchema"]["type"], "object", "camelCase as MCP has it");

        let c = handle(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "echo", "arguments": {"x": "hi"}}}), &h, "terminal").await.unwrap();
        assert_eq!(c["result"], json!({"content": [{"type": "text", "text": "echo hi"}], "isError": false}));
        assert_eq!(h.calls.lock().unwrap()[0].2, "terminal");

        let u = handle(&json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "rm"}}), &h, "panel").await.unwrap();
        assert_eq!(u["error"]["code"], -32602);
        let m = handle(&json!({"jsonrpc": "2.0", "id": 5, "method": "resources/list"}), &h, "panel").await.unwrap();
        assert_eq!(m["error"]["code"], -32601);
        assert_eq!(handle(&json!({"id": 6, "method": "ping"}), &h, "panel").await.unwrap()["error"]["code"], -32600);
    }
}
