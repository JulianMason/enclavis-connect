use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

use super::control_client::{post_request, request_within};

const PAUSE: &str = "connect-pause";
const OPEN: &str = "connect-open";

fn action(action_id: &str, operation: &str, input: serde_json::Value) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": action_id, "operation": operation, "input": input }).to_string();
    request_within(&post_request("/v1/control/action", &body)?, Duration::from_secs(3))
}

/// Whether the owner has Connect paused; nothing when connectd does not answer.
fn paused() -> Option<bool> {
    action("product.pause", "query", serde_json::json!({})).ok().map(|status| status.get("paused").and_then(serde_json::Value::as_bool).unwrap_or(false))
}

/// The status row says where Connect stands; the next row says what a click does, and is off while connectd is not there to ask.
fn show(status: &MenuItem<Wry>, item: &MenuItem<Wry>, paused: Option<bool>) {
    let _ = status.set_text(match paused { Some(true) => "Connect is paused", Some(false) => "Connect is running", None => "Connect is not answering" });
    let _ = item.set_text(if paused == Some(true) { "Resume Connect" } else { "Pause Connect" });
    let _ = item.set_enabled(paused.is_some());
}

/// The menu bar: where Connect stands, Pause Connect (Resume while paused, one click, no confirm), and the way to the window.
pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "connect-status", "Connect", false, None::<&str>)?;
    let item = MenuItem::with_id(app, PAUSE, "Pause Connect", true, None::<&str>)?;
    let open = MenuItem::with_id(app, OPEN, "Open Connect", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &PredefinedMenuItem::separator(app)?, &item, &open])?;
    let clicked = (status.clone(), item.clone());
    let hovered = (status.clone(), item.clone());
    let tray = TrayIconBuilder::with_id("connect")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Enclavis Connect")
        .on_menu_event(move |app, event| {
            if event.id().as_ref() == OPEN { super::deep_link::show(app); return; }
            if event.id().as_ref() != PAUSE { return; }
            let (status, item) = clicked.clone();
            std::thread::spawn(move || {
                let next = paused() != Some(true);
                show(&status, &item, if action("product.pause", "commit", serde_json::json!({ "paused": next })).is_ok() { Some(next) } else { paused() });
            });
        })
        .on_tray_icon_event(move |_tray, event| {
            if let TrayIconEvent::Enter { .. } = event {
                let (status, item) = hovered.clone();
                std::thread::spawn(move || show(&status, &item, paused()));
            }
        });
    // The mark's small form, as a template so macOS inks it for a light or dark menu bar.
    tray.icon(tauri::include_image!("icons/tray.png")).icon_as_template(true).build(app)?;
    std::thread::spawn(move || show(&status, &item, paused()));
    Ok(())
}
