use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

include!(concat!(env!("OUT_DIR"), "/lifecycle_actions.rs"));

static C0_OBSERVATION_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_LIFECYCLE_ACTION: OnceLock<String> = OnceLock::new();
static C0_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static C0_SOCKET_PATH: OnceLock<PathBuf> = OnceLock::new();

fn c0_argument(prefix: &str) -> Option<String> {
    std::env::args().find_map(|argument| argument.strip_prefix(prefix).map(String::from))
}

fn configure_c0_arguments() {
    if let Some(path) = c0_argument("--c0-observation-path=") { let _ = C0_OBSERVATION_PATH.set(PathBuf::from(path)); }
    if let Some(action) = c0_argument("--c0-lifecycle=") { let _ = C0_LIFECYCLE_ACTION.set(action); }
    if let Some(path) = c0_argument("--c0-data-dir=") { let _ = C0_DATA_DIR.set(PathBuf::from(path)); }
    if let Some(path) = c0_argument("--c0-socket=") { let _ = C0_SOCKET_PATH.set(PathBuf::from(path)); }
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "HOME is required".to_string())
}

fn data_dir() -> Result<PathBuf, String> {
    if let Some(value) = C0_DATA_DIR.get() { return Ok(value.clone()); }
    if let Some(value) = std::env::var_os("ENCLAVIS_CONNECT_DATA_DIR") { return Ok(PathBuf::from(value)); }
    Ok(home()?.join("Library/Application Support/Enclavis Connect"))
}

fn socket_path() -> Result<PathBuf, String> {
    if let Some(value) = C0_SOCKET_PATH.get() { return Ok(value.clone()); }
    if let Some(value) = std::env::var_os("ENCLAVIS_CONNECT_SOCKET") { return Ok(PathBuf::from(value)); }
    Ok(data_dir()?.join("connectd.sock"))
}

fn sidecar_path(app: &AppHandle) -> Result<PathBuf, String> {
    let _ = app;
    std::env::current_exe().map_err(|error| error.to_string()).and_then(|path| path.parent().map(|parent| parent.join("connectd")).ok_or_else(|| "Desktop executable has no parent directory".to_string()))
}

fn invoke_sidecar(app: &AppHandle, args: &[&str]) -> Result<(), String> {
    let sidecar = sidecar_path(app)?;
    if !sidecar.exists() { return Err(format!("packaged connectd sidecar is missing at {}", sidecar.display())); }
    let status = Command::new(&sidecar)
        .args(["lifecycle"])
        .args(args)
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_DATA_DIR", data_dir()?)
        .env("ENCLAVIS_CONNECT_SOCKET", socket_path()?)
        .status()
        .map_err(|error| error.to_string())?;
    if !status.success() { return Err(format!("connectd lifecycle {:?} failed with {}", args, status)); }
    Ok(())
}

#[tauri::command]
fn connect_lifecycle(app: AppHandle, action: String) -> Result<(), String> {
    if action == "install" || action == "start" { return invoke_sidecar(&app, &[action.as_str()]); }
    let args = lifecycle_args(&action).ok_or_else(|| "unsupported Connect lifecycle action".to_string())?;
    invoke_sidecar(&app, args)
}

#[tauri::command]
fn connect_status() -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    let timeout = std::time::Duration::from_secs(2);
    stream.set_write_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.write_all(b"GET /v1/control/status HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n").map_err(|error| error.to_string())?;
    let mut response = Vec::with_capacity(4096);
    let mut limited = stream.take(1_048_577);
    limited.read_to_end(&mut response).map_err(|error| error.to_string())?;
    if response.len() > 1_048_576 { return Err("connectd status response exceeded 1 MiB".to_string()); }
    let response = String::from_utf8(response).map_err(|error| error.to_string())?;
    let body = response.split("\r\n\r\n").nth(1).ok_or_else(|| "invalid connectd response".to_string())?;
    serde_json::from_str(body).map_err(|error| error.to_string())
}

#[tauri::command]
fn set_window_title(app: AppHandle, title: String) -> Result<(), String> {
    if title.len() > 128 || !title.starts_with("Enclavis Connect") { return Err("invalid Connect window title".to_string()); }
    if let Some(path) = C0_OBSERVATION_PATH.get() {
        let payload = serde_json::json!({ "schema": "C0RenderedTitleV1", "title": title });
        std::fs::write(path, serde_json::to_vec(&payload).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    }
    app.get_webview_window("main").ok_or_else(|| "Connect window is unavailable".to_string())?.set_title(&title).map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_c0_arguments();
    tauri::Builder::default()
        .setup(|app| {
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                invoke_sidecar(&app.handle(), &["install"]).map_err(std::io::Error::other)?;
            }
            if let Some(action) = C0_LIFECYCLE_ACTION.get() {
                let args = lifecycle_args(action).ok_or_else(|| std::io::Error::other("unsupported C0 lifecycle action"))?;
                invoke_sidecar(&app.handle(), args).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![connect_lifecycle, connect_status, set_window_title])
        .run(tauri::generate_context!())
        .expect("error while running Enclavis Connect Desktop");
}
