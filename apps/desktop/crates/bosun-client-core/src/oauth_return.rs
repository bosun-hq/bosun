//! Loopback listener that receives the one-time code of a browser OAuth sign-in.
//!
//! The account service sends the browser to `http://127.0.0.1:<port>/oauth/callback?code=..&state=..`
//! once the person has authorized. The code therefore reaches the computer the browser runs on and
//! nobody else, which is what lets the service finish without asking for a confirmation. The code
//! alone is worth nothing: redeeming it also takes the poll secret, which never leaves the engine.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

const MAX_REQUEST_BYTES: usize = 16 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// Listens for as long as it is alive; dropping it closes the port.
pub(crate) struct OAuthReturnListener {
    port: u16,
    code: Arc<Mutex<Option<String>>>,
    task: JoinHandle<()>,
}

impl OAuthReturnListener {
    /// `done_url` is the account service's closing page, so the code does not stay in the address bar.
    /// `returned` is signalled when the code arrives.
    pub(crate) async fn bind(
        state: String,
        done_url: String,
        returned: Arc<Notify>,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let code = Arc::new(Mutex::new(None));
        let received = code.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let (state, done_url, received) = (state.clone(), done_url.clone(), received.clone());
                let returned = returned.clone();
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(
                        REQUEST_TIMEOUT,
                        answer(stream, &state, &done_url, &received, &returned),
                    )
                    .await;
                });
            }
        });
        Ok(Self { port, code, task })
    }

    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    pub(crate) fn code(&self) -> Option<String> {
        self.code.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

impl Drop for OAuthReturnListener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn answer(
    mut stream: TcpStream,
    state: &str,
    done_url: &str,
    received: &Mutex<Option<String>>,
    returned: &Notify,
) -> std::io::Result<()> {
    let mut request = Vec::new();
    let mut chunk = [0u8; 2048];
    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await?;
        if read == 0 || request.len() + read > MAX_REQUEST_BYTES {
            return Ok(());
        }
        request.extend_from_slice(&chunk[..read]);
    }
    let response = match callback_code(&request, state) {
        Some(code) => {
            *received.lock().unwrap_or_else(|e| e.into_inner()) = Some(code);
            returned.notify_one();
            format!(
                "HTTP/1.1 303 See Other\r\nLocation: {done_url}\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
        }
        None => "HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
    };
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

/// The code of a callback for this very attempt; any other request on the port is ignored.
fn callback_code(request: &[u8], state: &str) -> Option<String> {
    let line = std::str::from_utf8(request).ok()?.lines().next()?;
    let target = line.strip_prefix("GET ")?.strip_suffix(" HTTP/1.1")?;
    let query = target.strip_prefix("/oauth/callback?")?;
    let field = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if field("state")? != state {
        return None;
    }
    field("code").filter(|code| {
        (16..=128).contains(&code.len())
            && code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

#[cfg(test)]
mod tests {
    use super::callback_code;

    #[test]
    fn only_a_callback_for_this_attempt_yields_its_code() {
        let code = "a".repeat(43);
        let request = |target: &str| format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        let read = |target: &str| callback_code(request(target).as_bytes(), "mine");
        assert_eq!(read(&format!("/oauth/callback?code={code}&state=mine")), Some(code.clone()));
        for target in [
            format!("/oauth/callback?code={code}&state=other"),
            format!("/oauth/callback?code={code}"),
            "/oauth/callback?state=mine".to_owned(),
            "/oauth/callback?code=short&state=mine".to_owned(),
            format!("/elsewhere?code={code}&state=mine"),
        ] {
            assert_eq!(read(&target), None, "{target}");
        }
        let post = format!("POST /oauth/callback?code={code}&state=mine HTTP/1.1\r\n\r\n");
        assert_eq!(callback_code(post.as_bytes(), "mine"), None);
    }
}
