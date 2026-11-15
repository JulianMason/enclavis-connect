#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSApplication, NSApplicationActivationOptions, NSRunningApplication};

const TERMINAL: &str = "com.apple.Terminal";

/// Brings forward the Terminal instance that shows the pane window. Connect
/// gives its own active status to that instance, the way macOS asks apps to
/// hand over activation; no Apple Event is sent, so no permission is asked.
/// Only a Terminal is brought forward. False when macOS refused or that
/// Terminal is gone.
#[tauri::command]
pub fn connect_show_terminal(pid: i32) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Some(marker) = MainThreadMarker::new() else { return false };
        let Some(terminal) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else { return false };
        if terminal.isTerminated() || terminal.bundleIdentifier().is_none_or(|identifier| identifier.to_string() != TERMINAL) {
            return false;
        }
        NSApplication::sharedApplication(marker).yieldActivationToApplication(&terminal);
        terminal.activateFromApplication_options(&NSRunningApplication::currentApplication(), NSApplicationActivationOptions::empty())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pid, TERMINAL);
        false
    }
}
