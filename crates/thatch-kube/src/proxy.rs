// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Which proxy a request to an API server takes (ADR 0003): the
//! kubeconfig's `proxy-url`; else `HTTPS_PROXY` (`HTTP_PROXY` for an
//! `http:` server) unless `NO_PROXY` exempts the server, as kubectl (Go's
//! `httpproxy`) reads them. The variables are the login shell's, not the
//! app process's, which on macOS has none of them.

use std::net::IpAddr;

use crate::env::Env;
use crate::error::{Error, Result};

/// no_proxy_match says whether `NO_PROXY` exempts `host:port`, with Go's
/// rules:
/// - `*` is every host;
/// - an IP or a CIDR matches addresses;
/// - `example.com` matches it and its subdomains, `.example.com` (or
///   `*.example.com`) its subdomains only;
/// - an entry with a port matches that port only.
pub fn no_proxy_match(host: &str, port: u16, no_proxy: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" {
        return true;
    }
    let ip: Option<IpAddr> = host.parse().ok();
    if ip.is_some_and(|i| i.is_loopback()) {
        return true;
    }
    for e in no_proxy.split([',', ' ']).map(str::trim).filter(|e| !e.is_empty()) {
        let e = e.to_ascii_lowercase();
        if e == "*" {
            return true;
        }
        if let Some((addr, bits)) = e.split_once('/') {
            if let (Some(ip), Ok(net), Ok(bits)) = (ip, addr.parse::<IpAddr>(), bits.parse::<u32>())
                && in_cidr(ip, net, bits)
            {
                return true;
            }
            continue;
        }
        if let Ok(eip) = e.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
            if ip == Some(eip) {
                return true;
            }
            continue;
        }
        // host:port, or [v6]:port.
        let (name, eport) = match e.rsplit_once(':') {
            Some((n, p)) if !n.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => (n.trim_start_matches('[').trim_end_matches(']').to_string(), p.parse::<u16>().ok()),
            _ => (e.clone(), None),
        };
        if eport.is_some_and(|p| p != port) {
            continue;
        }
        if let Ok(eip) = name.parse::<IpAddr>() {
            if ip == Some(eip) {
                return true;
            }
            continue;
        }
        let name = name.strip_prefix('*').unwrap_or(&name);
        if let Some(suffix) = name.strip_prefix('.') {
            if host.ends_with(&format!(".{suffix}")) {
                return true;
            }
        } else if host == name || host.ends_with(&format!(".{name}")) {
            return true;
        }
    }
    false
}

fn in_cidr(ip: IpAddr, net: IpAddr, bits: u32) -> bool {
    match (ip, net) {
        (IpAddr::V4(a), IpAddr::V4(n)) if bits <= 32 => {
            let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
            u32::from(a) & mask == u32::from(n) & mask
        }
        (IpAddr::V6(a), IpAddr::V6(n)) if bits <= 128 => {
            let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
            u128::from(a) & mask == u128::from(n) & mask
        }
        _ => false,
    }
}

/// parse_proxy takes a proxy URL; a bare `host:port` is `http://`, as in
/// Go.
pub fn parse_proxy(s: &str, what: &str) -> Result<http::Uri> {
    let s = s.trim();
    let full = if s.contains("://") { s.to_string() } else { format!("http://{s}") };
    let uri: http::Uri = full.parse().map_err(|_| Error::config(format!("{what} is not a URL: {s}")))?;
    match uri.scheme_str() {
        Some("http") | Some("https") => Ok(uri),
        Some(other) => Err(Error::config(format!("{what} {other}:// is not supported, only http:// and https:// proxies"))),
        None => Err(Error::config(format!("{what} is not a URL: {s}"))),
    }
}

/// choose_proxy decides the proxy of the requests to `server`.
pub fn choose_proxy(server: &http::Uri, proxy_url: Option<&str>, env: &Env) -> Result<Option<http::Uri>> {
    if let Some(p) = proxy_url.filter(|p| !p.trim().is_empty()) {
        return parse_proxy(p, "proxy-url").map(Some);
    }
    let get = |n: &str| env.get_nonempty(n).or_else(|| env.get_nonempty(&n.to_ascii_lowercase())).map(str::to_string);
    let https = server.scheme_str() == Some("https");
    let Some(p) = (if https { get("HTTPS_PROXY") } else { get("HTTP_PROXY") }) else { return Ok(None) };
    let host = server.host().unwrap_or_default();
    let port = server.port_u16().unwrap_or(if https { 443 } else { 80 });
    if let Some(np) = get("NO_PROXY")
        && no_proxy_match(host, port, &np)
    {
        return Ok(None);
    }
    parse_proxy(&p, if https { "HTTPS_PROXY" } else { "HTTP_PROXY" }).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Os;

    #[test]
    fn matches_no_proxy_as_go() {
        let np = "corp.example, .svc.local,10.0.0.0/8, 192.168.1.5,api.x:6443,[fd00::1]";
        assert!(no_proxy_match("corp.example", 443, np));
        assert!(no_proxy_match("k.corp.example", 443, np));
        assert!(!no_proxy_match("xcorp.example", 443, np));
        assert!(no_proxy_match("a.svc.local", 443, np));
        assert!(!no_proxy_match("svc.local", 443, np));
        assert!(no_proxy_match("10.3.4.5", 443, np));
        assert!(!no_proxy_match("11.3.4.5", 443, np));
        assert!(no_proxy_match("192.168.1.5", 6443, np));
        assert!(no_proxy_match("api.x", 6443, np));
        assert!(!no_proxy_match("api.x", 443, np));
        assert!(no_proxy_match("[fd00::1]", 443, np));
        assert!(no_proxy_match("localhost", 1, ""));
        assert!(no_proxy_match("127.0.0.1", 1, ""));
        assert!(no_proxy_match("anything", 1, "*"));
        assert!(no_proxy_match("a.b.c", 1, "*.b.c"));
        // Empty entries, which kube-rs refuses, are skipped.
        assert!(no_proxy_match("x.io", 1, "a,,x.io,"));
    }

    #[test]
    fn chooses_the_proxy() {
        let mut env = Env::new(Os::Unix);
        let s: http::Uri = "https://k.example:6443".parse().unwrap();
        assert_eq!(choose_proxy(&s, None, &env).unwrap(), None);
        env.set("https_proxy", "proxy:3128");
        assert_eq!(choose_proxy(&s, None, &env).unwrap().unwrap().to_string(), "http://proxy:3128/");
        env.set("NO_PROXY", "example");
        assert_eq!(choose_proxy(&s, None, &env).unwrap(), None);
        // The kubeconfig's proxy-url wins over the environment.
        assert_eq!(choose_proxy(&s, Some("https://p.corp:8443"), &env).unwrap().unwrap().to_string(), "https://p.corp:8443/");
        assert!(choose_proxy(&s, Some("socks5://p:1080"), &env).unwrap_err().message.contains("not supported"));
        let plain: http::Uri = "http://k.example".parse().unwrap();
        assert_eq!(choose_proxy(&plain, None, &env).unwrap(), None);
    }
}
