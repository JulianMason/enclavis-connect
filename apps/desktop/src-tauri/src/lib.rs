use std::fs::{create_dir_all, remove_dir_all, remove_file, set_permissions, write, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

const LAUNCH_AGENT_LABEL: &str = "com.enclavis.connect.connectd";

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

fn launch_agent_path() -> Result<PathBuf, String> { Ok(home()?.join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist"))) }

fn launch_domain() -> Result<String, String> {
    let output = Command::new("id").arg("-u").output().map_err(|error| error.to_string())?;
    if !output.status.success() { return Err("could not determine current user id".to_string()); }
    Ok(format!("gui/{}", String::from_utf8_lossy(&output.stdout).trim()))
}

fn sidecar_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().resource_dir().map(|path| path.join("resources/connectd-macos-arm64")).map_err(|error| error.to_string())
}

fn plist_for(sidecar: &Path, data: &Path) -> String {
    let escape = |value: &Path| value.display().to_string().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;");
    let socket = escape(&data.join("connectd.sock"));
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Label</key><string>{LAUNCH_AGENT_LABEL}</string><key>ProgramArguments</key><array><string>{}</string></array><key>EnvironmentVariables</key><dict><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>{}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>{}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Interactive</string><key>StandardOutPath</key><string>{}</string><key>StandardErrorPath</key><string>{}</string></dict></plist>", escape(sidecar), escape(data), socket, escape(&data.join("connectd.log")), escape(&data.join("connectd.error.log")))
}

fn launchctl(args: &[&str], allow_failure: bool) -> Result<(), String> {
    let result = Command::new("launchctl").args(args).status().map_err(|error| error.to_string())?;
    if !result.success() && !allow_failure { return Err(format!("launchctl {:?} failed", args)); }
    Ok(())
}

fn install_launch_agent(app: &AppHandle) -> Result<(), String> {
    let sidecar = sidecar_path(app)?;
    if !sidecar.exists() { return Err(format!("packaged connectd sidecar is missing at {}", sidecar.display())); }
    set_permissions(&sidecar, Permissions::from_mode(0o755)).map_err(|error| error.to_string())?;
    let data = data_dir()?;
    create_dir_all(&data).map_err(|error| error.to_string())?;
    let path = launch_agent_path()?;
    if let Some(parent) = path.parent() { create_dir_all(parent).map_err(|error| error.to_string())?; }
    write(&path, plist_for(&sidecar, &data)).map_err(|error| error.to_string())?;
    launchctl(&["print", &format!("{}/{}", launch_domain()?, LAUNCH_AGENT_LABEL)], true)?;
    launchctl(&["bootstrap", &launch_domain()?, path.to_str().ok_or_else(|| "invalid LaunchAgent path".to_string())?], true)
}

fn start_launch_agent(app: &AppHandle) -> Result<(), String> {
    install_launch_agent(app)?;
    launchctl(&["kickstart", "-k", &format!("{}/{}", launch_domain()?, LAUNCH_AGENT_LABEL)], false)
}

fn stop_launch_agent() -> Result<(), String> {
    launchctl(&["bootout", &format!("{}/{}", launch_domain()?, LAUNCH_AGENT_LABEL)], true)
}

#[tauri::command]
fn connect_install(app: AppHandle) -> Result<(), String> { install_launch_agent(&app) }

#[tauri::command]
fn connect_start(app: AppHandle) -> Result<(), String> { start_launch_agent(&app) }

#[tauri::command]
fn connect_stop() -> Result<(), String> { stop_launch_agent() }

#[tauri::command]
fn connect_uninstall(remove_state: bool) -> Result<(), String> {
    stop_launch_agent()?;
    let plist = launch_agent_path()?;
    if plist.exists() { remove_file(plist).map_err(|error| error.to_string())?; }
    let data = data_dir()?;
    if remove_state && data.exists() { remove_dir_all(data).map_err(|error| error.to_string())?; }
    Ok(())
}

#[tauri::command]
fn connect_status() -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    stream.write_all(b"GET /v1/control/status HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n").map_err(|error| error.to_string())?;
    let mut response = String::new();
    stream.read_to_string(&mut response).map_err(|error| error.to_string())?;
    let body = response.split("\r\n\r\n").nth(1).ok_or_else(|| "invalid connectd response".to_string())?;
    serde_json::from_str(body).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                install_launch_agent(&app.handle()).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![connect_install, connect_start, connect_stop, connect_uninstall, connect_status])
        .run(tauri::generate_context!())
        .expect("error while running Enclavis Connect Desktop");
}
