// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The rules of docs/plugin-manifest.schema.json, as the window checks
//! them (src/plugins.js, src/plugin-host/validate.js and predicate.js),
//! in the same words and order; testdata/manifests.json holds the cases
//! both pass. Regular expressions are the window's (JavaScript's), and
//! only it checks them.

use serde_json::{Map, Value};

pub const TONES: &[&str] = &["good", "wait", "warn", "sleep", "bad", "off"];
pub const VERBS: &[&str] = &["get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "*"];
pub const WIDGETS: &[&str] = &["status", "conditions", "timeline", "keyValues", "events", "yaml", "logs", "children", "relations", "labels", "view"];
pub const HOST_TABS: &[&str] = &["overview", "events", "timeline", "children", "yaml", "logs"];
pub const STEPS: &[&str] = &["explain", "ask", "check", "change", "follow"];
pub const PLACES: &[&str] = &["page", "row", "perspective", "notice", "flow"];

type Obj = Map<String, Value>;

fn is_str(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::String(_)))
}
fn str_of(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}
fn nonempty(v: Option<&Value>) -> bool {
    str_of(v).is_some_and(|s| !s.is_empty())
}
fn obj(v: Option<&Value>) -> Option<&Obj> {
    v.and_then(Value::as_object)
}
fn strs(v: Option<&Value>) -> bool {
    v.and_then(Value::as_array).is_some_and(|a| a.iter().all(Value::is_string))
}
fn str_map(v: Option<&Value>) -> bool {
    obj(v).is_some_and(|o| o.values().all(Value::is_string))
}
/// is_int is JavaScript's Number.isInteger.
fn is_int(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|f| f.fract() == 0.0)
}
fn id_like(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn gk(v: Option<&Value>) -> bool {
    obj(v).is_some_and(|o| is_str(o.get("group")) && nonempty(o.get("kind")))
}

/// is_main is the schema's pattern of `main`: a .js or .mjs file of the
/// package, without `.` or `..` segments.
pub fn is_main(s: &str) -> bool {
    !s.starts_with('/')
        && !s.split('/').any(|seg| seg == "." || seg == "..")
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
        && (s.strip_suffix(".js").is_some_and(|r| !r.is_empty()) || s.strip_suffix(".mjs").is_some_and(|r| !r.is_empty()))
}

/// shape says whether a text looks like a JSONPath: the cheap rule of
/// src/plugin-host/jsonpath.js.
pub fn shape(v: Option<&Value>) -> bool {
    let Some(src) = str_of(v) else { return false };
    let mut s = src.trim();
    if s.len() >= 2 && s.starts_with('{') && s.ends_with('}') {
        s = s[1..s.len() - 1].trim();
    }
    if !(s.starts_with('.') || s.starts_with('[')) {
        return false;
    }
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    for c in s.chars() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '[' | '(' => depth += 1,
            ']' | ')' => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0 && quote.is_none()
}

/// is_duration is `^(\d+(\.\d+)?(ms|s|m|h))+$`.
fn is_duration(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    if b.is_empty() {
        return false;
    }
    while i < b.len() {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
        if i < b.len() && b[i] == b'.' {
            i += 1;
            let f = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == f {
                return false;
            }
        }
        if b[i..].starts_with(b"ms") {
            i += 2;
        } else if i < b.len() && matches!(b[i], b's' | b'm' | b'h') {
            i += 1;
        } else {
            return false;
        }
    }
    true
}

// --- The header and the timeline (src/plugins.js) -------------------------

fn timeline_problems(t: &Value, at: &str) -> Vec<String> {
    let mut p = Vec::new();
    let Some(t) = t.as_object() else { return vec![format!("{at} is not an object")] };
    if t.get("phases").is_some() && !strs(t.get("phases")) && !str_map(t.get("phases")) {
        p.push(format!("{at}.phases is neither a list nor a map of names"));
    }
    if t.get("quiet").is_some() && !strs(t.get("quiet")) {
        p.push(format!("{at}.quiet is not a list of names"));
    }
    if let Some(ops) = t.get("operations") {
        match ops.as_object() {
            None => p.push(format!("{at}.operations is not an object")),
            Some(ops) => {
                for (k, o) in ops {
                    if o.is_string() {
                        continue;
                    }
                    let bad = match o.as_object() {
                        None => true,
                        Some(o) => {
                            (o.get("ends").is_some() && !strs(o.get("ends")))
                                || (o.get("fails").is_some() && !strs(o.get("fails")))
                                || (o.get("leaves").is_some() && !o["leaves"].is_boolean())
                        }
                    };
                    if bad {
                        p.push(format!("{at}.operations.{k} is neither a phase nor {{ ends, fails, leaves }}"));
                    }
                }
            }
        }
    }
    if let Some(calls) = t.get("calls") {
        let (list, indexed): (Vec<&Value>, bool) = match calls.as_array() {
            Some(a) => (a.iter().collect(), true),
            None => (vec![calls], false),
        };
        for (i, c) in list.into_iter().enumerate() {
            let ca = if indexed { format!("{at}.calls[{i}]") } else { format!("{at}.calls") };
            let Some(c) = c.as_object().filter(|c| is_str(c.get("reason"))) else {
                p.push(format!("{ca} has no reason"));
                continue;
            };
            if c.get("label").is_some() && !is_str(c.get("label")) {
                p.push(format!("{ca}.label is not a string"));
            }
            for k in ["name", "took", "exit", "failed"] {
                // Only the window checks that it is a regular expression.
                if c.get(k).is_some() && !is_str(c.get(k)) {
                    p.push(format!("{ca}.{k} is not a regular expression"));
                }
            }
        }
    }
    if t.get("phaseField").is_some() && !is_str(t.get("phaseField")) {
        p.push(format!("{at}.phaseField is not a string"));
    }
    if t.get("tones").is_some() && !obj(t.get("tones")).is_some_and(|o| o.values().all(|v| v.as_str().is_some_and(|s| TONES.contains(&s)))) {
        p.push(format!("{at}.tones has a tone other than {}", TONES.join(", ")));
    }
    if t.get("icons").is_some() && !str_map(t.get("icons")) {
        p.push(format!("{at}.icons is not a map of icon names"));
    }
    if t.get("children").is_some()
        && !t["children"].as_array().is_some_and(|a| a.iter().all(|c| c.as_object().is_some_and(|c| is_str(c.get("group")) && is_str(c.get("kind")))))
    {
        p.push(format!("{at}.children is not a list of {{ group, kind }}"));
    }
    p
}

/// problems are what is wrong with a manifest; none when it is fine.
pub fn problems(manifest: &Value) -> Vec<String> {
    let Some(m) = manifest.as_object() else { return vec!["the manifest is not an object".into()] };
    let mut p = Vec::new();
    for k in ["id", "name", "version", "publisher"] {
        if !nonempty(m.get(k)) {
            p.push(format!("{k} is missing"));
        }
    }
    if let (Some(id), Some(publisher)) = (str_of(m.get("id")), str_of(m.get("publisher")))
        && (!id.starts_with(&format!("{publisher}.")) || !crate::is_plugin_id(id))
    {
        p.push("id is not publisher.name".into());
    }
    if !obj(m.get("engines")).is_some_and(|e| is_str(e.get("thatch"))) {
        p.push("engines.thatch is missing".into());
    } else if !str_of(m.get("engines").and_then(|e| e.get("thatch"))).is_some_and(crate::engines::is_range) {
        p.push("engines.thatch is not a version range".into());
    } else if uses_perspectives(contributions_of(m)) && str_of(m.get("engines").and_then(|e| e.get("thatch"))).is_some_and(|r| crate::engines::takes_before(r, "0.3.0")) {
        p.push("engines.thatch takes a Thatch before 0.3.0, which has no perspectives, flows or sidebarSections".into());
    } else if hands_contexts(m.get("permissions")) && str_of(m.get("engines").and_then(|e| e.get("thatch"))).is_some_and(|r| crate::engines::takes_before(r, "0.4.0")) {
        p.push("engines.thatch takes a Thatch before 0.4.0, which cannot add kubeconfigs or linked contexts".into());
    }
    let groups = obj(m.get("activation")).and_then(|a| a.get("apiGroups"));
    if !strs(groups) || groups.and_then(Value::as_array).is_none_or(Vec::is_empty) {
        p.push("activation.apiGroups is missing".into());
    }
    if m.get("main").is_some() && !str_of(m.get("main")).is_some_and(is_main) {
        p.push("main is not a .js file of the package".into());
    }
    if m.get("icon").is_some() && !str_of(m.get("icon")).is_some_and(crate::icons::is_svg_path) {
        p.push("icon is not the path of an .svg file of the package".into());
    }
    p.extend(permission_problems(m.get("permissions")));
    let contributions = m.get("contributions");
    if contributions.is_some() && obj(contributions).is_none() {
        p.push("contributions is not an object".into());
    }
    if let Some(kinds) = obj(contributions).and_then(|c| c.get("kinds")) {
        match kinds.as_array() {
            None => p.push("contributions.kinds is not a list".into()),
            Some(kinds) => {
                for (i, k) in kinds.iter().enumerate() {
                    let at = format!("contributions.kinds[{i}]");
                    if !gk(Some(k)) {
                        p.push(format!("{at} has no group and kind"));
                        continue;
                    }
                    if let Some(t) = k.get("timeline") {
                        p.extend(timeline_problems(t, &format!("{at}.timeline")));
                    }
                }
            }
        }
    }
    if let Some(c) = obj(contributions) {
        p.extend(contribution_problems(c, m.get("main").is_some()));
    }
    p
}

// --- Permissions (src/plugin-host/validate.js) ----------------------------

pub fn permission_problems(perms: Option<&Value>) -> Vec<String> {
    let Some(perms) = perms else { return Vec::new() };
    let Some(perms) = perms.as_object() else { return vec!["permissions is not an object".into()] };
    let mut p = Vec::new();
    if let Some(kube) = perms.get("kube") {
        let rules = kube.as_array().filter(|a| {
            a.iter().all(|r| r.as_object().is_some_and(|r| is_str(r.get("group")) && strs(r.get("resources")) && strs(r.get("verbs"))))
        });
        match rules {
            None => p.push("permissions.kube is not a list of { group, resources, verbs }".into()),
            Some(rules) => {
                for (i, r) in rules.iter().enumerate() {
                    let res = r["resources"].as_array().map_or(0, Vec::len);
                    let verbs = r["verbs"].as_array().cloned().unwrap_or_default();
                    if res == 0 || verbs.is_empty() {
                        p.push(format!("permissions.kube[{i}] names no resource or no verb"));
                    }
                    if verbs.iter().any(|v| !v.as_str().is_some_and(|v| VERBS.contains(&v))) {
                        p.push(format!("permissions.kube[{i}].verbs has a verb other than {}", VERBS.join(", ")));
                    }
                    if r.get("metadataOnly").is_some_and(|v| !v.is_boolean()) {
                        p.push(format!("permissions.kube[{i}].metadataOnly is not true or false"));
                    }
                }
            }
        }
    }
    let port = |n: &Value| is_int(Some(n)).is_some_and(|n| (1.0..=65535.0).contains(&n));
    let list = |k: &str, each: &dyn Fn(&Obj) -> bool| perms.get(k).is_some_and(|v| !v.as_array().is_some_and(|a| a.iter().all(|e| e.as_object().is_some_and(each))));
    if list("portForward", &|e| {
        nonempty(e.get("namespace")) && nonempty(e.get("selector")) && e.get("ports").and_then(Value::as_array).is_some_and(|a| !a.is_empty() && a.iter().all(port))
    }) {
        p.push("permissions.portForward is not a list of { namespace, selector, ports }".into());
    }
    if list("exec", &|e| nonempty(e.get("namespace")) && nonempty(e.get("selector"))) {
        p.push("permissions.exec is not a list of { namespace, selector }".into());
    }
    if list("serviceAccountTokens", &|e| {
        strs(e.get("audiences"))
            && (e.get("maxSeconds").is_none() || is_int(e.get("maxSeconds")).is_some_and(|n| n >= 600.0))
    }) {
        p.push("permissions.serviceAccountTokens is not a list of { audiences, maxSeconds }".into());
    }
    if let Some(k) = perms.get("kubeconfigs")
        && !k.as_object().is_some_and(|k| k.get("add").is_some_and(Value::is_boolean) && (k.get("why").is_none() || is_str(k.get("why"))))
    {
        p.push("permissions.kubeconfigs is not { add, why }".into());
    }
    if let Some(c) = perms.get("contexts")
        && !c.as_object().is_some_and(|c| {
            c.get("link").and_then(Value::as_array).is_some_and(|a| a.iter().all(|x| x.as_str().is_some_and(|s| s.starts_with("/api"))))
                && (c.get("why").is_none() || is_str(c.get("why")))
        })
    {
        p.push("permissions.contexts is not { link: [paths], why }".into());
    }
    p
}

// --- Predicates (src/plugin-host/predicate.js) ----------------------------

pub fn predicate_problems(v: Option<&Value>, at: &str) -> Vec<String> {
    let Some(q) = obj(v) else { return vec![format!("{at} is not a predicate")] };
    let mut out = Vec::new();
    for k in ["all", "any"] {
        if let Some(l) = q.get(k) {
            match l.as_array() {
                None => out.push(format!("{at}.{k} is not a list")),
                Some(l) => {
                    for (i, x) in l.iter().enumerate() {
                        out.extend(predicate_problems(Some(x), &format!("{at}.{k}[{i}]")));
                    }
                }
            }
        }
    }
    if let Some(n) = q.get("not") {
        out.extend(predicate_problems(Some(n), &format!("{at}.not")));
    }
    if q.get("path").is_some() && !shape(q.get("path")) {
        out.push(format!("{at}.path is not a JSONPath"));
    }
    if q.get("condition").is_some() && !is_str(q.get("condition")) {
        out.push(format!("{at}.condition is not a string"));
    }
    if q.get("conditions").is_some() && !shape(q.get("conditions")) {
        out.push(format!("{at}.conditions is not a JSONPath"));
    }
    if q.get("within").is_some() && !str_of(q.get("within")).is_some_and(is_duration) {
        out.push(format!("{at}.within is not a duration"));
    }
    for k in ["atLeast", "atMost", "after", "before"] {
        if q.get(k).is_some_and(|v| !(v.is_number() || v.is_string())) {
            out.push(format!("{at}.{k} is not a number, a time or a template"));
        }
    }
    for k in ["in", "notIn"] {
        if q.get(k).is_some_and(|v| !v.is_array()) {
            out.push(format!("{at}.{k} is not a list"));
        }
    }
    if q.get("exists").is_some_and(|v| !v.is_boolean()) {
        out.push(format!("{at}.exists is not true or false"));
    }
    if q.get("matches").is_some() && !is_str(q.get("matches")) {
        out.push(format!("{at}.matches is not a regular expression"));
    }
    if ["all", "any", "not", "path", "condition"].iter().all(|k| q.get(*k).is_none()) {
        out.push(format!("{at} tests nothing"));
    }
    out
}

// --- Contributions (src/plugin-host/validate.js) --------------------------

fn list_of<'a>(v: Option<&'a Value>, at: &str, p: &mut Vec<String>) -> &'a [Value] {
    match v {
        None => &[],
        Some(v) => match v.as_array() {
            Some(a) => a,
            None => {
                p.push(format!("{at} is not a list"));
                &[]
            }
        },
    }
}

/// schema_from_problems: a step of the plugin's code (a name), or a
/// source (src/plugin-host/schemafrom.js), which may name one too.
fn schema_from_problems(v: &Value, at: &str, has_main: bool, step_at: &str) -> Vec<String> {
    let mut p = Vec::new();
    if v.is_string() {
        needs_code(has_main, step_at, &mut p);
        return p;
    }
    let Some(s) = v.as_object() else { return vec![format!("{at} is not a name nor a source")] };
    let (way, r) = match (s.get("get"), s.get("query")) {
        (Some(g), None) => ("get", Some(g)),
        (None, Some(q)) => ("query", Some(q)),
        _ => ("", None),
    };
    match r {
        None => p.push(format!("{at} has not one of get and query")),
        Some(r) => match r.as_object().filter(|r| nonempty(r.get("kind")) && (r.get("group").is_none() || is_str(r.get("group")))) {
            None => p.push(format!("{at}.{way} is not {{ group, kind, … }}")),
            Some(r) if way == "get" && !is_str(r.get("name")) => p.push(format!("{at}.get has no name")),
            Some(r) if way == "query" && r.get("where").is_some() => p.extend(predicate_problems(r.get("where"), &format!("{at}.query.where"))),
            Some(_) => {}
        },
    }
    if s.get("function").is_some() && !is_str(s.get("function")) {
        p.push(format!("{at}.function is not a name"));
    }
    if s.get("fields").is_some_and(|f| !f.is_object()) {
        p.push(format!("{at}.fields is not an object"));
    }
    for (k, f) in s.get("fields").and_then(Value::as_object).into_iter().flatten() {
        let fat = format!("{at}.fields.{k}");
        let Some(f) = f.as_object().filter(|f| f.get("enum").is_some() != f.get("items").is_some()) else {
            p.push(format!("{fat} has not one of enum and items"));
            continue;
        };
        for key in ["enum", "items", "value"] {
            if f.get(key).is_some() && !shape(f.get(key)) {
                p.push(format!("{fat}.{key} is not a JSONPath"));
            }
        }
        if f.get("where").is_some() {
            p.extend(predicate_problems(f.get("where"), &format!("{fat}.where")));
        }
        if f.get("label").is_some() && !is_str(f.get("label")) {
            p.push(format!("{fat}.label is not a template"));
        }
        if let Some(d) = f.get("default")
            && !d.is_string()
        {
            p.push(format!("{fat}.default is not first, last or a template"));
        }
    }
    if s.get("function").and_then(Value::as_str).is_some() {
        needs_code(has_main, step_at, &mut p);
    }
    p
}

/// lookup_problems: an attention rule's lookup (Thatch 0.4), one or a
/// list of { group, kind, name (a path in the object), namespace (one
/// too), path (a JSONPath template into the object found), as }.
fn lookup_problems(v: &Value, at: &str) -> Vec<String> {
    let one = [v.clone()];
    let list = if v.is_array() { v.as_array().map(Vec::as_slice).unwrap_or_default() } else { &one[..] };
    let mut p = Vec::new();
    if list.is_empty() {
        p.push(format!("{at} is not a lookup"));
    }
    for (i, l) in list.iter().enumerate() {
        let la = if v.is_array() { format!("{at}[{i}]") } else { at.to_string() };
        let Some(l) = l.as_object().filter(|l| nonempty(l.get("kind")) && (l.get("group").is_none() || is_str(l.get("group")))) else {
            p.push(format!("{la} is not {{ group, kind, name, path, as }}"));
            continue;
        };
        for f in ["name", "namespace"] {
            if (f == "name" || l.get(f).is_some()) && !shape(l.get(f)) {
                p.push(format!("{la}.{f} is not a JSONPath"));
            }
        }
        let path_ok = str_of(l.get("path")).is_some_and(|s| s.contains("{{") || shape(l.get("path")));
        if !path_ok {
            p.push(format!("{la}.path is not a JSONPath"));
        }
        if !str_of(l.get("as")).is_some_and(|s| s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')) {
            p.push(format!("{la}.as is not a name"));
        }
    }
    p
}

/// names_or_name: a nonempty name, or a list of them (columns' names).
fn names_or_name(v: &Value) -> bool {
    match v {
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => a.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty())),
        _ => false,
    }
}

fn needs_code(has_main: bool, at: &str, p: &mut Vec<String>) {
    if !has_main {
        p.push(format!("{at} needs the plugin's code (main)"));
    }
}

fn kind_problems(k: &Obj, at: &str, has_main: bool) -> Vec<String> {
    let mut p = Vec::new();
    for f in ["displayName", "plural", "description"] {
        if k.get(f).is_some() && !is_str(k.get(f)) {
            p.push(format!("{at}.{f} is not a string"));
        }
    }
    for (j, c) in list_of(k.get("columns"), &format!("{at}.columns"), &mut p).iter().enumerate() {
        let ca = format!("{at}.columns[{j}]");
        let Some(c) = c.as_object().filter(|c| nonempty(c.get("name"))) else {
            p.push(format!("{ca} has no name"));
            continue;
        };
        if c.get("path").is_none() && c.get("value").is_none() {
            p.push(format!("{ca} has neither path nor value"));
        }
        if c.get("path").is_some() && !shape(c.get("path")) {
            p.push(format!("{ca}.path is not a JSONPath"));
        }
        if c.get("value").is_some() {
            if !is_str(c.get("value")) {
                p.push(format!("{ca}.value is not a name"));
            } else {
                needs_code(has_main, &ca, &mut p);
            }
        }
        if c.get("replaces").is_some_and(|r| !names_or_name(r)) {
            p.push(format!("{ca}.replaces is not a column's name or a list of them"));
        }
    }
    if k.get("hideColumns").is_some_and(|h| !h.is_array() || !names_or_name(h)) {
        p.push(format!("{at}.hideColumns is not a list of columns' names"));
    }
    for (j, r) in list_of(k.get("status"), &format!("{at}.status"), &mut p).iter().enumerate() {
        let ra = format!("{at}.status[{j}]");
        let Some(r) = r.as_object() else {
            p.push(format!("{ra} is not a rule"));
            continue;
        };
        if !str_of(r.get("tone")).is_some_and(|t| TONES.contains(&t)) {
            p.push(format!("{ra}.tone is not one of {}", TONES.join(", ")));
        }
        p.extend(predicate_problems(r.get("when"), &format!("{ra}.when")));
    }
    for (j, r) in list_of(k.get("relations"), &format!("{at}.relations"), &mut p).iter().enumerate() {
        let ra = format!("{at}.relations[{j}]");
        let Some(r) = r.as_object().filter(|r| is_str(r.get("name")) && gk(r.get("target"))) else {
            p.push(format!("{ra} has no name and target {{ group, kind }}"));
            continue;
        };
        if !["namePath", "nameTemplate", "selector", "fieldSelector", "refersBack"].iter().any(|f| is_str(r.get(*f))) {
            p.push(format!("{ra} names no way to find its objects"));
        }
        for f in ["namePath", "refersBack", "detail"] {
            if r.get(f).is_some() && !shape(r.get(f)) {
                p.push(format!("{ra}.{f} is not a JSONPath"));
            }
        }
        if r.get("where").is_some() {
            p.extend(predicate_problems(r.get("where"), &format!("{ra}.where")));
        }
    }
    for (j, n) in list_of(k.get("notices"), &format!("{at}.notices"), &mut p).iter().enumerate() {
        let na = format!("{at}.notices[{j}]");
        let Some(n) = n.as_object().filter(|n| nonempty(n.get("title"))) else {
            p.push(format!("{na} has no title"));
            continue;
        };
        p.extend(predicate_problems(n.get("when"), &format!("{na}.when")));
        if n.get("text").is_some() && !is_str(n.get("text")) {
            p.push(format!("{na}.text is not a string"));
        }
        if n.get("tone").is_some() && !str_of(n.get("tone")).is_some_and(|t| TONES.contains(&t)) {
            p.push(format!("{na}.tone is not one of {}", TONES.join(", ")));
        }
        if n.get("action").is_some() && !is_str(n.get("action")) {
            p.push(format!("{na}.action is not an action's id"));
        }
    }
    if let Some(l) = k.get("layout") {
        match l.as_object() {
            None => p.push(format!("{at}.layout is not an object")),
            Some(l) => {
                let mut ids: Vec<String> = Vec::new();
                for (j, t) in list_of(l.get("tabs"), &format!("{at}.layout.tabs"), &mut p).iter().enumerate() {
                    if let Some(t) = t.as_str().filter(|t| HOST_TABS.contains(t)) {
                        ids.push(t.to_string());
                        continue;
                    }
                    if let Some(t) = t.as_object().filter(|t| str_of(t.get("id")).is_some_and(id_like) && is_str(t.get("label")) && is_str(t.get("view"))) {
                        ids.push(t["id"].as_str().unwrap_or_default().to_string());
                        needs_code(has_main, &format!("{at}.layout.tabs[{j}]"), &mut p);
                        continue;
                    }
                    p.push(format!("{at}.layout.tabs[{j}] is not a tab"));
                }
                // each tab once: its id is its key on the page (timeline and
                // events are two tabs since Thatch 0.4.0)
                for (j, id) in ids.iter().enumerate() {
                    if ids[..j].contains(id) {
                        p.push(format!("{at}.layout.tabs lists {id} twice"));
                    }
                }
                if l.get("first").is_some() && !str_of(l.get("first")).is_some_and(|f| ids.is_empty() || ids.iter().any(|i| i == f)) {
                    p.push(format!("{at}.layout.first is not one of its tabs"));
                }
                for (j, w) in list_of(l.get("overview"), &format!("{at}.layout.overview"), &mut p).iter().enumerate() {
                    let wa = format!("{at}.layout.overview[{j}]");
                    let Some(w) = w.as_object().filter(|w| str_of(w.get("widget")).is_some_and(|x| WIDGETS.contains(&x))) else {
                        p.push(format!("{wa} is not a widget"));
                        continue;
                    };
                    let widget = w["widget"].as_str().unwrap_or_default();
                    if widget == "keyValues" {
                        let items = w.get("items").and_then(Value::as_array).filter(|a| {
                            a.iter().all(|it| it.as_object().is_some_and(|it| is_str(it.get("label")) && (is_str(it.get("path")) || is_str(it.get("template")))))
                        });
                        match items {
                            None => p.push(format!("{wa}.items is not a list of {{ label, path or template }}")),
                            Some(items) => {
                                for (n, it) in items.iter().enumerate() {
                                    if it.get("path").is_some() && !shape(it.get("path")) {
                                        p.push(format!("{wa}.items[{n}].path is not a JSONPath"));
                                    }
                                }
                            }
                        }
                    }
                    if widget == "view" {
                        if !is_str(w.get("view")) {
                            p.push(format!("{wa}.view is not a name"));
                        } else {
                            needs_code(has_main, &wa, &mut p);
                        }
                    }
                }
            }
        }
    }
    p
}

fn step_problems(s: &Value, at: &str, has_main: bool) -> Vec<String> {
    let Some(s) = s.as_object().filter(|s| str_of(s.get("type")).is_some_and(|t| STEPS.contains(&t))) else {
        return vec![format!("{at}.type is not one of {}", STEPS.join(", "))];
    };
    let mut p = Vec::new();
    match s["type"].as_str().unwrap_or_default() {
        "explain" if !is_str(s.get("text")) => p.push(format!("{at} has no text")),
        "ask" => {
            if s.get("schema").is_none() && s.get("schemaFrom").is_none() {
                p.push(format!("{at} has neither schema nor schemaFrom"));
            }
            if s.get("schema").is_some() && !obj(s.get("schema")).is_some_and(|o| obj(o.get("properties")).is_some()) {
                p.push(format!("{at}.schema is not an object's schema with properties"));
            }
            if let Some(v) = s.get("schemaFrom") {
                p.extend(schema_from_problems(v, &format!("{at}.schemaFrom"), has_main, at));
            }
        }
        "check" => {
            if s.get("access").is_none() && s.get("predicates").is_none() {
                p.push(format!("{at} has neither access nor predicates"));
            }
            if let Some(a) = s.get("access")
                && a.as_str() != Some("change")
                && !a.as_array().is_some_and(|l| l.iter().all(|x| x.as_object().is_some_and(|x| is_str(x.get("verb")) && is_str(x.get("resource")))))
            {
                p.push(format!("{at}.access is neither change nor a list of {{ verb, resource }}"));
            }
            for (j, q) in list_of(s.get("predicates"), &format!("{at}.predicates"), &mut p).iter().enumerate() {
                p.extend(predicate_problems(Some(q), &format!("{at}.predicates[{j}]")));
            }
        }
        "change" => match s.get("objects").and_then(Value::as_array).filter(|a| !a.is_empty()) {
            None => p.push(format!("{at}.objects is not a list of changes")),
            Some(objects) => {
                for (j, o) in objects.iter().enumerate() {
                    let oa = format!("{at}.objects[{j}]");
                    let Some(o) = o.as_object().filter(|o| str_of(o.get("op")).is_some_and(|op| ["create", "patch", "delete"].contains(&op))) else {
                        p.push(format!("{oa}.op is not one of create, patch, delete"));
                        continue;
                    };
                    let op = o["op"].as_str().unwrap_or_default();
                    if op == "create" && obj(o.get("object")).is_none() {
                        p.push(format!("{oa} has no object"));
                    }
                    if op == "patch" && obj(o.get("patch")).is_none() {
                        p.push(format!("{oa} has no patch"));
                    }
                    if o.get("target").is_some() && obj(o.get("target")).is_none() {
                        p.push(format!("{oa}.target is not an object"));
                    }
                    if o.get("if").is_some() && !is_str(o.get("if")) {
                        p.push(format!("{oa}.if is not a template"));
                    }
                }
            }
        },
        "follow" => {
            if s.get("until").is_none() && s.get("gone") != Some(&Value::Bool(true)) {
                p.push(format!("{at} has neither until nor gone"));
            }
            if s.get("until").is_some() {
                p.extend(predicate_problems(s.get("until"), &format!("{at}.until")));
            }
            // a duration, or (Thatch 0.4.2) a template that gives one
            if s.get("timeout").is_some() && !str_of(s.get("timeout")).is_some_and(|t| is_duration(t) || t.contains("{{")) {
                p.push(format!("{at}.timeout is not a duration"));
            }
            if s.get("progress").is_some() && !shape(s.get("progress")) {
                p.push(format!("{at}.progress is not a JSONPath"));
            }
            if s.get("afterChange").is_some() && !(str_of(s.get("afterChange")) == Some("generation") || shape(s.get("afterChange"))) {
                p.push(format!("{at}.afterChange is not generation nor a JSONPath"));
            }
        }
        _ => {}
    }
    p
}

pub fn contribution_problems(c: &Obj, has_main: bool) -> Vec<String> {
    let mut p = Vec::new();
    for (i, k) in c.get("kinds").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default().iter().enumerate() {
        if gk(Some(k))
            && let Some(k) = k.as_object()
        {
            p.extend(kind_problems(k, &format!("contributions.kinds[{i}]"), has_main));
        }
    }
    // Thatch 0.2's perspectives, an item with entries, are sections now.
    for (i, s) in list_of(c.get("perspectives"), "contributions.perspectives", &mut p).iter().enumerate() {
        if is_legacy_section(s) {
            p.extend(section_problems(s, &format!("contributions.perspectives[{i}]"), has_main));
        }
    }
    for (i, s) in list_of(c.get("sidebarSections"), "contributions.sidebarSections", &mut p).iter().enumerate() {
        p.extend(section_problems(s, &format!("contributions.sidebarSections[{i}]"), has_main));
    }
    let mut ids: Vec<String> = Vec::new();
    for (i, a) in list_of(c.get("actions"), "contributions.actions", &mut p).iter().enumerate() {
        let at = format!("contributions.actions[{i}]");
        let Some(a) = a.as_object().filter(|a| str_of(a.get("id")).is_some_and(id_like) && nonempty(a.get("title"))) else {
            p.push(format!("{at} has no id and title"));
            continue;
        };
        let id = a["id"].as_str().unwrap_or_default().to_string();
        if ids.contains(&id) {
            p.push(format!("{at}.id is there twice"));
        }
        ids.push(id);
        if a.get("kinds").is_some() && !a["kinds"].as_array().is_some_and(|l| l.iter().all(|k| gk(Some(k)))) {
            p.push(format!("{at}.kinds is not a list of {{ group, kind }}"));
        }
        if a.get("on").is_some() && !a["on"].as_array().is_some_and(|l| l.iter().all(|x| x.as_str().is_some_and(|x| PLACES.contains(&x)))) {
            p.push(format!("{at}.on is not a list of {}", PLACES.join(", ")));
        }
        if a.get("entries").is_some() && !strs(a.get("entries")) {
            p.push(format!("{at}.entries is not a list of perspective entries"));
        }
        if a.get("primary").is_some_and(|v| !v.is_boolean()) {
            p.push(format!("{at}.primary is not true or false"));
        }
        if a.get("order").is_some_and(|v| !(v.is_i64() || v.is_u64())) {
            p.push(format!("{at}.order is not a whole number"));
        }
        if a.get("when").is_some() {
            p.extend(predicate_problems(a.get("when"), &format!("{at}.when")));
        }
        let Some(steps) = a.get("steps").and_then(Value::as_array).filter(|s| !s.is_empty()) else {
            p.push(format!("{at}.steps is not a list of steps"));
            continue;
        };
        for (j, s) in steps.iter().enumerate() {
            p.extend(step_problems(s, &format!("{at}.steps[{j}]"), has_main));
        }
        for (j, s) in list_of(a.get("finally"), &format!("{at}.finally"), &mut p).iter().enumerate() {
            if str_of(s.get("type")) != Some("change") {
                p.push(format!("{at}.finally[{j}] is not a change"));
            } else {
                p.extend(step_problems(s, &format!("{at}.finally[{j}]"), has_main));
            }
        }
    }
    let mut flow_ids: Vec<String> = Vec::new();
    let flows = list_of(c.get("flows"), "contributions.flows", &mut p);
    for (i, f) in flows.iter().enumerate() {
        if let Some(id) = str_of(f.get("id")).filter(|_| f.is_object()) {
            if flow_ids.iter().any(|x| x == id) {
                p.push(format!("contributions.flows[{i}].id is there twice"));
            }
            flow_ids.push(id.to_string());
        }
    }
    for (i, s) in c.get("perspectives").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default().iter().enumerate() {
        if !is_legacy_section(s) {
            p.extend(perspective_problems(s, &format!("contributions.perspectives[{i}]"), has_main, &flow_ids));
        }
    }
    for (i, f) in flows.iter().enumerate() {
        p.extend(flow_problems(f, &format!("contributions.flows[{i}]"), &ids, &flow_ids, c, has_main));
    }
    // Skills for Claude (Thatch 0.4, skills.rs): their files are checked
    // at install; here their shape.
    let mut skill_ids: Vec<&str> = Vec::new();
    for (i, s) in list_of(c.get("skills"), "contributions.skills", &mut p).iter().enumerate() {
        let at = format!("contributions.skills[{i}]");
        let Some(id) = str_of(s.get("id")).filter(|x| id_like(x)) else {
            p.push(format!("{at} has no id"));
            continue;
        };
        if skill_ids.contains(&id) {
            p.push(format!("{at}.id is there twice"));
        }
        skill_ids.push(id);
        let path_ok = str_of(s.get("path")).and_then(|x| x.strip_prefix("skills/")).map(|x| x.strip_suffix('/').unwrap_or(x)).is_some_and(id_like);
        if !path_ok {
            p.push(format!("{at}.path is not a folder skills/<name>"));
        }
    }
    // A notice's action is one of the plugin's own.
    for (i, k) in c.get("kinds").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default().iter().enumerate() {
        for (j, n) in k.get("notices").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default().iter().enumerate() {
            if let Some(a) = str_of(n.get("action"))
                && !ids.iter().any(|x| x == a)
            {
                p.push(format!("contributions.kinds[{i}].notices[{j}].action is not one of its actions"));
            }
        }
    }
    if c.get("glossary").is_some() && !str_map(c.get("glossary")) {
        p.push("contributions.glossary is not a map of terms to words".into());
    }
    p
}

// --- Perspectives, sections and flows (ADR 0011) ---------------------------

/// is_legacy_section says whether an item of perspectives is Thatch 0.2's
/// sidebar section (it has entries), read as a sidebarSections item.
pub fn is_legacy_section(s: &Value) -> bool {
    s.as_object().is_some_and(|o| o.contains_key("entries") && !o.contains_key("sidebar"))
}

/// hands_contexts says whether permissions ask for what Thatch 0.4
/// brought: to add kubeconfigs or linked contexts.
pub fn hands_contexts(perm: Option<&Value>) -> bool {
    obj(perm).is_some_and(|p| p.get("kubeconfigs").is_some() || p.get("contexts").is_some())
}

/// uses_perspectives says whether contributions use ADR 0011's fields,
/// which need Thatch 0.3.0.
pub fn uses_perspectives(c: Option<&Value>) -> bool {
    let Some(c) = obj(c) else { return false };
    c.contains_key("flows")
        || c.contains_key("sidebarSections")
        || c.get("perspectives").and_then(Value::as_array).is_some_and(|l| l.iter().any(|s| !is_legacy_section(s)))
}

fn section_problems(s: &Value, at: &str, has_main: bool) -> Vec<String> {
    let mut p = Vec::new();
    let Some(s) = s.as_object().filter(|s| str_of(s.get("id")).is_some_and(id_like) && is_str(s.get("title"))) else {
        return vec![format!("{at} has no id and title")];
    };
    let Some(entries) = s.get("entries").and_then(Value::as_array).filter(|a| !a.is_empty()) else {
        return vec![format!("{at}.entries is not a list of entries")];
    };
    let mut seen: Vec<&str> = Vec::new();
    for (j, e) in entries.iter().enumerate() {
        let ea = format!("{at}.entries[{j}]");
        let Some(e) = e.as_object().filter(|e| str_of(e.get("id")).is_some_and(id_like) && is_str(e.get("label"))) else {
            p.push(format!("{ea} has no id and label"));
            continue;
        };
        let id = e["id"].as_str().unwrap_or_default();
        if seen.contains(&id) {
            p.push(format!("{ea}.id is there twice"));
        }
        seen.push(id);
        if ["kind", "list", "view"].iter().filter(|w| e.get(**w).is_some()).count() != 1 {
            p.push(format!("{ea} is not one of kind, list or view"));
            continue;
        }
        if e.get("kind").is_some() && !gk(e.get("kind")) {
            p.push(format!("{ea}.kind has no group and kind"));
        }
        if let Some(l) = e.get("list") {
            if !gk(Some(l)) {
                p.push(format!("{ea}.list has no group and kind"));
            } else if l.get("where").is_some() {
                p.extend(predicate_problems(l.get("where"), &format!("{ea}.list.where")));
            }
        }
        if e.get("view").is_some() {
            if !is_str(e.get("view")) {
                p.push(format!("{ea}.view is not a name"));
            } else {
                needs_code(has_main, &ea, &mut p);
            }
        }
    }
    p
}

/// query_problems: a dashboard's or a namespace picker's query.
pub fn query_problems(q: Option<&Value>, at: &str) -> Vec<String> {
    if !gk(q) {
        return vec![format!("{at} has no group and kind")];
    }
    let q = obj(q).expect("gk is an object");
    let mut p = Vec::new();
    for f in ["namespace", "selector", "fieldSelector"] {
        if q.get(f).is_some() && !is_str(q.get(f)) {
            p.push(format!("{at}.{f} is not a string"));
        }
    }
    if q.get("where").is_some() {
        p.extend(predicate_problems(q.get("where"), &format!("{at}.where")));
    }
    p
}

pub const DASH_WIDGETS: &[&str] = &["stat", "distribution", "breakdown", "list", "meter", "attention", "activity", "text", "view"];
pub const RESULTS: &[&str] = &["text", "kubeconfig"];

fn widget_needs(w: &str) -> &'static [&'static str] {
    match w {
        "stat" | "list" | "activity" => &["query"],
        "distribution" | "breakdown" => &["query", "by"],
        "meter" => &["query", "max"],
        "attention" => &["query", "rules"],
        "text" => &["text"],
        _ => &["view"],
    }
}

fn int_from(v: Option<&Value>, min: f64) -> bool {
    is_int(v).is_some_and(|n| n >= min)
}

fn widget_problems(w: &Value, at: &str, has_main: bool) -> Vec<String> {
    let Some(w) = w.as_object().filter(|w| str_of(w.get("widget")).is_some_and(|t| DASH_WIDGETS.contains(&t))) else {
        return vec![format!("{at}.widget is not one of {}", DASH_WIDGETS.join(", "))];
    };
    let kind = w["widget"].as_str().unwrap_or_default();
    let mut p = Vec::new();
    for f in widget_needs(kind) {
        if w.get(*f).is_none() {
            p.push(format!("{at} has no {f}"));
        }
    }
    if w.get("query").is_some() {
        p.extend(query_problems(w.get("query"), &format!("{at}.query")));
    }
    if w.get("of").is_some() {
        p.extend(query_problems(w.get("of"), &format!("{at}.of")));
    }
    if w.get("span").is_some() && !is_int(w.get("span")).is_some_and(|n| (1.0..=4.0).contains(&n)) {
        p.push(format!("{at}.span is not 1, 2, 3 or 4"));
    }
    for f in ["by", "sum", "max", "value"] {
        if w.get(f).is_some() && !shape(w.get(f)) {
            p.push(format!("{at}.{f} is not a JSONPath"));
        }
    }
    if w.get("tone").is_some() && !str_of(w.get("tone")).is_some_and(|t| TONES.contains(&t)) {
        p.push(format!("{at}.tone is not one of {}", TONES.join(", ")));
    }
    if w.get("tones").is_some() && !obj(w.get("tones")).is_some_and(|o| o.values().all(|t| t.as_str().is_some_and(|t| TONES.contains(&t)))) {
        p.push(format!("{at}.tones is not a map of values to tones"));
    }
    if w.get("order").is_some() && !strs(w.get("order")) {
        p.push(format!("{at}.order is not a list of values"));
    }
    if w.get("as").is_some() && !str_of(w.get("as")).is_some_and(|a| ["bar", "tiles", "both"].contains(&a)) {
        p.push(format!("{at}.as is not one of bar, tiles, both"));
    }
    if let Some(k) = w.get("keys") {
        if !k.is_object() || !shape(k.get("path")) {
            p.push(format!("{at}.keys has no query and path"));
        } else {
            p.extend(query_problems(k.get("query"), &format!("{at}.keys.query")));
        }
    }
    for (j, c) in list_of(w.get("columns"), &format!("{at}.columns"), &mut p).iter().enumerate() {
        // a column is a path's, or (Thatch 0.4) a value of the plugin's code
        if c.is_object() && nonempty(c.get("name")) && c.get("path").is_none() && c.get("value").is_some() {
            if is_str(c.get("value")) {
                needs_code(has_main, &format!("{at}.columns[{j}]"), &mut p);
            } else {
                p.push(format!("{at}.columns[{j}].value is not a name"));
            }
        } else if !(c.is_object() && nonempty(c.get("name")) && shape(c.get("path"))) {
            p.push(format!("{at}.columns[{j}] has no name and path"));
        }
    }
    if w.get("unit").is_some() && !nonempty(w.get("unit")) {
        p.push(format!("{at}.unit is not a unit"));
    }
    if w.get("sort").is_some() && !obj(w.get("sort")).is_some_and(|s| shape(s.get("path"))) {
        p.push(format!("{at}.sort has no path"));
    }
    if w.get("limit").is_some() && !int_from(w.get("limit"), 1.0) {
        p.push(format!("{at}.limit is not a number from 1"));
    }
    if kind == "meter" && w.get("value").is_none() == w.get("count").is_none() {
        p.push(format!("{at} has not exactly one of value and count"));
    }
    if let Some(c) = w.get("count") {
        if !c.is_object() || !shape(c.get("refersBack")) {
            p.push(format!("{at}.count has no query and refersBack"));
        } else {
            p.extend(query_problems(c.get("query"), &format!("{at}.count.query")));
        }
    }
    if let Some(rules) = w.get("rules") {
        match rules.as_array().filter(|r| !r.is_empty()) {
            None => p.push(format!("{at}.rules is not a list of rules")),
            Some(rules) => {
                for (j, r) in rules.iter().enumerate() {
                    let ra = format!("{at}.rules[{j}]");
                    if !(r.is_object() && is_str(r.get("title"))) {
                        p.push(format!("{ra} has no title"));
                        continue;
                    }
                    p.extend(predicate_problems(r.get("when"), &format!("{ra}.when")));
                    if r.get("tone").is_some() && !str_of(r.get("tone")).is_some_and(|t| TONES.contains(&t)) {
                        p.push(format!("{ra}.tone is not one of {}", TONES.join(", ")));
                    }
                    if r.get("query").is_some() {
                        p.extend(query_problems(r.get("query"), &format!("{ra}.query")));
                    }
                    if let Some(l) = r.get("lookup") {
                        p.extend(lookup_problems(l, &format!("{ra}.lookup")));
                    }
                    if r.get("pill").is_some() && !shape(r.get("pill")) {
                        p.push(format!("{ra}.pill is not a path"));
                    }
                }
            }
        }
    }
    if w.get("text").is_some() && !is_str(w.get("text")) {
        p.push(format!("{at}.text is not a string"));
    }
    if kind == "view" && w.get("view").is_some() {
        if !is_str(w.get("view")) {
            p.push(format!("{at}.view is not a name"));
        } else {
            needs_code(has_main, at, &mut p);
        }
    }
    p
}

fn dashboard_problems(d: &Value, at: &str, has_main: bool) -> Vec<String> {
    let Some(d) = d.as_object().filter(|d| d.get("widgets").is_none() != d.get("view").is_none()) else {
        return vec![format!("{at} has not exactly one of widgets and view")];
    };
    let mut p = Vec::new();
    if d.get("view").is_some() {
        if !is_str(d.get("view")) {
            p.push(format!("{at}.view is not a name"));
        } else {
            needs_code(has_main, at, &mut p);
        }
    }
    if let Some(ws) = d.get("widgets") {
        match ws.as_array().filter(|a| !a.is_empty()) {
            None => p.push(format!("{at}.widgets is not a list of widgets")),
            Some(ws) => {
                for (j, w) in ws.iter().enumerate() {
                    p.extend(widget_problems(w, &format!("{at}.widgets[{j}]"), has_main));
                }
            }
        }
    }
    p
}

const ITEM_WAYS: &[&str] = &["home", "kind", "list", "page", "flow"];

fn perspective_problems(s: &Value, at: &str, has_main: bool, flow_ids: &[String]) -> Vec<String> {
    let Some(s) = s.as_object().filter(|s| str_of(s.get("id")).is_some_and(id_like) && nonempty(s.get("title"))) else {
        return vec![format!("{at} has no id and title")];
    };
    let mut p = Vec::new();
    for f in ["description", "icon"] {
        if s.get(f).is_some() && !is_str(s.get(f)) {
            p.push(format!("{at}.{f} is not a string"));
        }
    }
    if let Some(n) = s.get("namespace") {
        match n.as_object() {
            None => p.push(format!("{at}.namespace is not an object")),
            Some(n) => {
                for f in ["label", "all"] {
                    if n.get(f).is_some() && !is_str(n.get(f)) {
                        p.push(format!("{at}.namespace.{f} is not a string"));
                    }
                }
                // one query, or a list (Thatch 0.4: one; a path to read)
                let one = n.get("from").filter(|f| f.is_object()).cloned().map(|f| Value::Array(vec![f]));
                for (j, q) in list_of(one.as_ref().or(n.get("from")), &format!("{at}.namespace.from"), &mut p).iter().enumerate() {
                    p.extend(query_problems(Some(q), &format!("{at}.namespace.from[{j}]")));
                    if q.get("path").is_some() && !shape(q.get("path")) {
                        p.push(format!("{at}.namespace.from[{j}].path is not a JSONPath"));
                    }
                }
            }
        }
    }
    let mut pages: Vec<&str> = Vec::new();
    for (j, g) in list_of(s.get("pages"), &format!("{at}.pages"), &mut p).iter().enumerate() {
        let ga = format!("{at}.pages[{j}]");
        let Some(id) = str_of(g.get("id")).filter(|id| g.is_object() && id_like(id) && is_str(g.get("title"))) else {
            p.push(format!("{ga} has no id and title"));
            continue;
        };
        if pages.contains(&id) {
            p.push(format!("{ga}.id is there twice"));
        }
        pages.push(id);
        p.extend(dashboard_problems(g, &ga, has_main));
    }
    match s.get("home") {
        None => p.push(format!("{at} has no home")),
        Some(h) => p.extend(dashboard_problems(h, &format!("{at}.home"), has_main)),
    }
    if let Some(h) = s.get("homeAll") {
        p.extend(dashboard_problems(h, &format!("{at}.homeAll"), has_main));
    }
    let Some(sidebar) = s.get("sidebar").and_then(Value::as_array).filter(|a| !a.is_empty()) else {
        p.push(format!("{at}.sidebar is not a list of sections"));
        return p;
    };
    let mut seen: Vec<&str> = Vec::new();
    for (j, sec) in sidebar.iter().enumerate() {
        let sa = format!("{at}.sidebar[{j}]");
        let Some(items) = sec.get("items").and_then(Value::as_array).filter(|a| sec.is_object() && !a.is_empty()) else {
            p.push(format!("{sa}.items is not a list of entries"));
            continue;
        };
        if sec.get("title").is_some() && !is_str(sec.get("title")) {
            p.push(format!("{sa}.title is not a string"));
        }
        for (n, e) in items.iter().enumerate() {
            let ea = format!("{sa}.items[{n}]");
            let Some(e) = e.as_object().filter(|e| str_of(e.get("id")).is_some_and(id_like) && nonempty(e.get("label"))) else {
                p.push(format!("{ea} has no id and label"));
                continue;
            };
            let id = e["id"].as_str().unwrap_or_default();
            if seen.contains(&id) {
                p.push(format!("{ea}.id is there twice"));
            }
            seen.push(id);
            if ITEM_WAYS.iter().filter(|w| e.get(**w).is_some()).count() != 1 {
                p.push(format!("{ea} is not one of {}", ITEM_WAYS.join(", ")));
                continue;
            }
            if e.get("home").is_some() && e.get("home") != Some(&Value::Bool(true)) {
                p.push(format!("{ea}.home is not true"));
            }
            if e.get("kind").is_some() && !gk(e.get("kind")) {
                p.push(format!("{ea}.kind has no group and kind"));
            }
            if let Some(l) = e.get("list") {
                if !gk(Some(l)) {
                    p.push(format!("{ea}.list has no group and kind"));
                } else if l.get("where").is_some() {
                    p.extend(predicate_problems(l.get("where"), &format!("{ea}.list.where")));
                }
            }
            if e.get("page").is_some() && !str_of(e.get("page")).is_some_and(|x| pages.contains(&x)) {
                p.push(format!("{ea}.page is not one of its pages"));
            }
            if e.get("flow").is_some() && !str_of(e.get("flow")).is_some_and(|x| flow_ids.iter().any(|f| f == x)) {
                p.push(format!("{ea}.flow is not one of the plugin's flows"));
            }
            if e.get("count").is_some() && !e["count"].is_boolean() {
                p.push(format!("{ea}.count is not true or false"));
            }
        }
    }
    p
}

const STEP_WAYS: &[&str] = &["ask", "explain", "action", "choose", "flow"];

fn flow_problems(f: &Value, at: &str, action_ids: &[String], flow_ids: &[String], c: &Obj, has_main: bool) -> Vec<String> {
    let Some(f) = f.as_object().filter(|f| str_of(f.get("id")).is_some_and(id_like) && nonempty(f.get("title"))) else {
        return vec![format!("{at} has no id and title")];
    };
    let own = f["id"].as_str().unwrap_or_default();
    let mut p = Vec::new();
    if let Some(ps) = f.get("perspective") {
        let known = c
            .get("perspectives")
            .and_then(Value::as_array)
            .is_some_and(|l| l.iter().any(|s| s.is_object() && !is_legacy_section(s) && s.get("id") == Some(ps)));
        if !known {
            p.push(format!("{at}.perspective is not one of the plugin's perspectives"));
        }
    }
    match f.get("steps").and_then(Value::as_array).filter(|a| !a.is_empty()) {
        None => p.push(format!("{at}.steps is not a list of steps")),
        Some(steps) => {
            let mut seen: Vec<&str> = Vec::new();
            for (j, s) in steps.iter().enumerate() {
                let sa = format!("{at}.steps[{j}]");
                let Some(s) = s.as_object().filter(|s| str_of(s.get("id")).is_some_and(id_like) && is_str(s.get("title"))) else {
                    p.push(format!("{sa} has no id and title"));
                    continue;
                };
                let id = s["id"].as_str().unwrap_or_default();
                if seen.contains(&id) {
                    p.push(format!("{sa}.id is there twice"));
                }
                seen.push(id);
                // a step with schemaFrom (and no ask) asks too
                let ways = STEP_WAYS.iter().filter(|w| s.get(**w).is_some()).count() + usize::from(s.get("schemaFrom").is_some() && s.get("ask").is_none());
                if ways != 1 {
                    p.push(format!("{sa} is not one of {}", STEP_WAYS.join(", ")));
                    continue;
                }
                if let Some(v) = s.get("schemaFrom") {
                    p.extend(schema_from_problems(v, &format!("{sa}.schemaFrom"), has_main, &sa));
                }
                if s.get("if").is_some() && !is_str(s.get("if")) {
                    p.push(format!("{sa}.if is not a template"));
                }
                if s.get("ask").is_some() && !obj(s.get("ask")).is_some_and(|a| obj(a.get("properties")).is_some()) {
                    p.push(format!("{sa}.ask is not an object's schema with properties"));
                }
                if s.get("explain").is_some() && !is_str(s.get("explain")) {
                    p.push(format!("{sa}.explain is not a text"));
                }
                if s.get("action").is_some() && !str_of(s.get("action")).is_some_and(|a| action_ids.iter().any(|x| x == a)) {
                    p.push(format!("{sa}.action is not one of the plugin's actions"));
                }
                if s.get("flow").is_some() && !str_of(s.get("flow")).is_some_and(|x| x != own && flow_ids.iter().any(|f| f == x)) {
                    p.push(format!("{sa}.flow is not another of the plugin's flows"));
                }
                if let Some(ch) = s.get("choose") {
                    if !ch.is_object() {
                        p.push(format!("{sa}.choose has no query"));
                    } else {
                        p.extend(query_problems(ch.get("query"), &format!("{sa}.choose.query")));
                    }
                }
                if s.get("target").is_some() && obj(s.get("target")).is_none() {
                    p.push(format!("{sa}.target is not an object"));
                }
                if s.get("answers").is_some() && obj(s.get("answers")).is_none() {
                    p.push(format!("{sa}.answers is not an object"));
                }
            }
        }
    }
    match obj(f.get("end")).filter(|e| is_str(e.get("title"))) {
        None => p.push(format!("{at}.end has no title")),
        Some(e) => {
            if e.get("text").is_some() && !is_str(e.get("text")) {
                p.push(format!("{at}.end.text is not a template"));
            }
            for (j, l) in list_of(e.get("links"), &format!("{at}.end.links"), &mut p).iter().enumerate() {
                if !(l.is_object() && is_str(l.get("label")) && is_str(l.get("kind"))) {
                    p.push(format!("{at}.end.links[{j}] has no label and kind"));
                }
            }
            for (j, r) in list_of(e.get("results"), &format!("{at}.end.results"), &mut p).iter().enumerate() {
                let ra = format!("{at}.end.results[{j}]");
                let Some(t) = str_of(r.get("type")).filter(|t| RESULTS.contains(t) && is_str(r.get("label"))) else {
                    p.push(format!("{ra} has no label and type {}", RESULTS.join(" or ")));
                    continue;
                };
                if t == "text" && !is_str(r.get("value")) {
                    p.push(format!("{ra} has no value"));
                }
                if t == "kubeconfig" {
                    if !obj(r.get("serviceAccount")).is_some_and(|s| is_str(s.get("namespace")) && is_str(s.get("name"))) {
                        p.push(format!("{ra} has no serviceAccount {{ namespace, name }}"));
                    }
                    if r.get("audiences").is_some() && !strs(r.get("audiences")) {
                        p.push(format!("{ra}.audiences is not a list of strings"));
                    }
                    if r.get("expirationSeconds").is_some() && !int_from(r.get("expirationSeconds"), 600.0) {
                        p.push(format!("{ra}.expirationSeconds is not a number from 600"));
                    }
                }
            }
        }
    }
    p
}

fn contributions_of(m: &Obj) -> Option<&Value> {
    m.get("contributions")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_the_shared_cases() {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/manifests.json");
        let all: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        let mut wrong = Vec::new();
        let mut ran = 0;
        for c in all["cases"].as_array().unwrap() {
            if c.get("jsOnly").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            ran += 1;
            let got = problems(&c["manifest"]);
            let want: Vec<String> = c["problems"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect();
            if got != want {
                wrong.push(format!("{}:\n  got  {got:?}\n  want {want:?}", c["why"]));
            }
        }
        assert!(ran > 10);
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn reads_shapes_mains_and_durations() {
        let s = |x: &str| shape(Some(&Value::String(x.into())));
        assert!(s(".status.phase") && s("{.a[0].b}") && s(r#".c[?(@.type=="Ready")].reason"#) && s("[0]"));
        assert!(!s("status") && !s(".a[") && !s(".a]") && !s(r#".a["x]"#) && !s(""));
        assert!(is_main("dist/main.js") && is_main("a.mjs") && is_main("a//b.js"));
        assert!(!is_main("/a.js") && !is_main("../a.js") && !is_main("a/./b.js") && !is_main(".js") && !is_main("a.ts") && !is_main("a b.js"));
        assert!(is_duration("2m") && is_duration("1h30m") && is_duration("1.5s") && is_duration("250ms"));
        assert!(!is_duration("") && !is_duration("2") && !is_duration("m") && !is_duration("1.s") && !is_duration("1d"));
    }
}
