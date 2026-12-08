// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The files of plugin frames (ADR 0008), served by the app's custom
//! protocol `thatch-plugin`: `thatch-plugin://localhost/…` on macOS and
//! Linux, `http://thatch-plugin.localhost/…` on Windows. Vite serves the
//! same layout on `npm run dev`.
//!
//! - `/_host/plugin-api.js`, `/_host/frame.css`: the host's, for every frame;
//! - `/<id>/.thatch-frame.html`: a plugin's frame, made here, which loads
//!   the plugin's `main`;
//! - `/<id>/<file>`: a file of the installed plugin.
//!
//! Every answer carries a content security policy that lets a frame load
//! its own plugin's files and the host's, and reach nothing else: no
//! network, no other plugin, no frame.

use std::path::Path;

use crate::{MANIFEST, Plugins, is_plugin_id, parse_manifest, safe_path};

pub const PLUGIN_API: &str = include_str!("../frame/plugin-api.js");
pub const FRAME_CSS: &str = include_str!("../frame/frame.css");

/// The frame's document, made for a plugin, in its directory's path.
pub const FRAME: &str = ".thatch-frame.html";

/// Where the protocol is served, on each platform.
pub const BASES: &[&str] = &["thatch-plugin://localhost", "http://thatch-plugin.localhost"];

/// An answer of the protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Served {
    pub status: u16,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// csp is the content security policy of the host's files (no id) or of a
/// plugin's.
pub fn csp(id: Option<&str>) -> String {
    let host: Vec<String> = BASES.iter().map(|b| format!("{b}/_host/")).collect();
    let own: Vec<String> = id.map(|id| BASES.iter().map(|b| format!("{b}/{id}/")).collect()).unwrap_or_default();
    let both = [host.clone(), own.clone()].concat().join(" ");
    let own_and = |extra: &str| [own.join(" "), extra.to_string()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    format!(
        "default-src 'none'; script-src {both}; style-src {both} 'unsafe-inline'; img-src {}; font-src {both} data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
        own_and("data: blob:")
    )
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

/// frame_html is a plugin's frame: the host's API, which loads the
/// plugin's main module once the window greets it.
pub fn frame_html(id: &str, main: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"thatch-main\" content=\"/{}/{}\"><link rel=\"stylesheet\" href=\"/_host/frame.css\"></head><body><div id=\"thatch-root\"></div><script type=\"module\" src=\"/_host/plugin-api.js\"></script></body></html>",
        escape(id),
        escape(main)
    )
}

/// content_type is a file's, by its extension.
pub fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn answer(status: u16, content_type: &str, id: Option<&str>, body: Vec<u8>) -> Served {
    Served {
        status,
        content_type: content_type.to_string(),
        headers: vec![
            ("Access-Control-Allow-Origin".into(), "*".into()),
            ("X-Content-Type-Options".into(), "nosniff".into()),
            ("Cache-Control".into(), "no-store".into()),
            ("Content-Security-Policy".into(), csp(id)),
        ],
        body,
    }
}

fn text(status: u16, id: Option<&str>, msg: &str) -> Served {
    answer(status, "text/plain; charset=utf-8", id, msg.as_bytes().to_vec())
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// percent_decode decodes a URL's path, or gives None when it is not UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// serve answers a path of the protocol. may_run says whether a plugin's
/// code may run: it is installed, on, and granted what it declares. Its
/// files are served only then.
pub fn serve(plugins: &Plugins, path: &str, may_run: impl Fn(&str) -> bool) -> Served {
    let path = path.split(['?', '#']).next().unwrap_or("");
    match path {
        "/_host/plugin-api.js" => return answer(200, content_type(path), None, PLUGIN_API.as_bytes().to_vec()),
        "/_host/frame.css" => return answer(200, content_type(path), None, FRAME_CSS.as_bytes().to_vec()),
        _ => {}
    }
    let Some(decoded) = percent_decode(path) else { return text(404, None, "not found") };
    let Some((id, rest)) = decoded.strip_prefix('/').and_then(|p| p.split_once('/')) else { return text(404, None, "not found") };
    if !is_plugin_id(id) {
        return text(404, None, "not found");
    }
    let dir = plugins.dir().join(id);
    if !dir.join(MANIFEST).is_file() {
        return text(404, Some(id), "no such plugin");
    }
    if !may_run(id) {
        return text(403, Some(id), "the plugin is off, or not granted what it needs");
    }
    if rest == FRAME {
        let main = std::fs::read(dir.join(MANIFEST))
            .ok()
            .and_then(|t| parse_manifest(&t).ok())
            .and_then(|m| m.manifest.get("main").and_then(|v| v.as_str()).map(str::to_string));
        return match main {
            Some(main) if safe_path(&main).is_some() => answer(200, content_type(FRAME), Some(id), frame_html(id, &main).into_bytes()),
            _ => text(404, Some(id), "the plugin has no code"),
        };
    }
    let Some(rel) = safe_path(rest) else { return text(404, Some(id), "not found") };
    if rel.components().next().is_some_and(|c| c.as_os_str().to_string_lossy().starts_with(".thatch-")) {
        return text(404, Some(id), "not found");
    }
    read(&dir, &rel, id)
}

fn read(dir: &Path, rel: &Path, id: &str) -> Served {
    let file = dir.join(rel);
    // Packages hold no links; one put there later is not followed.
    match std::fs::symlink_metadata(&file) {
        Ok(m) if m.is_file() => match std::fs::read(&file) {
            Ok(body) => answer(200, content_type(&rel.to_string_lossy()), Some(id), body),
            Err(_) => text(404, Some(id), "not found"),
        },
        _ => text(404, Some(id), "not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(main: Option<&str>) -> (tempfile::TempDir, Plugins) {
        let data = tempfile::tempdir().unwrap();
        let p = Plugins::new(data.path());
        let dir = p.dir().join("maltej.feos");
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        let m = match main {
            Some(m) => format!(r#"{{"id":"maltej.feos","version":"1.0.0","main":"{m}"}}"#),
            None => r#"{"id":"maltej.feos","version":"1.0.0"}"#.to_string(),
        };
        std::fs::write(dir.join(MANIFEST), m).unwrap();
        std::fs::write(dir.join("dist/main.js"), "export const views = {};").unwrap();
        std::fs::write(dir.join(".thatch-secret"), "x").unwrap();
        (data, p)
    }

    fn header<'a>(s: &'a Served, name: &str) -> &'a str {
        s.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()).unwrap()
    }

    #[test]
    fn serves_the_hosts_files() {
        let (_d, p) = setup(None);
        let s = serve(&p, "/_host/plugin-api.js", |_| false);
        assert_eq!((s.status, s.content_type.as_str()), (200, "text/javascript; charset=utf-8"));
        assert_eq!(s.body, PLUGIN_API.as_bytes());
        assert_eq!(header(&s, "Access-Control-Allow-Origin"), "*");
        assert!(!header(&s, "Content-Security-Policy").contains("maltej"));
        assert_eq!(serve(&p, "/_host/frame.css?v=1", |_| false).status, 200);
        assert_eq!(serve(&p, "/_host/other.js", |_| true).status, 404);
    }

    #[test]
    fn serves_a_plugins_frame_and_files_when_it_may_run() {
        let (_d, p) = setup(Some("dist/main.js"));
        let f = serve(&p, "/maltej.feos/.thatch-frame.html", |_| true);
        assert_eq!(f.status, 200);
        assert_eq!(f.content_type, "text/html; charset=utf-8");
        let html = String::from_utf8(f.body.clone()).unwrap();
        assert_eq!(html, frame_html("maltej.feos", "dist/main.js"));
        assert!(html.contains(r#"<meta name="thatch-main" content="/maltej.feos/dist/main.js">"#));
        let c = header(&f, "Content-Security-Policy");
        assert!(c.contains("script-src thatch-plugin://localhost/_host/ http://thatch-plugin.localhost/_host/ thatch-plugin://localhost/maltej.feos/ http://thatch-plugin.localhost/maltej.feos/;"), "{c}");
        assert!(c.contains("connect-src 'none'"));

        let m = serve(&p, "/maltej.feos/dist/main.js", |_| true);
        assert_eq!((m.status, m.body.as_slice()), (200, b"export const views = {};".as_slice()));
        assert_eq!(serve(&p, "/maltej.feos/dist/m%61in.js", |_| true).status, 200);

        // Not granted, or off: nothing of it.
        assert_eq!(serve(&p, "/maltej.feos/dist/main.js", |_| false).status, 403);
        assert_eq!(serve(&p, "/maltej.feos/.thatch-frame.html", |_| false).status, 403);
        // Nothing outside its directory, nothing hidden, nothing missing.
        for bad in [
            "/maltej.feos/../maltej.feos/thatch-plugin.json",
            "/maltej.feos/%2e%2e/x",
            "/maltej.feos/dist/..%2F..%2Fx",
            "/maltej.feos/.thatch-secret",
            "/maltej.feos/dist/none.js",
            "/maltej.feos/dist",
            "/other.plugin/x.js",
            "/../etc/passwd",
            "/maltej.feos",
            "/",
            "",
        ] {
            assert_eq!(serve(&p, bad, |_| true).status, 404, "{bad}");
        }
    }

    #[test]
    fn a_plugin_without_code_has_no_frame() {
        let (_d, p) = setup(None);
        assert_eq!(serve(&p, "/maltej.feos/.thatch-frame.html", |_| true).status, 404);
        let (_d, p) = setup(Some("../x.js"));
        assert_eq!(serve(&p, "/maltej.feos/.thatch-frame.html", |_| true).status, 404);
    }

    #[test]
    fn makes_the_policy_and_the_types() {
        assert_eq!(
            csp(None),
            "default-src 'none'; script-src thatch-plugin://localhost/_host/ http://thatch-plugin.localhost/_host/; style-src thatch-plugin://localhost/_host/ http://thatch-plugin.localhost/_host/ 'unsafe-inline'; img-src data: blob:; font-src thatch-plugin://localhost/_host/ http://thatch-plugin.localhost/_host/ data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"
        );
        assert!(csp(Some("a.b")).contains("img-src thatch-plugin://localhost/a.b/ http://thatch-plugin.localhost/a.b/ data: blob:;"));
        assert_eq!(content_type("a/b.MJS"), "text/javascript; charset=utf-8");
        assert_eq!(content_type("x.woff2"), "font/woff2");
        assert_eq!(content_type("x"), "application/octet-stream");
        assert!(frame_html("a.b", "x\"<.js").contains("/a.b/x&quot;&lt;.js\""));
    }
}
