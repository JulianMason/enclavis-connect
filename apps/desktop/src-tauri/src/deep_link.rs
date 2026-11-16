//! Opens the window where an `enclavis-connect://` link points. A link only moves the window:
//! nothing in it is run, written or shown, and anything this file does not understand opens Home.
//! The only link today is `enclavis-connect://room-wake?harness=<agentId>`, the levels of one harness.

use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_deep_link::DeepLinkExt;

const SCHEME: &str = "enclavis-connect";
const LINK_LIMIT: usize = 512;
const HARNESS_LIMIT: usize = 128;

/// Where the last link asked the window to go, until the window takes it.
#[derive(Default)]
pub struct PendingLink(Mutex<Option<Place>>);

/// A harness to show on Account, or Home when there is none.
#[derive(Clone, serde::Serialize)]
pub struct Place {
    #[serde(skip_serializing_if = "Option::is_none")]
    harness: Option<String>,
}

/// The harness a link names, only when every part of the link is exactly the known shape.
fn harness_of(url: &Url) -> Option<String> {
    if url.scheme() != SCHEME || url.as_str().len() > LINK_LIMIT || url.host_str() != Some("room-wake") { return None; }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/") { return None; }
    let value = url.query()?.strip_prefix("harness=")?;
    let fits = (1..=HARNESS_LIMIT).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'));
    fits.then(|| value.to_string())
}

/// Brings the one Connect window forward.
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn open<R: Runtime>(app: &AppHandle<R>, urls: &[Url]) {
    let Some(url) = urls.last() else { return };
    if let Ok(mut pending) = app.state::<PendingLink>().0.lock() { *pending = Some(Place { harness: harness_of(url) }); }
    show(app);
    // The window asks for the place itself; no part of the link goes into the script.
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-link'))"); }
}

/// Follows links that arrive while Connect runs and the one it was opened with.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    app.manage(PendingLink::default());
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| open(&handle, &event.urls()));
    if let Ok(Some(urls)) = app.deep_link().get_current() { open(app, &urls); }
}

/// The place the last link asked for, once. Null when there is none.
#[tauri::command]
pub fn connect_take_link(pending: tauri::State<'_, PendingLink>) -> Option<Place> {
    pending.0.lock().ok().and_then(|mut place| place.take())
}
