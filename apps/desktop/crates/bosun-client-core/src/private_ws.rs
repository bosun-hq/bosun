//! TLS 1.3 SPKI-pinned private LAN WebSocket client (`wss://<private-ip>:<port>/ws`).
//! Rejects non-private hosts, TLS < 1.3, and certificate public-key pin mismatches.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV6};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme,
    client::{
        Resumption,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{WebPkiSupportedAlgorithms, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use sha2::{Digest, Sha256};
use thiserror::Error;
use webpki::EndEntityCert;
use tokio::net::TcpStream;
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use tokio_rustls::{TlsConnector, client::TlsStream};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

pub const MAX_PRIVATE_WS_FRAME: usize = 16 * 1024;
pub const MAX_PRIVATE_WS_PROBE_MS: u32 = 750;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PrivateWsError {
    #[error("Destination is not a canonical private-network literal WSS origin")]
    InvalidDestination,
    #[error("Invalid base64url SHA-256 SPKI pin")]
    InvalidPin,
    #[error("Server certificate SPKI pin mismatch")]
    PinMismatch,
    #[error("Private WebSocket destination unavailable")]
    Unavailable,
    #[error("Frame is empty or exceeds {MAX_PRIVATE_WS_FRAME} bytes")]
    FrameTooLarge,
    #[error("Connection closed")]
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivateWsEvent {
    Text(String),
    Closed,
}

/// Validates a canonical base64url-encoded 32-byte SHA-256 SPKI pin.
pub fn parse_pin(value: &str) -> Option<[u8; 32]> {
    let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
    if URL_SAFE_NO_PAD.encode(&decoded) != value {
        return None;
    }
    decoded.try_into().ok()
}

/// Validates that `origin` is a canonical `wss://<private-ip>[:port]` literal origin.
pub fn validate_private_destination(origin: &str) -> Option<SocketAddr> {
    let url = url::Url::parse(origin).ok()?;
    if url.scheme() != "wss"
        || url.origin().ascii_serialization() != origin
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let address = match url.host()? {
        url::Host::Ipv4(ip) if is_private_ipv4(ip) => IpAddr::V4(ip),
        url::Host::Ipv6(ip) if ip.is_unicast_link_local() || ip.is_unique_local() => {
            IpAddr::V6(ip)
        }
        _ => return None,
    };
    Some(SocketAddr::new(
        address,
        url.port_or_known_default().filter(|port| *port > 0)?,
    ))
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_private() || ip.is_link_local() || (a == 100 && (64..=127).contains(&b))
}

/// Handle to an active TLS 1.3 pinned private LAN WebSocket connection.
pub struct PrivateWsConnection {
    send: mpsc::Sender<String>,
    receive: AsyncMutex<mpsc::Receiver<PrivateWsEvent>>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
}

impl PrivateWsConnection {
    /// Connects to `origin` (`wss://<private-ip>[:port]`) enforcing SPKI pin `pin_b64u`.
    pub async fn connect(
        origin: &str,
        pin_b64u: &str,
        timeout_ms: u32,
    ) -> Result<Self, PrivateWsError> {
        let address =
            validate_private_destination(origin).ok_or(PrivateWsError::InvalidDestination)?;
        let pin = parse_pin(pin_b64u).ok_or(PrivateWsError::InvalidPin)?;
        let ws_url = format!("{origin}/ws");
        let timeout = Duration::from_millis(u64::from(timeout_ms.clamp(1, MAX_PRIVATE_WS_PROBE_MS)));

        let mut probes = FuturesUnordered::new();
        for scoped in scoped_addresses(address) {
            let ws_url = ws_url.clone();
            probes.push(async move {
                tokio::time::timeout(timeout, dial(scoped, &ws_url, pin)).await
            });
        }

        let mut saw_pin_mismatch = false;
        while let Some(probe) = probes.next().await {
            match probe {
                Ok(Ok(socket)) => return Ok(spawn_connection(socket)),
                Ok(Err(DialError::PinMismatch)) => saw_pin_mismatch = true,
                _ => {}
            }
        }
        if saw_pin_mismatch {
            Err(PrivateWsError::PinMismatch)
        } else {
            Err(PrivateWsError::Unavailable)
        }
    }

    /// Queues a bounded text frame without blocking the caller.
    pub fn send(&self, text: impl Into<String>) -> Result<(), PrivateWsError> {
        let text = text.into();
        if text.is_empty() || text.len() > MAX_PRIVATE_WS_FRAME {
            return Err(PrivateWsError::FrameTooLarge);
        }
        self.send
            .try_send(text)
            .map_err(|_| PrivateWsError::Closed)
    }

    /// Reads the next text event or returns `PrivateWsEvent::Closed`.
    pub async fn recv(&self) -> PrivateWsEvent {
        self.receive
            .lock()
            .await
            .recv()
            .await
            .unwrap_or(PrivateWsEvent::Closed)
    }

    /// Closes the connection and stops its background I/O task.
    pub fn close(&self) {
        if let Ok(mut guard) = self.stop.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }
}

impl Drop for PrivateWsConnection {
    fn drop(&mut self) {
        self.close();
    }
}

fn spawn_connection(mut socket: WebSocketStream<TlsStream<TcpStream>>) -> PrivateWsConnection {
    let (send, mut outbound) = mpsc::channel::<String>(8);
    let (inbound, receive) = mpsc::channel::<PrivateWsEvent>(32);
    let (stop_tx, mut stopped) = oneshot::channel();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stopped => break,
                value = outbound.recv() => {
                    let Some(value) = value else { break; };
                    if !matches!(
                        tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Text(value.into()))).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                event = socket.next() => match event {
                    Some(Ok(Message::Text(value))) => {
                        if inbound.try_send(PrivateWsEvent::Text(value.to_string())).is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.flush()).await, Ok(Ok(()))) {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    _ => break,
                }
            }
        }
        let _ = inbound.try_send(PrivateWsEvent::Closed);
    });

    PrivateWsConnection {
        send,
        receive: AsyncMutex::new(receive),
        stop: Mutex::new(Some(stop_tx)),
    }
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
            let index = libc::if_nametoindex(row.ifa_name);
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
        let certificate = EndEntityCert::try_from(leaf)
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
}

async fn dial(
    address: SocketAddr,
    url: &str,
    pin: [u8; 32],
) -> Result<WebSocketStream<TlsStream<TcpStream>>, DialError> {
    let stream = TcpStream::connect(address)
        .await
        .map_err(|_| DialError::Unavailable)?;
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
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
        .read_buffer_size(MAX_PRIVATE_WS_FRAME)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_PRIVATE_WS_FRAME * 4)
        .max_frame_size(Some(MAX_PRIVATE_WS_FRAME))
        .max_message_size(Some(MAX_PRIVATE_WS_FRAME));
    let (socket, _) = client_async_with_config(url, tls, Some(bounds))
        .await
        .map_err(|_| DialError::Unavailable)?;
    Ok(socket)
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
            assert!(validate_private_destination(url).is_some(), "{url}");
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
            assert!(validate_private_destination(url).is_none(), "{url}");
        }
    }

    #[test]
    fn parses_canonical_spki_pin() {
        let raw = [7u8; 32];
        let encoded = URL_SAFE_NO_PAD.encode(raw);
        assert_eq!(parse_pin(&encoded), Some(raw));
        assert_eq!(parse_pin("short"), None);
    }
}
