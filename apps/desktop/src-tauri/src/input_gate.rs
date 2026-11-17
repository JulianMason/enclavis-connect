//! Allow on an approval counts only when a person pressed it on this Mac.
//!
//! macOS stamps every event another process posts with that process's id, and
//! the poster cannot clear it; a press from the mouse or keyboard carries 0.
//! An accessibility press makes no event at all. So the window watches its own
//! clicks and Return, Enter and Space keys, keeps the last hardware one, and a
//! yes answer goes to connectd only when that press is fresh. A click must land
//! on the button that sent it. A key counts only when Touch ID follows the
//! answer: another program can move focus onto Allow without any event, and a
//! hardware key would then press it, so with no Touch ID after it only a click
//! counts. A no answer needs nothing.

use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub(crate) enum Press {
    Click { when: Instant, x: f64, y: f64 },
    Key { when: Instant },
}

static LAST: Mutex<Option<Press>> = Mutex::new(None);
const FRESH: Duration = Duration::from_millis(1500);
const SLACK: f64 = 2.0;

/// The pressed button, in the web view's own coordinates.
#[derive(serde::Deserialize, Clone, Copy)]
pub(crate) struct At { x: f64, y: f64, width: f64, height: f64 }

/// Whether this envelope says yes to a waiting approval, puts a tool a harness built live, runs one as a trial or by hand, or gives a schedule power.
pub(crate) fn says_yes(envelope: &serde_json::Value) -> bool {
    let decision = envelope.get("input").and_then(|input| input.get("decision")).and_then(serde_json::Value::as_str);
    match envelope.get("actionId").and_then(serde_json::Value::as_str) {
        Some("invocations.resume") => decision != Some("deny"),
        Some("built_tools.decide") => decision != Some("decline") && decision != Some("retire"),
        Some("built_tools.trial" | "built_tools.run" | "built_tools.restore" | "built_tools.skill" | "built_tools.screen" | "trust.change") => true,
        Some("schedules.change") => matches!(envelope.get("input").and_then(|input| input.get("op")).and_then(serde_json::Value::as_str), Some("create" | "make_live" | "edit" | "resume" | "run_now" | "new_secret")),
        _ => false,
    }
}

/// The last hardware press, taken so one press answers once.
pub(crate) fn take() -> Option<Press> { LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() }

/// Lets a yes through only when a person's own press sent it and, where Touch ID is on, they confirmed it.
pub(crate) fn admit(envelope: &serde_json::Value, press: Option<Press>, at: Option<At>) -> Result<(), String> {
    let reason = crate::presence::reason_for(envelope);
    if let Some(refusal) = refused(press, at, reason.is_some()).filter(|_| press_needed()) { return Err(refusal.to_string()); }
    if reason.is_some_and(|reason| !crate::presence::confirm(&reason)) { return Err("approval_needs_touch_id".to_string()); }
    Ok(())
}

/// Whether a yes needs the person's own press. They can turn it off in Trust; a setting Connect cannot read keeps it.
pub(crate) fn press_needed() -> bool {
    crate::presence::ask_connect("trust.read", serde_json::json!({})).and_then(|read| read.get("home")?.get("press_for_yes")?.as_bool()) != Some(false)
}

/// Why this press cannot send the yes, or nothing when a person's own press sent it.
fn refused(press: Option<Press>, at: Option<At>, touch_id_follows: bool) -> Option<&'static str> {
    #[cfg(feature = "presence-stub")]
    if std::env::var_os("ENCLAVIS_CONNECT_PRESS_STUB").is_some() { return None; }
    match press {
        Some(Press::Click { when, x, y }) if when.elapsed() <= FRESH && at.is_some_and(|at| x >= at.x - SLACK && x <= at.x + at.width + SLACK && y >= at.y - SLACK && y <= at.y + at.height + SLACK) => None,
        Some(Press::Key { when }) if when.elapsed() <= FRESH => if touch_id_follows { None } else { Some("approval_key_needs_click") },
        _ => Some("approval_needs_your_press"),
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
                // Return, Space and keypad Enter, the keys that press a focused button.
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
