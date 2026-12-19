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
pub(crate) enum Health { Answers, Silent(String), Gone }

/// One health call. The service listens only once it has started, so a socket that takes the call and gives no
/// answer is a live process that is stuck. No socket, or one that nothing holds, is a stopped service: launchd or
/// the owner decides about that, not this watch.
pub(crate) fn ask(socket: &Path) -> Health {
    let mut stream = match UnixStream::connect(socket) {
        Ok(stream) => stream,
        // A full backlog is a listener that takes no calls.
        Err(error) if error.kind() == ErrorKind::WouldBlock => return Health::Silent("the socket took no call".to_string()),
        Err(_) => return Health::Gone,
    };
    if stream.set_read_timeout(Some(ANSWER_WITHIN)).is_err() || stream.set_write_timeout(Some(ANSWER_WITHIN)).is_err() { return Health::Silent("the call could not get a time limit".to_string()); }
    if let Err(error) = stream.write_all(b"GET /v1/health HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n") { return Health::Silent(format!("the call did not go: {error}")); }
    // Any status line means its event loop runs; only the silence is the fault this watch mends.
    let mut head = [0_u8; 12];
    match stream.read_exact(&mut head) {
        Ok(()) if head.starts_with(b"HTTP/1.") => Health::Answers,
        Ok(()) => Health::Silent("the answer was not HTTP".to_string()),
        Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => Health::Silent(format!("no answer within {} s", ANSWER_WITHIN.as_secs())),
        Err(error) => Health::Silent(format!("the answer broke off: {error}")),
    }
}

/// Asks every few seconds for as long as the window runs. After `SILENT_LIMIT` of unbroken silence it calls
/// `restart` once with why, and starts counting again, so a restart that does not help is tried again only after a
/// new limit.
pub(crate) fn watch(socket: &Path, restart: impl Fn(&str)) -> ! {
    let watching = Instant::now();
    let mut last_answer: Option<Instant> = None;
    let mut silent: Option<(Instant, u32)> = None;
    loop {
        std::thread::sleep(ASK_EVERY);
        let error = match ask(socket) {
            Health::Silent(error) => error,
            Health::Answers => { last_answer = Some(Instant::now()); silent = None; continue; }
            Health::Gone => { silent = None; continue; }
        };
        let (since, probes) = silent.get_or_insert((Instant::now(), 0));
        *probes += 1;
        if since.elapsed() < SILENT_LIMIT { continue; }
        let answered = match last_answer {
            Some(at) => format!("{} s since its last answer", at.elapsed().as_secs()),
            None => format!("no answer in the {} s the window has watched", watching.elapsed().as_secs()),
        };
        restart(&format!("{probes} health probes in a row had no answer, the last because {error}; {answered}"));
        silent = None;
    }
}
