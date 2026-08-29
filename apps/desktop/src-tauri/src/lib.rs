#[cfg(all(feature = "wdio", any(feature = "shipping", not(debug_assertions))))]
const WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the wdio test feature must never be enabled in a shipping or non-debug build";

mod authorization;

use std::io::{ErrorKind, Read, Write};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, ChildStderr, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::fs::{self, OpenOptions};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};
use sha2::Digest;

#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
use objc2::{AnyThread, MainThreadMarker};
#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSOpenPanel, NSModalResponseOK};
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
const UI_ASSET_NAMES: [&str; 8] = ["index.html", "app.js", "preset-directory.js", "render.js", "styles.css", "refresh-controller.js", "model-provider-directory.js", "oauth-public-clients.js"];
// Produced from the exact shared UI bytes by build.rs. Referencing it below
// makes a frontend-only change rebuild the Tauri context that embeds assets.
const UI_BUILD_FINGERPRINT: &str = env!("ENCLAVIS_UI_BUILD_FINGERPRINT");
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

fn publish_lifecycle_observation(result: LifecycleSidecarResult) {
    remember_lifecycle_result(result.clone());
}

fn sidecar_failure_message(args: &[&str], result: &LifecycleSidecarResult) -> String {
    let outcome = if result.deadline_fired { "exceeded 30s deadline" } else if let Some(status) = result.status { return format!("connectd lifecycle {:?} failed with exit status {status}: {}", args, result.stderr.trim()); } else if let Some(signal) = result.signal { return format!("connectd lifecycle {:?} terminated by signal {signal}: {}", args, result.stderr.trim()); } else { "did not produce an exit status" };
    format!("connectd lifecycle {:?} {outcome}: {}", args, result.stderr.trim())
}

fn invoke_sidecar_process(sidecar: PathBuf, args: &[&str], data: PathBuf, socket: PathBuf) -> Result<(), String> {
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
    invoke_sidecar_process(sidecar, args, data_dir()?, socket_path()?)
}

#[tauri::command]
fn connect_lifecycle(app: AppHandle, action: String) -> Result<(), String> {
    let args = lifecycle_args(&action).ok_or_else(|| "unsupported Connect lifecycle action".to_string())?;
    invoke_sidecar(&app, args)
}

/// Sends one bounded request to the one local `connectd` over its owned socket
/// and returns the parsed body. The window keeps no product state of its own, so
/// every answer it shows comes from the daemon that owns it.
fn control_request(request: &[u8]) -> Result<serde_json::Value, String> {
    control_request_within(request, Duration::from_secs(5))
}

/// The window waits as long as the daemon may honestly take. Reading the owner
/// snapshot is quick. A command is not: connecting an upstream is a real network
/// call, and attaching an agent runs that agent's own binary twice and waits for
/// both calls to arrive. Giving up early would leave the owner told nothing
/// while the daemon carried on and finished the change.
fn control_request_within(request: &[u8], timeout: Duration) -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    stream.set_write_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.write_all(request).map_err(|error| error.to_string())?;
    let mut response = Vec::with_capacity(4096);
    let mut limited = stream.take(1_048_577);
    limited.read_to_end(&mut response).map_err(|error| error.to_string())?;
    if response.len() > 1_048_576 { return Err("connectd response exceeded 1 MiB".to_string()); }
    let response = String::from_utf8(response).map_err(|error| error.to_string())?;
    control_answer(&response)
}

/// Reads one answer from the daemon.
///
/// A status the daemon did not call a success is an error here too. The loopback
/// page already refuses one, so without this the same fault would take two
/// different paths: the page would show it, and the window would hand the error
/// body on as though it were the plan the owner asked for. Only the daemon's own
/// error name is carried out, never the body, which is on the same wire as a key.
pub(crate) fn control_answer(response: &str) -> Result<serde_json::Value, String> {
    let (head, body) = response.split_once("\r\n\r\n").ok_or_else(|| "invalid connectd response".to_string())?;
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "invalid connectd response".to_string())?;
    let value: serde_json::Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
    if !(200..300).contains(&status) {
        return Err(value.get("error").and_then(serde_json::Value::as_str).unwrap_or("connectd refused that request").to_string());
    }
    Ok(value)
}

/// Builds the POST for a command path. The body can carry an API key on its way
/// to the daemon, so it is never written to a log, a title or an error string.
pub(crate) fn control_post_request(path: &str, body: &str) -> Result<Vec<u8>, String> {
    if !matches!(path, "/v1/control/connections/prepare" | "/v1/control/connections/apply" | "/v1/control/agents/prepare" | "/v1/control/agents/apply" | "/v1/control/packages/prepare" | "/v1/control/packages/apply" | "/v1/control/invocations/resume" | "/v1/control/apps/open" | "/v1/control/apps/read" | "/v1/control/workbench/folder" | "/v1/control/workbench/open") { return Err("unsupported connectd command path".to_string()); }
    if body.len() > 8 * 1024 { return Err("connectd command exceeded 8 KiB".to_string()); }
    Ok(format!("POST {path} HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).into_bytes())
}

#[tauri::command]
fn connect_status() -> Result<serde_json::Value, String> {
    control_request(b"GET /v1/control/status HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n")
}

#[cfg(target_os = "macos")]
async fn choose_workbench_folder(app: &AppHandle) -> Result<Option<String>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| {
            let marker = MainThreadMarker::new().ok_or_else(|| "native_folder_picker_unavailable".to_string())?;
            let panel = NSOpenPanel::openPanel(marker);
            panel.setCanChooseDirectories(true);
            panel.setCanChooseFiles(false);
            panel.setAllowsMultipleSelection(false);
            panel.setResolvesAliases(true);
            if panel.runModal() != NSModalResponseOK { return Ok(None); }
            let url = panel.URLs().firstObject().ok_or_else(|| "native_folder_picker_unavailable".to_string())?;
            Ok(url.path().map(|path| path.to_string()))
        })();
        let _ = sender.send(result);
    }).map_err(|error| error.to_string())?;
    tokio::time::timeout(Duration::from_secs(60), receiver)
        .await
        .map_err(|_| "native_folder_picker_unavailable".to_string())?
        .map_err(|_| "native_folder_picker_unavailable".to_string())?
}

#[cfg(not(target_os = "macos"))]
fn connect_workbench_unsupported() -> serde_json::Value {
    serde_json::json!({ "schema": "WorkbenchOpenResultV1", "status": "unsupported", "reason": "unsupported_host" })
}

async fn workbench_control_request(request: Vec<u8>) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || control_request_within(&request, COMMAND_TIMEOUT))
        .await
        .map_err(|error| format!("Workbench control request worker failed: {error}"))?
}

/// Native Workbench commands enter through the same authenticated daemon socket
/// as every other Desktop mutation. The host only focuses an already-running
/// compatible Herdr pane; it never starts Herdr or an agent.
#[tauri::command]
async fn connect_workbench_open_agent_pane(app: AppHandle, agent_id: String) -> Result<serde_json::Value, String> {
    #[cfg(not(target_os = "macos"))]
    { let _ = agent_id; return Ok(connect_workbench_unsupported()); }
    #[cfg(target_os = "macos")]
    {
        let folder = match choose_workbench_folder(&app).await? {
            Some(folder) => folder,
            None => return Ok(serde_json::json!({ "schema": "WorkbenchOpenResultV1", "status": "unavailable", "reason": "folder_not_selected" })),
        };
        let folder_body = serde_json::json!({ "path": folder }).to_string();
        let folder_result = workbench_control_request(control_post_request("/v1/control/workbench/folder", &folder_body)?).await?;
        if folder_result.get("status").and_then(serde_json::Value::as_str) != Some("ready") { return Ok(folder_result); }
        let handle = folder_result.get("handle").and_then(serde_json::Value::as_str).ok_or_else(|| "invalid Workbench folder handle".to_string())?;
        let open_body = serde_json::json!({ "agentId": agent_id, "handle": handle }).to_string();
        workbench_control_request(control_post_request("/v1/control/workbench/open", &open_body)?).await
    }
}

/// How long the window waits on one command. It is what the daemon holds itself
/// to, not a guess: the daemon gives each of the two agent checks three minutes
/// of its own, and it gives up on a change that has waited more than half a
/// minute for its turn rather than starting one it cannot finish in time.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(420);

#[tauri::command]
fn connect_connection_prepare(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::to_string(&command).map_err(|_| "invalid Connect command".to_string())?;
    control_request_within(&control_post_request("/v1/control/connections/prepare", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_package_recipe_prepare(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::to_string(&command).map_err(|_| "invalid Connect Package recipe command".to_string())?;
    control_request_within(&control_post_request("/v1/control/package-recipes/prepare", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_connection_apply(plan_id: String, plan_digest: String, decision: String) -> Result<serde_json::Value, String> {
    if decision != "approve" && decision != "deny" { return Err("invalid Connect owner decision".to_string()); }
    let body = serde_json::json!({ "planId": plan_id, "planDigest": plan_digest, "decision": decision }).to_string();
    control_request_within(&control_post_request("/v1/control/connections/apply", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_agent_prepare(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::to_string(&command).map_err(|_| "invalid Connect command".to_string())?;
    control_request_within(&control_post_request("/v1/control/agents/prepare", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_agent_apply(plan_id: String, plan_digest: String, decision: String) -> Result<serde_json::Value, String> {
    if decision != "approve" && decision != "deny" { return Err("invalid Connect owner decision".to_string()); }
    let body = serde_json::json!({ "planId": plan_id, "planDigest": plan_digest, "decision": decision }).to_string();
    control_request_within(&control_post_request("/v1/control/agents/apply", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_package_prepare(command: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::to_string(&command).map_err(|_| "invalid Connect Package command".to_string())?;
    control_request_within(&control_post_request("/v1/control/packages/prepare", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_package_apply(plan_id: String, plan_digest: String, decision: String, recovery_choice: Option<String>) -> Result<serde_json::Value, String> {
    if decision != "approve" && decision != "deny" { return Err("invalid Connect owner decision".to_string()); }
    if let Some(choice) = recovery_choice.as_deref() {
        if choice != "complete_original_generation" && choice != "rollback_original_generation" { return Err("invalid Connect recovery choice".to_string()); }
    }
    let mut body = serde_json::json!({ "planId": plan_id, "planDigest": plan_digest, "decision": decision });
    if let Some(choice) = recovery_choice { body["recoveryChoice"] = serde_json::Value::String(choice); }
    let body = body.to_string();
    control_request_within(&control_post_request("/v1/control/packages/apply", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_invocation_resume(invocation_id: String, continuation_id: String, decision: String) -> Result<serde_json::Value, String> {
    if decision != "approve" && decision != "deny" { return Err("invalid Connect owner decision".to_string()); }
    let body = serde_json::json!({ "invocationId": invocation_id, "continuationId": continuation_id, "decision": decision }).to_string();
    control_request_within(&control_post_request("/v1/control/invocations/resume", &body)?, COMMAND_TIMEOUT)
}

#[tauri::command]
fn connect_mcp_app_open(artifact_id: String) -> Result<serde_json::Value, String> {
    if artifact_id.len() != 36 || !artifact_id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-') { return Err("invalid Connect app artifact ID".to_string()); }
    let body = serde_json::json!({ "artifactId": artifact_id.to_ascii_lowercase() }).to_string();
    control_request_within(&control_post_request("/v1/control/apps/open", &body)?, COMMAND_TIMEOUT)
}
#[tauri::command]
fn connect_mcp_app_read(bridge_token: String, artifact_id: String) -> Result<serde_json::Value, String> { if bridge_token.len() != 43 || !bridge_token.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-') || artifact_id.len() != 36 || !artifact_id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-') { return Err("invalid Connect app bridge request".to_string()); } let body = serde_json::json!({ "bridgeToken": bridge_token, "artifactId": artifact_id.to_ascii_lowercase() }).to_string(); control_request_within(&control_post_request("/v1/control/apps/read", &body)?, COMMAND_TIMEOUT) }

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

fn resolved_ui_digest<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    let mut digest = sha2::Sha256::new();
    for (index, name) in UI_ASSET_NAMES.iter().enumerate() {
        let asset = app.asset_resolver().get((*name).to_string()).ok_or_else(|| format!("Tauri asset resolver could not resolve {name}"))?;
        if index > 0 { digest.update([0]); }
        digest.update(name.as_bytes());
        digest.update([0]);
        digest.update(asset.bytes());
    }
    Ok(format!("{:x}", digest.finalize()))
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
            C0_UI_BUILD_SHA256.set(resolved_ui_digest(&app.handle()).map_err(std::io::Error::other)?).map_err(|_| std::io::Error::other("C0 UI build digest was initialized more than once"))?;
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                // A newer or otherwise foreign Connect database must not turn
                // an ordinary desktop launch into an abort. The sidecar has
                // already recorded its bounded refusal; leave the window up
                // so the user can see the unavailable-owner state and choose
                // an explicit lifecycle action without touching that data.
                if let Err(error) = invoke_sidecar(&app.handle(), &["install"]) {
                    eprintln!("connectd automatic install unavailable: {error}");
                }
            }
            if let Some(action) = C0_LIFECYCLE_ACTION.get() {
                let args = lifecycle_args(action).ok_or_else(|| std::io::Error::other("unsupported C0 lifecycle action"))?;
                invoke_sidecar(&app.handle(), args).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![connect_lifecycle, connect_status, connect_workbench_open_agent_pane, connect_connection_prepare, connect_package_recipe_prepare, connect_connection_apply, authorization::connect_open_authorization, connect_agent_prepare, connect_agent_apply, connect_package_prepare, connect_package_apply, connect_invocation_resume, connect_mcp_app_open, connect_mcp_app_read, report_rendered_frame])
        .run(app_context())
        .expect("error while running Enclavis Connect Desktop");
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::accept_reported_generation;
    use super::RenderedFrameStatus;
    use super::{app_context, UI_ASSET_NAMES};
    use tauri::utils::assets::AssetKey;
    use tauri::utils::config::DisabledCspModificationKind;

    #[test]
    fn a_refused_command_is_an_error_and_not_an_answer() {
        let ok = super::control_answer("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"status\":\"ready\"}");
        assert_eq!(ok.expect("a success is an answer")["status"], "ready");
        let refused = super::control_answer("HTTP/1.1 500 Internal Server Error\r\ncontent-type: application/json\r\n\r\n{\"error\":\"internal_error\"}");
        assert_eq!(refused.expect_err("a fault is not an answer"), "internal_error");
        let invalid = super::control_answer("HTTP/1.1 400 Bad Request\r\n\r\n{\"error\":\"invalid_agent_command\"}");
        assert_eq!(invalid.expect_err("a refusal is not an answer"), "invalid_agent_command");
        assert!(super::control_answer("HTTP/1.1 200 OK\r\n\r\nnot json").is_err());
        assert!(super::control_answer("no head or body").is_err());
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
        let ok = super::control_post_request("/v1/control/connections/prepare", "{\"kind\":\"add_model\"}").expect("known path");
        let text = String::from_utf8(ok).expect("ascii request");
        assert!(text.starts_with("POST /v1/control/connections/prepare HTTP/1.1\r\n"));
        assert!(text.contains("content-length: 20\r\n"));
        assert!(text.ends_with("\r\n\r\n{\"kind\":\"add_model\"}"));
        assert!(super::control_post_request("/v1/control/invocations/resume", "{}").is_ok()); assert!(super::control_post_request("/v1/control/apps/open", "{}").is_ok()); assert!(super::control_post_request("/v1/control/apps/read", "{}").is_ok());
        for path in ["/v1/control/status", "/v1/control/lifecycle", "/v1/control/connections/prepare/../status", ""] {
            assert!(super::control_post_request(path, "{}").is_err(), "path {path} must be refused");
        }
        assert!(super::control_post_request("/v1/control/connections/apply", &"a".repeat(8 * 1024 + 1)).is_err());
    }

    #[test]
    fn webview_lifecycle_actions_are_exactly_the_generated_contract() {
        for (action, expected) in [("stop", vec!["stop"]), ("uninstall-preserve", vec!["uninstall", "--preserve"]), ("uninstall-remove", vec!["uninstall", "--remove"])] {
            assert_eq!(super::lifecycle_args(action).map(|args| args.to_vec()), Some(expected));
        }
        for action in ["install", "start", "unknown"] {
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
        let result = super::invoke_sidecar_process(sidecar, &[], directory.clone(), directory.join("connectd.sock"));
        std::fs::remove_dir_all(&directory).expect("test directory should be removed");
        assert!(result.is_ok(), "sidecar should observe a PGID equal to its PID: {result:?}");
    }

    #[test]
    #[ignore]
    fn production_context_embeds_exact_ui_source_bytes() {
        assert!(!tauri::is_dev());
        let context = app_context();
        assert!(context.config().app.security.csp.is_some());
        assert_eq!(context.config().app.security.dangerous_disable_asset_csp_modification, DisabledCspModificationKind::Flag(false));
        let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src");
        for name in UI_ASSET_NAMES {
            let source = std::fs::read(source_root.join(name)).expect("UI source asset must be readable");
            let embedded = context.assets().get(&AssetKey::from(name)).expect("UI asset must be embedded");
            let embedded = embedded.as_ref();
            // Tauri's CSP pass relocates terminal index.html whitespace; all product bytes still compare exactly.
            let canonical = |bytes: &[u8]| -> Vec<u8> {
                if name != "index.html" { return bytes.to_vec(); }
                let close = b"</body></html>";
                let Some(position) = bytes.windows(close.len()).rposition(|window| window == close) else { return bytes.to_vec(); };
                let mut output = bytes[..position].to_vec();
                while output.last().is_some_and(u8::is_ascii_whitespace) { output.pop(); }
                output.extend_from_slice(close);
                output
            };
            let source = canonical(&source);
            let embedded = canonical(embedded);
            let first_difference = source.iter().zip(embedded.iter()).position(|(left, right)| left != right).or_else(|| (source.len() != embedded.len()).then_some(source.len().min(embedded.len())));
            assert!(first_difference.is_none(), "{name} differs after Tauri's documented index trailer normalization: source length {}, embedded length {}, first differing offset {:?}", source.len(), embedded.len(), first_difference);
        }
    }
}
