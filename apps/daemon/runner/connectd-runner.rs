//! The system guard around Connect's code runner on Linux and Windows.
//!
//! connectd starts each code runner through this program. It takes the level the daemon asks for,
//! the daemon's process id and the runner's own command, builds that level or exits non zero with
//! one line on standard error, and never runs the runner with less. The runner keeps the daemon's
//! environment, standard handles and channel.
//!
//! Linux, level `namespaces`: new user, network, PID and mount namespaces, a fresh /proc that shows
//! only the runner, and the system call filter below. Level `seccomp`: the filter alone. The filter
//! refuses every new socket, signals to any process but the runner itself, tracing and reading
//! other processes, new processes and io_uring. Level `pdeathsig`, for a system that refuses the
//! filter: no hold at all but this one. At every level the runner ends when the daemon ends.
//!
//! Windows, level `appcontainer`: an AppContainer with no capabilities, so no network and no file
//! it was not given. Level `low-integrity`: a restricted token at low integrity, which cannot open
//! the daemon or write the person's files but can still reach the network. Both run in a job
//! object that ends the runner with this program, allows one process and no breakaway, and limits
//! the desktop. This program ends when the daemon ends.
//!
//! macOS, level `sandbox-exec`: the daemon's sandbox profile holds the runner. macOS has no signal
//! for a parent's end, so a small process outside the sandbox watches the daemon and the runner and
//! ends the runner when the daemon ends.
//!
//! Usage: connectd-runner <level> <daemon process id> <program> [arguments]
//! On Windows, `connectd-runner detach <program> [arguments]` starts a background Connect that holds
//! only its standard handles (see guard::detach).
//! `connectd-runner ready` only exits 0. Run as the program, it shows a level can be built here
//! without starting a code runner, which is how status learns the level.
//! Build: rustc --edition 2021 -O apps/daemon/runner/connectd-runner.rs
//! On Linux add -C target-feature=+crt-static, so one build runs on any glibc.

use std::ffi::OsString;
use std::process::exit;

/// The exit code when the level asked for cannot be built here.
const REFUSED: i32 = 78;

fn refuse(step: &str) -> ! {
    eprintln!("connectd-runner: {step} failed: {}", std::io::Error::last_os_error());
    exit(REFUSED);
}

// The Mac bundle already ships this native helper. Exchange the two directories
// in one filesystem operation or leave both names alone, even on interruption.
#[cfg(target_os = "macos")]
fn move_apps(args: &[OsString], exchange: bool) {
    use std::ffi::{c_char, CString};
    use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
    use std::path::Path;
    extern "C" {
        fn renamex_np(a: *const c_char, b: *const c_char, flags: u32) -> i32;
    }
    const RENAME_SWAP: u32 = 2;
    const RENAME_EXCL: u32 = 4;
    let checked = |name: &OsString, expected: &OsString| {
        let path = Path::new(name);
        let Ok(meta) = path.symlink_metadata() else { refuse("app metadata") };
        if !path.is_absolute() || !path.extension().is_some_and(|ext| ext == "app")
            || !meta.is_dir() || expected.to_str() != Some(format!("{}:{}", meta.dev(), meta.ino()).as_str()) {
            exit(REFUSED);
        }
        CString::new(name.as_bytes()).unwrap_or_else(|_| exit(REFUSED))
    };
    if !exchange {
        if args.len() != 3 { exit(REFUSED); }
        let a = checked(&args[0], &args[1]);
        let dest = Path::new(&args[2]);
        if !dest.is_absolute() || !dest.extension().is_some_and(|ext| ext == "app") { exit(REFUSED); }
        let b = CString::new(args[2].as_bytes()).unwrap_or_else(|_| exit(REFUSED));
        if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), RENAME_EXCL) } != 0 { refuse("exclusive app move"); }
        return;
    }
    if args.len() != 4 || args[1] == args[3] { exit(REFUSED); }
    let a = checked(&args[0], &args[1]);
    let b = checked(&args[2], &args[3]);
    if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), RENAME_SWAP) } != 0 { refuse("app exchange"); }
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    #[cfg(target_os = "macos")]
    if args.first().is_some_and(|arg| arg == "swap-apps") { return move_apps(&args[1..], true); }
    #[cfg(target_os = "macos")]
    if args.first().is_some_and(|arg| arg == "place-app") { return move_apps(&args[1..], false); }
    if args.len() == 1 && args[0] == "ready" { exit(0); }
    #[cfg(windows)]
    if args.len() > 1 && args[0] == "detach" { guard::detach(&args[1..]); }
    let daemon = args.get(1).and_then(|pid| pid.to_str()).and_then(|pid| pid.parse::<u32>().ok());
    let (Some(level), Some(daemon)) = (args.first().and_then(|level| level.to_str()), daemon) else {
        eprintln!("usage: connectd-runner <level> <daemon process id> <program> [arguments]");
        exit(2);
    };
    if args.len() < 3 {
        eprintln!("usage: connectd-runner <level> <daemon process id> <program> [arguments]");
        exit(2);
    }
    guard::run(level, daemon, &args[2..]);
}

#[cfg(target_os = "linux")]
mod guard {
    use super::{refuse, REFUSED};
    use std::ffi::OsString;
    use std::os::unix::process::CommandExt;
    use std::process::{exit, Command};

    #[repr(C)]
    struct Filter { code: u16, jt: u8, jf: u8, k: u32 }
    #[repr(C)]
    struct Program { len: u16, filter: *const Filter }
    #[repr(C)]
    struct PollFd { fd: i32, events: i16, revents: i16 }

    extern "C" {
        fn prctl(option: i32, ...) -> i32;
        fn unshare(flags: i32) -> i32;
        fn fork() -> i32;
        fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
        fn mount(source: *const u8, target: *const u8, kind: *const u8, flags: u64, data: *const u8) -> i32;
        fn getppid() -> i32;
        fn getpid() -> i32;
        fn getuid() -> u32;
        fn getgid() -> u32;
        fn pipe(fds: *mut i32) -> i32;
        fn close(fd: i32) -> i32;
        fn poll(fds: *mut PollFd, count: u64, timeout: i32) -> i32;
    }

    const PR_SET_PDEATHSIG: i32 = 1;
    const PR_SET_SECCOMP: i32 = 22;
    const PR_SET_NO_NEW_PRIVS: i32 = 38;
    const SECCOMP_MODE_FILTER: u64 = 2;
    const SIGKILL: u64 = 9;
    const CLONE_NEWNS: i32 = 0x0002_0000;
    const CLONE_NEWUSER: i32 = 0x1000_0000;
    const CLONE_NEWPID: i32 = 0x2000_0000;
    const CLONE_NEWNET: i32 = 0x4000_0000;
    const CLONE_THREAD: u32 = 0x0001_0000;
    const MS_NOSUID: u64 = 2;
    const MS_NODEV: u64 = 4;
    const MS_NOEXEC: u64 = 8;
    const MS_REC: u64 = 0x4000;
    const MS_PRIVATE: u64 = 0x4_0000;
    const POLLHUP: i16 = 0x10;

    const LOAD: u16 = 0x20; // BPF_LD | BPF_W | BPF_ABS
    const JEQ: u16 = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
    const JSET: u16 = 0x45; // BPF_JMP | BPF_JSET | BPF_K
    const RET: u16 = 0x06; // BPF_RET | BPF_K
    const KILL_PROCESS: u32 = 0x8000_0000;
    const ERRNO: u32 = 0x0005_0000;
    const ALLOW: u32 = 0x7fff_0000;
    const EPERM: u32 = 1;
    const ENOSYS: u32 = 38;
    const NR: u32 = 0;
    const ARCH: u32 = 4;
    const fn arg(index: u32) -> u32 { 16 + 8 * index }

    /// System call numbers: the kernel's x86_64 table and the generic table aarch64 uses.
    #[cfg(target_arch = "x86_64")]
    mod nr {
        pub const AUDIT_ARCH: u32 = 0xc000_003e;
        pub const X32_BIT: Option<u32> = Some(0x4000_0000);
        pub const NO_PROCESS: &[u32] = &[57, 58]; // fork, vfork
        pub const SOCKET: u32 = 41;
        pub const SOCKETPAIR: u32 = 53;
        pub const CLONE: u32 = 56;
        pub const KILL: u32 = 62;
        pub const FCNTL: u32 = 72;
        pub const IOCTL: u32 = 16;
        pub const PTRACE: u32 = 101;
        pub const RT_SIGQUEUEINFO: u32 = 129;
        pub const TKILL: u32 = 200;
        pub const TGKILL: u32 = 234;
        pub const RT_TGSIGQUEUEINFO: u32 = 297;
        pub const PROCESS_VM: [u32; 2] = [310, 311];
    }
    #[cfg(target_arch = "aarch64")]
    mod nr {
        pub const AUDIT_ARCH: u32 = 0xc000_00b7;
        pub const X32_BIT: Option<u32> = None;
        pub const NO_PROCESS: &[u32] = &[];
        pub const SOCKET: u32 = 198;
        pub const SOCKETPAIR: u32 = 199;
        pub const CLONE: u32 = 220;
        pub const KILL: u32 = 129;
        pub const FCNTL: u32 = 25;
        pub const IOCTL: u32 = 29;
        pub const PTRACE: u32 = 117;
        pub const RT_SIGQUEUEINFO: u32 = 138;
        pub const TKILL: u32 = 130;
        pub const TGKILL: u32 = 131;
        pub const RT_TGSIGQUEUEINFO: u32 = 240;
        pub const PROCESS_VM: [u32; 2] = [270, 271];
    }
    const PIDFD_SEND_SIGNAL: u32 = 424;
    const IO_URING_SETUP: u32 = 425;
    const PIDFD_OPEN: u32 = 434;
    const CLONE3: u32 = 435;
    const PIDFD_GETFD: u32 = 438;
    /// F_SETOWN, F_SETSIG and F_SETOWN_EX name a process to signal when a file is ready.
    const FCNTL_SIGNALS: [u32; 3] = [8, 10, 15];
    /// FIOSETOWN and SIOCSPGRP do the same for a socket.
    const IOCTL_SIGNALS: [u32; 2] = [0x8901, 0x8902];

    fn op(code: u16, jt: u8, jf: u8, k: u32) -> Filter { Filter { code, jt, jf, k } }

    /// The filter, with `pid` as the runner's own process id as the runner will see it.
    fn filter(pid: u32) -> Vec<Filter> {
        let mut program = vec![op(LOAD, 0, 0, ARCH), op(JEQ, 1, 0, nr::AUDIT_ARCH), op(RET, 0, 0, KILL_PROCESS), op(LOAD, 0, 0, NR)];
        if let Some(bit) = nr::X32_BIT { program.extend([op(JSET, 0, 1, bit), op(RET, 0, 0, KILL_PROCESS)]); }
        let refused = [nr::SOCKET, nr::SOCKETPAIR, nr::PTRACE, nr::PROCESS_VM[0], nr::PROCESS_VM[1], nr::TKILL, PIDFD_OPEN, PIDFD_SEND_SIGNAL, PIDFD_GETFD];
        for number in refused.iter().chain(nr::NO_PROCESS) { program.extend([op(JEQ, 0, 1, *number), op(RET, 0, 0, ERRNO | EPERM)]); }
        // glibc falls back from clone3 to clone, whose flags the filter can read.
        for number in [IO_URING_SETUP, CLONE3] { program.extend([op(JEQ, 0, 1, number), op(RET, 0, 0, ERRNO | ENOSYS)]); }
        // A signal may go only to the runner itself. The kernel reads the process id as 32 bits.
        for number in [nr::KILL, nr::TGKILL, nr::RT_SIGQUEUEINFO, nr::RT_TGSIGQUEUEINFO] {
            program.extend([op(JEQ, 0, 4, number), op(LOAD, 0, 0, arg(0)), op(JEQ, 0, 1, pid), op(RET, 0, 0, ALLOW), op(RET, 0, 0, ERRNO | EPERM)]);
        }
        // New threads only: a new process could outlive the runner.
        program.extend([op(JEQ, 0, 4, nr::CLONE), op(LOAD, 0, 0, arg(0)), op(JSET, 0, 1, CLONE_THREAD), op(RET, 0, 0, ALLOW), op(RET, 0, 0, ERRNO | EPERM)]);
        for (number, values) in [(nr::FCNTL, &FCNTL_SIGNALS[..]), (nr::IOCTL, &IOCTL_SIGNALS[..])] {
            let count = values.len() as u8;
            program.extend([op(JEQ, 0, count + 3, number), op(LOAD, 0, 0, arg(1))]);
            for (index, value) in values.iter().enumerate() { program.push(op(JEQ, count - index as u8, 0, *value)); }
            program.extend([op(RET, 0, 0, ALLOW), op(RET, 0, 0, ERRNO | EPERM)]);
        }
        program.push(op(RET, 0, 0, ALLOW));
        program
    }

    fn hold() {
        let program = filter(unsafe { getpid() } as u32);
        let header = Program { len: program.len() as u16, filter: program.as_ptr() };
        if unsafe { prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &header as *const Program) } != 0 { refuse("seccomp"); }
    }

    fn filter_and_exec(command: &[OsString]) -> ! {
        hold();
        exec(command)
    }

    fn exec(command: &[OsString]) -> ! {
        let error = Command::new(&command[0]).args(&command[1..]).exec();
        eprintln!("connectd-runner: exec failed: {error}");
        exit(REFUSED);
    }

    pub fn run(level: &str, daemon: u32, command: &[OsString]) -> ! {
        unsafe {
            // If the daemon ended before the death signal was set, no signal would come.
            if prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() as u32 != daemon { refuse("parent check"); }
            if prctl(PR_SET_NO_NEW_PRIVS, 1u64, 0u64, 0u64, 0u64) != 0 { refuse("no_new_privs"); }
        }
        match level {
            "seccomp" => filter_and_exec(command),
            "namespaces" => namespaces(command),
            "pdeathsig" => exec(command),
            _ => { eprintln!("connectd-runner: unknown level"); exit(2); }
        }
    }

    fn namespaces(command: &[OsString]) -> ! {
        let (uid, gid) = unsafe { (getuid(), getgid()) };
        if unsafe { unshare(CLONE_NEWUSER | CLONE_NEWNET | CLONE_NEWPID | CLONE_NEWNS) } != 0 { refuse("unshare"); }
        for (file, text) in [("/proc/self/setgroups", "deny".to_string()), ("/proc/self/uid_map", format!("{uid} {uid} 1")), ("/proc/self/gid_map", format!("{gid} {gid} 1"))] {
            if std::fs::write(file, text).is_err() { refuse("id map"); }
        }
        let mut alive = [0i32; 2];
        if unsafe { pipe(alive.as_mut_ptr()) } != 0 { refuse("pipe"); }
        let child = unsafe { fork() };
        if child < 0 { refuse("fork"); }
        if child == 0 {
            unsafe {
                close(alive[1]);
                // The first process in the new PID namespace. Its parent is this program, which the
                // daemon's end ends; the pipe closes if that happened before the signal was set.
                let mut check = PollFd { fd: alive[0], events: 0, revents: 0 };
                if prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || poll(&mut check, 1, 0) != 0 && check.revents & POLLHUP != 0 { exit(REFUSED); }
                close(alive[0]);
                if mount(std::ptr::null(), b"/\0".as_ptr(), std::ptr::null(), MS_REC | MS_PRIVATE, std::ptr::null()) != 0 { refuse("private mounts"); }
                if mount(b"proc\0".as_ptr(), b"/proc\0".as_ptr(), b"proc\0".as_ptr(), MS_NOSUID | MS_NODEV | MS_NOEXEC, std::ptr::null()) != 0 { refuse("proc mount"); }
            }
            filter_and_exec(command);
        }
        unsafe { close(alive[0]); }
        // This process only waits now, and holds no less than the runner it waits for.
        hold();
        let mut status = 0;
        loop {
            let waited = unsafe { waitpid(child, &mut status, 0) };
            if waited == child { break; }
            if waited < 0 && std::io::Error::last_os_error().raw_os_error() != Some(4) { exit(1); }
        }
        // WIFEXITED and WEXITSTATUS, else 128 and the signal, as a shell reports it.
        exit(if status & 0x7f == 0 { (status >> 8) & 0xff } else { 128 + (status & 0x7f) });
    }
}

#[cfg(target_os = "macos")]
mod guard {
    use super::{refuse, REFUSED};
    use std::ffi::{c_void, OsString};
    use std::os::unix::process::CommandExt;
    use std::process::{exit, Command};

    #[repr(C)]
    struct KEvent { ident: usize, filter: i16, flags: u16, fflags: u32, data: isize, udata: *mut c_void }

    extern "C" {
        fn kqueue() -> i32;
        fn kevent(queue: i32, changes: *const KEvent, change_count: i32, events: *mut KEvent, event_count: i32, timeout: *const c_void) -> i32;
        fn fork() -> i32;
        fn getppid() -> i32;
        fn kill(pid: i32, signal: i32) -> i32;
        fn close(fd: i32) -> i32;
        fn _exit(code: i32) -> !;
    }
    const EVFILT_PROC: i16 = -5;
    const EV_ADD: u16 = 1;
    const NOTE_EXIT: u32 = 0x8000_0000;
    const SIGKILL: i32 = 9;

    fn exit_of(pid: i32) -> KEvent { KEvent { ident: pid as usize, filter: EVFILT_PROC, flags: EV_ADD, fflags: NOTE_EXIT, data: 0, udata: std::ptr::null_mut() } }

    /// The watcher: it keeps none of the runner's handles, and ends the runner if the daemon ends first.
    fn watch(daemon: i32, runner: i32) -> ! {
        let open: Vec<i32> = std::fs::read_dir("/dev/fd").map(|listed| listed.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok()).collect()).unwrap_or_default();
        unsafe {
            for fd in open { close(fd); }
            let queue = kqueue();
            // A runner already gone needs nothing. A daemon already gone, or no queue, ends the runner now.
            if queue < 0 { kill(runner, SIGKILL); _exit(1); }
            if kevent(queue, &exit_of(runner), 1, std::ptr::null_mut(), 0, std::ptr::null()) != 0 { _exit(0); }
            if kevent(queue, &exit_of(daemon), 1, std::ptr::null_mut(), 0, std::ptr::null()) != 0 { kill(runner, SIGKILL); _exit(0); }
            let mut event: KEvent = std::mem::zeroed();
            loop {
                let got = kevent(queue, std::ptr::null(), 0, &mut event, 1, std::ptr::null());
                if got == 1 { break; }
                if got < 0 && std::io::Error::last_os_error().raw_os_error() != Some(4) { event.ident = 0; break; }
            }
            if event.ident != runner as usize { kill(runner, SIGKILL); }
            _exit(0);
        }
    }

    pub fn run(level: &str, daemon: u32, command: &[OsString]) -> ! {
        if level != "sandbox-exec" { eprintln!("connectd-runner: unknown level"); exit(2); }
        if unsafe { getppid() } as u32 != daemon { refuse("parent check"); }
        // This process becomes the runner, so the daemon's own stop and its channel reach the runner itself.
        let runner = std::process::id() as i32;
        match unsafe { fork() } {
            0 => watch(daemon as i32, runner),
            watcher if watcher < 0 => refuse("fork"),
            _ => {}
        }
        let error = Command::new(&command[0]).args(&command[1..]).exec();
        eprintln!("connectd-runner: exec failed: {error}");
        exit(REFUSED);
    }
}

#[cfg(windows)]
mod guard {
    use super::{refuse, REFUSED};
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::process::exit;

    type Handle = *mut c_void;

    #[repr(C)]
    struct StartupInfo {
        cb: u32, reserved: *mut u16, desktop: *mut u16, title: *mut u16,
        x: u32, y: u32, x_size: u32, y_size: u32, x_count_chars: u32, y_count_chars: u32, fill_attribute: u32,
        flags: u32, show_window: u16, reserved2_size: u16, reserved2: *mut u8,
        std_input: Handle, std_output: Handle, std_error: Handle,
    }
    #[repr(C)]
    struct StartupInfoEx { startup: StartupInfo, attributes: *mut c_void }
    #[repr(C)]
    struct ProcessInformation { process: Handle, thread: Handle, process_id: u32, thread_id: u32 }
    #[repr(C)]
    struct SecurityCapabilities { app_container_sid: *mut c_void, capabilities: *mut c_void, capability_count: u32, reserved: u32 }
    #[repr(C)]
    struct SidAndAttributes { sid: *mut c_void, attributes: u32 }
    #[repr(C)]
    struct Trustee { multiple: *mut c_void, multiple_operation: i32, form: i32, kind: i32, name: *mut c_void }
    #[repr(C)]
    struct ExplicitAccess { permissions: u32, mode: i32, inheritance: u32, trustee: Trustee }
    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time_limit: i64, per_job_user_time_limit: i64, limit_flags: u32,
        minimum_working_set_size: usize, maximum_working_set_size: usize, active_process_limit: u32,
        affinity: usize, priority_class: u32, scheduling_class: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits, io_counters: [u64; 6], process_memory_limit: usize, job_memory_limit: usize,
        peak_process_memory_used: usize, peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetStartupInfoW(info: *mut StartupInfo);
        fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
        fn InitializeProcThreadAttributeList(list: *mut c_void, count: u32, flags: u32, size: *mut usize) -> i32;
        fn UpdateProcThreadAttribute(list: *mut c_void, flags: u32, attribute: usize, value: *const c_void, size: usize, previous: *mut c_void, returned: *mut usize) -> i32;
        fn CreateProcessW(application: *const u16, command: *mut u16, process: *mut c_void, thread: *mut c_void, inherit: i32, flags: u32, environment: *mut c_void, directory: *const u16, startup: *mut StartupInfo, information: *mut ProcessInformation) -> i32;
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, information: *const c_void, length: u32) -> i32;
        fn OpenProcess(access: u32, inherit: i32, id: u32) -> Handle;
        fn WaitForMultipleObjects(count: u32, handles: *const Handle, all: i32, milliseconds: u32) -> u32;
        fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn WriteFile(file: Handle, buffer: *const u8, length: u32, written: *mut u32, overlapped: *mut c_void) -> i32;
    }
    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
        fn CreateRestrictedToken(existing: Handle, flags: u32, disable_count: u32, disable: *const c_void, delete_count: u32, delete: *const c_void, restrict_count: u32, restrict: *const c_void, token: *mut Handle) -> i32;
        fn SetTokenInformation(token: Handle, class: i32, information: *const c_void, length: u32) -> i32;
        fn CreateProcessAsUserW(token: Handle, application: *const u16, command: *mut u16, process: *mut c_void, thread: *mut c_void, inherit: i32, flags: u32, environment: *mut c_void, directory: *const u16, startup: *mut StartupInfo, information: *mut ProcessInformation) -> i32;
        fn ConvertStringSidToSidW(text: *const u16, sid: *mut *mut c_void) -> i32;
        fn GetLengthSid(sid: *mut c_void) -> u32;
        fn GetNamedSecurityInfoW(name: *const u16, kind: i32, information: u32, owner: *mut c_void, group: *mut c_void, dacl: *mut *mut c_void, sacl: *mut c_void, descriptor: *mut *mut c_void) -> u32;
        fn SetEntriesInAclW(count: u32, entries: *const ExplicitAccess, old: *mut c_void, new: *mut *mut c_void) -> u32;
        fn SetNamedSecurityInfoW(name: *const u16, kind: i32, information: u32, owner: *mut c_void, group: *mut c_void, dacl: *mut c_void, sacl: *mut c_void) -> u32;
    }
    #[link(name = "userenv")]
    extern "system" {
        fn CreateAppContainerProfile(name: *const u16, display: *const u16, description: *const u16, capabilities: *const SidAndAttributes, count: u32, sid: *mut *mut c_void) -> i32;
        fn DeriveAppContainerSidFromAppContainerName(name: *const u16, sid: *mut *mut c_void) -> i32;
    }
    #[link(name = "shell32")]
    extern "system" {
        fn SHGetKnownFolderPath(folder: *const [u8; 16], flags: u32, token: Handle, path: *mut *mut u16) -> i32;
    }

    const STARTF_USESTDHANDLES: u32 = 0x100;
    const HANDLE_FLAG_INHERIT: u32 = 1;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const DETACHED_PROCESS: u32 = 0x8;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
    /// FOLDERID_LocalAppData, {F1B32785-6FBA-4FCF-9D55-7B8E7F157091}, as the GUID lies in memory.
    const LOCAL_APP_DATA: [u8; 16] = [0x85, 0x27, 0xb3, 0xf1, 0xba, 0x6f, 0xcf, 0x4f, 0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91];
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
    const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000d;
    const PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY: usize = 0x0002_000e;
    const PROCESS_CREATION_CHILD_PROCESS_RESTRICTED: u32 = 1;
    const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: u32 = 0x8;
    const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION: u32 = 0x400;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const JOB_OBJECT_BASIC_UI_RESTRICTIONS: i32 = 4;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_UILIMIT_ALL: u32 = 0xff;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const TOKEN_ASSIGN_PRIMARY: u32 = 0x1;
    const TOKEN_DUPLICATE: u32 = 0x2;
    const TOKEN_QUERY: u32 = 0x8;
    const TOKEN_ADJUST_DEFAULT: u32 = 0x80;
    const DISABLE_MAX_PRIVILEGE: u32 = 1;
    const TOKEN_INTEGRITY_LEVEL: i32 = 25;
    const SE_GROUP_INTEGRITY: u32 = 0x20;
    const SE_FILE_OBJECT: i32 = 1;
    const DACL_SECURITY_INFORMATION: u32 = 4;
    const GRANT_ACCESS: i32 = 1;
    const TRUSTEE_IS_SID: i32 = 0;
    const FILE_GENERIC_READ_AND_EXECUTE: u32 = 0x0012_00a9;
    const ALREADY_EXISTS: i32 = 0x8007_00b7_u32 as i32;
    const WAIT_OBJECT_0: u32 = 0;
    const INFINITE: u32 = 0xffff_ffff;

    fn wide(text: &OsStr) -> Vec<u16> { text.encode_wide().chain(Some(0)).collect() }

    /// The command line as the runner's C runtime and libuv read it back.
    fn command_line(command: &[OsString]) -> Vec<u16> {
        let (backslash, quote) = (b'\\' as u16, b'"' as u16);
        let mut line = Vec::new();
        for (index, word) in command.iter().enumerate() {
            if index > 0 { line.push(b' ' as u16); }
            let text: Vec<u16> = word.encode_wide().collect();
            if !text.is_empty() && !text.iter().any(|&unit| unit == b' ' as u16 || unit == b'\t' as u16 || unit == quote) { line.extend(text); continue; }
            line.push(quote);
            let mut run = 0;
            for unit in text {
                if unit == backslash { run += 1; } else { if unit == quote { line.extend(std::iter::repeat(backslash).take(run + 1)); } run = 0; }
                line.push(unit);
            }
            line.extend(std::iter::repeat(backslash).take(run));
            line.push(quote);
        }
        line.push(0);
        line
    }

    /// The C runtime's handle table, where libuv passes each descriptor it was given, by number.
    fn runtime_table(startup: &StartupInfo) -> Vec<Handle> {
        let mut handles = Vec::new();
        if !startup.reserved2.is_null() && startup.reserved2_size >= 4 {
            unsafe {
                let count = (startup.reserved2 as *const i32).read_unaligned().max(0) as usize;
                let table = startup.reserved2.add(4 + count) as *const Handle;
                if 4 + count + count * std::mem::size_of::<Handle>() <= startup.reserved2_size as usize {
                    for index in 0..count { handles.push(table.add(index).read_unaligned()); }
                }
            }
        }
        handles
    }

    /// The handles this program was given: the standard ones and the C runtime's table, where
    /// libuv passes the channel. Only these pass to the runner.
    fn given_handles(startup: &StartupInfo) -> Vec<Handle> {
        let mut handles = Vec::new();
        if startup.flags & STARTF_USESTDHANDLES != 0 { handles.extend([startup.std_input, startup.std_output, startup.std_error]); }
        handles.extend(runtime_table(startup));
        inheritable(handles)
    }

    /// The real handles among these, each once, each marked to pass on as the handle list needs.
    fn inheritable(mut handles: Vec<Handle>) -> Vec<Handle> {
        handles.retain(|&handle| !handle.is_null() && handle as isize != -1 && handle as isize != -2);
        handles.sort();
        handles.dedup();
        for &handle in &handles { if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 { refuse("handle"); } }
        handles
    }

    fn job() -> Handle {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() { refuse("job object"); }
            let mut limits = ExtendedLimits::default();
            limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            limits.basic.active_process_limit = 1;
            if SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &limits as *const ExtendedLimits as *const c_void, std::mem::size_of::<ExtendedLimits>() as u32) == 0 { refuse("job limits"); }
            if SetInformationJobObject(job, JOB_OBJECT_BASIC_UI_RESTRICTIONS, &JOB_OBJECT_UILIMIT_ALL as *const u32 as *const c_void, 4) == 0 { refuse("job desktop limits"); }
            job
        }
    }

    /// The AppContainer's identity. The runner may read and run its own program and nothing else
    /// of the person's: system files are open to every AppContainer.
    fn app_container(program: &OsStr) -> *mut c_void {
        let name = wide(OsStr::new("enclavis.connect.code-runner"));
        let mut sid = std::ptr::null_mut();
        unsafe {
            let made = CreateAppContainerProfile(name.as_ptr(), name.as_ptr(), name.as_ptr(), std::ptr::null(), 0, &mut sid);
            if made == ALREADY_EXISTS && DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid) != 0 || made != 0 && made != ALREADY_EXISTS { refuse("app container profile"); }
            let path = wide(program);
            let (mut dacl, mut descriptor, mut granted) = (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
            if GetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), &mut dacl, std::ptr::null_mut(), &mut descriptor) != 0 { refuse("program access read"); }
            let entry = ExplicitAccess { permissions: FILE_GENERIC_READ_AND_EXECUTE, mode: GRANT_ACCESS, inheritance: 0, trustee: Trustee { multiple: std::ptr::null_mut(), multiple_operation: 0, form: TRUSTEE_IS_SID, kind: 0, name: sid } };
            if SetEntriesInAclW(1, &entry, dacl, &mut granted) != 0 { refuse("program access entry"); }
            let set = SetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), granted, std::ptr::null_mut());
            if set != 0 { eprintln!("connectd-runner: program access failed: os error {set}"); exit(REFUSED); }
            // Windows puts an AppContainer's TEMP under LOCALAPPDATA and refuses to start one without
            // it (os error 203). The daemon passes no environment, so it comes from the system.
            let mut local: *mut u16 = std::ptr::null_mut();
            if SHGetKnownFolderPath(&LOCAL_APP_DATA, 0, std::ptr::null_mut(), &mut local) != 0 { refuse("local app data folder"); }
            let length = (0..).take_while(|&index| *local.add(index) != 0).count();
            std::env::set_var("LOCALAPPDATA", OsString::from_wide(std::slice::from_raw_parts(local, length)));
        }
        sid
    }

    fn low_integrity_token() -> Handle {
        unsafe {
            let (mut own, mut token, mut low) = (std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
            if OpenProcessToken(GetCurrentProcess(), TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, &mut own) == 0 { refuse("process token"); }
            if CreateRestrictedToken(own, DISABLE_MAX_PRIVILEGE, 0, std::ptr::null(), 0, std::ptr::null(), 0, std::ptr::null(), &mut token) == 0 { refuse("restricted token"); }
            let label = wide(OsStr::new("S-1-16-4096"));
            if ConvertStringSidToSidW(label.as_ptr(), &mut low) == 0 { refuse("low integrity label"); }
            let integrity = SidAndAttributes { sid: low, attributes: SE_GROUP_INTEGRITY };
            if SetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, &integrity as *const SidAndAttributes as *const c_void, (std::mem::size_of::<SidAndAttributes>() as u32) + GetLengthSid(low)) == 0 { refuse("low integrity"); }
            CloseHandle(own);
            token
        }
    }

    pub fn run(level: &str, daemon: u32, command: &[OsString]) -> ! {
        let daemon = unsafe { OpenProcess(SYNCHRONIZE, 0, daemon) };
        if daemon.is_null() { refuse("daemon handle"); }
        let (container, token) = match level {
            "appcontainer" => (Some(app_container(&command[0])), None),
            "low-integrity" => (None, Some(low_integrity_token())),
            _ => { eprintln!("connectd-runner: unknown level"); exit(2); }
        };
        let job = job();
        let mut startup: StartupInfoEx = unsafe { std::mem::zeroed() };
        unsafe { GetStartupInfoW(&mut startup.startup); }
        startup.startup.cb = std::mem::size_of::<StartupInfoEx>() as u32;
        let handles = given_handles(&startup.startup);
        let jobs = [job];
        let policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
        let capabilities = SecurityCapabilities { app_container_sid: container.unwrap_or(std::ptr::null_mut()), capabilities: std::ptr::null_mut(), capability_count: 0, reserved: 0 };
        let count = if container.is_some() { 4 } else { 3 };
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut size); }
        let mut list = vec![0u8; size];
        startup.attributes = list.as_mut_ptr() as *mut c_void;
        unsafe {
            if InitializeProcThreadAttributeList(startup.attributes, count, 0, &mut size) == 0 { refuse("attribute list"); }
            let set = |attribute: usize, value: *const c_void, size: usize| if UpdateProcThreadAttribute(startup.attributes, 0, attribute, value, size, std::ptr::null_mut(), std::ptr::null_mut()) == 0 { refuse("attribute"); };
            set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_ptr() as *const c_void, handles.len() * std::mem::size_of::<Handle>());
            set(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_ptr() as *const c_void, std::mem::size_of::<Handle>());
            set(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &policy as *const u32 as *const c_void, 4);
            if container.is_some() { set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities as *const SecurityCapabilities as *const c_void, std::mem::size_of::<SecurityCapabilities>()); }
        }
        // The person's temporary folder is closed to the runner, so it starts in the system folder.
        let directory = wide(&std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from("C:\\Windows")));
        let mut line = command_line(command);
        let mut information: ProcessInformation = unsafe { std::mem::zeroed() };
        // No console: a console needs its own host process, which the job's one process refuses.
        let flags = EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS;
        let started = unsafe {
            match token {
                Some(token) => CreateProcessAsUserW(token, std::ptr::null(), line.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut(), 1, flags, std::ptr::null_mut(), directory.as_ptr(), &mut startup.startup, &mut information),
                None => CreateProcessW(std::ptr::null(), line.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut(), 1, flags, std::ptr::null_mut(), directory.as_ptr(), &mut startup.startup, &mut information),
            }
        };
        if started == 0 { refuse("start"); }
        drop(list);
        unsafe { CloseHandle(information.thread); }
        let waited = unsafe { WaitForMultipleObjects(2, [information.process, daemon].as_ptr(), 0, INFINITE) };
        // Exiting closes the job, which ends the runner if the daemon went first.
        if waited != WAIT_OBJECT_0 { exit(1); }
        let mut code = 1u32;
        unsafe { GetExitCodeProcess(information.process, &mut code); }
        exit(code as i32);
    }

    /// `connectd-runner detach <program> [arguments]`: start the program in the background, with
    /// this program's environment, folder and three standard handles and no other handle, write its
    /// process id to descriptor 3 and exit. libuv starts every child with all of the parent's
    /// inheritable handles, and a connectd started from a shell that captures output can hold the
    /// shell's pipe without knowing it, so a Connect started directly would keep that shell waiting.
    pub fn detach(command: &[OsString]) -> ! {
        let mut startup: StartupInfoEx = unsafe { std::mem::zeroed() };
        unsafe { GetStartupInfoW(&mut startup.startup); }
        let Some(&report) = runtime_table(&startup.startup).get(3) else { eprintln!("connectd-runner: detach needs descriptor 3"); exit(2); };
        if startup.startup.flags & STARTF_USESTDHANDLES == 0 { eprintln!("connectd-runner: detach needs standard handles"); exit(2); }
        let handles = inheritable(vec![startup.startup.std_input, startup.startup.std_output, startup.startup.std_error]);
        if handles.is_empty() { eprintln!("connectd-runner: detach needs standard handles"); exit(2); }
        startup.startup.cb = std::mem::size_of::<StartupInfoEx>() as u32;
        startup.startup.reserved2 = std::ptr::null_mut();
        startup.startup.reserved2_size = 0;
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size); }
        let mut list = vec![0u8; size];
        startup.attributes = list.as_mut_ptr() as *mut c_void;
        unsafe {
            if InitializeProcThreadAttributeList(startup.attributes, 1, 0, &mut size) == 0 { refuse("attribute list"); }
            if UpdateProcThreadAttribute(startup.attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_ptr() as *const c_void, handles.len() * std::mem::size_of::<Handle>(), std::ptr::null_mut(), std::ptr::null_mut()) == 0 { refuse("attribute"); }
        }
        let mut line = command_line(command);
        let mut information: ProcessInformation = unsafe { std::mem::zeroed() };
        let flags = EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
        if unsafe { CreateProcessW(std::ptr::null(), line.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut(), 1, flags, std::ptr::null_mut(), std::ptr::null(), &mut startup.startup, &mut information) } == 0 { refuse("start"); }
        drop(list);
        unsafe { CloseHandle(information.thread); CloseHandle(information.process); }
        let id = information.process_id.to_string();
        let mut written = 0;
        if unsafe { WriteFile(report, id.as_ptr(), id.len() as u32, &mut written, std::ptr::null_mut()) } == 0 { refuse("process id"); }
        exit(0);
    }
}

