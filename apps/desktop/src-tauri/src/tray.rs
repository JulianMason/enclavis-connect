use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Runtime, Wry};

use super::control_client::{post_request, request_within};

const PAUSE: &str = "connect-pause";
const OPEN: &str = "connect-open";
const LINK: &str = "companion-link";
const PHONE: &str = "companion-phone";
const ENCLAVIS: &str = "companion-enclavis";
const COMPUTER: &str = "companion-computer";
const TEAM: &str = "companion-team";
pub(crate) const SETTING_UP: &str = "Setting up this computer";

/// The companion menu's rows that change: who it is linked as, the computer, Link, Pause and Open Enclavis,
/// and the team row, in the menu only while it has something to say.
struct Rows { linked: MenuItem<Wry>, computer: MenuItem<Wry>, link: MenuItem<Wry>, phone: MenuItem<Wry>, enclavis: MenuItem<Wry>, team: MenuItem<Wry>, menu: Menu<Wry>, shown: bool }
static ROWS: OnceLock<Mutex<Rows>> = OnceLock::new();
/// What the last Set up this computer press found, shown on the computer row until the computer is ready.
static SET_UP: Mutex<Option<String>> = Mutex::new(None);

/// Holds what Set up this computer says now, and shows it.
pub(crate) fn set_up_said(said: Option<String>) {
    *SET_UP.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = said;
    refresh();
}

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

/// What the team row says, and the member key a press allows: a key that waits for one press, else a
/// team list the cloud has not renewed for an hour. Nothing while neither.
pub(crate) fn team_row(read: Option<&serde_json::Value>) -> Option<(String, Option<String>)> {
    let team = read?.get("team").filter(|team| team.get("state").and_then(serde_json::Value::as_str) == Some("trusted"))?;
    if let Some(key) = team.get("waiting").and_then(serde_json::Value::as_array).and_then(|waiting| waiting.first()) {
        return Some((format!("Allow {} on this computer", key.get("name")?.as_str()?), Some(key.get("keyId")?.as_str()?.to_string())));
    }
    if team.get("stale").and_then(serde_json::Value::as_bool) != Some(true) { return None; }
    let at = team.get("updatedAt")?.as_str()?;
    Some((format!("Team list not updated since {} {} UTC", at.get(..10)?, at.get(11..16)?), None))
}

/// Reads the companion rows again from connectd: the linked browser or phone, or how many there are,
/// whether the computer's runner answers or what setting it up found, whether Enclavis is set up
/// here, and whether the phone remote is on.
pub(crate) fn refresh() {
    let Some(rows) = ROWS.get() else { return };
    let read = super::companion::action("devices.read", "query", serde_json::json!({})).ok();
    let runner = super::companion::action("devices.runner", "query", serde_json::json!({})).ok();
    let mut rows = rows.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let team = team_row(read.as_ref());
    if let Some((text, key)) = &team { let _ = rows.team.set_text(text); let _ = rows.team.set_enabled(key.is_some()); }
    if team.is_some() != rows.shown {
        let _ = if team.is_some() { rows.menu.insert(&rows.team, 2) } else { rows.menu.remove(&rows.team) };
        rows.shown = team.is_some();
    }
    let linked: Vec<&str> = read.as_ref().and_then(|read| read.get("devices")?.as_array()).into_iter().flatten()
        .filter(|device| device.get("kind").and_then(serde_json::Value::as_str) == Some("phone") && device.get("removedAt").is_none_or(serde_json::Value::is_null))
        .filter_map(|device| device.get("name")?.as_str()).collect();
    let state = runner.as_ref().and_then(|runner| runner.get("state")?.as_str());
    let mut said = SET_UP.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if state == Some("ready") { *said = None; }
    let set_up = super::companion::web_origin().is_some();
    let phone = read.as_ref().and_then(|read| read.get("phone")?.as_bool());
    let texts = [
        match linked.as_slice() { [] => "Not linked yet".to_string(), [name] => format!("Linked as {name}"), many => format!("Linked: {} devices", many.len()) },
        match (read.is_some(), state) { (false, _) => "Connect is not answering", (_, Some("ready")) => "Computer ready", (_, Some("installing")) => "Setting up the Enclavis runner", _ => said.as_deref().unwrap_or("Set up this computer") }.to_string(),
        if set_up { "Link to Enclavis" } else { "Enclavis not set up" }.to_string(),
        if phone == Some(false) { "Resume phone remote" } else { "Pause phone remote" }.to_string(),
        "Open Enclavis".to_string(),
    ];
    for (row, text) in [&rows.linked, &rows.computer, &rows.link, &rows.phone, &rows.enclavis].into_iter().zip(&texts) { let _ = row.set_text(text); }
    let _ = rows.computer.set_enabled(read.is_some() && !matches!(state, Some("ready" | "installing")) && said.as_deref() != Some(SETTING_UP));
    let _ = rows.link.set_enabled(set_up);
    let _ = rows.phone.set_enabled(phone.is_some());
    let _ = rows.enclavis.set_enabled(set_up);
    #[cfg(feature = "presence-stub")]
    super::companion::log(&format!("menu: {}{} | Open Connect", team.map(|(text, _)| format!("{text} | ")).unwrap_or_default(), texts.join(" | ")));
}

/// A press on a companion item, or on Open Connect. Work that waits on connectd runs off the menu's thread.
pub(crate) fn pressed<R: Runtime>(app: &AppHandle<R>, id: &str) {
    match id {
        OPEN => super::deep_link::show(app),
        LINK => { std::thread::spawn(super::companion::link); }
        ENCLAVIS => { std::thread::spawn(super::companion::open_enclavis); }
        COMPUTER => { std::thread::spawn(super::companion::set_up); }
        TEAM => { std::thread::spawn(super::companion::allow_key); }
        PHONE => { std::thread::spawn(|| super::companion::phone(action("devices.read", "query", serde_json::json!({})).ok().and_then(|read| read.get("phone")?.as_bool()) == Some(false))); }
        _ => {}
    }
}

/// The companion's menu bar: who the Enclavis web is linked as, the computer, Link to Enclavis,
/// Pause phone remote, Open Enclavis, then Open Connect for the full window. No Pause Connect.
fn install_companion(app: &AppHandle) -> tauri::Result<()> {
    let row = |id: &str, text: &str, enabled: bool| MenuItem::with_id(app, id, text, enabled, None::<&str>);
    let (linked, computer, link, phone, enclavis) = (row("companion-linked", "Not linked yet", false)?, row(COMPUTER, "Computer", false)?, row(LINK, "Link to Enclavis", false)?, row(PHONE, "Pause phone remote", false)?, row(ENCLAVIS, "Open Enclavis", false)?);
    let open = row(OPEN, "Open Connect", true)?;
    let menu = Menu::with_items(app, &[&linked, &computer, &PredefinedMenuItem::separator(app)?, &link, &phone, &enclavis, &PredefinedMenuItem::separator(app)?, &open])?;
    let _ = ROWS.set(Mutex::new(Rows { linked, computer, link, phone, enclavis, team: row(TEAM, "Team", false)?, menu: menu.clone(), shown: false }));
    let tray = TrayIconBuilder::with_id("connect")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Enclavis Connect")
        .on_menu_event(|app, event| pressed(app, event.id().as_ref()))
        .on_tray_icon_event(|_tray, event| { if let TrayIconEvent::Enter { .. } = event { std::thread::spawn(refresh); } });
    tray.icon(tauri::include_image!("icons/tray.png")).icon_as_template(true).build(app)?;
    Ok(())
}

/// The menu bar: where Connect stands, Pause Connect (Resume while paused, one click, no confirm), and the way to the window.
pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    if super::companion::on() { return install_companion(app); }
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
