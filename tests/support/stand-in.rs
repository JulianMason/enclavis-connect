//! The Windows stand-in agent binary.
//!
//! Connect on Windows starts only `name.exe`, and the stand-in agents in the tests are shell
//! scripts. A copy of this program named `name.exe` runs `name.script` beside it with the Git for
//! Windows shell, the same way the POSIX launcher in `fake-binary.ts` does: `$0` is the name
//! without `.exe`, the arguments pass through, and the script's exit code is this program's.
//!
//! The shell's runtime reads its own command line with rules of its own for quotes and
//! backslashes, so an argument such as a JSON document would not arrive whole. The arguments go
//! to the shell in one environment variable instead, each in single quotes, and the shell sets
//! them back as `"$@"` before it reads the script.
//!
//! When Connect ends the stand-in it ends only this process. So the script runs in a job object
//! that closes with this process, and ending the stand-in ends the script and everything it
//! started, as ending a real agent would.
//!
//! Build: rustc --edition 2021 -O tests/support/stand-in.rs -o stand-in.exe
//! Set STAND_IN_SHELL at build time when Git is not in C:\Program Files\Git.

use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{exit, Command};

type Handle = *mut std::ffi::c_void;

#[repr(C)]
#[derive(Default)]
struct BasicLimits {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
struct ExtendedLimits {
    basic: BasicLimits,
    io_counters: [u64; 6],
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const CREATE_SUSPENDED: u32 = 0x4;

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *mut std::ffi::c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, information: *const std::ffi::c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
}

#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(process: Handle) -> i32;
}

fn main() {
    let program = std::env::current_exe().expect("the stand-in knows its own path");
    let name = program.with_extension("").to_string_lossy().replace('\\', "/");
    let shell = option_env!("STAND_IN_SHELL").unwrap_or(r"C:\Program Files\Git\bin\sh.exe");
    let words: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|word| format!("'{}'", word.to_string_lossy().replace('\'', r"'\''")))
        .collect();
    let mut child = Command::new(shell)
        .args(["-c", "eval \"set -- $STAND_IN_ARGS\"; unset STAND_IN_ARGS; . \"$0.script\"", name.as_str()])
        .env("STAND_IN_ARGS", words.join(" "))
        // Arguments the script passes on are never rewritten as POSIX paths.
        .env("MSYS_NO_PATHCONV", "1")
        .env("MSYS2_ARG_CONV_EXCL", "*")
        .creation_flags(CREATE_SUSPENDED)
        .spawn()
        .expect("the stand-in starts its shell");
    unsafe {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        let mut limits = ExtendedLimits::default();
        limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let process = child.as_raw_handle() as Handle;
        let held = !job.is_null()
            && SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &limits as *const ExtendedLimits as *const _, std::mem::size_of::<ExtendedLimits>() as u32) != 0
            && AssignProcessToJobObject(job, process) != 0;
        if !held {
            let _ = child.kill();
            eprintln!("the stand-in could not hold its shell in a job object");
            exit(70);
        }
        let _ = NtResumeProcess(process);
    }
    let status = child.wait().expect("the stand-in waits for its shell");
    exit(status.code().unwrap_or(1));
}
