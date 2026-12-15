use nsh_core::{JsonValue, prelude::*};
use serde_json::json;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU32, Ordering},
        mpsc::{SyncSender, TryRecvError, sync_channel},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};

const MAX_CONNECTIONS: usize = 8;
const MAX_SESSIONS: usize = 8;
const HEAD_BYTES: usize = 16 * 1024;
const HEAD_FIELDS: usize = 64;
const TARGET_BYTES: usize = 4096;
const LINE_BYTES: usize = 4352;
const BODY_BYTES: usize = 4 * 1024 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
const POLL: Duration = Duration::from_millis(20);
const CLOSED: &str = "Preview connection closed";

#[native_module("bosun/preview-host")]
fn native(registry: &mut Registry) {
    registry.module::<PreviewHost>();
}

#[module]
/// Per-preview loopback HTTP listener for the trusted client bridge.
pub struct PreviewHost;

#[module(name = "previewHost")]
impl PreviewHost {
    /// Reports whether this desktop host can open a loopback listener.
    pub fn available() -> bool {
        cfg!(any(target_os = "macos", target_os = "linux"))
    }

    /// Bind a fresh isolated HTTP listener to IPv4 loopback.
    pub fn start() -> Result<JsonValue, String> {
        if !Self::available() {
            return Err("Preview host unavailable".into());
        }
        let mut sessions = sessions().lock().map_err(|_| CLOSED)?;
        if sessions.len() >= MAX_SESSIONS {
            return Err("Too many preview hosts".into());
        }
        let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        if sessions.contains_key(&id) {
            return Err("Too many preview hosts".into());
        }
        let session = Session::start().map_err(|_| "Could not start preview host")?;
        let origin = format!("http://{}", session.authority);
        sessions.insert(id, session);
        Ok(json!({ "id": id, "origin": origin }))
    }

    /// Wait for one validated request, or null when the session stops.
    pub async fn next(id: u32) -> JsonValue {
        let Some(session) = lookup(id) else {
            return JsonValue::Null;
        };
        let mut stopped = session.stopped.subscribe();
        if *stopped.borrow() {
            return JsonValue::Null;
        }
        let mut pending = session.incoming.lock().await;
        tokio::select! {
            biased;
            _ = stopped.changed() => JsonValue::Null,
            value = pending.recv() => value.unwrap_or(JsonValue::Null),
        }
    }

    /// Resolves as soon as the socket is gone. The adapter aborts the associated exchange.
    pub async fn disconnected(id: u32, req: u32) {
        let Some(session) = lookup(id) else {
            return;
        };
        let Some(mut done) = session.disconnected(req) else {
            return;
        };
        if !*done.borrow() {
            let _ = done.changed().await;
        }
    }

    /// Deliver one bounded binary response to an open request.
    pub fn respond(
        id: u32,
        req: u32,
        status: u16,
        headers: JsonValue,
        body: Vec<u8>,
    ) -> Result<(), String> {
        let session = lookup(id).ok_or(CLOSED)?;
        let response = response(status, headers, body)?;
        session.respond(req, response)
    }

    /// Close the listener and every associated connection.
    pub fn stop(id: u32) {
        let session = sessions().lock().ok().and_then(|mut map| map.remove(&id));
        if let Some(session) = session {
            session.stop();
        }
    }
}

static NEXT_SESSION: AtomicU32 = AtomicU32::new(1);

fn sessions() -> &'static Mutex<HashMap<u32, Arc<Session>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<u32, Arc<Session>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lookup(id: u32) -> Option<Arc<Session>> {
    sessions().lock().ok()?.get(&id).cloned()
}

#[cfg(unix)]
struct WakeRead(std::os::fd::RawFd);
#[cfg(unix)]
struct WakeWrite(std::os::fd::RawFd);

#[cfg(unix)]
impl WakeRead {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.0
    }
    fn drain(&self) {
        let mut buf = [0u8; 32];
        loop {
            let n = unsafe { libc::read(self.0, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
        }
    }
}

#[cfg(unix)]
impl WakeWrite {
    fn wake(&self) {
        let b = [1u8];
        let _ = unsafe { libc::write(self.0, b.as_ptr().cast(), 1) };
    }
}

#[cfg(unix)]
impl Drop for WakeRead {
    fn drop(&mut self) {
        unsafe { libc::close(self.0) };
    }
}

#[cfg(unix)]
impl Drop for WakeWrite {
    fn drop(&mut self) {
        unsafe { libc::close(self.0) };
    }
}

#[cfg(unix)]
fn create_wake_pipe() -> io::Result<(WakeRead, WakeWrite)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for &fd in &fds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
            let fd_flags = libc::fcntl(fd, libc::F_GETFD);
            if fd_flags >= 0 {
                libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
            }
        }
    }
    Ok((WakeRead(fds[0]), WakeWrite(fds[1])))
}

#[cfg(unix)]
fn poll_two(primary_fd: std::os::fd::RawFd, wake: &WakeRead, timeout_ms: i32) -> (bool, bool) {
    let mut fds = [
        libc::pollfd {
            fd: primary_fd,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: wake.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
    if rc <= 0 {
        return (false, false);
    }
    let wake_ready = (fds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0;
    if wake_ready {
        wake.drain();
    }
    let primary_ready = (fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0;
    (primary_ready, wake_ready)
}

#[cfg(not(unix))]
struct WakeRead;
#[cfg(not(unix))]
struct WakeWrite;
#[cfg(not(unix))]
impl WakeWrite {
    fn wake(&self) {}
}
#[cfg(not(unix))]
fn create_wake_pipe() -> io::Result<(WakeRead, WakeWrite)> {
    Ok((WakeRead, WakeWrite))
}

struct Active {
    socket: TcpStream,
    reply: Option<SyncSender<Response>>,
    wake: WakeWrite,
    done: watch::Sender<bool>,
}

struct Session {
    authority: String,
    incoming: AsyncMutex<mpsc::Receiver<JsonValue>>,
    stopped: watch::Sender<bool>,
    active: Mutex<HashMap<u32, Active>>,
    wake_write: WakeWrite,
    listener_thread: Mutex<Option<JoinHandle<()>>>,
}

impl Session {
    fn start() -> io::Result<Arc<Self>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let (wake_read, wake_write) = create_wake_pipe()?;
        let (events, incoming) = mpsc::channel(MAX_CONNECTIONS);
        let (stopped, _) = watch::channel(false);
        let session = Arc::new(Self {
            authority: listener.local_addr()?.to_string(),
            incoming: AsyncMutex::new(incoming),
            stopped,
            active: Mutex::new(HashMap::new()),
            wake_write,
            listener_thread: Mutex::new(None),
        });
        let listening = session.clone();
        let task = thread::Builder::new()
            .name("bosun-preview-listen".into())
            .spawn(move || listening.accept(listener, events, wake_read))?;
        *session.listener_thread.lock().unwrap() = Some(task);
        Ok(session)
    }

    fn stop(&self) {
        self.stopped.send_replace(true);
        // Signal the listener wake pipe immediately (never allocates FDs or dials loopback).
        self.wake_write.wake();
        // Join the accept loop before draining `active` so no new connection can race insertion.
        if let Some(listener) = self.listener_thread.lock().unwrap().take() {
            let _ = listener.join();
        }
        if let Ok(mut active) = self.active.lock() {
            for (_, entry) in active.drain() {
                entry.done.send_replace(true);
                entry.wake.wake();
                let _ = entry.socket.shutdown(Shutdown::Both);
            }
        }
    }

    fn accept(
        self: Arc<Self>,
        listener: TcpListener,
        events: mpsc::Sender<JsonValue>,
        wake_read: WakeRead,
    ) {
        let mut next = 0_u32;
        while !*self.stopped.borrow() {
            match listener.accept() {
                Ok((socket, _)) => {
                    if *self.stopped.borrow() {
                        break;
                    }
                    next = next.wrapping_add(1);
                    self.connection(socket, next, events.clone());
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    #[cfg(unix)]
                    {
                        use std::os::fd::AsRawFd;
                        poll_two(listener.as_raw_fd(), &wake_read, -1);
                    }
                    #[cfg(not(unix))]
                    {
                        let _ = &wake_read;
                        thread::sleep(Duration::from_millis(5));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        self.stopped.send_replace(true);
    }

    fn connection(self: &Arc<Self>, socket: TcpStream, req: u32, events: mpsc::Sender<JsonValue>) {
        let Ok(mut active) = self.active.lock() else {
            return;
        };
        if *self.stopped.borrow() || active.len() >= MAX_CONNECTIONS || active.contains_key(&req) {
            // No worker or socket wait for a connection beyond the cap.
            let _ = socket.set_nonblocking(true);
            send_error(socket, 503);
            return;
        }
        let Ok(owned) = socket.try_clone() else {
            return;
        };
        let Ok((req_wake_read, req_wake_write)) = create_wake_pipe() else {
            return;
        };
        let (answer, response) = sync_channel(1);
        let (done, _) = watch::channel(false);
        active.insert(
            req,
            Active {
                socket: owned,
                reply: Some(answer),
                wake: req_wake_write,
                done,
            },
        );
        drop(active);
        let session = self.clone();
        let worker = thread::Builder::new()
            .name("bosun-preview-request".into())
            .spawn(move || {
                session.serve(socket, req, events, response, req_wake_read);
                session.forget(req);
            });
        if worker.is_err() {
            self.forget(req);
        }
    }

    fn forget(&self, req: u32) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(entry) = active.remove(&req) {
                entry.done.send_replace(true);
                entry.wake.wake();
            }
        }
    }

    fn disconnected(&self, req: u32) -> Option<watch::Receiver<bool>> {
        Some(self.active.lock().ok()?.get(&req)?.done.subscribe())
    }

    fn respond(&self, req: u32, response: Response) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|_| CLOSED)?;
        let entry = active.get_mut(&req).ok_or(CLOSED)?;
        let answer = entry.reply.take().ok_or(CLOSED)?;
        answer.try_send(response).map_err(|_| CLOSED.to_owned())?;
        // Wake `serve()` immediately via its wake pipe without shutting down TCP read half.
        entry.wake.wake();
        Ok(())
    }

    fn serve(
        &self,
        mut socket: TcpStream,
        req: u32,
        events: mpsc::Sender<JsonValue>,
        response: std::sync::mpsc::Receiver<Response>,
        wake_read: WakeRead,
    ) {
        if socket.set_nonblocking(false).is_err() {
            return;
        }
        let request = match read_request(&mut socket, &self.authority) {
            Ok(request) => request,
            Err(status) => return send_error(socket, status),
        };
        let head = request.method == "HEAD";
        let incoming = json!({
            "req": req, "method": request.method, "target": request.target, "headers": request.headers,
        });
        if events.try_send(incoming).is_err() {
            return send_error(socket, 503);
        }
        let deadline = Instant::now() + RESPONSE_TIMEOUT;
        if socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .is_err()
        {
            return;
        }
        let mut byte = [0; 1];
        loop {
            if *self.stopped.borrow() {
                return;
            }
            match response.try_recv() {
                Ok(answer) => {
                    let _ = answer.write(&mut socket, head);
                    return;
                }
                Err(TryRecvError::Disconnected) => return,
                Err(TryRecvError::Empty) => {}
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return send_error(socket, 504);
            };
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;
                let timeout_ms = remaining.as_millis().clamp(1, i32::MAX as u128) as i32;
                let (sock_ready, wake_ready) = poll_two(socket.as_raw_fd(), &wake_read, timeout_ms);
                if wake_ready {
                    continue;
                }
                if sock_ready {
                    let _ = socket.set_nonblocking(true);
                    match socket.peek(&mut byte) {
                        // Peer disconnected (EOF) or sent unexpected trailing/pipelined bytes -> abort.
                        Ok(0) | Ok(_) => return,
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            let _ = socket.set_nonblocking(false);
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                            let _ = socket.set_nonblocking(false);
                        }
                        Err(_) => return,
                    }
                }
            }
            #[cfg(not(unix))]
            {
                let _ = &wake_read;
                let step = remaining.min(Duration::from_millis(10));
                if socket.set_read_timeout(Some(step)).is_err() {
                    return;
                }
                match socket.peek(&mut byte) {
                    Ok(_) => return,
                    Err(error) if retryable(&error) => {}
                    Err(_) => return,
                }
            }
        }
    }
}

fn retryable(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::Interrupted | io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

fn read_request(socket: &mut TcpStream, authority: &str) -> Result<Request, u16> {
    let started = Instant::now();
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0; 1024];
    let mut checked = 0;
    loop {
        let elapsed = started.elapsed();
        if elapsed >= HEAD_TIMEOUT {
            return Err(408);
        }
        socket
            .set_read_timeout(Some(HEAD_TIMEOUT - elapsed))
            .map_err(|_| 400_u16)?;
        let length = match socket.read(&mut chunk) {
            Ok(0) => return Err(400),
            Ok(length) => length,
            Err(error) if retryable(&error) => continue,
            Err(_) => return Err(400),
        };
        buffer.extend_from_slice(&chunk[..length]);
        if let Some(end) = buffer[checked..].windows(4).position(|w| w == b"\r\n\r\n") {
            let end = checked + end + 4;
            if end > HEAD_BYTES {
                return Err(431);
            }
            if end != buffer.len() {
                return Err(400);
            }
            return parse_request(&buffer[..end - 4], authority);
        }
        if buffer.len() >= HEAD_BYTES {
            return Err(431);
        }
        checked = buffer.len().saturating_sub(3);
    }
}

fn header_name(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^`_|~".contains(&b))
}

fn header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b == b'\t' || (b' '..=b'~').contains(&b))
}

fn parse_request(bytes: &[u8], authority: &str) -> Result<Request, u16> {
    let body = std::str::from_utf8(bytes).map_err(|_| 400_u16)?;
    let mut lines = body.split("\r\n");
    let line = lines.next().ok_or(400_u16)?;
    let mut parts = line.split(' ');
    let method = parts.next().ok_or(400_u16)?;
    let target = parts.next().ok_or(400_u16)?;
    if line.len() > LINE_BYTES || target.len() > TARGET_BYTES {
        return Err(414);
    }
    if !matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        || parts.next().is_some()
        || !target.starts_with('/')
        || target.starts_with("//")
        || !target
            .bytes()
            .all(|b| (b'!'..=b'~').contains(&b) && b != b'\\' && b != b'#')
    {
        return Err(400);
    }
    if !matches!(method, "GET" | "HEAD") {
        return Err(405);
    }
    let mut headers = Vec::new();
    let mut host = false;
    for line in lines {
        if headers.len() >= HEAD_FIELDS {
            return Err(431);
        }
        let (name, value) = line.split_once(':').ok_or(400_u16)?;
        let value = value.strip_prefix(' ').unwrap_or(value);
        if !header_name(name) || !header_value(value) {
            return Err(400);
        }
        let name = name.to_ascii_lowercase();
        match name.as_str() {
            "host" => {
                if host || value != authority {
                    return Err(421);
                }
                host = true;
            }
            "content-length" | "transfer-encoding" => return Err(400),
            "upgrade" | "sec-websocket-key" => return Err(501),
            "connection"
                if value
                    .split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("upgrade")) =>
            {
                return Err(501);
            }
            _ => {}
        }
        headers.push((name, value.to_owned()));
    }
    if !host {
        return Err(421);
    }
    Ok(Request {
        method: method.into(),
        target: target.into(),
        headers,
    })
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn response(status: u16, headers: JsonValue, body: Vec<u8>) -> Result<Response, String> {
    const INVALID: &str = "Invalid preview response";
    if !(matches!(status, 200..=299 | 304 | 400..=599)) || body.len() > BODY_BYTES {
        return Err(INVALID.into());
    }
    let fields = headers.as_array().ok_or(INVALID)?;
    if fields.len() > HEAD_FIELDS - 2 {
        return Err(INVALID.into());
    }
    let mut normalized = Vec::new();
    let mut size = 0;
    let mut length = false;
    for entry in fields {
        let pair = entry.as_array().ok_or(INVALID)?;
        let [name, value] = pair.as_slice() else {
            return Err(INVALID.into());
        };
        let name = name.as_str().filter(|v| header_name(v)).ok_or(INVALID)?;
        let value = value.as_str().filter(|v| header_value(v)).ok_or(INVALID)?;
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "upgrade" | "transfer-encoding" | "connection" | "content-disposition" | "set-cookie"
        ) {
            return Err(INVALID.into());
        }
        if lower == "content-length" {
            if length
                || value.is_empty()
                || !value.bytes().all(|b| b.is_ascii_digit())
                || value.parse::<u64>().is_err()
            {
                return Err(INVALID.into());
            }
            length = true;
        }
        size += name.len() + value.len() + 4;
        if size + 64 > HEAD_BYTES {
            return Err(INVALID.into());
        }
        normalized.push((lower, value.to_owned()));
    }
    Ok(Response {
        status,
        headers: normalized,
        body,
    })
}

impl Response {
    fn write(self, socket: &mut TcpStream, head: bool) -> io::Result<()> {
        let omit_body = head || matches!(self.status, 204 | 205 | 304);
        write!(socket, "HTTP/1.1 {} \r\nConnection: close\r\n", self.status)?;
        for (name, value) in self.headers {
            if name != "content-length" || (head && !matches!(self.status, 204 | 205 | 304)) {
                write!(socket, "{name}: {value}\r\n")?;
            }
        }
        if !omit_body {
            write!(socket, "Content-Length: {}\r\n", self.body.len())?;
        }
        socket.write_all(b"\r\n")?;
        if !omit_body {
            socket.write_all(&self.body)?;
        }
        socket.flush()
    }
}

fn send_error(mut socket: TcpStream, status: u16) {
    let _ = socket.set_write_timeout(Some(Duration::from_secs(1)));
    let _ = write!(
        socket,
        "HTTP/1.1 {status} \r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    let _ = socket.shutdown(Shutdown::Both);
}

#[cfg(test)]
mod tests;
