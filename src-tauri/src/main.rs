#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// 山水相逢调度台 (Shanshui Dispatch) - Tauri 2 shell.
// One window, left account rail + right dispatch panel in the main webview,
// each account page is a child webview with its OWN data directory
// (physical isolation, login state stays local, never read/exported/synced).
// No cookie import/export, no relay, no auto-send, no proxy, no injection.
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
fn base_dir() -> PathBuf {
    if let Ok(h) = std::env::var("UAC_HOME") {
        return PathBuf::from(h);
    }
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    // dev builds live in target/debug|release: walk up to project root
    let s = dir.to_string_lossy().replace('\\', "/");
    if s.contains("/target/") {
        if let Some(pos) = s.rfind("/src-tauri/target/") {
            return PathBuf::from(&s[..pos]);
        }
    }
    // Data/profiles follow the install dir (install on E: keeps login state
    // off C:). Only if that dir is not writable (e.g. Program Files) fall
    // back to per-user local app data instead of silently losing state.
    if writable(&dir) {
        return dir;
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("UnifiedAIControl");
    }
    dir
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
    cmd.args(["-sL", "--max-time", "15", UPDATE_MANIFEST]);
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
    let mut cmd = Command::new("curl");
    cmd.args(["-sL", "--fail", "--max-time", "600", "-o", &dest_s, &url]);
    run_out(cmd, None)?;
    let mut cmd = Command::new("certutil");
    cmd.args(["-hashfile", &dest_s, "SHA256"]);
    let hashed = run_out(cmd, None)?;
    let got: String = hashed.lines().nth(1).unwrap_or("")
        .chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase();
    if got != want { return Err("sha256 mismatch, update aborted".to_string()); }
    // NSIS silent install over the current install; data/profiles beside the
    // exe are not touched by the installer. Exit so files can be replaced.
    let mut cmd = Command::new(&dest);
    cmd.arg("/S");
    hidden(&mut cmd);
    cmd.spawn().map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(600));
    std::process::exit(0);
}

fn main() {
    tauri::Builder::default()
        .manage(Opened(Mutex::new(HashSet::new())))
        .invoke_handler(tauri::generate_handler![
            load_state,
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
            install_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running unified-ai-control");
}
