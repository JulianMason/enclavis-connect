use std::path::Path;
use std::time::Duration;

#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::NSOpenPanel;
#[cfg(target_os = "macos")]
use objc2_foundation::{NSString, NSURL};

use super::control_client::{post_request, request_within};

/// The folder of the newest saved workspace, so the picker opens where the owner last worked.
fn last_folder() -> Option<String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": "workspaces.list", "operation": "query", "input": {} }).to_string();
    let listed = request_within(&post_request("/v1/control/action", &body).ok()?, Duration::from_secs(10)).ok()?;
    listed.get("lastFolderPath")
        .and_then(serde_json::Value::as_str).filter(|path| Path::new(path).is_dir()).map(str::to_string)
}

/// The folder as the owner reads it: the home part said as "~".
fn short_folder(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if path == home => "~".to_string(),
        Ok(home) if path.starts_with(&format!("{home}/")) => format!("~{}", &path[home.len()..]),
        _ => path.to_string(),
    }
}

/// The native folder picker for a new workspace. The daemon checks the folder
/// and gives back a handle, so the page never holds the full path. With `pick`
/// false the last used folder is offered without a picker, so a new workspace
/// starts there. `None` means the owner closed the picker or there is no last
/// folder.
#[cfg_attr(not(target_os = "linux"), tauri::command)]
#[cfg_attr(target_os = "linux", tauri::command(async))]
pub fn connect_workspace_folder(pick: bool) -> Result<Option<serde_json::Value>, String> {
    let start = last_folder();
    if !pick {
        return match start { Some(folder) => issue(&folder).map(Some), None => Ok(None) };
    }
    #[cfg(target_os = "macos")]
    let folder = {
        let marker = MainThreadMarker::new().ok_or_else(|| "The folder picker needs the macOS main thread.".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if let Some(start) = start {
            let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&start), true);
            panel.setDirectoryURL(Some(&url));
        }
        if panel.runModal() != 1 { return Ok(None); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "No folder was chosen.".to_string())?;
        url.path().ok_or_else(|| "That folder could not be read.".to_string())?.to_string()
    };
    #[cfg(target_os = "linux")]
    let folder: String = match super::pick_folder(start.as_deref())? { Some(folder) => folder.to_string_lossy().into_owned(), None => return Ok(None) };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let folder: String = { let _ = start; return Err("unsupported_host".to_string()) };
    issue(&folder).map(Some)
}

/// The daemon checks the folder and hands back a handle the page spends on open.
fn issue(folder: &str) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "folderPath": folder }).to_string();
    let issued = request_within(&post_request("/v1/control/workbench/folder", &body)?, Duration::from_secs(10))?;
    let handle = issued.get("folderHandle").and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Connect cannot open that folder. Choose a folder you can read.".to_string())?;
    let name = Path::new(folder).file_name().and_then(|name| name.to_str()).unwrap_or("Workspace");
    Ok(serde_json::json!({ "folderHandle": handle, "folder": short_folder(folder), "name": name }))
}
