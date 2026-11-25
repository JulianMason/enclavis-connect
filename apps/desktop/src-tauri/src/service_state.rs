use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use tauri::AppHandle;

const DIAGNOSIS_LIMIT: Duration = Duration::from_secs(8);
const DIAGNOSIS_BYTES: u64 = 4 * 1024;

/// Why the window cannot reach the service. The packaged service reads launchd, its socket
/// and its logs; a missing service file means the app itself is damaged.
#[tauri::command]
pub async fn connect_service_state(app: AppHandle) -> Result<serde_json::Value, String> {
    let sidecar = super::sidecar_path(&app)?;
    if !sidecar.exists() { return Ok(serde_json::json!({ "schema": "ConnectServiceDiagnosisV1", "cause": "app_damaged" })); }
    let mut command = Command::new(&sidecar);
    command
        .args(["lifecycle", "diagnose"])
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_DATA_DIR", super::data_dir()?)
        .env("ENCLAVIS_CONNECT_SOCKET", super::socket_path()?)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| format!("service diagnosis could not start: {error}"))?;
    let deadline = Instant::now() + DIAGNOSIS_LIMIT;
    loop {
        match child.try_wait().map_err(|error| error.to_string())? {
            Some(_) => break,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("service diagnosis took too long".to_string());
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    let mut said = String::new();
    child.stdout.take().ok_or_else(|| "service diagnosis gave no answer".to_string())?.take(DIAGNOSIS_BYTES).read_to_string(&mut said).map_err(|error| error.to_string())?;
    let value: serde_json::Value = serde_json::from_str(said.trim()).map_err(|_| "service diagnosis gave an invalid answer".to_string())?;
    if value.get("schema").and_then(serde_json::Value::as_str) != Some("ConnectServiceDiagnosisV1") || !value.get("cause").is_some_and(serde_json::Value::is_string) {
        return Err("service diagnosis gave an invalid answer".to_string());
    }
    Ok(value)
}

/// Opens the service error log in Console.
#[tauri::command]
pub fn connect_open_log() -> Result<(), String> {
    let log = super::data_dir()?.join("connectd.error.log");
    if !log.exists() { return Err("Connect has not written a log on this Mac yet.".to_string()); }
    let status = Command::new("/usr/bin/open").arg("-a").arg("Console").arg(&log).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map_err(|_| "Console could not open the log.".to_string())?;
    if status.success() { Ok(()) } else { Err("Console could not open the log.".to_string()) }
}

/// Quits this window and opens it again.
#[tauri::command]
pub fn connect_relaunch(app: AppHandle) {
    // The new window must not find this one still holding the single window lock and quit.
    #[cfg(desktop)]
    tauri_plugin_single_instance::destroy(&app);
    app.restart();
}

/// Quits Connect's window. The service keeps running.
#[tauri::command]
pub fn connect_quit(app: AppHandle) {
    app.exit(0);
}
