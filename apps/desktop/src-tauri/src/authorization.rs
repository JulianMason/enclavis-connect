use std::process::{Command, Stdio};

pub const MAX_AUTHORIZATION_URL_BYTES: usize = 4 * 1024;

/// This is deliberately narrower than a general shell or URL command: the
/// authorization URL came from Connect's PKCE owner after it validated the
/// provider's HTTPS endpoint, and the Desktop may only hand that one URL to
/// macOS's ordinary browser opener.
pub fn safe_authorization_url(url: &str) -> bool {
    url.len() <= MAX_AUTHORIZATION_URL_BYTES
        && url.starts_with("https://")
        && !url.as_bytes().iter().any(|byte| *byte <= 0x20 || *byte == 0x7f)
}

#[tauri::command]
pub fn connect_open_authorization(url: String) -> Result<(), String> {
    if !safe_authorization_url(&url) { return Err("Connect refused an invalid provider authorization URL".to_string()); }
    Command::new("/usr/bin/open")
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "Connect could not open the system browser".to_string())
}

#[cfg(test)]
mod tests {
    use super::{safe_authorization_url, MAX_AUTHORIZATION_URL_BYTES};

    #[test]
    fn system_browser_handoff_accepts_only_a_bounded_https_authorization_url() {
        assert!(safe_authorization_url("https://accounts.example/authorize?state=opaque"));
        assert!(!safe_authorization_url("http://127.0.0.1/authorize"));
        assert!(!safe_authorization_url("file:///tmp/authorize"));
        assert!(!safe_authorization_url("https://accounts.example/authorize\nopen=anything"));
        assert!(!safe_authorization_url(&format!("https://accounts.example/{}", "a".repeat(MAX_AUTHORIZATION_URL_BYTES))));
    }
}
