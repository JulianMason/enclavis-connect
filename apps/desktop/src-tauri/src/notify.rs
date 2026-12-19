//! A macOS notification for each approval or item that needs the person. The app posts them
//! itself from what connectd says waits, read every two seconds, so a notice comes with the
//! window hidden, closed to the menu bar or slowed down by macOS. A notice carries a short title
//! and line only: never the input, a secret or an id the person would see. A click brings the
//! window forward and opens the item; once the item stops waiting, however it was answered, its
//! notice goes from the screen and from Notification Centre.
//!
//! An approval's notice carries the answers its card has: Allow once, Always allow where the card
//! offers it, and Deny. The Mac app sends the answer to connectd itself, with the window's seat, so
//! it works with the window closed and when the press started Connect. Deny always answers. A
//! press on a notice's button is the person's own press, so Allow once and Always allow answer
//! from the notice too; when Touch ID for approvals asks for this call, Touch ID runs first. A
//! person who turns off "Approve from the notification" in Permissions gets the card instead of a yes.
//! An approval with no card to name the call carries Open only. A press on one already answered
//! says so and changes nothing.
//!
//! macOS asks for permission the first time Connect posts one, never at start. Each item is posted
//! once while it waits, again only when it changes or the post failed; while the person has
//! notices turned off nothing is posted, and what waits comes once they turn them on. At start
//! the notices left from before for items that no longer wait are taken away. Each post and each
//! answer goes to notify.log.
//! A presence-stub build logs each notice to notify-stub.log instead and never asks.
//!
//! The companion's one notice of its own asks for the six digits a waiting browser shows: a text
//! field, and Not me. What is typed goes to connectd and nowhere else, never to a log.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};

const ID_LIMIT: usize = 200;
const TEXT_LIMIT: usize = 200;
const LOG_LIMIT: u64 = 256 * 1024;
/// How long an answer from a notice waits for connectd, as the card's answer does.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
/// The notice that says a pressed approval was already answered.
const ANSWERED_ALREADY: &str = "approval-answered-already";
/// How long that notice stays before Connect takes it away; no item waits under it to clear it.
const ANSWERED_SHOWN: Duration = Duration::from_secs(30);
/// When that notice went up.
static ANSWERED_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// Items whose notice did not reach the person, such as a failed post or an answer that did not land, to post again while they wait.
static LOST: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// What the person pressed in a notice: its body, one of its buttons, or the text they typed in it.
#[derive(Clone, PartialEq, Eq)]
pub enum Pressed { Body, Open, Allow, Always, Deny, NotMe, Typed(String) }

impl Pressed {
    /// The press a notice's action names. An action Connect does not know opens the item.
    pub fn of(action: &str) -> Self {
        match action { "allow" => Self::Allow, "always" => Self::Always, "deny" => Self::Deny, "open" => Self::Open, "not-me" => Self::NotMe, _ => Self::Body }
    }
}

/// Never the typed text: it is a pairing code.
impl std::fmt::Debug for Pressed {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(match self { Self::Body => "Body", Self::Open => "Open", Self::Allow => "Allow", Self::Always => "Always", Self::Deny => "Deny", Self::NotMe => "NotMe", Self::Typed(_) => "Typed" })
    }
}

/// The companion's notice for a browser that waits for its code.
const PHONE_CODE: &str = "phone-code";

/// Asks for the six digits the waiting browser shows. False when it could not be posted.
pub(crate) fn post_phone_code(name: &str, again: bool) -> bool {
    let name: String = plain(name).chars().take(40).collect();
    let body = if again { "That code did not match. Type the six digits your browser shows.".to_string() } else { format!("{name} waits. Type the six digits your browser shows. If you did not start this, press Not me.") };
    mac::post(PHONE_CODE, "Link Enclavis to this Mac", &body, &["code", "not-me"])
}

pub(crate) fn remove_phone_code() { mac::remove(PHONE_CODE); }

/// Whether the person turned notices off, so the window asks for the code.
pub(crate) fn phone_code_refused() -> bool { mac::refused() }

/// The item the last opened notice points at, until the window takes it.
#[derive(Default)]
pub struct PendingNotice(Mutex<Option<Taken>>);

#[derive(serde::Serialize)]
pub struct Taken { id: String }

/// One notice as connectd says it: the item, its title and line, and the buttons it carries.
struct Notice { id: String, title: String, body: String, actions: Vec<String> }

/// An item id in the shape the window makes them: letters, digits and a few marks.
fn fits(id: &str) -> bool {
    (1..=ID_LIMIT).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

/// One plain line: no control characters, cut to fit.
fn plain(text: &str) -> String { text.chars().filter(|c| !c.is_control()).take(TEXT_LIMIT).collect() }

/// Brings the window forward at the item.
fn open<R: Runtime>(app: &AppHandle<R>, id: String) {
    let id = if id.starts_with("approval-") { id.split('.').next().unwrap_or_default().to_owned() } else { id };
    log(&format!("opened {id}"));
    if let Ok(mut pending) = app.state::<PendingNotice>().0.lock() { *pending = Some(Taken { id }); }
    crate::deep_link::show(app);
    // The window asks for the item itself; no part of the notice goes into the script.
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-notification'))"); }
}

/// Tells the window that what waits changed, so the bell reads again in the same pass that posts or takes a notice away.
fn changed<R: Runtime>(app: &AppHandle<R>) {
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-notices'))"); }
}

fn pressed<R: Runtime>(app: &AppHandle<R>, id: String, press: Pressed) {
    if !fits(&id) { return; }
    if id == PHONE_CODE {
        log(&format!("pressed {id}: {press:?}"));
        match press {
            Pressed::Typed(code) => { let _ = std::thread::Builder::new().name("connect-phone-code".into()).spawn(move || crate::companion::typed(code)); }
            Pressed::NotMe => { let _ = std::thread::Builder::new().name("connect-phone-code".into()).spawn(crate::companion::not_me); }
            _ => crate::companion::sheet(app),
        }
        return;
    }
    log(&format!("pressed {id}: {press:?}"));
    match press {
        Pressed::Body | Pressed::Open => open(app, id),
        // The answer waits on connectd, and perhaps on Touch ID, so it runs off the thread macOS called.
        _ => { let app = app.clone(); let _ = std::thread::Builder::new().name("connect-notice-answer".into()).spawn(move || answer(&app, id, press)); }
    }
}

/// The waiting approval this notice is for, None when connectd does not answer, and Some(None) when nothing waits under it.
fn waiting_approval(id: &str) -> Option<Option<serde_json::Value>> {
    use sha2::{Digest, Sha256};
    let status = crate::presence::ask_connect("product.status", serde_json::json!({}))?;
    let mut found = None;
    for approval in status.get("pendingApprovals")?.as_array()? {
        let authority = approval.get("authorityId").and_then(serde_json::Value::as_str).unwrap_or("local");
        let invocation = approval.get("invocationId")?.as_str()?;
        let continuation = approval.get("continuationId")?.as_str()?;
        let decision = approval.get("decisionDigest")?.as_str()?;
        let binding = Sha256::digest(format!("{authority}:{invocation}:{continuation}:{decision}").as_bytes());
        if id == format!("approval-{invocation}.{binding:x}") {
            if found.is_some() { return None; }
            found = Some(approval.clone());
        }
    }
    Some(found)
}

/// A missing approval can also have expired or become unreachable.
fn answered_already(id: &str) {
    log(&format!("answer unconfirmed {id}: the approval is no longer shown"));
    mac::remove(id);
    if mac::post(ANSWERED_ALREADY, "That approval is no longer shown", "Open Connect to check Activity.", &[]) {
        if let Ok(mut at) = ANSWERED_AT.lock() { *at = Some(Instant::now()); }
    }
}

/// The answer did not land: the notice comes again while the approval waits.
fn again(id: &str, why: &str) {
    log(&format!("not answered {id}: {why}"));
    if let Ok(mut lost) = LOST.lock() { lost.push(id.to_string()); }
}

/// Answers an approval from its notice, with the window's seat, through the same checks as its card.
fn answer<R: Runtime>(app: &AppHandle<R>, id: String, press: Pressed) {
    // Older notifications carry only an invocation, so their buttons can only open the card.
    let Some((invocation, _)) = id.strip_prefix("approval-").and_then(|s| s.split_once('.')) else { return open(app, id) };
    let approval = match waiting_approval(&id) {
        None => return again(&id, "Connect did not answer"),
        Some(None) => return answered_already(&id),
        Some(Some(approval)) => approval,
    };
    let text = |key: &str| approval.get(key).and_then(serde_json::Value::as_str).map(str::to_string);
    let (Some(continuation), authority) = (text("continuationId"), text("authorityId")) else { return again(&id, "the approval has no continuation") };
    let yes = press != Pressed::Deny;
    // A delivered notification can outlive the card or its option to remember.
    if yes && (!approval.get("card").is_some_and(serde_json::Value::is_object) ||
        (press == Pressed::Always && (authority.as_deref() == Some("enclavis") || approval.pointer("/card/rememberLabel").is_some() || approval.pointer("/card/remember").and_then(serde_json::Value::as_bool) != Some(true)))) {
        return open(app, id);
    }
    let mut input = serde_json::json!({ "invocationId": invocation, "continuationId": continuation, "decision": if yes { "approve" } else { "deny" }, "via": "notification" });
    if let Some(authority) = authority { input["authorityId"] = authority.into(); }
    if press == Pressed::Always { input["remember"] = true.into(); }
    let envelope = serde_json::json!({ "schema": "connect.control.v1", "actionId": "invocations.resume", "operation": "resume", "input": input });
    if !crate::control_client::seated(Duration::from_secs(10)) { return again(&id, "Connect gave no seat"); }
    if yes {
        if !yes_from_notice() {
            log(&format!("{id}: notification approval unavailable, so the card opens"));
            return open(app, id);
        }
        let reason = crate::presence::reason_for(&envelope);
        if let Some(reason) = &reason {
            log(&format!("touch id for {id}: {reason}"));
            if !crate::presence::confirm(reason) { return again(&id, "Touch ID did not pass"); }
        }
        // The prompt can outlast the approval, its continuation or the option to remember it.
        if !yes_from_notice() || (reason.is_none() && crate::presence::reason_for(&envelope).is_some()) ||
            waiting_approval(&id).flatten().as_ref() != Some(&approval) { return open(app, id); }
    }
    let sent = crate::control_client::post_request("/v1/control/action", &envelope.to_string())
        .and_then(|request| crate::control_client::request_within(&request, ANSWER_TIMEOUT));
    match sent {
        Ok(_) if approval.get("authorityId").and_then(serde_json::Value::as_str) == Some("enclavis") => {
            log(&format!("account returned a terminal result for {id}: {press:?}")); mac::remove(&id); changed(app);
        }
        Ok(_) => { log(&format!("answered {id} from the notification: {press:?}")); mac::remove(&id); changed(app); }
        Err(error) if error == "approval_unconfirmed" => { log(&format!("account answer unconfirmed {id}")); open(app, id); }
        Err(error) => match waiting_approval(&id) {
            Some(None) => answered_already(&id),
            _ => again(&id, &error),
        },
    }
}

/// A missing permission read falls back to the card, never to Allow.
fn yes_from_notice() -> bool {
    crate::presence::ask_connect("trust.read", serde_json::json!({})).is_some_and(|read| {
        read.get("home").is_some_and(|home| {
            home.get("approve_from_notification").and_then(serde_json::Value::as_bool) == Some(true) &&
            home.get("notify_approvals").and_then(serde_json::Value::as_bool) == Some(true)
        })
    })
}

/// One line in notify.log, so a notice that never showed can be traced.
fn log(line: &str) { log_to("notify.log", line); }

/// One line in a log beside connectd's own. The log starts again past its limit. On a new Mac the data folder
/// may not be there yet, as when Connect failed to start, so the log makes it as connectd does: for the owner only.
pub(crate) fn log_to(name: &str, line: &str) {
    use std::io::Write;
    let Ok(dir) = crate::data_dir() else { return };
    let mut folder = std::fs::DirBuilder::new();
    folder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
    let _ = folder.create(&dir);
    let path = dir.join(name);
    let fresh = std::fs::metadata(&path).is_ok_and(|meta| meta.len() > LOG_LIMIT);
    let file = std::fs::OpenOptions::new().create(true).write(true).append(!fresh).truncate(fresh).open(&path);
    if let Ok(mut file) = file { let _ = writeln!(file, "{} {line}", unix_seconds()); }
}

fn unix_seconds() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs()) }

/// Registers the kinds of notice and the press handler for the life of the app, and posts what waits.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    app.manage(PendingNotice::default());
    let handle = app.clone();
    mac::listen(Box::new(move |id, press| pressed(&handle, id, press)));
    let handle = app.clone();
    let _ = std::thread::Builder::new().name("connect-notices".into()).spawn(move || watch(&handle));
}

/// What waits now. None when connectd does not answer.
fn waiting() -> Option<Vec<Notice>> {
    let read = crate::presence::ask_connect("notices.read", serde_json::json!({}))?;
    let text = |item: &serde_json::Value, key: &str| item.get(key).and_then(serde_json::Value::as_str).map(plain);
    let actions = |item: &serde_json::Value| item.get("actions").and_then(serde_json::Value::as_array).map(|all| all.iter().filter_map(serde_json::Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    Some(read.get("notices")?.as_array()?.iter().filter_map(|item| {
        let mut id = item.get("id")?.as_str()?.to_owned();
        if id.starts_with("approval-") {
            if let Some(binding) = item.get("binding").and_then(serde_json::Value::as_str) { id.push('.'); id.push_str(binding); }
            else { return Some(Notice { id, title: text(item, "title")?, body: text(item, "body")?, actions: vec!["open".into()] }); }
        }
        Some(Notice { id, title: text(item, "title")?, body: text(item, "body")?, actions: actions(item) })
    }).filter(|notice| fits(&notice.id)).collect())
}

/// Posts each item once while it waits and takes its notice away once it stops. A connectd
/// that does not answer leaves the notices as they are.
fn watch<R: Runtime>(app: &AppHandle<R>) {
    let mut posted: HashMap<String, String> = HashMap::new();
    let mut started = false;
    loop {
        mac::check_allowed();
        if let Ok(mut lost) = LOST.lock() { for id in lost.drain(..) { posted.remove(&id); } }
        if let Ok(mut at) = ANSWERED_AT.lock() { if at.is_some_and(|posted| posted.elapsed() >= ANSWERED_SHOWN) { *at = None; mac::remove(ANSWERED_ALREADY); } }
        let count = posted.len();
        if let Some(now) = waiting() {
            let said = |notice: &Notice| format!("{}\n{}\n{}", notice.title, notice.body, notice.actions.join(" "));
            // Keep current informational notices, but replace all old approval buttons.
            if !std::mem::replace(&mut started, true) {
                for id in mac::delivered() {
                    match now.iter().find(|notice| notice.id == id) {
                        // An old notice could still carry Allow after the owner disabled it.
                        Some(notice) if !id.starts_with("approval-") => { posted.insert(id, said(notice)); }
                        _ => mac::remove(&id),
                    }
                }
            }
            posted.retain(|id, _| { let keep = now.iter().any(|notice| notice.id == *id); if !keep { log(&format!("removed {id}: it no longer waits")); mac::remove(id); } keep });
            if posted.len() != count { changed(app); }
            if mac::refused() { std::thread::sleep(Duration::from_secs(2)); continue; }
            for notice in now {
                let text = said(&notice);
                let actions: Vec<&str> = notice.actions.iter().map(String::as_str).collect();
                if posted.get(&notice.id) != Some(&text) && mac::post(&notice.id, &notice.title, &notice.body, &actions) { posted.insert(notice.id, text); changed(app); }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// The item the last opened notice points at, once. Null when there is none.
#[tauri::command]
pub fn connect_take_notification(pending: tauri::State<'_, PendingNotice>) -> Option<Taken> {
    pending.0.lock().ok().and_then(|mut id| id.take())
}

/// The kind of notice for these buttons, and the buttons in the order macOS shows them, with the
/// words on the card. None for a notice with no buttons.
fn kind_of(actions: &[&str]) -> Option<&'static str> {
    if actions.contains(&"code") { Some("connect-phone-code") }
    else if actions.contains(&"always") { Some("connect-approval-always") }
    else if actions.contains(&"allow") { Some("connect-approval") }
    else if actions.contains(&"deny") { Some("connect-open-deny") }
    else if actions.contains(&"open") { Some("connect-open") }
    else { None }
}

/// Each kind of notice and its buttons, each as its action id and the words on the card. The
/// action "code" is a text field.
const KINDS: [(&str, &[(&str, &str)]); 5] = [
    ("connect-open-deny", &[("open", "Open"), ("deny", "Deny")]),
    ("connect-approval", &[("allow", "Allow once"), ("deny", "Deny")]),
    ("connect-approval-always", &[("allow", "Allow once"), ("always", "Always allow"), ("deny", "Deny")]),
    ("connect-open", &[("open", "Open")]),
    ("connect-phone-code", &[("code", "Type the six digits"), ("not-me", "Not me")]),
];
/// The text field's button and the hint inside it.
const CODE_FIELD: (&str, &str) = ("Link", "Six digits");

/// Dev builds only: each notice is a line in notify-stub.log, so a scratch run never asks macOS.
/// A scratch run presses a notice's button by writing "ID ACTION" lines to notify-stub-press in
/// the data folder; each reaches the same handler macOS calls with the person's response.
#[cfg(feature = "presence-stub")]
mod mac {
    use super::Pressed;
    fn log(line: &str) {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(crate::data_dir().unwrap_or_default().join("notify-stub.log")) { let _ = writeln!(file, "{line}"); }
    }
    fn words(kind: &str) -> String {
        super::KINDS.iter().find(|(each, _)| *each == kind).map(|(_, actions)| actions.iter().map(|(id, words)| if *id == "code" { format!("{words} (text field: {}, {})", super::CODE_FIELD.0, super::CODE_FIELD.1) } else { words.to_string() }).collect::<Vec<_>>().join(", ")).unwrap_or_default()
    }
    pub fn listen(on_press: Box<dyn Fn(String, Pressed) + Send + Sync>) {
        for (kind, _) in super::KINDS { log(&format!("category {kind}: {}", words(kind))); }
        let _ = std::thread::Builder::new().name("connect-notice-stub-press".into()).spawn(move || loop {
            let path = crate::data_dir().unwrap_or_default().join("notify-stub-press");
            if let Ok(text) = std::fs::read_to_string(&path) {
                let _ = std::fs::remove_file(&path);
                // "ID code DIGITS" types in the text field; the digits are not logged.
                for (id, action) in text.lines().filter_map(|line| line.split_once(' ')) {
                    let press = match action.split_once(' ') { Some(("code", typed)) => Pressed::Typed(typed.to_string()), _ => Pressed::of(action) };
                    log(&format!("response {id} {}", if matches!(press, Pressed::Typed(_)) { "code" } else { action }));
                    on_press(id.to_string(), press);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(300));
        });
    }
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
    pub fn post(id: &str, title: &str, body: &str, actions: &[&str]) -> bool {
        let kind = super::kind_of(actions).map(|kind| format!(" [{kind}: {}]", words(kind))).unwrap_or_default();
        log(&format!("notify {id}: {title} | {body}{kind}"));
        super::log(&format!("posted {id} (stub, never shown)"));
        true
    }
    pub fn remove(id: &str) { log(&format!("unnotify {id}")); }
}

#[cfg(all(not(target_os = "macos"), not(feature = "presence-stub")))]
mod mac {
    pub fn listen(_on_press: Box<dyn Fn(String, super::Pressed) + Send + Sync>) {}
    pub fn check_allowed() {}
    pub fn refused() -> bool { false }
    pub fn delivered() -> Vec<String> { Vec::new() }
    pub fn post(_id: &str, _title: &str, _body: &str, _actions: &[&str]) -> bool { false }
    pub fn remove(_id: &str) {}
}

#[cfg(all(target_os = "macos", not(feature = "presence-stub")))]
mod mac {
    use block2::{Block, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_foundation::{NSError, NSString};
    use super::Pressed;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{Once, OnceLock};

    #[link(name = "UserNotifications", kind = "framework")]
    extern "C" {}

    const ALERT: usize = 1 << 2;
    const DESTRUCTIVE: usize = 1 << 1;
    // UNNotificationActionOptionForeground: Open brings Connect forward.
    const FOREGROUND: usize = 1 << 2;
    // UNNotificationPresentationOptionList and UNNotificationPresentationOptionBanner.
    const SHOWN_IN_FRONT: usize = (1 << 3) | (1 << 4);
    // UNNotificationInterruptionLevelTimeSensitive. macOS honours it only for an app signed with the
    // Time Sensitive entitlement, which needs a provisioning profile this build has not; without it
    // macOS treats the notice as active, so a Focus hides it unless the person allows Connect there.
    const TIME_SENSITIVE: usize = 2;
    /// The last authorisation macOS reported: -1 before the first answer, then UNAuthorizationStatus.
    static ALLOWED: AtomicIsize = AtomicIsize::new(-1);
    static ON_PRESS: OnceLock<Box<dyn Fn(String, Pressed) + Send + Sync>> = OnceLock::new();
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
                let action = action.map(|action| action.to_string()).unwrap_or_default();
                // The text field answers with a UNTextInputNotificationResponse, which carries what was typed.
                let typed: Option<Retained<NSString>> = if action == "code" && AnyClass::get(c"UNTextInputNotificationResponse").is_some_and(|class| unsafe { msg_send![response, isKindOfClass: class] }) { unsafe { msg_send![response, userText] } } else { None };
                // The body's own press comes as UNNotificationDefaultActionIdentifier, which opens the item.
                let press = match typed { Some(text) => Pressed::Typed(text.to_string()), None => Pressed::of(&action) };
                if let (Some(id), Some(on_press)) = (id, ON_PRESS.get()) { on_press(id.to_string(), press); }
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
        if id == "code" {
            let class = AnyClass::get(c"UNTextInputNotificationAction")?;
            let (button, hint) = super::CODE_FIELD;
            return unsafe { msg_send![class, actionWithIdentifier: &*NSString::from_str(id), title: &*NSString::from_str(title), options: options, textInputButtonTitle: &*NSString::from_str(button), textInputPlaceholder: &*NSString::from_str(hint)] };
        }
        let class = AnyClass::get(c"UNNotificationAction")?;
        unsafe { msg_send![class, actionWithIdentifier: &*NSString::from_str(id), title: &*NSString::from_str(title), options: options] }
    }

    /// The kinds of notice with buttons. Allow once, Always allow and Deny answer without bringing
    /// the window forward; Open brings it.
    fn kinds(center: &AnyObject) -> Option<()> {
        let (array, set, category) = (AnyClass::get(c"NSArray")?, AnyClass::get(c"NSSet")?, AnyClass::get(c"UNNotificationCategory")?);
        let none: Retained<AnyObject> = unsafe { msg_send![array, array] };
        let mut kinds: Retained<AnyObject> = unsafe { msg_send![set, set] };
        for (kind, actions) in super::KINDS {
            let mut buttons: Retained<AnyObject> = unsafe { msg_send![array, array] };
            for (id, words) in actions {
                let options = match *id { "deny" | "not-me" => DESTRUCTIVE, "open" => FOREGROUND, _ => 0 };
                let button = action(id, words, options)?;
                buttons = unsafe { msg_send![&*buttons, arrayByAddingObject: &*button] };
            }
            let made: Option<Retained<AnyObject>> = unsafe { msg_send![category, categoryWithIdentifier: &*NSString::from_str(kind), actions: &*buttons, intentIdentifiers: &*none, options: 0usize] };
            let made = made?;
            kinds = unsafe { msg_send![&*kinds, setByAddingObject: &*made] };
        }
        let () = unsafe { msg_send![center, setNotificationCategories: &*kinds] };
        // What macOS kept, so notify.log shows the buttons are there.
        let reply = RcBlock::new(|kept: *mut AnyObject| {
            let Some(kept) = (unsafe { kept.as_ref() }) else { return };
            let all: Retained<AnyObject> = unsafe { msg_send![kept, allObjects] };
            let count: usize = unsafe { msg_send![&*all, count] };
            let mut ids = Vec::new();
            for at in 0..count {
                let kind: Option<Retained<AnyObject>> = unsafe { msg_send![&*all, objectAtIndex: at] };
                let id: Option<Retained<NSString>> = kind.and_then(|kind| unsafe { msg_send![&*kind, identifier] });
                if let Some(id) = id { ids.push(id.to_string()); }
            }
            ids.sort();
            super::log(&format!("categories {}", ids.join(", ")));
        });
        let () = unsafe { msg_send![center, getNotificationCategoriesWithCompletionHandler: &*reply] };
        Some(())
    }

    pub fn listen(on_press: Box<dyn Fn(String, Pressed) + Send + Sync>) {
        let _ = ON_PRESS.set(on_press);
        let Some(center) = center() else { return };
        kinds(&center);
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

    pub fn post(id: &str, title: &str, body: &str, actions: &[&str]) -> bool {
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
        if let Some(kind) = super::kind_of(actions) { let () = unsafe { msg_send![&*content, setCategoryIdentifier: &*NSString::from_str(kind)] }; }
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
