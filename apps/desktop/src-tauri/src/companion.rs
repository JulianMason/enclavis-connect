//! Companion mode: Connect in the menu bar only, for the Enclavis web. The install starts the app
//! with `--companion <web origin>`; the app keeps the mode, and that origin, in a `companion` file in its
//! data folder, because a start at login has no arguments. In this mode the window stays hidden and closing it only
//! hides it, so the app keeps the window seat. The app opens at login, asks connectd once to start
//! this Mac's Enclavis runner, and asks the person for the six digits of a waiting browser in a notice.
//! Ordinary Connect has no marker, and nothing here runs for it.
//! A presence-stub build never asks macOS: it logs in companion.log, and a scratch run presses
//! menu items by writing their names to companion-stub-press in the data folder.

use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

/// The relay Enclavis runs, set when Connect has none, as the window's Pair your phone does.
const RELAY: &str = "wss://relay.enclavis.io/relay";
const MARKER: &str = "companion";

fn marker() -> Option<std::path::PathBuf> { crate::data_dir().ok().map(|dir| dir.join(MARKER)) }

/// Whether this Connect runs as the companion. `--companion` makes the marker, with the web origin after it; the marker keeps it.
pub(crate) fn on() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        let Some(marker) = marker() else { return false };
        let arguments: Vec<String> = std::env::args().collect();
        if let Some(at) = arguments.iter().position(|argument| argument == "--companion") {
            let origin = arguments.get(at + 1).filter(|next| !next.starts_with("--")).map(|origin| origin.trim());
            let made = marker.parent().is_some_and(|dir| std::fs::create_dir_all(dir).is_ok()) && match origin {
                Some(origin) => std::fs::write(&marker, origin).is_ok(),
                None => std::fs::OpenOptions::new().create(true).append(true).open(&marker).is_ok(),
            };
            if !made { log("the companion marker could not be written"); }
        }
        marker.symlink_metadata().is_ok()
    })
}

/// A page the companion may open: https, or http on this Mac's own loopback for a local Enclavis web.
fn allowed(url: &str) -> Option<tauri::Url> {
    let page = tauri::Url::parse(url).ok()?;
    let loopback = matches!(page.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let scheme = page.scheme() == "https" || page.scheme() == "http" && loopback;
    (scheme && page.host_str().is_some() && page.username().is_empty() && page.password().is_none()).then_some(page)
}

/// The Enclavis web the install named, as an origin with no path, or None when it is missing or not allowed.
pub(crate) fn web_origin() -> Option<String> {
    let text = std::fs::read_to_string(marker()?).ok()?;
    let page = allowed(text.trim())?;
    (page.path() == "/" && page.query().is_none() && page.fragment().is_none()).then(|| page.origin().ascii_serialization())
}

/// As JavaScript's encodeURIComponent, so the web reads the link back with decodeURIComponent.
fn component(text: &str) -> String {
    text.bytes().map(|byte| if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) { char::from(byte).to_string() } else { format!("%{byte:02X}") }).collect()
}

pub(crate) fn log(line: &str) { crate::notify::log_to("companion.log", line); }

/// One control action with the window seat, as the tray sends it.
pub(crate) fn action(action_id: &str, operation: &str, input: serde_json::Value) -> Result<serde_json::Value, String> {
    action_within(action_id, operation, input, Duration::from_secs(10))
}

fn action_within(action_id: &str, operation: &str, input: serde_json::Value, within: Duration) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({ "schema": "connect.control.v1", "actionId": action_id, "operation": operation, "input": input }).to_string();
    crate::control_client::request_within(&crate::control_client::post_request("/v1/control/action", &body)?, within)
}

/// Starts the companion for the life of the app: menu bar only, the login item, the runner, and the code notice.
pub(crate) fn start<R: Runtime>(app: &mut tauri::App<R>) {
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    login_item();
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        // The first start asks for the runner once, with no press; connectd tries once while it is not ready.
        if crate::control_client::seated(Duration::from_secs(30)) {
            match action("devices.runner_repair", "commit", serde_json::json!({})) {
                Ok(said) => log(&format!("runner {}", said.get("state").and_then(serde_json::Value::as_str).unwrap_or("unknown"))),
                Err(error) => log(&format!("runner repair failed: {error}")),
            }
        }
        crate::tray::refresh();
        watch(&handle);
    });
}

/// Registers this app to open at login with SMAppService.mainApp. Registering again changes nothing.
#[cfg(all(target_os = "macos", not(feature = "presence-stub")))]
fn login_item() {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;
    use objc2_foundation::NSError;

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}
    // SMAppServiceStatusEnabled.
    const ENABLED: isize = 1;
    let Some(class) = AnyClass::get(c"SMAppService") else { return log("login item not registered: macOS has no SMAppService") };
    let service: Option<Retained<AnyObject>> = unsafe { msg_send![class, mainAppService] };
    let Some(service) = service else { return log("login item not registered: no main app service") };
    let status: isize = unsafe { msg_send![&*service, status] };
    if status == ENABLED { return log("login item already registered"); }
    let done: Result<(), Retained<NSError>> = unsafe { msg_send![&*service, registerAndReturnError: _] };
    match done {
        Ok(()) => log("login item registered"),
        Err(error) => log(&format!("login item not registered: {} (code {})", error.localizedDescription(), error.code())),
    }
}

#[cfg(feature = "presence-stub")]
fn login_item() { log("login item registered (stub, macOS not asked)"); }

#[cfg(all(not(target_os = "macos"), not(feature = "presence-stub")))]
fn login_item() {}

/// Hands a page to the system browser: https, or http on this Mac's loopback. A stub build logs it instead.
fn open_page(url: &str) {
    let Some(page) = allowed(url) else { return log(&format!("refused to open {url}: not https, nor http on this Mac")) };
    if cfg!(feature = "presence-stub") { return log(&format!("would open {page}")); }
    if crate::opener(&[]).arg(page.as_str()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().is_err() { log("the browser could not be opened"); }
}

/// Link to Enclavis: the relay if none is set, the phone remote on, a pairing link, then the
/// Enclavis web page that takes it. The link rides in the page's fragment, never in a query.
pub(crate) fn link() {
    let made = (|| {
        let origin = web_origin().ok_or("Enclavis is not set up on this Mac")?;
        let read = action("devices.read", "query", serde_json::json!({}))?;
        if read.get("relayUrl").and_then(serde_json::Value::as_str).is_none() { action("devices.relay", "commit", serde_json::json!({ "url": RELAY }))?; }
        if read.get("phone").and_then(serde_json::Value::as_bool) != Some(true) { action("devices.phone", "commit", serde_json::json!({ "op": "on" }))?; }
        let pair = action("devices.phone", "commit", serde_json::json!({ "op": "pair", "enclavis": true }))?;
        let link = pair.get("link").and_then(serde_json::Value::as_str).ok_or("Connect gave no pairing link")?;
        Ok::<_, String>(format!("{origin}/settings/connections#connect-link={}", component(link)))
    })();
    match made {
        Ok(web) => { log("link started"); open_page(&web); }
        Err(error) => log(&format!("link not started: {error}")),
    }
    crate::tray::refresh();
}

/// Open Enclavis: the Enclavis web the install named.
pub(crate) fn open_enclavis() {
    match web_origin() {
        Some(origin) => open_page(&origin),
        None => log("Enclavis is not set up on this Mac"),
    }
}

/// Set up this computer in the menu: connectd's one runner install while it is not ready, then
/// what it found, in plain words. With no runner, connectd downloads it first, so the press may wait
/// some minutes. The runner's service starts it after the install returns, so the runner may answer a
/// little later.
pub(crate) fn set_up() {
    crate::tray::set_up_said(Some(crate::tray::SETTING_UP.to_string()));
    let state_of = |said: Result<serde_json::Value, String>| said.map(|said| said.get("state").and_then(serde_json::Value::as_str).unwrap_or("unknown").to_string());
    let repaired = action_within("devices.runner_repair", "commit", serde_json::json!({}), Duration::from_secs(660));
    // Why connectd cannot set up the runner here, in its own plain words.
    let note = repaired.as_ref().ok().and_then(|said| said.get("note")?.as_str()).map(str::to_string);
    let mut state = state_of(repaired);
    for _ in 0..20 {
        if state.as_deref() != Ok("not_ready") { break; }
        std::thread::sleep(Duration::from_secs(1));
        state = state_of(action("devices.runner", "query", serde_json::json!({})));
    }
    log(&format!("set up: {}{}", state.as_deref().unwrap_or_else(|error| error), note.as_deref().map(|note| format!(": {note}")).unwrap_or_default()));
    crate::tray::set_up_said(match state.as_deref() { Ok("ready") => None, _ if note.is_some() => note, Ok("missing") => Some("Enclavis runner not set up. Try again".to_string()), _ => Some("Computer not ready. Try again".to_string()) });
}

/// The team row's press: lets the member key that waits link to this computer, with the window seat.
pub(crate) fn allow_key() {
    let read = action("devices.read", "query", serde_json::json!({})).ok();
    if let Some((_, Some(key))) = crate::tray::team_row(read.as_ref()) {
        match action("devices.team", "commit", serde_json::json!({ "op": "allow", "keyId": key })) { Ok(_) => log("member key allowed"), Err(error) => log(&format!("member key not allowed: {error}")) }
    }
    crate::tray::refresh();
}

/// Pause and Resume in the companion menu: the phone remote off and on.
pub(crate) fn phone(on: bool) {
    if let Err(error) = action("devices.phone", "commit", serde_json::json!({ "op": if on { "on" } else { "off" } })) { log(&format!("phone remote not changed: {error}")); }
    crate::tray::refresh();
}

/// The six digits typed in the notice. A wrong code asks again while the browser still waits.
pub(crate) fn typed(code: String) {
    if !crate::control_client::seated(Duration::from_secs(10)) { return log("code not sent: Connect gave no seat"); }
    match action("devices.phone", "commit", serde_json::json!({ "op": "confirm", "code": code })) {
        Ok(_) => { log("linked from the notice"); crate::notify::remove_phone_code(); }
        Err(error) => { log(&format!("code refused: {error}")); *ASKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Asked::Again; }
    }
    crate::tray::refresh();
}

/// Not me: the waiting browser is turned away.
pub(crate) fn not_me() {
    match action("devices.phone", "commit", serde_json::json!({ "op": "cancel" })) {
        Ok(_) => { log("turned away from the notice"); crate::notify::remove_phone_code(); }
        Err(error) => log(&format!("not turned away: {error}")),
    }
}

/// The ask in the window. The mark stays for a page that mounts after the event, so a loading window still shows it.
const ASK: &str = "window.connectPhoneCode = true; window.dispatchEvent(new Event('connect-phone-code'))";

/// With notices turned off, the window's Pair your phone sheet takes the six digits.
pub(crate) fn sheet<R: Runtime>(app: &AppHandle<R>) {
    *ASKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Asked::Sheet;
    log("asked for the code in the window");
    crate::deep_link::show(app);
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval(ASK); }
}

/// A window page that loads while a browser still waits for its code asks again, so a page that was blank
/// or reloaded at the ask still shows the sheet.
pub(crate) fn page_loaded<R: Runtime>(view: &tauri::Webview<R>) {
    if !on() || *ASKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) != Asked::Sheet { return; }
    log("asked again as the window loaded");
    let _ = view.eval(ASK);
}

/// How the person was asked for the waiting browser's code.
#[derive(Clone, PartialEq, Eq)]
enum Asked { Not, Notice, Again, Sheet }
static ASKED: std::sync::Mutex<Asked> = std::sync::Mutex::new(Asked::Not);

/// Watches for a browser that waits for its code, every two seconds, and asks for the code once for each.
fn watch<R: Runtime>(app: &AppHandle<R>) {
    let mut waiting: Option<String> = None;
    let mut team: Option<String> = None;
    loop {
        if let Ok(read) = action("devices.read", "query", serde_json::json!({})) {
            let pending = read.get("phonePending").filter(|pending| pending.is_object());
            let now = pending.map(|pending| pending.to_string());
            // The team row comes and goes with what connectd says, not only on a hover.
            let team_now = crate::tray::team_row(Some(&read)).map(|(text, _)| text);
            if team_now != team { team = team_now; crate::tray::refresh(); }
            let mut asked = ASKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if now != waiting {
                if waiting.is_some() { crate::notify::remove_phone_code(); }
                *asked = Asked::Not;
                waiting = now;
                crate::tray::refresh();
            }
            if let Some(pending) = pending {
                let name = pending.get("name").and_then(serde_json::Value::as_str).unwrap_or("A browser");
                if crate::notify::phone_code_refused() {
                    if *asked != Asked::Sheet { drop(asked); sheet(app); }
                } else if matches!(*asked, Asked::Not | Asked::Again) && crate::notify::post_phone_code(name, *asked == Asked::Again) {
                    *asked = Asked::Notice;
                }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Dev builds only: presses a menu item, closes the window or logs whether it shows, from lines in companion-stub-press.
#[cfg(feature = "presence-stub")]
pub(crate) fn stub_presses<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    std::thread::spawn(move || loop {
        let path = crate::data_dir().unwrap_or_default().join("companion-stub-press");
        if let Ok(text) = std::fs::read_to_string(&path) {
            let _ = std::fs::remove_file(&path);
            for press in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
                log(&format!("stub press {press}"));
                let window = app.get_webview_window("main");
                match press {
                    "close" => { if let Some(window) = window { let _ = window.close(); } }
                    "window" => log(&format!("window visible: {}", window.and_then(|window| window.is_visible().ok()).unwrap_or(false))),
                    _ => crate::tray::pressed(&app, press),
                }
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    });
}
