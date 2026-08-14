use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Command;
use tauri::AppHandle;

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "HOME is required".to_string())
}

fn data_dir() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("ENCLAVIS_CONNECT_DATA_DIR") { return Ok(PathBuf::from(value)); }
    Ok(home()?.join("Library/Application Support/Enclavis Connect"))
}

fn socket_path() -> Result<PathBuf, String> {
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
fn connect_install(app: AppHandle) -> Result<(), String> { invoke_sidecar(&app, &["install"]) }

#[tauri::command]
fn connect_start(app: AppHandle) -> Result<(), String> { invoke_sidecar(&app, &["start"]) }

#[tauri::command]
fn connect_stop(app: AppHandle) -> Result<(), String> { invoke_sidecar(&app, &["stop"]) }

#[tauri::command]
fn connect_uninstall(app: AppHandle, remove_state: bool) -> Result<(), String> {
    invoke_sidecar(&app, &["uninstall", if remove_state { "--remove" } else { "--preserve" }])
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                invoke_sidecar(&app.handle(), &["install"]).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![connect_install, connect_start, connect_stop, connect_uninstall, connect_status])
        .run(tauri::generate_context!())
        .expect("error while running Enclavis Connect Desktop");
}
