#[cfg(all(feature = "wdio", any(feature = "shipping", not(debug_assertions))))]
const WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the wdio test feature must never be enabled in a shipping or non-debug build";

mod authorization;
mod control_client;
mod room_folder;
mod workspace_folder;
mod service_state;

use std::io::{ErrorKind, Read, Write};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Child, ChildStderr, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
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
static C0_LAST_LIFECYCLE_RESULT: OnceLock<Mutex<Option<LifecycleSidecarResult>>> = OnceLock::new();
// Produced from the exact shared UI bytes by build.rs. Referencing it below
// makes a frontend-only change rebuild the Tauri context that embeds assets.
const UI_BUILD_FINGERPRINT: &str = env!("ENCLAVIS_UI_BUILD_FINGERPRINT");
const UI_BUILD_SHA256: &str = env!("ENCLAVIS_UI_BUILD_SHA256");
const SIDECAR_STDERR_LIMIT: usize = 16 * 1024;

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

#[derive(Clone, serde::Serialize)]
struct LifecycleSidecarResult {
    schema: &'static str,
    stage: &'static str,
    action: String,
    status: Option<i32>,
    signal: Option<i32>,
    stderr: String,
    stderr_truncated: bool,
    deadline_fired: bool,
}

struct BoundedStderr {
    bytes: Vec<u8>,
    truncated: bool,
}

const SIDECAR_STDERR_DRAIN_PER_PASS: usize = 64 * 1024;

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

fn c0_last_lifecycle_result() -> &'static Mutex<Option<LifecycleSidecarResult>> {
    C0_LAST_LIFECYCLE_RESULT.get_or_init(|| Mutex::new(None))
}

fn bounded_stderr_append(capture: &mut BoundedStderr, bytes: &[u8]) {
    let remaining = SIDECAR_STDERR_LIMIT.saturating_sub(capture.bytes.len());
    let retained = bytes.len().min(remaining);
    capture.bytes.extend_from_slice(&bytes[..retained]);
    if retained < bytes.len() { capture.truncated = true; }
}

#[cfg(unix)]
fn set_nonblocking(stderr: &ChildStderr) -> Result<(), std::io::Error> {
    let fd = stderr.as_raw_fd();
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags == -1 { return Err(std::io::Error::last_os_error()); }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 { return Err(std::io::Error::last_os_error()); }
    }
    Ok(())
}

#[cfg(not(unix))]
fn set_nonblocking(_: &ChildStderr) -> Result<(), std::io::Error> { Ok(()) }

fn drain_stderr(stderr: &mut ChildStderr, capture: &mut BoundedStderr) -> Result<(), std::io::Error> {
    let mut drained = 0;
    let mut buffer = [0_u8; 8 * 1024];
    while drained < SIDECAR_STDERR_DRAIN_PER_PASS {
        match stderr.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => {
                bounded_stderr_append(capture, &buffer[..count]);
                drained += count;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == ErrorKind::WouldBlock => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn process_group_exists(pid: libc::pid_t) -> bool {
    let result = unsafe { libc::killpg(pid, 0) };
    result == 0 || std::io::Error::last_os_error().kind() == ErrorKind::PermissionDenied
}

#[cfg(not(unix))]
fn process_group_exists(_: libc::pid_t) -> bool { false }

fn terminate_owned_process_group(child: &mut Child, pid: libc::pid_t) -> Option<ExitStatus> {
    #[cfg(unix)] unsafe { libc::killpg(pid, libc::SIGTERM); }
    let grace_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < grace_deadline {
        if child.try_wait().ok().flatten().is_some() && !process_group_exists(pid) { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    #[cfg(unix)] if process_group_exists(pid) { unsafe { libc::killpg(pid, libc::SIGKILL); } }
    let hard_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < hard_deadline {
        if child.try_wait().ok().flatten().is_some() && !process_group_exists(pid) { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    child.try_wait().ok().flatten()
}

fn lifecycle_result(action: &str, status: Option<ExitStatus>, stderr: BoundedStderr, deadline_fired: bool) -> LifecycleSidecarResult {
    LifecycleSidecarResult {
        schema: "C0LifecycleSidecarResultV1",
        stage: "lifecycle",
        action: action.to_string(),
        status: status.as_ref().and_then(ExitStatus::code),
        #[cfg(unix)]
        signal: status.as_ref().and_then(ExitStatusExt::signal),
        #[cfg(not(unix))]
        signal: None,
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        stderr_truncated: stderr.truncated,
        deadline_fired,
    }
}

fn remember_lifecycle_result(result: LifecycleSidecarResult) {
    if let Ok(mut last) = c0_last_lifecycle_result().lock() { *last = Some(result); }
}

fn lifecycle_result_value() -> Option<serde_json::Value> {
    c0_last_lifecycle_result().lock().ok().and_then(|last| last.as_ref().and_then(|result| serde_json::to_value(result).ok()))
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

fn conductor_runtime_directory(_app: &AppHandle) -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|error| error.to_string()).and_then(|path| path.parent().and_then(|parent| parent.parent()).map(|contents| contents.join("Resources").join("resources")).ok_or_else(|| "Desktop executable has no resource directory".to_string()))
}

fn publish_lifecycle_observation(result: LifecycleSidecarResult) {
    remember_lifecycle_result(result.clone());
}

fn sidecar_failure_message(args: &[&str], result: &LifecycleSidecarResult) -> String {
    let outcome = if result.deadline_fired { "exceeded 30s deadline" } else if let Some(status) = result.status { return format!("connectd lifecycle {:?} failed with exit status {status}: {}", args, result.stderr.trim()); } else if let Some(signal) = result.signal { return format!("connectd lifecycle {:?} terminated by signal {signal}: {}", args, result.stderr.trim()); } else { "did not produce an exit status" };
    format!("connectd lifecycle {:?} {outcome}: {}", args, result.stderr.trim())
}

fn invoke_sidecar_process(sidecar: PathBuf, args: &[&str], data: PathBuf, socket: PathBuf, conductor_directory: Option<PathBuf>) -> Result<(), String> {
    if !sidecar.exists() {
        let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
        publish_lifecycle_observation(result);
        return Err(format!("packaged connectd sidecar is missing at {}", sidecar.display()));
    }
    let mut command = Command::new(&sidecar);
    command
        .args(["lifecycle"])
        .args(args)
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR", conductor_directory.unwrap_or_else(|| sidecar.parent().unwrap_or_else(|| std::path::Path::new(".")).to_path_buf()))
        .env("ENCLAVIS_CONNECT_DATA_DIR", data)
        .env("ENCLAVIS_CONNECT_SOCKET", socket)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} could not start: {error}", args));
        }
    };
    let mut stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            let pid = child.id() as libc::pid_t;
            let _ = terminate_owned_process_group(&mut child, pid);
            let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} did not expose stderr", args));
        }
    };
    if let Err(error) = set_nonblocking(&stderr) {
        let pid = child.id() as libc::pid_t;
        let _ = terminate_owned_process_group(&mut child, pid);
        let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
        publish_lifecycle_observation(result);
        return Err(format!("connectd lifecycle {:?} stderr capture setup failed: {error}", args));
    }
    let mut capture = BoundedStderr { bytes: Vec::with_capacity(SIDECAR_STDERR_LIMIT), truncated: false };
    let pid = child.id() as libc::pid_t;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Err(error) = drain_stderr(&mut stderr, &mut capture) {
            let _ = terminate_owned_process_group(&mut child, pid);
            let _ = drain_stderr(&mut stderr, &mut capture);
            let result = lifecycle_result(&args.join(" "), None, capture, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} stderr capture failed: {error}", args));
        }
        let status = match child.try_wait() {
            Ok(status) => status,
            Err(error) => {
                let _ = terminate_owned_process_group(&mut child, pid);
                let _ = drain_stderr(&mut stderr, &mut capture);
                let result = lifecycle_result(&args.join(" "), None, capture, false);
                publish_lifecycle_observation(result);
                return Err(format!("connectd lifecycle {:?} wait failed: {error}", args));
            }
        };
        if let Some(status) = status {
            let capture_error = drain_stderr(&mut stderr, &mut capture).err();
            if let Some(error) = capture_error {
                let _ = terminate_owned_process_group(&mut child, pid);
                let result = lifecycle_result(&args.join(" "), None, capture, false);
                publish_lifecycle_observation(result);
                return Err(format!("connectd lifecycle {:?} stderr capture failed: {error}", args));
            }
            let result = lifecycle_result(&args.join(" "), Some(status), capture, false);
            let success = result.status == Some(0);
            publish_lifecycle_observation(result.clone());
            if !success { return Err(sidecar_failure_message(args, &result)); }
            return Ok(());
        }
        if Instant::now() >= deadline {
            let status = terminate_owned_process_group(&mut child, pid);
            let capture_error = drain_stderr(&mut stderr, &mut capture).err();
            let result = lifecycle_result(&args.join(" "), if capture_error.is_some() { None } else { status }, capture, true);
            let exited = result.status.is_some() || result.signal.is_some();
            publish_lifecycle_observation(result.clone());
            if let Some(error) = capture_error { return Err(format!("connectd lifecycle {:?} stderr capture failed after deadline: {error}", args)); }
            if !exited { return Err(format!("connectd lifecycle {:?} blocked: sidecar exceeded 30s deadline and did not exit after SIGTERM/SIGKILL", args)); }
            return Err(sidecar_failure_message(args, &result));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn invoke_sidecar(app: &AppHandle, args: &[&str]) -> Result<(), String> {
    let sidecar = sidecar_path(app)?;
    invoke_sidecar_process(sidecar, args, data_dir()?, socket_path()?, Some(conductor_runtime_directory(app)?))
}

#[tauri::command]
fn connect_lifecycle(app: AppHandle, action: String) -> Result<(), String> {
    let args = lifecycle_args(&action).ok_or_else(|| "unsupported Connect lifecycle action".to_string())?;
    invoke_sidecar(&app, args)
}

#[tauri::command]
// Private Desktop host continuation for the single workbench.open Product
// Control action. It converts a native folder selection into an opaque handle;
// raw paths never enter the UI or browser control envelope.
fn connect_workbench_open(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let agent_kind = command.get("agentKind").and_then(serde_json::Value::as_str).ok_or_else(|| "invalid Connect Workbench harness".to_string())?;
    #[cfg(target_os = "macos")]
    let folder = {
        let marker = MainThreadMarker::new().ok_or_else(|| "Workbench folder picker requires the macOS main thread".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Err("workbench_folder_selection_cancelled".to_string()); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "workbench_folder_selection_empty".to_string())?;
        url.path().ok_or_else(|| "workbench_folder_selection_invalid".to_string())?.to_string()
    };
    #[cfg(not(target_os = "macos"))]
    let folder = return Err("unsupported_host".to_string());
    let folder_body = serde_json::json!({ "folderPath": folder }).to_string();
    let issued = control_request_within(&control_post_request("/v1/control/workbench/folder", &folder_body)?, COMMAND_TIMEOUT)?;
    let handle = issued.get("folderHandle").and_then(serde_json::Value::as_str).ok_or_else(|| "workbench_folder_handle_missing".to_string())?;
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "workbench.open", "operation": "commit", "input": { "folderHandle": handle, "agentKind": agent_kind } }).to_string();
    control_request_within(&control_post_request("/v1/control/action", &body)?, COMMAND_TIMEOUT)
}

// Private Desktop continuation for a loose local Skill. Finder supplies the
// filesystem path to this native process; JavaScript receives only the
// redacted Packages owner plan and later commits that same bound plan.
fn skill_import_review(plan: serde_json::Value, label: &str) -> Result<serde_json::Value, String> {
    if plan.get("status").and_then(serde_json::Value::as_str) != Some("ready") {
        return Ok(plan);
    }
    let manifest = plan.get("manifest").and_then(serde_json::Value::as_object)
        .ok_or_else(|| "The Skill owner returned an invalid review plan.".to_string())?;
    let contributions = manifest.get("contributions").and_then(serde_json::Value::as_array)
        .map(|entries| entries.iter().map(|entry| serde_json::json!({
            "kind": entry.get("kind"),
            "contributionId": entry.get("contributionId"),
            "name": entry.get("name"),
            "description": entry.get("description"),
            "fileCount": entry.get("files").and_then(serde_json::Value::as_array).map(Vec::len).unwrap_or(0)
        })).collect::<Vec<_>>()).unwrap_or_default();
    let projection_targets = plan.get("projectionTargets").and_then(serde_json::Value::as_array)
        .map(|targets| targets.iter().map(|target| serde_json::json!({
            "contributionId": target.get("contributionId"),
            "attachmentId": target.get("attachmentId"),
            "attachmentGeneration": target.get("attachmentGeneration"),
            "consumerAttachmentGenerations": target.get("consumerAttachmentGenerations")
        })).collect::<Vec<_>>()).unwrap_or_default();
    Ok(serde_json::json!({
        "schema": plan.get("schema"),
        "status": "ready",
        "planId": plan.get("planId"),
        "planDigest": plan.get("planDigest"),
        "expiresAt": plan.get("expiresAt"),
        "label": label,
        "package": {
            "packageId": manifest.get("packageId"),
            "revision": manifest.get("revision"),
            "label": manifest.get("label"),
            "license": manifest.get("license"),
            "rootSha256": manifest.get("rootSha256"),
            "source": { "kind": "local_directory", "provenance": "Selected in Finder" },
            "contributions": contributions
        },
        "projectionTargets": projection_targets
    }))
}

#[tauri::command]
fn connect_skill_import() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    let folder = {
        let marker = MainThreadMarker::new().ok_or_else(|| "The Skill folder picker requires the macOS main thread.".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Err("skill_folder_selection_cancelled".to_string()); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "No Skill folder was selected.".to_string())?;
        let selected = PathBuf::from(url.path().ok_or_else(|| "The selected Skill folder is invalid.".to_string())?.to_string());
        selected.canonicalize().map_err(|_| "Connect could not read the selected Skill folder.".to_string())?
    };
    #[cfg(not(target_os = "macos"))]
    let folder: PathBuf = return Err("unsupported_host".to_string());
    if !folder.is_dir() { return Err("Choose a folder that contains SKILL.md.".to_string()); }
    let skill = folder.join("SKILL.md");
    if !skill.is_file() { return Err("That folder has no SKILL.md in it.".to_string()); }
    let label = folder.file_name().and_then(|value| value.to_str()).filter(|value| !value.is_empty()).ok_or_else(|| "The selected Skill folder has no usable name.".to_string())?;
    let root_path = folder.to_string_lossy();
    let body = serde_json::json!({
        "schema": "connect.control.v1",
        "actionId": "packages.install",
        "operation": "prepare",
        "input": {
            "kind": "install",
            "source": { "kind": "local_directory", "rootPath": root_path, "locator": format!("file://{}", root_path) },
            "label": label,
            "license": "unknown",
            "desiredState": "enabled"
        }
    }).to_string();
    let plan = control_request_within(&control_post_request("/v1/control/action", &body)?, COMMAND_TIMEOUT)
        .map_err(|error| if error == "internal_error" { "The selected folder is not a valid Skill. Check SKILL.md and choose it again.".to_string() } else { error })?;
    skill_import_review(plan, label)
}

#[tauri::command(rename_all = "camelCase")]
fn connect_usage_export(name: String, body: String, media_type: String) -> Result<String, String> {
    let valid_suffix = (media_type == "text/csv" && name.ends_with(".csv"))
        || (media_type == "application/json" && name.ends_with(".json"));
    let valid_name = name.starts_with("connect-usage-") && name.len() <= 128
        && name.chars().all(|value| value.is_ascii_alphanumeric() || matches!(value, '-' | '_' | '.'));
    if !valid_suffix || !valid_name || body.len() > 8 * 1024 * 1024 {
        return Err("Connect refused an invalid usage export.".to_string());
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "Connect could not locate Downloads.".to_string())?;
    let downloads = home.join("Downloads");
    if !downloads.is_dir() { return Err("Connect could not locate Downloads.".to_string()); }
    let dot = name.rfind('.').ok_or_else(|| "Connect refused an invalid usage export.".to_string())?;
    let (stem, extension) = name.split_at(dot);
    for attempt in 0..10_000_u32 {
        let candidate = downloads.join(if attempt == 0 { name.clone() } else { format!("{stem}-{attempt}{extension}") });
        match OpenOptions::new().write(true).create_new(true).open(candidate) {
            Ok(mut file) => {
                file.write_all(body.as_bytes()).and_then(|_| file.sync_all()).map_err(|_| "Connect could not write that usage export.".to_string())?;
                return Ok("saved".to_string());
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("Connect could not write that usage export.".to_string()),
        }
    }
    Err("Connect could not choose a unique export name.".to_string())
}

/// How long the window waits on one command. It is what the daemon holds itself
/// to, not a guess: the daemon gives each of the two agent checks three minutes
/// of its own, and it gives up on a change that has waited more than half a
/// minute for its turn rather than starting one it cannot finish in time.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(420);

#[tauri::command]
fn connect_control(app: AppHandle, envelope: serde_json::Value) -> Result<serde_json::Value, String> {
    let object = envelope.as_object().ok_or_else(|| "invalid Product Control envelope".to_string())?;
    if object.get("schema").and_then(serde_json::Value::as_str) != Some("connect.control.v1") {
        return Err("invalid Product Control envelope".to_string());
    }
    if object.get("actionId").and_then(serde_json::Value::as_str) == Some("workbench.open") && object.get("operation").and_then(serde_json::Value::as_str) == Some("commit") {
        if let Some(input) = envelope.get("input").and_then(serde_json::Value::as_object) {
            if let Some(agent_kind) = input.get("agentKind").and_then(serde_json::Value::as_str) {
                if !agent_kind.is_empty() && agent_kind.len() <= 256 && input.keys().all(|key| key == "agentKind") {
                    return connect_workbench_open(serde_json::json!({ "agentKind": agent_kind }));
                }
            }
        }
    }
    if object.get("actionId").and_then(serde_json::Value::as_str) == Some("product.lifecycle") {
        let action = object.get("input").and_then(|input| input.get("action")).and_then(serde_json::Value::as_str).ok_or_else(|| "invalid Connect lifecycle action".to_string())?;
        if connect_lifecycle(app, action.to_string()).is_err() {
            let status_body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "product.status", "operation": "query", "input": {} }).to_string();
            let running = control_post_request("/v1/control/action", &status_body)
                .and_then(|request| control_request_within(&request, Duration::from_secs(2)))
                .is_ok();
            let terminal = if running { "ready" } else { "stopped" };
            let reason = if action == "restart" { "restart_failed" } else if action == "start" { "start_failed" } else { "stop_failed" };
            return Ok(serde_json::json!({
                "schema": "LifecycleAcceptedV1",
                "action": action,
                "terminal": terminal,
                "status": "failed",
                "reason": reason,
                "recovery": if running { "retry" } else { "start" }
            }));
        }
        let terminal = if action == "stop" { "stopped" } else if action == "start" || action == "restart" { "ready" } else { "settling" };
        return Ok(serde_json::json!({ "schema": "LifecycleAcceptedV1", "action": action, "terminal": terminal }));
    }
    let body = serde_json::to_string(&envelope).map_err(|_| "invalid Product Control envelope".to_string())?;
    control_request_within(&control_post_request("/v1/control/action", &body)?, COMMAND_TIMEOUT)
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
    #[cfg(all(debug_assertions, feature = "wdio"))]
    let builder = builder.plugin(tauri_plugin_wdio::init());
    #[cfg(all(debug_assertions, feature = "wdio"))]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    builder
        .setup(|app| {
            C0_UI_BUILD_SHA256.set(UI_BUILD_SHA256.to_string()).map_err(|_| std::io::Error::other("C0 UI build digest was initialized more than once"))?;
            let window = app.get_webview_window("main").ok_or_else(|| std::io::Error::other("Connect window is unavailable"))?;
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                if let Err(error) = invoke_sidecar(&app.handle(), &["start"]) {
                    eprintln!("Connect startup failed; showing the diagnostic window: {error}");
                }
            }
            if let Some(action) = C0_LIFECYCLE_ACTION.get() {
                let args = lifecycle_args(action).ok_or_else(|| std::io::Error::other("unsupported C0 lifecycle action"))?;
                if let Err(error) = invoke_sidecar(&app.handle(), args) {
                    eprintln!("Connect lifecycle failed; showing the diagnostic window: {error}");
                }
            }
            window.show().map_err(std::io::Error::other)?;
            window.set_focus().map_err(std::io::Error::other)?;
            Ok(())
        })
        // The web view does not always say when its window is looked at again,
        // so the shell tells it, and the window reads Connect's state afresh.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Focused(true) = event {
                if let Some(view) = window.app_handle().get_webview_window(window.label()) {
                    let _ = view.eval("window.dispatchEvent(new Event('connect-shown'))");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![connect_lifecycle, connect_control, connect_skill_import, connect_usage_export, authorization::connect_open_authorization, room_folder::connect_choose_project_folder, room_folder::connect_reveal_project_folder, workspace_folder::connect_workspace_folder, service_state::connect_service_state, service_state::connect_open_log, service_state::connect_relaunch, report_rendered_frame])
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
        assert!(super::control_post_request(&format!("/v1/control/{}/apply", "connections"), &"a".repeat(8 * 1024 + 1)).is_err());
    }

    #[test]
    fn webview_lifecycle_actions_are_exactly_the_generated_contract() {
        for (action, expected) in [("stop", vec!["stop"]), ("start", vec!["start"]), ("restart", vec!["restart"]), ("uninstall-preserve", vec!["uninstall", "--preserve"]), ("uninstall-remove", vec!["uninstall", "--remove"])] {
            assert_eq!(super::lifecycle_args(action).map(|args| args.to_vec()), Some(expected));
        }
        for action in ["install", "unknown"] {
            assert!(super::lifecycle_args(action).is_none(), "webview action {action} must be rejected");
        }
    }

    #[test]
    fn lifecycle_failure_retains_action_status_and_bounded_stderr() {
        let status = std::process::Command::new("/bin/sh").args(["-c", "exit 7"]).status().expect("shell should exit");
        let result = super::lifecycle_result("uninstall --remove", Some(status), super::BoundedStderr { bytes: b"refusal".to_vec(), truncated: false }, false);
        assert_eq!(result.stage, "lifecycle");
        assert_eq!(result.action, "uninstall --remove");
        assert_eq!(result.status, Some(7));
        assert_eq!(result.signal, None);
        assert_eq!(result.stderr, "refusal");
        assert!(!result.deadline_fired);
    }

    #[test]
    fn sidecar_stderr_is_drained_continuously_and_capped() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "i=0; while [ $i -lt 10000 ]; do printf 'sidecar-error-%s\\n' $i >&2; i=$((i + 1)); done"])
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("shell should start");
        let mut stderr = child.stderr.take().expect("stderr should be piped");
        super::set_nonblocking(&stderr).expect("stderr should support nonblocking capture");
        let mut capture = super::BoundedStderr { bytes: Vec::new(), truncated: false };
        loop {
            super::drain_stderr(&mut stderr, &mut capture).expect("stderr drain should succeed");
            if child.try_wait().expect("shell should be waitable").is_some() { break; }
        }
        super::drain_stderr(&mut stderr, &mut capture).expect("final stderr drain should succeed");
        assert_eq!(capture.bytes.len(), super::SIDECAR_STDERR_LIMIT);
        assert!(capture.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn configured_sidecar_process_is_its_own_process_group_leader() {
        let directory = std::env::temp_dir().join(format!("enclavis-connect-sidecar-group-{}", std::process::id()));
        let sidecar = directory.join("helper.sh");
        std::fs::create_dir_all(&directory).expect("test directory should be created");
        std::fs::write(&sidecar, b"#!/bin/sh\ntest \"$(ps -o pgid= -p $$ | tr -d ' ')\" = \"$$\"\n").expect("helper should be written");
        let mut permissions = std::fs::metadata(&sidecar).expect("helper metadata should be readable").permissions();
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(0o700);
        std::fs::set_permissions(&sidecar, permissions).expect("helper should be executable");
        let result = super::invoke_sidecar_process(sidecar, &[], directory.clone(), directory.join("connectd.sock"), None);
        std::fs::remove_dir_all(&directory).expect("test directory should be removed");
        assert!(result.is_ok(), "sidecar should observe a PGID equal to its PID: {result:?}");
    }

}
