//! "A yes needs your own click or key": off until the person turns it on in Permissions.
//!
//! While it is on, a yes from the window (Allow, a built tool going live, a trust change that gives
//! protection away) goes to connectd at once only when a fresh press from the mouse sent it: macOS
//! stamps every event another process posts with that process's id, and the window watches its own
//! clicks and Return, Enter and Space keys. A click must land on the control that sent the yes. A
//! key, a click another program posted and a press the window did not see cannot show that, so
//! macOS asks the owner instead, with Touch ID or the login password, and the yes goes on when they
//! confirm. A no and a change that tightens never ask. Each check goes to press-gate.log beside
//! notify.log with what the window saw, so a refusal can be traced.

use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
struct Press { when: Instant, pid: i64, click: Option<(f64, f64)> }

/// The last press, as the yes it sent found it.
pub(crate) struct Seen { age: Duration, pid: i64, click: Option<(f64, f64)> }

static LAST: Mutex<Option<Press>> = Mutex::new(None);
const FRESH: Duration = Duration::from_millis(1500);
const SLACK: f64 = 2.0;

/// The pressed control, in the web view's own coordinates.
#[derive(serde::Deserialize, Clone, Copy)]
pub(crate) struct At { x: f64, y: f64, width: f64, height: f64 }

/// Whether this envelope may say yes to a waiting approval, put a tool a harness built live, run one as a trial or by hand, give a schedule power, change trust, set Brain's spend limit or let Brain read past work.
pub(crate) fn says_yes(envelope: &serde_json::Value) -> bool {
    let decision = envelope.get("input").and_then(|input| input.get("decision")).and_then(serde_json::Value::as_str);
    match envelope.get("actionId").and_then(serde_json::Value::as_str) {
        Some("product.update") => decision == Some("approve"),
        Some("browser_access.change") => envelope.pointer("/input/op").and_then(serde_json::Value::as_str) == Some("approve"),
        Some("browser.setup" | "browser.open_store") => true,
        Some("connections.hold_sends") => envelope.pointer("/input/on").and_then(serde_json::Value::as_bool) == Some(false),
        Some("invocations.resume") => decision != Some("deny"),
        Some("built_tools.decide") => decision != Some("decline") && decision != Some("retire"),
        Some("built_tools.trial" | "built_tools.run" | "built_tools.restore" | "built_tools.skill" | "built_tools.screen" | "trust.change") => true,
        // Brain's limit is a trust setting, and learning from past work sends old sessions to a model at a cost. Scan, pause, stop, forget and an agent's mode give nothing away.
        Some("memory.change") => matches!(envelope.get("input").and_then(|input| input.get("op")).and_then(serde_json::Value::as_str), Some("spend" | "backfill_start" | "backfill_resume")),
        // Tools or an Always allow may give a harness more. Only clearing every tool gives nothing away; connectd checks the rest against what the harness has now.
        Some("connections.tool_scope") => envelope.get("input").is_some_and(|input| input.get("scope").and_then(serde_json::Value::as_str) != Some("selected") || [input.get("names"), input.get("always")].iter().any(|list| list.and_then(serde_json::Value::as_array).is_some_and(|list| !list.is_empty()))),
        Some("schedules.change") => matches!(envelope.get("input").and_then(|input| input.get("op")).and_then(serde_json::Value::as_str), Some("create" | "make_live" | "edit" | "resume" | "run_now" | "new_secret")),
        _ => false,
    }
}

/// The last press, taken so one press answers once. Its age is read now, before any wait on connectd.
pub(crate) fn take() -> Option<Seen> {
    LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take().map(|press| Seen { age: press.when.elapsed(), pid: press.pid, click: press.click })
}

/// Lets a yes through when the person's own click sent it, or when macOS confirms the owner.
/// Returns whether to send the window seat with this request.
pub(crate) fn admit(envelope: &serde_json::Value, seen: Option<Seen>, at: Option<At>) -> Result<bool, String> {
    let needed = press_needed();
    let touch_id = crate::presence::on();
    if !needed && !touch_id { return Ok(true); }
    let yes = crate::presence::yes_of(envelope);
    let refusal = if needed && yes.is_some() { refused(seen.as_ref(), at) } else { None };
    let ask = yes.as_ref().is_some_and(|(_, matters)| refusal.is_some() || (touch_id && *matters));
    let gives = yes.is_some();
    let what = yes.map_or_else(|| "a change that gives nothing away".to_string(), |(what, _)| what);
    let confirmed = ask && crate::presence::confirm(&what);
    let why = refusal.unwrap_or(if !needed { "press rule off" } else if !gives { "nothing to check" } else { "click on the control" });
    let outcome = if !ask { "let through" } else if confirmed { "owner confirmed" } else { "owner did not confirm" };
    let press = seen.as_ref().map_or_else(|| "press=none".to_string(), |seen| format!("press={} by_hand={} pid={} point={} age_ms={}",
        if seen.click.is_some() { "click" } else { "key" }, seen.pid == 0, seen.pid,
        seen.click.map_or_else(|| "none".to_string(), |(x, y)| format!("{x:.1},{y:.1}")), seen.age.as_millis()));
    let rect = at.map_or_else(|| "none".to_string(), |at| format!("{:.1},{:.1},{:.1}x{:.1}", at.x, at.y, at.width, at.height));
    let action = envelope.get("actionId").and_then(serde_json::Value::as_str).unwrap_or("unknown");
    crate::notify::log_to("press-gate.log", &format!("{action} \"{what}\": {press} rect={rect} gate={needed} touch_id={touch_id} why={why} -> {outcome}"));
    if ask && !confirmed { return Err("approval_needs_touch_id".to_string()); }
    // With the protections on, a trust preview that found no loosening skipped
    // confirmation. Let connectd check it again at write time without the seat.
    Ok(gives)
}

/// On a Mac, only an explicit off lets an unchecked yes through.
fn press_needed() -> bool {
    cfg!(target_os = "macos") && crate::presence::ask_connect("trust.read", serde_json::json!({})).and_then(|read| read.get("home")?.get("press_for_yes")?.as_bool()) != Some(false)
}

/// Why this press does not show the person's own click on the control, or nothing when it does.
fn refused(seen: Option<&Seen>, at: Option<At>) -> Option<&'static str> {
    #[cfg(feature = "presence-stub")]
    if std::env::var_os("ENCLAVIS_CONNECT_PRESS_STUB").is_some() { return None; }
    let Some(seen) = seen else { return Some("no press seen") };
    if seen.pid != 0 { return Some("posted by another program") }
    if seen.age > FRESH { return Some("press too old") }
    let Some((x, y)) = seen.click else { return Some("a key, not a click") };
    let Some(at) = at else { return Some("no control rect") };
    if x < at.x - SLACK || x > at.x + at.width + SLACK || y < at.y - SLACK || y > at.y + at.height + SLACK { return Some("click outside the control") }
    None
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
        if seen.windowNumber() == own {
            // A press with no Quartz event behind it counts as one another program made.
            let pid = seen.CGEvent().map_or(-1, |cg| CGEvent::integer_value_field(Some(&cg), CGEventField::EventSourceUnixProcessID));
            let click = match seen.r#type() {
                // The content view fills the window below its title bar; the web view counts down from its top.
                NSEventType::LeftMouseUp => window.inner_size().ok().zip(window.scale_factor().ok()).map(|(size, scale)| {
                    let point = seen.locationInWindow();
                    Some((point.x, f64::from(size.height) / scale - point.y))
                }),
                // Return, Space and keypad Enter, the keys that press a focused control.
                NSEventType::KeyDown if matches!(seen.keyCode(), 36 | 49 | 76) => Some(None),
                _ => None,
            };
            if let Some(click) = click {
                *LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Press { when: Instant::now(), pid, click });
            }
        }
        event.as_ptr()
    });
    // The monitor lives as long as the app; it is never removed.
    std::mem::forget(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::LeftMouseUp | NSEventMask::KeyDown, &block) });
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn watch(_window: &tauri::WebviewWindow) {}
