//! Restarts a service that runs but has stopped answering and does no work. It needs no Tauri, so it runs alone
//! against a scratch socket.
use std::io::{ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

/// How long a running service may go without answering before it is restarted.
const SILENT_LIMIT: Duration = Duration::from_secs(30);
/// A service still at work is restarted after this much silence too, so a loop that never ends cannot hold Connect.
const SILENT_CEILING: Duration = Duration::from_secs(180);
/// CPU seconds used between two probes that show the service still works, as a long sqlite job does.
const BUSY_CPU: f64 = 0.25;
const ASK_EVERY: Duration = Duration::from_secs(5);
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

enum Health { Answers, Silent(String, Option<i32>), Gone }

/// One health call. The service listens only once it has started, so a socket that takes the call and gives no
/// answer is a live process that is stuck or busy; the silence carries the pid that holds the socket. No socket, or
/// one that nothing holds, is a stopped service: launchd or the owner decides about that, not this watch.
fn ask(socket: &Path) -> Health {
    let mut stream = match UnixStream::connect(socket) {
        Ok(stream) => stream,
        // A full backlog is a listener that takes no calls.
        Err(error) if error.kind() == ErrorKind::WouldBlock => return Health::Silent("the socket took no call".to_string(), None),
        Err(_) => return Health::Gone,
    };
    let pid = peer_pid(&stream);
    let silent = |why: String| Health::Silent(why, pid);
    if stream.set_read_timeout(Some(ANSWER_WITHIN)).is_err() || stream.set_write_timeout(Some(ANSWER_WITHIN)).is_err() { return silent("the call could not get a time limit".to_string()); }
    if let Err(error) = stream.write_all(b"GET /v1/health HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n") { return silent(format!("the call did not go: {error}")); }
    // Any status line means its event loop runs; only the silence is the fault this watch mends.
    let mut head = [0_u8; 12];
    match stream.read_exact(&mut head) {
        Ok(()) if head.starts_with(b"HTTP/1.") => Health::Answers,
        Ok(()) => silent("the answer was not HTTP".to_string()),
        Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => silent(format!("no answer within {} s", ANSWER_WITHIN.as_secs())),
        Err(error) => silent(format!("the answer broke off: {error}")),
    }
}

/// The pid of the process that listens on the socket, as the kernel recorded it.
#[cfg(target_os = "macos")]
fn peer_pid(stream: &UnixStream) -> Option<i32> {
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let found = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&mut pid as *mut libc::pid_t).cast(), &mut length) } == 0;
    (found && pid > 0).then_some(pid)
}

#[cfg(not(target_os = "macos"))]
fn peer_pid(stream: &UnixStream) -> Option<i32> {
    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let found = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut peer as *mut libc::ucred).cast(), &mut length) } == 0;
    (found && peer.pid > 0).then_some(peer.pid)
}

/// The CPU seconds a process has used, from ps as `[[dd-]hh:]mm:ss[.cc]`. None when the process is gone.
fn cpu_seconds(pid: i32) -> Option<f64> {
    let out = std::process::Command::new("/bin/ps").args(["-o", "time=", "-p", &pid.to_string()]).output().ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    let (days, clock) = text.trim().split_once('-').unwrap_or(("0", text.trim()));
    clock.split(':').try_fold(days.parse::<f64>().ok()? * 24.0, |total, part| Some(total * 60.0 + part.parse::<f64>().ok()?))
}

/// A presence-stub build takes a shorter ceiling from ENCLAVIS_CONNECT_TEST_SILENT_CEILING_SECONDS, so a journey sees it.
fn silent_ceiling() -> Duration {
    let test = if cfg!(feature = "presence-stub") { std::env::var("ENCLAVIS_CONNECT_TEST_SILENT_CEILING_SECONDS").ok().and_then(|seconds| seconds.parse().ok()) } else { None };
    test.map_or(SILENT_CEILING, Duration::from_secs)
}

/// Asks every few seconds for as long as the window runs. After `SILENT_LIMIT` of unbroken silence it calls
/// `restart` once with why, and starts counting again, so a restart that does not help is tried again only after a
/// new limit. While the silent service still uses CPU between probes, it calls `note` instead and keeps waiting,
/// up to the ceiling.
pub(crate) fn watch(socket: &Path, note: impl Fn(&str), restart: impl Fn(&str)) -> ! {
    let watching = Instant::now();
    let ceiling = silent_ceiling();
    let mut last_answer: Option<Instant> = None;
    let mut silent: Option<(Instant, u32)> = None;
    let mut last_cpu: Option<(i32, f64)> = None;
    loop {
        std::thread::sleep(ASK_EVERY);
        let (error, pid) = match ask(socket) {
            Health::Silent(error, pid) => (error, pid),
            Health::Answers => { last_answer = Some(Instant::now()); silent = None; continue; }
            Health::Gone => { silent = None; continue; }
        };
        let (since, probes) = silent.get_or_insert((Instant::now(), 0));
        *probes += 1;
        let cpu = pid.and_then(|pid| Some((pid, cpu_seconds(pid)?)));
        let earlier = std::mem::replace(&mut last_cpu, cpu);
        let quiet = since.elapsed();
        if quiet < SILENT_LIMIT { continue; }
        if let (true, Some((pid, now)), Some((was, before))) = (quiet < ceiling, cpu, earlier) {
            if pid == was && now - before >= BUSY_CPU {
                note(&format!("connectd is busy, not restarting: it used {:.2} CPU s since the last probe, {now:.2} s in all, and has not answered for {} s of the {} s ceiling", now - before, quiet.as_secs(), ceiling.as_secs()));
                continue;
            }
        }
        let answered = match last_answer {
            Some(at) => format!("{} s since its last answer", at.elapsed().as_secs()),
            None => format!("no answer in the {} s the window has watched", watching.elapsed().as_secs()),
        };
        restart(&format!("{probes} health probes in a row had no answer, the last because {error}; {answered}"));
        silent = None;
    }
}
