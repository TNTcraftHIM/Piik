//! One owned sans-I/O pump. Room/flow policy and bounded producers remain outside it.
use super::metrics::{SendRate, StreamCounters, TransportSendRates, VideoOutput};
use super::{mapping::Mapping, server_udp::ServerUdp, Event};
use crate::data::Lane;
use crate::diagnostics::{rtc_pair, OrdinaryRemoteCandidateOutcome, RtcPairEvent, TransportFailure};
use crate::media::{MediaKind, RtpCodec, RtpCodecParameters, SourceClockReport, TrackKey};
use crate::peer::{IceServer, PeerState};
use anyhow::{anyhow, ensure, Context, Result};
use futures_util::StreamExt;
use piik_core::{forwarding::PathRate, wire::{CarrierFamily, Description}};
use rtc_rtp as rtp;
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use str0m::{
    bwe::{Bitrate, BweKind},
    change::{SdpAnswer, SdpOffer, SdpPendingOffer},
    channel::{ChannelConfig, ChannelId, Reliability},
    format::{Codec, FormatParams, PayloadParams},
    media::{Direction, Frequency, KeyframeRequestKind, Mid, Rid, Rids},
    net::{Protocol, Receive},
    rtp::{RtpWrite, SeqNo},
    stats::{MediaEgressStats, MediaIngressStats, PeerStats},
    Candidate, Event as RtcEvent, Input, Output, Rtc,
};
use tokio::{
    net::UdpSocket,
    sync::{mpsc, oneshot, watch, Notify, OwnedSemaphorePermit, Semaphore},
    task::{JoinHandle, JoinSet},
};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Estimate {
    Startup(f64),
    Feedback(f64),
    // Keep the actual TWCC reading for diagnostics and encoder budgets.
    SameDevice(f64),
}
impl Estimate {
    pub fn value(self) -> f64 {
        match self {
            Self::Startup(value) | Self::Feedback(value) | Self::SameDevice(value) => value,
        }
    }
    pub fn feedback(self) -> Option<f64> {
        if let Self::Feedback(v) | Self::SameDevice(v) = self {
            Some(v)
        } else {
            None
        }
    }
}

// ICE can label the adopted socket peer-reflexive when it learns its mapped address.
fn direct_path(path: str0m::ConsentedSendPath, prepared: Option<(SocketAddr, SocketAddr)>) -> bool {
    use str0m::CandidateKind::{Host, Relayed, ServerReflexive};
    path.protocol == Protocol::Udp
        && (matches!(path.local_kind, Host | ServerReflexive)
            && matches!(path.remote_kind, Host | ServerReflexive)
            || path.local_kind != Relayed && path.remote_kind != Relayed
                && prepared == Some((path.source, path.destination)))
}

fn relayed(path: str0m::ConsentedSendPath) -> Option<bool> {
    use str0m::CandidateKind::{Host, Relayed, ServerReflexive};
    match (path.local_kind, path.remote_kind) {
        (Relayed, _) | (_, Relayed) => Some(true),
        (Host | ServerReflexive, Host | ServerReflexive) => Some(false),
        // A peer-reflexive address alone does not identify the original candidate.
        _ => None,
    }
}

// Compare against the local host socket, never a shared public mapping. A browser
// can announce a peer-reflexive candidate for an otherwise local mDNS address.
fn same_device(path: str0m::ConsentedSendPath) -> bool {
    use str0m::CandidateKind::{Host, PeerReflexive};
    let source = path.source.ip();
    path.protocol == Protocol::Udp && path.local_kind == Host
        && matches!(path.remote_kind, Host | PeerReflexive)
        && !source.is_unspecified() && path.destination.ip() == source
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct BandwidthDemand {
    pub presentation: bool,
    pub minimum_bps: u64,
    pub desired: Bitrate,
}

fn host_candidates(
    local: SocketAddr,
    interfaces: impl IntoIterator<Item = impl IntoIterator<Item = netwatch::interfaces::IpNet>>,
) -> Result<Vec<Candidate>> {
    if !local.ip().is_unspecified() {
        return Ok(vec![Candidate::host(local, "udp")?]);
    }
    if local.is_ipv4() {
        return Ok(interfaces
            .into_iter()
            .flatten()
            .filter_map(|address| match address {
                netwatch::interfaces::IpNet::V4(net) if !net.addr().is_loopback() => {
                    Candidate::host(SocketAddr::new(net.addr().into(), local.port()), "udp").ok()
                }
                _ => None,
            })
            .collect());
    }
    let mut seen = HashSet::new();
    Ok(interfaces
        .into_iter()
        .flat_map(|addresses| ipv6_host_candidates(local.port(), addresses))
        .filter(|candidate| seen.insert(candidate.addr()))
        .collect())
}

fn ipv6_host_candidates(
    port: u16,
    addresses: impl IntoIterator<Item = netwatch::interfaces::IpNet>,
) -> Vec<Candidate> {
    #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    enum Preference {
        Temporary,
        Active,
        Deprecated,
    }

    let mut preferred = HashMap::new();
    let mut candidates = Vec::new();
    for address in addresses {
        let netwatch::interfaces::IpNet::V6 { net, flags, .. } = address else {
            continue;
        };
        let ip = net.addr();
        if flags.tentative
            || flags.duplicated
            || ip.is_loopback()
            || ip.is_unicast_link_local()
            || ip.segments()[0] & 0xffc0 == 0xfec0
            || ip.to_ipv4().is_some()
        {
            continue;
        }
        let Ok(candidate) = Candidate::host(SocketAddr::new(ip.into(), port), "udp") else {
            continue;
        };
        // RFC 8445 §5.1.1.1 limits privacy suppression to the same interface and prefix.
        // Prefer active temporary addresses, then other active addresses, then deprecated ones.
        let prefix = net.trunc();
        let preference = match (flags.deprecated, flags.temporary) {
            (true, _) => Preference::Deprecated,
            (false, true) => Preference::Temporary,
            (false, false) => Preference::Active,
        };
        preferred
            .entry(prefix)
            .and_modify(|current| *current = preference.min(*current))
            .or_insert(preference);
        candidates.push((candidate, prefix, preference));
    }
    if cfg!(windows) {
        for (_, prefix, preference) in &mut candidates {
            if *preference != Preference::Temporary || prefix.prefix_len() != 128 {
                continue;
            }
            // Windows may report temporary SLAAC addresses as /128. Use the most
            // specific containing prefix already configured on this interface.
            let containing = preferred
                .keys()
                .filter(|subnet| {
                    (1..128).contains(&subnet.prefix_len()) && subnet.contains(&prefix.addr())
                })
                .max_by_key(|subnet| subnet.prefix_len())
                .copied();
            if let Some(containing) = containing {
                *prefix = containing;
                preferred.insert(containing, *preference);
            }
        }
    }
    candidates
        .into_iter()
        .filter_map(|(candidate, prefix, preference)| {
            (preferred[&prefix] == preference).then_some(candidate)
        })
        .collect()
}

#[path = "discovery.rs"]
mod discovery;
#[cfg(target_os = "linux")]
#[path = "local_input_udp.rs"]
mod local_input_udp;
#[path = "nat64.rs"]
mod nat64;
#[cfg(test)]
#[path = "tests/transport.rs"]
mod tests;
#[path = "turn.rs"]
mod turn;
#[path = "udp_diagnostics.rs"]
mod udp_diagnostics;

type Action = Box<dyn FnOnce(&mut Engine) + Send>;
type ReadBatch = Box<dyn FnOnce(&HashMap<Uuid, Box<Engine>>) + Send>;
enum Command {
    Add(
        Uuid,
        Box<Engine>,
        Option<(discovery::Config, turn::Setup)>,
        oneshot::Sender<()>,
    ),
    #[cfg(not(target_os = "android"))]
    RefreshedHosts(Uuid, Uuid, Vec<Candidate>, Arc<()>),
    SharedMapped(Weak<UdpIo>, super::mapping::Publisher, Option<Candidate>),
    ObserveAfterResume(Vec<(Uuid, Uuid)>, netwatch::interfaces::State, Vec<discovery::IceServerUrl>),
    CancelResumeObservations,
    TurnReady(Uuid, Uuid),
    Adopt(Uuid, Uuid, super::preparation::Prepared, oneshot::Sender<Result<bool>>),
    Read(ReadBatch),
    Run(Uuid, Uuid, Action),
    Remove(Uuid, Uuid, oneshot::Sender<()>),
    Stop,
}
struct Datagram {
    socket: Weak<UdpIo>,
    owner: Option<(Uuid, Uuid)>,
    source: SocketAddr,
    destination: SocketAddr,
    at: Instant,
    bytes: Vec<u8>,
}
struct Socket {
    socket: Arc<UdpIo>,
    owner: Option<(Uuid, Uuid)>,
    task: tokio::task::AbortHandle,
}
// An idle reader would otherwise keep its socket bound after an aborted pump.
impl Drop for Socket {
    fn drop(&mut self) {
        self.task.abort();
    }
}
pub(super) struct UdpIo {
    socket: UdpSocket,
    state: noq_udp::UdpSocketState,
    bound: SocketAddr,
    #[cfg(test)]
    read_fault: AtomicU8,
}
impl UdpIo {
    pub(super) fn new(socket: UdpSocket) -> std::io::Result<Self> {
        let state = noq_udp::UdpSocketState::new((&socket).into())?;
        if state.recv_buffer_size((&socket).into()).unwrap_or(0) < 2 * 1024 * 1024 {
            let _ = state.set_recv_buffer_size((&socket).into(), 2 * 1024 * 1024);
        }
        // Winsock can reject a burst with WSAEWOULDBLOCK before the SDK's next
        // pacing turn. Keep larger caller buffers and avoid blocking the shared pump.
        #[cfg(windows)]
        {
            const SEND_BUFFER: usize = 256 * 1024;
            if state.send_buffer_size((&socket).into()).is_ok_and(|size| size < SEND_BUFFER) {
                let _ = state.set_send_buffer_size((&socket).into(), SEND_BUFFER);
            }
        }
        Ok(Self { bound: socket.local_addr()?, socket, state, #[cfg(test)] read_fault: AtomicU8::new(0) })
    }
    fn serves(&self, source: SocketAddr) -> bool {
        self.bound.port() == source.port() && self.bound.is_ipv4() == source.is_ipv4()
            && (self.bound.ip().is_unspecified() || self.bound.ip() == source.ip())
    }
    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.socket.local_addr()
    }
}
pub(crate) struct Runtime {
    shared_v4: tokio::sync::Mutex<Weak<UdpIo>>,
    tx: mpsc::Sender<Command>,
    task: JoinHandle<()>,
    fixed: Option<Arc<ServerUdp>>,
    #[cfg(not(target_os = "android"))]
    interfaces: tokio::sync::OnceCell<netwatch::netmon::Monitor>,
    #[cfg(all(test, not(target_os = "android")))]
    pub(super) test_interfaces: Option<n0_watcher::Watchable<netwatch::interfaces::State>>,
    #[cfg(test)]
    pub(super) test_binds: Option<&'static [&'static str]>,
    #[cfg(test)]
    pub(super) test_shared_host: Option<std::net::IpAddr>,
    #[cfg(test)]
    test_codecs: Option<str0m::format::CodecConfig>,
    #[cfg(test)]
    test_received_pli: Option<mpsc::Sender<str0m::rtp::rtcp::Pli>>,
    #[cfg(test)]
    test_raw_packets: Option<mpsc::Sender<str0m::rtp::RawPacket>>,
    #[cfg(test)]
    test_received_rtp: Option<mpsc::Sender<(u32, u32)>>,
}
#[derive(Clone)]
pub(crate) struct Transport {
    pub(super) negotiation_needed: Arc<AtomicBool>,
    initial_candidates: Weak<()>,
    trickle: Weak<Mutex<Option<String>>>,
    shared_v4: Option<Weak<UdpIo>>,
    pub(super) pair: Uuid,
    pub(super) turn_possible: bool,
    pub(super) instance: Uuid,
    tx: mpsc::Sender<Command>,
}
// Exercise Transport::close without a runtime, sockets or an external offer.
#[cfg(all(test, feature = "capture"))]
pub(super) fn external_close_gate() -> (Transport, impl std::future::Future<Output = Option<oneshot::Sender<()>>>) {
    let (tx, mut rx) = mpsc::channel(1);
    let (pair, instance) = (Uuid::new_v4(), Uuid::new_v4());
    let transport = Transport {
        negotiation_needed: Default::default(),
        initial_candidates: Weak::new(), trickle: Weak::new(), shared_v4: None,
        pair, turn_possible: false, instance, tx,
    };
    (transport, async move {
        match rx.recv().await {
            Some(Command::Remove(id, generation, done)) if (id, generation) == (pair, instance) => Some(done),
            _ => None,
        }
    })
}

pub(crate) struct AcceptedInput {
    pub answer: String,
    pub transport: Transport,
    pub tracks: mpsc::Receiver<Track>,
    pub ended: watch::Receiver<Option<Result<(), String>>>,
}
enum EventTarget {
    Peer(mpsc::Sender<Event>),
    Local {
        tracks: mpsc::Sender<Track>,
        ended: watch::Sender<Option<Result<(), String>>>,
    },
}
impl EventTarget {
    /// Local input consumes the event even when it reports an error through `ended`.
    fn emit(&self, event: Event, overflow: &AtomicBool) -> bool {
        match self {
            EventTarget::Peer(events) => {
                if let Err(error) = events.try_send(event) {
                    if !matches!(error.into_inner(), Event::Track(..) | Event::PreparedPath(..)
                        | Event::State(_, PeerState::Connected | PeerState::Disconnected)) {
                        overflow.store(true, Ordering::Release);
                    }
                    return false;
                }
            }
            EventTarget::Local { tracks, ended } => match event {
                Event::Track(_, track) => {
                    if tracks.try_send(track).is_err() {
                        ended.send_replace(Some(Err("local_input_track_unavailable".into())));
                    }
                }
                Event::State(_, PeerState::Failed) => {
                    ended.send_replace(Some(Err("local_input_failed".into())));
                }
                Event::State(_, PeerState::Closed) => {
                    let unfinished = ended.borrow().is_none();
                    if unfinished {
                        ended.send_replace(Some(Ok(())));
                    }
                }
                _ => {}
            },
        }
        true
    }

    fn local(&self) -> bool {
        matches!(self, Self::Local { .. })
    }
}
fn transport_codecs(local_input: bool, can_derive_h264: bool) -> str0m::format::CodecConfig {
    let h264 = crate::media::h264_codecs();
    let mut codecs = if local_input {
        h264.clone()
    } else {
        // A transit peer without conversion must receive the common format
        // before it can forward to a child that only negotiates that format.
        let baseline = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        str0m::format::CodecConfig::new_from_payload_params(
            h264
                .params()
                .iter()
                .filter(|params| can_derive_h264 || crate::media::compatible(&baseline, &codec(params).rtp_codec))
                .map(|params| {
                    // Firefox can offer Opus on 109 when adding voice to bundled video.
                    if params.resend() == Some(109.into()) {
                        PayloadParams::new(params.pt(), Some(37.into()), params.spec())
                    } else {
                        *params
                    }
                })
                .collect(),
        )
    };
    codecs.enable_vp8(!local_input);
    if !local_input {
        // This peer receives encoded Main-profile AUs. Its bounded relay parser
        // accepts both tiers and does not allocate a decoder by the sequence level.
        codecs.add_config(
            45.into(),
            Some(46.into()),
            Codec::Av1,
            Frequency::NINETY_KHZ,
            None,
            FormatParams { profile: Some(0), level_idx: Some(31), tier: Some(1), ..Default::default() },
        );
        // Older WebRTC answers only an exact match for its standard AV1 format.
        codecs.add_config(
            47.into(),
            Some(48.into()),
            Codec::Av1,
            Frequency::NINETY_KHZ,
            None,
            FormatParams {
                profile: Some(0),
                level_idx: Some(5),
                tier: Some(0),
                ..Default::default()
            },
        );
        // The encoded HEVC forwarder accepts Main-tier levels through 6.2.
        codecs.add_h265(102.into(), Some(103.into()), 1, 0, 186);
    }
    codecs.add_config(
        111.into(),
        None,
        Codec::Opus,
        Frequency::FORTY_EIGHT_KHZ,
        Some(2),
        FormatParams {
            min_p_time: Some(10),
            use_inband_fec: Some(true),
            stereo: Some(true),
            ..Default::default()
        },
    );
    codecs
}
// str0m serializes the SDP, but its FormatParams cannot express the Opus receive limit.
fn local_sdp(sdp: &<SdpOffer as std::ops::Deref>::Target) -> String {
    let mut wire = sdp.session.to_string();
    for media in &sdp.media_lines {
        let mut section = media.to_string();
        if !media.disabled && media.direction().is_receiving() && media.typ.to_string() == "audio" {
            for opus in media.rtp_params().iter().filter(|p| p.spec().codec == Codec::Opus) {
                let prefix = format!("a=fmtp:{} ", opus.pt());
                if let Some(start) = section.find(&format!("\r\n{prefix}")) {
                    let params = start + 2 + prefix.len();
                    let end = section[params..].find("\r\n").map_or(section.len(), |n| params + n);
                    section.insert_str(end, &format!(";{}", super::OPUS_RECEIVE_BITRATE_FMTP));
                } else {
                    section.push_str(&format!("{prefix}{}\r\n", super::OPUS_RECEIVE_BITRATE_FMTP));
                }
            }
        }
        wire.push_str(&section);
    }
    wire
}

fn validate_local_offer(offer: &SdpOffer) -> Result<()> {
    let mut video = 0;
    let mut audio = 0;
    for line in &offer.media_lines {
        ensure!(
            line.direction() == Direction::SendOnly,
            "local input must be send-only"
        );
        ensure!(
            line.simulcast().is_none(),
            "local input does not accept layered tracks"
        );
        let (kind, expected, unsupported) = match line.typ.to_string().as_str() {
            "video" => {
                video += 1;
                (MediaKind::Video, Codec::H264, "external_video_offer_unsupported")
            }
            "audio" => {
                audio += 1;
                (MediaKind::Audio, Codec::Opus, "unsupported local input codec")
            }
            _ => anyhow::bail!("unsupported local input media"),
        };
        ensure!(
            line.rtp_params()
                .iter()
                .any(|params| params.spec().codec == expected
                    && crate::media::supported(&codec(params).rtp_codec, kind)),
            "{unsupported}"
        );
    }
    ensure!(
        video == 1 && audio <= 1,
        "local input requires one video and optional audio track"
    );
    Ok(())
}
struct Outgoing {
    carrier_supply: bool,
    picture: Option<std::sync::Weak<crate::media::video::Input>>,
    since: Instant,
    codec: RtpCodec,
    kind: MediaKind,
    stream: String,
    rids: Vec<String>,
    mid: Option<Mid>,
    retired: bool,
    reusable: bool,
    feedback: mpsc::Sender<String>,
    seq: HashMap<String, SeqNo>,
    video_outputs: HashMap<String, VideoOutputState>,
    writable: Arc<Notify>,
    waiting: HashSet<String>,
}

#[derive(Default)]
struct VideoOutputState {
    frames: u64,
    submitted_h264_idrs: crate::diagnostics::SubmittedH264Idrs,
    codec: Option<RtpCodec>,
    feed: Option<crate::media::video::WeakVideo>,
    reader: Option<std::sync::Weak<crate::media::video::Input>>,
    last_blocked: Option<crate::diagnostics::VideoBlockSample>,
    last_submitted: Option<crate::diagnostics::VideoSubmittedSample>,
}

impl Outgoing {
    fn sample_video(
        &self, pair: Uuid, output: Uuid, rid: Option<Rid>, retired: bool,
        send_window: Option<crate::diagnostics::VideoSendWindow>,
    ) {
        let video = self.video_outputs.get(rid.as_deref().unwrap_or(""));
        crate::diagnostics::video_admission(crate::diagnostics::VideoAdmission {
            send_window,
            pair,
            output,
            rid,
            output_elapsed_ms: crate::diagnostics::output_elapsed_ms(self.since, Instant::now()),
            admitted_video_aus: video.map_or(0, |video| video.frames),
            submitted_h264_idrs: video.map(|video| video.submitted_h264_idrs).unwrap_or_default(),
            reader: video.and_then(|video| video.reader.as_ref())
                .and_then(std::sync::Weak::upgrade)
                .map(|reader| reader.admission_snapshot(self.since)),
            last_blocked: video.and_then(|video| video.last_blocked),
            last_submitted: video.and_then(|video| video.last_submitted),
            retired,
        });
    }
}
// Memory available to the reliable receive handoff on one physical peer.
// Permits are returned as the application drains individual events.
const RECEIVE_MEMORY: usize = 25 * 1024 * 1024;
// Conservative per-item admission charge for the event envelope and queue links;
// this does not claim exact allocator RSS. Empty messages still consume memory.
const RECEIVE_EVENT_MEMORY: usize =
    std::mem::size_of::<QueuedChannelEvent>() + 2 * std::mem::size_of::<usize>();

struct QueuedChannelEvent {
    event: ChannelEvent,
    _memory: Option<OwnedSemaphorePermit>,
    after_bulk: Option<watch::Receiver<()>>,
}
struct ChannelState {
    id: Option<ChannelId>,
    config: ChannelConfig,
    tx: mpsc::UnboundedSender<QueuedChannelEvent>,
    pending_bulk: Option<watch::Receiver<()>>,
    low: Arc<Notify>,
    closed: Arc<AtomicBool>,
}
impl ChannelState {
    fn push(&mut self, event: ChannelEvent, memory: &Arc<Semaphore>) -> Result<(), ()> {
        let (permit, after_bulk) = if let ChannelEvent::Message(bytes) = &event {
            let charge = bytes
                .capacity()
                .checked_add(RECEIVE_EVENT_MEMORY)
                .ok_or(())?;
            let charge = u32::try_from(charge).map_err(|_| ())?;
            let permit = memory.clone().try_acquire_many_owned(charge).map_err(|_| ())?;
            (Some(permit), self.pending_bulk.take())
        } else {
            // The SDK's fixed Open/Close lifecycle events retain their allowance
            // independently of data admission, in this same ordered FIFO.
            (None, None)
        };
        // Only the first message after the announcement waits. Later messages
        // already follow it in the same bounded FIFO.
        self.tx
            .send(QueuedChannelEvent {
                after_bulk,
                event,
                _memory: permit,
            })
            .map_err(|_| ())
    }
}
#[derive(Clone)]
pub(crate) struct Channel {
    transport: Transport,
    token: Uuid,
    pub label: String,
    rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<QueuedChannelEvent>>>,
    pub low: Arc<Notify>,
    closed: Arc<AtomicBool>,
}
pub(crate) enum ChannelEvent {
    Open,
    Message(Vec<u8>),
    Close,
}
#[derive(Clone)]
pub(crate) struct Track {
    transport: Transport,
    pub flow_id: Option<Uuid>,
    pub carrier_family: Option<CarrierFamily>,
    pub mid: Mid,
    pub stream: String,
    pub id: String,
    pub kind: MediaKind,
    pub rids: Vec<String>,
    pub first_ssrc: u32,
    pub first_codec: RtpCodecParameters,
    packets: Arc<tokio::sync::Mutex<mpsc::Receiver<TrackEvent>>>,
    encodings: Arc<Mutex<HashMap<u32, (String, RtpCodecParameters)>>>,
    reports: Arc<Mutex<HashMap<u32, (SourceClockReport, Instant)>>>,
}
pub(crate) enum TrackEvent {
    Rtp(rtp::Packet, u64, u64, RtpCodec),
    Report(Vec<(SourceClockReport, Instant)>),
    End,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeclaredFamily {
    Floor,
    Carrier(CarrierFamily),
    Unsupported,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CarrierSupply {
    pub mid: Mid,
    pub flow_id: Uuid,
    pub stream_id: String,
    pub family: CarrierFamily,
}

// One accepted description can replace a track before its first RTP packet.
// A stream can still be declared after its video stops (audio is independent).
#[derive(Default)]
pub(super) struct FloorTracks(HashMap<TrackKey, Vec<(Mid, String)>>);

impl FloorTracks {
    pub(super) fn supersedes(&self, key: TrackKey, mid: Mid, track: &str) -> bool {
        self.0.get(&key).is_some_and(|tracks| {
            !tracks.iter().any(|(m, id)| *m == mid && id == track)
        })
    }
}

pub(super) struct AcceptedMedia {
    pub answer: Option<Description>,
    pub floors: FloorTracks,
    pub supplies: Vec<CarrierSupply>,
}

#[derive(Clone)]
#[cfg_attr(test, derive(Debug))]
struct RemoteMedia {
    stream: String,
    id: String,
    flow_id: Option<Uuid>,
    family: Option<CarrierFamily>,
    receive_requested: bool,
}

impl RemoteMedia {
    fn supply(&self, mid: Mid) -> Option<CarrierSupply> {
        Some(CarrierSupply {
            mid,
            flow_id: self.flow_id?,
            stream_id: self.stream.clone(),
            family: self.family?,
        })
    }
}

struct TrackState {
    since: Instant,
    track: Track,
    tx: mpsc::Sender<TrackEvent>,
}
pub(super) struct TransportStreamMetric {
    pub stream: String,
    pub outgoing: bool,
    pub media: MediaKind,
    pub counters: StreamCounters,
}
struct EgressMetric {
    output: Uuid,
    sent: bool,
    stats: MediaEgressStats,
    codec: RtpCodec,
    video_output: Option<VideoOutput>,
    rate: Option<SendRate>,
}

pub(super) struct TransportMetrics {
    pub connection_id: Uuid,
    pub relayed: Option<bool>,
    pub sample_timestamp_ms: Option<f64>,
    pub age_ms: Option<f64>,
    pub rtt_ms: Option<f64>,
    pub bwe_bps: Option<f64>,
    pub streams: Vec<TransportStreamMetric>,
}
#[cfg(not(target_os = "android"))]
struct HostRefresh {
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}
#[cfg(not(target_os = "android"))]
impl HostRefresh {
    fn spawn(refresh: impl std::future::Future<Output = ()> + Send + 'static) -> Self {
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(async move {
            tokio::select! {
                _ = stopped => {}
                _ = refresh => {}
            }
        });
        Self { stop: Some(stop), task }
    }
}

struct PreparedPath {
    endpoints: (SocketAddr, SocketAddr),
    reported: bool,
    lifetime: Arc<()>,
}

pub(crate) struct Engine {
    // Each finite candidate provider holds one reference until its result is installed.
    initial_candidates: Arc<()>,
    // Only the Engine opens a generation or closes it on nomination.
    trickle: Arc<Mutex<Option<String>>>,
    gathering: bool,
    ice_disconnected: bool,
    #[cfg(test)]
    test_drop_stun: bool,
    #[cfg(test)]
    test_drop_stun_responses: bool,
    #[cfg(test)]
    test_ice_states: Option<Arc<Mutex<Vec<str0m::IceConnectionState>>>>,
    #[cfg(test)]
    test_received_pli: Option<mpsc::Sender<str0m::rtp::rtcp::Pli>>,
    #[cfg(test)]
    test_raw_packets: Option<mpsc::Sender<str0m::rtp::RawPacket>>,
    #[cfg(test)]
    test_received_rtp: Option<mpsc::Sender<(u32, u32)>>,
    udp_send_failures: udp_diagnostics::UdpSendFailures,
    source_error: Option<(SocketAddr, SocketAddr)>,
    stats_origin: Instant,
    prepared_path: Option<PreparedPath>,
    peer_stats: Option<PeerStats>,
    send_window: Option<SendRate>,
    send_since: Instant,
    ingress_stats: HashMap<(Mid, Option<Rid>), MediaIngressStats>,
    egress_stats: HashMap<(Mid, Option<Rid>), EgressMetric>,
    rtc: Rtc,
    handle: Transport,
    sockets: Vec<Arc<UdpIo>>,
    // These sockets keep their order. Adopting a prepared path only appends.
    base_socket_count: usize,
    connectivity_tasks: JoinSet<()>,
    refreshed_bases: Option<mpsc::Sender<(discovery::Base, Arc<()>)>>,
    #[cfg(not(target_os = "android"))]
    host_refresh: Option<HostRefresh>,
    nat64: Option<nat64::Bootstrap>,
    shared_hosts: Vec<SocketAddr>,
    discovery_routes: HashMap<rtc_stun::message::TransactionId, discovery::Route>,
    turn: HashMap<turn::Key, turn::Endpoint>,
    turn_setup: mpsc::Receiver<turn::Endpoint>,
    retired_turn: Vec<usize>,
    events: EventTarget,
    overflow: Arc<AtomicBool>,
    state: Arc<AtomicU8>,
    channels: HashMap<Uuid, ChannelState>,
    receive_memory: Arc<Semaphore>,
    tracks: HashMap<Mid, TrackState>,
    clocks: HashMap<String, SenderClock>,
    sender_reports: HashMap<u32, (Mid, SourceClockReport, Instant)>,
    outputs: HashMap<Uuid, Outgoing>,
    pending: Option<SdpPendingOffer>,
    remote: bool,
    remote_media: HashMap<Mid, RemoteMedia>,
    linear_enabled: bool,
    unpaced_display: bool,
    bandwidth: watch::Sender<Estimate>,
    demand: watch::Receiver<BandwidthDemand>,
    bandwidth_changed: Arc<Notify>,
    reported: bool,
    estimate: f64,
    deadline: Instant,
}

impl Runtime {
    pub(super) async fn cancel_resume_observations(&self) {
        let _ = self.tx.send(Command::CancelResumeObservations).await;
    }

    pub(super) async fn observe_after_resume(&self, pairs: Vec<(Uuid, Uuid)>, ice: &[IceServer]) {
        if pairs.is_empty() { return; }
        let urls = discovery::urls(ice).into_iter().filter(|url| !url.is_turn).collect();
        // A resume can arrive before the watcher publishes the network change.
        let interfaces = self.resume_interfaces().await;
        let _ = self.tx.send(Command::ObserveAfterResume(pairs, interfaces, urls)).await;
    }

    /// Read current instances in one pump turn. A replaced connection cannot
    /// supply the old connection's measurements or retire its preparation.
    async fn read_batch<T: Send + 'static>(
        &self,
        requested: Vec<(Uuid, Uuid)>,
        read: fn(Uuid, &Engine) -> Option<T>,
    ) -> Result<Vec<T>> {
        if requested.is_empty() { return Ok(Vec::new()); }
        let (done, reply) = oneshot::channel();
        self.tx.send(Command::Read(Box::new(move |engines| {
            let rows = requested.into_iter().filter_map(|(id, instance)| {
                let engine = engines.get(&id).filter(|engine| engine.handle.instance == instance)?;
                read(id, engine)
            }).collect();
            let _ = done.send(rows);
        }))).await.map_err(|_| anyhow!("transport closed"))?;
        reply.await.context("transport read interrupted")
    }

    pub(super) async fn connection_metrics(
        &self, requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportMetrics)>> {
        self.read_batch(requested, |id, engine| Some((id, engine.connection_metrics()))).await
    }

    pub(super) async fn diagnostic_metrics(
        &self, requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportMetrics, Option<str0m::ConsentedSendPath>)>> {
        self.read_batch(requested, |id, engine| {
            Some((id, engine.connection_metrics(), engine.rtc.consented_send_path()))
        }).await
    }

    pub(super) async fn direct_paths(&self, requested: Vec<(Uuid, Uuid)>) -> Result<Vec<Uuid>> {
        self.read_batch(requested, |id, engine| engine.selected_direct().then_some(id)).await
    }

    pub(super) async fn sender_rates(
        &self,
        requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportSendRates)>> {
        self.read_batch(requested, |id, engine| {
            (!engine.events.local()).then(|| (id, engine.sender_rates()))
        }).await
    }

    pub fn new(fixed: Option<Arc<ServerUdp>>) -> Self {
        Self::with_mapping(fixed, Engine::bind_source, Mapping::start)
    }

    pub(super) fn with_mapping(
        fixed: Option<Arc<ServerUdp>>,
        bind_source: impl Fn(SocketAddr) -> std::io::Result<()> + Send + Sync + 'static,
        start_mapping: impl Fn(&Candidate, Transport) -> Option<Mapping>
            + Send
            + 'static,
    ) -> Self {
        let (tx, mut commands) = mpsc::channel::<Command>(64);
        let fixed_run = fixed.clone();
        let task = tokio::spawn(async move {
            // Held for the task's whole life; declared first so that it drops last.
            let _lease = if let Some(fixed) = &fixed_run {
                let Some(lease) = fixed.lease() else {
                    return;
                };
                Some(lease)
            } else {
                None
            };
            let (network, mut incoming) = mpsc::channel::<Datagram>(256);
            let mut deadline = match crate::deadline::Deadline::new() {
                Ok(deadline) => deadline,
                Err(error) => {
                    log::error!("Native deadline creation failed: {error}");
                    return;
                }
            };
            let mut gateway: Option<Mapping> = None;
            let unavailable = |ip| Engine::source_unavailable(SocketAddr::new(ip, 0), &bind_source);
            let mut readers = JoinSet::new();
            let mut sockets: Vec<Socket> = vec![];
            let mut engines: HashMap<Uuid, Box<Engine>> = HashMap::new();
            let mut resume: Option<discovery::Resume> = None;
            if let Some(fixed) = &fixed_run {
                for socket in &fixed.sockets {
                    add_reader(&mut readers, &mut sockets, socket.clone(), None, network.clone());
                }
            }
            loop {
                let retired: HashSet<_> = engines
                    .values_mut()
                    .flat_map(|e| std::mem::take(&mut e.retired_turn))
                    .collect();
                sockets.retain(|s| !retired.contains(&(Arc::as_ptr(&s.socket) as usize)));
                let next = engines
                    .values()
                    .map(|e| e.deadline)
                    .min()
                    .unwrap_or_else(|| Instant::now() + Duration::from_secs(3600));
                tokio::select! {
                    command=commands.recv()=> match command {
                        Some(Command::Add(id,mut engine,connectivity,done))=> {
                            for socket in &engine.sockets {
                                if !sockets.iter().any(|s|Arc::ptr_eq(&s.socket,socket)) {
                                    let shared = engine.handle.shares(socket)
                                        || fixed_run.as_ref().is_some_and(|fixed| fixed.sockets.iter().any(|s| Arc::ptr_eq(s, socket)));
                                    let owner = (!shared).then_some((id, engine.handle.instance));
                                    add_reader(&mut readers, &mut sockets, socket.clone(), owner, network.clone());
                                }
                            }
                            if engine.handle.shared_v4.is_some() {
                                // A sibling can keep the wildcard socket alive across an interface
                                // loss. Missing from one snapshot alone is not proof of loss.
                                Mapping::refresh(&mut gateway, |m| {
                                    m.lost(engine.shared_hosts.iter().map(SocketAddr::ip), unavailable)
                                }).await;
                                if let Some((config, _)) = &connectivity {
                                    for base in config.bases.iter().filter(|b| engine.handle.shares(&b.socket)) {
                                        let Ok(host) = Candidate::host(base.local, "udp") else { continue };
                                        Mapping::observe_or_start(&mut gateway, &host, || {
                                            start_mapping(&host, engine.handle.clone())
                                        });
                                    }
                                }
                                if let Some(candidate) = gateway.as_ref().and_then(|m| m.published.as_ref()) {
                                    engine.admit_gateway(candidate.clone());
                                }
                            }
                            engine.drain(); engines.insert(id,engine);
                            let engine=engines.get_mut(&id).unwrap();
                            if let Some((config,turn))=connectivity {
                                engine.connectivity_tasks.spawn(discovery::gather(engine.handle.clone(), config));
                                if engine.handle.turn_possible {
                                    engine.connectivity_tasks.spawn(turn::setup(engine.handle.clone(), turn));
                                }
                            }
                            let _=done.send(());
                        }
                        #[cfg(not(target_os = "android"))]
                        Some(Command::RefreshedHosts(id, instance, fresh, _source)) => {
                            if let Some(engine) = engines.get_mut(&id).filter(|e| e.handle.instance == instance) {
                                let shared = engine.add_refreshed_host_candidates(fresh);
                                if !shared.is_empty() {
                                    Mapping::refresh(&mut gateway, |m| {
                                        m.lost(shared.iter().map(|host| host.addr().ip()), unavailable)
                                    }).await;
                                }
                                for host in &shared {
                                    Mapping::observe_or_start(&mut gateway, host, || {
                                        start_mapping(host, engine.handle.clone())
                                    });
                                }
                                if let Some(candidate) = gateway.as_ref().and_then(|m| m.published.as_ref()) {
                                    if shared.iter().any(|host| host.addr() == candidate.local()) {
                                        engine.admit_gateway(candidate.clone());
                                    }
                                }
                                engine.drain();
                            }
                        }
                        Some(Command::SharedMapped(base,publisher,candidate)) => {
                            // A retired publisher can have queued a result before close joined it.
                            let Some(mapping) = gateway.as_mut().filter(|m| m.owns(&publisher)) else { continue };
                            if let Some(socket) = base.upgrade() {
                                mapping.published = candidate;
                                for engine in engines.values_mut().filter(|e| e.handle.shares(&socket)) {
                                    if let Some(candidate) = &mapping.published {
                                        engine.admit_gateway(candidate.clone());
                                        engine.drain();
                                    }
                                }
                            }
                        }
                        Some(Command::TurnReady(id,instance))=>if let Some(engine)=engines.get_mut(&id).filter(|e|e.handle.instance==instance) {
                            while let Ok(mut endpoint)=engine.turn_setup.try_recv() {
                                if let Err(error)=endpoint.allocate(){log::warn!("Native TURN allocation: {error}");continue;}
                                if let Some(socket)=endpoint.udp() {
                                    add_reader(&mut readers, &mut sockets,socket.clone(),Some((id,instance)),network.clone());
                                }
                                engine.turn.insert(endpoint.key(),endpoint);
                            }
                            engine.drain();
                        },
                        Some(Command::Adopt(id, instance, prepared, done)) => {
                            let result = (|| {
                                let Some(engine) = engines.get_mut(&id)
                                    .filter(|engine| engine.handle.instance == instance) else { return Ok(false) };
                                if !engine.rtc.is_alive() || engine.selected_direct() {
                                    return Ok(false);
                                }
                                let (socket, target) = prepared.commit()?;
                                socket.set_nonblocking(true)?;
                                let socket = Arc::new(UdpIo::new(UdpSocket::from_std(socket)?)?);
                                let local_addr = socket.local_addr()?;
                                let local = Candidate::host(local_addr, "udp")?;
                                let remote = Candidate::host(target.into(), "udp")?;
                                // The pump cannot poll ICE between admission and reader installation.
                                if engine.rtc.add_local_candidate(local).is_none() { return Ok(false); }
                                engine.sockets.push(socket.clone());
                                add_reader(&mut readers, &mut sockets, socket, Some((id, instance)), network.clone());
                                engine.rtc.add_remote_candidate(remote);
                                engine.prepared_path = Some(PreparedPath {
                                    endpoints: (local_addr, target.into()),
                                    reported: false,
                                    lifetime: Arc::new(()),
                                });
                                engine.drain();
                                Ok(true)
                            })();
                            let _ = done.send(result);
                        }
                        Some(Command::Read(read)) => read(&engines),
                        Some(Command::Run(id,instance,action))=>if let Some(engine)=engines.get_mut(&id).filter(|e|e.handle.instance==instance) { action(engine);engine.drain(); },
                        Some(Command::ObserveAfterResume(pairs, interfaces, urls)) => {
                            let mut bases = HashMap::new();
                            let mut surviving = HashSet::new();
                            let interface_addresses = || interfaces.interfaces.values()
                                .filter(|iface| iface.is_up())
                                .map(|iface| iface.addrs());
                            let addresses = || interface_addresses().flatten();
                            let shared_survives = pairs.iter().any(|(id, instance)| {
                                engines.get(id).is_some_and(|engine| engine.handle.instance == *instance
                                    && engine.handle.shares_ipv4() && engine.rtc.is_alive())
                            });
                            if shared_survives {
                                // Resume retries an unfinished lookup even if no base was ever selected.
                                Mapping::refresh(&mut gateway, |m| m.selecting() || m.route_ip().is_none_or(|ip| {
                                    !addresses().any(|addr| addr.addr() == ip) && unavailable(ip)
                                })).await;
                            }
                            let mut shared = HashMap::new();
                            for (id, instance) in pairs {
                                let Some(engine) = engines.get_mut(&id).filter(|e|
                                    e.handle.instance == instance && !e.events.local() && e.rtc.is_alive()
                                ) else { continue };
                                surviving.insert((id, instance));
                                let mut hosts = Vec::new();
                                for socket in &engine.sockets[..engine.base_socket_count] {
                                    let Ok(bound) = socket.local_addr() else { continue };
                                    if !bound.ip().is_unspecified() && !bound.ip().is_loopback()
                                        && !addresses().any(|ip| ip.addr() == bound.ip())
                                    {
                                        continue;
                                    }
                                    let candidates = host_candidates(bound, interface_addresses()).unwrap_or_default();
                                    for candidate in candidates.into_iter().take(super::MAX_ICE_CANDIDATES) {
                                        let local = candidate.addr();
                                        bases.entry((Arc::as_ptr(socket) as usize, local))
                                            .or_insert_with(|| (Arc::downgrade(socket), local));
                                        hosts.push((candidate, engine.handle.shares(socket)));
                                    }
                                }
                                for (host, is_shared) in hosts {
                                    if is_shared {
                                        engine.remember_shared_host(host.addr());
                                        shared.entry(host.addr()).or_insert_with(|| (host.clone(), engine.handle.clone()));
                                    }
                                    engine.admit_resumed_candidate(host);
                                }
                                if let Some(candidate) = gateway.as_ref().filter(|_| engine.handle.shares_ipv4()).and_then(|m| m.published.as_ref()) {
                                    engine.admit_gateway(candidate.clone());
                                }
                                engine.drain();
                            }
                            for (host, transport) in shared.into_values() {
                                Mapping::observe_or_start(&mut gateway, &host, || {
                                    start_mapping(&host, transport)
                                });
                            }
                            resume = (!bases.is_empty() && !urls.is_empty())
                                .then(|| discovery::Resume::new(surviving, bases.into_values().collect(), urls));
                        }
                        Some(Command::CancelResumeObservations) => resume = None,
                        Some(Command::Remove(id,instance,done))=> {
                            if let Some(active) = &mut resume {
                                active.pairs.remove(&(id, instance));
                                if active.pairs.is_empty() { resume = None; }
                            }
                            if engines.get(&id).is_some_and(|e|e.handle.instance==instance){if let Some(mut engine)=engines.remove(&id){
                                engine.close().await;
                            }}
                            let retire_shared = !engines.values().any(|e| e.handle.shared_v4.is_some());
                            if retire_shared {
                                if let Some(mut mapping) = gateway.take() { mapping.close().await; }
                            }
                            let removed = |s: &Socket| s.owner == Some((id,instance)) || (fixed_run.is_none() && s.owner.is_none() && retire_shared);
                            let mut closing = HashSet::new();
                            sockets.retain(|s| {
                                if !removed(s) { return true; }
                                closing.insert(s.task.id());
                                false
                            });
                            // Keep the close acknowledgement ordered after release of its ports.
                            while !closing.is_empty() {
                                let completion = readers.join_next_with_id().await.expect("registered UDP reader");
                                closing.remove(&reader_finished(completion, &mut sockets, &mut engines));
                            }
                            let _=done.send(());
                        }
                        Some(Command::Stop)|None=>break,
                    },
                    observation = async { resume.as_mut().unwrap().observations.next().await }, if resume.is_some() => {
                        if let Some((socket, local, mapped)) = observation {
                            for &(id, instance) in &resume.as_ref().unwrap().pairs {
                                let Some(engine) = engines.get_mut(&id).filter(|e|
                                    e.handle.instance == instance && e.rtc.is_alive()
                                        && e.sockets.iter().any(|base| Arc::as_ptr(base) == socket.as_ptr())
                                ) else { continue };
                                if let Ok(candidate) = Candidate::server_reflexive(mapped, local, "udp") {
                                    engine.admit_resumed_candidate(candidate);
                                    engine.drain();
                                }
                            }
                        } else {
                            resume = None;
                        }
                    },
                    Some(completion)=readers.join_next_with_id(), if !readers.is_empty()=> {
                        reader_finished(completion, &mut sockets, &mut engines);
                    },
                    Some(packet)=incoming.recv()=> {
                        let mut relayed=false;
                        if let Some((id,instance))=packet.owner {
                            if let Some(engine)=engines.get_mut(&id).filter(|e|e.handle.instance==instance) {
                                if let Some(endpoint)=engine.turn.get_mut(&turn::Key::Udp(packet.socket.as_ptr() as usize)){endpoint.read(&packet);engine.drain();relayed=true;}
                            }
                        }
                        if relayed {continue;}
                        if discovery::route(&mut engines, resume.as_ref(), &packet){continue;}
                        let owner=packet.owner;
                        for (id,engine) in &mut engines {
                            let admitted = match owner {
                                Some(pair) => pair == (*id, engine.handle.instance),
                                None => !engine.events.local(),
                            } && engine.sockets.iter().any(|s| Arc::as_ptr(s) == packet.socket.as_ptr());
                            if admitted && engine.receive(packet.at,packet.source,packet.destination,&packet.bytes) {
                                engine.drain();break;
                            }
                        }
                    },
                    // The SDK's pacer and probes need this instant met, not the next system tick.
                    result=deadline.wait(next)=> {
                        if let Err(error) = result {
                            log::error!("Native deadline wait failed: {error}");
                            for engine in engines.values_mut() {
                                engine.fail(TransportFailure::DeadlineWaitFailed);
                            }
                            break;
                        }
                        let now=Instant::now();
                        for engine in engines.values_mut().filter(|e|e.deadline<=now) {
                            for endpoint in engine.turn.values_mut(){endpoint.timeout(now);}
                            let _=engine.rtc.handle_input(Input::Timeout(now));engine.drain();
                            // Recheck only after the SDK has considered any late candidates.
                            if engine.ice_disconnected && !engine.rtc.has_send_consent()
                                && engine.state.load(Ordering::Acquire) == PeerState::New as u8
                                && Arc::strong_count(&engine.initial_candidates) == 1 {
                                engine.fail(TransportFailure::SendConsentUnavailable);
                            }
                        }
                    }
                }
            }
            drop(resume);
            if let Some(mut mapping) = gateway {
                mapping.close().await;
            }
            for engine in engines.values_mut() {
                engine.close().await;
            }
            engines.clear();
            readers.shutdown().await;
        });
        Self {
            tx,
            task,
            shared_v4: Default::default(),
            fixed,
            #[cfg(not(target_os = "android"))]
            interfaces: tokio::sync::OnceCell::new(),
            #[cfg(all(test, not(target_os = "android")))]
            test_interfaces: None,
            #[cfg(test)]
            test_binds: None,
            #[cfg(test)]
            test_shared_host: None,
            #[cfg(test)]
            test_codecs: None,
            #[cfg(test)]
            test_received_pli: None,
            #[cfg(test)]
            test_raw_packets: None,
            #[cfg(test)]
            test_received_rtp: None,
        }
    }
    #[cfg(test)]
    pub(in crate::peer) fn fixed_loopback() -> Result<(Self, SocketAddr)> {
        let service = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let address = service.sockets[0].local_addr()?;
        Ok((Self::new(Some(service)), address))
    }

    #[cfg(test)]
    pub(in crate::peer) fn ipv4_loopback() -> Self {
        let mut runtime = Self::new(None);
        runtime.test_binds = Some(&["127.0.0.1:0"]);
        runtime
    }

    #[cfg(test)]
    pub fn with_codecs(mut self, codecs: str0m::format::CodecConfig) -> Self {
        self.test_codecs = Some(codecs);
        self
    }
    pub async fn add(
        &self,
        pair: Uuid,
        preparation: Option<piik_core::wire::UdpPreparation>,
        events: mpsc::Sender<Event>,
        overflow: Arc<AtomicBool>,
        state: Arc<AtomicU8>,
        demand: watch::Receiver<BandwidthDemand>,
        changed: Arc<Notify>,
        ice: &[IceServer],
    ) -> Result<(Transport, watch::Receiver<Estimate>)> {
        self.add_engine(
            pair,
            preparation,
            EventTarget::Peer(events),
            overflow,
            state,
            demand,
            changed,
            ice,
        )
        .await
    }
    pub async fn accept_local_input(&self, offer: &str) -> Result<AcceptedInput> {
        let parsed = SdpOffer::from_sdp_string(offer)?;
        validate_local_offer(&parsed)?;
        let (tracks, received) = mpsc::channel(2);
        let (ended, end) = watch::channel(None);
        let (_, demand) = watch::channel(BandwidthDemand {
            presentation: false,
            minimum_bps: 0,
            desired: Bitrate::ZERO,
        });
        let (transport, _) = self
            .add_engine(
                Uuid::new_v4(),
                None,
                EventTarget::Local { tracks, ended },
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicU8::new(PeerState::New as u8)),
                demand,
                Arc::new(Notify::new()),
                &[],
            )
            .await?;
        let result = async {
            let answer = transport
                .accept("offer".into(), offer.to_owned())
                .await?
                .and_then(|description| description.sdp)
                .context("no local answer")?;
            let parsed = SdpAnswer::from_sdp_string(&answer)?;
            let mids = parsed
                .media_lines
                .iter()
                .map(|line| line.mid())
                .collect::<Vec<_>>();
            transport
                .call(move |engine| {
                    ensure!(
                        mids.iter().all(|mid| engine
                            .rtc
                            .media(*mid)
                            .is_some_and(|media| !media.disabled()
                                && media.direction() == Direction::RecvOnly
                                && !media.remote_pts().is_empty())),
                        "local input tracks were not negotiated"
                    );
                    Ok(())
                })
                .await?;
            Ok(answer)
        }
        .await;
        match result {
            Ok(answer) => Ok(AcceptedInput {
                answer,
                transport,
                tracks: received,
                ended: end,
            }),
            Err(error) => {
                transport.close().await?;
                Err(error)
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    async fn watch_interfaces(&self) -> Result<n0_watcher::Direct<netwatch::interfaces::State>> {
        #[cfg(test)]
        if let Some(states) = &self.test_interfaces {
            return Ok(states.watch());
        }
        let monitor = self.interfaces.get_or_try_init(netwatch::netmon::Monitor::new).await?;
        Ok(monitor.interface_state())
    }
    async fn resume_interfaces(&self) -> netwatch::interfaces::State {
        #[cfg(all(test, not(target_os = "android")))]
        if let Some(states) = &self.test_interfaces {
            return states.get();
        }
        netwatch::interfaces::State::new().await
    }

    async fn interface_state(&self) -> Result<netwatch::interfaces::State> {
        #[cfg(not(target_os = "android"))]
        {
            use n0_watcher::Watcher;
            Ok(self.watch_interfaces().await?.get())
        }
        // Android's netwatch backend has no interface-change notifications.
        #[cfg(target_os = "android")]
        {
            Ok(self.resume_interfaces().await)
        }
    }

    async fn add_engine(
        &self,
        pair: Uuid,
        preparation: Option<piik_core::wire::UdpPreparation>,
        events: EventTarget,
        overflow: Arc<AtomicBool>,
        state: Arc<AtomicU8>,
        mut demand: watch::Receiver<BandwidthDemand>,
        changed: Arc<Notify>,
        ice: &[IceServer],
    ) -> Result<(Transport, watch::Receiver<Estimate>)> {
        let stats_origin = Instant::now();
        let local_input = events.local();
        let linear =
            preparation.is_none() && !local_input && self.fixed.is_none();
        let mut shared_v4 = None;
        let mut sockets = vec![];
        if local_input {
            sockets.push(Arc::new(UdpIo::new(UdpSocket::bind("127.0.0.1:0").await?)?));
            #[cfg(target_os = "linux")]
            match self.interface_state().await.and_then(local_input_udp::bind) {
                Ok(Some(socket)) => sockets.push(Arc::new(socket)),
                Ok(None) => {}
                Err(error) => log::warn!("Native local input interface candidate unavailable: {error}"),
            }
        } else if let Some(fixed) = &self.fixed {
            sockets = fixed.sockets.clone();
        }
        if !local_input && self.fixed.is_none() {
            let binds = &["0.0.0.0:0", "[::]:0"][..];
            #[cfg(test)]
            let binds = self.test_binds.unwrap_or(binds);
            for &bind in binds {
                if sockets.iter().any(|s| {
                    s.local_addr()
                        .is_ok_and(|a| a.is_ipv4() == bind.starts_with('0'))
                }) {
                    continue;
                }
                if bind == "0.0.0.0:0"
                    && preparation.is_some()
                {
                    let mut current = self.shared_v4.lock().await;
                    let socket = match current.upgrade() {
                        Some(socket) => socket,
                        None => {
                            let Ok(socket) = UdpSocket::bind(bind).await else {
                                continue;
                            };
                            Arc::new(UdpIo::new(socket)?)
                        }
                    };
                    *current = Arc::downgrade(&socket);
                    shared_v4 = Some(current.clone());
                    sockets.push(socket);
                    continue;
                }
                if let Ok(socket) = UdpSocket::bind(bind).await {
                    sockets.push(Arc::new(UdpIo::new(socket)?));
                }
            }
        }
        let urls = discovery::urls(ice);
        let initial_candidates = Arc::new(());
        let trickle = Arc::new(Mutex::new(None));
        let handle = Transport {
            negotiation_needed: Default::default(),
            trickle: Arc::downgrade(&trickle),
            initial_candidates: Arc::downgrade(&initial_candidates),
            turn_possible: urls.iter().any(|url| url.is_turn),
            pair,
            shared_v4,
            instance: Uuid::new_v4(),
            tx: self.tx.clone(),
        };
        ensure!(!sockets.is_empty(), "no UDP socket");
        let mut config = Rtc::builder()
            .clear_codecs()
            // The local WHIP sender initiates connectivity checks.
            .set_ice_lite(local_input)
            .set_rtp_mode(true)
            .enable_bwe(Some(Bitrate::bps(300_000)))
            // Allocation follows reported TWCC changes; peer statistics remain diagnostic.
            .set_bwe_smoothing(false)
            // Forwarding awaits a source clock; use video's report cadence for audio too.
            .set_rtcp_report_interval_audio(Duration::from_secs(1))
            .set_stats_interval(Some(Duration::from_millis(500)))
            .set_sctp_max_buffered_amount(2 * 1024 * 1024);
        #[cfg(test)]
        {
            config = config.enable_raw_packets(
                self.test_received_pli.is_some() || self.test_raw_packets.is_some(),
            );
        }
        // Encoded frames do not carry RTP orientation metadata across peers.
        let mut extensions = str0m::rtp::ExtensionMap::empty();
        for (id, extension) in config.extension_map().iter() {
            if *extension != str0m::rtp::Extension::VideoOrientation {
                extensions.set(id, extension.clone());
            }
        }
        config = config.set_extension_map(extensions);
        *config.codec_config() = transport_codecs(
            local_input,
            crate::media::derived_codec(&RtpCodec::h264([0x42, 0xe0, 0x1f])).is_some(),
        );
        #[cfg(test)]
        if let Some(codecs) = &self.test_codecs {
            *config.codec_config() = codecs.clone();
        }
        let mut rtc = config.build(stats_origin);
        let requested = *demand.borrow_and_update();
        rtc.bwe().set_bitrate(
            Bitrate::bps(requested.minimum_bps),
            requested.desired,
        );
        #[cfg(not(target_os = "android"))]
        let refresh = if !local_input && self.fixed.is_none() {
            let wildcard: Vec<_> = sockets
                .iter()
                .filter_map(|socket| socket.local_addr().ok())
                .filter(|addr| addr.ip().is_unspecified())
                .collect();
            if !wildcard.is_empty() {
                Some((self.watch_interfaces().await?, wildcard))
            } else {
                None
            }
        } else {
            None
        };
        let interfaces = if sockets
            .iter()
            .any(|socket| socket.local_addr().is_ok_and(|addr| addr.ip().is_unspecified()))
        {
            Some(self.interface_state().await?)
        } else {
            None
        };
        let mut has_ipv6 = false;
        let mut bases = Vec::new();
        for socket in &sockets {
            let local = socket.local_addr()?;
            let candidates = host_candidates(
                local,
                interfaces
                    .iter()
                    .flat_map(|state| state.interfaces.values())
                    .filter(|i| i.is_up())
                    .map(|i| i.addrs()),
            )?;
            #[cfg(test)]
            let candidates = match self.test_shared_host.filter(|_| handle.shares(socket)) {
                Some(ip) => vec![Candidate::host(SocketAddr::new(ip, local.port()), "udp")?],
                None => candidates,
            };
            for candidate in candidates {
                let address = candidate.addr();
                let Some(candidate) = rtc.add_local_candidate(candidate).cloned() else {
                    continue;
                };
                has_ipv6 |= address.is_ipv6() && !address.ip().is_loopback();
                if bases.len() < super::MAX_ICE_CANDIDATES {
                    bases.push(discovery::Base {
                        socket: socket.clone(),
                        local: address,
                    });
                }
                events.emit(Event::Candidate(pair, candidate, None), &overflow);
            }
        }
        let (bandwidth, rx) = watch::channel(Estimate::Startup(300_000.0));
        let (turn_ready, turn_setup) = mpsc::channel(super::MAX_ICE_CANDIDATES);
        #[cfg(not(target_os = "android"))]
        let can_refresh_ipv6 = refresh.as_ref().is_some_and(|(_, sockets)| sockets.iter().any(SocketAddr::is_ipv6));
        #[cfg(target_os = "android")]
        let can_refresh_ipv6 = false;
        #[cfg(not(target_os = "android"))]
        let refresh = refresh.map(|(monitor, socket)| {
            let seen = bases.iter().map(|base| base.local).collect();
            handle
                .clone()
                .refresh_host_candidates(monitor, socket, seen)
        });
        let shared_hosts = bases.iter().filter(|b| handle.shares(&b.socket)).map(|b| b.local).collect();
        let generation = rtc.direct_api().local_ice_credentials().ufrag;
        *trickle.lock().unwrap() = Some(generation.clone());
        #[cfg(not(target_os = "android"))]
        let watch_bases = refresh.is_some() && urls.iter().any(|url| !url.is_turn);
        #[cfg(target_os = "android")]
        let watch_bases = false;
        let (new_bases, updates) = mpsc::channel(super::MAX_ICE_CANDIDATES);
        let engine = Engine {
            trickle,
            gathering: true,
            initial_candidates,
            ice_disconnected: false,
            #[cfg(test)]
            test_drop_stun: false,
            #[cfg(test)]
            test_drop_stun_responses: false,
            #[cfg(test)]
            test_ice_states: None,
            #[cfg(test)]
            test_received_pli: self.test_received_pli.clone(),
            #[cfg(test)]
            test_raw_packets: self.test_raw_packets.clone(),
            #[cfg(test)]
            test_received_rtp: self.test_received_rtp.clone(),
            shared_hosts,
            udp_send_failures: udp_diagnostics::UdpSendFailures::default(),
            source_error: None,
            stats_origin,
            prepared_path: None,
            peer_stats: None,
            send_window: None,
            send_since: stats_origin,
            ingress_stats: HashMap::new(),
            egress_stats: HashMap::new(),
            rtc,
            handle: handle.clone(),
            base_socket_count: sockets.len(),
            sockets,
            connectivity_tasks: JoinSet::new(),
            refreshed_bases: watch_bases.then_some(new_bases),
            #[cfg(not(target_os = "android"))]
            host_refresh: None,
            nat64: (!local_input && (has_ipv6 || can_refresh_ipv6))
                .then(|| nat64::Bootstrap::new(has_ipv6)),
            discovery_routes: HashMap::new(),
            turn: HashMap::new(),
            turn_setup,
            retired_turn: Vec::new(),
            events,
            overflow,
            state,
            channels: HashMap::new(),
            receive_memory: Arc::new(Semaphore::new(RECEIVE_MEMORY)),
            tracks: HashMap::new(),
            clocks: HashMap::new(),
            sender_reports: HashMap::new(),
            outputs: HashMap::new(),
            pending: None,
            remote: false,
            remote_media: HashMap::new(),
            linear_enabled: linear,
            unpaced_display: false,
            bandwidth,
            demand,
            bandwidth_changed: changed,
            reported: false,
            estimate: 300_000.0,
            deadline: Instant::now(),
        };
        let (done, ready) = oneshot::channel();
        self.tx
            .send(Command::Add(
                pair,
                Box::new(engine),
                (!local_input).then(|| {
                    (
                        discovery::Config::new(bases, &urls, generation, linear, updates),
                        turn::Setup {
                            urls,
                            ready: turn_ready,
                        },
                    )
                }),
                done,
            ))
            .await
            .map_err(|_| anyhow!("transport closed"))?;
        ready.await?;
        #[cfg(not(target_os = "android"))]
        if let Some(refresh) = refresh {
            handle
                .call(move |engine| {
                    if engine.state.load(Ordering::Acquire) == PeerState::New as u8 {
                        engine.host_refresh = Some(HostRefresh::spawn(refresh));
                    }
                    Ok(())
                })
                .await?;
        }
        if !local_input {
            rtc_pair(
                pair,
                RtcPairEvent::TransportCreated,
            );
        }
        Ok((handle, rx))
    }
    pub async fn close(mut self) {
        let _ = self.tx.send(Command::Stop).await;
        let _ = (&mut self.task).await;
    }
    /// Resolves once the pump task has ended for any reason, including panic
    /// and abort: that task owns the only command receiver.
    pub async fn stopped(&self) {
        self.tx.closed().await;
    }
}
// Engines hold command senders, so the pump would never see its channel close.
impl Drop for Runtime {
    fn drop(&mut self) {
        self.task.abort();
    }
}
fn reader_finished(
    completion: Result<(tokio::task::Id, ()), tokio::task::JoinError>,
    sockets: &mut Vec<Socket>,
    engines: &mut HashMap<Uuid, Box<Engine>>,
) -> tokio::task::Id {
    let task = match completion { Ok((id, ())) => id, Err(error) => error.id() };
    if let Some(index) = sockets.iter().position(|s| s.task.id() == task) {
        let reader = sockets.swap_remove(index);
        for engine in engines.values_mut() {
            if let Some(index) = engine.sockets.iter().position(|s| Arc::ptr_eq(s, &reader.socket)) {
                if !engine.retire_unused_preparation(index, reader.owner) {
                    engine.fail(TransportFailure::UdpReaderStopped);
                }
            } else {
                engine.retire_turn_endpoint(turn::Key::Udp(Arc::as_ptr(&reader.socket) as usize));
            }
        }
    }
    task
}

fn add_reader(
    readers: &mut JoinSet<()>,
    sockets: &mut Vec<Socket>,
    socket: Arc<UdpIo>,
    owner: Option<(Uuid, Uuid)>,
    network: mpsc::Sender<Datagram>,
) {
    let reader = socket.clone();
    let task = readers.spawn(async move {
        let mut buffer = vec![0; 65536];
        loop {
            if reader.socket.readable().await.is_err() {
                break;
            }
            let mut meta = [noq_udp::RecvMeta::default()];
            let mut bufs = [std::io::IoSliceMut::new(&mut buffer)];
            match reader.socket.try_io(tokio::io::Interest::READABLE, || {
                #[cfg(test)]
                match reader.read_fault.swap(0, Ordering::Relaxed) {
                    1 => return Err(std::io::Error::other("injected UDP read failure")),
                    2 => panic!("injected UDP reader panic"),
                    _ => {}
                }
                reader
                    .state
                    .recv((&reader.socket).into(), &mut bufs, &mut meta)
            }) {
                Ok(_) => {
                    let Ok(local) = reader.local_addr() else {
                        break;
                    };
                    let Some(ip) = meta[0]
                        .dst_ip
                        .or_else(|| (!local.ip().is_unspecified()).then_some(local.ip()))
                    else {
                        continue;
                    };
                    for bytes in buffer[..meta[0].len].chunks(meta[0].stride.max(1)) {
                        let packet = Datagram {
                            socket: Arc::downgrade(&reader),
                            owner,
                            source: meta[0].addr,
                            destination: SocketAddr::new(ip, local.port()),
                            at: Instant::now(),
                            bytes: bytes.to_vec(),
                        };
                        if network.send(packet).await.is_err() {
                            return;
                        }
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::Interrupted
                            | std::io::ErrorKind::ConnectionRefused
                            | std::io::ErrorKind::ConnectionReset
                            | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                Err(_) => break,
            }
        }
    });
    sockets.push(Socket {
        socket,
        owner,
        task,
    });
}

impl Transport {
    pub(super) fn candidate_source(&self) -> Option<Arc<()>> {
        self.initial_candidates.upgrade()
    }
    #[cfg(test)]
    pub(super) async fn observe_ice_states(&self, states: Arc<Mutex<Vec<str0m::IceConnectionState>>>) -> Result<()> {
        self.call(move |e| { e.test_ice_states = Some(states); Ok(()) }).await
    }
    #[cfg(test)]
    pub(super) async fn gathering_snapshot(&self) -> Result<(String, bool)> {
        self.call(|e| {
            let selected = e.peer_stats.as_ref().and_then(|stats| stats.selected_candidate_pair.as_ref())
                .map(|pair| (pair.local.addr, pair.remote.addr));
            let prepared = e.prepared_path.as_ref().map(|path| path.endpoints);
            Ok((format!("instance={} alive={} consent={} prepared={:?} selected={selected:?} next_sdk_wake_ms={}",
                e.handle.instance, e.rtc.is_alive(), e.rtc.has_send_consent(), prepared,
                e.deadline.saturating_duration_since(Instant::now()).as_millis()),
                selected.is_some() && selected == prepared))
        }).await
    }
    #[cfg(not(target_os = "android"))]
    async fn refresh_host_candidates(
        self,
        mut monitor: n0_watcher::Direct<netwatch::interfaces::State>,
        sockets: Vec<SocketAddr>,
        mut seen: HashSet<SocketAddr>,
    ) {
        use n0_watcher::Watcher;
        while seen.len() < super::MAX_ICE_CANDIDATES {
            let Ok(state) = monitor.updated().await else {
                return;
            };
            let interface_addresses = || state
                .interfaces
                .values()
                .filter(|iface| iface.is_up())
                .map(|iface| iface.addrs());
            let candidates = sockets.iter().flat_map(|socket| {
                host_candidates(*socket, interface_addresses()).unwrap_or_default()
            });
            let remaining = super::MAX_ICE_CANDIDATES - seen.len();
            let fresh: Vec<_> = candidates
                .into_iter()
                .filter(|candidate| seen.insert(candidate.addr()))
                .take(remaining)
                .collect();
            if fresh.is_empty() {
                continue;
            }
            let Some(source) = self.candidate_source() else { return };
            let updated = self.tx.send(Command::RefreshedHosts(self.pair, self.instance, fresh, source)).await;
            if updated.is_err() {
                return;
            }
        }
    }
    pub(super) async fn connection_metrics(&self) -> Result<TransportMetrics> {
        self.call(|engine| Ok(engine.connection_metrics())).await
    }
    async fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Engine) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (done, reply) = oneshot::channel();
        self.tx
            .send(Command::Run(
                self.pair,
                self.instance,
                Box::new(move |e| {
                    let _ = done.send(f(e));
                }),
            ))
            .await
            .map_err(|_| anyhow!("transport closed"))?;
        reply.await.context("transport retired")?
    }
    #[cfg(test)]
    pub async fn stable(&self) -> bool {
        self.call(|e| Ok(e.remote && e.pending.is_none()))
            .await
            .unwrap_or(false)
    }
    pub async fn offer(&self) -> Result<Option<Description>> {
        self.call(|e| {
            ensure!(e.pending.is_none(), "pending transport offer");
            // Browser addTrack can send on one of our offered media sections.
            // Output retirement/reuse owns only that section's sending half.
            let receiving: HashSet<_> = e.outputs.values().filter_map(|out| out.mid)
                .filter(|mid| e.remote_media.get(mid).map_or_else(
                    || e.rtc.media(*mid).is_some_and(|m| m.direction().is_receiving()),
                    |remote| remote.receive_requested,
                )).collect();
            let mut changes = e.rtc.sdp_api();
            for (mid, remote) in &e.remote_media {
                if remote.flow_id.is_some() && !e.outputs.values().any(|out| out.mid == Some(*mid)) {
                    let direction = if remote.receive_requested { Direction::RecvOnly } else { Direction::Inactive };
                    changes.set_direction(*mid, direction);
                }
            }
            for channel in e.channels.values_mut().filter(|c| c.id.is_none()) {
                channel.id = Some(changes.add_channel_with_config(channel.config.clone()));
            }
            // Match the Browser's initial data offer. Agree on bundled RTP
            // extension IDs before audio and video can be offered concurrently.
            if !e.remote && !e.events.local() && !e.channels.is_empty() && e.outputs.is_empty() {
                changes.add_media(MediaKind::Audio, Direction::Inactive, None, None, None);
            }
            for output in e.outputs.values_mut() {
                if let Some(mid) = output.mid {
                    if output.carrier_supply {
                        if output.retired {
                            changes.stop_media(mid);
                        }
                        continue;
                    }
                    let direction = match (output.retired, receiving.contains(&mid)) {
                        (true, true) => Direction::RecvOnly,
                        (true, false) => Direction::Inactive,
                        (false, true) => Direction::SendRecv,
                        (false, false) => Direction::SendOnly,
                    };
                    changes.set_direction(mid, direction);
                } else if !output.retired {
                    let mut simulcast = str0m::media::Simulcast::new();
                    for rid in &output.rids {
                        if !rid.is_empty() {
                            simulcast.add_send_layer(str0m::media::SimulcastLayer::new(rid));
                        }
                    }
                    output.mid = Some(changes.add_media(
                        output.kind,
                        if output.carrier_supply { Direction::Inactive } else { Direction::SendOnly },
                        Some(output.stream.clone()),
                        None,
                        (!simulcast.send.is_empty()).then_some(simulcast),
                    ));
                    output.since = Instant::now();
                }
            }
            let Some((offer, pending)) = changes.apply() else {
                return Ok(None);
            };
            e.pending = Some(pending);
            Ok(Some(Description {
                kind: "offer".into(),
                sdp: Some(local_sdp(&offer)),
            }))
        })
        .await
    }
    pub async fn accept(&self, kind: String, sdp: String) -> Result<Option<Description>> {
        Ok(self.accept_flows(kind, sdp, HashMap::new()).await?.answer)
    }
    pub(super) async fn accept_flows(
        &self,
        kind: String,
        sdp: String,
        bindings: HashMap<String, (Uuid, DeclaredFamily)>,
    ) -> Result<AcceptedMedia> {
        self.call(move |e| {
            let parsed = SdpOffer::from_sdp_string(&sdp)?;
            let mut remote_media = HashMap::new();
            let mut media_mids = Vec::new();
            let mut directions = HashMap::new();
            let mut publisher_directions = Vec::new();
            for line in &parsed.media_lines {
                let mid = line.mid();
                let direction = line.direction();
                if !line.typ.is_media() {
                    continue;
                }
                media_mids.push(mid);
                if e.events.local() {
                    if direction.is_sending() {
                        remote_media.insert(mid, RemoteMedia {
                            stream: "local-input".into(),
                            id: mid.to_string(),
                            flow_id: None,
                            family: None,
                            receive_requested: true,
                        });
                    }
                    continue;
                }

                if let Some(out) = e.outputs.values().find(|out| out.mid == Some(mid) && out.carrier_supply) {
                    let sending = !out.retired && direction == Direction::RecvOnly;
                    let local = if sending { Direction::SendOnly } else { Direction::Inactive };
                    publisher_directions.push((mid, local));
                    directions.insert(mid, local.invert());
                    continue;
                }

                let previous = e.remote_media.get(&mid);
                let msid = line.msid();
                let binding = msid.as_ref()
                    .and_then(|msid| bindings.get(&msid.stream_id).copied());
                let has_local_output = e.outputs.values().any(|out| out.mid == Some(mid));
                let held = kind == "answer"
                    && e.rtc.media(mid).is_some_and(|media| !media.direction().is_receiving());
                let mut declared = None;
                if e.outputs.values().any(|out| out.mid == Some(mid)
                    && !out.retired && out.kind == MediaKind::Video)
                {
                    let receiving = direction.is_sending() && previous.is_none_or(|remote| remote.receive_requested);
                    let local = match (direction.is_receiving(), receiving) {
                        (true, true) => Direction::SendRecv,
                        (true, false) => Direction::SendOnly,
                        (false, true) => Direction::RecvOnly,
                        (false, false) => Direction::Inactive,
                    };
                    publisher_directions.push((mid, local));
                }
                if !has_local_output && line.typ.to_string() == "video" {
                    if let (Some(msid), Some((flow_id, DeclaredFamily::Carrier(family)))) = (&msid, binding) {
                        let previous_supply = e.remote_media.values()
                            .find(|remote| remote.family.is_some() && remote.stream == msid.stream_id);
                        if previous_supply.is_none_or(|remote| remote.flow_id == Some(flow_id) && remote.family == Some(family)) {
                            declared = Some(RemoteMedia {
                                stream: msid.stream_id.clone(),
                                id: msid.track_id.clone(),
                                flow_id: Some(flow_id),
                                family: Some(family),
                                receive_requested: previous.is_some_and(|remote| remote.stream == msid.stream_id
                                    && remote.flow_id == Some(flow_id) && remote.family == Some(family)
                                    && remote.receive_requested),
                            });
                        }
                    }
                }
                if declared.is_none() && !direction.is_sending() {
                    // Inactive SDP may omit MSID. Keep the exact known association
                    // while the declaration still exists and we asked for its mute.
                    declared = previous.filter(|remote| (remote.family.is_some() || held)
                        && msid.as_ref().is_none_or(|msid|
                            msid.stream_id == remote.stream && msid.track_id == remote.id)
                        && bindings.get(&remote.stream).is_some_and(|(flow, family)|
                            Some(*flow) == remote.flow_id && match family {
                                DeclaredFamily::Floor => remote.family.is_none(),
                                DeclaredFamily::Carrier(family) => remote.family == Some(*family),
                                DeclaredFamily::Unsupported => false,
                            }))
                        .cloned();
                }

                if let Some(declared) = declared {
                    if declared.family.is_some() {
                        let receiving = declared.receive_requested && direction.is_sending();
                        directions.insert(mid, if receiving { Direction::SendOnly } else { Direction::Inactive });
                    }
                    remote_media.insert(mid, declared);
                } else {
                    if previous.is_some_and(|remote| remote.family.is_some())
                        || (!has_local_output && direction.is_sending()
                            && matches!(binding, Some((_, DeclaredFamily::Unsupported))))
                    {
                        directions.insert(mid, Direction::Inactive);
                    }
                    if direction.is_sending() && !matches!(binding, Some((_, DeclaredFamily::Carrier(_) | DeclaredFamily::Unsupported))) {
                        if let Some(msid) = msid {
                            let flow_id = binding.map(|(flow, _)| flow);
                            let receive_requested = previous.filter(|remote| remote.stream == msid.stream_id
                                && remote.id == msid.track_id && remote.flow_id == flow_id
                                && remote.family.is_none()).is_none_or(|remote| remote.receive_requested);
                            remote_media.insert(mid, RemoteMedia {
                                stream: msid.stream_id,
                                id: msid.track_id,
                                flow_id,
                                family: None,
                                receive_requested,
                            });
                            if !receive_requested {
                                directions.insert(mid, if direction.is_receiving() {
                                    Direction::RecvOnly
                                } else {
                                    Direction::Inactive
                                });
                            }
                        }
                    }
                }
            }
            let previous = e.rtc.direct_api().local_ice_credentials().ufrag;
            let answer = if kind == "offer" {
                e.pending = None;
                // Apply the owned receive intent without changing the reverse sending half.
                let parsed = if parsed.media_lines.iter().any(|line| directions.get(&line.mid())
                    .is_some_and(|direction| *direction != line.direction()))
                {
                    let mut narrowed = (*parsed).clone();
                    for line in &mut narrowed.media_lines {
                        if let Some(direction) = directions.get(&line.mid()) {
                            if *direction != line.direction() {
                                line.set_direction(*direction);
                            }
                        }
                    }
                    SdpOffer::from(narrowed)
                } else {
                    parsed
                };
                let mut changes = e.rtc.sdp_api();
                // str0m normally ignores a remote request to resume sending on a
                // locally created inactive MID. Apply it to the owned video section.
                for &(mid, direction) in &publisher_directions {
                    changes.set_direction(mid, direction);
                }
                let accepted = changes.accept_offer(parsed);
                e.update_trickle(previous);
                let answer = accepted?;
                Some(Description {
                    kind: "answer".into(),
                    sdp: Some(local_sdp(&answer)),
                })
            } else {
                let pending = e.pending.take().context("answer without pending offer")?;
                let accepted = e.rtc.sdp_api().accept_answer(pending, SdpAnswer::from_sdp_string(&sdp)?);
                e.update_trickle(previous);
                accepted?;
                None
            };
            if !e.events.local() {
                for line in sdp
                    .lines()
                    .filter_map(|line| line.strip_prefix("a=candidate:"))
                {
                    if let Ok(candidate) = Candidate::from_sdp_string(&format!("candidate:{line}"))
                    {
                        e.nat64_candidate(candidate);
                    }
                }
            }
            remote_media.retain(|mid, _| e.rtc.media(*mid).is_some_and(|media| !media.stopped()));
            let replaced = e
                .tracks
                .iter()
                .filter(|(mid, t)| {
                    remote_media.get(mid).is_none_or(|remote| {
                        remote.stream != t.track.stream || remote.id != t.track.id
                            || remote.flow_id != t.track.flow_id || remote.family != t.track.carrier_family
                    })
                })
                .map(|(mid, _)| *mid)
                .collect::<Vec<_>>();
            for mid in replaced {
                e.end_receive_track(mid);
            }
            for mid in media_mids {
                if e.receive_stopped(mid) {
                    e.retire_receive_streams(mid, &[]);
                }
            }
            e.clocks.retain(|stream, _| {
                remote_media
                    .values()
                    .any(|remote| &remote.stream == stream)
            });
            e.remote_media = remote_media;
            e.prune_stats();
            e.remote = true;
            e.outputs.retain(|_, out| {
                !out.retired
                    || out
                        .mid
                        .is_some_and(|mid| e.rtc.media(mid).is_some_and(|m| !m.stopped()))
            });
            for out in e.outputs.values_mut().filter(|out| out.retired) {
                // Direction changes mutate the SDK before the answer arrives.
                // Reuse only after an exchange acknowledges our sender's withdrawal.
                out.reusable = !out.carrier_supply && out.mid.is_some_and(|mid| {
                    e.rtc
                        .media(mid)
                        .is_some_and(|media| !media.disabled() && !media.direction().is_sending())
                });
            }
            if e.outputs.values().any(|o| !o.retired && o.mid.is_none())
                || e.channels.values().any(|c| c.id.is_none())
            {
                e.request_negotiation();
            }
            let mut floors = FloorTracks::default();
            let mut supplies = Vec::new();
            for (&mid, remote) in &e.remote_media {
                if let Some(supply) = remote.supply(mid) {
                    supplies.push(supply);
                } else if let (Some(flow), Some(media)) = (remote.flow_id, e.rtc.media(mid)) {
                    if !media.disabled() {
                        floors.0.entry((flow, media.kind())).or_default().push((mid, remote.id.clone()));
                    }
                }
            }
            Ok(AcceptedMedia { answer, floors, supplies })
        }).await
    }

    pub(super) async fn set_carrier_receiving(&self, supply: CarrierSupply, receiving: bool) -> Result<bool> {
        self.call(move |e| {
            let Some(remote) = e.remote_media.get_mut(&supply.mid) else { return Ok(false) };
            if remote.supply(supply.mid).as_ref() != Some(&supply) || remote.receive_requested == receiving {
                return Ok(false);
            }
            remote.receive_requested = receiving;
            if !receiving {
                // The caller may replace its reader before a pause and resume
                // coalesce into the same SDP exchange.
                e.end_receive_track(supply.mid);
                e.prune_stats();
            }
            e.request_negotiation();
            Ok(true)
        }).await
    }

    pub(super) async fn set_floor_receiving(&self, held: HashSet<(Mid, String)>) -> Result<()> {
        self.call(move |e| {
            let mut changed = false;
            for (mid, remote) in &mut e.remote_media {
                if remote.family.is_some() || remote.flow_id.is_none() {
                    continue;
                }
                let receiving = !held.contains(&(*mid, remote.id.clone()));
                changed |= remote.receive_requested != receiving;
                remote.receive_requested = receiving;
            }
            if changed {
                e.prune_stats();
                e.request_negotiation();
            }
            Ok(())
        }).await
    }

    pub async fn rollback(&self) -> Result<()> {
        self.call(|e| {
            e.pending = None;
            for out in e.outputs.values_mut() {
                if out.mid.is_some_and(|mid| e.rtc.media(mid).is_none()) {
                    out.mid = None;
                }
            }
            e.prune_stats();
            Ok(())
        })
        .await
    }
    pub async fn remote_description(&self) -> bool {
        self.call(|e| Ok(e.remote)).await.unwrap_or(false)
    }
    fn shares(&self, socket: &Arc<UdpIo>) -> bool {
        self.shared_v4
            .as_ref()
            .is_some_and(|base| base.as_ptr() == Arc::as_ptr(socket))
    }
    pub(super) fn shares_ipv4(&self) -> bool {
        self.shared_v4.is_some()
    }
    pub(super) async fn update_gateway(
        &self,
        publisher: &super::mapping::Publisher,
        candidate: Option<Candidate>,
    ) -> Result<()> {
        if let Some(base) = &self.shared_v4 {
            return self
                .tx
                .send(Command::SharedMapped(base.clone(), publisher.clone(), candidate))
                .await
                .map_err(|_| anyhow!("transport closed"));
        }
        let Some(candidate) = candidate else { return Ok(()) };
        self.call(move |e| {
            e.admit_gateway(candidate);
            Ok(())
        })
        .await
    }
    pub(super) async fn selected_direct(&self) -> Result<bool> {
        self.call(|engine| Ok(engine.selected_direct())).await
    }

    pub(super) async fn adopt(&self, prepared: super::preparation::Prepared) -> Result<bool> {
        let (done, ack) = oneshot::channel();
        self.tx.send(Command::Adopt(self.pair, self.instance, prepared, done)).await
            .map_err(|_| anyhow!("transport closed"))?;
        ack.await?
    }

    pub async fn add_candidate(&self, candidate: String) -> Result<()> {
        self.call(move |e| {
            let record = |e: &Engine, outcome| e.trace_pair(RtcPairEvent::OrdinaryRemoteCandidate {
                connection_id: e.handle.instance,
                outcome,
            });
            let candidate = Candidate::from_sdp_string(&candidate).map_err(|error| {
                record(e, OrdinaryRemoteCandidateOutcome::ParseRejected);
                error
            })?;
            e.rtc.add_remote_candidate(candidate.clone());
            record(e, OrdinaryRemoteCandidateOutcome::SubmittedToRtc);
            e.nat64_candidate(candidate);
            Ok(())
        })
        .await
    }

    // Check at the point of handoff. Never await with this lock.
    pub(super) fn if_trickling(&self, ufrag: &str, send: impl FnOnce()) -> bool {
        let Some(window) = self.trickle.upgrade() else { return false };
        let current = window.lock().unwrap();
        if current.as_deref() != Some(ufrag) { return false; }
        send();
        true
    }
    pub(super) async fn current_candidate(&self, ufrag: String, linear: bool) -> bool {
        self.call(move |e| Ok(if linear { e.linear_current(&ufrag) } else {
            e.rtc.direct_api().local_ice_credentials().ufrag == ufrag
        }))
            .await
            .unwrap_or(false)
    }
    pub async fn create_channel(&self, label: &str) -> Result<Arc<Channel>> {
        let token = Uuid::new_v4();
        let config = ChannelConfig {
            label: label.into(),
            ..Default::default()
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let low = Arc::new(Notify::new());
        let closed = Arc::new(AtomicBool::new(false));
        let channel = Arc::new(Channel {
            transport: self.clone(),
            token,
            label: label.into(),
            rx: Arc::new(tokio::sync::Mutex::new(rx)),
            low: low.clone(),
            closed: closed.clone(),
        });
        self.call(move |e| {
            e.channels.insert(
                token,
                ChannelState {
                    id: None,
                    config,
                    tx,
                    pending_bulk: None,
                    low,
                    closed,
                },
            );
            e.request_negotiation();
            Ok(())
        })
        .await?;
        Ok(channel)
    }
    pub async fn add_output(
        &self,
        id: Uuid,
        codec: RtpCodec,
        kind: MediaKind,
        stream: String,
        rids: Vec<String>,
    ) -> Result<(mpsc::Receiver<String>, Arc<Notify>, String)> {
        self.add_output_with_mode(id, codec, kind, stream, rids, false).await
    }

    pub(crate) async fn add_carrier_output(
        &self,
        id: Uuid,
        codec: RtpCodec,
        stream: String,
    ) -> Result<(mpsc::Receiver<String>, Arc<Notify>, String)> {
        ensure!(codec.is_picture_family(), "invalid carrier supply codec");
        self.add_output_with_mode(id, codec, MediaKind::Video, stream, vec![String::new()], true).await
    }

    async fn add_output_with_mode(
        &self,
        id: Uuid,
        codec: RtpCodec,
        kind: MediaKind,
        stream: String,
        rids: Vec<String>,
        carrier_supply: bool,
    ) -> Result<(mpsc::Receiver<String>, Arc<Notify>, String)> {
        self.call(move |e| {
            let (tx, rx) = mpsc::channel(8);
            let writable = Arc::new(Notify::new());
            let companion = e
                .outputs
                .values()
                .any(|out| !out.retired && out.stream == stream);
            // A new flow takes an idle group; its other kind joins the returned
            // stream. MID/MSID/RIDs stay with the negotiated carrier.
            let idle = e.outputs.iter().find_map(|(id, out)| {
                (!carrier_supply && out.reusable
                    && out.kind == kind
                    && out.rids == rids
                    && (out.stream == stream
                        || !companion
                            && e.outputs
                                .values()
                                .filter(|other| other.stream == out.stream)
                                .all(|other| other.reusable)))
                .then_some(*id)
            });
            let (mid, stream) = if let Some(id) = idle {
                let previous = e.outputs.remove(&id).unwrap();
                (previous.mid, previous.stream)
            } else {
                (None, stream)
            };
            e.outputs.insert(
                id,
                Outgoing {
                    carrier_supply,
                    picture: None,
                    since: Instant::now(),
                    codec,
                    kind,
                    stream: stream.clone(),
                    rids,
                    mid,
                    retired: false,
                    reusable: false,
                    feedback: tx,
                    seq: HashMap::new(),
                    video_outputs: HashMap::new(),
                    writable: writable.clone(),
                    waiting: HashSet::new(),
                },
            );
            e.request_negotiation();
            Ok((rx, writable, stream))
        })
        .await
    }
    /// Redirect feedback for a retained outgoing video after its previous task joined.
    pub async fn replace_output_feedback(&self, id: Uuid, source_codec: RtpCodec) -> Result<(mpsc::Receiver<String>, Arc<Notify>, String)> {
        self.call(move |engine| {
            let (rtc, outputs) = (&engine.rtc, &mut engine.outputs);
            let out = outputs.get_mut(&id).context("missing retained output")?;
            ensure!(!out.retired && out.mid.is_some() && out.picture.is_none(), "inactive retained output");
            ensure!(out.video_outputs.get("").and_then(|s| s.codec.as_ref()) == Some(&source_codec),
                "external video encoding changed");
            let media = out.mid.and_then(|mid| rtc.media(mid)).context("missing retained MID")?;
            ensure!(!media.disabled() && media.direction().is_sending()
                && media.send_payload_params().map(codec).any(|p| crate::media::compatible(&source_codec, &p.rtp_codec)),
                "retained MID no longer sends this encoding");
            let (sender, receiver) = mpsc::channel(8);
            out.feedback = sender;
            Ok((receiver, out.writable.clone(), out.stream.clone()))
        }).await
    }
    pub async fn observe_video_readers(
        &self,
        id: Uuid,
        readers: Vec<(String, std::sync::Weak<crate::media::video::Input>)>,
    ) {
        let _ = self.call(move |e| {
            if let Some(out) = e.outputs.get_mut(&id) {
                for (rid, reader) in readers {
                    let video = out.video_outputs.entry(rid).or_default();
                    video.reader = Some(reader);
                }
            }
            Ok(())
        }).await;
    }

    pub async fn picture_output(
        &self,
        id: Uuid,
        input: std::sync::Weak<crate::media::video::Input>,
    ) -> Result<()> {
        self.call(move |e| {
            e.outputs
                .get_mut(&id)
                .context("picture output retired")?
                .picture = Some(input);
            Ok(())
        })
        .await
    }

    pub(super) async fn output_muted(&self, id: Uuid) -> Result<bool> {
        self.call(move |e| Ok(e.outputs.get(&id).is_some_and(|out| {
            !out.retired && !out.carrier_supply && out.kind == MediaKind::Video
                && out.mid.and_then(|mid| e.rtc.media(mid)).is_some_and(|media| {
                    !media.stopped() && !media.disabled() && !media.direction().is_sending()
                })
        }))).await
    }

    pub async fn confirm(&self, id: Uuid) -> Result<Option<Option<Vec<RtpCodecParameters>>>> {
        self.call(move |e| {
            let out = e.outputs.get(&id).context("output retired")?;
            let Some(mid) = out.mid else { return Ok(None) };
            let Some(media) = e.rtc.media(mid) else {
                return Ok(None);
            };
            if !media.direction().is_sending() || media.disabled() {
                return Ok(Some(None));
            }
            let codecs: Vec<_> = media
                .send_payload_params()
                .map(codec)
                .collect();
            Ok(Some((!codecs.is_empty()).then_some(codecs)))
        })
        .await
    }
    #[cfg(test)]
    pub async fn output_codec(&self, id: Uuid, rid: String) -> Result<RtpCodec> {
        self.call(move |e| {
            let output = e.outputs.get(&id).context("output retired")?;
            Ok(output.video_outputs.get(&rid)
                .and_then(|video| video.codec.as_ref())
                .unwrap_or(&output.codec)
                .clone())
        })
        .await
    }
    pub async fn retire_output(&self, id: Uuid) -> Result<()> {
        self.call(move |e| {
            if e.outputs.get(&id).is_some_and(|out| out.mid.is_none()) {
                e.outputs.remove(&id);
            } else if let Some(out) = e.outputs.get_mut(&id) {
                if !out.retired && out.kind == MediaKind::Video {
                    for rid in &out.rids {
                        let count = out.video_outputs.get(rid).map_or(0, |video| video.frames);
                        out.sample_video(e.handle.pair, id, (!rid.is_empty()).then(|| Rid::from(rid.as_str())), true, None);
                        crate::diagnostics::video_output_retired(e.handle.pair, id, rid, count, out.since.elapsed());
                    }
                }
                out.retired = true;
                if let Some(mid) = out.mid {
                    let mut direct = e.rtc.direct_api();
                    let rids = std::iter::once(None).chain(
                        out.rids
                            .iter()
                            .filter(|rid| !rid.is_empty())
                            .map(|rid| Some(Rid::from(rid.as_str()))),
                    );
                    let streams: Vec<_> = rids
                        .filter_map(|rid| {
                            direct
                                .stream_tx_by_mid(mid, rid)
                                .map(|stream| *stream.ssrc())
                        })
                        .collect();
                    for ssrc in streams {
                        direct.remove_stream_tx(ssrc.into());
                    }
                }
            }
            e.prune_stats();
            e.request_negotiation();
            Ok(())
        })
        .await
    }
    pub async fn ended_receivers(&self) -> Result<Vec<String>> {
        self.call(|e| {
            Ok(e.tracks
                .values()
                .filter(|t| {
                    e.receive_ended(t.track.mid)
                })
                .map(|t| t.track.id.clone())
                .collect())
        })
        .await
    }
    /// One complete access unit is admitted atomically against a freshly drained pacer snapshot.
    #[cfg(test)]
    pub async fn write_au(
        &self,
        id: Uuid,
        rid: String,
        actual_codec: RtpCodec,
        packets: Vec<rtp::Packet>,
        wallclock: Instant,
        dimensions: Option<(u32, u32)>,
    ) -> Result<Option<Vec<rtp::Packet>>> {
        self.write_feed_au(None, id, rid, actual_codec, packets, wallclock, dimensions)
            .await
            .map(|(_, pending)| pending)
    }
    /// `(true, None)` admitted the AU; `(false, Some(batch))` returns it for backpressure.
    /// `(false, None)` discards a superseded trial batch without counting it as sent.
    pub async fn write_feed_au(
        &self,
        feed: Option<(crate::media::video::Video, bool)>,
        id: Uuid,
        rid: String,
        actual_codec: RtpCodec,
        packets: Vec<rtp::Packet>,
        wallclock: Instant,
        dimensions: Option<(u32, u32)>,
    ) -> Result<(bool, Option<Vec<rtp::Packet>>)> {
        self.call(move |e| {
            e.drain();
            e.rtc.handle_input(Input::Timeout(Instant::now()))?;
            e.drain();
            let can_send = e.can_send_media();
            let out = e.outputs.get_mut(&id).context("output retired")?;
            ensure!(!out.retired, "output retired");
            let mid = out.mid.context("output not negotiated")?;
            let media = e.rtc.media(mid).context("missing media")?;
            if out.kind == MediaKind::Video && !media.direction().is_sending() && !media.disabled() {
                return Ok((false, None));
            }
            let trial_input = out.picture.as_ref().and_then(|i| i.upgrade());
            let (feed, keyframe) = feed.unzip();
            let scope = trial_input.as_deref().zip(feed.as_ref());
            let trial = match scope {
                Some((input, feed)) => match input.permits_write(feed) {
                    Some(v) => v,
                    None => return Ok((false, None)),
                },
                None if out.picture.is_some() => return Ok((false, None)),
                None => false,
            };
            let selected = media.send_payload_params().map(codec).find(|p| {
                if trial {
                    scope.is_some_and(|(input, feed)| {
                        input.accepts_trial_packet(feed, &actual_codec, &p.rtp_codec)
                    })
                } else {
                    crate::media::compatible(&actual_codec, &p.rtp_codec)
                }
            });
            let Some(selected) = selected else {
                if trial {
                    return Ok((false, None));
                }
                anyhow::bail!("no compatible negotiated codec");
            };
            let pt = selected.payload_type.into();
            let mut direct = e.rtc.direct_api();
            let stream = direct
                .stream_tx_by_mid(mid, (!rid.is_empty()).then(|| Rid::from(rid.as_str())))
                .context("missing RTP writer")?;
            // A negotiated or reused MID may have appeared after the path changed.
            if out.kind == MediaKind::Video {
                stream.set_unpaced(e.unpaced_display);
            }
            // Padding has no media enqueue time and must yield to fresh video.
            // Keep backpressure for unsent media and actual retransmissions.
            use crate::diagnostics::{
                output_elapsed_ms, VideoBlockReason, VideoBlockSample, VideoSendQueueSample,
                VideoWriteSample,
            };
            let since = out.since;
            let video_write = (out.kind == MediaKind::Video)
                .then(|| packets.iter().find(|packet| !packet.payload.is_empty()))
                .flatten()
                .map(|packet| {
                    let rtp_timestamp = packet.header.timestamp;
                    let au_packet_count = packets.len();
                    let au_payload_bytes = packets.iter().map(|packet| packet.payload.len()).sum();
                    move |at| VideoWriteSample {
                        elapsed_ms: output_elapsed_ms(since, at),
                        rtp_timestamp,
                        au_packet_count,
                        au_payload_bytes,
                    }
                });
            let queue = stream.queue_info();
            let first_unsent = queue.and_then(|queue| queue.first_unsent());
            let blocked = if !can_send {
                Some(VideoBlockReason::TransportUnavailable)
            } else if queue.is_none() {
                Some(VideoBlockReason::MissingQueueInfo)
            } else {
                first_unsent.map(|_| VideoBlockReason::UnsentRtp)
            };
            if let Some(reason) = blocked {
                if let Some(write) = video_write {
                    let now = Instant::now();
                    let sdk_queue = queue.map(|queue| VideoSendQueueSample {
                        packet_count: queue.packet_count(),
                        byte_size: queue.byte_size(),
                        oldest_unsent_age_ms: first_unsent.map(|since| output_elapsed_ms(since, now)),
                    });
                    let video = out.video_outputs.entry(rid.clone()).or_default();
                    video.last_blocked = Some(VideoBlockSample {
                        write: write(now),
                        reason,
                        sdk_queue,
                    });
                }
                out.waiting.insert(rid);
                return Ok((false, Some(packets)));
            }
            for packet in packets {
                let seq = out
                    .seq
                    .entry(rid.clone())
                    .or_insert_with(|| u64::from(packet.header.sequence_number).into());
                let current = *seq;
                *seq = (**seq + 1).into();
                stream.write_rtp(
                    RtpWrite::new(
                        pt,
                        current,
                        packet.header.timestamp,
                        wallclock,
                        packet.payload.as_ref(),
                    )
                    .marker(packet.header.marker)
                    .nackable(out.kind == MediaKind::Video),
                );
            }
            if let Some(write) = video_write {
                if let Some((input, feed)) = scope.filter(|_| trial) {
                    input.sent_trial_packet(feed, selected.rtp_codec);
                }
                let video = out.video_outputs.entry(rid).or_default();
                let submitted = write(Instant::now());
                video.submitted_h264_idrs.record(
                    &actual_codec.mime_type, keyframe.unwrap_or(false), dimensions, submitted.au_payload_bytes, submitted.elapsed_ms,
                );
                video.codec = Some(actual_codec);
                video.frames += 1;
                video.last_submitted = Some(crate::diagnostics::VideoSubmittedSample {
                    write: submitted,
                    last_known_dimensions: dimensions,
                    encoding_origin: feed.as_ref().map(|feed| feed.origin()),
                });
                match &feed {
                    Some(feed)
                        if video.feed.as_ref().is_some_and(|current| current.points_to(feed)) => {}
                    feed => video.feed = feed.as_ref().map(crate::media::video::Video::downgrade),
                }
            }
            Ok((true, None))
        })
        .await
    }

    pub async fn close(&self) -> Result<()> {
        let (done, reply) = oneshot::channel();
        self.tx
            .send(Command::Remove(self.pair, self.instance, done))
            .await
            .map_err(|_| anyhow!("pump closed"))?;
        reply.await?;
        Ok(())
    }
}

impl Channel {
    pub(super) fn belongs_to(&self, transport: &Transport) -> bool {
        self.transport.instance == transport.instance
    }
    pub(super) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    pub async fn poll(&self) -> Option<ChannelEvent> {
        let queued = self.rx.lock().await.recv().await?;
        if let Some(mut pending) = queued.after_bulk {
            let _ = pending.changed().await;
        }
        Some(queued.event)
    }
    pub async fn write(
        &self,
        binary: bool,
        bytes: Vec<u8>,
        scope: crate::data::MessageScope,
        input: bool,
    ) -> Result<bool> {
        let token = self.token;
        self.transport
            .call(move |e| {
                if !scope.allowed()
                    || input && e.state.load(Ordering::Acquire) != PeerState::Connected as u8
                {
                    return Ok(true);
                }
                let state = e.channels.get(&token).context("channel retired")?;
                ensure!(!state.closed.load(Ordering::Acquire), "channel closed");
                let mut channel = e
                    .rtc
                    .channel(state.id.context("channel not negotiated")?)
                    .context("channel not open")?;
                Ok(channel.write(binary, &bytes)?)
            })
            .await
    }
    pub async fn close(&self) -> Result<()> {
        self.closed.store(true, Ordering::Release);
        let token = self.token;
        let result = self
            .transport
            .call(move |e| {
                if let Some(c) = e.channels.remove(&token) {
                    if let Some(id) = c.id {
                        e.rtc.direct_api().close_data_channel(id);
                    }
                }
                Ok(())
            })
            .await;
        // Sender removal wakes poll(), which may hold this mutex while waiting.
        // Closed DataLink bindings can retain this handle, so explicitly reclaim
        // the queued vectors/permits even when the transport has already retired.
        let mut receiver = self.rx.lock().await;
        receiver.close();
        while receiver.try_recv().is_ok() {}
        result
    }
}
#[cfg(all(test, feature = "capture"))]
pub(super) fn interrupted_input_track(transport: &Transport, codec: RtpCodec) -> Track {
    let track = Track {
        transport: transport.clone(), flow_id: None, carrier_family: None, mid: "v".into(),
        stream: "fixture".into(), id: "video".into(), kind: MediaKind::Video, rids: vec![],
        first_ssrc: 1, first_codec: RtpCodecParameters { rtp_codec: codec, payload_type: 102 },
        packets: Arc::new(tokio::sync::Mutex::new(mpsc::channel(1).1)),
        encodings: Default::default(), reports: Default::default(),
    };
    // Only this synthetic track's report writer unwinds while holding its lock.
    // The real receive_track -> Track::report call observes the poisoned lock.
    let reports = &track.reports;
    let interrupted: std::thread::Result<()> = std::panic::catch_unwind(|| {
        let _guard = reports.lock().unwrap();
        std::panic::resume_unwind(Box::new("fixture report writer"));
    });
    assert!(interrupted.is_err() && reports.is_poisoned());
    track
}

impl Track {
    pub async fn poll(&self) -> Option<TrackEvent> {
        self.packets.lock().await.recv().await
    }
    pub fn rid(&self, ssrc: u32) -> Option<String> {
        self.encodings
            .lock()
            .unwrap()
            .get(&ssrc)
            .map(|(rid, _)| rid.clone())
    }
    pub fn report(&self, ssrc: u32) -> crate::media::SourceReport {
        Arc::new(Mutex::new(self.reports.lock().unwrap().get(&ssrc).cloned()))
    }
    pub fn presentation(&self, timestamp: u32, ssrc: u32) -> Option<Instant> {
        let (sr, at) = self.reports.lock().unwrap().get(&ssrc)?.clone();
        crate::media::clock::advance(
            at,
            timestamp.wrapping_sub(sr.rtp_time) as i32 as i64,
            u64::from(self.first_codec.rtp_codec.clock_rate),
        )
    }
    pub async fn request_keyframe(&self, ssrc: u32) -> Result<()> {
        self.transport
            .call(move |engine| {
                if let Some(stream) = engine.rtc.direct_api().stream_rx(&ssrc.into()) {
                    stream.request_keyframe(KeyframeRequestKind::Pli);
                }
                Ok(())
            })
            .await
    }
}
// All SSRCs in a stream share one mapping. A wall-clock step changes the
// sender's epoch, but must not change the timeline already used by other
// tracks, cached reports and forwarded frames.
#[derive(Clone, Copy)]
struct ReportAnchor {
    remote: SystemTime,
    local: Instant,
}

impl ReportAnchor {
    // Compare elapsed times rather than report intervals. A long real pause
    // is harmless, and RTCP delivery can jitter or arrive out of order.
    const MAX_SKEW: Duration = Duration::from_secs(2);

    fn project(self, report: Self) -> Option<Instant> {
        let at = match report.remote.duration_since(self.remote) {
            Ok(delta) => self.local.checked_add(delta)?,
            Err(error) => self.local.checked_sub(error.duration())?,
        };
        let skew = at.max(report.local) - at.min(report.local);
        (skew < Self::MAX_SKEW).then_some(at)
    }

    fn time_at(self, at: Instant) -> Option<SystemTime> {
        if at >= self.local {
            self.remote.checked_add(at - self.local)
        } else {
            self.remote.checked_sub(self.local - at)
        }
    }
}

struct SenderClock {
    origin: ReportAnchor,
    active: ReportAnchor,
    pending: Option<ReportAnchor>,
}

impl SenderClock {
    fn new(first: ReportAnchor) -> Self {
        Self { origin: first, active: first, pending: None }
    }

    fn observe(&mut self, report: ReportAnchor, can_reanchor: bool) -> Option<(SystemTime, Instant)> {
        let at = if let Some(at) = self.active.project(report) {
            self.pending = None;
            at
        } else {
            // If the RTP clock is late too, these can be queued reports. Moving
            // the stream origin to their arrival would delay every live frame.
            if !can_reanchor {
                return None;
            }
            // Require a second, advancing report on the new timeline before
            // publishing it. Keep the last good correlation in the meantime.
            let projection = self.pending.and_then(|first| first.project(report).map(|at| (first, at)));
            let Some((candidate, at)) = projection else {
                self.pending = Some(report);
                return None;
            };
            if report.remote <= candidate.remote || report.local <= candidate.local {
                return None;
            }
            let at = at.min(report.local);
            self.active = ReportAnchor { local: at, ..report };
            self.pending = None;
            at
        };
        Some((self.origin.time_at(at)?, at))
    }
}

// A queued report and a clock reset can both arrive seconds behind the
// expected wall clock. Only compare RTP timestamps on the same encoding
// and within half a turn, while their ordering is unambiguous.
fn can_reanchor(
    previous: Option<&(Mid, SourceClockReport, Instant)>,
    feedback: &str0m::media::SenderFeedback,
) -> bool {
    let time = feedback.sender_info.rtp_time;
    let rate = time.frequency();
    // Until the first RTP packet, str0m uses a placeholder frequency.
    if rate == Frequency::SECONDS {
        return false;
    }
    let Some((_, previous, at)) = previous.filter(|(mid, _, _)| *mid == feedback.mid) else {
        return true;
    };
    let elapsed = feedback.received_at.saturating_duration_since(*at);
    if elapsed.as_secs() >= i32::MAX as u64 / u64::from(rate.get()) {
        return true;
    }
    let ticks = (time.numer() as u32).wrapping_sub(previous.rtp_time) as i32;
    if ticks < 0 {
        return false;
    }
    let media = str0m::media::MediaTime::new(ticks as u64, rate);
    elapsed.saturating_sub(media.into()) < ReportAnchor::MAX_SKEW
}

fn ntp(time: SystemTime) -> u64 {
    let d =
        time.duration_since(UNIX_EPOCH).unwrap_or_default() + Duration::from_secs(2_208_988_800);
    (d.as_secs() << 32) | ((u64::from(d.subsec_nanos()) << 32) / 1_000_000_000)
}
fn codec(params: &PayloadParams) -> RtpCodecParameters {
    let spec = params.spec();
    let mime = match spec.codec {
        Codec::Opus => "audio/opus",
        Codec::Av1 => "video/AV1",
        Codec::Vp8 => "video/VP8",
        Codec::H265 => "video/H265",
        Codec::H264 => "video/H264",
        _ => "unsupported",
    };
    let fmtp = if matches!(spec.codec, Codec::H264 | Codec::H265 | Codec::Av1) {
        spec.format.to_string()
    } else {
        String::new()
    };
    RtpCodecParameters {
        rtp_codec: RtpCodec {
            mime_type: mime.into(),
            clock_rate: if spec.codec == Codec::Opus {
                48000
            } else {
                90000
            },
            channels: spec.channels.unwrap_or(0) as u16,
            sdp_fmtp_line: fmtp,
        },
        payload_type: *params.pt(),
    }
}

impl Engine {
    fn remember_shared_host(&mut self, local: SocketAddr) {
        if !self.shared_hosts.contains(&local) {
            self.shared_hosts.push(local);
        }
    }

    fn admit_resumed_candidate(&mut self, candidate: Candidate) {
        if let Some(candidate) = self.rtc.add_local_candidate(candidate).cloned() {
            self.nat64_host(&candidate);
            self.emit(Event::ResumeCandidate(self.handle.pair, self.handle.instance, candidate));
        }
    }

    fn admit_local_candidate(&mut self, candidate: Candidate) -> Option<Candidate> {
        let candidate = self.rtc.add_local_candidate(candidate).cloned()?;
        self.emit(Event::Candidate(self.handle.pair, candidate.clone(), None));
        Some(candidate)
    }

    #[cfg(not(target_os = "android"))]
    fn stop_host_refresh(&mut self) {
        self.refreshed_bases.take();
        if let Some(watcher) = &mut self.host_refresh {
            watcher.stop.take();
        }
    }
    #[cfg(not(target_os = "android"))]
    fn add_refreshed_host_candidates(&mut self, candidates: Vec<Candidate>) -> Vec<Candidate> {
        let mut shared = Vec::new();
        // A queued interface update can arrive after ICE selects its first path.
        if !self.host_refresh.as_ref().is_some_and(|watcher| watcher.stop.is_some()) {
            return shared;
        }
        for candidate in candidates {
            if let Some(candidate) = self.rtc.add_local_candidate(candidate).cloned() {
                let local = candidate.addr();
                if local.is_ipv4() {
                    if let Some(updates) = &self.refreshed_bases {
                        let wildcard = SocketAddr::new(std::net::Ipv4Addr::UNSPECIFIED.into(), local.port());
                        if let Some(socket) = self.sockets.iter().find(|s| s.local_addr().ok() == Some(wildcard)) {
                            let base = discovery::Base { socket: socket.clone(), local };
                            let _ = updates.try_send((base, self.initial_candidates.clone()));
                        }
                    }
                }
                if candidate.addr().is_ipv4() && self.handle.shares_ipv4() {
                    self.remember_shared_host(candidate.addr());
                    shared.push(candidate.clone());
                }
                self.nat64_host(&candidate);
                self.emit(Event::Candidate(self.handle.pair, candidate, None));
            }
        }
        shared
    }
    fn update_trickle(&mut self, previous: String) {
        let current = self.rtc.direct_api().local_ice_credentials().ufrag;
        if previous != current {
            self.gathering = true;
            *self.trickle.lock().unwrap() = Some(current);
        }
    }
    fn finish_trickle(&mut self) {
        if self.gathering {
            self.gathering = false;
            *self.trickle.lock().unwrap() = None;
        }
    }
    fn linear_current(&mut self, ufrag: &str) -> bool {
        self.linear_enabled
            && !self.rtc.is_connected()
            && self.rtc.direct_api().local_ice_credentials().ufrag == ufrag
    }
    fn selected_direct(&self) -> bool {
        self.rtc.consented_send_path().is_some_and(|path| {
            direct_path(path, self.prepared_path.as_ref().map(|p| p.endpoints))
        })
    }

    fn nat64_host(&mut self, candidate: &Candidate) {
        if candidate.kind() == str0m::CandidateKind::Host && candidate.addr().is_ipv6()
            && !candidate.addr().ip().is_loopback()
        {
            if let Some(bootstrap) = &mut self.nat64 {
                bootstrap.has_ipv6 = true;
                bootstrap.start_if_ready(&self.handle);
            }
        }
    }

    fn nat64_candidate(&mut self, candidate: Candidate) {
        let Some(bootstrap) = &mut self.nat64 else {
            return;
        };
        for alias in bootstrap.candidate(candidate) {
            self.rtc.add_remote_candidate(alias);
        }
        bootstrap.start_if_ready(&self.handle);
    }
    async fn close(&mut self) {
        self.finish_trickle();
        #[cfg(not(target_os = "android"))]
        if let Some(mut watcher) = self.host_refresh.take() {
            watcher.stop.take();
            let _ = watcher.task.await;
        }
        self.nat64.take();
        self.connectivity_tasks.shutdown().await;
        self.turn_setup.close();
        while self.turn_setup.try_recv().is_ok() {}
        self.close_turn();
        self.discovery_routes.clear();
        self.state.store(PeerState::Closed as u8, Ordering::Release);
        self.rtc.disconnect();
        self.udp_send_failures
            .flush((!self.events.local()).then_some(self.handle.pair));
        self.tracks.clear();
        if let EventTarget::Local { ended, .. } = &self.events {
            let unfinished = ended.borrow().is_none();
            if unfinished {
                ended.send_replace(Some(Ok(())));
            }
        }
    }

    fn local_input_allows(&self, ip: std::net::IpAddr) -> bool {
        self.sockets.iter().any(|socket| socket.local_addr().is_ok_and(|a| a.ip() == ip))
    }
    fn admit_gateway(&mut self, candidate: Candidate) {
        if self.handle.shares_ipv4() && !self.shared_hosts.contains(&candidate.local()) { return; }
        if let Some(candidate) = self.rtc.add_local_candidate(candidate).cloned() {
            self.trace_pair(RtcPairEvent::GatewayCandidateAdmitted);
            self.emit(Event::Candidate(self.handle.pair, candidate, None));
        }
    }
    fn receive(
        &mut self,
        at: Instant,
        source: SocketAddr,
        destination: SocketAddr,
        bytes: &[u8],
    ) -> bool {
        if self.events.local()
            && (!self.local_input_allows(source.ip()) || !self.local_input_allows(destination.ip()))
        {
            return false;
        }
        let Ok(contents) = bytes.try_into() else {
            return false;
        };
        let input = Input::Receive(
            at,
            Receive {
                proto: Protocol::Udp,
                source,
                destination,
                contents,
            },
        );
        if !self.rtc.accepts(&input) {
            return false;
        }
        #[cfg(test)]
        if bytes.len() >= 20
            && bytes[0] & 0xc0 == 0
            && bytes[4..8] == [0x21, 0x12, 0xa4, 0x42]
            && (self.test_drop_stun || self.test_drop_stun_responses && bytes[0] == 1)
        {
            return true;
        }
        if let Err(error) = self.rtc.handle_input(input) {
            log::warn!("Native str0m input: {error}");
        }
        #[cfg(test)]
        if let Some(observer) = &self.test_received_rtp {
            // RFC 5761 RTP/RTCP demux: RTP v2 has version bits == 2 and PT outside 64..=95.
            if bytes.len() >= 12
                && (bytes[0] >> 6) == 2
                && !(64..=95).contains(&(bytes[1] & 0x7f))
            {
                let ts = u32::from_be_bytes(bytes[4..8].try_into().unwrap());
                let ssrc = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
                let _ = observer.try_send((ssrc, ts));
            }
        }
        true
    }
    fn selected_udp_path(&self) -> Option<(SocketAddr, SocketAddr)> {
        let path = self.rtc.consented_send_path()?;
        (path.protocol == Protocol::Udp).then_some((path.source, path.destination))
    }

    fn send_failed(&mut self, source: SocketAddr, destination: SocketAddr, error: &std::io::Error) {
        // A new nomination can precede its first PeerStats observation.
        let selected = self.selected_udp_path();
        let report = self.udp_send_failures.record(source, destination, error, selected);
        if error.kind() == std::io::ErrorKind::WouldBlock {
            return;
        }
        if selected == Some((source, destination)) {
            self.source_error = selected;
        }
        if let Some(level) = report {
            log::log!(target: "piik.rtc", level, "Native str0m UDP send: {error}");
        }
    }

    fn can_send_media(&self) -> bool {
        PeerState::established(self.state.load(Ordering::Acquire))
            && self.rtc.has_send_consent()
    }

    fn check_source(&mut self) {
        let Some((source, destination)) = self.source_error else {
            return;
        };
        if self.selected_udp_path() != Some((source, destination)) {
            self.source_error = None;
            return;
        }
        if !PeerState::established(self.state.load(Ordering::Acquire)) {
            return;
        }
        self.check_source_address(source);
    }

    pub(super) fn gateway_source_unavailable(ip: std::net::IpAddr) -> bool {
        Self::source_unavailable(SocketAddr::new(ip, 0), Self::bind_source)
    }

    fn bind_source(source: SocketAddr) -> std::io::Result<()> {
        std::net::UdpSocket::bind(source).map(drop)
    }

    fn source_unavailable(mut source: SocketAddr, bind: impl FnOnce(SocketAddr) -> std::io::Result<()>) -> bool {
        // A local bind also recognizes usable addresses outside interface enumeration
        // (e.g. a configured loopback alias). Other bind errors are inconclusive.
        source.set_port(0);
        bind(source).is_err_and(|error| error.kind() == std::io::ErrorKind::AddrNotAvailable)
    }

    fn check_source_address(&mut self, source: SocketAddr) {
        if Self::source_unavailable(source, Self::bind_source) {
            self.fail(TransportFailure::SendSourceUnavailable);
        }
    }

    fn report_connection(&mut self, state: PeerState) {
        if self.state.swap(state as u8, Ordering::AcqRel) == state as u8 {
            return;
        }
        if state != PeerState::Connected {
            self.send_since = Instant::now();
            self.send_window = None;
        }
        if self.reported {
            self.publish_estimate();
        }
        if !self.emit(Event::State(self.handle.pair, state)) {
            self.fail(TransportFailure::ConnectionEventUnavailable);
        }
    }

    fn fail(&mut self, reason: TransportFailure) {
        self.finish_trickle();
        self.nat64.take();
        if matches!(self.state.load(Ordering::Acquire), state if state == PeerState::Failed as u8 || state == PeerState::Closed as u8)
        {
            return;
        }
        self.trace_pair(RtcPairEvent::TransportFailed { reason });
        self.source_error = None;
        self.rtc.disconnect();
        self.state.store(PeerState::Failed as u8, Ordering::Release);
        self.emit(Event::State(self.handle.pair, PeerState::Failed));
    }

    fn close_turn(&mut self) {
        for endpoint in self.turn.values_mut() {
            endpoint.close(&mut self.udp_send_failures.turn);
        }
        self.turn.clear();
    }
    fn drain_turn(&mut self) {
        let keys: Vec<_> = self.turn.keys().copied().collect();
        for key in keys {
            let mut failed = false;
            while let Some(change) = self.turn.get_mut(&key).and_then(|endpoint| endpoint.poll()) {
                match change {
                    turn::Change::Ready(candidate) => {
                        if let Some(candidate) = self.rtc.add_local_candidate(candidate).cloned() {
                            self.emit(Event::Candidate(self.handle.pair, candidate, None));
                        }
                    }
                    turn::Change::Receive(source, destination, bytes, at) => {
                        self.receive(at, source, destination, &bytes);
                    }
                    turn::Change::Failed => {
                        failed = true;
                        break;
                    }
                }
            }
            if !failed {
                failed = self
                    .turn
                    .get_mut(&key)
                    .is_some_and(|endpoint| endpoint.flush(&mut self.udp_send_failures.turn).is_err());
            }
            if failed {
                self.retire_turn_endpoint(key);
            }
        }
    }
    // Adoption registers one host candidate for each appended socket. Base sockets
    // can be shared and have additional mappings. Their reader failure stays fatal.
    fn retire_unused_preparation(&mut self, index: usize, owner: Option<(Uuid, Uuid)>) -> bool {
        if index < self.base_socket_count || owner != Some((self.handle.pair, self.handle.instance)) {
            return false;
        }
        let local = self.sockets[index].bound;
        let Some(path) = self.rtc.consented_send_path() else { return false };
        if path.protocol != Protocol::Udp || path.local_kind == str0m::CandidateKind::Relayed
            || self.sockets[index].serves(path.source) || !self.sockets.iter().any(|s| s.serves(path.source))
        {
            return false;
        }
        let Ok(candidate) = Candidate::host(local, "udp") else { return false };
        if !self.rtc.direct_api().invalidate_candidate(&candidate) {
            return false;
        }
        self.sockets.remove(index);
        self.drain();
        true
    }

    fn retire_turn_endpoint(&mut self, key: turn::Key) {
        if let Some(mut endpoint) = self.turn.remove(&key) {
            if let Some(relay) = endpoint.relay {
                if let Ok(candidate) = Candidate::relayed(relay, endpoint.local(), "udp") {
                    self.rtc.direct_api().invalidate_candidate(&candidate);
                }
            }
            endpoint.close(&mut self.udp_send_failures.turn);
            if let turn::Key::Udp(key) = key {
                self.retired_turn.push(key);
            }
        }
    }
    // The driver reads the latest desired channels and tracks, not each edit.
    // Keep the request on this transport instance even if the event queue is full.
    fn request_negotiation(&self) {
        if !self.events.local() && !self.handle.negotiation_needed.swap(true, Ordering::AcqRel) {
            self.bandwidth_changed.notify_one();
        }
    }

    fn emit(&mut self, event: Event) -> bool {
        #[cfg(not(target_os = "android"))]
        if matches!(
            event,
            Event::State(
                _,
                PeerState::Connected | PeerState::Failed | PeerState::Closed
            )
        ) {
            self.stop_host_refresh();
        }
        self.events.emit(event, &self.overflow)
    }
    // The pacer shares one debt across streams. Switch every video writer on this
    // connection together so a local display cannot starve its sibling preview.
    fn sync_display_pacing(&mut self, unpaced: bool) {
        if self.unpaced_display == unpaced { return; }
        self.unpaced_display = unpaced;
        let mut direct = self.rtc.direct_api();
        for out in self.outputs.values().filter(|out| !out.retired && out.kind == MediaKind::Video) {
            let Some(mid) = out.mid else { continue };
            for rid in &out.rids {
                let rid = (!rid.is_empty()).then(|| Rid::from(rid.as_str()));
                if let Some(stream) = direct.stream_tx_by_mid(mid, rid) {
                    stream.set_unpaced(unpaced);
                }
            }
        }
    }

    fn drain(&mut self) {
        self.drain_turn();
        if self.demand.has_changed().unwrap_or(false) {
            let demand = *self.demand.borrow_and_update();
            self.rtc.bwe().set_bitrate(
                Bitrate::bps(demand.minimum_bps),
                demand.desired,
            );
            self.publish_estimate();
        }
        if self.unpaced_display && !self.rtc.consented_send_path().is_some_and(same_device) {
            self.publish_estimate();
        }
        loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(at)) => {
                    // A restart can retain send consent and stay Connected. Only the
                    // current generation's nominated path closes its trickle window.
                    if self.gathering && self.rtc.consented_send_path().is_some() {
                        self.finish_trickle();
                    }
                    if PeerState::established(self.state.load(Ordering::Acquire))
                        && !self.rtc.has_send_consent()
                    {
                        self.fail(TransportFailure::SendConsentUnavailable);
                        continue;
                    }
                    self.deadline = at;
                    self.drain_turn();
                    for endpoint in self.turn.values_mut() {
                        if let Some(at) = endpoint.deadline() {
                            self.deadline = self.deadline.min(at);
                        }
                    }
                    let can_send = self.can_send_media();
                    for out in self.outputs.values_mut() {
                        let before = out.waiting.len();
                        out.waiting.retain(|rid| {
                            out.mid.is_some_and(|mid| {
                                self.rtc
                                    .direct_api()
                                    .stream_tx_by_mid(
                                        mid,
                                        (!rid.is_empty()).then(|| Rid::from(rid.as_str())),
                                    )
                                    .is_some_and(|stream| {
                                        !can_send
                                            || stream
                                                .queue_info()
                                                .is_none_or(|queue| queue.first_unsent().is_some())
                                    })
                            })
                        });
                        if out.waiting.len() != before {
                            out.writable.notify_waiters();
                        }
                    }
                    break;
                }
                Ok(Output::Transmit(packet)) => {
                    if self.events.local() && !self.local_input_allows(packet.destination.ip()) {
                        continue;
                    }
                    let available = super::MAX_ICE_CANDIDATES.saturating_sub(
                        self.turn
                            .values()
                            .map(|endpoint| endpoint.pending_units())
                            .sum(),
                    );
                    if let Some(endpoint) = self
                        .turn
                        .values_mut()
                        .find(|endpoint| endpoint.relay == Some(packet.source))
                    {
                        if let Err(error) =
                            endpoint.send(packet.destination, packet.contents.to_vec(), available, &mut self.udp_send_failures.turn)
                        {
                            log::warn!("Native TURN output: {error}");
                        }
                        continue;
                    }
                    if let Some(socket) = self.sockets.iter().find(|s| s.serves(packet.source)) {
                        if let Err(error) = socket.state.try_send(
                            (&socket.socket).into(),
                            &noq_udp::Transmit {
                                destination: packet.destination,
                                ecn: None,
                                contents: &packet.contents,
                                segment_size: None,
                                src_ip: Some(packet.source.ip()),
                            },
                        ) {
                            self.send_failed(packet.source, packet.destination, &error);
                        } else if self.source_error == Some((packet.source, packet.destination)) {
                            self.source_error = None;
                        }
                    } else if self.can_send_media()
                        && matches!(packet.contents.first(), Some(20..=63 | 128..=191))
                    {
                        // RFC 7983 section 7. DTLS and RTP/RTCP need a live sender.
                        // ICE probes can outlive a retired candidate.
                        self.fail(TransportFailure::SendSourceUnavailable);
                    }
                }
                Ok(Output::Event(event)) => self.event(event),
                Err(error) => {
                    log::warn!("Native str0m output: {error}");
                    self.fail(TransportFailure::RtcOutputFailed);
                    self.deadline = Instant::now() + Duration::from_secs(3600);
                    break;
                }
            }
        }
    }
    fn trace_pair(&self, event: RtcPairEvent) {
        if !self.events.local() {
            rtc_pair(self.handle.pair, event);
        }
    }
    fn event(&mut self, event: RtcEvent) {
        match event {
            #[cfg(test)]
            RtcEvent::RawPacket(packet) => {
                use str0m::rtp::{rtcp::Rtcp, RawPacket};
                let packet = *packet;
                if let (Some(observer), RawPacket::RtcpRx(Rtcp::Pli(pli))) =
                    (&self.test_received_pli, &packet)
                {
                    let _ = observer.try_send(pli.clone());
                }
                if let Some(observer) = &self.test_raw_packets {
                    let _ = observer.try_send(packet);
                }
            }
            RtcEvent::IceConnectionStateChange(state) => {
                self.ice_disconnected = state.is_disconnected();
                #[cfg(test)]
                if let Some(states) = &self.test_ice_states {
                    states.lock().unwrap().push(state);
                }
                if state.is_connected() {
                    self.linear_enabled = false;
                    self.nat64.take();
                    #[cfg(not(target_os = "android"))]
                    self.stop_host_refresh();
                    self.trace_pair(RtcPairEvent::IceConnected);
                } else if state.is_disconnected() {
                    self.trace_pair(RtcPairEvent::IceDisconnected);
                }
                if state.is_disconnected() && PeerState::established(self.state.load(Ordering::Acquire)) {
                    if !self.rtc.has_send_consent() {
                        self.fail(TransportFailure::SendConsentUnavailable);
                    } else {
                        self.report_connection(PeerState::Disconnected);
                    }
                } else if state.is_connected() && self.rtc.is_connected() {
                    self.report_connection(PeerState::Connected);
                }
            }
            RtcEvent::Connected => {
                self.trace_pair(RtcPairEvent::TransportConnected);
                self.nat64.take();
                self.report_connection(PeerState::Connected);
            }
            RtcEvent::Closed => {
                self.finish_trickle();
                self.trace_pair(RtcPairEvent::TransportClosed);
                self.nat64.take();
                self.state.store(PeerState::Closed as u8, Ordering::Release);
                self.emit(Event::State(self.handle.pair, PeerState::Closed));
            }
            RtcEvent::ChannelOpen(id, label) => {
                let config = self
                    .rtc
                    .channel(id)
                    .and_then(|c| c.config().cloned())
                    .unwrap_or_default();
                if !config.ordered || config.reliability != Reliability::Reliable {
                    self.rtc.direct_api().close_data_channel(id);
                    return;
                }
                if let Some(channel) = self.channels.values_mut().find(|c| c.id == Some(id)) {
                    let _ = channel.push(ChannelEvent::Open, &self.receive_memory);
                } else {
                    // A remote DCEP open is announced once. Reset an unclaimed stream
                    // so its creator observes closure and can reopen the lane.
                    let EventTarget::Peer(events) = &self.events else {
                        self.rtc.direct_api().close_data_channel(id);
                        return;
                    };
                    let Ok(slot) = events.try_reserve() else {
                        if matches!(Lane::from_label(&label), Some(Lane::Control | Lane::Bulk)) {
                            self.overflow.store(true, Ordering::Release);
                        }
                        self.rtc.direct_api().close_data_channel(id);
                        return;
                    };
                    // A pull can follow DCEP on the surviving control lane before
                    // the driver installs the bulk lane. Preserve that order in
                    // the control FIFO without routing messages through the driver.
                    let installed = (Lane::from_label(&label) == Some(Lane::Bulk)).then(|| {
                        let (done, pending) = watch::channel(());
                        // Only the driver knows which of two competing control
                        // channels it will keep. A later announcement supersedes
                        // an unconsumed one in driver order.
                        for control in self.channels.values_mut().filter(|c| {
                            Lane::from_label(&c.config.label) == Some(Lane::Control)
                                && !c.closed.load(Ordering::Acquire)
                        }) {
                            control.pending_bulk = Some(pending.clone());
                        }
                        done
                    });
                    let token = Uuid::new_v4();
                    let (tx, rx) = mpsc::unbounded_channel();
                    let low = Arc::new(Notify::new());
                    let closed = Arc::new(AtomicBool::new(false));
                    let mut state = ChannelState {
                        id: Some(id),
                        config,
                        tx,
                        pending_bulk: None,
                        low: low.clone(),
                        closed: closed.clone(),
                    };
                    let _ = state.push(ChannelEvent::Open, &self.receive_memory);
                    self.channels.insert(token, state);
                    slot.send(Event::Channel(
                        self.handle.pair,
                        Arc::new(Channel {
                            transport: self.handle.clone(),
                            token,
                            label,
                            rx: Arc::new(tokio::sync::Mutex::new(rx)),
                            low,
                            closed,
                        }),
                        installed,
                    ));
                }
                if let Some(mut channel) = self.rtc.channel(id) {
                    channel.set_buffered_amount_low_threshold(0);
                }
            }
            RtcEvent::ChannelData(data) => {
                if let Some(channel) = self.channels.values_mut().find(|c| c.id == Some(data.id)) {
                    if channel
                        .push(ChannelEvent::Message(data.data), &self.receive_memory)
                        .is_err()
                    {
                        self.rtc.direct_api().close_data_channel(data.id);
                    }
                }
            }
            RtcEvent::ChannelClose(id) => {
                if let Some(c) = self.channels.values_mut().find(|c| c.id == Some(id)) {
                    c.closed.store(true, Ordering::Release);
                    c.low.notify_waiters();
                    let _ = c.push(ChannelEvent::Close, &self.receive_memory);
                }
            }
            RtcEvent::ChannelBufferedAmountLow(_) => {
                for c in self.channels.values() {
                    c.low.notify_waiters();
                }
            }
            RtcEvent::PeerStats(stats) => {
                self.udp_send_failures
                    .flush((!self.events.local()).then_some(self.handle.pair));
                let path = |stats: &PeerStats| {
                    stats
                        .selected_candidate_pair
                        .as_ref()
                        .map(|pair| (pair.protocol, pair.local.addr, pair.remote.addr))
                };
                let selected = path(&stats);
                let previous_path = self.peer_stats.as_ref().and_then(path);
                self.send_window = self.peer_stats.as_ref()
                    .filter(|previous| {
                        previous.timestamp >= self.send_since
                            && selected.is_some()
                            && previous_path == selected
                    })
                    .and_then(|previous| SendRate::between(
                        (previous.timestamp, previous.bytes_tx),
                        (stats.timestamp, stats.bytes_tx),
                    ));
                if previous_path != selected {
                    self.send_since = stats.timestamp;
                    if let Some((_, local, remote)) = selected {
                        self.trace_pair(RtcPairEvent::SelectedPair {
                            ipv6: local.is_ipv6(),
                            local_address: local,
                            remote_address: remote,
                        });
                    }
                }
                if let Some(path) = &mut self.prepared_path {
                    let (local, remote) = path.endpoints;
                    let current = selected == Some((Protocol::Udp, local, remote));
                    if path.reported != current {
                        let event = Event::PreparedPath(self.handle.pair, self.handle.instance, Arc::downgrade(&path.lifetime), current);
                        if self.events.emit(event, &self.overflow) {
                            path.reported = current;
                        }
                    }
                }
                self.peer_stats = Some(stats.clone());
                // Recheck continuing selected-path errors on the existing SDK observation.
                // An address still assigned during a route outage can disappear later.
                self.check_source();
                // PeerStats.rtt is str0m's matched TWCC feedback, separate from ICE RTT.
                // The egress loss sample excludes packets sent more than one second ago.
                let first_feedback = !self.reported && stats.rtt.is_some();
                self.reported |= first_feedback;
                if previous_path != selected || first_feedback {
                    self.publish_estimate();
                }
            }
            RtcEvent::MediaIngressStats(stats) => {
                if self.active_ingress(&stats) {
                    self.ingress_stats.insert((stats.mid, stats.rid), stats);
                }
            }
            RtcEvent::MediaEgressStats(stats) => {
                if let Some((id, out)) = self.egress_owner(&stats) {
                    let rid = stats.rid.as_deref().unwrap_or("");
                    let video = out.video_outputs.get(rid);
                    let codec = video
                        .and_then(|video| video.codec.as_ref())
                        .unwrap_or(&out.codec)
                        .clone();
                    let video_output = (out.kind == MediaKind::Video).then(|| {
                        video
                            .map(|video| VideoOutput {
                                frames: video.frames,
                                dimensions: video.last_submitted.and_then(|sample| sample.last_known_dimensions),
                                encoder: video.feed.as_ref().and_then(|feed| feed.upgrade())
                                    .and_then(|feed| feed.implementation()),
                            })
                            .unwrap_or_default()
                    });
                    let key = (stats.mid, stats.rid);
                    let previous = self.egress_stats.get(&key)
                        .filter(|metric| metric.output == *id);
                    let rate = previous.map(|previous| &previous.stats)
                        .filter(|previous| previous.timestamp >= out.since)
                        .and_then(|previous| {
                            // str0m estimates and samples egress in RTP payload bytes.
                            SendRate::between(
                                (previous.timestamp, previous.bytes),
                                (stats.timestamp, stats.bytes),
                            )
                        });
                    if video_output.is_some() {
                        out.sample_video(self.handle.pair, *id, stats.rid, false, self.video_send_window(out.since, rate));
                    }
                    let sent = previous.is_some_and(|metric| metric.sent)
                        || rate.is_some_and(|rate| rate.bps > 0);
                    self.egress_stats.insert(key, EgressMetric {
                        output: *id, sent, stats, codec, video_output, rate,
                    });
                }
            }
            RtcEvent::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => {
                self.estimate = estimate.as_f64();
                self.publish_estimate();
            }
            RtcEvent::KeyframeRequest(request) => {
                // None identifies the ordinary, unnamed encoding, not all RIDs.
                let rid = request.rid.map(|rid| rid.to_string()).unwrap_or_default();
                for out in self.outputs.values().filter(|out| {
                    !out.retired && out.mid == Some(request.mid) && out.rids.contains(&rid)
                }) {
                    let _ = out.feedback.try_send(rid.clone());
                }
            }
            RtcEvent::SenderFeedback(feedback) => {
                let info = &feedback.sender_info;
                let ssrc = *info.ssrc;
                // A pre-media SR has no RTP/capture correlation yet. Treating its
                // zero RTP origin as the source clock can put the first AU far
                // in the future. A later counter wrap retains its existing SR.
                if info.sender_packet_count == 0 && !self.sender_reports.contains_key(&ssrc) {
                    return;
                }
                let Some(remote) = self.remote_media.get(&feedback.mid) else {
                    return;
                };
                if remote.family.is_some() && !remote.receive_requested {
                    return;
                }
                let report = ReportAnchor { remote: info.ntp_time, local: feedback.received_at };
                let clock = self.clocks.entry(remote.stream.clone())
                    .or_insert_with(|| SenderClock::new(report));
                let fresh = can_reanchor(self.sender_reports.get(&ssrc), &feedback);
                let Some((time, at)) = clock.observe(report, fresh) else { return };
                let sr = SourceClockReport {
                    ssrc,
                    ntp_time: ntp(time),
                    rtp_time: info.rtp_time.numer() as u32,
                };
                self.sender_reports
                    .insert(ssrc, (feedback.mid, sr.clone(), at));
                if let Some(track) = self.tracks.get(&feedback.mid) {
                    track
                        .track
                        .reports
                        .lock()
                        .unwrap()
                        .insert(ssrc, (sr.clone(), at));
                    let _ = track.tx.try_send(TrackEvent::Report(vec![(sr, at)]));
                }
            }
            RtcEvent::RtpPacket(packet) => {
                let ssrc = packet.header.ssrc;
                let Some((mid, rid)) = self
                    .rtc
                    .direct_api()
                    .stream_rx(&ssrc)
                    .map(|s| (s.mid(), s.rid()))
                else {
                    return;
                };
                if self.receive_stopped(mid) {
                    self.rtc.direct_api().remove_stream_rx(ssrc);
                    return;
                }
                let Some(media) = self.rtc.media(mid) else {
                    return;
                };
                let Some(remote) = self.remote_media.get(&mid) else {
                    return;
                };
                if remote.family.is_some() && !remote.receive_requested || !media.direction().is_receiving() {
                    return;
                }
                let kind = media.kind();
                let rids = match media.rids_rx() {
                    Rids::Specific(rids) => rids.iter().map(ToString::to_string).collect(),
                    _ => vec![],
                };
                let Some(params) = media
                    .receive_payload_params()
                    .find(|p| p.pt() == packet.header.payload_type)
                else {
                    return;
                };
                let params = codec(params);
                let ssrc = *ssrc;
                let stats_key = (mid, rid);
                let rid = rid.map(|r| r.to_string()).unwrap_or_default();
                if !self.tracks.contains_key(&mid) {
                    // Padding can precede the first encoded frame under another
                    // negotiated PT. It does not establish a track's media format.
                    if packet.payload.is_empty() {
                        return;
                    }
                    let (tx, rx) = mpsc::channel(4096);
                    let track = Track {
                        transport: self.handle.clone(),
                        flow_id: remote.flow_id,
                        carrier_family: remote.family,
                        mid,
                        stream: remote.stream.clone(),
                        id: remote.id.clone(),
                        kind,
                        rids,
                        first_ssrc: ssrc,
                        first_codec: params.clone(),
                        packets: Arc::new(tokio::sync::Mutex::new(rx)),
                        encodings: Default::default(),
                        reports: Arc::new(Mutex::new(
                            self.sender_reports
                                .iter()
                                .filter(|(_, (m, _, _))| *m == mid)
                                .map(|(ssrc, (_, sr, at))| (*ssrc, (sr.clone(), *at)))
                                .collect(),
                        )),
                    };
                    if !self.emit(Event::Track(self.handle.pair, track.clone())) {
                        return;
                    }
                    self.tracks.insert(
                        mid,
                        TrackState {
                            since: Instant::now(),
                            track,
                            tx,
                        },
                    );
                }
                let track = self.tracks.get(&mid).unwrap();
                if self.events.local() && track.track.first_ssrc != ssrc {
                    return;
                }
                if !packet.payload.is_empty() {
                    let previous = track
                        .track
                        .encodings
                        .lock()
                        .unwrap()
                        .insert(ssrc, (rid, params.clone()));
                    if previous.is_some_and(|(_, old)| old.payload_type != params.payload_type) {
                        self.ingress_stats.remove(&stats_key);
                    }
                }
                let sequence = *packet.seq_no;
                let time = packet.time.numer();
                let packet = rtp::Packet {
                    header: rtp::header::Header {
                        version: 2,
                        padding: packet.header.has_padding,
                        marker: packet.header.marker,
                        payload_type: *packet.header.payload_type,
                        sequence_number: packet.header.sequence_number,
                        timestamp: packet.header.timestamp,
                        ssrc,
                        ..Default::default()
                    },
                    payload: packet.payload.to_vec().into(),
                };
                let _ =
                    track
                        .tx
                        .try_send(TrackEvent::Rtp(packet, sequence, time, params.rtp_codec));
            }
            RtcEvent::MediaChanged(change) => {
                if self.receive_ended(change.mid) {
                    self.end_receive_track(change.mid);
                }
                self.prune_stats();
            }
            _ => {}
        }
    }
    fn receive_ended(&self, mid: Mid) -> bool {
        self.rtc.media(mid).is_none_or(|media| {
            media.stopped() || media.disabled()
                || (!media.direction().is_receiving() && !self.remote_media.get(&mid)
                    .is_some_and(|remote| remote.flow_id.is_some()))
        })
    }

    fn receive_stopped(&self, mid: Mid) -> bool {
        self.rtc
            .media(mid)
            .is_none_or(|media| media.stopped() || media.disabled())
    }

    fn end_receive_track(&mut self, mid: Mid) {
        let mut known = Vec::new();
        if let Some(track) = self.tracks.remove(&mid) {
            known.push(track.track.first_ssrc);
            known.extend(track.track.encodings.lock().unwrap().keys().copied());
            let _ = track.tx.try_send(TrackEvent::End);
        }
        if self.receive_stopped(mid) {
            self.retire_receive_streams(mid, &known);
        }
        self.sender_reports.retain(|_, (report_mid, _, _)| *report_mid != mid);
    }

    fn retire_receive_streams(&mut self, mid: Mid, known: &[u32]) {
        // str0m picks TWCC's media_ssrc from its first remote receive stream.
        // Leaving stopped sections registered lets TWCC reference an SSRC the
        // remote peer already unregistered.
        let rids = self
            .rtc
            .media(mid)
            .map(|media| match media.rids_rx() {
                Rids::Specific(rids) => rids.iter().copied().map(Some).collect::<Vec<_>>(),
                _ => Vec::new(),
            })
            .unwrap_or_default();
        let mut direct = self.rtc.direct_api();
        for &ssrc in known {
            let ssrc = ssrc.into();
            if direct.stream_rx(&ssrc).is_some_and(|stream| stream.mid() == mid) {
                direct.remove_stream_rx(ssrc);
            }
        }
        for rid in std::iter::once(None).chain(rids) {
            while let Some(ssrc) = direct.stream_rx_by_mid(mid, rid).map(|stream| stream.ssrc()) {
                direct.remove_stream_rx(ssrc);
            }
        }
    }

    fn active_ingress(&self, stats: &MediaIngressStats) -> bool {
        self.remote_media.get(&stats.mid).is_some_and(|remote| remote.family.is_none() || remote.receive_requested)
            && self.rtc.media(stats.mid).is_some_and(|media| media.direction().is_receiving())
            && self.tracks.get(&stats.mid).is_some_and(|owner| {
            stats.timestamp >= owner.since
                && match stats.rid {
                    None => owner.track.rids.is_empty(),
                    Some(rid) => {
                        owner.track.rids.contains(&rid.to_string())
                            || owner
                                .track
                                .encodings
                                .lock()
                                .unwrap()
                                .values()
                                .any(|(known, _)| *known == rid.to_string())
                    }
                }
        })
    }
    fn egress_owner(&self, stats: &MediaEgressStats) -> Option<(&Uuid, &Outgoing)> {
        self.outputs.iter().find(|(_, owner)| {
            !owner.retired
                && owner.mid == Some(stats.mid)
                && stats.timestamp >= owner.since
                && match stats.rid {
                    None => owner.rids.iter().all(String::is_empty),
                    Some(rid) => owner.rids.contains(&rid.to_string()),
                }
        })
    }
    fn prune_stats(&mut self) {
        let ingress: Vec<_> = self
            .ingress_stats
            .iter()
            .filter_map(|(key, stats)| (!self.active_ingress(stats)).then_some(*key))
            .collect();
        let egress: Vec<_> = self
            .egress_stats
            .iter()
            .filter_map(|(key, metric)| self.egress_owner(&metric.stats).is_none().then_some(*key))
            .collect();
        for key in ingress {
            self.ingress_stats.remove(&key);
        }
        for key in egress {
            self.egress_stats.remove(&key);
        }
    }

    fn video_send_window(&self, since: Instant, rate: Option<SendRate>) -> Option<crate::diagnostics::VideoSendWindow> {
        let rate = rate?;
        let (window, available_bps) = self.sender_window();
        if rate.from < since || !rate.within(window?) {
            return None;
        }
        Some(crate::diagnostics::VideoSendWindow {
            from_elapsed_ms: crate::diagnostics::output_elapsed_ms(since, rate.from),
            through_elapsed_ms: crate::diagnostics::output_elapsed_ms(since, rate.through),
            payload_bps: rate.bps,
            connection_feedback_seen: self.reported,
            connection_available_bps: available_bps,
        })
    }

    fn sender_window(&self) -> (Option<SendRate>, Option<u64>) {
        let connected = self.state.load(Ordering::Acquire) == PeerState::Connected as u8;
        let window = self.send_window.filter(|_| connected);
        // PeerStats owns the current estimate even when TWCC emits no change event.
        let available_bps = window
            .filter(|_| self.reported)
            .and_then(|_| self.peer_stats.as_ref()?.bwe_tx)
            .map(|estimate| estimate.as_f64())
            .filter(|bps| bps.is_finite() && *bps > 0.0)
            .map(|bps| bps as u64);
        (window, available_bps)
    }

    fn sender_rates(&self) -> TransportSendRates {
        let (window, available_bps) = self.sender_window();
        let mut outputs = HashMap::new();
        let mut observed_video = HashSet::new();
        if let Some(window) = window {
            for (id, output) in self.outputs.iter().filter(|(_, out)| !out.retired) {
                let Some(mid) = output.mid else { continue };
                let total = output.rids.iter().try_fold(0u64, |sum, rid| {
                    let rid = (!rid.is_empty()).then(|| Rid::from(rid.as_str()));
                    let metric = self.egress_stats.get(&(mid, rid))?;
                    let rate = metric.rate.filter(|rate| rate.from >= output.since && rate.within(window))?;
                    if metric.output != *id {
                        return None;
                    }
                    if output.kind == MediaKind::Video && metric.sent {
                        observed_video.insert(*id);
                    }
                    Some(sum.saturating_add(rate.bps))
                });
                if let Some(total) = total.filter(|_| !output.rids.is_empty()) {
                    outputs.insert(*id, total);
                }
            }
        }
        TransportSendRates {
            path: PathRate {
                available_bps,
                sent_bps: window.map(|sample| sample.bps),
            },
            path_since: self.send_since,
            window,
            outputs,
            observed_video,
        }
    }

    fn connection_metrics(&self) -> TransportMetrics {
        let now = Instant::now();
        let time = |at: Instant| {
            at.saturating_duration_since(self.stats_origin)
                .as_secs_f64()
                * 1000.0
        };
        let age = |at: Instant| now.saturating_duration_since(at).as_secs_f64() * 1000.0;
        let mut streams = Vec::new();
        for stats in self
            .ingress_stats
            .values()
            .filter(|stats| self.active_ingress(stats))
        {
            let track = &self.tracks[&stats.mid].track;
            let codec = track
                .encodings
                .lock()
                .unwrap()
                .values()
                .find(|(rid, _)| *rid == stats.rid.map(|rid| rid.to_string()).unwrap_or_default())
                .map(|(_, params)| params.rtp_codec.clone());
            streams.push(TransportStreamMetric {
                stream: track.stream.clone(),
                outgoing: false,
                media: track.kind,
                counters: StreamCounters {
                    output_id: None,
                    video_output: None,
                    send_bps: None,
                    mid: stats.mid.to_string(),
                    rid: stats.rid.map(|rid| rid.to_string()),
                    codec: codec.as_ref().map(|codec| codec.mime_type.clone()),
                    sample_timestamp_ms: time(stats.timestamp),
                    age_ms: age(stats.timestamp),
                    bytes: stats.bytes,
                    packets: stats.packets,
                    rtt_ms: stats.rtt.map(|rtt| rtt.as_secs_f64() * 1000.0),
                    loss_fraction: stats.loss,
                    jitter_ms: codec.filter(|codec| codec.clock_rate > 0).map(|codec| {
                        f64::from(stats.jitter) * 1000.0 / f64::from(codec.clock_rate)
                    }),
                },
            });
        }
        for EgressMetric { stats, codec, video_output, rate, .. } in self.egress_stats.values() {
            let Some((id, output)) = self.egress_owner(stats) else { continue };
            streams.push(TransportStreamMetric {
                stream: output.stream.clone(),
                outgoing: true,
                media: output.kind,
                counters: StreamCounters {
                    output_id: Some(*id),
                    video_output: video_output.clone(),
                    send_bps: rate.map(|window| window.bps),
                    mid: stats.mid.to_string(),
                    rid: stats.rid.map(|rid| rid.to_string()),
                    codec: Some(codec.mime_type.clone()),
                    sample_timestamp_ms: time(stats.timestamp),
                    age_ms: age(stats.timestamp),
                    bytes: stats.bytes,
                    packets: stats.packets,
                    rtt_ms: stats.rtt.map(|rtt| rtt.as_secs_f64() * 1000.0),
                    loss_fraction: stats.loss,
                    jitter_ms: stats
                        .remote
                        .as_ref()
                        .filter(|_| codec.clock_rate > 0)
                        .map(|remote| {
                            f64::from(remote.jitter) * 1000.0 / f64::from(codec.clock_rate)
                        }),
                },
            });
        }
        TransportMetrics {
            connection_id: self.handle.instance,
            relayed: self.rtc.consented_send_path().and_then(relayed),
            sample_timestamp_ms: self.peer_stats.as_ref().map(|stats| time(stats.timestamp)),
            age_ms: self.peer_stats.as_ref().map(|stats| age(stats.timestamp)),
            rtt_ms: self
                .peer_stats
                .as_ref()
                .and_then(|stats| {
                    stats.rtt.or_else(|| {
                        stats.selected_candidate_pair.as_ref()?.current_round_trip_time
                    })
                })
                .map(|rtt| rtt.as_secs_f64() * 1000.0),
            bwe_bps: self.bandwidth.borrow().feedback(),
            streams,
        }
    }
    fn publish_estimate(&mut self) {
        let local = self.demand.borrow().presentation
            && self.state.load(Ordering::Acquire) == PeerState::Connected as u8
            && self.rtc.consented_send_path().is_some_and(same_device);
        let estimate = if !self.reported {
            Estimate::Startup(self.estimate)
        } else if local {
            Estimate::SameDevice(self.estimate)
        } else {
            Estimate::Feedback(self.estimate)
        };
        self.sync_display_pacing(local);
        if self.bandwidth.send_if_modified(|v| {
            if *v == estimate {
                false
            } else {
                *v = estimate;
                true
            }
        }) {
            self.bandwidth_changed.notify_one();
        }
    }
}
