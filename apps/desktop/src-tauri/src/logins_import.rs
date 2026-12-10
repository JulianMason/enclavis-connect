use tauri::AppHandle;

#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::NSOpenPanel;

use super::control_client::{post_request, request_within};
use super::COMMAND_TIMEOUT;

// Private Desktop continuation for the Logins import. The file picker gives
// the exported file's path to this native process, which sends the import
// itself, so the path never enters the page. Closing the picker answers with
// the status as it is.
pub(crate) fn import(app: &AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    let file = super::on_main_thread(app, || -> Result<Option<String>, String> {
        let marker = MainThreadMarker::new().ok_or_else(|| "The file picker needs the macOS main thread.".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(true); panel.setCanChooseDirectories(false); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Ok(None); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "No file was chosen.".to_string())?;
        Ok(Some(url.path().ok_or_else(|| "That file could not be read.".to_string())?.to_string()))
    })??;
    #[cfg(target_os = "linux")]
    let file = { let _ = app; pick_file()? };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let file: Option<String> = { let _ = app; return Err("unsupported_host".to_string()) };
    let body = match file {
        Some(path) => serde_json::json!({ "schema": "connect.control.v1", "actionId": "logins.change", "operation": "commit", "input": { "op": "import", "path": path } }),
        None => serde_json::json!({ "schema": "connect.control.v1", "actionId": "logins.read", "operation": "query", "input": {} }),
    };
    request_within(&post_request("/v1/control/action", &body.to_string())?, COMMAND_TIMEOUT)
}

/// The portable file picker, for the files Logins imports. `None` means the owner closed it.
#[cfg(target_os = "linux")]
fn pick_file() -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = super::APP.get().ok_or_else(|| "Connect could not reach its window.".to_string())?.dialog().file().add_filter("Exported logins", &["csv", "json", "1pux"]);
    dialog.blocking_pick_file().map(|path| path.into_path().map(|path| path.to_string_lossy().into_owned()).map_err(|_| "That file could not be read.".to_string())).transpose()
}
