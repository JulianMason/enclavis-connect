use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::NSOpenPanel;

use super::control_client::{post_request, request_within};

/// The native folder picker for linking a Project. `None` means the owner closed it.
#[cfg_attr(not(target_os = "linux"), tauri::command)]
#[cfg_attr(target_os = "linux", tauri::command(async))]
pub fn connect_choose_project_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let marker = MainThreadMarker::new().ok_or_else(|| "The folder picker needs the macOS main thread.".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Ok(None); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "No folder was chosen.".to_string())?;
        Ok(Some(url.path().ok_or_else(|| "That folder could not be read.".to_string())?.to_string()))
    }
    #[cfg(target_os = "linux")]
    return super::pick_folder(None).map(|folder| folder.map(|folder| folder.to_string_lossy().into_owned()));
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    Err("unsupported_host".to_string())
}

/// Shows a linked Project's folder in Finder. The folder comes from the daemon, never from the page.
#[tauri::command(rename_all = "camelCase")]
pub fn connect_reveal_project_folder(project_id: String) -> Result<(), String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "enclavis.account", "operation": "query", "input": {} }).to_string();
    let account = request_within(&post_request("/v1/control/action", &body)?, Duration::from_secs(10))?;
    let folder = account.pointer("/roomWake/links").and_then(serde_json::Value::as_array)
        .and_then(|links| links.iter().find(|link| link.get("projectId").and_then(serde_json::Value::as_str) == Some(project_id.as_str())))
        .and_then(|link| link.get("folder")).and_then(serde_json::Value::as_str).map(PathBuf::from)
        .filter(|folder| folder.is_absolute() && folder.is_dir())
        .ok_or_else(|| "That folder is no longer on this Mac.".to_string())?;
    super::opener(&["-R"]).arg(&folder)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map(|_| ()).map_err(|_| "Finder could not be opened.".to_string())
}
