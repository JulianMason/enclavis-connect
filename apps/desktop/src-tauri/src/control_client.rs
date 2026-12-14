use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::Mutex;
use std::time::Duration;

use super::socket_path;

/// The key connectd gave this window for as long as its seat connection stays open.
static SEAT: Mutex<Option<String>> = Mutex::new(None);

/// What `sit` says when connectd checked this window's code and said no.
const REFUSED: &str = "connectd refused this window's seat";

/// Keeps this window's seat: connectd answers approvals only from requests that carry the key.
///
/// An update can put new code at this app's path while the window stays open. The old seat lasts
/// until connectd restarts; then only the code now installed may sit, so `replaced` opens it in
/// place of this window.
pub(crate) fn hold_seat(replaced: impl Fn() + Send + 'static) {
    // connectd gives the seat only to this app's own code: its signature on a Mac, its bytes on Linux.
    if !cfg!(any(target_os = "macos", target_os = "linux")) { return; }
    let path = std::env::current_exe().ok();
    let launched = path.as_deref().and_then(file_identity);
    std::thread::spawn(move || loop {
        if sit().err().as_deref() == Some(REFUSED) && launched.is_some() && path.as_deref().and_then(file_identity).is_some_and(|now| Some(now) != launched) { replaced(); }
        *SEAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        std::thread::sleep(Duration::from_secs(2));
    });
}

/// The file at `path` now, so a replacement under the same name is told apart from this window's own.
fn file_identity(path: &std::path::Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|file| (file.dev(), file.ino()))
}

fn sit() -> Result<(), String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    stream.write_all(b"POST /v1/control/window-seat HTTP/1.1\r\nHost: connectd\r\ncontent-length: 0\r\n\r\n").map_err(|error| error.to_string())?;
    let (mut head, mut byte) = (Vec::new(), [0u8; 1]);
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 4096 { return Err("connectd seat answer too long".to_string()); }
        stream.read_exact(&mut byte).map_err(|error| error.to_string())?;
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head);
    if head.starts_with("HTTP/1.1 403") { return Err(REFUSED.to_string()); }
    if !head.starts_with("HTTP/1.1 200") { return Err("connectd did not give the seat".to_string()); }
    let key = head.lines().find_map(|line| line.split_once(':').filter(|(name, _)| name.eq_ignore_ascii_case("x-connect-window")).map(|(_, value)| value.trim().to_string())).ok_or_else(|| "connectd gave no seat key".to_string())?;
    *SEAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(key);
    // The seat lasts while this connection is open; connectd ends it when it stops.
    let mut sink = [0u8; 256];
    while stream.read(&mut sink).map_err(|error| error.to_string())? > 0 {}
    Ok(())
}

/// Waits up to `limit` for the seat. A notice pressed while Connect starts arrives before the seat does.
pub(crate) fn seated(limit: Duration) -> bool {
    let until = std::time::Instant::now() + limit;
    while SEAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_none() {
        if std::time::Instant::now() >= until { return false; }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

/// Sends one bounded request to the one local daemon and decodes its body.
pub(crate) fn request_within(request: &[u8], timeout: Duration) -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    stream.set_write_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.write_all(request).map_err(|error| error.to_string())?;
    let mut response = Vec::with_capacity(4096);
    let mut limited = stream.take(1_048_577);
    limited.read_to_end(&mut response).map_err(|error| error.to_string())?;
    if response.len() > 1_048_576 { return Err("connectd response exceeded 1 MiB".to_string()); }
    answer(&String::from_utf8(response).map_err(|error| error.to_string())?)
}

pub(crate) fn answer(response: &str) -> Result<serde_json::Value, String> {
    let (head, body) = response.split_once("\r\n\r\n").ok_or_else(|| "invalid connectd response".to_string())?;
    let status = head.lines().next().and_then(|line| line.split(' ').nth(1)).and_then(|code| code.parse::<u16>().ok()).ok_or_else(|| "invalid connectd response".to_string())?;
    let value: serde_json::Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
    if !(200..300).contains(&status) {
        let code = value.get("error").and_then(serde_json::Value::as_str).unwrap_or("connectd refused that request");
        if let (Some(message), "trust_refused" | "room_wake_refused" | "built_tool_changed" | "schedule_changed" | "event_hook_changed" | "connection_changed" | "trial_refused" | "run_refused" | "built_tool_data_refused" | "screen_refused" | "token_refused" | "command_link_refused" | "hosted_refused" | "reach_refused") = (value.get("message").and_then(serde_json::Value::as_str), code) { return Err(format!("{code}: {message}")); }
        return Err(code.to_string());
    }
    Ok(value)
}

/// The daemon reads at most this much of one command; a shared tool file or a skill's text fits.
pub(crate) const COMMAND_BYTES: usize = 1024 * 1024;

/// Builds an allowlisted command request without retaining a command body.
pub(crate) fn post_request(path: &str, body: &str) -> Result<Vec<u8>, String> {
    post_with_seat(path, body, true)
}

pub(crate) fn post_with_seat(path: &str, body: &str, use_seat: bool) -> Result<Vec<u8>, String> {
    if !matches!(path,
        "/v1/control/action" |
        "/v1/control/workbench/folder" | "/v1/control/workbench/open",
    ) { return Err("unsupported connectd command path".to_string()); }
    if body.len() > COMMAND_BYTES { return Err("connectd command exceeded 1 MiB".to_string()); }
    // The service keeps this window's plans apart from those of other callers on the socket.
    let seat = if use_seat {
        SEAT.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_ref().map(|key| format!("x-connect-window: {key}\r\n")).unwrap_or_default()
    } else { String::new() };
    Ok(format!("POST {path} HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\nx-connect-surface: desktop-window\r\n{seat}content-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).into_bytes())
}
