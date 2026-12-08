// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Kubeconfigs in WSL (ADR 0003), on Windows only.
//!
//! Each distribution's `~/.kube/config` is read through
//! `\\wsl.localhost\<distro>\…`, and its exec plugins run inside the
//! distribution with `wsl.exe`, so that a Linux `kubelogin` and its token
//! cache in WSL work without being copied out.
//!
//! The parsing here is pure and tested on every platform; only the calls
//! of `wsl.exe` are Windows'.

/// utf16le decodes UTF-16LE, as Windows writes it; an odd last byte is
/// dropped.
pub fn utf16le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect();
    String::from_utf16_lossy(&units)
}

/// decode_wsl_output decodes what `wsl.exe` prints. Its own messages and
/// lists are UTF-16LE (with or without a BOM, with `\r\n`) unless
/// `WSL_UTF8=1` is set; what a command inside a distribution prints is
/// UTF-8.
pub fn decode_wsl_output(buf: &[u8]) -> String {
    if buf.is_empty() {
        return String::new();
    }
    let mut utf16 = buf.len() >= 2 && buf[0] == 0xff && buf[1] == 0xfe;
    if !utf16 {
        // ASCII as UTF-16LE has a NUL in most odd bytes.
        let n = buf.len().min(256);
        let pairs = n / 2;
        let nul_odd = (1..n).step_by(2).filter(|&i| buf[i] == 0).count();
        utf16 = pairs > 0 && nul_odd > 0 && nul_odd * 2 >= pairs;
    }
    let text = if utf16 {
        utf16le(buf)
    } else {
        String::from_utf8_lossy(buf).into_owned()
    };
    text.trim_start_matches('\u{feff}').replace('\0', "")
}

/// A distribution's name: letters, digits, `.`, `-`, `_` (`wsl --import`
/// takes nothing else). Anything else in the output is a message.
fn is_distro_name(n: &str) -> bool {
    let mut chars = n.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric()) && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// parse_distros reads `wsl.exe -l -q`. Docker Desktop's distributions
/// hold no kubeconfig of the person's and are left out.
pub fn parse_distros(out: &[u8]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for line in decode_wsl_output(out).split(['\n', '\r']) {
        let n = line.trim();
        if !is_distro_name(n) || n.eq_ignore_ascii_case("docker-desktop") || n.eq_ignore_ascii_case("docker-desktop-data") {
            continue;
        }
        if !names.iter().any(|x| x == n) {
            names.push(n.to_string());
        }
    }
    names
}

/// The host under which Windows reaches the distributions.
pub const UNC_HOST: &str = "wsl.localhost";

/// posix_normalize resolves `.` and `..` in an absolute Linux path.
pub fn posix_normalize(p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    format!("/{}", parts.join("/"))
}

/// posix_resolve resolves a Linux path against a directory.
pub fn posix_resolve(dir: &str, p: &str) -> String {
    if p.starts_with('/') { posix_normalize(p) } else { posix_normalize(&format!("{dir}/{p}")) }
}

/// posix_dirname is the directory of a Linux path.
pub fn posix_dirname(p: &str) -> String {
    match p.trim_end_matches('/').rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => p[..i].to_string(),
    }
}

/// unc_path is a distribution's Linux path as Windows reaches it:
/// `\\wsl.localhost\Ubuntu\home\m\.kube\config`.
pub fn unc_path(distro: &str, linux_path: &str) -> String {
    let p = posix_normalize(linux_path);
    let p = if p == "/" { String::new() } else { p.replace('/', "\\") };
    format!("\\\\{UNC_HOST}\\{distro}{p}")
}

/// kubeconfig_path is the Linux path of a distribution's kubeconfig.
pub fn kubeconfig_path(home: &str) -> String {
    posix_resolve(home, ".kube/config")
}

/// is_windows_path says whether a path in a distribution's kubeconfig is
/// one of Windows' already: `C:\…` or `\\server\…`.
fn is_windows_path(f: &str) -> bool {
    let b = f.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')) || f.starts_with("\\\\")
}

/// resolve_file is how Windows reads a file a distribution's kubeconfig
/// names (a CA, a certificate, a token file): through the UNC path,
/// relative ones from the kubeconfig's directory.
pub fn resolve_file(distro: &str, kubeconfig_linux_path: &str, f: &str) -> String {
    if is_windows_path(f) {
        return f.to_string();
    }
    unc_path(distro, &posix_resolve(&posix_dirname(kubeconfig_linux_path), f))
}

/// resolve_command is an exec plugin's command in a distribution's
/// kubeconfig. It runs in the distribution, so it stays a Linux path; a
/// relative one with a slash is resolved from the kubeconfig's directory,
/// a bare name is looked up on the login shell's `PATH` there.
pub fn resolve_command(kubeconfig_linux_path: &str, c: &str) -> String {
    if c.contains('/') && !c.starts_with('/') { posix_resolve(&posix_dirname(kubeconfig_linux_path), c) } else { c.to_string() }
}

/// The script that runs an exec plugin in a distribution: in its login
/// shell, so that `~/.profile`'s `PATH` counts (kubelogin in
/// `~/.local/bin`, krew), with the plugin's environment set by `env(1)`.
pub const EXEC_SCRIPT: &str = "exec env \"$@\"";

/// exec_args are `wsl.exe`'s arguments to run an exec plugin:
///
/// ```text
/// wsl.exe -d <distro> --exec sh -lc 'exec env "$@"' sh K=V … KUBERNETES_EXEC_INFO=… <command> <args…>
/// ```
///
/// `--exec` passes each argument as it is. The plain `--` form joins them
/// into one command line for the default shell, which would break the
/// JSON in `KUBERNETES_EXEC_INFO`; `sh -l` is the login shell instead.
pub fn exec_args(distro: &str, command: &str, args: &[String], env: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = ["-d", distro, "--exec", "sh", "-lc", EXEC_SCRIPT, "sh"].iter().map(|s| s.to_string()).collect();
    out.extend(env.iter().map(|(k, v)| format!("{k}={v}")));
    out.push(command.to_string());
    out.extend(args.iter().cloned());
    out
}

/// home_args are `wsl.exe`'s arguments to print the home directory of a
/// distribution's default user.
pub fn home_args(distro: &str) -> Vec<String> {
    ["-d", distro, "--exec", "sh", "-lc", "printf %s \"$HOME\""].iter().map(|s| s.to_string()).collect()
}

/// parse_home reads what `home_args` print: an absolute path, or nothing.
pub fn parse_home(out: &[u8]) -> Option<String> {
    let home = decode_wsl_output(out).trim().to_string();
    home.starts_with('/').then_some(home)
}

#[cfg(windows)]
mod calls {
    use std::time::Duration;

    /// CREATE_NO_WINDOW: no console window flashes up.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    async fn run(args: &[String], timeout: Duration) -> Option<Vec<u8>> {
        let mut cmd = tokio::process::Command::new("wsl.exe");
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true);
        let out = tokio::time::timeout(timeout, cmd.output()).await.ok()?.ok()?;
        out.status.success().then_some(out.stdout)
    }

    /// list_distros lists the installed distributions; none when WSL is
    /// not installed.
    pub async fn list_distros() -> Vec<String> {
        let args = vec!["-l".to_string(), "-q".to_string()];
        match run(&args, Duration::from_secs(15)).await {
            Some(out) => super::parse_distros(&out),
            None => Vec::new(),
        }
    }

    /// distro_home is the home directory of a distribution's default
    /// user. It starts the distribution when it is not running.
    pub async fn distro_home(distro: &str) -> Option<String> {
        let out = run(&super::home_args(distro), Duration::from_secs(30)).await?;
        super::parse_home(&out)
    }
}

#[cfg(windows)]
pub use calls::{distro_home, list_distros};

#[cfg(test)]
mod tests {
    use super::*;

    fn encode16(s: &str, bom: bool) -> Vec<u8> {
        let mut v = if bom { vec![0xff, 0xfe] } else { vec![] };
        for u in s.encode_utf16() {
            v.extend_from_slice(&u.to_le_bytes());
        }
        v
    }

    #[test]
    fn parses_the_list_of_distributions() {
        let out = encode16("Ubuntu-22.04\r\ndocker-desktop\r\nDebian\r\n\r\nUbuntu-22.04\r\n", false);
        assert_eq!(parse_distros(&out), vec!["Ubuntu-22.04", "Debian"]);
        let out = encode16("Ubuntu\r\n", true);
        assert_eq!(parse_distros(&out), vec!["Ubuntu"]);
        // WSL_UTF8=1, and a message instead of a list.
        assert_eq!(parse_distros(b"Ubuntu\nopenSUSE-Tumbleweed\n"), vec!["Ubuntu", "openSUSE-Tumbleweed"]);
        let msg = encode16("Windows Subsystem for Linux has no installed distributions.\r\n", false);
        assert!(parse_distros(&msg).is_empty());
    }

    #[test]
    fn decodes_utf8_and_strips_nuls() {
        assert_eq!(decode_wsl_output(b"/home/m"), "/home/m");
        assert_eq!(decode_wsl_output(&encode16("/home/m", false)), "/home/m");
        assert_eq!(parse_home(b"/home/m\n"), Some("/home/m".into()));
        assert_eq!(parse_home(b"sh: not found"), None);
    }

    #[test]
    fn makes_unc_paths() {
        assert_eq!(unc_path("Ubuntu", "/home/m/.kube/config"), r"\\wsl.localhost\Ubuntu\home\m\.kube\config");
        assert_eq!(unc_path("Ubuntu", "/home/m/../x/"), r"\\wsl.localhost\Ubuntu\home\x");
        assert_eq!(unc_path("Ubuntu", "/"), r"\\wsl.localhost\Ubuntu");
        assert_eq!(kubeconfig_path("/home/m"), "/home/m/.kube/config");
    }

    #[test]
    fn resolves_a_distributions_paths() {
        let kc = "/home/m/.kube/config";
        assert_eq!(resolve_file("Ubuntu", kc, "ca.crt"), r"\\wsl.localhost\Ubuntu\home\m\.kube\ca.crt");
        assert_eq!(resolve_file("Ubuntu", kc, "../certs/c.pem"), r"\\wsl.localhost\Ubuntu\home\m\certs\c.pem");
        assert_eq!(resolve_file("Ubuntu", kc, "/etc/k/ca.crt"), r"\\wsl.localhost\Ubuntu\etc\k\ca.crt");
        assert_eq!(resolve_file("Ubuntu", kc, r"C:\certs\ca.crt"), r"C:\certs\ca.crt");
        assert_eq!(resolve_command(kc, "kubelogin"), "kubelogin");
        assert_eq!(resolve_command(kc, "./bin/login"), "/home/m/.kube/bin/login");
        assert_eq!(resolve_command(kc, "/usr/bin/aws"), "/usr/bin/aws");
    }

    #[test]
    fn runs_exec_plugins_through_a_login_shell() {
        let args = exec_args(
            "Ubuntu",
            "kubectl-oidc_login",
            &["get-token".into(), "--oidc-issuer-url=https://x".into()],
            &[("A".into(), "1".into()), ("KUBERNETES_EXEC_INFO".into(), r#"{"kind":"ExecCredential"}"#.into())],
        );
        assert_eq!(
            args,
            vec![
                "-d",
                "Ubuntu",
                "--exec",
                "sh",
                "-lc",
                "exec env \"$@\"",
                "sh",
                "A=1",
                r#"KUBERNETES_EXEC_INFO={"kind":"ExecCredential"}"#,
                "kubectl-oidc_login",
                "get-token",
                "--oidc-issuer-url=https://x"
            ]
        );
        assert_eq!(home_args("Debian")[..3], ["-d", "Debian", "--exec"]);
    }
}
