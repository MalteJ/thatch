// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Hook up Claude (ADR 0012): Claude reaches clusters through Thatch, never
//! past it.
//!
//! - [`mcp`] and [`http`]: Thatch's MCP server, streamable HTTP on
//!   `127.0.0.1` with a random token per session;
//! - [`tools`]: the tool catalogue and what each tool does, on one window's
//!   cluster ([`cluster::Cluster`]), never on another;
//! - [`shrink`]: what a tool answers: no `managedFields`, no Secret values,
//!   within a budget;
//! - [`approvals`] and [`propose`]: a change is a proposal, checked with a
//!   dry run and made only when the person applies it in the window;
//! - [`plugins`]: the active plugins' kinds and glossaries, their actions
//!   and flows as tools, and the skills they bring;
//! - [`claude`] and [`auth`]: the headless Claude Code CLI, started with
//!   exactly the credentials the person gave Thatch;
//! - [`session`]: one session per window, which ties the rest together.

pub mod approvals;
pub mod audit;
pub mod auth;
pub mod claude;
pub mod cluster;
pub mod discovery;
pub mod http;
pub mod mcp;
pub mod plugins;
pub mod prompt;
pub mod propose;
pub mod session;
pub mod shrink;
pub mod skills;
pub mod store;
pub mod timeline;
pub mod tools;

pub use approvals::{Approvals, Decision, Pending};
pub use auth::{Credentials, Provider};
pub use cluster::Cluster;
pub use session::{AgentEvent, Session, SessionOptions};
