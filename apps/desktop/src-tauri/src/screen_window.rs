use std::sync::atomic::{AtomicU32, Ordering};

static OPENED: AtomicU32 = AtomicU32::new(0);

/// A built tool's screen link, as connectd gives it: its own loopback port
/// and one session, and nothing else.
fn screen_link(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://127.0.0.1:") else { return false };
    let Some((port, path)) = rest.split_once('/') else { return false };
    // The only query a screen link carries is the window's appearance.
    let path = ["?theme=auto", "?theme=light", "?theme=dark"].iter().find_map(|theme| path.strip_suffix(theme)).unwrap_or(path);
    let session = path.strip_suffix('/').unwrap_or("");
    !port.is_empty() && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit())
        && session.len() == 32 && session.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Opens a tool's screen in a window of its own. The page is remote to the
/// app, so it has no way to call Connect's commands.
#[tauri::command]
pub async fn connect_open_screen(app: tauri::AppHandle, url: String, title: String) -> Result<(), String> {
    if !screen_link(&url) { return Err("Connect refused a screen link it did not make".to_string()); }
    let link = url.parse().map_err(|_| "Connect refused a screen link it did not make".to_string())?;
    let label = format!("screen-{}", OPENED.fetch_add(1, Ordering::Relaxed));
    let title: String = title.chars().filter(|letter| !letter.is_control()).take(80).collect();
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(link))
        .title(title)
        .inner_size(900.0, 700.0)
        .build()
        .map(|_| ())
        .map_err(|_| "Connect could not open the screen window".to_string())
}
