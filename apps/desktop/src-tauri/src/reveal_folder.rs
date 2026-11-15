use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use super::control_client::{post_request, request_within};

/// Asks the daemon one query and returns its answer.
fn query(action_id: &str) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": action_id, "operation": "query", "input": {} }).to_string();
    request_within(&post_request("/v1/control/action", &body)?, Duration::from_secs(10))
}

/// A folder as the daemon says it, with the home part said as "~", made whole again.
fn whole(folder: &str) -> Option<PathBuf> {
    let path = match folder.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => PathBuf::from(format!("{}{rest}", std::env::var("HOME").ok()?)),
        Some(_) => return None,
        None => PathBuf::from(folder),
    };
    Some(path).filter(|path| path.is_absolute() && path.is_dir())
}

/// Shows a folder in Finder. Only a folder the daemon named and that is on this Mac now.
fn reveal(folder: Option<PathBuf>) -> Result<(), String> {
    let folder = folder.ok_or_else(|| "That folder is no longer on this Mac.".to_string())?;
    Command::new("/usr/bin/open").arg("-R").arg(&folder)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map(|_| ()).map_err(|_| "Finder could not be opened.".to_string())
}

/// Shows the folder a harness reads Skills from in Finder. The folder comes from the daemon, never from the page.
#[tauri::command(rename_all = "camelCase")]
pub fn connect_reveal_skill_folder(agent_id: String) -> Result<(), String> {
    let status = query("product.status")?;
    let root = status.pointer("/product/agentAccess/agents").and_then(serde_json::Value::as_array)
        .and_then(|agents| agents.iter().find(|agent| agent.get("agentId").and_then(serde_json::Value::as_str) == Some(agent_id.as_str())))
        .and_then(|agent| agent.get("skillRoot")).and_then(serde_json::Value::as_str).and_then(whole);
    reveal(root)
}

/// Shows a saved workspace's folder in Finder. The folder comes from the daemon, never from the page.
#[tauri::command(rename_all = "camelCase")]
pub fn connect_reveal_workspace_folder(workspace_id: String) -> Result<(), String> {
    let listed = query("workspaces.list")?;
    let folder = listed.get("workspaces").and_then(serde_json::Value::as_array)
        .and_then(|workspaces| workspaces.iter().find(|workspace| workspace.get("workspaceId").and_then(serde_json::Value::as_str) == Some(workspace_id.as_str())))
        .and_then(|workspace| workspace.get("folder")).and_then(serde_json::Value::as_str).and_then(whole);
    reveal(folder)
}
