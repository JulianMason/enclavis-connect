use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::time::Duration;

use super::socket_path;

/// Sends one bounded request to the one local daemon and decodes its body.
pub(crate) fn request(request: &[u8]) -> Result<serde_json::Value, String> {
    request_within(request, Duration::from_secs(5))
}

pub(crate) fn request_within(request: &[u8], timeout: Duration) -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket_path()?).map_err(|error| error.to_string())?;
    stream.set_write_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.write_all(request).map_err(|error| error.to_string())?;
    let mut response = Vec::with_capacity(4096);
    let mut limited = stream.take(1_048_577);
    limited.read_to_end(&mut response).map_err(|error| error.to_string())?;
    if response.len() > 1_048_576 { return Err("connectd response exceeded 1 MiB".to_string()); }
    answer(&String::from_utf8(response).map_err(|error| error.to_string())?)
}

pub(crate) fn answer(response: &str) -> Result<serde_json::Value, String> {
    let (head, body) = response.split_once("\r\n\r\n").ok_or_else(|| "invalid connectd response".to_string())?;
    let status = head.lines().next().and_then(|line| line.split(' ').nth(1)).and_then(|code| code.parse::<u16>().ok()).ok_or_else(|| "invalid connectd response".to_string())?;
    let value: serde_json::Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
    if !(200..300).contains(&status) { return Err(value.get("error").and_then(serde_json::Value::as_str).unwrap_or("connectd refused that request").to_string()); }
    Ok(value)
}

/// Builds an allowlisted command request without retaining a command body.
pub(crate) fn post_request(path: &str, body: &str) -> Result<Vec<u8>, String> {
    if !matches!(path,
        "/v1/control/connections/prepare" | "/v1/control/connections/apply" |
        "/v1/control/package-recipes/prepare" |
        "/v1/control/agents/prepare" | "/v1/control/agents/apply" |
        "/v1/control/toolkits/prepare" | "/v1/control/toolkits/apply" |
        "/v1/control/packages/prepare" | "/v1/control/packages/apply" |
        "/v1/control/invocations/resume" |
        "/v1/control/apps/open" | "/v1/control/apps/read" |
        "/v1/control/workbench/folder" | "/v1/control/workbench/open",
    ) { return Err("unsupported connectd command path".to_string()); }
    if body.len() > 8 * 1024 { return Err("connectd command exceeded 8 KiB".to_string()); }
    Ok(format!("POST {path} HTTP/1.1\r\nHost: connectd\r\nConnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).into_bytes())
}
