// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What Thatch does with clusters (ADR 0002, ADR 0003), without Tauri, so
//! that it can be built and tested on its own:
//!
//! - [`kubeconfig`]: reading kubeconfigs and merging them as kubectl does,
//!   into the [`ContextsState`] the window sees, which holds no secret;
//! - [`settings`] and [`vault`]: the added files, the pasted kubeconfigs
//!   (encrypted with a key in the OS keychain) and the preferences;
//! - [`env`], [`exec`] and [`wsl`]: running exec plugins as kubectl runs
//!   them, in the login shell's environment or in a WSL distribution;
//! - [`client`], [`request`] and [`proxy`]: the window's requests and
//!   streams, made with kube-rs;
//! - [`hub`]: [`Kube`], which holds all of it for the app.

pub mod client;
pub mod env;
pub mod error;
pub mod exec;
pub mod hub;
pub mod kubeconfig;
pub mod linked;
pub mod proxy;
pub mod request;
pub mod settings;
pub mod vault;
pub mod wsl;

pub use client::{ConnectResult, ContextClient, Endpoint, UserInfo};
pub use error::{Error, ErrorKind};
pub use exec::{ExecSink, no_sink};
pub use hub::{Kube, KubeOptions, PrefsPatch};
pub use kubeconfig::{ContextPrefs, ContextsState, PublicContext, SourceInfo, SourceKind, SourceOrigin};
pub use request::{KubeRequest, KubeResponse, StreamEvent};
pub use tokio_util::sync::CancellationToken;
pub use vault::{KeyStore, NoKeyStore, OsKeyStore};

/// init_tls makes ring rustls's process-wide crypto provider, before the
/// first TLS connection. Other crates of the app may enable another
/// provider, and rustls then cannot choose one by itself. ring rather than
/// aws-lc-rs, which rustls now prefers for its post-quantum key exchange,
/// because ring builds without CMake or NASM on every platform; API
/// servers do not offer post-quantum key exchange yet.
#[allow(deprecated)]
pub fn init_tls() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
