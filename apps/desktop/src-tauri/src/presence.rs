//! Touch ID before an approval answer that matters.
//!
//! "Always allow", and Allow once on a call that sends or changes something
//! outside, reach connectd only after macOS confirms the owner is here: Touch
//! ID, or the login password when Touch ID cannot answer. The call's harness,
//! tool and kind are read from connectd, not from the web view, and the
//! answer goes on with the seat key only after the check passes. Reads stay
//! one click and Deny never asks. It is off until the person turns it on, as
//! every Permissions setting that holds a harness back is, and turning it off again
//! needs Touch ID itself.

use std::path::PathBuf;

#[cfg(all(feature = "presence-stub", any(feature = "shipping", not(debug_assertions))))]
const PRESENCE_STUB_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the presence stub must never be enabled in a shipping or non-debug build";

/// Present while the owner has turned Touch ID for approvals on.
fn on_marker() -> Result<PathBuf, String> { Ok(crate::data_dir()?.join("touch-id-on")) }

pub(crate) fn on() -> bool {
    cfg!(target_os = "macos") && on_marker().map_or(true, |path| match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        _ => true,
    })
}

/// What macOS shows after "Enclavis Connect is trying to", when this yes needs Touch ID.
pub(crate) fn reason_for(envelope: &serde_json::Value) -> Option<String> {
    if !on() { return None; }
    yes_of(envelope).filter(|(_, matters)| *matters).map(|(reason, _)| reason)
}

/// What this yes does, in the words macOS shows after "Enclavis Connect is trying to", and whether
/// it matters enough for Touch ID: it sends or changes something outside, or it lasts. Nothing for
/// a trust change that gives no protection away.
pub(crate) fn yes_of(envelope: &serde_json::Value) -> Option<(String, bool)> {
    let input = envelope.get("input")?;
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("product.update") && input.get("decision").and_then(serde_json::Value::as_str) == Some("approve") {
        return Some(("install the Connect update".to_string(), true));
    }
    match envelope.get("actionId").and_then(serde_json::Value::as_str) {
        Some("browser_access.change") => return Some(("approve the request shown in Connect".to_string(), true)),
        Some("browser.setup") => return Some(("set up Browser in Google Chrome".to_string(), true)),
        Some("browser.open_store") => return Some(("open the Chrome Web Store".to_string(), false)),
        Some("connections.hold_sends") => return Some(("turn off the hold before sending".to_string(), true)),
        _ => {}
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.decide") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("make {name} live"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.trial") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("try {name} once"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.run") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("run {name}"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.restore") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("put an older version of {name} back live"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.skill") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("change a skill of {name}"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("built_tools.screen") {
        let name = input.get("name").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        return Some((format!("open the screen of {name}"), true));
    }
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("schedules.change") {
        let name = input.get("tool").and_then(serde_json::Value::as_str).unwrap_or("a built tool").replace('_', " ");
        if input.get("op").and_then(serde_json::Value::as_str) == Some("new_secret") {
            return Some((format!("show a new webhook secret for {name}"), true));
        }
        return Some((format!("run {name} on a schedule"), true));
    }
    // Every tool or an Always allow lets a harness act with no card, so Touch ID asks for those.
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("connections.tool_scope") {
        let always = input.get("always").and_then(serde_json::Value::as_array).is_some_and(|list| !list.is_empty());
        let every = input.get("scope").and_then(serde_json::Value::as_str) == Some("all");
        return Some((if always { "always allow tools for a harness" } else { "change the tools a harness can use" }.to_string(), always || every));
    }
    // Learning from past work sends the chosen sessions to Brain's model and spends money, so it always matters.
    if envelope.get("actionId").and_then(serde_json::Value::as_str) == Some("memory.change") {
        match input.get("op").and_then(serde_json::Value::as_str) {
            Some("backfill_start") => return Some(("let Brain learn from past work".to_string(), true)),
            Some("backfill_resume") => return Some(("let Brain go on learning from past work".to_string(), true)),
            _ => {}
        }
    }
    // Brain's daily limit is the trust setting memory_spend, and connectd checks it as one. Forget and an agent's mode give nothing away.
    let trust = match envelope.get("actionId").and_then(serde_json::Value::as_str) {
        Some("trust.change") => Some(input.clone()),
        Some("memory.change") if input.get("op").and_then(serde_json::Value::as_str) == Some("spend") => Some(serde_json::json!({ "scope": "home", "key": "memory_spend", "value": input.get("cents") })),
        Some("memory.change") => return None,
        _ => None,
    };
    if let Some(change) = trust {
        // Connect says whether this change gives less protection. An answer it cannot read counts as one that does.
        let preview = ask_connect("trust.preview", change);
        if preview.as_ref().and_then(|preview| preview.get("loosens")?.as_bool()) == Some(false) { return None; }
        let label = preview.as_ref().and_then(|preview| preview.get("label")?.as_str().map(str::to_string)).unwrap_or_else(|| "a permission".to_string());
        return Some((format!("change {label}"), true));
    }
    let always = input.get("remember").and_then(serde_json::Value::as_bool) == Some(true);
    let session = input.get("remember").and_then(serde_json::Value::as_str) == Some("session");
    let invocation = input.get("invocationId").and_then(serde_json::Value::as_str);
    let continuation = input.get("continuationId").and_then(serde_json::Value::as_str);
    let authority = input.get("authorityId").and_then(serde_json::Value::as_str).unwrap_or("local");
    let card = ask_connect("product.status", serde_json::json!({}))
        .and_then(|status| status.get("pendingApprovals")?.as_array()?.iter().find(|approval|
            approval.get("invocationId").and_then(serde_json::Value::as_str) == invocation &&
            approval.get("continuationId").and_then(serde_json::Value::as_str) == continuation &&
            approval.get("authorityId").and_then(serde_json::Value::as_str).unwrap_or("local") == authority
        )?.get("card").cloned());
    // A call Connect cannot name counts as one that sends.
    let sends = card.as_ref().and_then(|card| card.get("sends")?.as_bool()).unwrap_or(true);
    let named = card.as_ref().and_then(|card| Some((card.get("harness")?.as_str()?.to_string(), card.get("tool")?.as_str()?.to_string())));
    let use_of = named.map_or_else(|| "a waiting call".to_string(), |(harness, tool)| format!("{harness} to use {tool}"));
    Some((if always { format!("always allow {use_of}") } else if session { format!("allow {use_of} for this session") } else { format!("allow {use_of}") }, always || session || sends))
}

/// One query to connectd, or nothing when it cannot answer within ten seconds.
pub(crate) fn ask_connect(action_id: &str, input: serde_json::Value) -> Option<serde_json::Value> {
    let query = serde_json::json!({ "schema": "connect.control.v1", "actionId": action_id, "operation": "query", "input": input }).to_string();
    crate::control_client::post_request("/v1/control/action", &query)
        .and_then(|request| crate::control_client::request_within(&request, std::time::Duration::from_secs(10)))
        .ok()
}

/// Asks macOS whether the owner is here. Blocks until they answer.
#[cfg(all(target_os = "macos", not(feature = "presence-stub")))]
pub(crate) fn confirm(reason: &str) -> bool {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2_foundation::{NSError, NSString};

    #[link(name = "LocalAuthentication", kind = "framework")]
    unsafe extern "C" {}
    // LAPolicyDeviceOwnerAuthentication: Touch ID, with the login password when it cannot answer.
    const DEVICE_OWNER: isize = 2;
    let Some(class) = AnyClass::get(c"LAContext") else { return false };
    let context: Retained<AnyObject> = unsafe { objc2::msg_send![class, new] };
    let (sender, answer) = std::sync::mpsc::channel();
    let reply = RcBlock::new(move |passed: Bool, error: *mut NSError| {
        // LAErrorUserCancel is different from an unavailable device or a failed check.
        let cancelled = !passed.as_bool() && unsafe { error.as_ref() }.is_some_and(|error| {
            let code: isize = unsafe { objc2::msg_send![error, code] };
            let domain: Retained<NSString> = unsafe { objc2::msg_send![error, domain] };
            code == -2 && domain.to_string() == "com.apple.LocalAuthentication"
        });
        let _ = sender.send((passed.as_bool(), cancelled));
    });
    let reason = NSString::from_str(reason);
    let () = unsafe { objc2::msg_send![&*context, evaluatePolicy: DEVICE_OWNER, localizedReason: &*reason, reply: &*reply] };
    let (passed, cancelled) = answer.recv().unwrap_or_default();
    if cancelled { crate::notify::log_to("press-gate.log", "macOS: user cancelled authentication"); }
    passed
}

#[cfg(all(not(target_os = "macos"), not(feature = "presence-stub")))]
pub(crate) fn confirm(_reason: &str) -> bool { false }

/// Dev builds only: answers from ENCLAVIS_CONNECT_PRESENCE_STUB and logs each reason asked.
#[cfg(feature = "presence-stub")]
pub(crate) fn confirm(reason: &str) -> bool {
    use std::io::Write;
    let passed = std::env::var("ENCLAVIS_CONNECT_PRESENCE_STUB").as_deref() == Ok("pass");
    if let Ok(mut log) = std::fs::OpenOptions::new().create(true).append(true).open(crate::data_dir().unwrap_or_default().join("presence-stub.log")) {
        let _ = writeln!(log, "asked: {reason} -> {}", if passed { "pass" } else { "fail" });
    }
    passed
}

/// Off a Mac there is no Touch ID, and the window says so in place of a switch.
#[tauri::command]
pub(crate) fn connect_touch_id() -> Result<bool, String> {
    if cfg!(target_os = "macos") { Ok(on()) } else { Err("touch_id_needs_mac".to_string()) }
}

/// Turning it off needs Touch ID itself; turning it on never does.
#[tauri::command]
pub(crate) async fn connect_set_touch_id(on: bool) -> Result<bool, String> {
    let marker = on_marker()?;
    if on && !cfg!(target_os = "macos") { return Err("touch_id_needs_mac".to_string()); }
    if on {
        std::fs::write(&marker, "on").map_err(|error| error.to_string())?;
        return Ok(true);
    }
    if !self::on() { return Ok(false); }
    let confirmed = tauri::async_runtime::spawn_blocking(|| confirm("turn off Touch ID for approvals")).await.unwrap_or(false);
    if !confirmed { return Err("approval_needs_touch_id".to_string()); }
    std::fs::remove_file(&marker).or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error.to_string()) })?;
    Ok(false)
}
