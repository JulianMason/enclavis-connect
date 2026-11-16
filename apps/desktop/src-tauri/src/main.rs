fn main() {
    // connectd's question about a socket it holds; answered before any window starts.
    if std::env::args().nth(1).as_deref() == Some("--connect-peer-check") {
        std::process::exit(enclavis_connect_desktop_lib::peer_check::run(3));
    }
    enclavis_connect_desktop_lib::run();
}
