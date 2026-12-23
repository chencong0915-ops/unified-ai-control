#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// 山水相逢调度台 (Shanshui Dispatch) - Tauri 2 shell.
// One window, left account rail + right dispatch panel in the main webview,
// each account page is a child webview with its OWN data directory
// (physical isolation, login state stays local).
// Safety shape (2026-12-23): passwords only in a local DPAPI vault (never
// plaintext on disk/UI); cookie/profile transfer only as a user-password
// encrypted backup package moved by hand (no plaintext, no auto-upload,
// no relay sync); quota via screenshot OCR + API (no script injection,
// no cookie reading); no auto-send/auto-approve, no proxy.
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{LogicalPosition, LogicalSize, Manager, State, WebviewUrl};

struct Opened(Mutex<HashSet<String>>);

fn writable(dir: &PathBuf) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".uac-write-test");
    let ok = fs::write(&probe, b"ok").is_ok();
    let _ = fs::remove_file(&probe);
    ok
}
fn exe_dir() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))
}
// Fixed data home, independent of the install dir (v0.4.1 fix).
// Before: data/profiles lived beside the exe, so renaming the product
// (NSIS installs to %LOCALAPPDATA%\<productName>) or installing to a new
// folder silently started with empty accounts and lost logins.
// Now: E:\muse\shanshui-dispatch when E: exists (connor's rule: data on E:,
// not C:), else %LOCALAPPDATA%\ShanshuiDispatch. UAC_HOME still overrides.
// Legacy locations are auto-migrated on startup (see migrate_legacy).
fn base_dir() -> PathBuf {
    if let Ok(h) = std::env::var("UAC_HOME") {
        return PathBuf::from(h);
    }
    let dir = exe_dir();
    let s = dir.to_string_lossy().replace('\\', "/");
    if s.contains("/target/") {
        if let Some(pos) = s.rfind("/src-tauri/target/") {
            return PathBuf::from(&s[..pos]);
        }
    }
    let e_home = PathBuf::from(r"E:\muse\shanshui-dispatch");
    if PathBuf::from(r"E:\").exists() && writable(&e_home) {
        return e_home;
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("ShanshuiDispatch");
    }
    dir
}
fn dir_bytes(dir: &PathBuf) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                if m.is_dir() { total += dir_bytes(&e.path()); } else { total += m.len(); }
            }
        }
    }
    total
}
fn copy_tree(src: &PathBuf, dst: &PathBuf, overwrite: bool) {
    let _ = fs::create_dir_all(dst);
    if let Ok(rd) = fs::read_dir(src) {
        for e in rd.flatten() {
            let (from, to) = (e.path(), dst.join(e.file_name()));
            match e.metadata() {
                Ok(m) if m.is_dir() => copy_tree(&from, &to, overwrite),
                Ok(_) => {
                    if overwrite || !to.exists() { let _ = fs::copy(&from, &to); }
                }
                _ => {}
            }
        }
    }
}
fn state_accounts(dir: &PathBuf) -> usize {
    fs::read_to_string(dir.join("data").join("state.json")).ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("accounts").and_then(|a| a.as_array()).map(|a| a.len()))
        .unwrap_or(0)
}
fn looks_like_home(dir: &PathBuf) -> bool {
    dir.join("data").join("state.json").exists() || dir.join("profiles").is_dir()
}
// One-time migration from every place older builds may have put data:
// beside the old exe, %LOCALAPPDATA%\<old product name> (NSIS default),
// the old not-writable fallback, and E:\muse\* siblings. Picks the richest
// candidate; replaces a fresh/empty canonical home (backing it up first),
// otherwise only fills in missing account profile dirs. Never deletes the
// source, so a wrong pick is recoverable by hand.
fn migrate_legacy() {
    let home = base_dir();
    let marker = home.join("data").join(".migrated-v2");
    if marker.exists() { return; }
    let mut candidates: Vec<PathBuf> = vec![exe_dir()];
    for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Ok(root) = std::env::var(var) {
            candidates.push(PathBuf::from(&root).join("UnifiedAIControl"));
            if let Ok(rd) = fs::read_dir(&root) {
                for e in rd.flatten() {
                    if e.path().is_dir() && looks_like_home(&e.path()) { candidates.push(e.path()); }
                }
            }
        }
    }
    if let Ok(rd) = fs::read_dir(r"E:\muse") {
        for e in rd.flatten() {
            if e.path().is_dir() && looks_like_home(&e.path()) { candidates.push(e.path()); }
        }
    }
    let norm = |p: &PathBuf| p.to_string_lossy().replace('/', "\\").to_lowercase();
    let home_n = norm(&home);
    let mut seen = HashSet::new();
    let best = candidates.into_iter()
        .filter(|c| norm(c) != home_n && seen.insert(norm(c)) && looks_like_home(c))
        .max_by_key(|c| (dir_bytes(&c.join("profiles")), state_accounts(c)));
    let Some(src) = best else { return };
    let src_profiles = dir_bytes(&src.join("profiles"));
    if src_profiles == 0 && state_accounts(&src) == 0 { return; }
    let home_profiles = dir_bytes(&home.join("profiles"));
    let richer = src_profiles > home_profiles
        && (state_accounts(&src) >= state_accounts(&home)
            || !home.join("data").join("state.json").exists());
    let _ = fs::create_dir_all(home.join("data"));
    if richer {
        // Back up whatever the fresh install created, then take the old
        // data wholesale (state + vault + profiles incl. login cookies).
        let backup = home.join("backup-pre-migrate");
        if home.join("profiles").is_dir() {
            copy_tree(&home.join("profiles"), &backup.join("profiles"), false);
        }
        if home.join("data").join("state.json").exists() {
            let _ = fs::create_dir_all(backup.join("data"));
            let _ = fs::copy(home.join("data").join("state.json"),
                             backup.join("data").join("state.json"));
        }
        for f in ["state.json", "vault.json"] {
            let from = src.join("data").join(f);
            if from.exists() { let _ = fs::copy(&from, home.join("data").join(f)); }
        }
        copy_tree(&src.join("profiles"), &home.join("profiles"), true);
    } else {
        // Canonical home is the real one: only fill missing pieces.
        if !home.join("data").join("state.json").exists() {
            let from = src.join("data").join("state.json");
            if from.exists() { let _ = fs::copy(&from, home.join("data").join("state.json")); }
        }
        if let Ok(rd) = fs::read_dir(src.join("profiles")) {
            for e in rd.flatten() {
                let dst = home.join("profiles").join(e.file_name());
                if e.path().is_dir() && !dst.exists() { copy_tree(&e.path(), &dst, false); }
            }
        }
    }
    let _ = fs::write(&marker, format!("migrated from {}", src.to_string_lossy()));
}
#[tauri::command]
fn data_home() -> String {
    base_dir().to_string_lossy().to_string()
}
fn data_file() -> PathBuf {
    let d = base_dir().join("data");
    let _ = fs::create_dir_all(&d);
    d.join("state.json")
}
// Account ids name on-disk profile dirs and queue files, so strip anything
// that could traverse paths (../, separators) before using an id as a path.
fn safe_id(id: &str) -> String {
    let cleaned: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() { "account".to_string() } else { cleaned }
}
fn label(id: &str) -> String {
    format!("acct-{}", safe_id(id))
}

#[tauri::command]
fn load_state() -> Result<Option<String>, String> {
    let f = data_file();
    if f.exists() {
        fs::read_to_string(&f).map(Some).map_err(|e| e.to_string())
    } else {
        Ok(None)
    }
}
#[tauri::command]
fn save_state(raw: String) -> Result<(), String> {
    fs::write(data_file(), raw).map_err(|e| e.to_string())
}

// Async command: creating webviews in a sync command deadlocks on Windows.
#[tauri::command]
async fn open_account(
    app: tauri::AppHandle,
    opened: State<'_, Opened>,
    id: String,
    url: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    let lbl = label(&id);
    // hide every other account view (sleep off-screen, login state kept)
    for other in opened.0.lock().unwrap().iter() {
        if *other != lbl {
            if let Some(v) = app.get_webview(other) {
                let _ = v.set_position(LogicalPosition::new(-10000.0, -10000.0));
            }
        }
    }
    if let Some(v) = app.get_webview(&lbl) {
        v.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
        v.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;
        let _ = v.set_focus();
        return Ok(());
    }
    let parsed: tauri::Url = url.parse().map_err(|_| "bad url".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("only http/https urls".to_string());
    }
    let profile = base_dir().join("profiles").join(safe_id(&id));
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let window = app.get_window("main").ok_or("main window missing")?;
    let builder = tauri::webview::WebviewBuilder::new(&lbl, WebviewUrl::External(parsed))
        .data_directory(profile);
    window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
    opened.0.lock().unwrap().insert(lbl);
    Ok(())
}

#[tauri::command]
fn layout_account(app: tauri::AppHandle, id: String, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    if let Some(v) = app.get_webview(&label(&id)) {
        v.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
        v.set_size(LogicalSize::new(w, h)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn hide_accounts(app: tauri::AppHandle, opened: State<'_, Opened>) -> Result<(), String> {
    for lbl in opened.0.lock().unwrap().iter() {
        if let Some(v) = app.get_webview(lbl) {
            let _ = v.set_position(LogicalPosition::new(-10000.0, -10000.0));
        }
    }
    Ok(())
}

#[derive(serde::Serialize)]
struct QueueStatus {
    status: String,
    inbox: usize,
    outbox: usize,
    recent: Vec<String>,
}
fn count_files(dir: &PathBuf) -> usize {
    fs::read_dir(dir).map(|r| r.count()).unwrap_or(0)
}
#[tauri::command]
fn read_queue_status(dir: String) -> Result<QueueStatus, String> {
    let root = PathBuf::from(&dir);
    let status = fs::read_to_string(root.join("status.json")).unwrap_or_default();
    let mut recent: Vec<String> = fs::read_dir(root.join("outbox"))
        .map(|r| r.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).collect())
        .unwrap_or_default();
    recent.sort();
    recent = recent.into_iter().rev().take(5).collect();
    Ok(QueueStatus {
        status: status.chars().take(500).collect(),
        inbox: count_files(&root.join("inbox")),
        outbox: count_files(&root.join("outbox")),
        recent,
    })
}

#[tauri::command]
fn dispatch_codex(dir: String, id: String, prompt: String) -> Result<(), String> {
    let inbox = PathBuf::from(&dir).join("inbox");
    fs::create_dir_all(&inbox).map_err(|e| e.to_string())?;
    let body = serde_json::json!({ "id": id, "target": "codex", "prompt": prompt });
    fs::write(inbox.join(format!("{}.json", safe_id(&id))), body.to_string())
        .map_err(|e| e.to_string())
}

// ---- quota auto-grab + auto-update (2026-12-23) ----
// No injection, no cookie reading: quota comes from (a) the gateway API with
// the user's own key, or (b) a screenshot of the page the user already sees,
// OCR'd locally in the frontend. Update: latest.json + installer from the
// public GitHub Release, SHA-256 verified before launch.
use std::io::Write as _;
use std::process::{Command, Stdio};

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}
fn run_out(mut cmd: Command, stdin_data: Option<&str>) -> Result<String, String> {
    hidden(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_data.is_some() { cmd.stdin(Stdio::piped()); }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(data) = stdin_data {
        if let Some(mut si) = child.stdin.take() {
            let _ = si.write_all(data.as_bytes());
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().chars().take(300).collect())
    }
}

#[tauri::command]
fn navigate_account(app: tauri::AppHandle, id: String, url: String) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|_| "bad url".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("only http/https urls".to_string());
    }
    match app.get_webview(&label(&id)) {
        Some(v) => v.navigate(parsed).map_err(|e| e.to_string()),
        None => Err("account view not open".to_string()),
    }
}

// Screenshot a physical-pixel screen region (the embedded account page area)
// via built-in .NET System.Drawing; returns base64 PNG for local OCR.
#[tauri::command]
fn capture_region(x: i32, y: i32, w: i32, h: i32) -> Result<String, String> {
    if w < 50 || h < 50 || w > 8000 || h > 8000 { return Err("bad region".to_string()); }
    let script = format!(
        "Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap({w},{h}); $g=[System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen({x},{y},0,0,([System.Drawing.Size]::new({w},{h}))); $ms=New-Object System.IO.MemoryStream; $b.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); [Convert]::ToBase64String($ms.ToArray())"
    );
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    let out = run_out(cmd, None)?;
    let b64: String = out.chars().filter(|c| !c.is_whitespace()).collect();
    if b64.len() < 100 { return Err("capture empty".to_string()); }
    Ok(b64)
}

// Try the usual OpenAI-compatible gateway quota endpoints with the user's
// own key (kept only in local state.json, sent only to the gateway itself).
#[tauri::command]
fn fetch_api_quota(base: String, key: String) -> Result<Vec<String>, String> {
    let base = base.trim().trim_end_matches('/').to_string();
    if !base.starts_with("https://") { return Err("base must be https".to_string()); }
    if key.contains('"') || key.contains('\n') || key.is_empty() { return Err("bad key".to_string()); }
    let cfg = format!("header = \"Authorization: Bearer {}\"\n", key.trim());
    let paths = [
        "/api/user/self",
        "/v1/dashboard/billing/subscription",
        "/v1/dashboard/billing/usage",
        "/api/usage",
    ];
    let mut bodies = Vec::new();
    for p in paths {
        let url = format!("{}{}", base, p);
        let mut cmd = Command::new("curl");
        cmd.args(["-s", "--max-time", "12", "-K", "-", &url]);
        if let Ok(body) = run_out(cmd, Some(&cfg)) {
            if body.contains('{') { bodies.push(body); }
        }
    }
    if bodies.is_empty() { return Err("no quota endpoint responded".to_string()); }
    Ok(bodies)
}

#[derive(serde::Serialize)]
struct UpdateInfo { version: String, url: String, sha256: String, notes: String, current: String }
const UPDATE_MANIFEST: &str =
    "https://github.com/chencong0915-ops/unified-ai-control/releases/latest/download/latest.json";

#[tauri::command]
fn check_update() -> Result<Option<UpdateInfo>, String> {
    let mut cmd = Command::new("curl");
    cmd.args(["-sL", "--fail", "--max-time", "15", "-A", "ShanshuiDispatch", UPDATE_MANIFEST]);
    let body = run_out(cmd, None)?;
    let j: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| "update manifest unreadable (repo not public yet?)".to_string())?;
    let get = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (version, url, sha256) = (get("version"), get("url"), get("sha256"));
    if version.is_empty() || url.is_empty() { return Err("update manifest incomplete".to_string()); }
    Ok(Some(UpdateInfo {
        version, url, sha256, notes: get("notes"),
        current: env!("CARGO_PKG_VERSION").to_string(),
    }))
}


fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v); i += 3; continue;
            }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

#[tauri::command]
fn install_update(url: String, sha256: String) -> Result<(), String> {
    // Only ever install from this project's own GitHub Release.
    if !url.starts_with("https://github.com/chencong0915-ops/unified-ai-control/releases/download/") {
        return Err("update url not trusted".to_string());
    }
    let want: String = sha256.chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase();
    if want.len() != 64 { return Err("bad sha256".to_string()); }
    let dest = std::env::temp_dir().join("shanshui-dispatch-update.exe");
    let dest_s = dest.to_string_lossy().to_string();
    // GitHub strips non-ASCII chars from uploaded asset names (the Chinese
    // product name becomes ""), so latest.json's percent-encoded Chinese
    // filename 404s while the real asset is e.g. "_0.4.1_x64-setup.exe".
    // Try the manifest URL first, then the GitHub-sanitized filename.
    let mut candidates = vec![url.clone()];
    if let Some((dir, name)) = url.rsplit_once('/') {
        let decoded = percent_decode(name);
        let sanitized: String = decoded.chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            .collect();
        if !sanitized.is_empty() && sanitized != name {
            candidates.push(format!("{dir}/{sanitized}"));
        }
    }
    let mut downloaded = false;
    for cand in &candidates {
        let mut cmd = Command::new("curl");
        cmd.args(["-sL", "--fail", "--max-time", "600", "-A", "ShanshuiDispatch", "-o", &dest_s, cand]);
        if run_out(cmd, None).is_ok() { downloaded = true; break; }
    }
    if !downloaded { return Err("update download failed (404/network); download manually from GitHub Releases".to_string()); }
    let mut cmd = Command::new("certutil");
    cmd.args(["-hashfile", &dest_s, "SHA256"]);
    let hashed = run_out(cmd, None)?;
    let got: String = hashed.lines().nth(1).unwrap_or("")
        .chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase();
    if got != want { return Err("sha256 mismatch, update aborted".to_string()); }
    // NSIS silent install over the current install; data/profiles live in
    // the fixed data home (base_dir), untouched by the installer.
    // Silent-install via a detached PowerShell that waits for the installer
    // then relaunches this app (NSIS /S alone does not restart it). Paths
    // pass via env vars to avoid quoting issues.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
        "Start-Sleep -Milliseconds 800; Start-Process $env:UAC_SETUP -ArgumentList '/S' -Wait; Start-Process $env:UAC_EXE"])
        .env("UAC_SETUP", &dest_s)
        .env("UAC_EXE", exe.to_string_lossy().to_string());
    hidden(&mut cmd);
    cmd.spawn().map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(600));
    std::process::exit(0);
}

// ---- local vault (DPAPI) + encrypted backup package (2026-12-23) ----
// Vault: secrets encrypted with Windows DPAPI (current user) via PowerShell
// SecureString; only ciphertext in data/vault.json, UI never shows plaintext
// (copy-to-clipboard only). Secret passes via env var, not command line.
fn vault_file() -> PathBuf {
    let d = base_dir().join("data");
    let _ = fs::create_dir_all(&d);
    d.join("vault.json")
}
fn vault_read() -> serde_json::Map<String, serde_json::Value> {
    fs::read_to_string(vault_file()).ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}
fn dpapi(encrypt: bool, value: &str) -> Result<String, String> {
    let script = if encrypt {
        "$s=ConvertTo-SecureString $env:UAC_VAULT_VALUE -AsPlainText -Force; ConvertFrom-SecureString $s"
    } else {
        "$s=ConvertTo-SecureString $env:UAC_VAULT_VALUE; $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)"
    };
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("UAC_VAULT_VALUE", value);
    let out = run_out(cmd, None)?;
    let v = out.trim().to_string();
    if v.is_empty() { return Err("vault crypto failed".to_string()); }
    Ok(v)
}
#[tauri::command]
fn vault_set(label: String, secret: String) -> Result<(), String> {
    let label = label.trim().to_string();
    if label.is_empty() || secret.is_empty() { return Err("label/secret empty".to_string()); }
    let mut map = vault_read();
    map.insert(label, serde_json::Value::String(dpapi(true, &secret)?));
    fs::write(vault_file(), serde_json::Value::Object(map).to_string()).map_err(|e| e.to_string())
}
#[tauri::command]
fn vault_list() -> Result<Vec<String>, String> {
    let mut labels: Vec<String> = vault_read().keys().cloned().collect();
    labels.sort();
    Ok(labels)
}
#[tauri::command]
fn vault_get(label: String) -> Result<String, String> {
    let enc = vault_read().get(&label).and_then(|v| v.as_str())
        .ok_or("vault entry not found")?.to_string();
    dpapi(false, &enc)
}
#[tauri::command]
fn vault_delete(label: String) -> Result<(), String> {
    let mut map = vault_read();
    map.remove(&label);
    fs::write(vault_file(), serde_json::Value::Object(map).to_string()).map_err(|e| e.to_string())
}
// Backup archive: zip profiles (minus caches) + data/state.json, returned as
// base64; the frontend encrypts it with the user's password (AES-GCM)
// before saving the .ssbak file. Restore reverses it. Manual move only:
// nothing is uploaded or relay-synced by the app.
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16) | ((*c.get(1).unwrap_or(&0) as u32) << 8) | (*c.get(2).unwrap_or(&0) as u32);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}
fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::new();
    for ch in s.chars().filter(|c| !c.is_whitespace()) {
        if ch == '=' { break; }
        let v = match ch {
            'A'..='Z' => ch as u8 - b'A', 'a'..='z' => ch as u8 - b'a' + 26,
            '0'..='9' => ch as u8 - b'0' + 52, '+' => 62, '/' => 63,
            _ => return Err("bad base64".to_string()),
        };
        vals.push(v);
    }
    let mut out = Vec::new();
    for c in vals.chunks(4) {
        if c.len() < 2 { break; }
        out.push((c[0] << 2) | (c[1] >> 4));
        if c.len() > 2 { out.push(((c[1] & 15) << 4) | (c[2] >> 2)); }
        if c.len() > 3 { out.push(((c[2] & 3) << 6) | c[3]); }
    }
    Ok(out)
}
#[tauri::command]
fn backup_archive() -> Result<String, String> {
    let base = base_dir();
    let staging = std::env::temp_dir().join("ssxf-backup-staging");
    let zip = std::env::temp_dir().join("ssxf-backup.zip");
    let script = format!(
        "$ErrorActionPreference='Stop'; if(Test-Path '{st}'){{Remove-Item '{st}' -Recurse -Force}}; \
         New-Item -ItemType Directory -Force -Path '{st}\\profiles','{st}\\data' | Out-Null; \
         if(Test-Path '{base}\\profiles'){{ robocopy '{base}\\profiles' '{st}\\profiles' /E /XD Cache 'Code Cache' GPUCache DawnCache ShaderCache /NFL /NDL /NJH /NJS | Out-Null }}; \
         if(Test-Path '{base}\\data\\state.json'){{ Copy-Item '{base}\\data\\state.json' '{st}\\data\\state.json' }}; \
         if(Test-Path '{zip}'){{Remove-Item '{zip}' -Force}}; \
         Compress-Archive -Path '{st}\\*' -DestinationPath '{zip}'; \
         Remove-Item '{st}' -Recurse -Force",
        st = staging.to_string_lossy(), base = base.to_string_lossy(), zip = zip.to_string_lossy());
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    run_out(cmd, None)?;
    let bytes = fs::read(&zip).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&zip);
    if bytes.len() > 200 * 1024 * 1024 { return Err("backup too large (>200MB), clear caches first".to_string()); }
    Ok(b64_encode(&bytes))
}
#[tauri::command]
fn restore_archive(b64: String) -> Result<(), String> {
    let bytes = b64_decode(&b64)?;
    let base = base_dir();
    let zip = std::env::temp_dir().join("ssxf-restore.zip");
    let staging = std::env::temp_dir().join("ssxf-restore-staging");
    fs::write(&zip, &bytes).map_err(|e| e.to_string())?;
    let script = format!(
        "$ErrorActionPreference='Stop'; if(Test-Path '{st}'){{Remove-Item '{st}' -Recurse -Force}}; \
         Expand-Archive -Path '{zip}' -DestinationPath '{st}'; \
         if(-not (Test-Path '{st}\\profiles')){{ throw 'backup missing profiles' }}; \
         robocopy '{st}\\profiles' '{base}\\profiles' /E /NFL /NDL /NJH /NJS | Out-Null; \
         if(Test-Path '{st}\\data\\state.json'){{ New-Item -ItemType Directory -Force -Path '{base}\\data' | Out-Null; Copy-Item '{st}\\data\\state.json' '{base}\\data\\state.json' -Force }}; \
         Remove-Item '{st}' -Recurse -Force; Remove-Item '{zip}' -Force",
        st = staging.to_string_lossy(), base = base.to_string_lossy(), zip = zip.to_string_lossy());
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    run_out(cmd, None)?;
    Ok(())
}


fn main() {
    migrate_legacy();
    tauri::Builder::default()
        .manage(Opened(Mutex::new(HashSet::new())))
        .invoke_handler(tauri::generate_handler![
            load_state,
            data_home,
            save_state,
            open_account,
            layout_account,
            hide_accounts,
            read_queue_status,
            dispatch_codex,
            navigate_account,
            capture_region,
            fetch_api_quota,
            check_update,
            install_update,
            vault_set,
            vault_list,
            vault_get,
            vault_delete,
            backup_archive,
            restore_archive
        ])
        .run(tauri::generate_context!())
        .expect("error while running unified-ai-control");
}
