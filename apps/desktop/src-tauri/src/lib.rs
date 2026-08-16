use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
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
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSData, NSError, NSString};
#[cfg(target_os = "macos")]
use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

include!(concat!(env!("OUT_DIR"), "/lifecycle_actions.rs"));

static C0_OBSERVATION_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_SCREENSHOT_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_LIFECYCLE_ACTION: OnceLock<String> = OnceLock::new();
static C0_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static C0_SOCKET_PATH: OnceLock<PathBuf> = OnceLock::new();
static C0_OBSERVATION_STATE: OnceLock<Mutex<C0ObservationState>> = OnceLock::new();
const UI_ASSET_NAMES: [&str; 5] = ["index.html", "app.js", "render.js", "styles.css", "refresh-controller.js"];

#[derive(Default)]
struct C0ObservationState {
    title: String,
    indicator_state: Option<String>,
    rendered_text: String,
    indicator_color: Option<String>,
    status_snapshot: Option<serde_json::Value>,
    refresh_count: u64,
    screenshot_in_flight: bool,
    screenshot_complete: bool,
    screenshot_captured_at_refresh_count: Option<u64>,
    screenshot_bytes: Option<usize>,
    screenshot_sha256: Option<String>,
    content_non_blank: Option<bool>,
    screenshot_error: Option<String>,
    ui_build_sha256: Option<String>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum RenderedFrameStatus {
    Healthy { status_snapshot: serde_json::Value },
    Unavailable { reason: String },
}

fn c0_observation_state() -> &'static Mutex<C0ObservationState> {
    C0_OBSERVATION_STATE.get_or_init(|| Mutex::new(C0ObservationState::default()))
}

fn c0_observation_payload(error: Option<String>, screenshot_path: Option<&PathBuf>) -> serde_json::Value {
    let state = c0_observation_state().lock().expect("C0 observation state mutex poisoned");
    let error = error.or_else(|| state.screenshot_error.clone());
    let fields = serde_json::json!({
        "process_id": std::process::id(),
        "title": state.title,
        "indicator_state": state.indicator_state,
        "rendered_text": state.rendered_text,
        "indicator_color": state.indicator_color,
        "status_snapshot": state.status_snapshot,
        "refresh_count": state.refresh_count,
        "screenshot_captured_at_refresh_count": state.screenshot_captured_at_refresh_count,
        "screenshot_path": screenshot_path.map(|path| path.to_string_lossy().to_string()),
        "screenshot_bytes": state.screenshot_bytes,
        "screenshot_sha256": state.screenshot_sha256,
        "content_non_blank": state.content_non_blank,
        "ui_build_sha256": state.ui_build_sha256,
    });
    if let Some(error) = error {
         serde_json::json!({ "schema": "C0RenderedWindowErrorV2", "process_id": fields["process_id"], "title": fields["title"], "indicator_state": fields["indicator_state"], "rendered_text": fields["rendered_text"], "indicator_color": fields["indicator_color"], "status_snapshot": fields["status_snapshot"], "refresh_count": fields["refresh_count"], "screenshot_captured_at_refresh_count": fields["screenshot_captured_at_refresh_count"], "screenshot_path": fields["screenshot_path"], "screenshot_bytes": fields["screenshot_bytes"], "screenshot_sha256": fields["screenshot_sha256"], "content_non_blank": fields["content_non_blank"], "ui_build_sha256": fields["ui_build_sha256"], "error": error })
    } else {
         serde_json::json!({ "schema": "C0RenderedWindowV2", "process_id": fields["process_id"], "title": fields["title"], "indicator_state": fields["indicator_state"], "rendered_text": fields["rendered_text"], "indicator_color": fields["indicator_color"], "status_snapshot": fields["status_snapshot"], "refresh_count": fields["refresh_count"], "screenshot_captured_at_refresh_count": fields["screenshot_captured_at_refresh_count"], "screenshot_path": fields["screenshot_path"], "screenshot_bytes": fields["screenshot_bytes"], "screenshot_sha256": fields["screenshot_sha256"], "content_non_blank": fields["content_non_blank"], "ui_build_sha256": fields["ui_build_sha256"] })
    }
}

fn write_c0_observation(error: Option<String>, screenshot_path: Option<&PathBuf>) {
    if let Some(path) = C0_OBSERVATION_PATH.get() {
        let payload = c0_observation_payload(error, screenshot_path);
        let _ = std::fs::write(path, serde_json::to_vec(&payload).unwrap_or_default());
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

fn invoke_sidecar(app: &AppHandle, args: &[&str]) -> Result<(), String> {
    let sidecar = sidecar_path(app)?;
    if !sidecar.exists() { return Err(format!("packaged connectd sidecar is missing at {}", sidecar.display())); }
    let mut command = Command::new(&sidecar);
    command
        .args(["lifecycle"])
        .args(args)
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_DATA_DIR", data_dir()?)
        .env("ENCLAVIS_CONNECT_SOCKET", socket_path()?)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    unsafe { command.pre_exec(|| { if libc::setsid() == -1 { return Err(std::io::Error::last_os_error()); } Ok(()) }); }
    let mut child = command.spawn().map_err(|error| format!("connectd lifecycle {:?} could not start: {error}", args))?;
    let pid = child.id() as libc::pid_t;
    let service_identity = format!("tauri-sidecar:{}", sidecar.canonicalize().map_err(|error| format!("connectd lifecycle executable identity unavailable: {error}"))?.display());
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.try_wait().map_err(|error| format!("{service_identity} wait failed: {error}"))? {
            if !status.success() { return Err(format!("connectd lifecycle {:?} failed with {status}", args)); }
            return Ok(());
        }
        if Instant::now() >= deadline {
            #[cfg(unix)] unsafe { libc::killpg(pid, libc::SIGTERM); }
            let grace_deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < grace_deadline && child.try_wait().ok().flatten().is_none() { std::thread::sleep(Duration::from_millis(10)); }
            if child.try_wait().ok().flatten().is_none() {
                #[cfg(unix)] unsafe { libc::killpg(pid, libc::SIGKILL); }
                let hard_deadline = Instant::now() + Duration::from_secs(1);
                while Instant::now() < hard_deadline && child.try_wait().ok().flatten().is_none() { std::thread::sleep(Duration::from_millis(10)); }
            }
            if child.try_wait().ok().flatten().is_none() { return Err(format!("{} blocked: sidecar exceeded 30s deadline and did not exit after SIGTERM/SIGKILL", service_identity)); }
            return Err(format!("{} blocked: sidecar exceeded 30s deadline", service_identity));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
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
fn report_rendered_frame(app: AppHandle, title: String, refresh_count: u64, indicator_state: String, rendered_text: String, indicator_color: String, status: RenderedFrameStatus) -> Result<(), String> {
    if title != "Enclavis Connect" { return Err("invalid Connect window title".to_string()); }
    if indicator_state != "healthy" && indicator_state != "unavailable" { return Err("invalid Connect indicator state".to_string()); }
    let window = app.get_webview_window("main").ok_or_else(|| "Connect window is unavailable".to_string())?;
    {
        let mut state = c0_observation_state().lock().map_err(|_| "C0 observation state mutex poisoned".to_string())?;
        if refresh_count < state.refresh_count { return Err("refresh count must be non decreasing".to_string()); }
        state.title = title.clone();
        state.indicator_state = Some(indicator_state);
        state.rendered_text = rendered_text;
        state.indicator_color = Some(indicator_color);
        state.status_snapshot = match status { RenderedFrameStatus::Healthy { status_snapshot } => Some(status_snapshot), RenderedFrameStatus::Unavailable { reason: _ } => None };
        state.refresh_count = refresh_count;
    }
    if window.title().map_err(|error| error.to_string())? != title { window.set_title(&title).map_err(|error| error.to_string())?; }
    write_c0_observation(None, C0_SCREENSHOT_PATH.get());
    #[cfg(target_os = "macos")]
    if let Some(path) = C0_SCREENSHOT_PATH.get() {
        let capture = {
            let mut state = c0_observation_state().lock().map_err(|_| "C0 observation state mutex poisoned".to_string())?;
            if state.screenshot_in_flight || state.screenshot_complete { false } else { state.screenshot_in_flight = true; true }
        };
        if capture {
            if let Err(error) = capture_webview(&window, path.clone(), title, refresh_count) {
                {
                    let mut state = c0_observation_state().lock().map_err(|_| "C0 observation state mutex poisoned".to_string())?;
                    state.screenshot_in_flight = false;
                    state.screenshot_error = Some(error.clone());
                }
                write_c0_observation(Some(error), Some(path));
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn capture_webview(window: &tauri::WebviewWindow, path: PathBuf, title: String, refresh_count: u64) -> Result<(), String> {
    let observation_path = C0_OBSERVATION_PATH.get().cloned();
    window.with_webview(move |platform| {
        let webview: &WKWebView = unsafe { &*(platform.inner() as *const WKWebView) };
        let configuration = match MainThreadMarker::new() {
            Some(marker) => unsafe { WKSnapshotConfiguration::new(marker) },
            None => {
                if observation_path.is_some() {
                    if let Ok(mut state) = c0_observation_state().lock() {
                        state.screenshot_in_flight = false;
                        state.title = title.clone();
                        state.refresh_count = refresh_count;
                        state.screenshot_error = Some("WKWebView snapshot callback was not on the main thread".to_string());
                    }
                    write_c0_observation(Some("WKWebView snapshot callback was not on the main thread".to_string()), Some(&path));
                }
                return;
            }
        };
        unsafe { configuration.setAfterScreenUpdates(true); }
        let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let result = (|| -> Result<(usize, String), String> {
                if !error.is_null() { return Err("WKWebView snapshot failed".to_string()); }
                if image.is_null() { return Err("WKWebView snapshot returned no image".to_string()); }
                let image = unsafe { &*image };
                let tiff: Retained<NSData> = image.TIFFRepresentation().ok_or_else(|| "WKWebView snapshot returned no bitmap".to_string())?;
                let bitmap = NSBitmapImageRep::initWithData(NSBitmapImageRep::alloc(), &tiff).ok_or_else(|| "WKWebView snapshot bitmap could not be decoded".to_string())?;
                let width = bitmap.pixelsWide();
                let height = bitmap.pixelsHigh();
                if width == 0 || height == 0 { return Err("WKWebView snapshot decoded to zero dimensions".to_string()); }
                let bitmap_data = bitmap.bitmapData();
                if bitmap_data.is_null() { return Err("WKWebView snapshot bitmap has no pixel data".to_string()); }
                let bytes_per_row = bitmap.bytesPerRow();
                if bytes_per_row <= 0 { return Err("WKWebView snapshot bitmap has no row data".to_string()); }
                let sample = unsafe { std::slice::from_raw_parts(bitmap_data as *const u8, (bytes_per_row as usize).saturating_mul(height as usize)) };
                if sample.first().is_some_and(|first| sample.iter().all(|byte| byte == first)) {
                    return Err("WKWebView snapshot decoded to a uniform image".to_string());
                }
                let properties = objc2_foundation::NSDictionary::new();
                let png = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }.ok_or_else(|| "WKWebView snapshot could not be encoded as PNG".to_string())?;
                if !png.writeToFile_atomically(&NSString::from_str(&path.to_string_lossy()), true) { return Err("WKWebView PNG could not be written".to_string()); }
                let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
                if bytes.len() < 256 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Err("WKWebView PNG failed image validation".to_string()); }
                use sha2::Digest;
                let digest = format!("{:x}", sha2::Sha256::digest(&bytes));
                Ok((bytes.len(), digest))
            })();
            match &result {
                Ok((bytes, digest)) => {
                    if let Ok(mut state) = c0_observation_state().lock() {
                        state.screenshot_in_flight = false;
                        state.screenshot_complete = true;
                        state.screenshot_error = None;
                        state.screenshot_captured_at_refresh_count = Some(refresh_count);
                        state.screenshot_bytes = Some(*bytes);
                        state.screenshot_sha256 = Some(digest.clone());
                        state.content_non_blank = Some(true);
                    }
                }
                Err(error) => {
                    if let Ok(mut state) = c0_observation_state().lock() { state.screenshot_in_flight = false; state.screenshot_error = Some(error.clone()); }
                }
            }
            if let Some(observation_path) = observation_path.as_ref() {
                let payload = match result {
                    Ok(_) => c0_observation_payload(None, Some(&path)),
                    Err(error) => {
                        c0_observation_payload(Some(error), Some(&path))
                    }
                };
                let _ = std::fs::write(observation_path, serde_json::to_vec(&payload).unwrap_or_default());
            }
        });
        unsafe { webview.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &block); }
    }).map_err(|error| error.to_string())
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
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_c0_arguments();
    tauri::Builder::default()
        .setup(|app| {
            c0_observation_state().lock().map_err(|_| std::io::Error::other("C0 observation state mutex poisoned"))?.ui_build_sha256 = Some(resolved_ui_digest(&app.handle()).map_err(std::io::Error::other)?);
            if sidecar_path(&app.handle()).map(|path| path.exists()).unwrap_or(false) {
                invoke_sidecar(&app.handle(), &["install"]).map_err(std::io::Error::other)?;
            }
            if let Some(action) = C0_LIFECYCLE_ACTION.get() {
                let args = lifecycle_args(action).ok_or_else(|| std::io::Error::other("unsupported C0 lifecycle action"))?;
                invoke_sidecar(&app.handle(), args).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![connect_lifecycle, connect_status, report_rendered_frame])
        .run(app_context())
        .expect("error while running Enclavis Connect Desktop");
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::RenderedFrameStatus;
    use super::{app_context, UI_ASSET_NAMES};
    use tauri::utils::assets::AssetKey;
    use tauri::utils::config::DisabledCspModificationKind;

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
            let first_difference = source.iter().zip(embedded.iter()).position(|(left, right)| left != right).or_else(|| (source.len() != embedded.len()).then_some(source.len().min(embedded.len())));
            assert!(first_difference.is_none(), "{name} differs: source length {}, embedded length {}, first differing offset {:?}", source.len(), embedded.len(), first_difference);
        }
    }
}
