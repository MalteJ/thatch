// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The environment exec plugins run in (ADR 0003).
//!
//! - On Linux and macOS it is the person's login shell's, because an app
//!   started from the dock or a menu does not get the `PATH` the shell
//!   sets, and then `gardenlogin` or `aws` is not found.
//! - On Windows it is the process's, with `PATH` read again from the
//!   registry, so that a `PATH` changed after login counts.
//!
//! Names are case-sensitive on Unix and case-insensitive on Windows, where
//! `Path` and `PATH` are one variable. [`Env`] knows which, so that the
//! Windows rules can be tested on any platform.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The operating system whose rules apply: names, separators, `PATHEXT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Windows,
    Unix,
}

impl Os {
    pub const fn current() -> Os {
        if cfg!(windows) { Os::Windows } else { Os::Unix }
    }
    /// The separator of a list of paths, as in `PATH` and `KUBECONFIG`.
    pub const fn list_separator(self) -> char {
        match self {
            Os::Windows => ';',
            Os::Unix => ':',
        }
    }
}

/// A set of environment variables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Env {
    os: Os,
    vars: BTreeMap<String, String>,
}

impl Env {
    pub fn new(os: Os) -> Self {
        Self { os, vars: BTreeMap::new() }
    }

    /// The process's own environment. Variables that are not Unicode are
    /// left out.
    pub fn from_process() -> Self {
        let mut env = Env::new(Os::current());
        for (k, v) in std::env::vars_os() {
            if let (Ok(k), Ok(v)) = (k.into_string(), v.into_string()) {
                env.set(&k, &v);
            }
        }
        env
    }

    pub fn os(&self) -> Os {
        self.os
    }

    fn key(&self, name: &str) -> Option<&String> {
        match self.os {
            Os::Unix => self.vars.get_key_value(name).map(|(k, _)| k),
            Os::Windows => self.vars.keys().find(|k| k.eq_ignore_ascii_case(name)),
        }
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.key(name).and_then(|k| self.vars.get(k)).map(String::as_str)
    }

    /// get_nonempty is a variable that is set and not empty.
    pub fn get_nonempty(&self, name: &str) -> Option<&str> {
        self.get(name).filter(|v| !v.is_empty())
    }

    /// set sets a variable. On Windows it replaces its other spellings.
    pub fn set(&mut self, name: &str, value: &str) {
        self.remove(name);
        self.vars.insert(name.to_string(), value.to_string());
    }

    pub fn remove(&mut self, name: &str) {
        if let Some(k) = self.key(name).cloned() {
            self.vars.remove(&k);
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.vars.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    pub fn len(&self) -> usize {
        self.vars.len()
    }

    pub fn is_empty(&self) -> bool {
        self.vars.is_empty()
    }

    /// The directories of `PATH`, in order; on Windows without the quotes
    /// some installers put around one.
    pub fn path_dirs(&self) -> Vec<String> {
        let Some(p) = self.get("PATH") else { return Vec::new() };
        p.split(self.os.list_separator())
            .map(|d| match self.os {
                Os::Windows => d.trim().trim_matches('"').to_string(),
                Os::Unix => d.to_string(),
            })
            .filter(|d| !d.is_empty())
            .collect()
    }
}

/// The variables of the app's own that a plugin should not inherit.
const DROP: &[&str] = &["THATCH_RESOLVING_ENVIRONMENT"];

fn clean(mut env: Env) -> Env {
    for k in DROP {
        env.remove(k);
    }
    env
}

// --- Linux and macOS: the login shell ------------------------------------

/// parse_env0 parses what `env -0` prints: `NAME=value` entries separated
/// by NUL, whose values may hold newlines. Entries whose name is not a
/// shell variable's (bash exports functions as `BASH_FUNC_x%%`) are left
/// out.
pub fn parse_env0(text: &str, os: Os) -> Env {
    let mut env = Env::new(os);
    for entry in text.split('\0') {
        let Some(i) = entry.find('=') else { continue };
        if i == 0 {
            continue;
        }
        let name = &entry[..i];
        let valid = name.chars().enumerate().all(|(j, c)| c == '_' || c.is_ascii_alphabetic() || (j > 0 && c.is_ascii_digit()));
        if valid {
            env.set(name, &entry[i + 1..]);
        }
    }
    env
}

/// The mark printed before and after the environment, so that what a
/// profile prints itself does not count.
#[cfg(unix)]
const MARK: &str = "__THATCH_ENV_7f3a__";

/// between_marks takes the text between the first and the last mark.
pub fn between_marks<'a>(text: &'a str, mark: &str) -> Option<&'a str> {
    let a = text.find(mark)?;
    let b = text.rfind(mark)?;
    (b > a).then(|| &text[a + mark.len()..b])
}

/// How long the login shell may take before the process's environment is
/// taken instead. A profile that waits for input or prints a prompt runs
/// into it.
pub const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(5);

/// login_shell_env runs `$SHELL -ilc 'env -0'` once and reads its
/// environment, within `timeout`. On any failure it is `base`.
///
/// The shell runs in a process group of its own without a terminal, so
/// that an interactive shell does not stop on job control, and so that it
/// can be killed whole when it takes too long.
#[cfg(unix)]
pub async fn login_shell_env(shell: Option<&str>, base: Env, timeout: Duration) -> Env {
    use tokio::io::AsyncReadExt;
    use tokio::process::Command;

    let Some(shell) = shell.filter(|s| !s.is_empty()) else {
        return clean(base);
    };
    let script = format!("printf %s {MARK}; env -0; printf %s {MARK}");
    let mut cmd = Command::new(shell);
    cmd.args(["-ilc", &script])
        .env_clear()
        .envs(base.iter())
        .env("THATCH_RESOLVING_ENVIRONMENT", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("cannot start the login shell {shell}: {e}");
            return clean(base);
        }
    };
    let pid = child.id();
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut out = Vec::new();
    let read = async {
        let _ = stdout.read_to_end(&mut out).await;
        let _ = child.wait().await;
    };
    if tokio::time::timeout(timeout, read).await.is_err() {
        tracing::warn!("the login shell {shell} took longer than {timeout:?}; using the process's environment");
        if let Some(pid) = pid {
            // SAFETY: kill(2) on the process group the shell leads.
            unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        }
        return clean(base);
    }
    let text = String::from_utf8_lossy(&out);
    match between_marks(&text, MARK).map(|b| parse_env0(b, Os::Unix)) {
        Some(env) if env.get("PATH").is_some() => clean(env),
        _ => {
            tracing::warn!("the login shell {shell} printed no environment; using the process's");
            clean(base)
        }
    }
}

// --- Windows: the registry -------------------------------------------------

/// A value of the registry's `Environment` keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegValue {
    pub value: String,
    /// `REG_EXPAND_SZ`: `%NAME%` in it is expanded.
    pub expand: bool,
}

/// expand_win_vars expands `%NAME%` as Windows does: names are
/// case-insensitive, and an unknown one is left as it is.
pub fn expand_win_vars(s: &str, env: &Env) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(a) = rest.find('%') {
        out.push_str(&rest[..a]);
        let after = &rest[a + 1..];
        match after.find('%') {
            Some(b) if b > 0 && !after[..b].contains([';', '\\', '/']) => {
                let name = &after[..b];
                let mut lookup = env.clone();
                lookup.os = Os::Windows;
                match lookup.get(name) {
                    Some(v) => out.push_str(v),
                    None => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[b + 1..];
            }
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// windows_path is the `PATH` a new login would get: the machine's, then
/// the user's, expanded, followed by what the process's `PATH` has
/// besides, without duplicates.
pub fn windows_path(machine: Option<&RegValue>, user: Option<&RegValue>, current: Option<&str>, env: &Env) -> String {
    let mut parts: Vec<String> = Vec::new();
    for v in [machine, user].into_iter().flatten() {
        let s = if v.expand { expand_win_vars(&v.value, env) } else { v.value.clone() };
        parts.extend(s.split(';').map(str::to_string));
    }
    if let Some(c) = current {
        parts.extend(c.split(';').map(str::to_string));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for p in parts {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        let key = p.trim_end_matches('\\').to_ascii_lowercase();
        if seen.insert(key) {
            out.push(p.to_string());
        }
    }
    out.join(";")
}

#[cfg(windows)]
fn read_reg_path(root: winreg::HKEY, key: &str) -> Option<RegValue> {
    use winreg::RegKey;
    use winreg::enums::{REG_EXPAND_SZ, REG_SZ};
    let k = RegKey::predef(root).open_subkey(key).ok()?;
    let raw = k.get_raw_value("Path").ok()?;
    let expand = match raw.vtype {
        REG_EXPAND_SZ => true,
        REG_SZ => false,
        _ => return None,
    };
    let value = crate::wsl::utf16le(&raw.bytes).trim_end_matches('\0').to_string();
    Some(RegValue { value, expand })
}

/// windows_env is the process's environment with `PATH` as a new login
/// would have it.
#[cfg(windows)]
pub fn windows_env(base: Env) -> Env {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    let mut env = clean(base);
    let machine = read_reg_path(HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
    let user = read_reg_path(HKEY_CURRENT_USER, "Environment");
    let current = env.get("PATH").map(str::to_string);
    let p = windows_path(machine.as_ref(), user.as_ref(), current.as_deref(), &env);
    if !p.is_empty() {
        env.set("Path", &p);
    }
    env
}

/// load_env reads the environment exec plugins run in, as described at
/// the top of this module.
pub async fn load_env() -> Env {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(|| windows_env(Env::from_process()))
            .await
            .unwrap_or_else(|_| clean(Env::from_process()))
    }
    #[cfg(unix)]
    {
        let base = Env::from_process();
        let shell = base.get("SHELL").map(str::to_string);
        login_shell_env(shell.as_deref(), base, LOGIN_SHELL_TIMEOUT).await
    }
}

// --- Finding a command -----------------------------------------------------

/// is_executable says whether a file can be run: a file with an execute
/// bit on Unix, any file on Windows (`PATHEXT` decides there).
pub fn is_executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else { return false };
    #[cfg(unix)]
    let runnable = {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let runnable = true;
    m.is_file() && runnable
}

fn has_separator(cmd: &str, os: Os) -> bool {
    match os {
        Os::Unix => cmd.contains('/'),
        Os::Windows => cmd.contains(['/', '\\']) || (cmd.len() >= 2 && cmd.as_bytes()[1] == b':' && cmd.as_bytes()[0].is_ascii_alphabetic()),
    }
}

fn join(dir: &str, name: &str, os: Os) -> String {
    let sep = match os {
        Os::Windows => '\\',
        Os::Unix => '/',
    };
    if dir.ends_with(sep) || (os == Os::Windows && dir.ends_with('/')) {
        format!("{dir}{name}")
    } else {
        format!("{dir}{sep}{name}")
    }
}

/// find_on_path finds a command as a shell would.
///
/// - A name with a path separator is taken as it is.
/// - A bare name is looked up in the directories of `PATH`.
/// - On Windows a name without one of `PATHEXT`'s extensions is tried
///   with each of them, so that `gardenlogin` is `gardenlogin.exe`.
pub fn find_on_path(cmd: &str, env: &Env, exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let os = env.os();
    let exts: Vec<String> = match os {
        Os::Windows => env
            .get_nonempty("PATHEXT")
            .unwrap_or(".COM;.EXE;.BAT;.CMD")
            .split(';')
            .filter(|e| !e.is_empty())
            .map(|e| e.to_ascii_lowercase())
            .collect(),
        Os::Unix => Vec::new(),
    };
    let candidates = |base: String| -> Vec<String> {
        if os == Os::Unix {
            return vec![base];
        }
        let lower = base.to_ascii_lowercase();
        let file = lower.rsplit(['\\', '/']).next().unwrap_or(&lower);
        if exts.iter().any(|e| file.ends_with(e.as_str())) {
            vec![base]
        } else {
            exts.iter().map(|e| format!("{base}{e}")).collect()
        }
    };
    if has_separator(cmd, os) {
        return candidates(cmd.to_string()).into_iter().map(PathBuf::from).find(|c| exists(c));
    }
    for dir in env.path_dirs() {
        for c in candidates(join(&dir, cmd, os)) {
            let c = PathBuf::from(c);
            if exists(&c) {
                return Some(c);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(vars: &[(&str, &str)]) -> Env {
        let mut e = Env::new(Os::Windows);
        for (k, v) in vars {
            e.set(k, v);
        }
        e
    }

    #[test]
    fn windows_names_are_case_insensitive() {
        let mut e = win(&[("Path", "C:\\a")]);
        assert_eq!(e.get("PATH"), Some("C:\\a"));
        e.set("PATH", "C:\\b");
        assert_eq!(e.len(), 1);
        assert_eq!(e.get("path"), Some("C:\\b"));
        let mut u = Env::new(Os::Unix);
        u.set("Path", "x");
        assert_eq!(u.get("PATH"), None);
    }

    #[test]
    fn parses_env0_with_newlines_and_functions() {
        let e = parse_env0("A=1\0B=two\nlines\0BASH_FUNC_x%%=() { :; }\0=bad\0C=\0", Os::Unix);
        assert_eq!(e.get("A"), Some("1"));
        assert_eq!(e.get("B"), Some("two\nlines"));
        assert_eq!(e.get("C"), Some(""));
        assert_eq!(e.len(), 3);
    }

    #[test]
    fn takes_text_between_marks() {
        assert_eq!(between_marks("motd\nMxyzM", "M"), Some("xyz"));
        assert_eq!(between_marks("no marks", "M"), None);
        assert_eq!(between_marks("only M once", "M"), None);
    }

    #[test]
    fn expands_windows_variables() {
        let e = win(&[("USERPROFILE", "C:\\Users\\m"), ("SystemRoot", "C:\\Windows")]);
        assert_eq!(expand_win_vars("%userprofile%\\bin;%SYSTEMROOT%\\x;%NOPE%;100%", &e), "C:\\Users\\m\\bin;C:\\Windows\\x;%NOPE%;100%");
    }

    #[test]
    fn windows_path_puts_machine_then_user_then_process() {
        let e = win(&[("USERPROFILE", "C:\\Users\\m")]);
        let machine = RegValue { value: "C:\\Windows;C:\\Windows\\System32".into(), expand: false };
        let user = RegValue { value: "%USERPROFILE%\\bin;C:\\tools\\".into(), expand: true };
        let p = windows_path(Some(&machine), Some(&user), Some("C:\\windows\\;C:\\Extra"), &e);
        assert_eq!(p, "C:\\Windows;C:\\Windows\\System32;C:\\Users\\m\\bin;C:\\tools\\;C:\\Extra");
    }

    #[test]
    fn finds_commands_with_pathext() {
        let e = win(&[("PATH", "C:\\a;\"C:\\b\""), ("PATHEXT", ".COM;.EXE;.BAT")]);
        // PATHEXT's extensions are tried in its order, as lower case; the
        // quotes around a directory are dropped.
        assert_eq!(find_on_path("gardenlogin", &e, &|p| p.to_str() == Some("C:\\b\\gardenlogin.exe")), Some(PathBuf::from("C:\\b\\gardenlogin.exe")));
        // A name that has an extension of PATHEXT is taken as it is.
        assert_eq!(find_on_path("gcloud.bat", &e, &|p| p.to_str() == Some("C:\\a\\gcloud.bat")), Some(PathBuf::from("C:\\a\\gcloud.bat")));
        // A path is not looked up on PATH.
        assert_eq!(find_on_path("C:\\x\\kubelogin", &e, &|p| p.to_str() == Some("C:\\x\\kubelogin.exe")), Some(PathBuf::from("C:\\x\\kubelogin.exe")));
        assert_eq!(find_on_path("nope", &e, &|_| false), None);
    }

    #[test]
    fn finds_commands_on_unix() {
        let mut e = Env::new(Os::Unix);
        e.set("PATH", "/usr/bin:/home/m/.local/bin");
        assert_eq!(find_on_path("kubelogin", &e, &|p| p == Path::new("/home/m/.local/bin/kubelogin")), Some(PathBuf::from("/home/m/.local/bin/kubelogin")));
        assert_eq!(find_on_path("./bin/x", &e, &|p| p == Path::new("./bin/x")), Some(PathBuf::from("./bin/x")));
        assert_eq!(find_on_path("x.exe", &e, &|_| false), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_a_login_shell() {
        let mut base = Env::new(Os::Unix);
        base.set("PATH", "/usr/bin:/bin");
        base.set("HOME", "/nonexistent-thatch");
        let env = login_shell_env(Some("/bin/sh"), base.clone(), Duration::from_secs(5)).await;
        assert!(env.get("PATH").is_some());
        assert_eq!(env.get("THATCH_RESOLVING_ENVIRONMENT"), None);
        // A shell that does not exist leaves the base.
        let env = login_shell_env(Some("/nonexistent/shell"), base.clone(), Duration::from_secs(5)).await;
        assert_eq!(env, base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_shell_that_hangs_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let sh = dir.path().join("slow.sh");
        std::fs::write(&sh, "#!/bin/sh\nsleep 30\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut base = Env::new(Os::Unix);
        base.set("PATH", "/usr/bin:/bin");
        let t = std::time::Instant::now();
        let env = login_shell_env(sh.to_str(), base.clone(), Duration::from_millis(300)).await;
        assert_eq!(env, base);
        assert!(t.elapsed() < Duration::from_secs(5));
    }
}
