#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Unified AI Control - Tauri 2 shell.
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
    dir
}
fn data_file() -> PathBuf {
    let d = base_dir().join("data");
    let _ = fs::create_dir_all(&d);
    d.join("state.json")
}
fn label(id: &str) -> String {
    format!("acct-{}", id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>())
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
    let profile = base_dir().join("profiles").join(&id);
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
    fs::write(inbox.join(format!("{}.json", id)), body.to_string()).map_err(|e| e.to_string())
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
            dispatch_codex
        ])
        .run(tauri::generate_context!())
        .expect("error while running unified-ai-control");
}
