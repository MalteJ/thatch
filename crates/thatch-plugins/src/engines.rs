// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A plugin's `engines.thatch`: the versions of Thatch it works with, a
//! range as npm writes them (`>=0.2.0`, `^0.2`, `~0.2.1`, `0.2.x`,
//! `>=0.2.0 <0.4.0`, `a || b`). A version's prerelease and build are left
//! out on both sides: a build of `0.2.0-dev` counts as `0.2.0`. The window
//! reads them the same way (`src/semver.js`); the cases in
//! `testdata/engines.json` hold for both.

type Version = [u64; 3];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Op {
    Ge,
    Gt,
    Lt,
    Le,
    Eq,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Comparator {
    op: Op,
    v: Version,
}

fn wild(s: &str) -> bool {
    matches!(s, "x" | "X" | "*")
}

/// partial reads `1`, `1.2`, `1.2.3`, `1.x`, `v1.2.3-pre+build`: its
/// parts, `None` for one that is missing or a wildcard.
fn partial(s: &str) -> Option<[Option<u64>; 3]> {
    let s = s.strip_prefix('v').unwrap_or(s);
    let core = s.split(['-', '+']).next()?;
    let rest = &s[core.len()..];
    if !rest.is_empty() {
        // -pre and +build: letters, digits, dots and dashes
        let tail = &rest[1..];
        if tail.is_empty() || !tail.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '+') {
            return None;
        }
    }
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let mut out = [None; 3];
    for (i, p) in parts.iter().enumerate() {
        if wild(p) {
            continue;
        }
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        out[i] = Some(p.parse().ok()?);
    }
    Some(out)
}

/// compare_versions orders two versions as semver does: by major, minor
/// and patch, and a prerelease before its release (`0.2.0-rc.1` <
/// `0.2.0`); prereleases by their identifiers, numbers as numbers. `None`
/// when either is not a version.
pub fn compare_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    use std::cmp::Ordering;
    let pre = |v: &str| -> Option<Vec<String>> {
        let v = v.trim().split('+').next()?;
        v.split_once('-').map(|(_, p)| p.split('.').map(str::to_string).collect())
    };
    let (va, vb) = (parse_version(a)?, parse_version(b)?);
    let core = va.cmp(&vb);
    if core != Ordering::Equal {
        return Some(core);
    }
    Some(match (pre(a), pre(b)) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(x), Some(y)) => {
            for (p, q) in x.iter().zip(y.iter()) {
                let o = match (p.parse::<u64>(), q.parse::<u64>()) {
                    (Ok(m), Ok(n)) => m.cmp(&n),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    _ => p.cmp(q),
                };
                if o != Ordering::Equal {
                    return Some(o);
                }
            }
            x.len().cmp(&y.len())
        }
    })
}

/// parse_version is a version's major, minor and patch.
pub fn parse_version(v: &str) -> Option<[u64; 3]> {
    match partial(v.trim())? {
        [Some(a), Some(b), Some(c)] => Some([a, b, c]),
        _ => None,
    }
}

fn comparators(token: &str) -> Option<Vec<Comparator>> {
    let (op, rest) = ["<=", ">=", "<", ">", "=", "^", "~"]
        .iter()
        .find_map(|o| token.strip_prefix(o).map(|r| (*o, r)))
        .unwrap_or(("", token));
    if op.is_empty() && wild(rest) {
        return Some(Vec::new());
    }
    let p = partial(rest)?;
    let given = p.iter().position(Option::is_none).unwrap_or(3);
    if p[given.min(3)..].iter().any(Option::is_some) {
        return None; // 1.x.3
    }
    let [m, mi, pa] = p.map(|x| x.unwrap_or(0));
    let v = [m, mi, pa];
    let next = if given == 1 { [m + 1, 0, 0] } else { [m, mi + 1, 0] };
    let c = |op, v| Comparator { op, v };
    if given == 0 {
        return Some(if op == "<" || op == ">" { vec![c(Op::Lt, [0, 0, 0])] } else { Vec::new() });
    }
    Some(match op {
        "" | "=" if given == 3 => vec![c(Op::Eq, v)],
        "" | "=" => vec![c(Op::Ge, v), c(Op::Lt, next)],
        ">=" => vec![c(Op::Ge, v)],
        "<" => vec![c(Op::Lt, v)],
        ">" if given == 3 => vec![c(Op::Gt, v)],
        ">" => vec![c(Op::Ge, next)],
        "<=" if given == 3 => vec![c(Op::Le, v)],
        "<=" => vec![c(Op::Lt, next)],
        "~" => vec![c(Op::Ge, v), c(Op::Lt, next)],
        "^" => {
            let up = if m > 0 || given == 1 {
                [m + 1, 0, 0]
            } else if mi > 0 || given == 2 {
                [0, mi + 1, 0]
            } else {
                [0, 0, pa + 1]
            };
            vec![c(Op::Ge, v), c(Op::Lt, up)]
        }
        _ => return None,
    })
}

/// parse_range is a range's sets of comparators, or `None` when it is not
/// one.
fn parse_range(range: &str) -> Option<Vec<Vec<Comparator>>> {
    if range.trim().is_empty() {
        return None;
    }
    let mut sets = Vec::new();
    for s in range.split("||") {
        // ">= 0.2.0" is ">=0.2.0"
        let mut joined = String::new();
        let mut words = s.split_whitespace().peekable();
        let mut tokens = Vec::new();
        while let Some(w) = words.next() {
            joined.push_str(w);
            if ["<=", ">=", "<", ">", "=", "^", "~"].contains(&w) && words.peek().is_some() {
                continue;
            }
            tokens.push(std::mem::take(&mut joined));
        }
        if !joined.is_empty() {
            tokens.push(joined);
        }
        if tokens.is_empty() {
            return None;
        }
        let mut set = Vec::new();
        for t in tokens {
            set.extend(comparators(&t)?);
        }
        sets.push(set);
    }
    Some(sets)
}

/// is_range says whether a text is a range.
pub fn is_range(range: &str) -> bool {
    parse_range(range).is_some()
}

/// satisfies says whether a version is in a range; a version or a range
/// that is not one is in nothing.
pub fn satisfies(version: &str, range: &str) -> bool {
    let (Some(v), Some(sets)) = (parse_version(version), parse_range(range)) else { return false };
    sets.iter().any(|set| {
        set.iter().all(|c| {
            let o = v.cmp(&c.v);
            match c.op {
                Op::Ge => o.is_ge(),
                Op::Gt => o.is_gt(),
                Op::Lt => o.is_lt(),
                Op::Le => o.is_le(),
                Op::Eq => o.is_eq(),
            }
        })
    })
}

/// takes_before says whether a range takes a version before `v`: whether
/// one of its sets holds of a version lower than it (ADR 0011: a manifest
/// with perspectives must not be taken by a Thatch before 0.3.0).
pub fn takes_before(range: &str, v: &str) -> bool {
    let (Some(sets), Some(top)) = (parse_range(range), parse_version(v)) else { return false };
    sets.iter().any(|set| {
        // the lowest version its lower bounds allow
        let mut low: Version = [0, 0, 0];
        for c in set {
            let at = if c.op == Op::Gt { [c.v[0], c.v[1], c.v[2] + 1] } else { c.v };
            if matches!(c.op, Op::Ge | Op::Gt | Op::Eq) && at > low {
                low = at;
            }
        }
        low < top
            && set.iter().all(|c| {
                let o = low.cmp(&c.v);
                match c.op {
                    Op::Ge => o.is_ge(),
                    Op::Gt => o.is_gt(),
                    Op::Lt => o.is_lt(),
                    Op::Le => o.is_le(),
                    Op::Eq => o.is_eq(),
                }
            })
    })
}

/// needs says a range in words: "Thatch ≥ 0.2.0", "Thatch ≥ 0.2.0 and <
/// 0.3.0"; one of several sets as it is written.
pub fn needs(range: &str) -> String {
    let Some(sets) = parse_range(range) else { return format!("Thatch {range}") };
    if sets.len() > 1 {
        return format!("Thatch {}", range.trim());
    }
    if sets[0].is_empty() {
        return "any Thatch".into();
    }
    let words: Vec<String> = sets[0]
        .iter()
        .map(|c| {
            let v = format!("{}.{}.{}", c.v[0], c.v[1], c.v[2]);
            match c.op {
                Op::Ge => format!("≥ {v}"),
                Op::Gt => format!("> {v}"),
                Op::Lt => format!("< {v}"),
                Op::Le => format!("≤ {v}"),
                Op::Eq => v,
            }
        })
        .collect();
    format!("Thatch {}", words.join(" and "))
}

/// incompatible is why a manifest's engines.thatch does not take this
/// Thatch, in words, or `None` when it does (or when it names none: the
/// manifest's checks say that).
pub fn incompatible(manifest: &serde_json::Value, thatch: &str) -> Option<String> {
    let range = manifest.get("engines")?.get("thatch")?.as_str()?;
    if satisfies(thatch, range) {
        return None;
    }
    let this = parse_version(thatch).map(|v| format!("; this is Thatch {}.{}.{}", v[0], v[1], v[2])).unwrap_or_default();
    Some(format!("needs {}{this}", needs(range)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn cases() -> Value {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/engines.json");
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn passes_the_shared_cases() {
        let c = cases();
        let mut wrong = Vec::new();
        for x in c["satisfies"].as_array().unwrap() {
            let (r, v, want) = (x[0].as_str().unwrap(), x[1].as_str().unwrap(), x[2].as_bool().unwrap());
            if satisfies(v, r) != want {
                wrong.push(format!("{v} in {r:?}: want {want}"));
            }
        }
        for x in c["needs"].as_array().unwrap() {
            let (r, w) = (x[0].as_str().unwrap(), x[1].as_str().unwrap());
            if needs(r) != w {
                wrong.push(format!("needs({r:?}) = {:?}, want {w:?}", needs(r)));
            }
        }
        for r in c["invalid"].as_array().unwrap() {
            if is_range(r.as_str().unwrap()) {
                wrong.push(format!("{r} is taken as a range"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn says_whether_a_range_takes_a_version_before_another() {
        let t = |r| takes_before(r, "0.3.0");
        assert_eq!([t(">=0.3.0"), t("^0.3.1"), t("0.3.x"), t(">0.2.99"), t(">=1.0.0 || ^0.3"), t(">=0.2.0 <0.2.5")], [false, false, false, true, false, true]);
        assert_eq!([t(">=0.2.0"), t("*"), t("<1.0.0"), t(">=0.2.0 <0.3.0 || >=0.4.0"), t("=0.2.1")], [true; 5]);
        assert_eq!([t(">=0.4.0 <0.3.0"), t("nonsense")], [false, false]);
    }

    #[test]
    fn orders_versions() {
        use std::cmp::Ordering::*;
        let c = |a, b| compare_versions(a, b);
        assert_eq!(c("0.2.0", "0.10.0"), Some(Less));
        assert_eq!(c("1.0.0", "0.9.9"), Some(Greater));
        assert_eq!(c("0.2.0-rc.1", "0.2.0"), Some(Less));
        assert_eq!(c("0.2.0-rc.2", "0.2.0-rc.10"), Some(Less));
        assert_eq!(c("0.2.0-alpha", "0.2.0-alpha.1"), Some(Less));
        assert_eq!(c("0.2.0+b1", "0.2.0"), Some(Equal));
        assert_eq!(c("0.2", "0.2.0"), None);
    }

    #[test]
    fn says_why_a_plugin_does_not_fit() {
        let m = serde_json::json!({ "engines": { "thatch": ">=0.2.0" } });
        assert_eq!(incompatible(&m, "0.1.1").as_deref(), Some("needs Thatch ≥ 0.2.0; this is Thatch 0.1.1"));
        assert_eq!(incompatible(&m, "0.2.0-dev"), None);
        assert_eq!(incompatible(&serde_json::json!({}), "0.1.1"), None);
    }
}
