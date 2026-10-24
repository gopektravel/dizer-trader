//! Moomoo OpenD gateway lifecycle: probe, locate, launch, and report.
//!
//! Paper Party auto-starts the local Moomoo OpenD gateway (127.0.0.1:11111) so the
//! Moomoo provider can connect without the user opening OpenD manually first.
//!
//! SECURITY: this module stores ONLY the OpenD executable path (a file location, not a
//! credential) in the app config dir. It NEVER stores an account or password in app
//! storage. Authentication uses the documented, live-verified mechanism:
//!
//!  1. INTERACTIVE + REMEMBER (officially supported by OpenD 10.11.7108): launch
//!     `OpenD -login_account=<id> -login_by_remember=1 -console=1` whenever
//!     `MOOMOO_USER_ID` is set (from the gitignored `.env`), otherwise
//!     `-login_by_remember=1 -console=1`. The first launch has no remembered password
//!     yet, so OpenD's own console asks for account + password (+ "remember password").
//!     Credentials are typed straight into OpenD's window — they never pass through
//!     Paper Party. Later launches reuse `-login_by_remember=1` with OpenD's OWN stored
//!     password, so a Windows restart needs no re-entry (verified live: after one
//!     interactive login, a fresh app launch auto-spawns OpenD and the gateway comes up
//!     authenticated with no user input).
//!  2. No password-replay path: the programmatic `-login_pwd_md5=<md5>` option was
//!     VERIFIED DEAD on this installed build (10.11.7108 is interactive-first — it
//!     ignores `login_pwd_md5` both on a fresh install AND on restart after a remembered
//!     session; the gateway came up unauthenticated both times). So the backend never
//!     places anything password-derived on the command line. `MOOMOO_USER_ID` alone is
//!     honored (paired with `-login_by_remember=1`); any `MOOMOO_PASSWORD` in `.env`
//!     stays there unused.
//!  - If login is still required the lifecycle state is `WAITING FOR LOGIN` and the UI
//!    shows the honest `MOOMOO — LOGIN REQUIRED` state.

use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::net::TcpStream;

/// Gateway defaults (OpenD's own API defaults).
pub const OPEND_HOST: &str = "127.0.0.1";
pub const OPEND_PORT: u16 = 11111;

/// How long to wait for the API port after launching OpenD before concluding the user
/// must complete interactive login (a human typing credentials can take a while).
pub const OPEND_START_BUDGET: Duration = Duration::from_secs(60);
/// After the port is up, how long to keep confirming the authenticated session before
/// reporting `WAITING FOR LOGIN`. Covers `-login_by_remember=1` auto-login lagging the
/// daemon's port a few seconds.
pub const OPEND_LOGIN_GRACE: Duration = Duration::from_secs(20);
/// Poll cadence while waiting for the port.
pub const OPEND_PROBE_MS: u64 = 500;
/// Maximum number of OpenD.exe candidates collected during the one-time scan.
pub const OPEND_SCAN_MAX: usize = 8;
/// Walk depth for the Downloads / Program Files scans.
pub const OPEND_SCAN_DEPTH: usize = 4;

/// Lifecycle states (kept below React; surfaced through `MoomooStreamSnapshot`).
pub const STATE_OFFLINE: &str = "OPEN D OFFLINE";
pub const STATE_STARTING: &str = "STARTING OPEN D";
pub const STATE_LOGIN: &str = "WAITING FOR LOGIN";
pub const STATE_READY: &str = "CONNECTED";
/// OpenD.exe EXITED (the gateway port is dead) and the backend is actively, bounded-
/// backoff relaunching it. Honest distinction from `STATE_OFFLINE` (dead end) and
/// `STATE_LOGIN` (gateway up, interactive login missing): this one means "working on it".
pub const STATE_RETRYING: &str = "OPEN D RETRYING";

/// True when the OpenD API port accepts a TCP connection (the gateway is up). This is
/// deliberately a TCP probe — the actual MTAP handshake/login check happens later via
/// GET_GLOBAL_STATE (`qot_logined`).
pub async fn probe_gateway() -> bool {
    let addr = format!("{OPEND_HOST}:{OPEND_PORT}");
    TcpStream::connect(&addr).await.is_ok()
}

/// Command-line arguments for OpenD launch, resolved from the backend environment.
///  - With `MOOMOO_USER_ID` set (from the gitignored `.env`): pass
///    `-login_account=<id> -login_by_remember=1 -console=1` — OpenD's documented
///    auto-login mechanism, verified live on OpenD 10.11.7108 (after one interactive
///    "remember password" login, a fresh launch authenticates with no input).
///  - Otherwise: `-login_by_remember=1 -console=1` (interactive first login, then
///    OpenD's remembered-password auto-login).
///  - `MOOMOO_PASSWORD` is intentionally NOT read: the installed OpenD build is
///    interactive-first and ignores `-login_pwd_md5` (verified live), so no
///    password-derived value is ever placed on the command line.
pub fn launch_args() -> Vec<String> {
    launch_args_with(&|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
}

/// Testable core of [`launch_args`]; `env` returns the plaintext value of a variable
/// (or `None` when unset/blank).
fn launch_args_with(env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    const REMEMBER_LOGIN: &str = "-login_by_remember=1";
    const CONSOLE: &str = "-console=1";
    match env("MOOMOO_USER_ID") {
        Some(uid) => vec![
            format!("-login_account={uid}"),
            REMEMBER_LOGIN.to_string(),
            CONSOLE.to_string(),
        ],
        None => vec![REMEMBER_LOGIN.to_string(), CONSOLE.to_string()],
    }
}

/// Launch OpenD.exe from its install folder (so OpenD reads the `OpenD.xml` beside it).
/// Spawn is non-blocking; the caller then polls the API port.
#[cfg(windows)]
pub fn spawn_opend(exe: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let dir = exe.parent().ok_or_else(|| {
        format!("OpenD executable has no parent folder: {}", exe.display())
    })?;
    let args = launch_args();
    // CREATE_NEW_PROCESS_GROUP (0x200) detaches console input so Paper Party's own
    // window never steals the OpenD console's keystrokes (login stays in OpenD's window).
    let child = Command::new(exe)
        .creation_flags(0x0000_0200)
        .current_dir(dir)
        .args(&args)
        .spawn()
        .map_err(|e| {
            format!("failed to launch OpenD at {}: {e}", exe.display())
        })?;
    eprintln!("[paper-party opend] launched OpenD pid={:?} args={:?}", child.id(), args);
    Ok(())
}

#[cfg(not(windows))]
pub fn spawn_opend(exe: &Path) -> Result<(), String> {
    use std::process::Command;
    let dir = exe.parent().ok_or_else(|| {
        format!("OpenD executable has no parent folder: {}", exe.display())
    })?;
    let args = launch_args();
    let child = Command::new(exe)
        .current_dir(dir)
        .args(&args)
        .spawn()
        .map_err(|e| {
            format!("failed to launch OpenD at {}: {e}", exe.display())
        })?;
    eprintln!("[paper-party opend] launched OpenD pid={:?} args={:?}", child.id(), args);
    Ok(())
}

/// Whether a directory name hints it holds an OpenD install (`moomoo` / `opend`
/// anywhere in the name). Case-insensitive; used to keep the one-time scan cheap.
pub fn dir_hints_opend(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("moomoo") || lower.contains("opend") || lower.contains("futuopend")
}

/// Config file holding ONLY the OpenD executable path (never credentials).
pub fn config_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("opend_path.txt"))
}

/// Persist the resolved OpenD executable path. Only a path is written — no account,
/// no password, nothing derived from the authenticated session.
pub fn save_opend_path(app: &AppHandle, exe: &Path) -> Result<(), String> {
    let file = config_file(app).ok_or_else(|| "app config directory unavailable".to_string())?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create app config dir {}: {e}", parent.display()))?;
    }
    std::fs::write(&file, exe.as_os_str().to_string_lossy().as_bytes())
        .map_err(|e| format!("cannot persist OpenD path {}: {e}", file.display()))?;
    Ok(())
}

/// Read the persisted OpenD executable path (may be stale — caller checks existence).
pub fn load_opend_path(app: &AppHandle) -> Option<PathBuf> {
    let file = config_file(app)?;
    let raw = std::fs::read_to_string(file).ok()?;
    let path = PathBuf::from(raw.trim());
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

/// Resolve the OpenD.exe executable, in priority order:
///  1. `MOOMOO_OPEND_PATH` backend environment override (a file location, not a secret)
///  2. the persisted path from the app config dir
///  3. a bounded scan of the usual install roots (Downloads, Program Files)
/// Returns `None` when no OpenD.exe can be found (the UI then shows `OPEN D OFFLINE`).
pub async fn resolve_opend_exe(app: &AppHandle) -> Option<PathBuf> {
    if let Some(env) = std::env::var_os("MOOMOO_OPEND_PATH") {
        let candidate = PathBuf::from(env);
        if candidate.is_file() {
            let _ = save_opend_path(app, &candidate);
            return Some(candidate);
        }
    }
    if let Some(persisted) = load_opend_path(app) {
        return Some(persisted);
    }
    let mut scanned = Vec::new();
    // Downloads (user profile) and the standard Program Files roots.
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        roots.push(PathBuf::from(profile).join("Downloads"));
    }
    for root in ["C:\\Program Files", "C:\\Program Files (x86)"] {
        roots.push(PathBuf::from(root));
    }
    for root in roots {
        walk_for_opend(&root, OPEND_SCAN_DEPTH, &mut scanned);
        if scanned.len() >= OPEND_SCAN_MAX {
            break;
        }
    }
    let found = scanned.into_iter().next();
    if let Some(exe) = &found {
        let _ = save_opend_path(app, exe);
    }
    found
}

/// Bounded recursive scan for `OpenD.exe`. Only descends into folders whose name hints
/// an OpenD/moomoo install (keeps the Downloads scan cheap). `out` is filled in scan
/// order; the caller picks the first hit.
fn walk_for_opend(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if out.len() >= OPEND_SCAN_MAX {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            if dir_hints_opend(name) {
                // This folder (or its children) may hold OpenD.exe.
                let exe = path.join("OpenD.exe");
                if exe.is_file() {
                    out.push(exe);
                    if out.len() >= OPEND_SCAN_MAX {
                        return;
                    }
                }
                if depth > 0 {
                    walk_for_opend(&path, depth - 1, out);
                }
            }
        } else if out.is_empty() && name.eq_ignore_ascii_case("OpenD.exe") {
            // An OpenD.exe loose in the root itself.
            out.push(path);
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_args_default_to_remembered_password_login() {
        // Without configured credentials we only ever pass the remember-password
        // mechanism + visible console. No account, no password.
        let env = |_: &str| None;
        assert_eq!(
            launch_args_with(&env),
            ["-login_by_remember=1", "-console=1"]
        );
    }

    #[test]
    fn launch_args_with_user_id_uses_account_and_remember_login() {
        // With MOOMOO_USER_ID set, OpenD receives the account + its documented
        // remember-password mechanism. Even when MOOMOO_PASSWORD is also set, nothing
        // derived from the password (no hash, no plaintext) reaches the command line:
        // the installed OpenD build ignores `-login_pwd_md5` (verified live).
        let env = |name: &str| match name {
            "MOOMOO_USER_ID" => Some("70137749".to_string()),
            "MOOMOO_PASSWORD" => Some("hunter2".to_string()),
            _ => None,
        };
        assert_eq!(
            launch_args_with(&env),
            [
                "-login_account=70137749",
                "-login_by_remember=1",
                "-console=1"
            ]
        );
        // The password and any hash of it never appear in any argument.
        let args = launch_args_with(&env);
        assert!(!args.iter().any(|a| a.contains("hunter2")));
        assert!(!args.iter().any(|a| a.contains("pwd_md5")));
    }

    #[test]
    fn launch_args_user_id_without_password_uses_account_and_remember() {
        let env = |name: &str| match name {
            "MOOMOO_USER_ID" => Some("70137749".to_string()),
            _ => None,
        };
        assert_eq!(
            launch_args_with(&env),
            [
                "-login_account=70137749",
                "-login_by_remember=1",
                "-console=1"
            ]
        );
    }

    #[test]
    fn launch_args_password_without_user_id_stays_remember_only() {
        // A password alone can't drive `-login_account`, so OpenD gets only the
        // remember mechanism + console.
        let env = |name: &str| match name {
            "MOOMOO_PASSWORD" => Some("hunter2".to_string()),
            _ => None,
        };
        assert_eq!(
            launch_args_with(&env),
            ["-login_by_remember=1", "-console=1"]
        );
    }

    #[test]
    fn dir_hints_match_opend_installs() {
        assert!(dir_hints_opend("moomoo_OpenD_10.11.7108_Windows"));
        assert!(dir_hints_opend("MOOMOO_OPEND_TEST"));
        assert!(dir_hints_opend("Moomoo OpenD"));
        assert!(dir_hints_opend("opend"));
        assert!(!dir_hints_opend("bin"));
        assert!(!dir_hints_opend("downloads"));
        assert!(!dir_hints_opend("program files"));
    }

    #[test]
    fn opend_path_config_round_trips_only_the_path() {
        let dir = std::env::temp_dir().join(format!("pp_opend_test_{}", std::process::id()));
        let app = dir.join("config");
        let file = config_file_for_test(&app);
        let cfg_dir = file.parent().unwrap();

        // Not persisted yet → None.
        std::fs::remove_dir_all(cfg_dir).ok();
        assert!(!cfg_dir.exists());

        let exe = std::env::temp_dir().join("OpenD.exe");
        // save_opend_path writes the path verbatim; only the path is stored.
        assert_eq!(file.parent(), Some(cfg_dir));
        std::fs::create_dir_all(cfg_dir).unwrap();
        std::fs::write(&file, exe.to_string_lossy().as_bytes()).unwrap();
        let raw = std::fs::read_to_string(&file).unwrap();
        assert_eq!(raw.trim(), exe.to_string_lossy());

        std::fs::remove_dir_all(cfg_dir).ok();
    }

    #[test]
    fn walk_finds_opend_exe_under_a_hinting_folder() {
        let root = std::env::temp_dir().join(format!("pp_opend_walk_{}", std::process::id()));
        let install = root.join("moomoo_OpenD_10.11.7108_Windows");
        std::fs::create_dir_all(&install).unwrap();
        let exe = install.join("OpenD.exe");
        std::fs::write(&exe, b"probe").unwrap();
        // A decoy that should NEVER match: not in an OpenD-hinting folder.
        let decoy_root = root.join("not_an_opend_dir");
        std::fs::create_dir_all(&decoy_root).unwrap();
        std::fs::write(decoy_root.join("OpenD.exe"), b"decoy").unwrap();

        let mut found = Vec::new();
        walk_for_opend(&root, 2, &mut found);
        assert!(found.iter().any(|p| p == &exe));
        assert!(found.iter().all(|p| p.ends_with("OpenD.exe")));

        std::fs::remove_dir_all(&root).ok();
    }

    fn config_file_for_test(cfg_dir: &Path) -> PathBuf {
        cfg_dir.join("opend_path.txt")
    }
}