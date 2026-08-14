use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

fn socket_path() -> PathBuf {
    if let Ok(path) = std::env::var("ENCLAVIS_CONNECT_SOCKET") {
        return PathBuf::from(path);
    }
    let data = std::env::var("ENCLAVIS_CONNECT_DATA_DIR").unwrap_or_else(|_| {
        let home = std::env::var("HOME").expect("HOME is required");
        format!("{home}/Library/Application Support/Enclavis Connect")
    });
    PathBuf::from(data).join("connectd.sock")
}

#[tauri::command]
fn connect_status() -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()).map_err(|error| error.to_string())?;
    stream.write_all(b"GET /v1/control/status HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\n\r\n").map_err(|error| error.to_string())?;
    let mut response = String::new();
    stream.read_to_string(&mut response).map_err(|error| error.to_string())?;
    let body = response.split("\r\n\r\n").nth(1).ok_or_else(|| "invalid connectd response".to_string())?;
    serde_json::from_str(body).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![connect_status])
        .run(tauri::generate_context!())
        .expect("error while running Enclavis Connect Desktop");
}
