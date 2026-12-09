// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A plugin's icons (Thatch 0.4.3; ADR 0008).
//!
//! A manifest's `icon`, and a perspective's, is either the name of one of
//! Thatch's icons or the path of an SVG file of the package
//! (`"icon": "icon.svg"`). [`read`] gives the window the text of the SVGs
//! a plugin's manifest names, for an installed plugin; the window shows
//! them as an image (`<img src="data:image/svg+xml,…">`), never as part
//! of its own document, so that nothing in them runs and nothing they
//! name is loaded. An SVG that is missing, too large, not UTF-8 or not
//! an SVG is left out, and the window shows the named icon or its own.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use crate::safe_path;

/// An icon's SVG may hold at most this much.
pub const MAX_ICON: u64 = 64 * 1024;

/// is_svg_path says whether an `icon` names a file of the package: a
/// relative path that ends in `.svg` and stays inside it.
pub fn is_svg_path(s: &str) -> bool {
    s.len() <= 256 && s.ends_with(".svg") && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b)) && safe_path(s).is_some()
}

/// paths are the package's SVGs a manifest names as icons: its own
/// `icon` and its perspectives'.
pub fn paths(manifest: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let own = manifest.get("icon").and_then(Value::as_str);
    let persp = manifest
        .get("contributions")
        .and_then(|c| c.get("perspectives"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| p.get("icon").and_then(Value::as_str));
    for p in own.into_iter().chain(persp) {
        if is_svg_path(p) && !out.iter().any(|o| o == p) {
            out.push(p.to_string());
        }
    }
    out
}

/// is_svg says whether a file's bytes are an SVG Thatch shows: UTF-8, at
/// most [`MAX_ICON`], with an `<svg` element.
pub fn is_svg(data: &[u8]) -> bool {
    if data.len() as u64 > MAX_ICON {
        return false;
    }
    let Ok(text) = std::str::from_utf8(data) else { return false };
    text.find("<svg").is_some_and(|i| text[i + 4..].starts_with(|c: char| c.is_whitespace() || c == '>'))
}

/// read is the text of each SVG the manifest of the plugin in `dir`
/// names as an icon, by its path; those that are not sound are left out.
pub fn read(dir: &Path, manifest: &Value) -> BTreeMap<String, String> {
    paths(manifest)
        .into_iter()
        .filter_map(|p| {
            let file = dir.join(safe_path(&p)?);
            if std::fs::metadata(&file).ok()?.len() > MAX_ICON {
                return None;
            }
            let data = std::fs::read(&file).ok()?;
            if !is_svg(&data) {
                tracing::warn!("the icon {p} of {} is not an SVG Thatch shows; left out", dir.display());
                return None;
            }
            Some((p, String::from_utf8(data).ok()?))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn svg_paths() {
        assert!(is_svg_path("icon.svg"));
        assert!(is_svg_path("icons/gardener.svg"));
        assert!(!is_svg_path("globe"));
        assert!(!is_svg_path("../icon.svg"));
        assert!(!is_svg_path("/icon.svg"));
        assert!(!is_svg_path("a b.svg"));
        assert!(!is_svg_path("icon.png"));
    }

    #[test]
    fn paths_of_a_manifest() {
        let m = json!({ "icon": "icon.svg", "contributions": { "perspectives": [
            { "id": "a", "icon": "globe" }, { "id": "b", "icon": "b.svg" }, { "id": "c", "icon": "icon.svg" } ] } });
        assert_eq!(paths(&m), vec!["icon.svg".to_string(), "b.svg".to_string()]);
        assert!(paths(&json!({ "icon": "../x.svg" })).is_empty());
    }

    #[test]
    fn svgs() {
        assert!(is_svg(b"<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"));
        assert!(is_svg(b"<svg>"));
        assert!(!is_svg(b"<svgx>"));
        assert!(!is_svg(b"<html></html>"));
        assert!(!is_svg(&[0xff, 0xfe, b'<']));
        let big = format!("<svg>{}</svg>", " ".repeat(MAX_ICON as usize));
        assert!(!is_svg(big.as_bytes()));
    }

    #[test]
    fn reads_the_sound_ones() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("icon.svg"), "<svg viewBox=\"0 0 1 1\"></svg>").unwrap();
        std::fs::write(dir.path().join("bad.svg"), "<html>").unwrap();
        let m = json!({ "icon": "icon.svg", "contributions": { "perspectives": [{ "id": "a", "icon": "bad.svg" }, { "id": "b", "icon": "gone.svg" }] } });
        let got = read(dir.path(), &m);
        assert_eq!(got.len(), 1);
        assert_eq!(got["icon.svg"], "<svg viewBox=\"0 0 1 1\"></svg>");
    }
}
