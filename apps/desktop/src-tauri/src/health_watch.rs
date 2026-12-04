//! Restarts a service that runs but has stopped answering. It uses std only, so it runs alone against a scratch socket.
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

/// How long a running service may go without answering before it is restarted.
pub(crate) const SILENT_LIMIT: Duration = Duration::from_secs(30);
const ASK_EVERY: Duration = Duration::from_secs(5);
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

#[derive(Debug, PartialEq)]
pub(crate) enum Health { Answers, Silent, Gone }

/// One health call. The service listens only once it has started, so a socket that takes the call and gives no
/// answer is a live process that is stuck. No socket, or one that nothing holds, is a stopped service: launchd or
/// the owner decides about that, not this watch.
pub(crate) fn ask(socket: &Path) -> Health {
    let mut stream = match UnixStream::connect(socket) {
        Ok(stream) => stream,
        // A full backlog is a listener that takes no calls.
        Err(error) if error.kind() == ErrorKind::WouldBlock => return Health::Silent,
        Err(_) => return Health::Gone,
    };
    if stream.set_read_timeout(Some(ANSWER_WITHIN)).is_err() || stream.set_write_timeout(Some(ANSWER_WITHIN)).is_err() { return Health::Silent; }
    if stream.write_all(b"GET /v1/health HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n").is_err() { return Health::Silent; }
    // Any status line means its event loop runs; only the silence is the fault this watch mends.
    let mut head = [0_u8; 12];
    match stream.read_exact(&mut head) {
        Ok(()) if head.starts_with(b"HTTP/1.") => Health::Answers,
        _ => Health::Silent,
    }
}

/// Asks every few seconds for as long as the window runs. After `SILENT_LIMIT` of unbroken silence it calls
/// `restart` once and starts counting again, so a restart that does not help is tried again only after a new limit.
pub(crate) fn watch(socket: &Path, restart: impl Fn()) -> ! {
    let mut silent_since: Option<Instant> = None;
    loop {
        std::thread::sleep(ASK_EVERY);
        if ask(socket) != Health::Silent { silent_since = None; continue; }
        let since = *silent_since.get_or_insert_with(Instant::now);
        if since.elapsed() >= SILENT_LIMIT {
            restart();
            silent_since = None;
        }
    }
}
