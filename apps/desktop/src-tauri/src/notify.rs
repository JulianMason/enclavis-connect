//! A macOS notification for each approval or item that needs the person. The app posts them
//! itself from what connectd says waits, read every two seconds, so a notice comes with the
//! window hidden, closed to the menu bar or slowed down by macOS. A notice carries a short title
//! and line only: never the input, a secret or an id the person would see. A click brings the
//! window forward and opens the item; once the item stops waiting its notice goes. An approval
//! whose Allow once needs neither the person's own click nor Touch ID also carries Allow once and
//! Deny, which answer it through the same gate as the window, without bringing the window
//! forward. macOS asks for permission the first time Connect posts one, never at start. Each item
//! is posted once while it waits, again only when its text changes or the post failed; while the
//! person has notices turned off nothing is posted, and what waits comes once they turn them on.
//! At start the notices left from before for items that no longer wait are taken away. Each
//! post's result goes to notify.log.
//! A presence-stub build logs each notice to notify-stub.log instead and never asks.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

const ID_LIMIT: usize = 200;
const TEXT_LIMIT: usize = 200;
const LOG_LIMIT: u64 = 256 * 1024;
/// Items whose notice did not reach the person, such as a failed post or an answer the gate refused, to post again while they wait.
static LOST: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// The item the last clicked notice points at, and the answer pressed inside it, until the window takes it.
#[derive(Default)]
pub struct PendingNotice(Mutex<Option<Taken>>);

#[derive(serde::Serialize)]
pub struct Taken {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<&'static str>,
}

/// An item id in the shape the window makes them: letters, digits and a few marks.
fn fits(id: &str) -> bool {
    (1..=ID_LIMIT).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

/// One plain line: no control characters, cut to fit.
fn plain(text: &str) -> String { text.chars().filter(|c| !c.is_control()).take(TEXT_LIMIT).collect() }

fn clicked<R: Runtime>(app: &AppHandle<R>, id: String, answer: Option<&'static str>) {
    if !fits(&id) { return; }
    if let Ok(mut pending) = app.state::<PendingNotice>().0.lock() { *pending = Some(Taken { id, answer }); }
    if answer.is_none() { crate::deep_link::show(app); }
    // The window asks for the item itself; no part of the notice goes into the script.
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-notification'))"); }
}

/// One line in notify.log, so a notice that never showed can be traced. The log starts again past its limit.
fn log(line: &str) {
    use std::io::Write;
    let Ok(path) = crate::data_dir().map(|dir| dir.join("notify.log")) else { return };
    let fresh = std::fs::metadata(&path).is_ok_and(|meta| meta.len() > LOG_LIMIT);
    let file = std::fs::OpenOptions::new().create(true).write(true).append(!fresh).truncate(fresh).open(&path);
    if let Ok(mut file) = file { let _ = writeln!(file, "{} {line}", unix_seconds()); }
}

fn unix_seconds() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs()) }

/// Keeps the click handler for the life of the app, and posts what waits.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    app.manage(PendingNotice::default());
    let handle = app.clone();
    mac::listen(Box::new(move |id, answer| clicked(&handle, id, answer)));
    let _ = std::thread::Builder::new().name("connect-notices".into()).spawn(watch);
}

/// What waits now, each as id, title and line. None when connectd does not answer.
fn waiting() -> Option<Vec<(String, String, String)>> {
    let read = crate::presence::ask_connect("notices.read", serde_json::json!({}))?;
    let text = |item: &serde_json::Value, key: &str| item.get(key).and_then(serde_json::Value::as_str).map(plain);
    Some(read.get("notices")?.as_array()?.iter().filter_map(|item| Some((text(item, "id")?, text(item, "title")?, text(item, "body")?))).filter(|(id, ..)| fits(id)).collect())
}

/// Posts each item once while it waits and takes its notice away once it stops. A connectd
/// that does not answer leaves the notices as they are.
fn watch() {
    let mut posted: HashMap<String, String> = HashMap::new();
    let mut started = false;
    loop {
        mac::check_allowed();
        if let Ok(mut lost) = LOST.lock() { for id in lost.drain(..) { posted.remove(&id); } }
        if let Some(now) = waiting() {
            // A notice left from before this start: the one whose item still waits counts as posted, the rest go.
            if !std::mem::replace(&mut started, true) {
                for id in mac::delivered() {
                    match now.iter().find(|(each, ..)| *each == id) { Some((_, title, body)) => { posted.insert(id, format!("{title}\n{body}")); } None => mac::remove(&id) }
                }
            }
            posted.retain(|id, _| { let keep = now.iter().any(|(each, ..)| each == id); if !keep { mac::remove(id); } keep });
            if mac::refused() { std::thread::sleep(Duration::from_secs(2)); continue; }
            for (id, title, body) in now {
                let said = format!("{title}\n{body}");
                if posted.get(&id) != Some(&said) && mac::post(&id, &title, &body, answerable(&id)) { posted.insert(id, said); }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Whether Allow once on this approval needs neither the person's own press nor Touch ID. The
/// window's gate checks again when the answer comes, so this only decides what the notice shows.
fn answerable(id: &str) -> bool {
    let Some(invocation) = id.strip_prefix("approval-") else { return false };
    let press_off = crate::presence::ask_connect("trust.read", serde_json::json!({})).and_then(|read| read.get("home")?.get("press_for_yes")?.as_bool()) == Some(false);
    press_off && crate::presence::reason_for(&serde_json::json!({ "actionId": "invocations.resume", "input": { "invocationId": invocation, "decision": "approve" } })).is_none()
}

/// The window could not answer from a notice: post it again while its item waits.
#[tauri::command]
pub fn connect_notice_again(id: String) { if fits(&id) { if let Ok(mut lost) = LOST.lock() { lost.push(id); } } }

/// The item the last clicked notice points at, with Allow or Deny when one was pressed in it, once. Null when there is none.
#[tauri::command]
pub fn connect_take_notification(pending: tauri::State<'_, PendingNotice>) -> Option<Taken> {
    pending.0.lock().ok().and_then(|mut id| id.take())
}

/// Dev builds only: each notice is a line in notify-stub.log, so a scratch run never asks macOS.
#[cfg(feature = "presence-stub")]
mod mac {
    fn log(line: &str) {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(crate::data_dir().unwrap_or_default().join("notify-stub.log")) { let _ = writeln!(file, "{line}"); }
    }
    pub fn listen(_on_click: Box<dyn Fn(String, Option<&'static str>) + Send + Sync>) {}
    pub fn check_allowed() {}
    pub fn refused() -> bool { false }
    /// The notices the log shows as still up: posted and not taken away since.
    pub fn delivered() -> Vec<String> {
        let text = std::fs::read_to_string(crate::data_dir().unwrap_or_default().join("notify-stub.log")).unwrap_or_default();
        let mut up: Vec<String> = Vec::new();
        for line in text.lines() {
            if let Some(id) = line.strip_prefix("notify ").and_then(|rest| rest.split(':').next()) { if !up.iter().any(|each| each == id) { up.push(id.to_string()); } }
            if let Some(id) = line.strip_prefix("unnotify ") { up.retain(|each| each != id); }
        }
        up
    }
    pub fn post(id: &str, title: &str, body: &str, answers: bool) -> bool {
        log(&format!("notify {id}: {title} | {body}{}", if answers { " [Allow once] [Deny]" } else { "" }));
        super::log(&format!("posted {id} (stub, never shown)"));
        true
    }
    pub fn remove(id: &str) { log(&format!("unnotify {id}")); }
}

#[cfg(all(not(target_os = "macos"), not(feature = "presence-stub")))]
mod mac {
    pub fn listen(_on_click: Box<dyn Fn(String, Option<&'static str>) + Send + Sync>) {}
    pub fn check_allowed() {}
    pub fn refused() -> bool { false }
    pub fn delivered() -> Vec<String> { Vec::new() }
    pub fn post(_id: &str, _title: &str, _body: &str, _answers: bool) -> bool { false }
    pub fn remove(_id: &str) {}
}

#[cfg(all(target_os = "macos", not(feature = "presence-stub")))]
mod mac {
    use block2::{Block, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_foundation::{NSError, NSString};
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{Once, OnceLock};

    #[link(name = "UserNotifications", kind = "framework")]
    extern "C" {}

    const ALERT: usize = 1 << 2;
    const DESTRUCTIVE: usize = 1 << 1;
    // UNNotificationPresentationOptionList and UNNotificationPresentationOptionBanner.
    const SHOWN_IN_FRONT: usize = (1 << 3) | (1 << 4);
    // UNNotificationInterruptionLevelTimeSensitive. macOS honours it only for an app signed with the
    // Time Sensitive entitlement, which needs a provisioning profile this build has not; without it
    // macOS treats the notice as active, so a Focus hides it unless the person allows Connect there.
    const TIME_SENSITIVE: usize = 2;
    /// The last authorisation macOS reported: -1 before the first answer, then UNAuthorizationStatus.
    static ALLOWED: AtomicIsize = AtomicIsize::new(-1);
    const CATEGORY: &str = "connect-approval";
    static ON_CLICK: OnceLock<Box<dyn Fn(String, Option<&'static str>) + Send + Sync>> = OnceLock::new();
    static ASKED: Once = Once::new();

    define_class!(
        // SAFETY: NSObject has no subclassing requirements and this class has no Drop.
        #[unsafe(super = NSObject)]
        struct NoticeClicks;

        unsafe impl NSObjectProtocol for NoticeClicks {}

        impl NoticeClicks {
            // SAFETY: the signature matches UNUserNotificationCenterDelegate.
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(&self, _center: &AnyObject, response: &AnyObject, done: &Block<dyn Fn()>) {
                let id: Option<Retained<NSString>> = unsafe {
                    let notification: Option<Retained<AnyObject>> = msg_send![response, notification];
                    let request: Option<Retained<AnyObject>> = notification.and_then(|notification| msg_send![&*notification, request]);
                    request.and_then(|request| msg_send![&*request, identifier])
                };
                let action: Option<Retained<NSString>> = unsafe { msg_send![response, actionIdentifier] };
                let answer = match action.map(|action| action.to_string()).as_deref() { Some("allow") => Some("allow"), Some("deny") => Some("deny"), _ => None };
                if let (Some(id), Some(on_click)) = (id, ON_CLICK.get()) { on_click(id.to_string(), answer); }
                done.call(());
            }

            // SAFETY: the signature matches UNUserNotificationCenterDelegate. Without it macOS hides a notice while Connect is in front.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(&self, _center: &AnyObject, _notification: &AnyObject, done: &Block<dyn Fn(usize)>) {
                done.call((SHOWN_IN_FRONT,));
            }
        }
    );

    /// The notification center, only inside a bundled app: macOS throws for a bare binary.
    fn center() -> Option<Retained<AnyObject>> {
        let bundle_class = AnyClass::get(c"NSBundle")?;
        let bundle: Option<Retained<AnyObject>> = unsafe { msg_send![bundle_class, mainBundle] };
        let named: Option<Retained<NSString>> = bundle.and_then(|bundle| unsafe { msg_send![&*bundle, bundleIdentifier] });
        named?;
        let class = AnyClass::get(c"UNUserNotificationCenter")?;
        unsafe { msg_send![class, currentNotificationCenter] }
    }

    fn action(id: &str, title: &str, options: usize) -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"UNNotificationAction")?;
        unsafe { msg_send![class, actionWithIdentifier: &*NSString::from_str(id), title: &*NSString::from_str(title), options: options] }
    }

    /// The one kind of notice that carries Allow once and Deny. Neither brings the window forward.
    fn answer_kind(center: &AnyObject) -> Option<()> {
        let (array, set, category) = (AnyClass::get(c"NSArray")?, AnyClass::get(c"NSSet")?, AnyClass::get(c"UNNotificationCategory")?);
        let (allow, deny) = (action("allow", "Allow once", 0)?, action("deny", "Deny", DESTRUCTIVE)?);
        let first: Retained<AnyObject> = unsafe { msg_send![array, arrayWithObject: &*allow] };
        let both: Retained<AnyObject> = unsafe { msg_send![&*first, arrayByAddingObject: &*deny] };
        let none: Retained<AnyObject> = unsafe { msg_send![array, array] };
        let kind: Option<Retained<AnyObject>> = unsafe { msg_send![category, categoryWithIdentifier: &*NSString::from_str(CATEGORY), actions: &*both, intentIdentifiers: &*none, options: 0usize] };
        let kind = kind?;
        let kinds: Retained<AnyObject> = unsafe { msg_send![set, setWithObject: &*kind] };
        let () = unsafe { msg_send![center, setNotificationCategories: &*kinds] };
        Some(())
    }

    pub fn listen(on_click: Box<dyn Fn(String, Option<&'static str>) + Send + Sync>) {
        let _ = ON_CLICK.set(on_click);
        let Some(center) = center() else { return };
        answer_kind(&center);
        let clicks: Retained<NoticeClicks> = unsafe { msg_send![NoticeClicks::alloc(), init] };
        let () = unsafe { msg_send![&*center, setDelegate: &*clicks] };
        // The center keeps its delegate weakly; this one lives as long as the app.
        std::mem::forget(clicks);
    }

    fn ids(id: &str) -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"NSArray")?;
        let id = NSString::from_str(id);
        unsafe { msg_send![class, arrayWithObject: &*id] }
    }

    /// Whether the person turned notices off for Connect. Nothing is posted until they turn them on.
    pub fn refused() -> bool { ALLOWED.load(Ordering::SeqCst) == 1 }

    /// The ids of Connect's notices still in Notification Centre, waiting up to two seconds for macOS.
    pub fn delivered() -> Vec<String> {
        let Some(center) = center() else { return Vec::new() };
        let (send, take) = std::sync::mpsc::channel::<Vec<String>>();
        let reply = RcBlock::new(move |notices: *mut AnyObject| {
            let mut ids = Vec::new();
            if let Some(notices) = unsafe { notices.as_ref() } {
                let count: usize = unsafe { msg_send![notices, count] };
                for at in 0..count {
                    let notice: Option<Retained<AnyObject>> = unsafe { msg_send![notices, objectAtIndex: at] };
                    let request: Option<Retained<AnyObject>> = notice.and_then(|notice| unsafe { msg_send![&*notice, request] });
                    let id: Option<Retained<NSString>> = request.and_then(|request| unsafe { msg_send![&*request, identifier] });
                    if let Some(id) = id { ids.push(id.to_string()); }
                }
            }
            let _ = send.send(ids);
        });
        let () = unsafe { msg_send![&*center, getDeliveredNotificationsWithCompletionHandler: &*reply] };
        take.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or_default()
    }

    /// Reads whether macOS allows notices now, and logs each change.
    pub fn check_allowed() {
        let Some(center) = center() else { return };
        let reply = RcBlock::new(|settings: *mut AnyObject| {
            let Some(settings) = (unsafe { settings.as_ref() }) else { return };
            let status: isize = unsafe { msg_send![settings, authorizationStatus] };
            let before = ALLOWED.swap(status, Ordering::SeqCst);
            if before != status { super::log(&format!("authorisation {before} -> {status}")); }
        });
        let () = unsafe { msg_send![&*center, getNotificationSettingsWithCompletionHandler: &*reply] };
    }

    fn error_text(error: *mut NSError) -> Option<String> {
        let error = unsafe { error.as_ref() }?;
        let code: isize = unsafe { msg_send![error, code] };
        let text: Retained<NSString> = unsafe { msg_send![error, localizedDescription] };
        Some(format!("{text} (code {code})"))
    }

    pub fn post(id: &str, title: &str, body: &str, answers: bool) -> bool {
        let Some(center) = center() else { super::log(&format!("not posted {id}: no notification center")); return false };
        ASKED.call_once(|| {
            let reply = RcBlock::new(|granted: Bool, error: *mut NSError| {
                super::log(&format!("permission {}{}", if granted.as_bool() { "granted" } else { "not granted" }, error_text(error).map(|text| format!(": {text}")).unwrap_or_default()));
            });
            let () = unsafe { msg_send![&*center, requestAuthorizationWithOptions: ALERT, completionHandler: &*reply] };
        });
        let (Some(content_class), Some(request_class)) = (AnyClass::get(c"UNMutableNotificationContent"), AnyClass::get(c"UNNotificationRequest")) else { return false };
        let content: Retained<AnyObject> = unsafe { msg_send![content_class, new] };
        let () = unsafe { msg_send![&*content, setTitle: &*NSString::from_str(title)] };
        let () = unsafe { msg_send![&*content, setBody: &*NSString::from_str(body)] };
        if id.starts_with("approval-") { let () = unsafe { msg_send![&*content, setInterruptionLevel: TIME_SENSITIVE] }; }
        if answers { let () = unsafe { msg_send![&*content, setCategoryIdentifier: &*NSString::from_str(CATEGORY)] }; }
        let request: Option<Retained<AnyObject>> = unsafe { msg_send![request_class, requestWithIdentifier: &*NSString::from_str(id), content: &*content, trigger: Option::<&AnyObject>::None] };
        let Some(request) = request else { return false };
        let named = id.to_string();
        let done = RcBlock::new(move |error: *mut NSError| {
            let allowed = ALLOWED.load(Ordering::SeqCst);
            match error_text(error) {
                None => super::log(&format!("posted {named} (authorisation {allowed})")),
                Some(text) => { super::log(&format!("not posted {named}: {text} (authorisation {allowed})")); if let Ok(mut lost) = super::LOST.lock() { lost.push(named.clone()); } }
            }
        });
        let () = unsafe { msg_send![&*center, addNotificationRequest: &*request, withCompletionHandler: &*done] };
        true
    }

    pub fn remove(id: &str) {
        let (Some(center), Some(ids)) = (center(), ids(id)) else { return };
        let () = unsafe { msg_send![&*center, removeDeliveredNotificationsWithIdentifiers: &*ids] };
        let () = unsafe { msg_send![&*center, removePendingNotificationRequestsWithIdentifiers: &*ids] };
    }
}
