use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "macos")]
use block2::RcBlock;
#[cfg(target_os = "macos")]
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
static C0_SCREENSHOT_CAPTURED: AtomicBool = AtomicBool::new(false);
static C0_LIFECYCLE_ACTION: OnceLock<String> = OnceLock::new();
static C0_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static C0_SOCKET_PATH: OnceLock<PathBuf> = OnceLock::new();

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
fn set_window_title(app: AppHandle, title: String) -> Result<(), String> {
    if title.len() > 128 || !title.starts_with("Enclavis Connect") { return Err("invalid Connect window title".to_string()); }
    let window = app.get_webview_window("main").ok_or_else(|| "Connect window is unavailable".to_string())?;
    window.set_title(&title).map_err(|error| error.to_string())?;
    if let Some(path) = C0_OBSERVATION_PATH.get() {
        let payload = serde_json::json!({ "schema": "C0RenderedTitleV1", "title": title.clone() });
        std::fs::write(path, serde_json::to_vec(&payload).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "macos")]
    if let Some(path) = C0_SCREENSHOT_PATH.get() {
        if !C0_SCREENSHOT_CAPTURED.swap(true, Ordering::AcqRel) {
            capture_webview(&window, path.clone(), title)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn capture_webview(window: &tauri::WebviewWindow, path: PathBuf, title: String) -> Result<(), String> {
    let observation_path = C0_OBSERVATION_PATH.get().cloned();
    window.with_webview(move |platform| {
        let webview: &WKWebView = unsafe { &*(platform.inner() as *const WKWebView) };
        let configuration = match MainThreadMarker::new() {
            Some(marker) => unsafe { WKSnapshotConfiguration::new(marker) },
            None => {
                if let Some(path) = C0_OBSERVATION_PATH.get() {
                    let payload = serde_json::json!({ "schema": "C0RenderedWindowErrorV1", "title": title.clone(), "screenshot_path": path.to_string_lossy(), "error": "WKWebView snapshot callback was not on the main thread" });
                    let _ = std::fs::write(path, serde_json::to_vec(&payload).unwrap_or_default());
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
            if let Some(observation_path) = observation_path.as_ref() {
                let payload = match result {
                    Ok((bytes, digest)) => serde_json::json!({ "schema": "C0RenderedWindowV1", "title": title, "screenshot_path": path, "screenshot_bytes": bytes, "screenshot_sha256": digest, "content_non_blank": true }),
                    Err(error) => serde_json::json!({ "schema": "C0RenderedWindowErrorV1", "title": title, "screenshot_path": path, "error": error }),
                };
                let _ = std::fs::write(observation_path, serde_json::to_vec(&payload).unwrap_or_default());
            }
        });
        unsafe { webview.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &block); }
    }).map_err(|error| error.to_string())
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
