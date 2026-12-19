#[cfg(all(feature = "wdio", any(feature = "shipping", not(debug_assertions))))]
const WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the wdio test feature must never be enabled in a shipping or non-debug build";

mod authorization;
mod companion;
mod control_client;
mod deep_link;
mod health_watch;
mod input_gate;
mod logins_import;
mod notify;
mod open_app;
mod presence;
pub mod peer_check;
mod reveal_folder;
mod room_folder;
mod screen_window;
mod skill_import;
mod workspace_folder;
mod service_state;
mod sidecar_process;
mod terminal_window;
mod tray;
mod usage_share;

use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;
use sidecar_process::{invoke_sidecar_process, lifecycle_result_value};
use std::fs::{self, OpenOptions};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};
use control_client::{post_request as control_post_request, request_within as control_request_within};

#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
use objc2::{AnyThread, MainThreadMarker};
#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSOpenPanel};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSData, NSError};
#[cfg(target_os = "macos")]
use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

include!(concat!(env!("OUT_DIR"), "/lifecycle_actions.rs"));

static C0_OBSERVATION_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_SCREENSHOT_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_LIFECYCLE_ACTION: OnceLock<String> = OnceLock::new();
static C0_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static C0_SOCKET_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_LAST_REPORTED_GENERATION: OnceLock<Mutex<u64>> = OnceLock::new();
static C0_FRAME_TRANSACTION: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();
static C0_UI_BUILD_SHA256: OnceLock<String> = OnceLock::new();
// Produced from the exact shared UI bytes by build.rs. Referencing it below
// makes a frontend-only change rebuild the Tauri context that embeds assets.
const UI_BUILD_FINGERPRINT: &str = env!("ENCLAVIS_UI_BUILD_FINGERPRINT");
const UI_BUILD_SHA256: &str = env!("ENCLAVIS_UI_BUILD_SHA256");

struct RenderedFrame {
    title: String,
    indicator_state: String,
    rendered_text: String,
    indicator_color: String,
    status_snapshot: Option<serde_json::Value>,
    status_reason: Option<String>,
    refresh_count: u64,
    ui_build_sha256: String,
}

struct CaptureEvidence {
    bytes: Vec<u8>,
    sha256: String,
    content_non_blank: bool,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum RenderedFrameStatus {
    Healthy { status_snapshot: serde_json::Value },
    Unavailable { reason: String },
}

fn c0_last_reported_generation() -> &'static Mutex<u64> {
    C0_LAST_REPORTED_GENERATION.get_or_init(|| Mutex::new(0))
}

fn c0_frame_transaction() -> &'static tauri::async_runtime::Mutex<()> {
    C0_FRAME_TRANSACTION.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

fn c0_observation_payload(frame: &RenderedFrame, screenshot_path: &PathBuf, capture: Option<&CaptureEvidence>, error: Option<&str>) -> serde_json::Value {
    let fields = serde_json::json!({
        "process_id": std::process::id(),
        "title": frame.title,
        "indicator_state": frame.indicator_state,
        "rendered_text": frame.rendered_text,
        "indicator_color": frame.indicator_color,
        "status_snapshot": frame.status_snapshot,
        "status_reason": frame.status_reason,
        "refresh_count": frame.refresh_count,
        "screenshot_captured_at_refresh_count": capture.map(|_| frame.refresh_count),
        "screenshot_path": screenshot_path.to_string_lossy().to_string(),
        "screenshot_bytes": capture.map(|evidence| evidence.bytes.len()),
        "screenshot_sha256": capture.map(|evidence| evidence.sha256.as_str()),
        "content_non_blank": capture.map(|evidence| evidence.content_non_blank),
        "ui_build_sha256": frame.ui_build_sha256,
        "lifecycle_result": lifecycle_result_value(),
    });
    if let Some(error) = error {
         serde_json::json!({ "schema": "C0RenderedWindowErrorV2", "process_id": fields["process_id"], "title": fields["title"], "indicator_state": fields["indicator_state"], "rendered_text": fields["rendered_text"], "indicator_color": fields["indicator_color"], "status_snapshot": fields["status_snapshot"], "status_reason": fields["status_reason"], "refresh_count": fields["refresh_count"], "screenshot_captured_at_refresh_count": fields["screenshot_captured_at_refresh_count"], "screenshot_path": fields["screenshot_path"], "screenshot_bytes": fields["screenshot_bytes"], "screenshot_sha256": fields["screenshot_sha256"], "content_non_blank": fields["content_non_blank"], "ui_build_sha256": fields["ui_build_sha256"], "lifecycle_result": fields["lifecycle_result"], "error": error })
    } else {
         serde_json::json!({ "schema": "C0RenderedWindowV2", "process_id": fields["process_id"], "title": fields["title"], "indicator_state": fields["indicator_state"], "rendered_text": fields["rendered_text"], "indicator_color": fields["indicator_color"], "status_snapshot": fields["status_snapshot"], "status_reason": fields["status_reason"], "refresh_count": fields["refresh_count"], "screenshot_captured_at_refresh_count": fields["screenshot_captured_at_refresh_count"], "screenshot_path": fields["screenshot_path"], "screenshot_bytes": fields["screenshot_bytes"], "screenshot_sha256": fields["screenshot_sha256"], "content_non_blank": fields["content_non_blank"], "ui_build_sha256": fields["ui_build_sha256"], "lifecycle_result": fields["lifecycle_result"] })
    }
}

fn atomic_write(path: &PathBuf, bytes: &[u8], label: &str) -> Result<(), String> {
    let file_name = path.file_name().and_then(|name| name.to_str()).ok_or_else(|| format!("C0 {label} path has no valid file name"))?;
    let temporary = path.with_file_name(format!(".{file_name}.tmp-{}-{label}", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new().create_new(true).write(true).open(&temporary).map_err(|error| format!("C0 {label} temporary file could not be created: {error}"))?;
        file.write_all(bytes).map_err(|error| format!("C0 {label} temporary file could not be written: {error}"))?;
        file.sync_all().map_err(|error| format!("C0 {label} temporary file could not be synced: {error}"))?;
        drop(file);
        fs::rename(&temporary, path).map_err(|error| format!("C0 {label} could not be atomically replaced: {error}"))
    })();
    if result.is_err() { let _ = fs::remove_file(&temporary); }
    result
}

fn publish_observation(frame: &RenderedFrame, screenshot_path: &PathBuf, capture: Option<&CaptureEvidence>, error: Option<&str>) -> Result<(), String> {
    let path = C0_OBSERVATION_PATH.get().ok_or_else(|| "C0 observation path is unavailable".to_string())?;
    let payload = c0_observation_payload(frame, screenshot_path, capture, error);
    let bytes = serde_json::to_vec(&payload).map_err(|error| format!("C0 observation could not be encoded: {error}"))?;
    atomic_write(path, &bytes, "observation")
}

fn accept_reported_generation(last_reported_generation: &mut u64, refresh_count: u64) -> Result<(), String> {
    if refresh_count <= *last_reported_generation { return Err("refresh count must be greater than the last accepted generation".to_string()); }
    *last_reported_generation = refresh_count;
    Ok(())
}

fn report_capture_error(frame: &RenderedFrame, screenshot_path: &PathBuf, error: String) {
    let _ = publish_observation(frame, screenshot_path, None, Some(&error));
}

async fn finish_rendered_frame(frame: &RenderedFrame, window: &tauri::WebviewWindow, screenshot_path: PathBuf) {
    if let Err(error) = publish_observation(frame, &screenshot_path, None, None) {
        report_capture_error(frame, &screenshot_path, error);
        return;
    }
    let capture = capture_webview(window).await;
    let evidence = match capture {
        Ok(evidence) => evidence,
        Err(error) => {
            report_capture_error(frame, &screenshot_path, error);
            return;
        }
    };
    if let Err(error) = atomic_write(&screenshot_path, &evidence.bytes, "screenshot") {
        report_capture_error(frame, &screenshot_path, error);
        return;
    }
    if let Err(error) = publish_observation(frame, &screenshot_path, Some(&evidence), None) {
        report_capture_error(frame, &screenshot_path, error);
    }
}

fn c0_argument(prefix: &str) -> Option<String> {
    std::env::args().find_map(|argument| argument.strip_prefix(prefix).map(String::from))
}

fn configure_c0_arguments() {
    if let Some(path) = c0_argument("--c0-observation-path=") { let _ = C0_OBSERVATION_PATH.set(PathBuf::from(path)); }
    if let Some(path) = c0_argument("--c0-screenshot-path=") { let _ = C0_SCREENSHOT_PATH.set(PathBuf::from(path)); }
    if let Some(action) = c0_argument("--c0-lifecycle=") { let _ = C0_LIFECYCLE_ACTION.set(action); }
    if let Some(path) = c0_argument("--c0-data-dir=") { let _ = C0_DATA_DIR.set(PathBuf::from(path)); }
    if let Some(path) = c0_argument("--c0-socket=") { let _ = C0_SOCKET_PATH.set(PathBuf::from(path)); }
}

#[cfg(not(target_os = "linux"))]
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "HOME is required".to_string())
}

/// Where the service keeps its data, socket and logs on Linux, as connectd says, so the window and the service agree.
#[cfg(target_os = "linux")]
fn linux_path(key: &str) -> Result<PathBuf, String> {
    static PATHS: OnceLock<serde_json::Value> = OnceLock::new();
    let paths = match PATHS.get() {
        Some(paths) => paths,
        None => {
            let sidecar = std::env::current_exe().map_err(|error| error.to_string())?.with_file_name("connectd");
            let mut command = std::process::Command::new(sidecar);
            command.args(["lifecycle", "paths"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            if let Some(data) = C0_DATA_DIR.get() { command.env("ENCLAVIS_CONNECT_DATA_DIR", data); }
            let said = command.output().ok().filter(|output| output.status.success())
                .and_then(|output| serde_json::from_slice::<serde_json::Value>(&output.stdout).ok())
                .filter(|value| value["schema"] == "ConnectPathsV1")
                .ok_or_else(|| "Connect could not ask its service where its files are.".to_string())?;
            PATHS.get_or_init(|| said)
        }
    };
    paths.get(key).and_then(serde_json::Value::as_str).map(PathBuf::from).ok_or_else(|| "Connect could not ask its service where its files are.".to_string())
}

fn data_dir() -> Result<PathBuf, String> {
    if let Some(value) = C0_DATA_DIR.get() { return Ok(value.clone()); }
    #[cfg(target_os = "linux")]
    return linux_path("data");
    #[cfg(not(target_os = "linux"))]
    {
        if let Some(value) = std::env::var_os("ENCLAVIS_CONNECT_DATA_DIR") { return Ok(PathBuf::from(value)); }
        Ok(home()?.join("Library/Application Support/Enclavis Connect"))
    }
}

fn socket_path() -> Result<PathBuf, String> {
    if let Some(value) = C0_SOCKET_PATH.get() { return Ok(value.clone()); }
    #[cfg(target_os = "linux")]
    return linux_path("socket");
    #[cfg(not(target_os = "linux"))]
    {
        if let Some(value) = std::env::var_os("ENCLAVIS_CONNECT_SOCKET") { return Ok(PathBuf::from(value)); }
        Ok(data_dir()?.join("connectd.sock"))
    }
}

/// The service logs: the data folder on a Mac, the XDG state folder on Linux.
fn log_dir() -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    return linux_path("logs");
    #[cfg(not(target_os = "linux"))]
    data_dir()
}

/// Folder and log errors in the words of each system: Finder and Console on a Mac, plain words elsewhere.
pub(crate) const FOLDER_GONE: &str = if cfg!(target_os = "macos") { "That folder is no longer on this Mac." } else { "That folder is no longer on this computer." };
pub(crate) const NO_FINDER: &str = if cfg!(target_os = "macos") { "Finder could not be opened." } else { "The file manager could not be opened." };
pub(crate) const NO_LOG_YET: &str = if cfg!(target_os = "macos") { "Connect has not written a log on this Mac yet." } else { "Connect has not written a log on this computer yet." };
pub(crate) const NO_LOG_VIEWER: &str = if cfg!(target_os = "macos") { "Console could not open the log." } else { "The log could not be opened." };

/// The system's own opener: `open` with its flags on a Mac, xdg-open elsewhere.
pub(crate) fn opener(mac_flags: &[&str]) -> std::process::Command {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.args(mac_flags);
        command
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = mac_flags;
        std::process::Command::new("xdg-open")
    }
}

#[cfg(target_os = "linux")]
static APP: OnceLock<AppHandle> = OnceLock::new();

/// The portable folder picker. `None` means the owner closed it. Call it off the main thread, which shows it.
#[cfg(target_os = "linux")]
pub(crate) fn pick_folder(start: Option<&str>) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = APP.get().ok_or_else(|| "Connect could not reach its window.".to_string())?.dialog().file();
    if let Some(start) = start { dialog = dialog.set_directory(start); }
    dialog.blocking_pick_folder().map(|path| path.into_path().map_err(|_| "That folder could not be read.".to_string())).transpose()
}

// An update can move this running executable into a backup. Resolve the
// installation name at startup, before the window can request an exchange.
fn desktop_executable() -> Result<PathBuf, String> {
    static INSTALLED: OnceLock<PathBuf> = OnceLock::new();
    if let Some(path) = INSTALLED.get() { return Ok(path.clone()); }
    let path = std::env::current_exe().map_err(|error| error.to_string())?;
    Ok(INSTALLED.get_or_init(|| path).clone())
}

fn sidecar_path(app: &AppHandle) -> Result<PathBuf, String> {
    let _ = app;
    desktop_executable().map(|path| path.with_file_name("connectd"))
}

fn conductor_runtime_directory(_app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    return _app.path().resource_dir().map(|resources| resources.join("resources")).map_err(|error| error.to_string());
    #[cfg(not(target_os = "linux"))]
    desktop_executable().and_then(|path| path.parent().and_then(|parent| parent.parent()).map(|contents| contents.join("Resources").join("resources")).ok_or_else(|| "Desktop executable has no resource directory".to_string()))
}

fn invoke_sidecar(app: &AppHandle, args: &[&str]) -> Result<(), String> {
    let sidecar = sidecar_path(app)?;
    invoke_sidecar_process(sidecar, args, data_dir()?, socket_path()?, Some(conductor_runtime_directory(app)?))
}

/// Runs one piece of window work on the macOS main thread and waits for it,
/// from a command that runs off that thread.
#[cfg(target_os = "macos")]
fn on_main_thread<T: Send + 'static>(app: &AppHandle, work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (answer, answered) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || { let _ = answer.send(work()); }).map_err(|_| "Connect could not reach its window.".to_string())?;
    answered.recv().map_err(|_| "Connect could not reach its window.".to_string())
}

// Private Desktop host continuation for the single workbench.open Product
// Control action. It converts a native folder selection into an opaque handle;
// raw paths never enter the UI or browser control envelope.
fn connect_workbench_open(app: &AppHandle, command: serde_json::Value) -> Result<serde_json::Value, String> {
    let agent_kind = command.get("agentKind").and_then(serde_json::Value::as_str).ok_or_else(|| "invalid Connect Workbench harness".to_string())?;
    #[cfg(target_os = "macos")]
    let folder = on_main_thread(app, || -> Result<String, String> {
        let marker = MainThreadMarker::new().ok_or_else(|| "Workbench folder picker requires the macOS main thread".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Err("workbench_folder_selection_cancelled".to_string()); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "workbench_folder_selection_empty".to_string())?;
        Ok(url.path().ok_or_else(|| "workbench_folder_selection_invalid".to_string())?.to_string())
    })??;
    #[cfg(target_os = "linux")]
    let folder: String = { let _ = app; pick_folder(None)?.ok_or_else(|| "workbench_folder_selection_cancelled".to_string())?.to_string_lossy().into_owned() };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let folder: String = { let _ = app; return Err("unsupported_host".to_string()) };
    let folder_body = serde_json::json!({ "folderPath": folder }).to_string();
    let issued = control_request_within(&control_post_request("/v1/control/workbench/folder", &folder_body)?, COMMAND_TIMEOUT)?;
    let handle = issued.get("folderHandle").and_then(serde_json::Value::as_str).ok_or_else(|| "workbench_folder_handle_missing".to_string())?;
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "workbench.open", "operation": "commit", "input": { "folderHandle": handle, "agentKind": agent_kind } }).to_string();
    control_request_within(&control_post_request("/v1/control/action", &body)?, COMMAND_TIMEOUT)
}

/// How long the window waits on one command. It is what the daemon holds itself
/// to, not a guess: the daemon gives each of the two agent checks three minutes
/// of its own, and it gives up on a change that has waited more than half a
/// minute for its turn rather than starting one it cannot finish in time.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(420);

/// A control call can wait minutes (a workspace open waits for each harness to
/// start), so it runs off the main thread: the window keeps drawing and the
/// status reads beside it keep answering while it waits.
#[tauri::command]
async fn connect_control(app: AppHandle, envelope: serde_json::Value, at: Option<input_gate::At>) -> Result<serde_json::Value, String> {
    let yes = input_gate::says_yes(&envelope);
    let press = if yes { input_gate::take() } else { None };
    tauri::async_runtime::spawn_blocking(move || {
        let use_seat = !yes || input_gate::admit(&envelope, press, at)?;
        control(app, envelope, use_seat)
    }).await.map_err(|_| "Connect stopped before it answered.".to_string())?
}

fn control(app: AppHandle, envelope: serde_json::Value, use_seat: bool) -> Result<serde_json::Value, String> {
    let object = envelope.as_object().ok_or_else(|| "invalid Product Control envelope".to_string())?;
    if object.get("schema").and_then(serde_json::Value::as_str) != Some("connect.control.v1") {
        return Err("invalid Product Control envelope".to_string());
    }
    if object.get("actionId").and_then(serde_json::Value::as_str) == Some("workbench.open") && object.get("operation").and_then(serde_json::Value::as_str) == Some("commit") {
        if let Some(input) = envelope.get("input").and_then(serde_json::Value::as_object) {
            if let Some(agent_kind) = input.get("agentKind").and_then(serde_json::Value::as_str) {
                if !agent_kind.is_empty() && agent_kind.len() <= 256 && input.keys().all(|key| key == "agentKind") {
                    return connect_workbench_open(&app, serde_json::json!({ "agentKind": agent_kind }));
                }
            }
        }
    }
    // An import with no path is this window asking to pick the file; the path stays in this process.
    if object.get("actionId").and_then(serde_json::Value::as_str) == Some("logins.change") && object.get("operation").and_then(serde_json::Value::as_str) == Some("commit")
        && envelope.get("input").and_then(serde_json::Value::as_object).is_some_and(|input| input.len() == 1 && input.get("op").and_then(serde_json::Value::as_str) == Some("import")) {
        return logins_import::import(&app);
    }
    if object.get("actionId").and_then(serde_json::Value::as_str) == Some("product.lifecycle") {
        if envelope["operation"].as_str() != Some("commit") { return Err("invalid Connect lifecycle operation".to_string()); }
        let action = object.get("input").and_then(|input| input.get("action")).and_then(serde_json::Value::as_str).ok_or_else(|| "invalid Connect lifecycle action".to_string())?;
        let version = if action == "rollback" {
            let value = envelope["input"]["version"].as_str().ok_or("missing rollback version")?;
            if !value.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) || value.len() > 255
                || !value.bytes().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c)) {
                return Err("invalid rollback version".to_string());
            }
            Some(value)
        } else { None };
        return service_state::lifecycle_reply(&app, action, version);
    }
    let body = serde_json::to_string(&envelope).map_err(|_| "invalid Product Control envelope".to_string())?;
    // A signed update can spend 30 minutes on download alone, then mount and verify it.
    let timeout = if object.get("actionId").and_then(serde_json::Value::as_str) == Some("product.update") {
        Duration::from_secs(3600)
    } else { COMMAND_TIMEOUT };
    control_request_within(&control_client::post_with_seat("/v1/control/action", &body, use_seat)?, timeout)
}

#[tauri::command]
async fn report_rendered_frame(app: AppHandle, title: String, refresh_count: u64, indicator_state: String, rendered_text: String, indicator_color: String, status: RenderedFrameStatus) -> Result<(), String> {
    if title != "Enclavis Connect" { return Err("invalid Connect window title".to_string()); }
    if indicator_state != "healthy" && indicator_state != "unavailable" { return Err("invalid Connect indicator state".to_string()); }
    let window = app.get_webview_window("main").ok_or_else(|| "Connect window is unavailable".to_string())?;
    let _transaction = c0_frame_transaction().lock().await;
    c0_last_reported_generation().lock().map_err(|_| "C0 generation mutex poisoned".to_string()).and_then(|mut last| accept_reported_generation(&mut last, refresh_count))?;
    if window.title().map_err(|error| error.to_string())? != title { window.set_title(&title).map_err(|error| error.to_string())?; }
    let (status_snapshot, status_reason) = match status {
        RenderedFrameStatus::Healthy { status_snapshot } => (Some(status_snapshot), None),
        RenderedFrameStatus::Unavailable { reason } => (None, Some(reason)),
    };
    let frame = RenderedFrame { title, indicator_state, rendered_text, indicator_color, status_snapshot, status_reason, refresh_count, ui_build_sha256: C0_UI_BUILD_SHA256.get().cloned().unwrap_or_default() };
    if let Some(path) = C0_SCREENSHOT_PATH.get().cloned() { finish_rendered_frame(&frame, &window, path).await; }
    Ok(())
}

#[cfg(target_os = "macos")]
async fn capture_webview(window: &tauri::WebviewWindow) -> Result<CaptureEvidence, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window.with_webview(move |platform| {
        let webview: &WKWebView = unsafe { &*(platform.inner() as *const WKWebView) };
        let configuration = match MainThreadMarker::new() {
            Some(marker) => unsafe { WKSnapshotConfiguration::new(marker) },
            None => {
                let _ = sender.try_send(Err("WKWebView snapshot callback was not on the main thread".to_string()));
                return;
            }
        };
        unsafe { configuration.setAfterScreenUpdates(true); }
        let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let result = (|| -> Result<CaptureEvidence, String> {
                if !error.is_null() { return Err("WKWebView snapshot failed".to_string()); }
                if image.is_null() { return Err("WKWebView snapshot returned no image".to_string()); }
                let image = unsafe { &*image };
                let tiff: Retained<NSData> = image.TIFFRepresentation().ok_or_else(|| "WKWebView snapshot returned no bitmap".to_string())?;
                let bitmap = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff).ok_or_else(|| "WKWebView snapshot bitmap could not be decoded".to_string())?;
                let width = usize::try_from(bitmap.pixelsWide()).map_err(|_| "WKWebView snapshot bitmap width is invalid".to_string())?;
                let height = usize::try_from(bitmap.pixelsHigh()).map_err(|_| "WKWebView snapshot bitmap height is invalid".to_string())?;
                if width == 0 || height == 0 { return Err("WKWebView snapshot decoded to zero dimensions".to_string()); }
                let bitmap_data = bitmap.bitmapData();
                if bitmap_data.is_null() { return Err("WKWebView snapshot bitmap has no pixel data".to_string()); }
                let bytes_per_row = usize::try_from(bitmap.bytesPerRow()).map_err(|_| "WKWebView snapshot bitmap has no row data".to_string())?;
                let bits_per_pixel = bitmap.bitsPerPixel();
                let samples_per_pixel = bitmap.samplesPerPixel();
                if bytes_per_row == 0 || bits_per_pixel <= 0 || samples_per_pixel <= 0 || bits_per_pixel % samples_per_pixel != 0 {
                    return Err("WKWebView snapshot bitmap pixel layout is invalid".to_string());
                }
                let bits_per_sample = bits_per_pixel / samples_per_pixel;
                let bytes_per_sample = usize::try_from(bits_per_sample / 8).map_err(|_| "WKWebView snapshot bitmap sample size is invalid".to_string())?;
                if bits_per_sample % 8 != 0 || bytes_per_sample == 0 {
                    return Err("WKWebView snapshot bitmap sample size is invalid".to_string());
                }
                let samples_per_pixel = usize::try_from(samples_per_pixel).map_err(|_| "WKWebView snapshot bitmap sample count is invalid".to_string())?;
                let pixel_stride = bytes_per_sample.checked_mul(samples_per_pixel).ok_or_else(|| "WKWebView snapshot bitmap pixel stride overflowed".to_string())?;
                let row_pixels = width.checked_mul(pixel_stride).ok_or_else(|| "WKWebView snapshot bitmap row size overflowed".to_string())?;
                if row_pixels > bytes_per_row { return Err("WKWebView snapshot bitmap row is shorter than its pixels".to_string()); }
                let sample_len = bytes_per_row.checked_mul(height).ok_or_else(|| "WKWebView snapshot bitmap size overflowed".to_string())?;
                let sample = unsafe { std::slice::from_raw_parts(bitmap_data as *const u8, sample_len) };
                let first_pixel = &sample[..pixel_stride];
                let uniform = (0..height).all(|row| {
                    let row_start = row * bytes_per_row;
                    (0..width).all(|column| {
                        let start = row_start + column * pixel_stride;
                        &sample[start..start + pixel_stride] == first_pixel
                    })
                });
                if uniform {
                    return Err("WKWebView snapshot decoded to a uniform image".to_string());
                }
                let properties = objc2_foundation::NSDictionary::new();
                let png = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }.ok_or_else(|| "WKWebView snapshot could not be encoded as PNG".to_string())?;
                let bytes = png.to_vec();
                if bytes.len() < 256 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Err("WKWebView PNG failed image validation".to_string()); }
                use sha2::Digest;
                let digest = format!("{:x}", sha2::Sha256::digest(&bytes));
                Ok(CaptureEvidence { bytes, sha256: digest, content_non_blank: true })
            })();
            let _ = sender.try_send(result);
        });
        unsafe { webview.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &block); }
    }).map_err(|error| error.to_string())?;
    receiver.recv().await.ok_or_else(|| "WKWebView snapshot completion handler did not respond".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn capture_webview(_window: &tauri::WebviewWindow) -> Result<CaptureEvidence, String> {
    Err("WKWebView snapshots are only available on macOS".to_string())
}

fn app_context() -> tauri::Context<tauri::Wry> {
    let _ = UI_BUILD_FINGERPRINT;
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_c0_arguments();
    let builder = tauri::Builder::default();
    // A second launch, by hand or by a link, only brings the running window forward. A presence-stub
    // build skips it: the lock is one socket for all builds, so a scratch run would wake the installed Connect.
    #[cfg(all(desktop, not(feature = "presence-stub")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| deep_link::show(app)));
    let builder = builder.plugin(tauri_plugin_deep_link::init());
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(all(debug_assertions, feature = "wdio"))]
    let builder = builder.plugin(tauri_plugin_wdio::init());
    #[cfg(all(debug_assertions, feature = "wdio"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    builder
        .on_page_load(|view, payload| if payload.event() == tauri::webview::PageLoadEvent::Finished { companion::page_loaded(view) })
        .setup(|app| {
            desktop_executable().map_err(std::io::Error::other)?;
            C0_UI_BUILD_SHA256.set(UI_BUILD_SHA256.to_string()).map_err(|_| std::io::Error::other("C0 UI build digest was initialized more than once"))?;
            let window = app.get_webview_window("main").ok_or_else(|| std::io::Error::other("Connect window is unavailable"))?;
            #[cfg(target_os = "linux")]
            let _ = APP.set(app.handle().clone());
            deep_link::listen(app.handle());
            let handle = app.handle().clone();
            control_client::hold_seat(move || { let app = handle.clone(); let _ = handle.run_on_main_thread(move || service_state::connect_relaunch(app)); });
            input_gate::watch(&window);
            if let Err(error) = tray::install(app.handle()) { eprintln!("Connect could not add its menu bar item: {error}"); }
            let c0_action = C0_LIFECYCLE_ACTION.get();
            if c0_action.is_some_and(|action| lifecycle_args(action).is_none()) { return Err(std::io::Error::other("unsupported C0 lifecycle action").into()); }
            #[cfg(feature = "presence-stub")]
            companion::stub_presses(app.handle());
            // The companion stays in the menu bar; its window opens only from Open Connect.
            if companion::on() { companion::start(app); } else {
                window.show().map_err(std::io::Error::other)?;
                window.set_focus().map_err(std::io::Error::other)?;
            }
            // The service starts behind the window, which says it is starting until it answers.
            let handle = app.handle().clone();
            let starts = sidecar_path(&handle).map(|path| path.exists()).unwrap_or(false);
            std::thread::spawn(move || {
                if starts {
                    if let Err(error) = service_state::run_lifecycle(&handle, "start") { eprintln!("Connect startup failed; showing the diagnostic window: {error}"); }
                }
                if let Some(action) = c0_action {
                    if let Err(error) = service_state::run_lifecycle(&handle, action) { eprintln!("Connect lifecycle failed; showing the diagnostic window: {error}"); }
                }
                if let (true, Ok(socket)) = (starts, socket_path()) { health_watch::watch(&socket, service_state::app_log, |why| service_state::restart_silent_service(&handle, why)); }
            });
            Ok(())
        })
        // The web view does not always say when its window is looked at again,
        // so the shell tells it, and the window reads Connect's state afresh.
        .on_window_event(|window, event| {
            // Closing the companion's window only hides it, so the app keeps its seat.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if companion::on() { api.prevent_close(); let _ = window.hide(); }
            }
            if let tauri::WindowEvent::Focused(true) = event {
                if let Some(view) = window.app_handle().get_webview_window(window.label()) {
                    let _ = view.eval("window.dispatchEvent(new Event('connect-shown'))");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![service_state::connect_lifecycle, connect_control, presence::connect_touch_id, presence::connect_set_touch_id, skill_import::connect_skill_import, usage_share::connect_usage_export, usage_share::connect_usage_image, usage_share::connect_open_share, authorization::connect_open_authorization, open_app::connect_open_app, room_folder::connect_choose_project_folder, room_folder::connect_reveal_project_folder, reveal_folder::connect_reveal_skill_folder, reveal_folder::connect_reveal_workspace_folder, workspace_folder::connect_workspace_folder, service_state::connect_service_state, service_state::connect_reset, service_state::connect_open_log, service_state::connect_relaunch, service_state::connect_quit, terminal_window::connect_show_terminal, screen_window::connect_open_screen, deep_link::connect_take_link, notify::connect_take_notification, report_rendered_frame])
        .run(app_context())
        .expect("error while running Enclavis Connect Desktop");
}

#[cfg(test)]
mod tests {
    use super::accept_reported_generation;
    use super::RenderedFrameStatus;

    #[test]
    fn a_refused_command_is_an_error_and_not_an_answer() {
        let ok = super::control_client::answer("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"status\":\"ready\"}");
        assert_eq!(ok.expect("a success is an answer")["status"], "ready");
        let refused = super::control_client::answer("HTTP/1.1 500 Internal Server Error\r\ncontent-type: application/json\r\n\r\n{\"error\":\"internal_error\"}");
        assert_eq!(refused.expect_err("a fault is not an answer"), "internal_error");
        let invalid = super::control_client::answer("HTTP/1.1 400 Bad Request\r\n\r\n{\"error\":\"invalid_agent_command\"}");
        assert_eq!(invalid.expect_err("a refusal is not an answer"), "invalid_agent_command");
        assert!(super::control_client::answer("HTTP/1.1 200 OK\r\n\r\nnot json").is_err());
        assert!(super::control_client::answer("no head or body").is_err());
    }

    #[test]
    fn rendered_frame_status_deserializes_javascript_payloads() {
        let healthy = serde_json::from_value::<RenderedFrameStatus>(serde_json::json!({"kind":"healthy","statusSnapshot":{"database":{"owner":"connectd"}}}));
        let unavailable = serde_json::from_value::<RenderedFrameStatus>(serde_json::json!({"kind":"unavailable","reason":"connectd stopped"}));
        assert!(matches!(healthy, Ok(RenderedFrameStatus::Healthy { .. })));
        assert!(matches!(unavailable, Ok(RenderedFrameStatus::Unavailable { .. })));
    }

    #[test]
    fn healthy_frame_requires_a_snapshot() {
        let result = serde_json::from_value::<RenderedFrameStatus>(serde_json::json!({"kind":"healthy"}));
        assert!(result.is_err());
    }

    #[test]
    fn rejected_generation_does_not_wedge_strictly_greater_sequence() {
        let mut last = 0;
        assert!(accept_reported_generation(&mut last, 1).is_ok());
        assert!(accept_reported_generation(&mut last, 1).is_err());
        assert_eq!(last, 1);
        assert!(accept_reported_generation(&mut last, 3).is_ok());
        assert_eq!(last, 3);
    }

    #[test]
    fn command_posts_are_confined_to_owned_command_paths() {
        let ok = super::control_post_request("/v1/control/action", "{\"schema\":\"connect.control.v1\"}").expect("known path");
        let text = String::from_utf8(ok).expect("ascii request");
        assert!(text.starts_with("POST /v1/control/action HTTP/1.1\r\n"));
        for path in ["/v1/control/status".to_string(), "/v1/control/lifecycle".to_string(), format!("/v1/control/{}/prepare", "connections"), format!("/v1/control/{}/apply", "toolkits"), format!("/v1/control/{}/prepare/../status", "connections"), "".to_string()] {
            assert!(super::control_post_request(&path, "{}").is_err(), "path {path} must be refused");
        }
        assert!(super::control_post_request("/v1/control/action", &"a".repeat(crate::control_client::COMMAND_BYTES + 1)).is_err());
    }

    #[test]
    fn webview_lifecycle_actions_are_exactly_the_generated_contract() {
        for (action, expected) in [("stop", vec!["stop"]), ("start", vec!["start"]), ("restart", vec!["restart"]), ("uninstall-preserve", vec!["uninstall", "--preserve"]), ("uninstall-remove", vec!["uninstall", "--remove"]), ("rollback", vec!["upgrade", "--rollback"])] {
            assert_eq!(super::lifecycle_args(action).map(|args| args.to_vec()), Some(expected));
        }
        for action in ["install", "unknown"] {
            assert!(super::lifecycle_args(action).is_none(), "webview action {action} must be rejected");
        }
    }

}
