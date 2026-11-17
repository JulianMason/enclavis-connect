//! A macOS notification for each approval or item that needs the person, posted by the window,
//! which already knows what to say. A notice carries a short title and line only: never the
//! input, a secret or an id the person would see. A click brings the window forward and opens
//! the item; answering it takes the notice away. macOS asks for permission the first time
//! Connect posts one, never at start. A presence-stub build logs instead and never asks.

use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};

const ID_LIMIT: usize = 200;
const TEXT_LIMIT: usize = 200;

/// The item the last clicked notice points at, until the window takes it.
#[derive(Default)]
pub struct PendingNotice(Mutex<Option<String>>);

/// An item id in the shape the window makes them: letters, digits and a few marks.
fn fits(id: &str) -> bool {
    (1..=ID_LIMIT).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

/// One plain line: no control characters, cut to fit.
fn plain(text: &str) -> String { text.chars().filter(|c| !c.is_control()).take(TEXT_LIMIT).collect() }

fn clicked<R: Runtime>(app: &AppHandle<R>, id: String) {
    if !fits(&id) { return; }
    if let Ok(mut pending) = app.state::<PendingNotice>().0.lock() { *pending = Some(id); }
    crate::deep_link::show(app);
    // The window asks for the item itself; no part of the notice goes into the script.
    if let Some(view) = app.get_webview_window("main") { let _ = view.eval("window.dispatchEvent(new Event('connect-notification'))"); }
}

/// Keeps the click handler for the life of the app.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    app.manage(PendingNotice::default());
    let handle = app.clone();
    mac::listen(Box::new(move |id| clicked(&handle, id)));
}

/// Posts one notice for one item. Posting the same id again replaces it.
#[tauri::command]
pub fn connect_notify(id: String, title: String, body: String) -> bool {
    fits(&id) && mac::post(&id, &plain(&title), &plain(&body))
}

/// Takes the notice for one item away, once it is answered or gone.
#[tauri::command]
pub fn connect_unnotify(id: String) { if fits(&id) { mac::remove(&id); } }

/// The item the last clicked notice points at, once. Null when there is none.
#[tauri::command]
pub fn connect_take_notification(pending: tauri::State<'_, PendingNotice>) -> Option<String> {
    pending.0.lock().ok().and_then(|mut id| id.take())
}

/// Dev builds only: each notice is a line in notify-stub.log, so a scratch run never asks macOS.
#[cfg(feature = "presence-stub")]
mod mac {
    fn log(line: &str) {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(crate::data_dir().unwrap_or_default().join("notify-stub.log")) { let _ = writeln!(file, "{line}"); }
    }
    pub fn listen(_on_click: Box<dyn Fn(String) + Send + Sync>) {}
    pub fn post(id: &str, title: &str, body: &str) -> bool { log(&format!("notify {id}: {title} | {body}")); true }
    pub fn remove(id: &str) { log(&format!("unnotify {id}")); }
}

#[cfg(all(not(target_os = "macos"), not(feature = "presence-stub")))]
mod mac {
    pub fn listen(_on_click: Box<dyn Fn(String) + Send + Sync>) {}
    pub fn post(_id: &str, _title: &str, _body: &str) -> bool { false }
    pub fn remove(_id: &str) {}
}

#[cfg(all(target_os = "macos", not(feature = "presence-stub")))]
mod mac {
    use block2::{Block, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_foundation::{NSError, NSString};
    use std::sync::{Once, OnceLock};

    #[link(name = "UserNotifications", kind = "framework")]
    extern "C" {}

    const ALERT: usize = 1 << 2;
    static ON_CLICK: OnceLock<Box<dyn Fn(String) + Send + Sync>> = OnceLock::new();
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
                if let (Some(id), Some(on_click)) = (id, ON_CLICK.get()) { on_click(id.to_string()); }
                done.call(());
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

    pub fn listen(on_click: Box<dyn Fn(String) + Send + Sync>) {
        let _ = ON_CLICK.set(on_click);
        let Some(center) = center() else { return };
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

    pub fn post(id: &str, title: &str, body: &str) -> bool {
        let Some(center) = center() else { return false };
        ASKED.call_once(|| {
            let reply = RcBlock::new(|_granted: Bool, _error: *mut NSError| {});
            let () = unsafe { msg_send![&*center, requestAuthorizationWithOptions: ALERT, completionHandler: &*reply] };
        });
        let (Some(content_class), Some(request_class)) = (AnyClass::get(c"UNMutableNotificationContent"), AnyClass::get(c"UNNotificationRequest")) else { return false };
        let content: Retained<AnyObject> = unsafe { msg_send![content_class, new] };
        let () = unsafe { msg_send![&*content, setTitle: &*NSString::from_str(title)] };
        let () = unsafe { msg_send![&*content, setBody: &*NSString::from_str(body)] };
        let request: Option<Retained<AnyObject>> = unsafe { msg_send![request_class, requestWithIdentifier: &*NSString::from_str(id), content: &*content, trigger: Option::<&AnyObject>::None] };
        let Some(request) = request else { return false };
        let () = unsafe { msg_send![&*center, addNotificationRequest: &*request, withCompletionHandler: Option::<&Block<dyn Fn(*mut NSError)>>::None] };
        true
    }

    pub fn remove(id: &str) {
        let (Some(center), Some(ids)) = (center(), ids(id)) else { return };
        let () = unsafe { msg_send![&*center, removeDeliveredNotificationsWithIdentifiers: &*ids] };
        let () = unsafe { msg_send![&*center, removePendingNotificationRequestsWithIdentifiers: &*ids] };
    }
}
