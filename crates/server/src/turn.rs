//! Embedded RFC 5766 / 8656 authenticated TURN-over-TLS relay server.
//!
//! Runs directly behind [`crate::tls_mux`] on the same TLS port as HTTPS/WSS so
//! Stock Chrome, Firefox, Safari, and Piik Native can fall back to port-443 TLS
//! media relaying without an external `coturn` deployment.
use base64ct::{Base64, Encoding};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use rtc_crypto::RTCCryptoProvider;
use rtc_shared::turn_framing::TurnStreamDecoder;
use rtc_stun::{
    attributes::{
        ATTR_CHANNEL_NUMBER, ATTR_FINGERPRINT, ATTR_LIFETIME, ATTR_MESSAGE_INTEGRITY, ATTR_NONCE,
        ATTR_REALM, ATTR_REQUESTED_ADDRESS_FAMILY, ATTR_REQUESTED_TRANSPORT,
        ATTR_RESERVATION_TOKEN, ATTR_USERNAME, ATTR_XOR_PEER_ADDRESS,
    },
    error_code::{
        ErrorCode, CODE_ADDR_FAMILY_NOT_SUPPORTED, CODE_ALLOC_MISMATCH, CODE_ALLOC_QUOTA_REACHED,
        CODE_BAD_REQUEST, CODE_FORBIDDEN, CODE_INSUFFICIENT_CAPACITY,
        CODE_PEER_ADDR_FAMILY_MISMATCH, CODE_SERVER_ERROR, CODE_STALE_NONCE, CODE_UNAUTHORIZED,
        CODE_UNSUPPORTED_TRANS_PROTO, CODE_WRONG_CREDENTIALS,
    },
    fingerprint::FINGERPRINT,
    integrity::MessageIntegrity,
    message::{
        Getter, Message, MessageType, Setter, TransactionId, BINDING_REQUEST, BINDING_SUCCESS,
        CLASS_ERROR_RESPONSE, CLASS_INDICATION, CLASS_REQUEST, CLASS_SUCCESS_RESPONSE,
        MAGIC_COOKIE, MESSAGE_HEADER_SIZE, METHOD_ALLOCATE, METHOD_CHANNEL_BIND,
        METHOD_CREATE_PERMISSION, METHOD_DATA, METHOD_REFRESH, METHOD_SEND, TRANSACTION_ID_SIZE,
    },
    textattrs::TextAttribute,
    xoraddr::{xor_bytes, XorMappedAddress},
};
use rtc_turn::proto::{
    channum::ChannelNumber,
    data::Data,
    lifetime::{Lifetime, DEFAULT_LIFETIME},
    peeraddr::PeerAddress,
    relayaddr::RelayedAddress,
    reqfamily::{RequestedAddressFamily, REQUESTED_FAMILY_IPV4, REQUESTED_FAMILY_IPV6},
    reqtrans::RequestedTransport,
    PROTO_UDP,
};
use std::{
    collections::HashMap,
    fmt,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::UdpSocket,
    sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore},
};
use uuid::Uuid;

pub const REALM: &str = "piik";
const CREDENTIAL_TTL_SECS: u64 = 12 * 3600;
const NONCE_TTL_SECS: u64 = 10 * 60;
const MAX_ALLOCATION_LIFETIME_SECS: u64 = 600;
const PERMISSION_LIFETIME: Duration = Duration::from_secs(300);
const CHANNEL_LIFETIME: Duration = Duration::from_secs(600);
const MAX_GLOBAL_ALLOCATIONS: usize = 512;
const MAX_SESSION_ALLOCATIONS: usize = 8;
const MAX_PERMISSIONS_PER_ALLOCATION: usize = 256;
const MAX_CHANNELS_PER_ALLOCATION: usize = 256;
const OUTBOUND_QUEUE_FRAMES: usize = 128;
const CONTROL_RESERVE_SLOTS: usize = 8;
const MAX_STREAM_BUFFER_BYTES: usize = 128 * 1024;
const MESSAGE_INTEGRITY_VALUE_LEN: usize = 20;
const MIN_CHANNEL_NUMBER: u16 = 0x4000;
const MAX_CHANNEL_NUMBER: u16 = 0x7FFF;
const STUN_FAMILY_IPV4: u16 = 0x01;
const STUN_FAMILY_IPV6: u16 = 0x02;
const IPV4_LEN: usize = 4;
const IPV6_LEN: usize = 16;

/// Shared state for embedded authenticated TURN-over-TLS allocations.
pub struct TurnService {
    secret: [u8; 32],
    public_url: String,
    public_relay_ip: Option<IpAddr>,
    allow_private_peers: bool,
    crypto: Arc<dyn RTCCryptoProvider>,
    global_allocations: Arc<Semaphore>,
    session_allocations: Mutex<HashMap<Uuid, usize>>,
}

impl fmt::Debug for TurnService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TurnService")
            .field("secret", &"[REDACTED]")
            .field("public_url", &self.public_url)
            .field("public_relay_ip", &self.public_relay_ip)
            .field("allow_private_peers", &self.allow_private_peers)
            .finish()
    }
}

impl TurnService {
    /// Creates a new TURN service with a fresh runtime-ephemeral 256-bit secret.
    pub fn new(
        public_url: String,
        public_relay_ip: Option<IpAddr>,
        allow_private_peers: bool,
    ) -> anyhow::Result<Self> {
        let mut secret = [0u8; 32];
        SystemRandom::new()
            .fill(&mut secret)
            .map_err(|_| anyhow::anyhow!("failed to generate ephemeral TURN secret"))?;
        let crypto = rtc_crypto::default_provider()
            .map_err(|error| anyhow::anyhow!("initialize TURN crypto provider: {error}"))?;
        Ok(Self {
            secret,
            public_url,
            public_relay_ip: public_relay_ip.map(canonical_ip),
            allow_private_peers,
            crypto,
            global_allocations: Arc::new(Semaphore::new(MAX_GLOBAL_ALLOCATIONS)),
            session_allocations: Mutex::new(HashMap::new()),
        })
    }

    pub fn public_url(&self) -> &str {
        &self.public_url
    }

    /// Issues `draft-uberti-behave-turn-rest` time-limited credentials for one session.
    /// Callers must never log the returned credential.
    pub fn credentials_for(&self, session_id: Uuid) -> (String, String) {
        let expiry = unix_now_secs().saturating_add(CREDENTIAL_TTL_SECS);
        let username = format!("{expiry}:{session_id}");
        let credential = self.compute_credential(&username);
        (username, credential)
    }

    fn compute_credential(&self, username: &str) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &self.secret);
        let tag = hmac::sign(&key, username.as_bytes());
        Base64::encode_string(tag.as_ref())
    }

    fn issue_nonce(&self) -> String {
        let issued_at = unix_now_secs();
        let key = hmac::Key::new(hmac::HMAC_SHA256, &self.secret);
        let mut input = [0u8; 19];
        input[..11].copy_from_slice(b"turn-nonce:");
        input[11..].copy_from_slice(&issued_at.to_be_bytes());
        let tag = hmac::sign(&key, &input);
        let mut out = format!("{issued_at:016x}.");
        for byte in tag.as_ref() {
            use fmt::Write as _;
            let _ = write!(&mut out, "{byte:02x}");
        }
        out
    }

    fn validate_nonce(&self, nonce: &str) -> bool {
        let Some((ts_hex, mac_hex)) = nonce.split_once('.') else {
            return false;
        };
        if ts_hex.len() != 16 || mac_hex.len() != 64 {
            return false;
        }
        let Ok(issued_at) = u64::from_str_radix(ts_hex, 16) else {
            return false;
        };
        let now = unix_now_secs();
        if issued_at > now.saturating_add(5) || now.saturating_sub(issued_at) > NONCE_TTL_SECS {
            return false;
        }
        let Some(tag) = decode_hex_32(mac_hex) else {
            return false;
        };
        let key = hmac::Key::new(hmac::HMAC_SHA256, &self.secret);
        let mut input = [0u8; 19];
        input[..11].copy_from_slice(b"turn-nonce:");
        input[11..].copy_from_slice(&issued_at.to_be_bytes());
        hmac::verify(&key, &input, &tag).is_ok()
    }

    /// RFC 8656 §18 SSRF check for peer relay targets.
    pub fn is_peer_ip_allowed(&self, peer_ip: IpAddr) -> bool {
        let ip = canonical_ip(peer_ip);
        if ip.is_unspecified() || ip.is_multicast() {
            return false;
        }
        if let IpAddr::V4(v4) = ip {
            if v4.is_broadcast() {
                return false;
            }
        }
        if self.allow_private_peers {
            return true;
        }
        if self.public_relay_ip == Some(ip) {
            return true;
        }
        match ip {
            IpAddr::V4(v4) => {
                let octets = v4.octets();
                let is_cgnat = octets[0] == 100 && (octets[1] & 0xC0) == 64;
                let is_this_net = octets[0] == 0;
                let is_reserved = octets[0] >= 240;
                !(v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || is_cgnat
                    || is_this_net
                    || is_reserved)
            }
            IpAddr::V6(v6) => {
                !(v6.is_loopback() || v6.is_unicast_link_local() || v6.is_unique_local())
            }
        }
    }

    fn try_acquire_allocation(
        self: &Arc<Self>,
        session_id: Uuid,
    ) -> Result<AllocationGuard, ErrorCode> {
        let permit = self
            .global_allocations
            .clone()
            .try_acquire_owned()
            .map_err(|_| CODE_INSUFFICIENT_CAPACITY)?;
        let mut sessions = self.session_allocations.lock().unwrap();
        let count = sessions.entry(session_id).or_insert(0);
        if *count >= MAX_SESSION_ALLOCATIONS {
            return Err(CODE_ALLOC_QUOTA_REACHED);
        }
        *count += 1;
        Ok(AllocationGuard {
            service: Arc::clone(self),
            session_id,
            _global_permit: permit,
        })
    }

    fn release_session_allocation(&self, session_id: Uuid) {
        let mut sessions = self.session_allocations.lock().unwrap();
        if let Some(count) = sessions.get_mut(&session_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                sessions.remove(&session_id);
            }
        }
    }
}

struct AllocationGuard {
    service: Arc<TurnService>,
    session_id: Uuid,
    _global_permit: OwnedSemaphorePermit,
}

impl Drop for AllocationGuard {
    fn drop(&mut self) {
        self.service.release_session_allocation(self.session_id);
    }
}

struct AuthContext {
    username: String,
    session_id: Uuid,
    key: Vec<u8>,
}

enum AuthError {
    BadRequest,
    Unauthorized,
    StaleNonce,
}

struct ChannelBinding {
    peer: SocketAddr,
    expires_at: Instant,
}

struct Allocation {
    _guard: AllocationGuard,
    username: String,
    key: Vec<u8>,
    udp: UdpSocket,
    is_ipv4: bool,
    expires_at: Instant,
    permissions: HashMap<IpAddr, Instant>,
    channels: HashMap<u16, ChannelBinding>,
    peer_to_channel: HashMap<SocketAddr, u16>,
}

impl Allocation {
    fn prune(&mut self, now: Instant) {
        self.permissions.retain(|_, exp| *exp > now);
        self.channels.retain(|&channel, binding| {
            let keep = binding.expires_at > now;
            if !keep && self.peer_to_channel.get(&binding.peer) == Some(&channel) {
                self.peer_to_channel.remove(&binding.peer);
            }
            keep
        });
    }

    fn is_permitted(&self, ip: IpAddr, now: Instant) -> bool {
        self.permissions
            .get(&canonical_ip(ip))
            .is_some_and(|exp| *exp > now)
    }

    fn channel_for_peer(&self, peer: SocketAddr, now: Instant) -> Option<u16> {
        let channel = *self.peer_to_channel.get(&peer)?;
        self.channels
            .get(&channel)
            .filter(|binding| binding.expires_at > now && binding.peer == peer)
            .map(|_| channel)
    }

    fn peer_for_channel(&self, channel: u16, now: Instant) -> Option<SocketAddr> {
        self.channels
            .get(&channel)
            .filter(|binding| binding.expires_at > now)
            .map(|binding| binding.peer)
    }
}

/// Serves one TLS client stream carrying framed STUN/TURN and ChannelData messages.
pub async fn serve_tls_client<S>(
    stream: S,
    peer_addr: SocketAddr,
    local_addr: SocketAddr,
    service: Arc<TurnService>,
    mut shutdown: watch::Receiver<bool>,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let peer_addr = SocketAddr::new(canonical_ip(peer_addr.ip()), peer_addr.port());
    let local_addr = SocketAddr::new(canonical_ip(local_addr.ip()), local_addr.port());
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(OUTBOUND_QUEUE_FRAMES);

    let mut writer_shutdown = shutdown.clone();
    let write_loop = async move {
        while let Some(frame) = out_rx.recv().await {
            let written = tokio::select! {
                biased;
                _ = writer_shutdown.wait_for(|closed| *closed) => false,
                res = tokio::time::timeout(Duration::from_secs(5), writer.write_all(&frame)) => {
                    matches!(res, Ok(Ok(())))
                }
            };
            if !written {
                break;
            }
            if out_rx.is_empty() {
                let flushed = tokio::select! {
                    biased;
                    _ = writer_shutdown.wait_for(|closed| *closed) => false,
                    res = tokio::time::timeout(Duration::from_secs(5), writer.flush()) => {
                        matches!(res, Ok(Ok(())))
                    }
                };
                if !flushed {
                    break;
                }
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), writer.shutdown()).await;
    };

    let read_and_relay = async move {
        let mut decoder = TurnStreamDecoder::new();
        let mut tls_buf = [0u8; 8192];
        let mut udp_buf = [0u8; 65535];
        let mut allocation: Option<Allocation> = None;

        loop {
            if *shutdown.borrow() {
                break;
            }

            let expiry_deadline = allocation.as_ref().map(|alloc| alloc.expires_at);
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        break;
                    }
                }
                _ = out_tx.closed() => {
                    break;
                }
                read = reader.read(&mut tls_buf) => {
                    let n = match read {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    decoder.extend_from_slice(&tls_buf[..n]);
                    let mut stream_ok = true;
                    loop {
                        match decoder.next_message() {
                            Ok(Some(frame)) => {
                                if !handle_client_frame(
                                    &frame,
                                    peer_addr,
                                    local_addr,
                                    &service,
                                    &mut allocation,
                                    &out_tx,
                                ).await {
                                    stream_ok = false;
                                    break;
                                }
                            }
                            Ok(None) => break,
                            Err(_) => {
                                stream_ok = false;
                                break;
                            }
                        }
                    }
                    if !stream_ok || decoder.buffered_len() > MAX_STREAM_BUFFER_BYTES {
                        break;
                    }
                }
                udp_result = async {
                    match allocation.as_ref() {
                        Some(alloc) => alloc.udp.recv_from(&mut udp_buf).await,
                        None => std::future::pending().await,
                    }
                } => {
                    match udp_result {
                        Ok((len, raw_peer)) => {
                            if let Some(alloc) = allocation.as_ref() {
                                let now = Instant::now();
                                let peer = SocketAddr::new(canonical_ip(raw_peer.ip()), raw_peer.port());
                                if alloc.is_permitted(peer.ip(), now) && out_tx.capacity() > CONTROL_RESERVE_SLOTS {
                                    let frame = if let Some(channel) = alloc.channel_for_peer(peer, now) {
                                        Some(encode_channel_data(channel, &udp_buf[..len]))
                                    } else {
                                        build_data_indication(peer, &udp_buf[..len]).ok()
                                    };
                                    if let Some(frame) = frame {
                                        let _ = out_tx.try_send(frame);
                                    }
                                }
                            }
                        }
                        // Windows reports prior UDP peer ICMP unreachable errors on the next recv.
                        Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => continue,
                        Err(_) => {
                            allocation = None;
                        }
                    }
                }
                _ = async {
                    match expiry_deadline {
                        Some(deadline) => tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await,
                        None => std::future::pending().await,
                    }
                } => {
                    if allocation.as_ref().is_some_and(|alloc| Instant::now() >= alloc.expires_at) {
                        allocation = None;
                    }
                }
            }
        }
        drop(allocation);
        drop(out_tx);
    };

    tokio::join!(read_and_relay, write_loop);
}

async fn handle_client_frame(
    frame: &[u8],
    peer_addr: SocketAddr,
    local_addr: SocketAddr,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
    out_tx: &mpsc::Sender<Vec<u8>>,
) -> bool {
    if frame.len() < 4 {
        return false;
    }
    match frame[0] >> 6 {
        0b01 => {
            handle_channel_data(frame, allocation).await;
            true
        }
        0b00 => {
            let mut request = Message::new();
            if request.unmarshal_binary(frame).is_err() {
                return true;
            }
            if request.attributes.get(ATTR_FINGERPRINT).1 && FINGERPRINT.check(&request).is_err() {
                return true;
            }
            handle_stun_message(request, peer_addr, local_addr, service, allocation, out_tx).await
        }
        _ => false,
    }
}

async fn handle_channel_data(frame: &[u8], allocation: &mut Option<Allocation>) {
    let now = Instant::now();
    if allocation.as_ref().is_some_and(|alloc| now >= alloc.expires_at) {
        *allocation = None;
        return;
    }
    let Some(alloc) = allocation.as_ref() else {
        return;
    };
    let channel = u16::from_be_bytes([frame[0], frame[1]]);
    if !(MIN_CHANNEL_NUMBER..=MAX_CHANNEL_NUMBER).contains(&channel) {
        return;
    }
    let payload_len = u16::from_be_bytes([frame[2], frame[3]]) as usize;
    if 4 + payload_len > frame.len() {
        return;
    }
    let Some(peer) = alloc.peer_for_channel(channel, now) else {
        return;
    };
    let _ = alloc.udp.send_to(&frame[4..4 + payload_len], peer).await;
}

async fn handle_stun_message(
    mut request: Message,
    peer_addr: SocketAddr,
    local_addr: SocketAddr,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
    out_tx: &mpsc::Sender<Vec<u8>>,
) -> bool {
    if request.typ == BINDING_REQUEST {
        if let Ok(reply) = build_binding_success(request.transaction_id, peer_addr) {
            return send_control(out_tx, reply).await;
        }
        return true;
    }

    if request.typ == MessageType::new(METHOD_SEND, CLASS_INDICATION) {
        handle_send_indication(&request, allocation).await;
        return true;
    }

    if request.typ.class != CLASS_REQUEST {
        return true;
    }

    let method = request.typ.method;
    if !matches!(
        method,
        METHOD_ALLOCATE | METHOD_REFRESH | METHOD_CREATE_PERMISSION | METHOD_CHANNEL_BIND
    ) {
        return true;
    }

    let auth = match authenticate_request(&mut request, service) {
        Ok(auth) => auth,
        Err(AuthError::Unauthorized) => {
            if let Ok(reply) = build_auth_challenge(request.transaction_id, method, CODE_UNAUTHORIZED, service) {
                return send_control(out_tx, reply).await;
            }
            return true;
        }
        Err(AuthError::StaleNonce) => {
            if let Ok(reply) = build_auth_challenge(request.transaction_id, method, CODE_STALE_NONCE, service) {
                return send_control(out_tx, reply).await;
            }
            return true;
        }
        Err(AuthError::BadRequest) => {
            if let Ok(reply) = build_error_response(request.transaction_id, method, CODE_BAD_REQUEST, None, service) {
                return send_control(out_tx, reply).await;
            }
            return true;
        }
    };

    if allocation
        .as_ref()
        .is_some_and(|alloc| Instant::now() >= alloc.expires_at)
    {
        *allocation = None;
    }

    let response = match method {
        METHOD_ALLOCATE => {
            handle_allocate(&request, auth, peer_addr, local_addr, service, allocation).await
        }
        METHOD_REFRESH => handle_refresh(&request, &auth, service, allocation),
        METHOD_CREATE_PERMISSION => handle_create_permission(&request, &auth, service, allocation),
        METHOD_CHANNEL_BIND => handle_channel_bind(&request, &auth, service, allocation),
        _ => return true,
    };

    match response {
        Ok(bytes) => send_control(out_tx, bytes).await,
        Err(_) => true,
    }
}

async fn handle_send_indication(request: &Message, allocation: &mut Option<Allocation>) {
    let now = Instant::now();
    if allocation.as_ref().is_some_and(|alloc| now >= alloc.expires_at) {
        *allocation = None;
        return;
    }
    let Some(alloc) = allocation.as_ref() else {
        return;
    };
    let mut peer = PeerAddress::default();
    if peer.get_from(request).is_err() {
        return;
    }
    let peer_ip = canonical_ip(peer.ip);
    if peer_ip.is_ipv4() != alloc.is_ipv4 {
        return;
    }
    if !alloc.is_permitted(peer_ip, now) {
        return;
    }
    let mut data = Data::default();
    if data.get_from(request).is_err() {
        return;
    }
    let _ = alloc
        .udp
        .send_to(&data.0, SocketAddr::new(peer_ip, peer.port))
        .await;
}

async fn handle_allocate(
    request: &Message,
    auth: AuthContext,
    peer_addr: SocketAddr,
    local_addr: SocketAddr,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
) -> anyhow::Result<Vec<u8>> {
    if allocation.is_some() {
        return build_error_response(
            request.transaction_id,
            METHOD_ALLOCATE,
            CODE_ALLOC_MISMATCH,
            Some(&auth.key),
            service,
        );
    }

    if request.attributes.get(ATTR_RESERVATION_TOKEN).1 {
        return build_error_response(
            request.transaction_id,
            METHOD_ALLOCATE,
            CODE_INSUFFICIENT_CAPACITY,
            Some(&auth.key),
            service,
        );
    }

    if !request.attributes.get(ATTR_REQUESTED_TRANSPORT).1 {
        return build_error_response(
            request.transaction_id,
            METHOD_ALLOCATE,
            CODE_BAD_REQUEST,
            Some(&auth.key),
            service,
        );
    }
    let mut transport = RequestedTransport::default();
    if transport.get_from(request).is_err() {
        return build_error_response(
            request.transaction_id,
            METHOD_ALLOCATE,
            CODE_BAD_REQUEST,
            Some(&auth.key),
            service,
        );
    }
    if transport.protocol != PROTO_UDP {
        return build_error_response(
            request.transaction_id,
            METHOD_ALLOCATE,
            CODE_UNSUPPORTED_TRANS_PROTO,
            Some(&auth.key),
            service,
        );
    }

    let want_ipv4 = if request.attributes.get(ATTR_REQUESTED_ADDRESS_FAMILY).1 {
        let mut family = RequestedAddressFamily::default();
        if family.get_from(request).is_err() {
            return build_error_response(
                request.transaction_id,
                METHOD_ALLOCATE,
                CODE_ADDR_FAMILY_NOT_SUPPORTED,
                Some(&auth.key),
                service,
            );
        }
        match family {
            REQUESTED_FAMILY_IPV4 => true,
            REQUESTED_FAMILY_IPV6 => false,
            _ => {
                return build_error_response(
                    request.transaction_id,
                    METHOD_ALLOCATE,
                    CODE_ADDR_FAMILY_NOT_SUPPORTED,
                    Some(&auth.key),
                    service,
                );
            }
        }
    } else {
        true
    };

    let (bind_addr, advertised_ip) = match resolve_relay_bind(service, local_addr, want_ipv4) {
        Ok(pair) => pair,
        Err(code) => {
            return build_error_response(
                request.transaction_id,
                METHOD_ALLOCATE,
                code,
                Some(&auth.key),
                service,
            );
        }
    };

    let lifetime_secs = parse_requested_lifetime(request, true).unwrap_or(MAX_ALLOCATION_LIFETIME_SECS);
    let guard = match service.try_acquire_allocation(auth.session_id) {
        Ok(guard) => guard,
        Err(code) => {
            return build_error_response(
                request.transaction_id,
                METHOD_ALLOCATE,
                code,
                Some(&auth.key),
                service,
            );
        }
    };

    let udp = match UdpSocket::bind(bind_addr).await {
        Ok(socket) => socket,
        Err(_) => {
            return build_error_response(
                request.transaction_id,
                METHOD_ALLOCATE,
                CODE_SERVER_ERROR,
                Some(&auth.key),
                service,
            );
        }
    };
    let udp_port = udp.local_addr()?.port();
    let relayed = SocketAddr::new(advertised_ip, udp_port);

    let mut response = Message::new();
    response.build(&[
        Box::new(request.transaction_id),
        Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)),
        Box::new(RelayedAddress {
            ip: relayed.ip(),
            port: relayed.port(),
        }),
        Box::new(Lifetime(Duration::from_secs(lifetime_secs))),
        Box::new(XorMappedAddress {
            ip: peer_addr.ip(),
            port: peer_addr.port(),
        }),
    ])?;
    sign_and_fingerprint(&mut response, &auth.key, service)?;

    *allocation = Some(Allocation {
        _guard: guard,
        username: auth.username,
        key: auth.key,
        udp,
        is_ipv4: want_ipv4,
        expires_at: Instant::now() + Duration::from_secs(lifetime_secs),
        permissions: HashMap::new(),
        channels: HashMap::new(),
        peer_to_channel: HashMap::new(),
    });

    Ok(response.raw)
}

fn handle_refresh(
    request: &Message,
    auth: &AuthContext,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
) -> anyhow::Result<Vec<u8>> {
    let Some(alloc) = allocation.as_mut() else {
        return build_error_response(
            request.transaction_id,
            METHOD_REFRESH,
            CODE_ALLOC_MISMATCH,
            Some(&auth.key),
            service,
        );
    };
    if alloc.username != auth.username {
        return build_error_response(
            request.transaction_id,
            METHOD_REFRESH,
            CODE_WRONG_CREDENTIALS,
            Some(&auth.key),
            service,
        );
    }

    let lifetime_secs = match parse_requested_lifetime(request, false) {
        Ok(secs) => secs,
        Err(()) => {
            return build_error_response(
                request.transaction_id,
                METHOD_REFRESH,
                CODE_BAD_REQUEST,
                Some(&alloc.key),
                service,
            );
        }
    };

    let response_key = alloc.key.clone();
    if lifetime_secs == 0 {
        *allocation = None;
    } else {
        alloc.expires_at = Instant::now() + Duration::from_secs(lifetime_secs);
    }

    let mut response = Message::new();
    response.build(&[
        Box::new(request.transaction_id),
        Box::new(MessageType::new(METHOD_REFRESH, CLASS_SUCCESS_RESPONSE)),
        Box::new(Lifetime(Duration::from_secs(lifetime_secs))),
    ])?;
    sign_and_fingerprint(&mut response, &response_key, service)?;
    Ok(response.raw)
}

fn handle_create_permission(
    request: &Message,
    auth: &AuthContext,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
) -> anyhow::Result<Vec<u8>> {
    let Some(alloc) = allocation.as_mut() else {
        return build_error_response(
            request.transaction_id,
            METHOD_CREATE_PERMISSION,
            CODE_ALLOC_MISMATCH,
            Some(&auth.key),
            service,
        );
    };
    if alloc.username != auth.username {
        return build_error_response(
            request.transaction_id,
            METHOD_CREATE_PERMISSION,
            CODE_WRONG_CREDENTIALS,
            Some(&auth.key),
            service,
        );
    }

    let peers = match extract_all_xor_peer_addresses(request) {
        Ok(peers) if !peers.is_empty() => peers,
        _ => {
            return build_error_response(
                request.transaction_id,
                METHOD_CREATE_PERMISSION,
                CODE_BAD_REQUEST,
                Some(&alloc.key),
                service,
            );
        }
    };

    // Validate every peer atomically before installing any permission.
    for peer in &peers {
        let ip = canonical_ip(peer.ip());
        if !service.is_peer_ip_allowed(ip) {
            return build_error_response(
                request.transaction_id,
                METHOD_CREATE_PERMISSION,
                CODE_FORBIDDEN,
                Some(&alloc.key),
                service,
            );
        }
        if ip.is_ipv4() != alloc.is_ipv4 {
            return build_error_response(
                request.transaction_id,
                METHOD_CREATE_PERMISSION,
                CODE_PEER_ADDR_FAMILY_MISMATCH,
                Some(&alloc.key),
                service,
            );
        }
    }

    let now = Instant::now();
    alloc.prune(now);
    let expires_at = now + PERMISSION_LIFETIME;
    for peer in peers {
        let ip = canonical_ip(peer.ip());
        if !alloc.permissions.contains_key(&ip)
            && alloc.permissions.len() >= MAX_PERMISSIONS_PER_ALLOCATION
        {
            return build_error_response(
                request.transaction_id,
                METHOD_CREATE_PERMISSION,
                CODE_INSUFFICIENT_CAPACITY,
                Some(&alloc.key),
                service,
            );
        }
        alloc.permissions.insert(ip, expires_at);
    }

    let mut response = Message::new();
    response.build(&[
        Box::new(request.transaction_id),
        Box::new(MessageType::new(
            METHOD_CREATE_PERMISSION,
            CLASS_SUCCESS_RESPONSE,
        )),
    ])?;
    sign_and_fingerprint(&mut response, &alloc.key, service)?;
    Ok(response.raw)
}

fn handle_channel_bind(
    request: &Message,
    auth: &AuthContext,
    service: &Arc<TurnService>,
    allocation: &mut Option<Allocation>,
) -> anyhow::Result<Vec<u8>> {
    let Some(alloc) = allocation.as_mut() else {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_ALLOC_MISMATCH,
            Some(&auth.key),
            service,
        );
    };
    if alloc.username != auth.username {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_WRONG_CREDENTIALS,
            Some(&auth.key),
            service,
        );
    }

    if !request.attributes.get(ATTR_CHANNEL_NUMBER).1
        || !request.attributes.get(ATTR_XOR_PEER_ADDRESS).1
    {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_BAD_REQUEST,
            Some(&alloc.key),
            service,
        );
    }
    let mut channel_attr = ChannelNumber::default();
    let mut peer_attr = PeerAddress::default();
    if channel_attr.get_from(request).is_err() || peer_attr.get_from(request).is_err() {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_BAD_REQUEST,
            Some(&alloc.key),
            service,
        );
    }

    let channel = channel_attr.0;
    if !(MIN_CHANNEL_NUMBER..=MAX_CHANNEL_NUMBER).contains(&channel) {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_BAD_REQUEST,
            Some(&alloc.key),
            service,
        );
    }

    let peer_ip = canonical_ip(peer_attr.ip);
    if !service.is_peer_ip_allowed(peer_ip) {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_FORBIDDEN,
            Some(&alloc.key),
            service,
        );
    }
    if peer_ip.is_ipv4() != alloc.is_ipv4 {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_PEER_ADDR_FAMILY_MISMATCH,
            Some(&alloc.key),
            service,
        );
    }

    let peer = SocketAddr::new(peer_ip, peer_attr.port);
    let now = Instant::now();
    alloc.prune(now);

    if let Some(existing) = alloc.channels.get(&channel) {
        if existing.peer != peer {
            return build_error_response(
                request.transaction_id,
                METHOD_CHANNEL_BIND,
                CODE_BAD_REQUEST,
                Some(&alloc.key),
                service,
            );
        }
    }
    if let Some(&existing_channel) = alloc.peer_to_channel.get(&peer) {
        if existing_channel != channel {
            return build_error_response(
                request.transaction_id,
                METHOD_CHANNEL_BIND,
                CODE_BAD_REQUEST,
                Some(&alloc.key),
                service,
            );
        }
    }

    if !alloc.channels.contains_key(&channel) && alloc.channels.len() >= MAX_CHANNELS_PER_ALLOCATION {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_INSUFFICIENT_CAPACITY,
            Some(&alloc.key),
            service,
        );
    }
    if !alloc.permissions.contains_key(&peer_ip)
        && alloc.permissions.len() >= MAX_PERMISSIONS_PER_ALLOCATION
    {
        return build_error_response(
            request.transaction_id,
            METHOD_CHANNEL_BIND,
            CODE_INSUFFICIENT_CAPACITY,
            Some(&alloc.key),
            service,
        );
    }

    alloc.channels.insert(
        channel,
        ChannelBinding {
            peer,
            expires_at: now + CHANNEL_LIFETIME,
        },
    );
    alloc.peer_to_channel.insert(peer, channel);
    // RFC 5766 §11.2: ChannelBind implicitly creates or refreshes a permission.
    alloc.permissions.insert(peer_ip, now + PERMISSION_LIFETIME);

    let mut response = Message::new();
    response.build(&[
        Box::new(request.transaction_id),
        Box::new(MessageType::new(
            METHOD_CHANNEL_BIND,
            CLASS_SUCCESS_RESPONSE,
        )),
    ])?;
    sign_and_fingerprint(&mut response, &alloc.key, service)?;
    Ok(response.raw)
}

fn authenticate_request(request: &mut Message, service: &TurnService) -> Result<AuthContext, AuthError> {
    let Ok(mi) = request.get(ATTR_MESSAGE_INTEGRITY) else {
        return Err(AuthError::Unauthorized);
    };
    if mi.len() != MESSAGE_INTEGRITY_VALUE_LEN
        || request.raw.len() < MESSAGE_HEADER_SIZE + 4 + MESSAGE_INTEGRITY_VALUE_LEN
    {
        return Err(AuthError::Unauthorized);
    }

    let Ok(username_attr) = TextAttribute::get_from_as(request, ATTR_USERNAME) else {
        return Err(AuthError::BadRequest);
    };
    let Ok(realm_attr) = TextAttribute::get_from_as(request, ATTR_REALM) else {
        return Err(AuthError::BadRequest);
    };
    let Ok(nonce_attr) = TextAttribute::get_from_as(request, ATTR_NONCE) else {
        return Err(AuthError::BadRequest);
    };

    if realm_attr.text != REALM {
        return Err(AuthError::Unauthorized);
    }
    if !service.validate_nonce(&nonce_attr.text) {
        return Err(AuthError::StaleNonce);
    }

    let Some((expiry_str, session_str)) = username_attr.text.split_once(':') else {
        return Err(AuthError::Unauthorized);
    };
    let Ok(expiry) = expiry_str.parse::<u64>() else {
        return Err(AuthError::Unauthorized);
    };
    let Ok(session_id) = Uuid::parse_str(session_str) else {
        return Err(AuthError::Unauthorized);
    };
    if expiry <= unix_now_secs() {
        return Err(AuthError::Unauthorized);
    }

    let credential = service.compute_credential(&username_attr.text);
    let key = MessageIntegrity::long_term_integrity_key(
        username_attr.text.clone(),
        REALM.to_owned(),
        credential,
        service.crypto.crypto(),
    )
    .map_err(|_| AuthError::Unauthorized)?;

    MessageIntegrity::check(request, &key, service.crypto.crypto())
        .map_err(|_| AuthError::Unauthorized)?;

    Ok(AuthContext {
        username: username_attr.text,
        session_id,
        key,
    })
}

fn resolve_relay_bind(
    service: &TurnService,
    local_addr: SocketAddr,
    want_ipv4: bool,
) -> Result<(SocketAddr, IpAddr), ErrorCode> {
    if let Some(public_ip) = service.public_relay_ip {
        if public_ip.is_ipv4() != want_ipv4 {
            return Err(CODE_ADDR_FAMILY_NOT_SUPPORTED);
        }
        let bind_ip = if public_ip.is_loopback() {
            public_ip
        } else if want_ipv4 {
            IpAddr::V4(Ipv4Addr::UNSPECIFIED)
        } else {
            IpAddr::V6(Ipv6Addr::UNSPECIFIED)
        };
        return Ok((SocketAddr::new(bind_ip, 0), public_ip));
    }

    let local_ip = canonical_ip(local_addr.ip());
    if want_ipv4 {
        let advertised = match local_ip {
            IpAddr::V4(v4) if !v4.is_unspecified() => IpAddr::V4(v4),
            _ => IpAddr::V4(Ipv4Addr::LOCALHOST),
        };
        let bind_ip = if advertised.is_loopback() {
            advertised
        } else {
            IpAddr::V4(Ipv4Addr::UNSPECIFIED)
        };
        Ok((SocketAddr::new(bind_ip, 0), advertised))
    } else {
        let advertised = match local_ip {
            IpAddr::V6(v6) if !v6.is_unspecified() => IpAddr::V6(v6),
            _ => IpAddr::V6(Ipv6Addr::LOCALHOST),
        };
        let bind_ip = if advertised.is_loopback() {
            advertised
        } else {
            IpAddr::V6(Ipv6Addr::UNSPECIFIED)
        };
        Ok((SocketAddr::new(bind_ip, 0), advertised))
    }
}

fn parse_requested_lifetime(request: &Message, default_on_zero: bool) -> Result<u64, ()> {
    if !request.attributes.get(ATTR_LIFETIME).1 {
        return Ok(DEFAULT_LIFETIME.as_secs().min(MAX_ALLOCATION_LIFETIME_SECS));
    }
    let mut lifetime = Lifetime::default();
    lifetime.get_from(request).map_err(|_| ())?;
    let secs = lifetime.0.as_secs().min(MAX_ALLOCATION_LIFETIME_SECS);
    if secs == 0 && default_on_zero {
        Ok(DEFAULT_LIFETIME.as_secs().min(MAX_ALLOCATION_LIFETIME_SECS))
    } else {
        Ok(secs)
    }
}

fn extract_all_xor_peer_addresses(request: &Message) -> Result<Vec<SocketAddr>, ()> {
    let mut xor_value = [0u8; 4 + TRANSACTION_ID_SIZE];
    xor_value[0..4].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
    xor_value[4..].copy_from_slice(&request.transaction_id.0);

    let mut peers = Vec::new();
    for attr in &request.attributes.0 {
        if attr.typ != ATTR_XOR_PEER_ADDRESS {
            continue;
        }
        let v = &attr.value;
        if v.len() <= 4 {
            return Err(());
        }
        let family = u16::from_be_bytes([v[0], v[1]]);
        let port = u16::from_be_bytes([v[2], v[3]]) ^ (MAGIC_COOKIE >> 16) as u16;
        let ip = match family {
            STUN_FAMILY_IPV4 if v.len() == 4 + IPV4_LEN => {
                let mut ip = [0u8; IPV4_LEN];
                xor_bytes(&mut ip, &v[4..], &xor_value);
                IpAddr::V4(Ipv4Addr::from(ip))
            }
            STUN_FAMILY_IPV6 if v.len() == 4 + IPV6_LEN => {
                let mut ip = [0u8; IPV6_LEN];
                xor_bytes(&mut ip, &v[4..], &xor_value);
                IpAddr::V6(Ipv6Addr::from(ip))
            }
            _ => return Err(()),
        };
        peers.push(SocketAddr::new(ip, port));
    }
    Ok(peers)
}

fn build_binding_success(tx_id: TransactionId, peer: SocketAddr) -> anyhow::Result<Vec<u8>> {
    let mut response = Message::new();
    response.build(&[
        Box::new(tx_id),
        Box::new(BINDING_SUCCESS),
        Box::new(XorMappedAddress {
            ip: peer.ip(),
            port: peer.port(),
        }),
        Box::new(FINGERPRINT),
    ])?;
    Ok(response.raw)
}

fn build_auth_challenge(
    tx_id: TransactionId,
    method: rtc_stun::message::Method,
    code: ErrorCode,
    service: &TurnService,
) -> anyhow::Result<Vec<u8>> {
    let mut response = Message::new();
    response.build(&[
        Box::new(tx_id),
        Box::new(MessageType::new(method, CLASS_ERROR_RESPONSE)),
        Box::new(code),
        Box::new(TextAttribute::new(ATTR_REALM, REALM.to_owned())),
        Box::new(TextAttribute::new(ATTR_NONCE, service.issue_nonce())),
        Box::new(FINGERPRINT),
    ])?;
    Ok(response.raw)
}

fn build_error_response(
    tx_id: TransactionId,
    method: rtc_stun::message::Method,
    code: ErrorCode,
    key: Option<&[u8]>,
    service: &TurnService,
) -> anyhow::Result<Vec<u8>> {
    let mut response = Message::new();
    response.build(&[
        Box::new(tx_id),
        Box::new(MessageType::new(method, CLASS_ERROR_RESPONSE)),
        Box::new(code),
    ])?;
    if let Some(key) = key {
        sign_and_fingerprint(&mut response, key, service)?;
    } else {
        FINGERPRINT.add_to(&mut response)?;
    }
    Ok(response.raw)
}

fn sign_and_fingerprint(
    message: &mut Message,
    key: &[u8],
    service: &TurnService,
) -> anyhow::Result<()> {
    MessageIntegrity::new_raw_integrity_with_provider(key.to_vec(), service.crypto.crypto())
        .add_to(message)?;
    FINGERPRINT.add_to(message)?;
    Ok(())
}

fn build_data_indication(peer: SocketAddr, payload: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut indication = Message::new();
    indication.build(&[
        Box::new(TransactionId::new()),
        Box::new(MessageType::new(METHOD_DATA, CLASS_INDICATION)),
        Box::new(PeerAddress {
            ip: peer.ip(),
            port: peer.port(),
        }),
        Box::new(Data(payload.to_vec())),
    ])?;
    Ok(indication.raw)
}

/// Encodes an RFC 5766 §11.5 / RFC 8656 §12.5 ChannelData frame padded to a
/// 4-byte multiple for TCP/TLS framing.
pub(crate) fn encode_channel_data(channel: u16, payload: &[u8]) -> Vec<u8> {
    let total = (4 + payload.len()).next_multiple_of(4);
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&channel.to_be_bytes());
    out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    out.extend_from_slice(payload);
    out.resize(total, 0);
    out
}

async fn send_control(out_tx: &mpsc::Sender<Vec<u8>>, frame: Vec<u8>) -> bool {
    out_tx.send(frame).await.is_ok()
}

fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in bytes.chunks_exact(2).enumerate() {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tls_mux;
    use axum::{extract::ConnectInfo, routing::get, Router};
    use rtc_stun::error_code::ErrorCodeAttribute;
    use rustls::{pki_types::ServerName, ClientConfig, RootCertStore, ServerConfig};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        sync::oneshot,
    };
    use tokio_rustls::TlsConnector;

    fn test_tls_configs() -> (Arc<ServerConfig>, Arc<ClientConfig>, Arc<ClientConfig>) {
        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let cert_der = cert.der().clone();
        let key_der = rustls::pki_types::PrivateKeyDer::try_from(signing_key.serialize_der()).unwrap();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let server_cfg = ServerConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der)
            .unwrap();

        let mut roots = RootCertStore::empty();
        roots.add(cert_der).unwrap();
        let roots = Arc::new(roots);

        // Client 1: ALPN = None (simulating Chrome/Firefox/Safari connecting to turns:host:443?transport=tcp)
        let client_no_alpn = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots.clone())
            .with_no_client_auth();

        // Client 2: ALPN = "stun.turn" (RFC 7443 fast-path)
        let mut client_turn_alpn = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        client_turn_alpn.alpn_protocols = vec![b"stun.turn".to_vec()];

        (
            Arc::new(server_cfg),
            Arc::new(client_no_alpn),
            Arc::new(client_turn_alpn),
        )
    }

    async fn read_turn_frame<S: AsyncRead + Unpin>(
        stream: &mut S,
        decoder: &mut TurnStreamDecoder,
    ) -> Vec<u8> {
        let mut buf = [0u8; 4096];
        loop {
            if let Some(frame) = decoder.next_message().unwrap() {
                return frame;
            }
            let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
                .await
                .expect("timed out reading TURN frame")
                .expect("TLS read failed");
            assert!(n > 0, "unexpected EOF while waiting for TURN frame");
            decoder.extend_from_slice(&buf[..n]);
        }
    }

    fn decode_stun(bytes: &[u8]) -> Message {
        let mut msg = Message::new();
        msg.unmarshal_binary(bytes).expect("valid STUN message");
        msg
    }

    fn error_code(msg: &Message) -> u16 {
        let mut err = ErrorCodeAttribute::default();
        err.get_from(msg).expect("ERROR-CODE attribute");
        err.code.0
    }

    fn sign_client_message(
        msg: &mut Message,
        username: &str,
        realm: &str,
        nonce: &str,
        credential: &str,
        crypto: &dyn rtc_crypto::RTCCrypto,
    ) {
        TextAttribute::new(ATTR_USERNAME, username.to_owned())
            .add_to(msg)
            .unwrap();
        TextAttribute::new(ATTR_REALM, realm.to_owned())
            .add_to(msg)
            .unwrap();
        TextAttribute::new(ATTR_NONCE, nonce.to_owned())
            .add_to(msg)
            .unwrap();
        MessageIntegrity::new_long_term_integrity_with_provider(
            username.to_owned(),
            realm.to_owned(),
            credential.to_owned(),
            crypto,
        )
        .unwrap()
        .add_to(msg)
        .unwrap();
        FINGERPRINT.add_to(msg).unwrap();
    }

    async fn exercise_full_turn_flow(
        addr: SocketAddr,
        client_tls: Arc<ClientConfig>,
        expect_alpn: Option<&[u8]>,
        service: &TurnService,
        channel_num: u16,
    ) {
        let crypto = rtc_crypto::default_provider().unwrap();
        let tcp = TcpStream::connect(addr).await.unwrap();
        let server_name = ServerName::try_from(addr.ip()).unwrap();
        let mut tls = TlsConnector::from(client_tls)
            .connect(server_name, tcp)
            .await
            .unwrap();
        assert_eq!(tls.get_ref().1.alpn_protocol(), expect_alpn);

        let mut decoder = TurnStreamDecoder::new();

        // 0. STUN Binding request works on the same multiplexed TLS connection.
        let mut binding = Message::new();
        binding
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(BINDING_REQUEST),
                Box::new(FINGERPRINT),
            ])
            .unwrap();
        tls.write_all(&binding.raw).await.unwrap();
        tls.flush().await.unwrap();
        let binding_resp = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(binding_resp.typ, BINDING_SUCCESS);
        assert_eq!(binding_resp.transaction_id, binding.transaction_id);
        let mut mapped = XorMappedAddress::default();
        mapped.get_from(&binding_resp).unwrap();
        assert_eq!(mapped.ip, IpAddr::V4(Ipv4Addr::LOCALHOST));

        // 1. Unauthenticated ALLOCATE -> 401 Unauthorized with REALM + NONCE.
        let mut alloc1 = Message::new();
        alloc1
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
                Box::new(FINGERPRINT),
            ])
            .unwrap();
        tls.write_all(&alloc1.raw).await.unwrap();
        tls.flush().await.unwrap();
        let challenge = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            challenge.typ,
            MessageType::new(METHOD_ALLOCATE, CLASS_ERROR_RESPONSE)
        );
        assert_eq!(error_code(&challenge), CODE_UNAUTHORIZED.0);
        let realm = TextAttribute::get_from_as(&challenge, ATTR_REALM)
            .unwrap()
            .text;
        let nonce = TextAttribute::get_from_as(&challenge, ATTR_NONCE)
            .unwrap()
            .text;
        assert_eq!(realm, REALM);

        // 2. Authenticated ALLOCATE -> 200 OK with XOR-RELAYED-ADDRESS + LIFETIME + XOR-MAPPED-ADDRESS.
        let session_id = Uuid::new_v4();
        let (username, credential) = service.credentials_for(session_id);
        let mut alloc2 = Message::new();
        alloc2
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
            ])
            .unwrap();
        sign_client_message(&mut alloc2, &username, &realm, &nonce, &credential, crypto.crypto());
        tls.write_all(&alloc2.raw).await.unwrap();
        tls.flush().await.unwrap();
        let mut alloc_ok = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            alloc_ok.typ,
            MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)
        );
        FINGERPRINT.check(&alloc_ok).expect("valid FINGERPRINT on ALLOCATE response");
        let lt_key = MessageIntegrity::long_term_integrity_key(
            username.clone(),
            realm.clone(),
            credential.clone(),
            crypto.crypto(),
        )
        .unwrap();
        MessageIntegrity::check(&mut alloc_ok, &lt_key, crypto.crypto())
            .expect("valid MESSAGE-INTEGRITY on ALLOCATE response");
        let mut relayed = RelayedAddress::default();
        relayed.get_from(&alloc_ok).unwrap();
        let relayed_addr = SocketAddr::new(relayed.ip, relayed.port);
        let mut lifetime = Lifetime::default();
        lifetime.get_from(&alloc_ok).unwrap();
        assert_eq!(lifetime.0, Duration::from_secs(600));

        // Real loopback UDP peer socket.
        let peer_udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let peer_addr = peer_udp.local_addr().unwrap();

        // 3. CREATE-PERMISSION with batched XOR-PEER-ADDRESS attributes (Chrome style).
        let mut perm = Message::new();
        perm.build(&[
            Box::new(TransactionId::new()),
            Box::new(MessageType::new(METHOD_CREATE_PERMISSION, CLASS_REQUEST)),
            Box::new(PeerAddress {
                ip: peer_addr.ip(),
                port: 0,
            }),
            Box::new(PeerAddress {
                ip: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)),
                port: 0,
            }),
        ])
        .unwrap();
        sign_client_message(&mut perm, &username, &realm, &nonce, &credential, crypto.crypto());
        tls.write_all(&perm.raw).await.unwrap();
        tls.flush().await.unwrap();
        let mut perm_ok = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            perm_ok.typ,
            MessageType::new(METHOD_CREATE_PERMISSION, CLASS_SUCCESS_RESPONSE)
        );
        MessageIntegrity::check(&mut perm_ok, &lt_key, crypto.crypto()).unwrap();

        // 3b. SEND indication -> peer UDP -> DATA indication (before CHANNEL-BIND).
        let mut send_ind = Message::new();
        send_ind
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_SEND, CLASS_INDICATION)),
                Box::new(PeerAddress {
                    ip: peer_addr.ip(),
                    port: peer_addr.port(),
                }),
                Box::new(Data(b"via-send".to_vec())),
            ])
            .unwrap();
        tls.write_all(&send_ind.raw).await.unwrap();
        tls.flush().await.unwrap();
        let mut udp_rx = [0u8; 2048];
        let (n, from) = tokio::time::timeout(Duration::from_secs(5), peer_udp.recv_from(&mut udp_rx))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(from, relayed_addr);
        assert_eq!(&udp_rx[..n], b"via-send");

        peer_udp.send_to(b"via-data", relayed_addr).await.unwrap();
        let data_ind = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(data_ind.typ, MessageType::new(METHOD_DATA, CLASS_INDICATION));
        let mut data_peer = PeerAddress::default();
        data_peer.get_from(&data_ind).unwrap();
        assert_eq!(SocketAddr::new(data_peer.ip, data_peer.port), peer_addr);
        let mut data_body = Data::default();
        data_body.get_from(&data_ind).unwrap();
        assert_eq!(data_body.0, b"via-data");

        // 4. CHANNEL-BIND for our loopback UDP peer.
        let mut bind = Message::new();
        bind.build(&[
            Box::new(TransactionId::new()),
            Box::new(MessageType::new(METHOD_CHANNEL_BIND, CLASS_REQUEST)),
            Box::new(ChannelNumber(channel_num)),
            Box::new(PeerAddress {
                ip: peer_addr.ip(),
                port: peer_addr.port(),
            }),
        ])
        .unwrap();
        sign_client_message(&mut bind, &username, &realm, &nonce, &credential, crypto.crypto());
        tls.write_all(&bind.raw).await.unwrap();
        tls.flush().await.unwrap();
        let bind_ok = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            bind_ok.typ,
            MessageType::new(METHOD_CHANNEL_BIND, CLASS_SUCCESS_RESPONSE)
        );

        // 5. Bidirectional ChannelData with non-4-byte-aligned payload lengths to verify RFC 5766 §11.5 TCP/TLS padding!
        let c2p_payload = b"hello"; // 5 bytes -> 4 header + 5 payload + 3 zero padding = 12 bytes
        let c2p_frame = encode_channel_data(channel_num, c2p_payload);
        assert_eq!(c2p_frame.len(), 12);
        assert_eq!(&c2p_frame[9..12], &[0, 0, 0]);
        tls.write_all(&c2p_frame).await.unwrap();
        tls.flush().await.unwrap();

        let (n, from) = tokio::time::timeout(Duration::from_secs(5), peer_udp.recv_from(&mut udp_rx))
            .await
            .expect("peer UDP recv timed out")
            .unwrap();
        assert_eq!(from, relayed_addr);
        assert_eq!(&udp_rx[..n], c2p_payload);

        // Peer UDP -> Client TLS ChannelData (7 bytes -> 4 + 7 + 1 zero pad = 12 bytes)
        let p2c_payload = b"world!!";
        peer_udp.send_to(p2c_payload, relayed_addr).await.unwrap();
        let p2c_frame = read_turn_frame(&mut tls, &mut decoder).await;
        assert_eq!(p2c_frame.len() % 4, 0, "TCP/TLS ChannelData MUST be 4-byte padded");
        assert_eq!(p2c_frame.len(), 12);
        assert_eq!(u16::from_be_bytes([p2c_frame[0], p2c_frame[1]]), channel_num);
        assert_eq!(u16::from_be_bytes([p2c_frame[2], p2c_frame[3]]) as usize, p2c_payload.len());
        assert_eq!(&p2c_frame[4..4 + p2c_payload.len()], p2c_payload);
        assert_eq!(p2c_frame[11], 0);

        // 6. REFRESH(0) tears down the allocation cleanly.
        let mut refresh = Message::new();
        refresh
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_REFRESH, CLASS_REQUEST)),
                Box::new(Lifetime(Duration::ZERO)),
            ])
            .unwrap();
        sign_client_message(&mut refresh, &username, &realm, &nonce, &credential, crypto.crypto());
        tls.write_all(&refresh.raw).await.unwrap();
        tls.flush().await.unwrap();
        let refresh_ok = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            refresh_ok.typ,
            MessageType::new(METHOD_REFRESH, CLASS_SUCCESS_RESPONSE)
        );
        let mut zero_life = Lifetime::default();
        zero_life.get_from(&refresh_ok).unwrap();
        assert_eq!(zero_life.0, Duration::ZERO);
    }

    #[tokio::test]
    async fn tls_mux_serves_https_and_turn_over_tls_for_both_browser_and_alpn_clients() {
        let (server_cfg, client_no_alpn, client_turn_alpn) = test_tls_configs();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let turn = Arc::new(
            TurnService::new(
                format!("turns:127.0.0.1:{}?transport=tcp", addr.port()),
                Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
                true,
            )
            .unwrap(),
        );
        let app = Router::new().route(
            "/health",
            get(|ConnectInfo(peer): ConnectInfo<SocketAddr>| async move {
                format!("ok:{peer}")
            }),
        );
        let (stop_tx, stop_rx) = oneshot::channel();
        let server = tokio::spawn(tls_mux::serve(
            listener,
            server_cfg,
            app,
            Some(turn.clone()),
            async move {
                let _ = stop_rx.await;
            },
        ));

        // 1. HTTPS HTTP/1.1 client succeeds on the exact same port and receives ConnectInfo.
        {
            let tcp = TcpStream::connect(addr).await.unwrap();
            let mut tls = TlsConnector::from(client_no_alpn.clone())
                .connect(ServerName::try_from(addr.ip()).unwrap(), tcp)
                .await
                .unwrap();
            tls.write_all(
                b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
            tls.flush().await.unwrap();
            let mut reply = String::new();
            tokio::time::timeout(Duration::from_secs(5), tls.read_to_string(&mut reply))
                .await
                .unwrap()
                .unwrap();
            assert!(reply.starts_with("HTTP/1.1 200"), "unexpected reply: {reply}");
            assert!(reply.contains("ok:127.0.0.1:"), "missing ConnectInfo body: {reply}");
        }

        // 2. Raw TLS client with ALPN = None (simulating Stock Chrome/Firefox/Safari)
        exercise_full_turn_flow(addr, client_no_alpn, None, &turn, 0x4000).await;

        // 3. Raw TLS client with ALPN = "stun.turn" (RFC 7443 fast-path, high channel number 0x5001)
        exercise_full_turn_flow(addr, client_turn_alpn, Some(b"stun.turn"), &turn, 0x5001).await;

        stop_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn turn_enforces_ssrf_forbidden_and_rejects_expired_or_forged_credentials() {
        let (server_cfg, client_no_alpn, _) = test_tls_configs();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Public mode: allow_private_peers == false, no public_relay_ip exemption for 127.0.0.1.
        let turn = Arc::new(
            TurnService::new(
                format!("turns:127.0.0.1:{}?transport=tcp", addr.port()),
                None,
                false,
            )
            .unwrap(),
        );
        // Unit check of RFC 8656 §18 blocked ranges including CGNAT, ULA, link-local, IPv4-mapped loopback.
        for blocked in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "169.254.1.1",
            "224.0.0.1",
            "255.255.255.255",
            "0.0.0.0",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
        ] {
            assert!(
                !turn.is_peer_ip_allowed(blocked.parse().unwrap()),
                "expected SSRF block for {blocked}"
            );
        }
        assert!(turn.is_peer_ip_allowed("1.1.1.1".parse().unwrap()));
        assert!(turn.is_peer_ip_allowed("2606:4700:4700::1111".parse().unwrap()));

        let (stop_tx, stop_rx) = oneshot::channel();
        let server = tokio::spawn(tls_mux::serve(
            listener,
            server_cfg,
            Router::new(),
            Some(turn.clone()),
            async move {
                let _ = stop_rx.await;
            },
        ));

        let crypto = rtc_crypto::default_provider().unwrap();
        let tcp = TcpStream::connect(addr).await.unwrap();
        let mut tls = TlsConnector::from(client_no_alpn)
            .connect(ServerName::try_from(addr.ip()).unwrap(), tcp)
            .await
            .unwrap();
        let mut decoder = TurnStreamDecoder::new();

        // Fetch valid nonce from unauthenticated challenge.
        let mut probe = Message::new();
        probe
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
            ])
            .unwrap();
        tls.write_all(&probe.raw).await.unwrap();
        tls.flush().await.unwrap();
        let challenge = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(error_code(&challenge), CODE_UNAUTHORIZED.0);
        let nonce = TextAttribute::get_from_as(&challenge, ATTR_NONCE)
            .unwrap()
            .text;

        // 1. Expired username with otherwise valid server-signed credential -> 401 Unauthorized.
        let expired_user = format!("{}:{}", unix_now_secs().saturating_sub(60), Uuid::new_v4());
        let expired_cred = turn.compute_credential(&expired_user);
        let mut expired_alloc = Message::new();
        expired_alloc
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
            ])
            .unwrap();
        sign_client_message(
            &mut expired_alloc,
            &expired_user,
            REALM,
            &nonce,
            &expired_cred,
            crypto.crypto(),
        );
        tls.write_all(&expired_alloc.raw).await.unwrap();
        tls.flush().await.unwrap();
        let expired_resp = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(error_code(&expired_resp), CODE_UNAUTHORIZED.0);

        // 2. Valid username with forged credential -> 401 Unauthorized.
        let (valid_user, valid_cred) = turn.credentials_for(Uuid::new_v4());
        let mut forged_alloc = Message::new();
        forged_alloc
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
            ])
            .unwrap();
        sign_client_message(
            &mut forged_alloc,
            &valid_user,
            REALM,
            &nonce,
            "forged-secret-credential",
            crypto.crypto(),
        );
        tls.write_all(&forged_alloc.raw).await.unwrap();
        tls.flush().await.unwrap();
        let forged_resp = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(error_code(&forged_resp), CODE_UNAUTHORIZED.0);

        // 3. Valid ALLOCATE succeeds, then CreatePermission to 127.0.0.1 and 10.0.0.1 -> 403 Forbidden.
        let mut ok_alloc = Message::new();
        ok_alloc
            .build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)),
                Box::new(RequestedTransport {
                    protocol: PROTO_UDP,
                }),
            ])
            .unwrap();
        sign_client_message(
            &mut ok_alloc,
            &valid_user,
            REALM,
            &nonce,
            &valid_cred,
            crypto.crypto(),
        );
        tls.write_all(&ok_alloc.raw).await.unwrap();
        tls.flush().await.unwrap();
        let ok_resp = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
        assert_eq!(
            ok_resp.typ,
            MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)
        );

        for target in ["127.0.0.1", "10.0.0.1"] {
            let mut perm = Message::new();
            perm.build(&[
                Box::new(TransactionId::new()),
                Box::new(MessageType::new(METHOD_CREATE_PERMISSION, CLASS_REQUEST)),
                Box::new(PeerAddress {
                    ip: target.parse().unwrap(),
                    port: 9000,
                }),
            ])
            .unwrap();
            sign_client_message(
                &mut perm,
                &valid_user,
                REALM,
                &nonce,
                &valid_cred,
                crypto.crypto(),
            );
            tls.write_all(&perm.raw).await.unwrap();
            tls.flush().await.unwrap();
            let perm_resp = decode_stun(&read_turn_frame(&mut tls, &mut decoder).await);
            assert_eq!(
                perm_resp.typ,
                MessageType::new(METHOD_CREATE_PERMISSION, CLASS_ERROR_RESPONSE)
            );
            assert_eq!(
                error_code(&perm_resp),
                CODE_FORBIDDEN.0,
                "expected 403 Forbidden for {target}"
            );
        }

        stop_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    #[test]
    fn pem_loader_and_prefix_classifier_round_trip() {
        let rcgen::CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let cert_path = dir.path().join("cert.pem");
        let key_path = dir.path().join("key.pem");
        let cert_pem = format!(
            "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
            Base64::encode_string(cert.der().as_ref())
        );
        let key_pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            Base64::encode_string(&signing_key.serialize_der())
        );
        std::fs::write(&cert_path, cert_pem).unwrap();
        std::fs::write(&key_path, key_pem).unwrap();
        let config = tls_mux::load_pem_server_config(&cert_path, &key_path).unwrap();
        assert_eq!(
            config.alpn_protocols,
            vec![b"h2".to_vec(), b"http/1.1".to_vec(), b"stun.turn".to_vec()]
        );
        assert!(tls_mux::is_stun_turn_prefix(&[0x00, 0x03, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42]));
        assert!(!tls_mux::is_stun_turn_prefix(b"GET / HT"));
        assert!(!tls_mux::is_stun_turn_prefix(b"PRI * HT"));
        assert!(!tls_mux::is_stun_turn_prefix(&[0x40, 0x00, 0x00, 0x04, 0x21, 0x12, 0xA4, 0x42]));
    }
}
