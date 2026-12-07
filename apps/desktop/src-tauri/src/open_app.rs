use std::process::Stdio;

/// The apps a fix button may open, by the name macOS knows them by. No other name opens.
const APPS: [&str; 3] = ["Ollama", "LM Studio", "Keychain Access"];

pub fn known_app(name: &str) -> bool {
    APPS.contains(&name)
}

/// Opens an app a fix button names. It fails when the app is not on this Mac.
#[tauri::command]
pub fn connect_open_app(name: String) -> Result<(), String> {
    if !cfg!(target_os = "macos") || !known_app(&name) { return Err("Connect cannot open that app.".to_string()); }
    let status = super::opener(&["-a", &name]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map_err(|_| format!("{name} could not be opened."))?;
    if status.success() { Ok(()) } else { Err(format!("{name} is not on this Mac.")) }
}

#[cfg(test)]
mod tests {
    use super::known_app;

    #[test]
    fn only_a_named_fix_app_opens() {
        assert!(known_app("Ollama"));
        assert!(known_app("LM Studio"));
        assert!(known_app("Keychain Access"));
        assert!(!known_app("Terminal"));
        assert!(!known_app("ollama"));
        assert!(!known_app("/Applications/Ollama.app"));
    }
}
