use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Mutex, PoisonError, TryLockError};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use tauri::{AppHandle, Manager};

const DIAGNOSIS_LIMIT: Duration = Duration::from_secs(8);
const RESET_LIMIT: Duration = Duration::from_secs(30);
const ANSWER_BYTES: u64 = 16 * 1024;
/// One start, stop or restart at a time, whoever asked: the window or the launch.
static TURN: Mutex<()> = Mutex::new(());

/// Where a lifecycle change leaves the service. Every value the window can be sent is here.
#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Terminal { Stopped, Ready, Settling }

/// Where a lifecycle change is, as the window hears it.
#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase { Begun, Settled }

/// Tells the window a lifecycle change began or settled, so it holds what it shows meanwhile.
fn tell(app: &AppHandle, action: &str, phase: Phase) {
    let detail = serde_json::json!({ "action": action, "phase": phase });
    if let Some(view) = app.get_webview_window("main") {
        let _ = view.eval(format!("window.dispatchEvent(new CustomEvent('connect-lifecycle', {{ detail: {detail} }}))"));
    }
}

/// Runs one lifecycle change to its end on the calling thread. Never call it on the main thread.
pub(crate) fn run_lifecycle(app: &AppHandle, action: &str) -> Result<(), String> {
    let _turn = TURN.lock().unwrap_or_else(PoisonError::into_inner);
    change(app, action, None)
}

/// Restarts a service that runs but does not answer, through the same restart as the window's. A start, stop or
/// restart already under way owns the service, so the watch leaves it be.
/// Why it restarted, how it ended and how long it took go to the app's log, since stderr is lost from Finder.
pub(crate) fn restart_silent_service(app: &AppHandle, why: &str) {
    let _turn = match TURN.try_lock() { Ok(turn) => turn, Err(TryLockError::Poisoned(turn)) => turn.into_inner(), Err(TryLockError::WouldBlock) => return };
    app_log(&format!("Connect ran but did not answer for {} s, so it restarts: {why}", super::health_watch::SILENT_LIMIT.as_secs()));
    let began = Instant::now();
    let ended = if change(app, "restart", None).is_ok() { "finished" } else { "failed" };
    app_log(&format!("The restart after silence {ended} in {:.1} s", began.elapsed().as_secs_f64()));
}

fn change(app: &AppHandle, action: &str, version: Option<&str>) -> Result<(), String> {
    if action == "rollback" && version.is_none() { return Err("Review the saved version in Settings before switching.".to_string()); }
    let mut args = super::lifecycle_args(action).ok_or_else(|| "unsupported Connect lifecycle action".to_string())?.to_vec();
    if let Some(expected) = version { args.push(expected); }
    tell(app, action, Phase::Begun);
    let result = super::invoke_sidecar(app, &args);
    tell(app, action, Phase::Settled);
    if let Err(error) = &result { log_failure(action, error); }
    result
}

/// Why a lifecycle change failed, in the app's own log in the data folder: a start from Finder or at login loses stderr.
/// One line, with the data folder's path left out.
fn log_failure(action: &str, error: &str) {
    let Ok(data) = super::data_dir() else { return };
    let why: String = error.lines().next().unwrap_or_default().replace(&data.display().to_string(), "the data folder").chars().take(400).collect();
    app_log(&format!("{action} failed: {why}"));
}

fn app_log(line: &str) { crate::notify::log_to(if crate::companion::on() { "companion.log" } else { "notify.log" }, line); }

/// A lifecycle change from the window. It runs off the main thread, so the window keeps drawing.
#[tauri::command]
pub async fn connect_lifecycle(app: AppHandle, action: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || run_lifecycle(&app, &action)).await.map_err(|_| "Connect stopped before it answered.".to_string())?
}

/// The product.lifecycle answer: where the change left the service, and why when it failed.
pub(crate) fn lifecycle_reply(app: &AppHandle, action: &str, version: Option<&str>) -> Result<serde_json::Value, String> {
    if super::lifecycle_args(action).is_none() { return Err("unsupported Connect lifecycle action".to_string()); }
    let changed = {
        let _turn = TURN.lock().unwrap_or_else(PoisonError::into_inner);
        change(app, action, version)
    };
    if changed.is_ok() {
        let terminal = match action { "stop" => Terminal::Stopped, "start" | "restart" | "rollback" => Terminal::Ready, _ => Terminal::Settling };
        return Ok(serde_json::json!({ "schema": "LifecycleAcceptedV1", "action": action, "terminal": terminal }));
    }
    let status_body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "product.status", "operation": "query", "input": {} }).to_string();
    let running = super::control_post_request("/v1/control/action", &status_body)
        .and_then(|request| super::control_request_within(&request, Duration::from_secs(2)))
        .is_ok();
    let terminal = if running { Terminal::Ready } else { Terminal::Stopped };
    let reason = format!("{}_failed", action.split('-').next().unwrap_or(action));
    Ok(serde_json::json!({ "schema": "LifecycleAcceptedV1", "action": action, "terminal": terminal, "status": "failed", "reason": reason }))
}

/// Runs the service binary once on this app's data folder and socket. It returns whether the run
/// ended well and what it wrote, or an error naming `what` when it does not end within `limit`.
fn run_sidecar(app: &AppHandle, args: &[&str], limit: Duration, what: &str) -> Result<(bool, String), String> {
    let sidecar = super::sidecar_path(app)?;
    let mut command = Command::new(&sidecar);
    command
        .args(args)
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_DATA_DIR", super::data_dir()?)
        .env("ENCLAVIS_CONNECT_SOCKET", super::socket_path()?)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| format!("{what} could not start: {error}"))?;
    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait().map_err(|error| error.to_string())? {
            Some(status) => break status,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{what} took too long"));
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    let mut said = String::new();
    child.stdout.take().ok_or_else(|| format!("{what} gave no answer"))?.take(ANSWER_BYTES + 1).read_to_string(&mut said).map_err(|error| error.to_string())?;
    if said.len() as u64 > ANSWER_BYTES { return Err(format!("{what} answer was too long")); }
    Ok((status.success(), said))
}

/// Why the window cannot reach the service. The packaged service reads launchd, its socket
/// and its logs; a missing service file means the app itself is damaged.
#[tauri::command]
pub async fn connect_service_state(app: AppHandle) -> Result<serde_json::Value, String> {
    if !super::sidecar_path(&app)?.exists() { return Ok(serde_json::json!({ "schema": "ConnectServiceDiagnosisV1", "cause": "app_damaged" })); }
    let (_, said) = tauri::async_runtime::spawn_blocking(move || run_sidecar(&app, &["lifecycle", "diagnose"], DIAGNOSIS_LIMIT, "service diagnosis")).await.map_err(|_| "service diagnosis stopped".to_string())??;
    let value: serde_json::Value = serde_json::from_str(said.trim()).map_err(|_| "service diagnosis gave an invalid answer".to_string())?;
    if value.get("schema").and_then(serde_json::Value::as_str) != Some("ConnectServiceDiagnosisV1") || !value.get("cause").is_some_and(serde_json::Value::is_string) {
        return Err("service diagnosis gave an invalid answer".to_string());
    }
    Ok(value)
}

/// What a reset of Connect's data moves, the same text `enclavis-connect reset` prints. With `apply`
/// it moves them into a dated backup folder; the service must be stopped first.
#[tauri::command]
pub async fn connect_reset(app: AppHandle, apply: bool) -> Result<String, String> {
    let args: &[&str] = if apply { &["owner", "reset", "--apply"] } else { &["owner", "reset"] };
    match tauri::async_runtime::spawn_blocking(move || run_sidecar(&app, args, RESET_LIMIT, "data reset")).await.map_err(|_| "The reset did not finish.".to_string())?? {
        (true, said) => Ok(said),
        (false, _) => Err("The reset did not finish.".to_string()),
    }
}

/// Opens the service error log in Console, or in the system's own viewer on Linux.
#[tauri::command]
pub fn connect_open_log() -> Result<(), String> {
    let log = super::log_dir()?.join("connectd.error.log");
    if !log.exists() { return Err(super::NO_LOG_YET.to_string()); }
    let status = super::opener(&["-a", "Console"]).arg(&log).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map_err(|_| super::NO_LOG_VIEWER.to_string())?;
    if status.success() { Ok(()) } else { Err(super::NO_LOG_VIEWER.to_string()) }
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
