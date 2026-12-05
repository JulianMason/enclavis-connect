use std::path::PathBuf;

#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::NSOpenPanel;

use super::control_client::{post_request, request_within};
use super::COMMAND_TIMEOUT;

// Private Desktop continuation for a loose local Skill. Finder supplies the
// filesystem path to this native process; JavaScript receives only the
// redacted Packages owner plan and later commits that same bound plan.
fn skill_import_review(plan: serde_json::Value, label: &str) -> Result<serde_json::Value, String> {
    if plan.get("status").and_then(serde_json::Value::as_str) != Some("ready") {
        return Ok(plan);
    }
    let manifest = plan.get("manifest").and_then(serde_json::Value::as_object)
        .ok_or_else(|| "The Skill owner returned an invalid review plan.".to_string())?;
    let contributions = manifest.get("contributions").and_then(serde_json::Value::as_array)
        .map(|entries| entries.iter().map(|entry| serde_json::json!({
            "kind": entry.get("kind"),
            "contributionId": entry.get("contributionId"),
            "name": entry.get("name"),
            "description": entry.get("description"),
            "fileCount": entry.get("files").and_then(serde_json::Value::as_array).map(Vec::len).unwrap_or(0)
        })).collect::<Vec<_>>()).unwrap_or_default();
    let projection_targets = plan.get("projectionTargets").and_then(serde_json::Value::as_array)
        .map(|targets| targets.iter().map(|target| serde_json::json!({
            "contributionId": target.get("contributionId"),
            "attachmentId": target.get("attachmentId"),
            "attachmentGeneration": target.get("attachmentGeneration"),
            "consumerAttachmentGenerations": target.get("consumerAttachmentGenerations")
        })).collect::<Vec<_>>()).unwrap_or_default();
    Ok(serde_json::json!({
        "schema": plan.get("schema"),
        "status": "ready",
        "planId": plan.get("planId"),
        "planDigest": plan.get("planDigest"),
        "expiresAt": plan.get("expiresAt"),
        "label": label,
        "package": {
            "packageId": manifest.get("packageId"),
            "revision": manifest.get("revision"),
            "label": manifest.get("label"),
            "license": manifest.get("license"),
            "rootSha256": manifest.get("rootSha256"),
            "source": { "kind": "local_directory", "provenance": "Selected in Finder" },
            "contributions": contributions
        },
        "projectionTargets": projection_targets
    }))
}

#[cfg_attr(not(target_os = "linux"), tauri::command)]
#[cfg_attr(target_os = "linux", tauri::command(async))]
pub fn connect_skill_import() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    let folder = {
        let marker = MainThreadMarker::new().ok_or_else(|| "The Skill folder picker requires the macOS main thread.".to_string())?;
        let panel = NSOpenPanel::openPanel(marker);
        panel.setCanChooseFiles(false); panel.setCanChooseDirectories(true); panel.setAllowsMultipleSelection(false);
        if panel.runModal() != 1 { return Err("skill_folder_selection_cancelled".to_string()); }
        let urls = panel.URLs();
        let url = urls.firstObject().ok_or_else(|| "No Skill folder was selected.".to_string())?;
        let selected = PathBuf::from(url.path().ok_or_else(|| "The selected Skill folder is invalid.".to_string())?.to_string());
        selected.canonicalize().map_err(|_| "Connect could not read the selected Skill folder.".to_string())?
    };
    #[cfg(target_os = "linux")]
    let folder = super::pick_folder(None)?.ok_or_else(|| "skill_folder_selection_cancelled".to_string())?
        .canonicalize().map_err(|_| "Connect could not read the selected Skill folder.".to_string())?;
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let folder: PathBuf = return Err("unsupported_host".to_string());
    if !folder.is_dir() { return Err("Choose a folder that contains SKILL.md.".to_string()); }
    let skill = folder.join("SKILL.md");
    if !skill.is_file() { return Err("That folder has no SKILL.md in it.".to_string()); }
    let label = folder.file_name().and_then(|value| value.to_str()).filter(|value| !value.is_empty()).ok_or_else(|| "The selected Skill folder has no usable name.".to_string())?;
    let root_path = folder.to_string_lossy();
    let body = serde_json::json!({
        "schema": "connect.control.v1",
        "actionId": "packages.install",
        "operation": "prepare",
        "input": {
            "kind": "install",
            "source": { "kind": "local_directory", "rootPath": root_path, "locator": format!("file://{}", root_path) },
            "label": label,
            "license": "unknown",
            "desiredState": "enabled"
        }
    }).to_string();
    let plan = request_within(&post_request("/v1/control/action", &body)?, COMMAND_TIMEOUT)
        .map_err(|error| if error == "internal_error" { "The selected folder is not a valid Skill. Check SKILL.md and choose it again.".to_string() } else { error })?;
    skill_import_review(plan, label)
}
