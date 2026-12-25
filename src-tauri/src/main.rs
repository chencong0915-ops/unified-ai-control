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
fn looks_like_home(dir: &PathBuf) -> bool {
    dir.join("data").join("state.json").exists() || dir.join("profiles").is_dir()
}
// ---- Incremental legacy-profile backfill (v0.4.5) ----
// v0.4.1 migration picked ONE richest legacy home, copied it once, then a
// .migrated-v2 marker blocked every later run. connor's accounts were split
// across several old install dirs (each build opened/logged-in different
// accounts), so the main account came back but the sub-accounts did not;
// empty profile skeletons created by clicking an account in the fresh
// install also blocked the old fill-missing branch (dst dir existed).
// Now EVERY startup scans ALL legacy homes and backfills per account:
// missing profile dir, or a skeleton (no Cookies, or legacy profile >4x
// the current one) gets the legacy profile; a profile that already holds
// a real login is never overwritten. Legacy accounts whose id differs
// from the current state (random slug ids vs seeded ids) are remapped by
// account name, or appended to state so their profile stays reachable.
// Never deletes the source; overwritten skeletons are backed up first.
fn dir_bytes_capped(dir: &PathBuf, cap: u64) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            if total > cap { return total; }
            if let Ok(m) = e.metadata() {
                if m.is_dir() { total += dir_bytes_capped(&e.path(), cap); }
                else { total += m.len(); }
            }
        }
    }
    total
}
fn has_cookies(dir: &PathBuf) -> bool {
    // WebView2/Chromium login cookies live in .../Default/Network/Cookies
    // (older layouts: Default/Cookies). Skip cache trees: they never hold
    // Cookies and walking them every startup is wasteful.
    let rd = match fs::read_dir(dir) { Ok(r) => r, Err(_) => return false };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_lowercase();
        if let Ok(m) = e.metadata() {
            if m.is_dir() {
                if ["cache", "code cache", "gpucache", "dawncache", "shadercache",
                    "blob_storage", "crashpad"].contains(&name.as_str()) { continue; }
                if has_cookies(&e.path()) { return true; }
            } else if name == "cookies" && m.len() > 0 {
                return true;
            }
        }
    }
    false
}
// Pure decision (mirrored + simulated in tests/release-gate.mjs):
// copy the legacy profile only when the current one is missing or is an
// empty skeleton next to a real legacy login. Never overwrite a login.
fn profile_needs_fill(src_bytes: u64, src_cookies: bool,
                      dst_exists: bool, dst_bytes: u64, dst_cookies: bool) -> bool {
    if src_bytes == 0 { return false; }
    if !dst_exists { return true; }
    if src_cookies && !dst_cookies { return true; }
    src_cookies && dst_cookies
        && src_bytes > 5 * 1024 * 1024
        && src_bytes > dst_bytes.saturating_mul(4)
}
fn read_state_value(dir: &PathBuf) -> Option<serde_json::Value> {
    fs::read_to_string(dir.join("data").join("state.json")).ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
}
fn legacy_candidates(home: &PathBuf) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![exe_dir(), home.join("backup-pre-migrate")];
    let mut scan = |root: &PathBuf, out: &mut Vec<PathBuf>| {
        // depth 1 + 2: old installs nest (E:\muse\<proj>\<proj>\profiles)
        if let Ok(rd) = fs::read_dir(root) {
            for e in rd.flatten() {
                if !e.path().is_dir() { continue; }
                if looks_like_home(&e.path()) { out.push(e.path()); }
                if let Ok(rd2) = fs::read_dir(e.path()) {
                    for e2 in rd2.flatten() {
                        if e2.path().is_dir() && looks_like_home(&e2.path()) {
                            out.push(e2.path());
                        }
                    }
                }
            }
        }
    };
    for var in ["LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Ok(root) = std::env::var(var) {
            candidates.push(PathBuf::from(&root).join("UnifiedAIControl"));
            scan(&PathBuf::from(&root), &mut candidates);
        }
    }
    scan(&PathBuf::from(r"E:\muse"), &mut candidates);
    let norm = |p: &PathBuf| p.to_string_lossy().replace('/', "\\").to_lowercase();
    let home_n = norm(home);
    let mut seen = HashSet::new();
    let mut out: Vec<PathBuf> = candidates.into_iter()
        .filter(|c| norm(c) != home_n && seen.insert(norm(c)) && looks_like_home(c))
        .collect();
    // Richest first, so a real login lands before a skeleton from a
    // poorer legacy home can claim the slot.
    out.sort_by_key(|c| std::cmp::Reverse(
        dir_bytes_capped(&c.join("profiles"), 512 * 1024 * 1024)));
    out
}
fn migrate_legacy() {
    let home = base_dir();
    let _ = fs::create_dir_all(home.join("data"));
    let _ = fs::create_dir_all(home.join("profiles"));
    let candidates = legacy_candidates(&home);
    if candidates.is_empty() { return; }
    // Current state; if the canonical home has none yet, seed it from the
    // richest legacy state (state+vault), profiles still backfill below.
    let mut home_state = read_state_value(&home);
    if home_state.is_none() {
        for src in &candidates {
            if let Some(v) = read_state_value(src) {
                home_state = Some(v);
                break;
            }
        }
    }
    let mut state = home_state.unwrap_or_else(|| serde_json::json!({ "accounts": [] }));
    if !state.get("accounts").map(|a| a.is_array()).unwrap_or(false) {
        state["accounts"] = serde_json::json!([]);
    }
    let mut state_dirty = !home.join("data").join("state.json").exists();
    let mut log: Vec<String> = Vec::new();
    let cap = 512 * 1024 * 1024u64;
    for src in &candidates {
        // Vault: only fill when missing, never overwrite current passwords.
        let vault_src = src.join("data").join("vault.json");
        let vault_dst = home.join("data").join("vault.json");
        if vault_src.exists() && !vault_dst.exists() {
            let _ = fs::copy(&vault_src, &vault_dst);
            log.push(format!("vault from {}", src.to_string_lossy()));
        }
        let legacy_accounts: Vec<serde_json::Value> = read_state_value(src)
            .and_then(|v| v.get("accounts").and_then(|a| a.as_array()).cloned())
            .unwrap_or_default();
        let mut handled: HashSet<String> = HashSet::new();
        for acct in &legacy_accounts {
            let (Some(id), Some(name)) = (
                acct.get("id").and_then(|v| v.as_str()),
                acct.get("name").and_then(|v| v.as_str()),
            ) else { continue };
            handled.insert(safe_id(id));
            // Resolve target id in current state: same id, else same
            // account name (slug-id drift), else append the legacy
            // account so its login stays reachable in the rail.
            let accounts = state["accounts"].as_array().cloned().unwrap_or_default();
            let target = if accounts.iter().any(|a| a.get("id").and_then(|v| v.as_str()) == Some(id)) {
                id.to_string()
            } else if let Some(a) = accounts.iter().find(|a|
                a.get("name").and_then(|v| v.as_str()) == Some(name)) {
                a.get("id").and_then(|v| v.as_str()).unwrap_or(id).to_string()
            } else {
                state["accounts"].as_array_mut().unwrap().push(acct.clone());
                state_dirty = true;
                log.push(format!("account {} ({}) appended from {}", name, id, src.to_string_lossy()));
                id.to_string()
            };
            let src_profile = src.join("profiles").join(safe_id(id));
            if !src_profile.is_dir() { continue; }
            let dst_profile = home.join("profiles").join(safe_id(&target));
            let needs = profile_needs_fill(
                dir_bytes_capped(&src_profile, cap), has_cookies(&src_profile),
                dst_profile.is_dir(), dir_bytes_capped(&dst_profile, cap),
                has_cookies(&dst_profile));
            if needs {
                if dst_profile.is_dir() {
                    // Back up the skeleton being replaced (first time only).
                    let backup = home.join("backup-pre-migrate")
                        .join(format!("profiles-{}", safe_id(&target)));
                    if !backup.exists() { copy_tree(&dst_profile, &backup, false); }
                }
                copy_tree(&src_profile, &dst_profile, true);
                log.push(format!("profile {} <- {} ({})", target,
                                 src.to_string_lossy(), id));
            }
        }
        // Orphan profile dirs (no matching account in that legacy state):
        // backfill by directory name under the same no-overwrite rule, but
        // only when the dir name matches a current account id, so an
        // unrelated app's profiles/ folder is never copied in.
        let home_ids: HashSet<String> = state["accounts"].as_array()
            .map(|arr| arr.iter()
                .filter_map(|a| a.get("id").and_then(|v| v.as_str()).map(safe_id))
                .collect())
            .unwrap_or_default();
        if let Ok(rd) = fs::read_dir(src.join("profiles")) {
            for e in rd.flatten() {
                if !e.path().is_dir() { continue; }
                let dir_name = e.file_name().to_string_lossy().to_string();
                if handled.contains(&dir_name) || !home_ids.contains(&dir_name) { continue; }
                let dst_profile = home.join("profiles").join(&dir_name);
                let needs = profile_needs_fill(
                    dir_bytes_capped(&e.path(), cap), has_cookies(&e.path()),
                    dst_profile.is_dir(), dir_bytes_capped(&dst_profile, cap),
                    has_cookies(&dst_profile));
                if needs {
                    copy_tree(&e.path(), &dst_profile, true);
                    log.push(format!("orphan profile {} <- {}", dir_name,
                                     src.to_string_lossy()));
                }
            }
        }
    }
    if state_dirty {
        if let Ok(text) = serde_json::to_string_pretty(&state) {
            let _ = fs::write(home.join("data").join("state.json"), text);
        }
    }
    // Log, not a gate: incremental backfill runs every startup (idempotent
    // once every profile holds its login), so accounts split across old
    // dirs keep recovering instead of one marker freezing a partial copy.
    let _ = fs::write(home.join("data").join(".migrated-v3"),
                      log.join("\n"));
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
// Hard timeout: a hung curl/PowerShell must never freeze the app (v0.4.4
// freeze: sync commands ran these on the main thread, wait_with_output had
// no deadline, update download allowed 600s). Child is killed on timeout;
// stdout/stderr are drained on threads so a full pipe cannot deadlock.
fn run_out_t(mut cmd: Command, stdin_data: Option<&str>, secs: u64) -> Result<String, String> {
    use std::io::Read as _;
    hidden(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin_data.is_some() { cmd.stdin(Stdio::piped()); }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(data) = stdin_data {
        if let Some(mut si) = child.stdin.take() {
            let _ = si.write_all(data.as_bytes());
        }
    }
    let mut so = child.stdout.take();
    let mut se = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(r) = so.as_mut() { let _ = r.read_to_end(&mut b); }
        b
    });
    let t_err = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(r) = se.as_mut() { let _ = r.read_to_end(&mut b); }
        b
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(st) => break st,
            None => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("command timeout after {}s (killed)", secs));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    };
    let stdout = t_out.join().unwrap_or_default();
    let stderr = t_err.join().unwrap_or_default();
    if status.success() {
        Ok(String::from_utf8_lossy(&stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&stderr).trim().chars().take(300).collect())
    }
}
fn run_out(cmd: Command, stdin_data: Option<&str>) -> Result<String, String> {
    run_out_t(cmd, stdin_data, 30)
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

// ---- silent background quota grab (2026-12-23 v0.4.11) ----
// connor: switching to each account in the foreground to read its quota
// interrupts work. Each account now gets a dedicated OFF-SCREEN child
// webview (label quota-<id>) sharing the account's own profile dir (same
// login), parked at (-10000,-10000) at a fixed 1280x900. It is never
// focused and never shown; the foreground account view, the current
// selection and the page the user is working on are never touched.
// Capture uses WebView2 CapturePreview (the webview renders itself to a
// PNG stream) instead of CopyFromScreen, so nothing must be visible.
// Still no script injection and no cookie reading: screenshot OCR + API.
fn quota_label(id: &str) -> String { format!("quota-{}", safe_id(id)) }

#[tauri::command]
async fn open_quota_view(app: tauri::AppHandle, id: String, url: String) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|_| "bad url".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("only http/https urls".to_string());
    }
    let lbl = quota_label(&id);
    if let Some(v) = app.get_webview(&lbl) {
        let _ = v.set_position(LogicalPosition::new(-10000.0, -10000.0));
        let _ = v.set_size(LogicalSize::new(1280.0, 900.0));
        return v.navigate(parsed).map_err(|e| e.to_string());
    }
    let profile = base_dir().join("profiles").join(safe_id(&id));
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let window = app.get_window("main").ok_or("main window missing")?;
    let builder = tauri::webview::WebviewBuilder::new(&lbl, WebviewUrl::External(parsed))
        .data_directory(profile);
    window
        .add_child(builder, LogicalPosition::new(-10000.0, -10000.0), LogicalSize::new(1280.0, 900.0))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(windows)]
async fn capture_preview_png(view: &tauri::Webview) -> Result<Vec<u8>, String> {
    use std::sync::{mpsc, Arc};
    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let tx_main = tx.clone();
    view.with_webview(move |platform| {
        use webview2_com::CapturePreviewCompletedHandler;
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
        use windows::Win32::UI::Shell::SHCreateMemStream;
        let fail = |msg: String| {
            if let Ok(mut g) = tx_main.lock() {
                if let Some(s) = g.take() { let _ = s.send(Err(msg)); }
            }
        };
        unsafe {
            let core = match platform.controller().CoreWebView2() {
                Ok(c) => c,
                Err(e) => { fail(format!("quota webview not ready: {:?}", e)); return; }
            };
            let stream: IStream = match SHCreateMemStream(None) {
                Some(s) => s,
                None => { fail("capture stream failed".to_string()); return; }
            };
            let stream_clone = stream.clone();
            let tx_done = tx_main.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                let out = (|| -> Result<Vec<u8>, String> {
                    result.map_err(|e| format!("CapturePreview failed: {:?}", e))?;
                    stream_clone.Seek(0, STREAM_SEEK_SET, None)
                        .map_err(|e| format!("capture seek failed: {:?}", e))?;
                    let mut bytes: Vec<u8> = Vec::new();
                    let mut buf = [0u8; 8192];
                    loop {
                        let mut read = 0u32;
                        stream_clone
                            .Read(buf.as_mut_ptr() as *mut _, buf.len() as u32, Some(&mut read))
                            .ok()
                            .map_err(|e| format!("capture read failed: {:?}", e))?;
                        if read == 0 { break; }
                        bytes.extend_from_slice(&buf[..read as usize]);
                        if bytes.len() > 20_000_000 { return Err("capture too large".to_string()); }
                    }
                    if bytes.is_empty() { return Err("background capture empty".to_string()); }
                    Ok(bytes)
                })();
                if let Ok(mut g) = tx_done.lock() {
                    if let Some(s) = g.take() { let _ = s.send(out); }
                }
                Ok(())
            }));
            if let Err(e) = core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler) {
                fail(format!("CapturePreview call failed: {:?}", e));
            }
        }
    }).map_err(|e| e.to_string())?;
    let joined = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(15))
    }).await.map_err(|e| e.to_string())?;
    joined.map_err(|_| "background capture timeout".to_string())?
}

#[tauri::command]
async fn capture_quota_view(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let view = app.get_webview(&quota_label(&id)).ok_or("quota view not open")?;
    #[cfg(windows)]
    {
        let png = capture_preview_png(&view).await?;
        if png.len() < 100 { return Err("background capture empty".to_string()); }
        Ok(b64_encode(&png))
    }
    #[cfg(not(windows))]
    {
        let _ = view;
        Err("background capture is Windows-only".to_string())
    }
}

// Screenshot a physical-pixel screen region (the embedded account page area)
// via built-in .NET System.Drawing; returns base64 PNG for local OCR.
#[tauri::command]
async fn capture_region(x: i32, y: i32, w: i32, h: i32) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || capture_region_impl(x, y, w, h))
        .await.map_err(|e| e.to_string())?
}
fn capture_region_impl(x: i32, y: i32, w: i32, h: i32) -> Result<String, String> {
    if w < 50 || h < 50 || w > 8000 || h > 8000 { return Err("bad region".to_string()); }
    let script = format!(
        "Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap({w},{h}); $g=[System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen({x},{y},0,0,([System.Drawing.Size]::new({w},{h}))); $ms=New-Object System.IO.MemoryStream; $b.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); [Convert]::ToBase64String($ms.ToArray())"
    );
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    let out = run_out_t(cmd, None, 20)?;
    let b64: String = out.chars().filter(|c| !c.is_whitespace()).collect();
    if b64.len() < 100 { return Err("capture empty".to_string()); }
    Ok(b64)
}

// Try the usual OpenAI-compatible gateway quota endpoints with the user's
// own key (kept only in local state.json, sent only to the gateway itself).
#[tauri::command]
async fn fetch_api_quota(base: String, key: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_api_quota_impl(base, key))
        .await.map_err(|e| e.to_string())?
}
fn fetch_api_quota_impl(base: String, key: String) -> Result<Vec<String>, String> {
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
        if let Ok(body) = run_out_t(cmd, Some(&cfg), 15) {
            if body.contains('{') { bodies.push(body); }
        }
    }
    if bodies.is_empty() { return Err("no quota endpoint responded".to_string()); }
    Ok(bodies)
}

#[derive(serde::Serialize)]
struct UpdateInfo { version: String, url: String, sha256: String, notes: String, current: String, size: u64 }
const UPDATE_MANIFEST: &str =
    "https://github.com/chencong0915-ops/unified-ai-control/releases/latest/download/latest.json";

#[tauri::command]
async fn check_update() -> Result<Option<UpdateInfo>, String> {
    tauri::async_runtime::spawn_blocking(check_update_impl)
        .await.map_err(|e| e.to_string())?
}
fn manifest_url() -> String {
    // Env override exists for CI virtual update tests (local feed simulating
    // a newer release); production default is the GitHub latest feed.
    std::env::var("UAC_UPDATE_MANIFEST").unwrap_or_else(|_| UPDATE_MANIFEST.to_string())
}
fn parse_manifest(body: &str) -> Result<UpdateInfo, String> {
    let j: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| "update manifest unreadable (repo not public yet?)".to_string())?;
    let get = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (version, url, sha256) = (get("version"), get("url"), get("sha256"));
    if version.is_empty() || url.is_empty() { return Err("update manifest incomplete".to_string()); }
    Ok(UpdateInfo {
        version, url, sha256, notes: get("notes"),
        current: env!("CARGO_PKG_VERSION").to_string(),
        size: j.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}
fn version_newer(candidate: &str, current: &str) -> bool {
    let parse = |v: &str| v.trim_start_matches('v').split('.')
        .map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (a, b) = (parse(candidate), parse(current));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y { return x > y; }
    }
    false
}
fn check_update_impl() -> Result<Option<UpdateInfo>, String> {
    let mut cmd = Command::new("curl");
    cmd.args(["-sL", "--fail", "--max-time", "15", "-A", "ShanshuiDispatch", &manifest_url()]);
    let body = run_out_t(cmd, None, 20)?;
    Ok(Some(parse_manifest(&body)?))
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

// Shared silent updater (v0.4.14 real-machine root cause): NSIS /S alone
// installs to the DEFAULT dir (%LOCALAPPDATA%\<product>), but connor runs
// the app from E:\muse\ShanshuiDispatch-windows -- the update landed on C:
// twice while the relaunched exe stayed the old E: copy, so it "never
// updated". Fix: install into the CURRENT exe dir via /D=<dir> (/D must be
// last and unquoted; ProcessStartInfo.Arguments passes it raw, unlike
// Start-Process -ArgumentList which quotes paths with spaces), verify the
// target exe mtime actually advanced, fall back to the default dir only
// on failure (relaunching THAT exe, never silently the old one), log
// everything to update.log, delete the downloaded installer afterwards.
// ALWAYS relaunches an exe (new on success, fallback/old on failure).
fn spawn_silent_update(installer: &str, ver: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_name = exe.file_name().map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "unified-ai-control.exe".to_string());
    let cur_dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let default_dir = std::env::var("LOCALAPPDATA").map(|d| PathBuf::from(d).join("山水相逢调度台"))
        .unwrap_or_else(|_| cur_dir.clone());
    let (install_dir, fallback_dir, reason) = if writable(&cur_dir) {
        (cur_dir.clone(), default_dir.clone(), String::new())
    } else {
        (default_dir.clone(), PathBuf::new(),
         format!("当前目录不可写,新版装到 {} 并从那里打开", default_dir.display()))
    };
    let target_exe = install_dir.join(&exe_name);
    let data = base_dir().join("data");
    let _ = fs::create_dir_all(&data);
    let log = data.join("update.log");
    let result = data.join("update-result.txt");
    let script = "Start-Sleep -Milliseconds 900; \
        function Mtime($p){ if(Test-Path $p){ (Get-Item $p).LastWriteTimeUtc.Ticks } else { 0 } } \
        function RunSetup($dir){ $psi=[Diagnostics.ProcessStartInfo]::new($env:UAC_SETUP); \
          $psi.Arguments='/S /D='+$dir; $psi.UseShellExecute=$false; \
          $p=[Diagnostics.Process]::Start($psi); $p.WaitForExit(); return $p.ExitCode } \
        function ULog($m){ Add-Content -Path $env:UAC_UPDATE_LOG -Value ((Get-Date -Format s)+' '+$m) } \
        $before=Mtime $env:UAC_EXE; $code=RunSetup $env:UAC_INSTALL_DIR; \
        $ok=(Test-Path $env:UAC_EXE) -and ((Mtime $env:UAC_EXE) -gt $before); \
        ULog ('install v'+$env:UAC_UPDATE_VER+' exit='+$code+' dir='+$env:UAC_INSTALL_DIR+' updated='+$ok); \
        $target=$env:UAC_EXE; \
        if(-not $ok -and $env:UAC_FALLBACK_DIR){ \
          $fb=Join-Path $env:UAC_FALLBACK_DIR $env:UAC_EXE_NAME; $b2=Mtime $fb; \
          $c2=RunSetup $env:UAC_FALLBACK_DIR; \
          $ok2=(Test-Path $fb) -and ((Mtime $fb) -gt $b2); \
          ULog ('fallback exit='+$c2+' dir='+$env:UAC_FALLBACK_DIR+' updated='+$ok2); \
          if($ok2){ $target=$fb; $ok=$true } } \
        Remove-Item $env:UAC_SETUP -Force -ErrorAction SilentlyContinue; \
        Set-Content -Path $env:UAC_UPDATE_RESULT -Encoding utf8 -Value ((if($ok){'OK'}else{'FAIL'})+'|'+$target+'|'+$env:UAC_DIR_REASON); \
        $env:UAC_UPDATE_AUTO='0'; Start-Process $target";
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
        .env("UAC_SETUP", installer)
        .env("UAC_EXE", target_exe.to_string_lossy().to_string())
        .env("UAC_EXE_NAME", &exe_name)
        .env("UAC_INSTALL_DIR", install_dir.to_string_lossy().to_string())
        .env("UAC_FALLBACK_DIR", fallback_dir.to_string_lossy().to_string())
        .env("UAC_DIR_REASON", &reason)
        .env("UAC_UPDATE_LOG", log.to_string_lossy().to_string())
        .env("UAC_UPDATE_RESULT", result.to_string_lossy().to_string())
        .env("UAC_UPDATE_VER", ver);
    hidden(&mut cmd);
    cmd.spawn().map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(600));
    std::process::exit(0);
}
// One-shot update outcome for the relaunched app to surface in the UI
// (FAIL / fallback dir must never look like silent success).
#[tauri::command]
fn last_update_result() -> String {
    let f = base_dir().join("data").join("update-result.txt");
    let out = fs::read_to_string(&f).unwrap_or_default();
    let _ = fs::remove_file(&f);
    out.trim().to_string()
}

#[tauri::command]
async fn install_update(url: String, sha256: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || install_update_impl(url, sha256))
        .await.map_err(|e| e.to_string())?
}
fn install_update_impl(url: String, sha256: String) -> Result<(), String> {
    // Only ever install from this project's own GitHub Release.
    if !url.starts_with("https://github.com/chencong0915-ops/unified-ai-control/releases/download/") {
        return Err("update url not trusted".to_string());
    }
    let want: String = sha256.chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase();
    if want.len() != 64 { return Err("bad sha256".to_string()); }
    let upd_dir = base_dir().join("updates"); let _ = fs::create_dir_all(&upd_dir);
    let dest = upd_dir.join("shanshui-dispatch-update.exe");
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
        cmd.args(["-sL", "--fail", "--max-time", "280", "-A", "ShanshuiDispatch", "-o", &dest_s, cand]);
        if run_out_t(cmd, None, 300).is_ok() { downloaded = true; break; }
    }
    if !downloaded { return Err("update download failed (404/network); download manually from GitHub Releases".to_string()); }
    let mut cmd = Command::new("certutil");
    cmd.args(["-hashfile", &dest_s, "SHA256"]);
    let hashed = run_out_t(cmd, None, 60)?;
    let got: String = hashed.lines().nth(1).unwrap_or("")
        .chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase();
    if got != want { return Err("sha256 mismatch, update aborted".to_string()); }
    spawn_silent_update(&dest_s, "manual")
}


// ---- background auto-update (v0.4.13): check + download in background with
// progress/cancel, prompt only to restart; one click installs silently and
// relaunches; any failure leaves the running old version untouched. ----
#[derive(Clone, serde::Serialize)]
struct UpdateStatus { phase: String, version: String, percent: u64, error: String }
struct UpdateInner {
    phase: String, version: String, percent: u64, error: String,
    installer: String, pid: u32, cancel: bool,
}
static UPDATE: std::sync::OnceLock<Mutex<UpdateInner>> = std::sync::OnceLock::new();
fn update_inner() -> &'static Mutex<UpdateInner> {
    UPDATE.get_or_init(|| Mutex::new(UpdateInner {
        phase: "idle".into(), version: String::new(), percent: 0,
        error: String::new(), installer: String::new(), pid: 0, cancel: false,
    }))
}
fn update_status_now() -> UpdateStatus {
    let u = update_inner().lock().unwrap();
    UpdateStatus { phase: u.phase.clone(), version: u.version.clone(),
                   percent: u.percent, error: u.error.clone() }
}
fn set_update(phase: &str, version: &str, percent: u64, error: &str) {
    let mut u = update_inner().lock().unwrap();
    u.phase = phase.into(); u.version = version.into();
    u.percent = percent; u.error = error.into();
}
fn sha256_of(path: &PathBuf) -> Result<String, String> {
    let mut cmd = Command::new("certutil");
    cmd.args(["-hashfile", &path.to_string_lossy(), "SHA256"]);
    let hashed = run_out_t(cmd, None, 60)?;
    Ok(hashed.lines().nth(1).unwrap_or("")
        .chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_lowercase())
}
fn trusted_update_url(url: &str) -> bool {
    url.starts_with("https://github.com/chencong0915-ops/unified-ai-control/releases/download/")
        // CI virtual test only: a local feed was explicitly configured.
        || (std::env::var("UAC_UPDATE_MANIFEST").is_ok()
            && (url.starts_with("http://127.0.0.1") || url.starts_with("file://")))
}
fn download_update_thread(info: UpdateInfo) {
    let ver = info.version.clone();
    let dir = base_dir().join("updates");
    let _ = fs::create_dir_all(&dir);
    let dest = dir.join(format!("ShanshuiDispatch_{ver}_x64-setup.exe"));
    let want: String = info.sha256.chars().filter(|c| c.is_ascii_hexdigit())
        .collect::<String>().to_lowercase();
    if dest.exists() && want.len() == 64 && sha256_of(&dest).map(|g| g == want).unwrap_or(false) {
        update_inner().lock().unwrap().installer = dest.to_string_lossy().to_string();
        set_update("ready", &ver, 100, "");
        return;
    }
    let part = dir.join(format!("ShanshuiDispatch_{ver}_x64-setup.exe.part"));
    let mut candidates = vec![info.url.clone()];
    if let Some((d, name)) = info.url.rsplit_once('/') {
        let sanitized: String = percent_decode(name).chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect();
        if !sanitized.is_empty() && sanitized != name {
            candidates.push(format!("{d}/{sanitized}"));
        }
    }
    let mut last_err = String::new();
    for cand in &candidates {
        let _ = fs::remove_file(&part);
        let mut cmd = Command::new("curl");
        cmd.args(["-sL", "--fail", "--max-time", "900", "-A", "ShanshuiDispatch",
                  "-o", &part.to_string_lossy(), cand]);
        hidden(&mut cmd);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => { last_err = e.to_string(); continue; }
        };
        { let mut u = update_inner().lock().unwrap(); u.pid = child.id(); u.cancel = false; }
        let t0 = std::time::Instant::now();
        let outcome = loop {
            if update_inner().lock().unwrap().cancel {
                let _ = child.kill();
                break Err("cancelled".to_string());
            }
            match child.try_wait() {
                Ok(Some(st)) => break if st.success() { Ok(()) }
                    else { Err(format!("download failed (curl exit {:?})", st.code())) },
                Ok(None) => {
                    if t0.elapsed().as_secs() > 960 {
                        let _ = child.kill();
                        break Err("download timed out after 16 min".to_string());
                    }
                    if info.size > 0 {
                        let got = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                        let pct = ((got * 100) / info.size).min(99);
                        update_inner().lock().unwrap().percent = pct;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
                Err(e) => break Err(e.to_string()),
            }
        };
        update_inner().lock().unwrap().pid = 0;
        match outcome {
            Ok(()) => { last_err.clear(); break; }
            Err(e) if e == "cancelled" => {
                let _ = fs::remove_file(&part);
                set_update("idle", &ver, 0, "已取消下载,旧版继续可用");
                return;
            }
            Err(e) => last_err = e,
        }
    }
    if !last_err.is_empty() {
        set_update("error", &ver, 0, &format!("下载新版失败:{last_err};旧版继续可用,稍后自动重试"));
        return;
    }
    if want.len() == 64 {
        match sha256_of(&part) {
            Ok(got) if got == want => {}
            _ => {
                let _ = fs::remove_file(&part);
                set_update("error", &ver, 0, "新版安装包校验不通过,已丢弃;旧版继续可用");
                return;
            }
        }
    }
    if fs::rename(&part, &dest).is_err() {
        set_update("error", &ver, 0, "新版安装包保存失败;旧版继续可用");
        return;
    }
    update_inner().lock().unwrap().installer = dest.to_string_lossy().to_string();
    set_update("ready", &ver, 100, "");
}
fn start_update_download_impl() -> Result<UpdateStatus, String> {
    {
        let u = update_inner().lock().unwrap();
        if u.phase == "downloading" || u.phase == "ready" {
            return Ok(UpdateStatus { phase: u.phase.clone(), version: u.version.clone(),
                                     percent: u.percent, error: u.error.clone() });
        }
    }
    let info = check_update_impl()?.ok_or("no update manifest".to_string())?;
    if !version_newer(&info.version, &info.current) {
        set_update("idle", &info.version, 0, "");
        return Ok(update_status_now());
    }
    if !trusted_update_url(&info.url) {
        set_update("error", &info.version, 0, "更新地址不可信,已拒绝;旧版继续可用");
        return Ok(update_status_now());
    }
    set_update("downloading", &info.version, 0, "");
    std::thread::spawn(move || download_update_thread(info));
    Ok(update_status_now())
}
#[tauri::command]
async fn update_status() -> UpdateStatus { update_status_now() }
#[tauri::command]
async fn start_update_download() -> Result<UpdateStatus, String> {
    tauri::async_runtime::spawn_blocking(start_update_download_impl)
        .await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn cancel_update_download() -> UpdateStatus {
    let pid = { let mut u = update_inner().lock().unwrap(); u.cancel = true; u.pid };
    if pid > 0 {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        hidden(&mut cmd);
        let _ = cmd.output();
    }
    update_status_now()
}
fn install_downloaded_update_impl() -> Result<(), String> {
    let (installer, ver) = {
        let u = update_inner().lock().unwrap();
        if u.phase != "ready" || u.installer.is_empty() {
            return Err("新版还没下载完".to_string());
        }
        (u.installer.clone(), u.version.clone())
    };
    spawn_silent_update(&installer, &ver)
}
#[tauri::command]
async fn install_downloaded_update() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(install_downloaded_update_impl)
        .await.map_err(|e| e.to_string())?
}
// C:-copy cleanup (connor 2026-12-25: "清掉,后面都放到e盘下的muse,
// 安装完就自动清除掉"). Timing is the safety: this code only exists in
// v0.4.14+, so it can only run once the E: copy is already the new
// version and running -- never before. Deletes ONLY the exact NSIS
// default dir, only after verifying it holds our exe + uninstaller,
// never the data home (E:\muse\shanshui-dispatch). Guard: current exe
// under E:\muse (connor layout) or UAC_HOME set (CI virtual).
fn append_log(path: &PathBuf, line: &str) {
    use std::io::Write;
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{}", line);
    }
}
fn cleanup_c_copy() {
    let exe = match std::env::current_exe() { Ok(e) => e, Err(_) => return };
    let cur = exe.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let cur_s = cur.to_string_lossy().replace('/', "\\").to_lowercase();
    if !cur_s.starts_with("e:\\muse\\") && std::env::var("UAC_HOME").is_err() { return; }
    let local = match std::env::var("LOCALAPPDATA") { Ok(d) => PathBuf::from(d), Err(_) => return };
    let cdir = local.join("山水相逢调度台");
    if cdir == cur { return; }
    if !cdir.join("unified-ai-control.exe").exists() || !cdir.join("uninstall.exe").exists() { return; }
    let data = base_dir().join("data");
    let _ = fs::create_dir_all(&data);
    let log = data.join("update.log");
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs()).unwrap_or(0);
    match fs::remove_dir_all(&cdir) {
        Ok(()) => { append_log(&log, &format!("{} cleanup C copy removed {}", stamp, cdir.display())); }
        Err(e) => { append_log(&log, &format!("{} cleanup C copy FAILED {}: {}", stamp, cdir.display(), e)); }
    }
}
// CI hooks (env-gated, inert in production): smoke marker + full auto-update
// run so windows-latest can virtually drive install/update paths.
fn ci_hooks() {
    let auto = std::env::var("UAC_UPDATE_AUTO").map(|v| v == "1").unwrap_or(false);
    if auto {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let result = (|| -> Result<String, String> {
                let st = start_update_download_impl()?;
                if st.phase == "idle" { return Ok("no-newer-version".into()); }
                for _ in 0..1200 {
                    let s = update_status_now();
                    match s.phase.as_str() {
                        "ready" => return Ok(format!("ready v{}", s.version)),
                        "error" => return Err(s.error),
                        _ => std::thread::sleep(std::time::Duration::from_millis(500)),
                    }
                }
                Err("update download wait timeout".into())
            })();
            let out = base_dir().join("data").join("update-auto-result.json");
            let _ = fs::create_dir_all(base_dir().join("data"));
            let _ = fs::write(&out, serde_json::json!({
                "ok": result.is_ok(), "detail": result.clone().unwrap_or_else(|e| e),
            }).to_string());
            if result.is_ok() {
                let _ = install_downloaded_update_impl(); // exits process
            }
        });
        return; // relaunched instance (AUTO cleared) runs the smoke hook
    }
    if let Ok(marker) = std::env::var("UAC_SMOKE_FILE") {
        std::thread::spawn(move || {
            let delay: u64 = std::env::var("UAC_SMOKE_DELAY_MS")
                .ok().and_then(|v| v.parse().ok()).unwrap_or(4000);
            std::thread::sleep(std::time::Duration::from_millis(delay));
            let _ = fs::write(&marker, serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "home": base_dir().to_string_lossy(),
                "exe": std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
            }).to_string());
            std::process::exit(0);
        });
    }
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
async fn vault_set(label: String, secret: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_set_impl(label, secret))
        .await.map_err(|e| e.to_string())?
}
fn vault_set_impl(label: String, secret: String) -> Result<(), String> {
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
async fn vault_get(label: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || vault_get_impl(label))
        .await.map_err(|e| e.to_string())?
}
fn vault_get_impl(label: String) -> Result<String, String> {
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
async fn backup_archive() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(backup_archive_impl)
        .await.map_err(|e| e.to_string())?
}
fn backup_archive_impl() -> Result<String, String> {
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
    run_out_t(cmd, None, 600)?;
    let bytes = fs::read(&zip).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&zip);
    if bytes.len() > 200 * 1024 * 1024 { return Err("backup too large (>200MB), clear caches first".to_string()); }
    Ok(b64_encode(&bytes))
}
#[tauri::command]
async fn restore_archive(b64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || restore_archive_impl(b64))
        .await.map_err(|e| e.to_string())?
}
fn restore_archive_impl(b64: String) -> Result<(), String> {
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
    run_out_t(cmd, None, 600)?;
    Ok(())
}


// ---- local Windows apps (v0.4.13) ----
// WorkBuddy / 豆包 desktop etc. are native Windows apps, not web pages.
// A local account launches the app or brings its window to front;
// dispatch copies the handoff and opens the app, the user pastes and
// confirms send (semi-automatic, labelled as such in the UI).
// No window embedding (SetParent), no injection, no cookie reading,
// no login-state moving. Detection is read-only: Start-menu shortcuts,
// uninstall registry, common install folders. Every command is async
// + spawn_blocking + hard timeout, same anti-freeze rule as v0.4.12:
// nothing here may ever run on the main thread.
#[derive(serde::Serialize)]
struct LocalApp { name: String, path: String, source: String }
#[derive(serde::Serialize)]
struct LocalOpenResult { action: String, running: bool }
#[derive(serde::Serialize)]
struct LocalStatus { running: bool, known: bool }

fn powershell_out(script: &str, envs: &[(&str, &str)], secs: u64) -> Result<String, String> {
    let full = format!(
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; {}",
        script);
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &full]);
    for (k, v) in envs { cmd.env(k, v); }
    run_out_t(cmd, None, secs)
}
fn valid_local_path(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path.trim());
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !p.is_absolute() || (ext != "exe" && ext != "lnk") {
        return Err("本地应用路径必须是 .exe 或 .lnk 的完整路径".to_string());
    }
    if !p.exists() {
        return Err(format!("找不到这个应用文件(可能已移动/卸载): {}", path.trim()));
    }
    Ok(p)
}

#[tauri::command]
async fn detect_local_apps(keywords: Vec<String>) -> Result<Vec<LocalApp>, String> {
    tauri::async_runtime::spawn_blocking(move || detect_local_apps_impl(keywords))
        .await.map_err(|e| e.to_string())?
}
fn detect_local_apps_impl(keywords: Vec<String>) -> Result<Vec<LocalApp>, String> {
    let kws: Vec<String> = keywords.iter()
        .map(|k| k.trim().replace('|', "").chars().take(40).collect::<String>())
        .filter(|k| !k.is_empty()).take(8).collect();
    if kws.is_empty() { return Err("no keywords".to_string()); }
    // Read-only scan. Paths/names go through env vars, never string-built
    // into the script, so Chinese paths and quotes cannot break/inject.
    let script = r#"
$ErrorActionPreference='SilentlyContinue'
$kws = $env:UAC_LOCAL_KEYWORDS -split '\|' | Where-Object { $_ }
function Hit($s){ if(-not $s){return $false}; foreach($k in $kws){ if($s.ToLower().Contains($k.ToLower())){return $true} }; return $false }
$seen=@{}; $out=@()
function Add-App($name,$path,$source){
  if(-not $path){return}
  $path=([string]$path).Trim().Trim('"')
  if($path -notmatch '\.(exe|lnk)$'){return}
  if(-not (Test-Path -LiteralPath $path)){return}
  $key=$path.ToLower(); if($seen.ContainsKey($key)){return}; $seen[$key]=$true
  $script:out += [pscustomobject]@{name=([string]$name);path=$path;source=$source}
}
# 1) Start-menu shortcuts (per-user + all-users), resolve .lnk target
$ws = New-Object -ComObject WScript.Shell
foreach($root in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs","$env:ProgramData\Microsoft\Windows\Start Menu\Programs")){
  if(-not (Test-Path $root)){continue}
  Get-ChildItem -LiteralPath $root -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try{ $t=$ws.CreateShortcut($_.FullName).TargetPath }catch{ $t='' }
    if((Hit $_.BaseName) -or (Hit $t)){ Add-App $_.BaseName $t '开始菜单' }
  }
}
# 2) Uninstall registry (read-only)
foreach($rk in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')){
  Get-ItemProperty $rk -ErrorAction SilentlyContinue | ForEach-Object {
    if(-not (Hit $_.DisplayName)){return}
    $icon=([string]$_.DisplayIcon) -replace ',\d+$',''
    if($icon -match '\.exe$'){ Add-App $_.DisplayName $icon '已安装程序' }
    elseif($_.InstallLocation -and (Test-Path $_.InstallLocation)){
      Get-ChildItem -LiteralPath $_.InstallLocation -Filter *.exe -ErrorAction SilentlyContinue |
        Where-Object { (Hit $_.BaseName) -and ($_.BaseName -notmatch 'unins') } |
        ForEach-Object { Add-App $_.BaseName $_.FullName '已安装程序' }
    }
  }
}
# 3) Common install folders: only keyword-matching subfolders, shallow
foreach($root in @("$env:LOCALAPPDATA\Programs","$env:ProgramFiles","${env:ProgramFiles(x86)}","$env:LOCALAPPDATA")){
  if(-not $root -or -not (Test-Path $root)){continue}
  Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
    Where-Object { Hit $_.Name } | ForEach-Object {
      Get-ChildItem -LiteralPath $_.FullName -Recurse -Depth 2 -Filter *.exe -ErrorAction SilentlyContinue |
        Where-Object { (Hit $_.BaseName) -and ($_.BaseName -notmatch 'unins|setup|update') } |
        ForEach-Object { Add-App $_.BaseName $_.FullName '常见安装目录' }
    }
}
foreach($a in $out){ $a | ConvertTo-Json -Compress }
"#;
    let out = powershell_out(script, &[("UAC_LOCAL_KEYWORDS", &kws.join("|"))], 25)?;
    let mut apps = Vec::new();
    for line in out.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) {
            let (name, path, source) = (
                v["name"].as_str().unwrap_or("").to_string(),
                v["path"].as_str().unwrap_or("").to_string(),
                v["source"].as_str().unwrap_or("").to_string());
            if valid_local_path(&path).is_ok() { apps.push(LocalApp { name, path, source }); }
        }
    }
    Ok(apps)
}

#[tauri::command]
async fn pick_local_app() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(pick_local_app_impl)
        .await.map_err(|e| e.to_string())?
}
fn pick_local_app_impl() -> Result<Option<String>, String> {
    // Native file picker: the user selects the exe/shortcut once; the
    // path is saved on the account. Generous timeout (human picking),
    // still bounded and off the main thread.
    let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = '选择本地应用 (exe 或快捷方式)'
$d.Filter = '应用 (*.exe;*.lnk)|*.exe;*.lnk|所有文件 (*.*)|*.*'
$d.InitialDirectory = [Environment]::GetFolderPath('Desktop')
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false
$owner.WindowState = 'Minimized'; $owner.Show(); $owner.Hide()
if($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK){ $d.FileName }
$owner.Dispose()
"#;
    let out = powershell_out(script, &[], 300)?;
    let picked = out.trim().lines().last().unwrap_or("").trim().to_string();
    if picked.is_empty() { return Ok(None); }
    valid_local_path(&picked)?;
    Ok(Some(picked))
}

#[tauri::command]
async fn open_local_app(path: String) -> Result<LocalOpenResult, String> {
    tauri::async_runtime::spawn_blocking(move || open_local_app_impl(path))
        .await.map_err(|e| e.to_string())?
}
fn open_local_app_impl(path: String) -> Result<LocalOpenResult, String> {
    let p = valid_local_path(&path)?;
    let script = r#"
$ErrorActionPreference='Stop'
$path = $env:UAC_LOCAL_PATH
$target = $path
if($path -match '\.lnk$'){
  try{ $t=(New-Object -ComObject WScript.Shell).CreateShortcut($path).TargetPath
       if($t){ $target=$t } }catch{}
}
$procName = [IO.Path]::GetFileNameWithoutExtension($target)
$procs = @(Get-Process -Name $procName -ErrorAction SilentlyContinue)
if($procs.Count -gt 0){
  $ws = New-Object -ComObject WScript.Shell
  foreach($pr in $procs){
    if($pr.MainWindowHandle -ne 0 -and $ws.AppActivate($pr.Id)){
      [pscustomobject]@{action='focused';running=$true} | ConvertTo-Json -Compress; return
    }
  }
  # Running but no activatable window (tray/minimized): launching again
  # lets single-instance apps surface themselves.
  Start-Process -FilePath $path
  [pscustomobject]@{action='launched-existing';running=$true} | ConvertTo-Json -Compress; return
}
$dir = Split-Path -Parent $target
if($dir -and (Test-Path $dir)){ Start-Process -FilePath $path -WorkingDirectory $dir }
else { Start-Process -FilePath $path }
[pscustomobject]@{action='launched';running=$false} | ConvertTo-Json -Compress
"#;
    let out = powershell_out(script,
        &[("UAC_LOCAL_PATH", &p.to_string_lossy())], 20)?;
    let line = out.trim().lines().last().unwrap_or("");
    let v: serde_json::Value = serde_json::from_str(line)
        .map_err(|_| format!("启动本地应用无回执: {}", out.trim().chars().take(200).collect::<String>()))?;
    Ok(LocalOpenResult {
        action: v["action"].as_str().unwrap_or("launched").to_string(),
        running: v["running"].as_bool().unwrap_or(false),
    })
}

#[tauri::command]
async fn local_app_status(path: String) -> Result<LocalStatus, String> {
    tauri::async_runtime::spawn_blocking(move || local_app_status_impl(path))
        .await.map_err(|e| e.to_string())?
}
fn local_app_status_impl(path: String) -> Result<LocalStatus, String> {
    // Unknown is a first-class answer: no path / missing file / probe
    // failure all report known=false, never a guessed "not running".
    if valid_local_path(&path).is_err() {
        return Ok(LocalStatus { running: false, known: false });
    }
    let script = r#"
$path = $env:UAC_LOCAL_PATH; $target = $path
if($path -match '\.lnk$'){
  try{ $t=(New-Object -ComObject WScript.Shell).CreateShortcut($path).TargetPath
       if($t){ $target=$t } }catch{}
}
$procName = [IO.Path]::GetFileNameWithoutExtension($target)
$running = [bool](Get-Process -Name $procName -ErrorAction SilentlyContinue)
[pscustomobject]@{running=$running;known=$true} | ConvertTo-Json -Compress
"#;
    match powershell_out(script, &[("UAC_LOCAL_PATH", path.trim())], 10) {
        Ok(out) => {
            let line = out.trim().lines().last().unwrap_or("");
            match serde_json::from_str::<serde_json::Value>(line) {
                Ok(v) => Ok(LocalStatus {
                    running: v["running"].as_bool().unwrap_or(false),
                    known: v["known"].as_bool().unwrap_or(false),
                }),
                Err(_) => Ok(LocalStatus { running: false, known: false }),
            }
        }
        Err(_) => Ok(LocalStatus { running: false, known: false }),
    }
}

fn main() {
    migrate_legacy();
    cleanup_c_copy();
    ci_hooks();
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
            open_quota_view,
            capture_quota_view,
            capture_region,
            fetch_api_quota,
            check_update,
            install_update,
            update_status,
            start_update_download,
            cancel_update_download,
            install_downloaded_update,
            last_update_result,
            vault_set,
            vault_list,
            vault_get,
            vault_delete,
            backup_archive,
            restore_archive,
            detect_local_apps,
            pick_local_app,
            open_local_app,
            local_app_status
        ])
        .run(tauri::generate_context!())
        .expect("error while running unified-ai-control");
}

#[cfg(test)]
mod tests {
    use super::*;

    // CI log download needs admin rights we do not have; surface test
    // diagnostics as workflow annotations + step summary instead.
    fn diag(msg: &str) {
        println!("::error::UAC-TEST {msg}");
        if let Ok(p) = std::env::var("GITHUB_STEP_SUMMARY") {
            use std::io::Write as _;
            if let Ok(mut f) = fs::OpenOptions::new().append(true).open(p) {
                let _ = writeln!(f, "UAC-TEST {msg}");
            }
        }
    }
    fn check(cond: bool, msg: String) {
        if !cond { diag(&msg); panic!("{msg}"); }
    }

    #[test]
    fn version_compare() {
        assert!(version_newer("0.4.14", "0.4.13"));
        assert!(version_newer("v1.0.0", "0.9.9"));
        assert!(!version_newer("0.4.13", "0.4.13"));
        assert!(!version_newer("0.4.12", "0.4.13"));
    }
    #[test]
    fn manifest_parse() {
        let info = parse_manifest(
            r#"{"version":"0.4.14","url":"https://x/y.exe","sha256":"abc","size":123}"#)
            .unwrap();
        assert_eq!(info.version, "0.4.14");
        assert_eq!(info.size, 123);
        assert!(parse_manifest("{}").is_err());
    }
    #[test]
    fn local_path_validation() {
        // cmd.exe exists on every Windows incl. Server runners;
        // notepad.exe is a Store stub / may be absent there.
        check(valid_local_path(r"C:\Windows\System32\cmd.exe").is_ok(),
              "cmd.exe should validate".into());
        assert!(valid_local_path("relative.exe").is_err());
        assert!(valid_local_path(r"C:\nope\missing.exe").is_err());
        assert!(valid_local_path(r"C:\Windows\System32\drivers\etc\hosts").is_err());
    }
    // Slow update feed must time out with an error, never hang forever.
    #[test]
    fn slow_manifest_times_out() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((_s, _)) = listener.accept() {
                std::thread::sleep(std::time::Duration::from_secs(30));
            }
        });
        std::env::set_var("UAC_UPDATE_MANIFEST",
                          format!("http://127.0.0.1:{port}/latest.json"));
        let t0 = std::time::Instant::now();
        let r = check_update_impl();
        std::env::remove_var("UAC_UPDATE_MANIFEST");
        check(r.is_err(), format!("slow feed should error, got ok after {:?}", t0.elapsed()));
        check(t0.elapsed().as_secs() < 28, format!("slow feed took {:?}", t0.elapsed()));
    }
    // Fake local app: copy a long-running exe to a unique name + Start
    // Menu shortcut, then detect -> open -> status -> open again -> kill.
    // notepad.exe is a Store stub on modern Windows (renamed copy exits
    // immediately), so use powershell.exe / cmd.exe copies, which stay up.
    #[test]
    #[cfg(windows)]
    fn local_app_detect_open_status() {
        // cmd.exe copy stays resident; a renamed powershell.exe exits
        // on its own and races the foreground check (CI #36 flake).
        let src = [r"C:\Windows\System32\cmd.exe",
                   r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"]
            .iter().map(PathBuf::from).find(|p| p.exists());
        let src = match src { Some(s) => s, None => { diag("no fake-app source exe"); return; } };
        let dir = std::env::temp_dir().join("uac-fakewb");
        let _ = fs::create_dir_all(&dir);
        let fake = dir.join("UacFakeWb.exe");
        let _ = fs::remove_file(&fake);
        fs::copy(&src, &fake).unwrap();
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        let lnk = PathBuf::from(&appdata)
            .join(r"Microsoft\Windows\Start Menu\Programs\UacFakeWb.lnk");
        let script = format!(
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{}');\
             $s.TargetPath='{}';$s.Save()",
            lnk.to_string_lossy(), fake.to_string_lossy());
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        let _ = run_out_t(cmd, None, 20);
        let found = detect_local_apps_impl(vec!["uacfakewb".to_string()])
            .unwrap_or_else(|e| { diag(&format!("detect error: {e}")); panic!("detect: {e}") });
        check(found.iter().any(|a| a.path.to_lowercase()
                .ends_with("uacfakewb.exe")),
            format!("fake app not detected: {:?}", found.iter().map(|a| &a.path).collect::<Vec<_>>()));
        let path = fake.to_string_lossy().to_string();
        let opened = open_local_app_impl(path.clone())
            .unwrap_or_else(|e| { diag(&format!("open error: {e}")); panic!("open: {e}") });
        check(opened.running || opened.action == "launched",
              format!("open result action={} running={}", opened.action, opened.running));
        // Poll: renamed powershell/cmd needs a moment to appear.
        let mut st = local_app_status_impl(path.clone()).expect("status probe");
        for _ in 0..20 {
            if st.known && st.running { break; }
            std::thread::sleep(std::time::Duration::from_millis(500));
            st = local_app_status_impl(path.clone()).expect("status probe");
        }
        check(st.known && st.running,
              format!("fake app should be running known={} running={}", st.known, st.running));
        let mut again = open_local_app_impl(path.clone())
            .unwrap_or_else(|e| { diag(&format!("re-open error: {e}")); panic!("re-open: {e}") });
        for _ in 0..5 {
            if again.running { break; }
            std::thread::sleep(std::time::Duration::from_millis(800));
            again = open_local_app_impl(path.clone())
                .unwrap_or_else(|e| { diag(&format!("re-open error: {e}")); panic!("re-open: {e}") });
        }
        check(again.running,
              format!("already-running app should foreground action={}", again.action));
        let mut kill = Command::new("taskkill");
        kill.args(["/IM", "UacFakeWb.exe", "/F"]);
        let _ = kill.output();
        let _ = fs::remove_file(&lnk);
    }
}
