use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use nsh_core::{JsonValue, prelude::*};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme,
    client::{
        Resumption,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{WebPkiSupportedAlgorithms, ring::default_provider, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV6},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};
use tokio::{
    net::TcpStream,
    runtime::Runtime,
    sync::{Mutex as AsyncMutex, mpsc, oneshot},
};
use tokio_rustls::{TlsConnector, client::TlsStream};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

const MAX_FRAME: usize = 16 * 1024;
const MAX_SOCKETS: usize = 16;
const MAX_PROBE_MS: u32 = 750;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

#[native_module("bosun/private-websocket")]
fn native(registry: &mut Registry) {
    registry.module::<PrivateWebSocket>();
}

#[module]
/// A bounded WebSocket adapter for literal private-network destinations with a verified pin.
pub struct PrivateWebSocket;

#[module(name = "privateWebSocket")]
impl PrivateWebSocket {
    /// Open a TLS 1.3 socket after verifying the pinned certificate public key.
    pub async fn connect(
        origin: String,
        pin: String,
        timeout_ms: u32,
    ) -> Result<JsonValue, String> {
        let Some(address) = private_destination(&origin) else {
            return Ok(json!({"state":"unavailable"}));
        };
        let Some(pin) = parse_pin(&pin) else {
            return Ok(json!({"state":"unavailable"}));
        };
        let result = runtime()?
            .spawn(async move {
                let url = origin + "/ws";
                let mut probes = FuturesUnordered::new();
                let timeout = Duration::from_millis(u64::from(timeout_ms.clamp(1, MAX_PROBE_MS)));
                for scoped in scoped_addresses(address) {
                    let url = &url;
                    probes.push(async move {
                        tokio::time::timeout(timeout, dial(scoped, url, pin)).await
                    });
                }
                let mut reason = "unavailable";
                while let Some(probe) = probes.next().await {
                    match probe {
                        Ok(Ok(socket)) => return attach(socket),
                        Ok(Err(DialError::PinMismatch)) => reason = "pin_mismatch",
                        #[cfg(target_os = "ios")]
                        Ok(Err(DialError::LocalPermission)) if reason != "pin_mismatch" => {
                            reason = "permission_waiting"
                        }
                        _ => (),
                    }
                }
                Ok(json!({"state": reason}))
            })
            .await
            .map_err(|_| "Private connection failed".to_owned())?;
        result
    }

    /// Read the next bounded text frame or report termination.
    pub async fn next(socket: u32) -> JsonValue {
        let Ok(Some(connection)) = find(socket) else {
            return json!({"t":"close"});
        };
        let reply = connection.receive.lock().await.recv().await;
        reply.unwrap_or_else(|| json!({"t":"close"}))
    }

    /// Admit one text frame to the native writer without blocking the UI.
    pub fn send(socket: u32, text: String) -> bool {
        if text.is_empty() || text.len() > MAX_FRAME {
            return false;
        }
        find(socket)
            .ok()
            .flatten()
            .is_some_and(|connection| connection.send.try_send(text).is_ok())
    }

    /// Discard the route and cancel its receive loop.
    pub fn close(socket: u32) {
        if let Ok(mut sockets) = sockets().lock() {
            if let Some(connection) = sockets.remove(&socket) {
                connection.stop();
            }
        }
    }
}

struct Connection {
    send: mpsc::Sender<String>,
    receive: AsyncMutex<mpsc::Receiver<JsonValue>>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
}

impl Connection {
    fn stop(&self) {
        if let Ok(mut stop) = self.stop.lock()
            && let Some(stop) = stop.take()
        {
            let _ = stop.send(());
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.stop();
    }
}

fn runtime() -> Result<&'static Runtime, String> {
    static RUNTIME: OnceLock<Option<Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .ok()
        })
        .as_ref()
        .ok_or_else(|| "Private connection runtime unavailable".to_owned())
}

fn sockets() -> &'static Mutex<HashMap<u32, Arc<Connection>>> {
    static SOCKETS: OnceLock<Mutex<HashMap<u32, Arc<Connection>>>> = OnceLock::new();
    SOCKETS.get_or_init(Mutex::default)
}

fn find(id: u32) -> Result<Option<Arc<Connection>>, String> {
    Ok(sockets()
        .lock()
        .map_err(|_| "Private connection registry failed")?
        .get(&id)
        .cloned())
}

fn attach(mut socket: WebSocketStream<TlsStream<TcpStream>>) -> Result<JsonValue, String> {
    static NEXT_ID: AtomicU32 = AtomicU32::new(0);
    let (send, mut outbound) = mpsc::channel::<String>(3);
    let (inbound, receive) = mpsc::channel(32);
    let (stop, mut stopped) = oneshot::channel();
    let mut live = sockets()
        .lock()
        .map_err(|_| "Private connection registry failed")?;
    if live.len() >= MAX_SOCKETS {
        return Ok(json!({"state":"unavailable"}));
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    if live.contains_key(&id) {
        return Ok(json!({"state":"unavailable"}));
    }
    live.insert(
        id,
        Arc::new(Connection {
            send,
            receive: AsyncMutex::new(receive),
            stop: Mutex::new(Some(stop)),
        }),
    );
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stopped => break,
                value = outbound.recv() => {
                    let Some(value) = value else { break; };
                    if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Text(value.into()))).await, Ok(Ok(()))) { break; }
                }
                event = socket.next() => match event {
                    Some(Ok(Message::Text(value))) => {
                        if inbound.try_send(json!({"t":"text", "text": value.as_str()})).is_err() { break; }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.flush()).await, Ok(Ok(()))) { break; }
                    }
                    Some(Ok(Message::Pong(_))) => (),
                    _ => break,
                }
            }
        }
        drop(inbound);
        if let Ok(mut live) = sockets().lock() {
            live.remove(&id);
        }
    });
    Ok(json!({"state":"connected", "socket":id}))
}

fn parse_pin(value: &str) -> Option<[u8; 32]> {
    let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
    (URL_SAFE_NO_PAD.encode(&decoded) == value).then_some(())?;
    decoded.try_into().ok()
}

fn private_destination(origin: &str) -> Option<SocketAddr> {
    let url = url::Url::parse(origin).ok()?;
    if url.scheme() != "wss"
        || url.origin().ascii_serialization() != origin
        || url.username() != ""
        || url.password().is_some()
    {
        return None;
    }
    let address = match url.host()? {
        url::Host::Ipv4(ip) if private_ipv4(ip) => IpAddr::V4(ip),
        url::Host::Ipv6(ip) if ip.is_unicast_link_local() || ip.is_unique_local() => IpAddr::V6(ip),
        _ => return None,
    };
    Some(SocketAddr::new(
        address,
        url.port_or_known_default().filter(|port| *port > 0)?,
    ))
}

fn private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_private() || ip.is_link_local() || (a == 100 && (64..=127).contains(&b))
}

fn scoped_addresses(address: SocketAddr) -> Vec<SocketAddr> {
    match address {
        SocketAddr::V6(v6) if v6.ip().is_unicast_link_local() => link_local_scopes()
            .into_iter()
            .map(|scope| SocketAddr::V6(SocketAddrV6::new(*v6.ip(), v6.port(), 0, scope)))
            .collect(),
        _ => vec![address],
    }
}

#[cfg(unix)]
fn link_local_scopes() -> Vec<u32> {
    let mut scopes = Vec::new();
    let mut first = std::ptr::null_mut();
    // getifaddrs owns the list until freeifaddrs. Only AF_INET6 nodes are cast to sockaddr_in6.
    unsafe {
        if libc::getifaddrs(&mut first) != 0 {
            return scopes;
        }
        let mut next = first;
        while !next.is_null() && scopes.len() < 4 {
            let row = &*next;
            next = row.ifa_next;
            if row.ifa_addr.is_null()
                || row.ifa_name.is_null()
                || row.ifa_flags & libc::IFF_UP as u32 == 0
                || i32::from((*row.ifa_addr).sa_family) != libc::AF_INET6
            {
                continue;
            }
            let addr = &*row.ifa_addr.cast::<libc::sockaddr_in6>();
            let ip = std::net::Ipv6Addr::from(addr.sin6_addr.s6_addr);
            if !ip.is_unicast_link_local() {
                continue;
            }
            // Bionic returns the interface index directly in a scoped IPv6
            // address. Prefer it to looking the interface up a second time.
            let index = if cfg!(target_os = "android") && addr.sin6_scope_id != 0 {
                addr.sin6_scope_id
            } else {
                libc::if_nametoindex(row.ifa_name)
            };
            if index > 0 && !scopes.contains(&index) {
                scopes.push(index);
            }
        }
        libc::freeifaddrs(first);
    }
    scopes
}

#[cfg(not(unix))]
fn link_local_scopes() -> Vec<u32> {
    Vec::new()
}

#[derive(Debug)]
struct PinnedKey {
    expected: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
    mismatch: Arc<AtomicBool>,
}

impl ServerCertVerifier for PinnedKey {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        _time: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let certificate = webpki::EndEntityCert::try_from(leaf)
            .map_err(|_| TlsError::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
        if Sha256::digest(certificate.subject_public_key_info().as_ref()).as_slice()
            != self.expected
        {
            self.mismatch.store(true, Ordering::Relaxed);
            return Err(TlsError::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        Err(TlsError::General(
            "Private connection requires TLS 1.3".into(),
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, signature, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

enum DialError {
    Unavailable,
    PinMismatch,
    #[cfg(target_os = "ios")]
    LocalPermission,
}

async fn dial(
    address: SocketAddr,
    url: &str,
    pin: [u8; 32],
) -> Result<WebSocketStream<TlsStream<TcpStream>>, DialError> {
    let stream = TcpStream::connect(address).await.map_err(connect_error)?;
    let provider = default_provider();
    let mismatch = Arc::new(AtomicBool::new(false));
    let verifier = PinnedKey {
        expected: pin,
        algorithms: provider.signature_verification_algorithms,
        mismatch: mismatch.clone(),
    };
    let mut config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|_| DialError::Unavailable)?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    config.resumption = Resumption::disabled();
    let tls = TlsConnector::from(Arc::new(config))
        .connect(ServerName::IpAddress(address.ip().into()), stream)
        .await
        .map_err(|_| {
            if mismatch.load(Ordering::Relaxed) {
                DialError::PinMismatch
            } else {
                DialError::Unavailable
            }
        })?;
    let bounds = WebSocketConfig::default()
        .read_buffer_size(MAX_FRAME)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_FRAME * 4)
        .max_frame_size(Some(MAX_FRAME))
        .max_message_size(Some(MAX_FRAME));
    let (socket, _) = client_async_with_config(url, tls, Some(bounds))
        .await
        .map_err(|_| DialError::Unavailable)?;
    Ok(socket)
}

fn connect_error(error: std::io::Error) -> DialError {
    #[cfg(target_os = "ios")]
    if error.kind() == std::io::ErrorKind::PermissionDenied
        || error.raw_os_error() == Some(libc::ENETDOWN)
    {
        return DialError::LocalPermission;
    }
    let _ = error;
    DialError::Unavailable
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_canonical_private_literals() {
        for url in [
            "wss://192.168.1.20:1240",
            "wss://100.64.0.1",
            "wss://[fe80::1]:123",
            "wss://[fd7a:115c::1]",
        ] {
            assert!(private_destination(url).is_some(), "{url}");
        }
        for url in [
            "ws://192.168.1.20",
            "wss://tenant.local",
            "wss://192.168.1.2/",
            "wss://192.168.1.2:443",
            "wss://192.168.1.2:0",
            "wss://[::ffff:c0a8:101]",
            "wss://[fe80::1%25en0]",
            "wss://127.0.0.1",
            "wss://8.8.8.8",
        ] {
            assert!(private_destination(url).is_none(), "{url}");
        }
    }
}
