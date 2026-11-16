//! Allow on an approval counts only when a person pressed it on this Mac.
//!
//! macOS stamps every event another process posts with that process's id, and
//! the poster cannot clear it; a press from the mouse or keyboard carries 0.
//! An accessibility press makes no event at all. So the window watches its own
//! mouse and key events, keeps the last hardware one, and a yes answer goes to
//! connectd only when that press is fresh and, for a click, landed on the
//! button that sent it. A no answer needs nothing.

use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
enum Press {
    Click { when: Instant, x: f64, y: f64 },
    Key { when: Instant },
}

static LAST: Mutex<Option<Press>> = Mutex::new(None);
const FRESH: Duration = Duration::from_millis(1500);
const SLACK: f64 = 2.0;

/// The pressed button, in the web view's own coordinates.
#[derive(serde::Deserialize, Clone, Copy)]
pub(crate) struct At { x: f64, y: f64, width: f64, height: f64 }

/// Whether this envelope says yes to a waiting approval.
pub(crate) fn says_yes(envelope: &serde_json::Value) -> bool {
    envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("invocations.resume")
        && envelope.get("input").and_then(|input| input.get("decision")).and_then(serde_json::Value::as_str) != Some("deny")
}

/// Whether a person's own press sent this yes. One press answers once.
pub(crate) fn pressed_by_hand(at: Option<At>) -> bool {
    #[cfg(feature = "presence-stub")]
    if std::env::var_os("ENCLAVIS_CONNECT_PRESS_STUB").is_some() { return true; }
    match LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() {
        Some(Press::Click { when, x, y }) => when.elapsed() <= FRESH && at.is_some_and(|at| x >= at.x - SLACK && x <= at.x + at.width + SLACK && y >= at.y - SLACK && y <= at.y + at.height + SLACK),
        Some(Press::Key { when }) => when.elapsed() <= FRESH,
        None => false,
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn watch(window: &tauri::WebviewWindow) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
    use objc2_core_graphics::{CGEvent, CGEventField};
    use std::ptr::NonNull;

    let Ok(raw) = window.ns_window() else { return };
    let own: isize = unsafe { objc2::msg_send![&*(raw as *const objc2::runtime::AnyObject), windowNumber] };
    let window = window.clone();
    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let seen = unsafe { event.as_ref() };
        let by_hand = seen.CGEvent().is_some_and(|cg| CGEvent::integer_value_field(Some(&cg), CGEventField::EventSourceUnixProcessID) == 0);
        if seen.windowNumber() == own {
            let press = match seen.r#type() {
                NSEventType::LeftMouseUp => window.inner_size().ok().zip(window.scale_factor().ok()).map(|(size, scale)| {
                    let point = seen.locationInWindow();
                    Press::Click { when: Instant::now(), x: point.x, y: f64::from(size.height) / scale - point.y }
                }),
                NSEventType::KeyDown if matches!(seen.keyCode(), 36 | 49 | 76) => Some(Press::Key { when: Instant::now() }),
                _ => None,
            };
            if let Some(press) = press {
                *LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = by_hand.then_some(press);
            }
        }
        event.as_ptr()
    });
    // The monitor lives as long as the app; it is never removed.
    std::mem::forget(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::LeftMouseUp | NSEventMask::KeyDown, &block) });
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn watch(_window: &tauri::WebviewWindow) {}
