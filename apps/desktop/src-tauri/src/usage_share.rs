use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::process::Stdio;

#[cfg(target_os = "macos")]
use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
#[cfg(target_os = "macos")]
use objc2_foundation::NSData;

const MAX_FILE_BYTES: usize = 8 * 1024 * 1024;
const REPOSITORY: &str = "https://github.com/JulianMason/enclavis-connect";
const POST_ON_X: &str = "https://x.com/intent/tweet?";
const MAX_SHARE_URL_BYTES: usize = 2 * 1024;

/// A usage file only ever lands in Downloads, under a Connect usage name, beside
/// any earlier copy rather than over it.
fn save_to_downloads(name: &str, body: &[u8], suffix_ok: bool) -> Result<String, String> {
    let valid_name = name.starts_with("connect-usage-") && name.len() <= 128
        && name.chars().all(|value| value.is_ascii_alphanumeric() || matches!(value, '-' | '_' | '.'));
    if !suffix_ok || !valid_name || body.len() > MAX_FILE_BYTES {
        return Err("Connect refused an invalid usage export.".to_string());
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "Connect could not locate Downloads.".to_string())?;
    let downloads = home.join("Downloads");
    if !downloads.is_dir() { return Err("Connect could not locate Downloads.".to_string()); }
    let dot = name.rfind('.').ok_or_else(|| "Connect refused an invalid usage export.".to_string())?;
    let (stem, extension) = name.split_at(dot);
    for attempt in 0..10_000_u32 {
        let candidate = downloads.join(if attempt == 0 { name.to_string() } else { format!("{stem}-{attempt}{extension}") });
        match OpenOptions::new().write(true).create_new(true).open(candidate) {
            Ok(mut file) => {
                file.write_all(body).and_then(|_| file.sync_all()).map_err(|_| "Connect could not write that usage export.".to_string())?;
                return Ok("saved".to_string());
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("Connect could not write that usage export.".to_string()),
        }
    }
    Err("Connect could not choose a unique export name.".to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub fn connect_usage_export(name: String, body: String, media_type: String) -> Result<String, String> {
    let suffix_ok = (media_type == "text/csv" && name.ends_with(".csv"))
        || (media_type == "application/json" && name.ends_with(".json"));
    save_to_downloads(&name, body.as_bytes(), suffix_ok)
}

/// A usage card: saved to Downloads when it has a name, otherwise put on the
/// clipboard as a PNG image. Only a PNG is taken.
#[tauri::command]
pub fn connect_usage_image(png: Vec<u8>, name: Option<String>) -> Result<String, String> {
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") || png.len() > MAX_FILE_BYTES { return Err("Connect refused an invalid usage image.".to_string()); }
    if let Some(name) = name { return save_to_downloads(&name, &png, name.ends_with(".png")); }
    #[cfg(target_os = "macos")]
    {
        let board = NSPasteboard::generalPasteboard();
        board.clearContents();
        // SAFETY: NSPasteboardTypePNG is an immutable AppKit constant.
        if board.setData_forType(Some(&NSData::with_bytes(&png)), unsafe { NSPasteboardTypePNG }) { return Ok("copied".to_string()); }
        Err("Connect could not copy the image.".to_string())
    }
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;
        let loader = gtk::gdk_pixbuf::PixbufLoader::with_type("png").map_err(|_| "Connect could not copy the image.".to_string())?;
        let picture = loader.write(&png).and_then(|()| loader.close()).ok().and_then(|()| loader.pixbuf()).ok_or_else(|| "Connect could not copy the image.".to_string())?;
        let board = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        board.set_image(&picture);
        // A clipboard manager keeps the picture after Connect quits.
        board.store();
        Ok("copied".to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    Err("unsupported_host".to_string())
}

/// Sharing opens one of two pages and nothing else: the X post page with text
/// Connect wrote, or the Connect repository.
pub fn safe_share_url(url: &str) -> bool {
    url == REPOSITORY
        || (url.len() <= MAX_SHARE_URL_BYTES
            && url.strip_prefix(POST_ON_X).is_some_and(|query| !query.is_empty()
                && query.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"%-._~&=+*".contains(&byte))))
}

#[tauri::command]
pub fn connect_open_share(url: String) -> Result<(), String> {
    if !safe_share_url(&url) { return Err("Connect refused that link.".to_string()); }
    super::opener(&[])
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "Connect could not open the browser.".to_string())
}

#[cfg(test)]
mod tests {
    use super::safe_share_url;

    #[test]
    fn share_opens_only_the_x_post_page_and_the_repository() {
        assert!(safe_share_url("https://github.com/JulianMason/enclavis-connect"));
        assert!(safe_share_url("https://x.com/intent/tweet?text=12M%20tokens%20through%20Enclavis%20Connect&url=https%3A%2F%2Fgithub.com%2FJulianMason%2Fenclavis-connect"));
        assert!(!safe_share_url("https://github.com/JulianMason/enclavis-connect/../other"));
        assert!(!safe_share_url("https://x.com/intent/tweet?"));
        assert!(!safe_share_url("https://x.com/intent/tweet?text=a#frag"));
        assert!(!safe_share_url("https://x.com/intent/tweet?text=a\nb"));
        assert!(!safe_share_url("https://x.com.evil.example/intent/tweet?text=a"));
        assert!(!safe_share_url("http://x.com/intent/tweet?text=a"));
        assert!(!safe_share_url("file:///etc/passwd"));
        assert!(!safe_share_url(&format!("https://x.com/intent/tweet?text={}", "a".repeat(2048))));
    }
}
