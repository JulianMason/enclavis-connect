use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::process::{Child, ChildStderr, Command, ExitStatus, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};

static C0_LAST_LIFECYCLE_RESULT: OnceLock<Mutex<Option<LifecycleSidecarResult>>> = OnceLock::new();
const SIDECAR_STDERR_LIMIT: usize = 16 * 1024;

#[derive(Clone, serde::Serialize)]
struct LifecycleSidecarResult {
    schema: &'static str,
    stage: &'static str,
    action: String,
    status: Option<i32>,
    signal: Option<i32>,
    stderr: String,
    stderr_truncated: bool,
    deadline_fired: bool,
}

struct BoundedStderr {
    bytes: Vec<u8>,
    truncated: bool,
}

const SIDECAR_STDERR_DRAIN_PER_PASS: usize = 64 * 1024;

fn c0_last_lifecycle_result() -> &'static Mutex<Option<LifecycleSidecarResult>> {
    C0_LAST_LIFECYCLE_RESULT.get_or_init(|| Mutex::new(None))
}

fn bounded_stderr_append(capture: &mut BoundedStderr, bytes: &[u8]) {
    let remaining = SIDECAR_STDERR_LIMIT.saturating_sub(capture.bytes.len());
    let retained = bytes.len().min(remaining);
    capture.bytes.extend_from_slice(&bytes[..retained]);
    if retained < bytes.len() { capture.truncated = true; }
}

#[cfg(unix)]
fn set_nonblocking(stderr: &ChildStderr) -> Result<(), std::io::Error> {
    let fd = stderr.as_raw_fd();
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags == -1 { return Err(std::io::Error::last_os_error()); }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 { return Err(std::io::Error::last_os_error()); }
    }
    Ok(())
}

#[cfg(not(unix))]
fn set_nonblocking(_: &ChildStderr) -> Result<(), std::io::Error> { Ok(()) }

fn drain_stderr(stderr: &mut ChildStderr, capture: &mut BoundedStderr) -> Result<(), std::io::Error> {
    let mut drained = 0;
    let mut buffer = [0_u8; 8 * 1024];
    while drained < SIDECAR_STDERR_DRAIN_PER_PASS {
        match stderr.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => {
                bounded_stderr_append(capture, &buffer[..count]);
                drained += count;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == ErrorKind::WouldBlock => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn process_group_exists(pid: libc::pid_t) -> bool {
    let result = unsafe { libc::killpg(pid, 0) };
    result == 0 || std::io::Error::last_os_error().kind() == ErrorKind::PermissionDenied
}

#[cfg(not(unix))]
fn process_group_exists(_: libc::pid_t) -> bool { false }

fn terminate_owned_process_group(child: &mut Child, pid: libc::pid_t) -> Option<ExitStatus> {
    #[cfg(unix)] unsafe { libc::killpg(pid, libc::SIGTERM); }
    let grace_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < grace_deadline {
        if child.try_wait().ok().flatten().is_some() && !process_group_exists(pid) { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    #[cfg(unix)] if process_group_exists(pid) { unsafe { libc::killpg(pid, libc::SIGKILL); } }
    let hard_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < hard_deadline {
        if child.try_wait().ok().flatten().is_some() && !process_group_exists(pid) { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    child.try_wait().ok().flatten()
}

fn lifecycle_result(action: &str, status: Option<ExitStatus>, stderr: BoundedStderr, deadline_fired: bool) -> LifecycleSidecarResult {
    LifecycleSidecarResult {
        schema: "C0LifecycleSidecarResultV1",
        stage: "lifecycle",
        action: action.to_string(),
        status: status.as_ref().and_then(ExitStatus::code),
        #[cfg(unix)]
        signal: status.as_ref().and_then(ExitStatusExt::signal),
        #[cfg(not(unix))]
        signal: None,
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        stderr_truncated: stderr.truncated,
        deadline_fired,
    }
}

fn remember_lifecycle_result(result: LifecycleSidecarResult) {
    if let Ok(mut last) = c0_last_lifecycle_result().lock() { *last = Some(result); }
}

pub(crate) fn lifecycle_result_value() -> Option<serde_json::Value> {
    c0_last_lifecycle_result().lock().ok().and_then(|last| last.as_ref().and_then(|result| serde_json::to_value(result).ok()))
}

fn publish_lifecycle_observation(result: LifecycleSidecarResult) {
    remember_lifecycle_result(result.clone());
}

fn sidecar_failure_message(args: &[&str], result: &LifecycleSidecarResult) -> String {
    let outcome = if result.deadline_fired { "exceeded lifecycle deadline" } else if let Some(status) = result.status { return format!("connectd lifecycle {:?} failed with exit status {status}: {}", args, result.stderr.trim()); } else if let Some(signal) = result.signal { return format!("connectd lifecycle {:?} terminated by signal {signal}: {}", args, result.stderr.trim()); } else { "did not produce an exit status" };
    format!("connectd lifecycle {:?} {outcome}: {}", args, result.stderr.trim())
}

pub(crate) fn invoke_sidecar_process(sidecar: PathBuf, args: &[&str], data: PathBuf, socket: PathBuf, conductor_directory: Option<PathBuf>) -> Result<(), String> {
    if !sidecar.exists() {
        let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
        publish_lifecycle_observation(result);
        return Err(format!("packaged connectd sidecar is missing at {}", sidecar.display()));
    }
    let mut command = Command::new(&sidecar);
    command
        .args(["lifecycle"])
        .args(args)
        .env("ENCLAVIS_CONNECT_SIDECAR", &sidecar)
        .env("ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR", conductor_directory.unwrap_or_else(|| sidecar.parent().unwrap_or_else(|| std::path::Path::new(".")).to_path_buf()))
        .env("ENCLAVIS_CONNECT_DATA_DIR", data)
        .env("ENCLAVIS_CONNECT_SOCKET", socket)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} could not start: {error}", args));
        }
    };
    let mut stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            let pid = child.id() as libc::pid_t;
            let _ = terminate_owned_process_group(&mut child, pid);
            let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} did not expose stderr", args));
        }
    };
    if let Err(error) = set_nonblocking(&stderr) {
        let pid = child.id() as libc::pid_t;
        let _ = terminate_owned_process_group(&mut child, pid);
        let result = lifecycle_result(&args.join(" "), None, BoundedStderr { bytes: Vec::new(), truncated: false }, false);
        publish_lifecycle_observation(result);
        return Err(format!("connectd lifecycle {:?} stderr capture setup failed: {error}", args));
    }
    let mut capture = BoundedStderr { bytes: Vec::with_capacity(SIDECAR_STDERR_LIMIT), truncated: false };
    let pid = child.id() as libc::pid_t;
    // Allow both the target's health deadline and a recovery bootstrap.
    let seconds = match args.first().copied() {
        Some("start" | "restart" | "install" | "upgrade") => 180,
        _ => 30,
    };
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        if let Err(error) = drain_stderr(&mut stderr, &mut capture) {
            let _ = terminate_owned_process_group(&mut child, pid);
            let _ = drain_stderr(&mut stderr, &mut capture);
            let result = lifecycle_result(&args.join(" "), None, capture, false);
            publish_lifecycle_observation(result);
            return Err(format!("connectd lifecycle {:?} stderr capture failed: {error}", args));
        }
        let status = match child.try_wait() {
            Ok(status) => status,
            Err(error) => {
                let _ = terminate_owned_process_group(&mut child, pid);
                let _ = drain_stderr(&mut stderr, &mut capture);
                let result = lifecycle_result(&args.join(" "), None, capture, false);
                publish_lifecycle_observation(result);
                return Err(format!("connectd lifecycle {:?} wait failed: {error}", args));
            }
        };
        if let Some(status) = status {
            let capture_error = drain_stderr(&mut stderr, &mut capture).err();
            if let Some(error) = capture_error {
                let _ = terminate_owned_process_group(&mut child, pid);
                let result = lifecycle_result(&args.join(" "), None, capture, false);
                publish_lifecycle_observation(result);
                return Err(format!("connectd lifecycle {:?} stderr capture failed: {error}", args));
            }
            let result = lifecycle_result(&args.join(" "), Some(status), capture, false);
            let success = result.status == Some(0);
            publish_lifecycle_observation(result.clone());
            if !success { return Err(sidecar_failure_message(args, &result)); }
            return Ok(());
        }
        if Instant::now() >= deadline {
            let status = terminate_owned_process_group(&mut child, pid);
            let capture_error = drain_stderr(&mut stderr, &mut capture).err();
            let result = lifecycle_result(&args.join(" "), if capture_error.is_some() { None } else { status }, capture, true);
            let exited = result.status.is_some() || result.signal.is_some();
            publish_lifecycle_observation(result.clone());
            if let Some(error) = capture_error { return Err(format!("connectd lifecycle {:?} stderr capture failed after deadline: {error}", args)); }
            if !exited { return Err(format!("connectd lifecycle {:?} blocked: sidecar exceeded {seconds}s deadline and did not exit after SIGTERM/SIGKILL", args)); }
            return Err(sidecar_failure_message(args, &result));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn lifecycle_failure_retains_action_status_and_bounded_stderr() {
        let status = std::process::Command::new("/bin/sh").args(["-c", "exit 7"]).status().expect("shell should exit");
        let result = super::lifecycle_result("uninstall --remove", Some(status), super::BoundedStderr { bytes: b"refusal".to_vec(), truncated: false }, false);
        assert_eq!(result.stage, "lifecycle");
        assert_eq!(result.action, "uninstall --remove");
        assert_eq!(result.status, Some(7));
        assert_eq!(result.signal, None);
        assert_eq!(result.stderr, "refusal");
        assert!(!result.deadline_fired);
    }

    #[test]
    fn sidecar_stderr_is_drained_continuously_and_capped() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "i=0; while [ $i -lt 10000 ]; do printf 'sidecar-error-%s\\n' $i >&2; i=$((i + 1)); done"])
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("shell should start");
        let mut stderr = child.stderr.take().expect("stderr should be piped");
        super::set_nonblocking(&stderr).expect("stderr should support nonblocking capture");
        let mut capture = super::BoundedStderr { bytes: Vec::new(), truncated: false };
        loop {
            super::drain_stderr(&mut stderr, &mut capture).expect("stderr drain should succeed");
            if child.try_wait().expect("shell should be waitable").is_some() { break; }
        }
        super::drain_stderr(&mut stderr, &mut capture).expect("final stderr drain should succeed");
        assert_eq!(capture.bytes.len(), super::SIDECAR_STDERR_LIMIT);
        assert!(capture.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn configured_sidecar_process_is_its_own_process_group_leader() {
        let directory = std::env::temp_dir().join(format!("enclavis-connect-sidecar-group-{}", std::process::id()));
        let sidecar = directory.join("helper.sh");
        std::fs::create_dir_all(&directory).expect("test directory should be created");
        // A shell writes the helper, not this process. Other tests here start processes on their
        // own threads, and a child forked while this process held the helper open for writing
        // keeps that handle until it execs, so running the helper could fail with ETXTBSY on Linux.
        let written = std::process::Command::new("/bin/sh")
            .args(["-c", "printf '%s\\n' \"$2\" \"$3\" > \"$1\" && chmod 700 \"$1\"", "sh"])
            .arg(&sidecar)
            .args(["#!/bin/sh", "test \"$(ps -o pgid= -p $$ | tr -d ' ')\" = \"$$\""])
            .status()
            .expect("shell should write the helper");
        assert!(written.success(), "helper should be written and executable");
        let result = super::invoke_sidecar_process(sidecar, &[], directory.clone(), directory.join("connectd.sock"), None);
        std::fs::remove_dir_all(&directory).expect("test directory should be removed");
        assert!(result.is_ok(), "sidecar should observe a PGID equal to its PID: {result:?}");
    }
}
