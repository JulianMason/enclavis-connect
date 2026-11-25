//! Opens the window where an `enclavis-connect://` link points. A link only moves the window:
//! nothing in it is run or written, and anything this file does not understand opens Home.
//! `enclavis-connect://room-wake?harness=<agentId>` shows the levels of one harness.
//! It may add `&wake=<id>` to point at one run of that harness; a run id of any other shape is dropped.
//! `enclavis-connect://connect?service=<name>` shows a service a harness asked for in Connect; only the owner adds it.

use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_deep_link::DeepLinkExt;

const SCHEME: &str = "enclavis-connect";
const LINK_LIMIT: usize = 512;
const HARNESS_LIMIT: usize = 128;
const SERVICE_LIMIT: usize = 64;

/// Where the last link asked the window to go, until the window takes it.
#[derive(Default)]
pub struct PendingLink(Mutex<Option<Place>>);

/// A harness to show on Account, a service to connect, or Home when there is neither.
#[derive(Clone, serde::Serialize)]
pub struct Place {
    #[serde(skip_serializing_if = "Option::is_none")]
    harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    wake: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    connect: Option<String>,
}

/// A run id only in the exact shape `wake-` and a lower case version 4 UUID.
fn is_wake_id(value: &str) -> bool {
    let Some(uuid) = value.strip_prefix("wake-") else { return false };
    let bytes = uuid.as_bytes();
    bytes.len() == 36 && bytes.iter().enumerate().all(|(at, byte)| match at {
        8 | 13 | 18 | 23 => *byte == b'-',
        14 => *byte == b'4',
        19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
        _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
    })
}

/// The harness a link names, and the run when it names one, only when every part of the link is exactly the known shape.
fn place_of(url: &Url) -> Place {
    let none = Place { harness: None, wake: None, connect: None };
    if url.scheme() != SCHEME || url.as_str().len() > LINK_LIMIT || !matches!(url.host_str(), Some("room-wake" | "connect")) { return none; }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/") { return none; }
    if url.host_str() == Some("connect") {
        let mut pairs = url.query_pairs();
        let (Some((key, service)), None) = (pairs.next(), pairs.next()) else { return none };
        let fits = key == "service" && (1..=SERVICE_LIMIT).contains(&service.chars().count()) && service.chars().next().is_some_and(char::is_alphanumeric)
            && service.chars().all(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '&' | '+' | '\'' | '(' | ')' | '_' | '-'));
        return if fits { Place { connect: Some(service.into_owned()), ..none } } else { none };
    }
    let Some(query) = url.query() else { return none };
    let (named, run) = match query.split_once("&wake=") { Some((named, run)) => (named, Some(run)), None => (query, None) };
    let Some(value) = named.strip_prefix("harness=") else { return none };
    let fits = (1..=HARNESS_LIMIT).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'));
    if !fits { return none; }
    Place { harness: Some(value.to_string()), wake: run.filter(|run| is_wake_id(run)).map(str::to_string), connect: None }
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
    if let Ok(mut pending) = app.state::<PendingLink>().0.lock() { *pending = Some(place_of(url)); }
    show(app);
    // The window asks for the place itself; no part of the link goes into the script.
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-link'))"); }
}

/// Follows links that arrive while Connect runs and the one it was opened with.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    app.manage(PendingLink::default());
    crate::notify::listen(app);
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| open(&handle, &event.urls()));
    if let Ok(Some(urls)) = app.deep_link().get_current() { open(app, &urls); }
}

/// The place the last link asked for, once. Null when there is none.
#[tauri::command]
pub fn connect_take_link(pending: tauri::State<'_, PendingLink>) -> Option<Place> {
    pending.0.lock().ok().and_then(|mut place| place.take())
}

