use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

use super::control_client::{post_request, request_within};

const PAUSE: &str = "connect-pause";

fn action(action_id: &str, operation: &str, input: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": action_id, "operation": operation, "input": input }).to_string();
    request_within(&post_request("/v1/control/action", &body)?, Duration::from_secs(3))
}

/// Whether the owner has Connect paused; nothing when connectd does not answer.
fn paused() -> Option<bool> {
    action("product.pause", "query", serde_json::json!({})).ok().map(|status| status.get("paused").and_then(serde_json::Value::as_bool).unwrap_or(false))
}

/// The one row says what a click does next, and is off while connectd is not there to ask.
fn show(item: &MenuItem<Wry>, paused: Option<bool>) {
    let _ = item.set_text(if paused == Some(true) { "Resume Connect" } else { "Pause Connect" });
    let _ = item.set_enabled(paused.is_some());
}

/// One row in the menu bar: Pause Connect, or Resume Connect while paused. One click, no confirm.
pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    let item = MenuItem::with_id(app, PAUSE, "Pause Connect", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&item])?;
    let clicked = item.clone();
    let hovered = item.clone();
    let tray = TrayIconBuilder::with_id("connect")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Enclavis Connect")
        .on_menu_event(move |_app, event| {
            if event.id().as_ref() != PAUSE { return; }
            let item = clicked.clone();
            std::thread::spawn(move || {
                let next = paused() != Some(true);
                show(&item, if action("product.pause", "commit", serde_json::json!({ "paused": next })).is_ok() { Some(next) } else { paused() });
            });
        })
        .on_tray_icon_event(move |_tray, event| {
            if let TrayIconEvent::Enter { .. } = event {
                let item = hovered.clone();
                std::thread::spawn(move || show(&item, paused()));
            }
        });
    // The mark's small form, as a template so macOS inks it for a light or dark menu bar.
    tray.icon(tauri::include_image!("icons/tray.png")).icon_as_template(true).build(app)?;
    let item = item.clone();
    std::thread::spawn(move || show(&item, paused()));
    Ok(())
}
