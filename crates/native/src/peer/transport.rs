//! One owned sans-I/O pump. Room/flow policy and bounded producers remain outside it.
use super::metrics::{SendRate, StreamCounters, TransportSendRates, VideoOutput};
use super::{server_udp::ServerUdp, Event};
use crate::diagnostics::{rtc_pair, OrdinaryRemoteCandidateOutcome, RtcPairEvent, TransportFailure};
use crate::media::{MediaKind, RtpCodec, RtpCodecParameters, SourceClockReport};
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
}
impl Estimate {
    pub fn value(self) -> f64 {
        match self {
            Self::Startup(value) | Self::Feedback(value) => value,
        }
    }
    pub fn feedback(self) -> Option<f64> {
        if let Self::Feedback(v) = self {
            Some(v)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BandwidthDemand {
    pub minimum_bps: u64,
    // Preferred capacity to discover; None means unresolved without positive known demand.
    pub desired_bps: Option<u64>,
}

const SPECULATIVE_TURN_DELAY: Duration = Duration::from_secs(3);
const MOBILITY_RESTART_WINDOW: Duration = Duration::from_secs(10);
#[cfg(not(target_os = "android"))]
const INTERFACE_CHANGE_DEBOUNCE: Duration = Duration::from_millis(150);

fn usable_ipv6(v6: std::net::Ipv6Addr) -> bool {
    let s = v6.segments();
    let is_site_local = (s[0] & 0xffc0) == 0xfec0;
    let is_teredo = s[0] == 0x2001 && s[1] == 0x0000;
    let is_6to4 = s[0] == 0x2002;
    let is_documentation =
        (s[0] == 0x2001 && s[1] == 0x0db8) || (s[0] == 0x3fff && (s[1] & 0xf000) == 0);
    !v6.is_unspecified()
        && !v6.is_loopback()
        && !v6.is_multicast()
        && !v6.is_unicast_link_local()
        && !is_site_local
        && !is_teredo
        && !is_6to4
        && !is_documentation
        && v6.to_ipv4().is_none()
}

fn is_private_or_cgnat_v4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_private() || (o[0] == 100 && (o[1] & 0xc0) == 64)
}

fn usable_ip(address: &netwatch::interfaces::IpNet) -> Option<std::net::IpAddr> {
    if matches!(
        address,
        netwatch::interfaces::IpNet::V6 { flags, .. } if flags.tentative || flags.duplicated
    ) {
        return None;
    }
    let ip = address.addr();
    let ok = !ip.is_unspecified()
        && !ip.is_loopback()
        && !matches!(
            ip,
            std::net::IpAddr::V4(v4)
                if v4.is_link_local() || v4.is_multicast() || v4.is_broadcast()
        )
        && !matches!(ip, std::net::IpAddr::V6(v6) if !usable_ipv6(v6));
    ok.then_some(ip)
}

fn usable_ips(state: &netwatch::interfaces::State) -> HashSet<std::net::IpAddr> {
    state
        .interfaces
        .values()
        .filter(|iface| iface.is_up())
        .flat_map(|iface| iface.addrs())
        .filter_map(|address| usable_ip(&address))
        .collect()
}

/// Filter and prioritize usable host IPs for a single interface.
/// For IPv6, groups by the OS-configured prefix `(net.network(), net.prefix_len())`:
/// - When a prefix has at least one non-deprecated temporary address, keeps only its
///   non-deprecated temporary address(es) (RFC 8445 §5.1.1.1 conditional privacy rule,
///   excluding location-tracking stable addresses on the same prefix).
/// - Otherwise keeps all distinct non-deprecated addresses on that prefix, falling back
///   to deprecated addresses only when the prefix has zero non-deprecated addresses.
/// Returns `(ip, deprecated, is_default_iface)` tuples.
fn select_interface_ips(
    addresses: impl Iterator<Item = netwatch::interfaces::IpNet>,
    want_v4: bool,
    is_default_iface: bool,
) -> Vec<(std::net::IpAddr, bool, bool)> {
    if want_v4 {
        let mut seen = HashSet::new();
        let mut kept = Vec::new();
        for address in addresses {
            let Some(ip) = usable_ip(&address) else {
                continue;
            };
            if ip.is_ipv4() && seen.insert(ip) {
                kept.push((ip, false, is_default_iface));
            }
        }
        return kept;
    }
    type PrefixKey = (std::net::Ipv6Addr, u8);
    let mut groups: Vec<(PrefixKey, Vec<(std::net::Ipv6Addr, bool, bool)>)> = Vec::new();
    for address in addresses {
        let Some(std::net::IpAddr::V6(v6)) = usable_ip(&address) else {
            continue;
        };
        let (prefix, deprecated, temporary) = match address {
            netwatch::interfaces::IpNet::V6 { net, flags, .. } => {
                ((net.network(), net.prefix_len()), flags.deprecated, flags.temporary)
            }
            netwatch::interfaces::IpNet::V4(_) => continue,
        };
        let group = if let Some((_, entries)) = groups.iter_mut().find(|(k, _)| *k == prefix) {
            entries
        } else {
            groups.push((prefix, Vec::new()));
            &mut groups.last_mut().unwrap().1
        };
        if let Some(existing) = group.iter_mut().find(|(seen, _, _)| *seen == v6) {
            if (deprecated, !temporary) < (existing.1, !existing.2) {
                *existing = (v6, deprecated, temporary);
            }
        } else {
            group.push((v6, deprecated, temporary));
        }
    }
    let mut kept = Vec::new();
    for (_, entries) in groups {
        let has_active_temp = entries
            .iter()
            .any(|&(_, deprecated, temporary)| !deprecated && temporary);
        let has_active = entries.iter().any(|&(_, deprecated, _)| !deprecated);
        for (v6, deprecated, temporary) in entries {
            let admit = if has_active_temp {
                !deprecated && temporary
            } else if has_active {
                !deprecated
            } else {
                true
            };
            if admit {
                kept.push((std::net::IpAddr::V6(v6), deprecated, is_default_iface));
            }
        }
    }
    kept
}

fn admitted_ips_by_interface<'a, I>(
    default_iface: Option<&str>,
    interfaces: impl IntoIterator<Item = (&'a str, I)>,
) -> HashSet<std::net::IpAddr>
where
    I: Iterator<Item = netwatch::interfaces::IpNet>,
{
    let mut ips = HashSet::new();
    for (name, addrs) in interfaces {
        let is_default = Some(name) == default_iface;
        let addrs: Vec<_> = addrs.collect();
        for want_v4 in [true, false] {
            for (ip, _, _) in select_interface_ips(addrs.iter().cloned(), want_v4, is_default) {
                ips.insert(ip);
            }
        }
    }
    ips
}

fn admitted_ips(state: &netwatch::interfaces::State) -> HashSet<std::net::IpAddr> {
    admitted_ips_by_interface(
        state.default_route_interface.as_deref(),
        state
            .interfaces
            .iter()
            .filter(|(_, iface)| iface.is_up())
            .map(|(name, iface)| (name.as_str(), iface.addrs())),
    )
}

fn build_host_candidates(
    local: SocketAddr,
    mut selected: Vec<(std::net::IpAddr, bool, bool)>,
) -> Vec<Candidate> {
    // Single sort pass feeding str0m's insertion-order default_local_preference
    // (65535, 65533, ... for IPv6; 65534, 65532, ... for IPv4 per RFC 8421).
    selected.sort_by_key(|(ip, deprecated, is_default_iface)| match ip {
        std::net::IpAddr::V4(v4) => (false, is_private_or_cgnat_v4(*v4), !*is_default_iface),
        std::net::IpAddr::V6(v6) => (*deprecated, v6.is_unique_local(), !*is_default_iface),
    });
    let mut seen = HashSet::new();
    // Interface discovery includes addresses the ICE SDK cannot advertise.
    // One such address must not discard the socket's other usable candidates.
    selected
        .into_iter()
        .filter(|(ip, _, _)| seen.insert(*ip))
        .filter_map(|(ip, _, _)| Candidate::host(SocketAddr::new(ip, local.port()), "udp").ok())
        .collect()
}

#[cfg(test)]
fn host_candidates(
    local: SocketAddr,
    interfaces: impl Iterator<Item = netwatch::interfaces::IpNet>,
) -> Result<Vec<Candidate>> {
    if !local.ip().is_unspecified() {
        return Ok(vec![Candidate::host(local, "udp")?]);
    }
    let selected = select_interface_ips(interfaces, local.is_ipv4(), true);
    Ok(build_host_candidates(local, selected))
}

fn host_candidates_by_interface<'a, I>(
    local: SocketAddr,
    default_iface: Option<&str>,
    interfaces: impl IntoIterator<Item = (&'a str, I)>,
) -> Result<Vec<Candidate>>
where
    I: Iterator<Item = netwatch::interfaces::IpNet>,
{
    if !local.ip().is_unspecified() {
        return Ok(vec![Candidate::host(local, "udp")?]);
    }
    let mut ifaces: Vec<_> = interfaces.into_iter().collect();
    ifaces.sort_by_key(|(name, _)| (Some(*name) != default_iface, *name));
    let mut selected = Vec::new();
    for (name, addrs) in ifaces {
        let is_default = Some(name) == default_iface;
        selected.extend(select_interface_ips(addrs, local.is_ipv4(), is_default));
    }
    Ok(build_host_candidates(local, selected))
}

fn host_candidates_from_state(
    local: SocketAddr,
    state: Option<&netwatch::interfaces::State>,
) -> Result<Vec<Candidate>> {
    if !local.ip().is_unspecified() {
        return Ok(vec![Candidate::host(local, "udp")?]);
    }
    let Some(state) = state else {
        return Ok(Vec::new());
    };
    host_candidates_by_interface(
        local,
        state.default_route_interface.as_deref(),
        state
            .interfaces
            .iter()
            .filter(|(_, iface)| iface.is_up())
            .map(|(name, iface)| (name.as_str(), iface.addrs())),
    )
}

#[path = "discovery.rs"]
mod discovery;
#[cfg(target_os = "linux")]
#[path = "local_input_udp.rs"]
mod local_input_udp;
#[path = "nat64.rs"]
mod nat64;
#[path = "remote_punch.rs"]
mod remote_punch;
#[cfg(test)]
#[path = "tests/transport.rs"]
mod tests;
#[path = "turn.rs"]
mod turn;
#[path = "udp_diagnostics.rs"]
mod udp_diagnostics;

type Action = Box<dyn FnOnce(&mut Engine) + Send>;
enum Command {
    Add(
        Uuid,
        Box<Engine>,
        Option<(discovery::Config, turn::Setup)>,
        oneshot::Sender<()>,
    ),
    #[cfg(not(target_os = "android"))]
    RefreshedHosts(Uuid, Uuid, Vec<Candidate>, Arc<()>),
    InterfacesChanged(netwatch::interfaces::State),
    #[cfg_attr(not(test), allow(dead_code))]
    NetworkChanged,
    CheckMobility(Uuid, Uuid),
    SharedMapped(Weak<UdpIo>, Option<Candidate>),
    ObserveAfterResume(Vec<(Uuid, Uuid)>, netwatch::interfaces::State, Vec<discovery::IceServerUrl>),
    CancelResumeObservations,
    TurnReady(Uuid, Uuid),
    Adopt(Uuid, Uuid, super::preparation::Prepared, oneshot::Sender<Result<bool>>),
    DiagnosticMetrics(Vec<(Uuid, Uuid)>, oneshot::Sender<Vec<(Uuid, TransportMetrics, Option<str0m::ConsentedSendPath>)>>),
    Metrics(Vec<(Uuid, Uuid)>, oneshot::Sender<Vec<(Uuid, TransportMetrics)>>),
    SendRates(Vec<(Uuid, Uuid)>, oneshot::Sender<Vec<(Uuid, TransportSendRates)>>),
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
    #[cfg(test)]
    read_fault: AtomicU8,
}
impl UdpIo {
    pub(super) fn new(socket: UdpSocket) -> std::io::Result<Self> {
        let state = noq_udp::UdpSocketState::new((&socket).into())?;
        if state.recv_buffer_size((&socket).into()).unwrap_or(0) < 2 * 1024 * 1024 {
            let _ = state.set_recv_buffer_size((&socket).into(), 2 * 1024 * 1024);
        }
        Ok(Self { socket, state, #[cfg(test)] read_fault: AtomicU8::new(0) })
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
    network_changes: watch::Sender<u64>,
    #[cfg(not(target_os = "android"))]
    interfaces: Arc<tokio::sync::OnceCell<netwatch::netmon::Monitor>>,
    #[cfg(not(target_os = "android"))]
    mobility_watcher: std::sync::OnceLock<JoinHandle<()>>,
    #[cfg(all(test, not(target_os = "android")))]
    pub(super) test_interfaces: Option<n0_watcher::Watchable<netwatch::interfaces::State>>,
    #[cfg(test)]
    pub(super) test_speculative_turn_delay: Option<Duration>,
    #[cfg(test)]
    test_binds: Option<&'static [&'static str]>,
    #[cfg(test)]
    test_codecs: Option<str0m::format::CodecConfig>,
    #[cfg(test)]
    test_received_pli: Option<mpsc::Sender<str0m::rtp::rtcp::Pli>>,
}
#[derive(Clone)]
pub(crate) struct Transport {
    initial_candidates: Weak<()>,
    shared_v4: Option<Weak<UdpIo>>,
    pub(super) pair: Uuid,
    pub(super) turn_possible: bool,
    pub(super) instance: Uuid,
    tx: mpsc::Sender<Command>,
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
    let mut codecs = crate::media::h264_codecs().clone();
    if !local_input && !can_derive_h264 {
        // A transit peer without conversion must receive the common format
        // before it can forward to a child that only negotiates that format.
        let baseline = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        codecs = str0m::format::CodecConfig::new_from_payload_params(
            codecs
                .params()
                .iter()
                .filter(|params| crate::media::compatible(&baseline, &codec(params).rtp_codec))
                .copied()
                .collect(),
        );
    }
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
    dimensions: Option<(u32, u32)>,
    codec: Option<RtpCodec>,
    feed: Option<crate::media::video::WeakVideo>,
    reader: Option<std::sync::Weak<crate::media::video::Input>>,
    last_blocked: Option<crate::diagnostics::VideoBlockSample>,
    last_submitted: Option<crate::diagnostics::VideoWriteSample>,
}

impl Outgoing {
    fn sample_video(&self, pair: Uuid, output: Uuid, rid: Option<Rid>, retired: bool) {
        let video = self.video_outputs.get(rid.as_deref().unwrap_or(""));
        crate::diagnostics::video_admission(crate::diagnostics::VideoAdmission {
            pair,
            output,
            rid,
            output_elapsed_ms: crate::diagnostics::output_elapsed_ms(self.since, Instant::now()),
            admitted_video_aus: video.map_or(0, |video| video.frames),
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
}
struct ChannelState {
    id: Option<ChannelId>,
    config: ChannelConfig,
    tx: mpsc::UnboundedSender<QueuedChannelEvent>,
    low: Arc<Notify>,
    closed: Arc<AtomicBool>,
}
impl ChannelState {
    fn push(&self, event: ChannelEvent, memory: &Arc<Semaphore>) -> Result<(), ()> {
        let permit = if let ChannelEvent::Message(bytes) = &event {
            let charge = bytes
                .capacity()
                .checked_add(RECEIVE_EVENT_MEMORY)
                .ok_or(())?;
            let charge = u32::try_from(charge).map_err(|_| ())?;
            Some(
                memory
                    .clone()
                    .try_acquire_many_owned(charge)
                    .map_err(|_| ())?,
            )
        } else {
            // The SDK's fixed Open/Close lifecycle events retain their allowance
            // independently of data admission, in this same ordered FIFO.
            None
        };
        self.tx
            .send(QueuedChannelEvent {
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
struct TurnGate {
    fire: Option<oneshot::Sender<()>>,
    task: tokio::task::AbortHandle,
}

pub(crate) struct Engine {
    // Each finite candidate provider holds one reference until its result is installed.
    initial_candidates: Arc<()>,
    fixed: bool,
    ice_disconnected: bool,
    ice_restart_pending: bool,
    pending_offer_ice_restart: bool,
    mobility_restart_until: Option<Instant>,
    refresh_connectivity_after_restart: bool,
    ice_servers: Vec<discovery::IceServerUrl>,
    local_candidates: Vec<Candidate>,
    default_route_interface: Option<String>,
    latest_interfaces: Option<netwatch::interfaces::State>,
    #[cfg(all(test, not(target_os = "android")))]
    test_interfaces: Option<n0_watcher::Watchable<netwatch::interfaces::State>>,
    speculative_turn_delay: Duration,
    turn_gate: Option<TurnGate>,
    turn_ready: mpsc::Sender<turn::Endpoint>,
    #[cfg(test)]
    test_drop_stun: bool,
    #[cfg(test)]
    test_drop_stun_responses: bool,
    #[cfg(test)]
    test_ice_states: Option<Arc<Mutex<Vec<str0m::IceConnectionState>>>>,
    #[cfg(test)]
    test_received_pli: Option<mpsc::Sender<str0m::rtp::rtcp::Pli>>,
    #[cfg(test)]
    test_selected_local_ip: Option<std::net::IpAddr>,
    udp_send_failures: udp_diagnostics::UdpSendFailures,
    source_error: Option<SocketAddr>,
    stats_origin: Instant,
    prepared_path: Option<(SocketAddr, SocketAddr)>,
    prepared_selected_reported: bool,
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
    ipv4_bases: Vec<discovery::Base>,
    remote_ice: Option<str0m::IceCreds>,
    ice_controlling: Option<bool>,
    remote_punch: remote_punch::State,
    remote_punch_routes: HashMap<rtc_stun::message::TransactionId, remote_punch::Route>,
    mdns: remote_punch::MdnsState,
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
    clocks: HashMap<String, Arc<Mutex<Option<(SystemTime, Instant)>>>>,
    sender_reports: HashMap<u32, (Mid, SourceClockReport, Instant)>,
    outputs: HashMap<Uuid, Outgoing>,
    pending: Option<SdpPendingOffer>,
    remote: bool,
    remote_media: HashMap<Mid, RemoteMedia>,
    linear_enabled: bool,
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

    pub(super) async fn connection_metrics(
        &self,
        requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportMetrics)>> {
        if requested.is_empty() {
            return Ok(Vec::new());
        }
        let (done, reply) = oneshot::channel();
        self.tx.send(Command::Metrics(requested, done)).await
            .map_err(|_| anyhow!("transport closed"))?;
        reply.await.context("transport metrics interrupted")
    }

    pub(super) async fn diagnostic_metrics(
        &self, requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportMetrics, Option<str0m::ConsentedSendPath>)>> {
        if requested.is_empty() { return Ok(Vec::new()); }
        let (done, reply) = oneshot::channel();
        self.tx.send(Command::DiagnosticMetrics(requested, done)).await
            .map_err(|_| anyhow!("transport closed"))?;
        reply.await.context("transport diagnostics interrupted")
    }

    pub(super) async fn sender_rates(
        &self,
        requested: Vec<(Uuid, Uuid)>,
    ) -> Result<Vec<(Uuid, TransportSendRates)>> {
        if requested.is_empty() {
            return Ok(Vec::new());
        }
        let (done, reply) = oneshot::channel();
        self.tx.send(Command::SendRates(requested, done)).await
            .map_err(|_| anyhow!("transport closed"))?;
        reply.await.context("transport rates interrupted")
    }

    pub fn new(fixed: Option<Arc<ServerUdp>>) -> Self {
        Self::with_mapping(fixed, super::mapping::Mapping::start)
    }

    pub(crate) fn network_changes(&self) -> watch::Receiver<u64> {
        self.network_changes.subscribe()
    }

    /// Notify this runtime that the host's active network changed (e.g. Android ConnectivityManager).
    /// Immediately bumps `network_changes` for signaling fast-probe and refreshes host interfaces
    /// so established non-local engines recover when their selected path or send consent is lost
    /// without disrupting healthy consented paths.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn notify_network_change(&self) {
        if self.fixed.is_some() {
            return;
        }
        self.network_changes.send_modify(|gen| *gen = gen.wrapping_add(1));
        #[cfg(all(test, not(target_os = "android")))]
        if let Some(states) = &self.test_interfaces {
            let _ = self.tx.try_send(Command::InterfacesChanged(states.get()));
            return;
        }
        let _ = self.tx.try_send(Command::NetworkChanged);
    }

    #[cfg(not(target_os = "android"))]
    pub(crate) fn start_mobility_watcher(&self) {
        if self.fixed.is_some() {
            return;
        }
        let _ = self.mobility_watcher.get_or_init(|| {
            let tx = self.tx.clone();
            let network_changes = self.network_changes.clone();
            #[cfg(test)]
            if let Some(states) = &self.test_interfaces {
                let monitor = states.watch();
                return tokio::spawn(run_mobility_watcher(
                    monitor,
                    tx,
                    network_changes,
                    Duration::ZERO,
                ));
            }
            let interfaces = Arc::clone(&self.interfaces);
            tokio::spawn(async move {
                let monitor = match interfaces
                    .get_or_try_init(netwatch::netmon::Monitor::new)
                    .await
                {
                    Ok(monitor) => monitor.interface_state(),
                    Err(error) => {
                        log::warn!("Native interface mobility watcher unavailable: {error}");
                        return;
                    }
                };
                run_mobility_watcher(monitor, tx, network_changes, INTERFACE_CHANGE_DEBOUNCE).await;
            })
        });
    }

    pub(super) fn with_mapping(
        fixed: Option<Arc<ServerUdp>>,
        start_mapping: impl Fn(&Candidate, Transport) -> Option<super::mapping::Mapping>
            + Send
            + 'static,
    ) -> Self {
        let (tx, mut commands) = mpsc::channel::<Command>(64);
        let (network_changes, _) = watch::channel(0u64);
        let network_changes_tx = network_changes.clone();
        let mut os_changes = os_network_changes().subscribe();
        os_changes.borrow_and_update();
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
            let mut gateway: Option<super::mapping::Mapping> = None;
            let mut mapped: Option<Candidate> = None;
            let mut readers = JoinSet::new();
            let mut sockets: Vec<Socket> = vec![];
            let mut engines: HashMap<Uuid, Box<Engine>> = HashMap::new();
            let mut resume: Option<discovery::Resume> = None;
            let mut pending_network_refresh: Option<JoinHandle<netwatch::interfaces::State>> = None;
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
                                if gateway.as_ref().is_some_and(super::mapping::Mapping::finished) {
                                    if let Some(mut retired) = gateway.take() { retired.close().await; }
                                    mapped = None;
                                }
                                if let Some((config, _)) = &connectivity {
                                    for base in config.bases.iter().filter(|b| engine.handle.shares(&b.socket)) {
                                        let Ok(host) = Candidate::host(base.local, "udp") else { continue };
                                        if let Some(mapping) = &gateway {
                                            mapping.observe(&host);
                                        } else {
                                            gateway = start_mapping(&host, engine.handle.clone());
                                        }
                                    }
                                }
                                if let Some(candidate) = &mapped {
                                    engine.admit_gateway(candidate.clone());
                                }
                            }
                            engine.drain(); engines.insert(id,engine);
                            let engine=engines.get_mut(&id).unwrap();
                            if let Some((config,turn))=connectivity {
                                engine.connectivity_tasks.spawn(discovery::gather(engine.handle.clone(), config));
                                if engine.handle.turn_possible {
                                    let delay = engine.speculative_turn_delay;
                                    engine.arm_turn(turn, delay);
                                }
                            }
                            let _=done.send(());
                        }
                        #[cfg(not(target_os = "android"))]
                        Some(Command::RefreshedHosts(id, instance, fresh, _source)) => {
                            if let Some(engine) = engines.get_mut(&id).filter(|e| e.handle.instance == instance) {
                                let shared = engine.add_refreshed_host_candidates(fresh);
                                for host in &shared {
                                    if let Some(mapping) = &gateway {
                                        mapping.observe(host);
                                    } else {
                                        gateway = start_mapping(host, engine.handle.clone());
                                    }
                                }
                                if let Some(candidate) = &mapped {
                                    if shared.iter().any(|host| host.addr() == candidate.local()) {
                                        engine.admit_gateway(candidate.clone());
                                    }
                                }
                                engine.drain();
                            }
                        }
                        Some(Command::InterfacesChanged(state)) => {
                            if fixed_run.is_none() {
                                let (retired, shared) = apply_interfaces_changed(
                                    &mut engines,
                                    &mut gateway,
                                    &mut mapped,
                                    &state,
                                );
                                if let Some(mut retired) = retired {
                                    retired.close().await;
                                }
                                for (host, transport) in shared {
                                    if let Some(mapping) = &gateway {
                                        mapping.observe(&host);
                                    } else {
                                        gateway = start_mapping(&host, transport);
                                    }
                                }
                            }
                        }
                        Some(Command::NetworkChanged) => {
                            if fixed_run.is_none() && pending_network_refresh.is_none() {
                                pending_network_refresh =
                                    Some(tokio::spawn(netwatch::interfaces::State::new()));
                            }
                        }
                        Some(Command::CheckMobility(id, instance)) => {
                            if let Some(engine) = engines.get_mut(&id).filter(|e| {
                                e.handle.instance == instance
                                    && !e.fixed
                                    && !e.events.local()
                                    && e.rtc.is_alive()
                                    && PeerState::established(e.state.load(Ordering::Acquire))
                            }) {
                                if engine.mobility_restart_until.is_some_and(|until| Instant::now() >= until) {
                                    engine.fail(TransportFailure::SendSourceUnavailable);
                                    engine.drain();
                                } else if engine.mobility_restart_until.is_none() {
                                    #[cfg(all(test, not(target_os = "android")))]
                                    let test_state = engine.test_interfaces.as_ref().map(|w| w.get());
                                    #[cfg(not(all(test, not(target_os = "android"))))]
                                    let test_state: Option<netwatch::interfaces::State> = None;
                                    if let Some(state) = test_state {
                                        engine.apply_mobility_check(&state);
                                        engine.drain();
                                    } else {
                                        let handle = engine.handle.clone();
                                        while engine.connectivity_tasks.try_join_next().is_some() {}
                                        engine.connectivity_tasks.spawn(async move {
                                            let state = netwatch::interfaces::State::new().await;
                                            let _ = handle
                                                .call(move |engine| {
                                                    engine.apply_mobility_check(&state);
                                                    Ok(())
                                                })
                                                .await;
                                        });
                                    }
                                }
                            }
                        }
                        Some(Command::SharedMapped(base,candidate)) => {
                            // A retired publisher can have queued a result before close joined it.
                            if candidate.as_ref().is_some_and(|candidate| {
                                gateway.as_ref().and_then(super::mapping::Mapping::base) != Some(candidate.local())
                            }) {
                                continue;
                            }
                            if let Some(socket) = base.upgrade() {
                                for engine in engines.values_mut().filter(|e| e.handle.shares(&socket)) {
                                    mapped.clone_from(&candidate);
                                    if let Some(candidate) = &candidate {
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
                                if engine.add_rtc_local_candidate(local).is_none() { return Ok(false); }
                                engine.sockets.push(socket.clone());
                                add_reader(&mut readers, &mut sockets, socket, Some((id, instance)), network.clone());
                                engine.rtc.add_remote_candidate(remote);
                                engine.prepared_path = Some((local_addr, target.into()));
                                engine.drain();
                                Ok(true)
                            })();
                            let _ = done.send(result);
                        }
                        Some(Command::DiagnosticMetrics(requested, done)) => {
                            let result = requested.into_iter().filter_map(|(id, instance)| {
                                let engine = engines.get(&id).filter(|engine| engine.handle.instance == instance)?;
                                Some((id, engine.connection_metrics(), engine.rtc.consented_send_path()))
                            }).collect();
                            let _ = done.send(result);
                        }
                        Some(Command::Metrics(requested, done)) => {
                            let metrics = requested.into_iter().filter_map(|(id, instance)| {
                                let engine = engines.get(&id)?;
                                (engine.handle.instance == instance).then(|| (id, engine.connection_metrics()))
                            }).collect();
                            let _ = done.send(metrics);
                        }
                        Some(Command::SendRates(requested, done)) => {
                            let rates = requested.into_iter().filter_map(|(id, instance)| {
                                let engine = engines.get(&id)?;
                                if engine.handle.instance != instance || engine.events.local() {
                                    return None;
                                }
                                Some((id, engine.sender_rates()))
                            }).collect();
                            let _ = done.send(rates);
                        }
                        Some(Command::Run(id,instance,action))=>if let Some(engine)=engines.get_mut(&id).filter(|e|e.handle.instance==instance) { action(engine);engine.drain(); },
                        Some(Command::ObserveAfterResume(pairs, interfaces, urls)) => {
                            let mut bases = HashMap::new();
                            let mut surviving = HashSet::new();
                            let addresses = || interfaces.interfaces.values()
                                .filter(|iface| iface.is_up())
                                .flat_map(|iface| iface.addrs());
                            let shared_survives = pairs.iter().any(|(id, instance)| {
                                engines.get(id).is_some_and(|engine| engine.handle.instance == *instance
                                    && engine.handle.shares_ipv4() && engine.rtc.is_alive())
                            });
                            if shared_survives && gateway.as_ref().is_some_and(|mapping| {
                                mapping.finished() || !mapping.base().is_some_and(|base| {
                                    addresses().any(|address| address.addr() == base.ip())
                                })
                            }) {
                                if let Some(mut retired) = gateway.take() { retired.close().await; }
                                mapped = None;
                            }
                            let mut shared = HashMap::new();
                            for (id, instance) in pairs {
                                let Some(engine) = engines.get_mut(&id).filter(|e|
                                    e.handle.instance == instance && !e.events.local() && e.rtc.is_alive()
                                ) else { continue };
                                if fixed_run.is_none() {
                                    let (restarted, fresh_shared) = engine.on_interfaces_changed(&interfaces);
                                    if restarted {
                                        for host in fresh_shared {
                                            shared.entry(host.addr()).or_insert_with(|| (host, engine.handle.clone()));
                                        }
                                        if let Some(candidate) = mapped.as_ref().filter(|_| engine.handle.shares_ipv4()) {
                                            engine.admit_gateway(candidate.clone());
                                        }
                                        engine.drain();
                                        continue;
                                    }
                                }
                                surviving.insert((id, instance));
                                let mut hosts = Vec::new();
                                for socket in &engine.sockets[..engine.base_socket_count] {
                                    let Ok(bound) = socket.local_addr() else { continue };
                                    if !bound.ip().is_unspecified() && !bound.ip().is_loopback()
                                        && !addresses().any(|ip| ip.addr() == bound.ip())
                                    {
                                        continue;
                                    }
                                    let candidates = host_candidates_from_state(bound, Some(&interfaces)).unwrap_or_default();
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
                                if let Some(candidate) = mapped.as_ref().filter(|_| engine.handle.shares_ipv4()) {
                                    engine.admit_gateway(candidate.clone());
                                }
                                engine.drain();
                            }
                            for (host, transport) in shared.into_values() {
                                if let Some(mapping) = &gateway {
                                    mapping.observe(&host);
                                } else {
                                    gateway = start_mapping(&host, transport);
                                }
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
                                mapped = None;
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
                    Ok(()) = os_changes.changed(), if fixed_run.is_none() => {
                        network_changes_tx.send_modify(|gen| *gen = gen.wrapping_add(1));
                        if pending_network_refresh.is_none() {
                            pending_network_refresh =
                                Some(tokio::spawn(netwatch::interfaces::State::new()));
                        }
                    },
                    refreshed = async { pending_network_refresh.as_mut().unwrap().await }, if pending_network_refresh.is_some() => {
                        pending_network_refresh = None;
                        if let Ok(state) = refreshed {
                            let (retired, shared) = apply_interfaces_changed(
                                &mut engines,
                                &mut gateway,
                                &mut mapped,
                                &state,
                            );
                            if let Some(mut retired) = retired {
                                retired.close().await;
                            }
                            for (host, transport) in shared {
                                if let Some(mapping) = &gateway {
                                    mapping.observe(&host);
                                } else {
                                    gateway = start_mapping(&host, transport);
                                }
                            }
                        }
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
                        if remote_punch::route(&mut engines, &packet){continue;}
                        let owner=packet.owner;
                        for (id,engine) in &mut engines {
                            let admitted = match owner {
                                Some(pair) => pair == (*id, engine.handle.instance),
                                None => !engine.events.local() && engine.sockets.iter().any(|s| Arc::as_ptr(s) == packet.socket.as_ptr()),
                            };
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
            if let Some(refresh) = pending_network_refresh.take() {
                refresh.abort();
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
            network_changes,
            #[cfg(not(target_os = "android"))]
            interfaces: Arc::new(tokio::sync::OnceCell::new()),
            #[cfg(not(target_os = "android"))]
            mobility_watcher: std::sync::OnceLock::new(),
            #[cfg(all(test, not(target_os = "android")))]
            test_interfaces: None,
            #[cfg(test)]
            test_speculative_turn_delay: None,
            #[cfg(test)]
            test_binds: None,
            #[cfg(test)]
            test_codecs: None,
            #[cfg(test)]
            test_received_pli: None,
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
            minimum_bps: 0,
            desired_bps: Some(0),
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
        let handle = Transport {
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
            config = config.enable_raw_packets(self.test_received_pli.is_some());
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
        // An unresolved source has no evidenced probe target.
        rtc.bwe().set_bitrate(
            Bitrate::bps(requested.minimum_bps),
            Bitrate::bps(requested.desired_bps.unwrap_or(0)),
        );
        let has_wildcard = sockets
            .iter()
            .any(|socket| socket.local_addr().is_ok_and(|addr| addr.ip().is_unspecified()));
        #[cfg(all(test, not(target_os = "android")))]
        let has_test_interfaces = self.test_interfaces.is_some();
        #[cfg(not(all(test, not(target_os = "android"))))]
        let has_test_interfaces = false;
        #[cfg(not(target_os = "android"))]
        if !local_input && self.fixed.is_none() && (has_wildcard || has_test_interfaces) {
            self.start_mobility_watcher();
        }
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
        let interfaces = if has_wildcard || has_test_interfaces {
            Some(self.interface_state().await?)
        } else {
            None
        };
        let default_route_interface = interfaces
            .as_ref()
            .and_then(|state| state.default_route_interface.clone());
        let mut has_ipv6 = false;
        let mut bases = Vec::new();
        let mut local_candidates = Vec::new();
        for socket in &sockets {
            let local = socket.local_addr()?;
            let candidates = host_candidates_from_state(local, interfaces.as_ref())?;
            for candidate in candidates {
                let address = candidate.addr();
                let Some(candidate) = rtc.add_local_candidate(candidate).cloned() else {
                    continue;
                };
                local_candidates.push(candidate.clone());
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
        let ipv4_bases = bases.iter().filter(|b| b.local.is_ipv4()).take(2).cloned().collect();
        let generation = rtc.direct_api().local_ice_credentials().ufrag;
        #[cfg(not(target_os = "android"))]
        let watch_bases = refresh.is_some() && urls.iter().any(|url| !url.is_turn);
        #[cfg(target_os = "android")]
        let watch_bases = false;
        let (new_bases, updates) = mpsc::channel(super::MAX_ICE_CANDIDATES);
        #[cfg(test)]
        let speculative_turn_delay = self
            .test_speculative_turn_delay
            .unwrap_or(SPECULATIVE_TURN_DELAY);
        #[cfg(not(test))]
        let speculative_turn_delay = SPECULATIVE_TURN_DELAY;
        let engine = Engine {
            initial_candidates,
            fixed: self.fixed.is_some(),
            ice_disconnected: false,
            ice_restart_pending: false,
            pending_offer_ice_restart: false,
            mobility_restart_until: None,
            refresh_connectivity_after_restart: false,
            ice_servers: urls.clone(),
            local_candidates,
            default_route_interface,
            latest_interfaces: interfaces,
            #[cfg(all(test, not(target_os = "android")))]
            test_interfaces: self.test_interfaces.clone(),
            speculative_turn_delay,
            turn_gate: None,
            turn_ready: turn_ready.clone(),
            #[cfg(test)]
            test_drop_stun: false,
            #[cfg(test)]
            test_drop_stun_responses: false,
            #[cfg(test)]
            test_ice_states: None,
            #[cfg(test)]
            test_received_pli: self.test_received_pli.clone(),
            #[cfg(test)]
            test_selected_local_ip: None,
            shared_hosts,
            udp_send_failures: udp_diagnostics::UdpSendFailures::default(),
            source_error: None,
            stats_origin,
            prepared_path: None,
            prepared_selected_reported: false,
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
            ipv4_bases,
            remote_ice: None,
            ice_controlling: None,
            remote_punch: remote_punch::State::new(),
            remote_punch_routes: HashMap::new(),
            mdns: remote_punch::MdnsState::new(),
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
        #[cfg(not(target_os = "android"))]
        if let Some(watcher) = self.mobility_watcher.take() {
            watcher.abort();
            let _ = watcher.await;
        }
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
        #[cfg(not(target_os = "android"))]
        if let Some(watcher) = self.mobility_watcher.get() {
            watcher.abort();
        }
        self.task.abort();
    }
}

static OS_NETWORK_CHANGES: std::sync::OnceLock<watch::Sender<u64>> = std::sync::OnceLock::new();

fn os_network_changes() -> &'static watch::Sender<u64> {
    OS_NETWORK_CHANGES.get_or_init(|| watch::channel(0u64).0)
}

/// Signal all active native peer runtimes that the platform's active network changed.
/// Safe to call from any thread (including Android's ConnectivityManager callback thread).
pub fn notify_network_change() {
    os_network_changes().send_modify(|gen| *gen = gen.wrapping_add(1));
}

fn apply_interfaces_changed(
    engines: &mut HashMap<Uuid, Box<Engine>>,
    gateway: &mut Option<super::mapping::Mapping>,
    mapped: &mut Option<Candidate>,
    state: &netwatch::interfaces::State,
) -> (Option<super::mapping::Mapping>, Vec<(Candidate, Transport)>) {
    let addresses = || {
        state
            .interfaces
            .values()
            .filter(|iface| iface.is_up())
            .flat_map(|iface| iface.addrs())
    };
    let shared_survives = engines
        .values()
        .any(|engine| engine.handle.shares_ipv4() && engine.rtc.is_alive());
    let retired = if shared_survives
        && gateway.as_ref().is_some_and(|mapping| {
            mapping.finished()
                || !mapping
                    .base()
                    .is_some_and(|base| addresses().any(|address| address.addr() == base.ip()))
        }) {
        *mapped = None;
        gateway.take()
    } else {
        None
    };
    let mut shared = HashMap::new();
    for engine in engines.values_mut() {
        if engine.events.local() || !engine.rtc.is_alive() {
            continue;
        }
        let (restarted, fresh_shared) = engine.on_interfaces_changed(state);
        for host in fresh_shared {
            shared
                .entry(host.addr())
                .or_insert_with(|| (host, engine.handle.clone()));
        }
        if restarted {
            if let Some(candidate) = mapped.as_ref().filter(|_| engine.handle.shares_ipv4()) {
                engine.admit_gateway(candidate.clone());
            }
            engine.drain();
        }
    }
    (retired, shared.into_values().collect())
}

#[cfg(not(target_os = "android"))]
async fn run_mobility_watcher(
    mut monitor: n0_watcher::Direct<netwatch::interfaces::State>,
    tx: mpsc::Sender<Command>,
    network_changes: watch::Sender<u64>,
    debounce: Duration,
) {
    use n0_watcher::Watcher;
    let initial = monitor.get();
    let mut last_ips = usable_ips(&initial);
    let mut last_default_iface = initial.default_route_interface.clone();
    loop {
        let Ok(mut latest) = monitor.updated().await else {
            return;
        };
        if !debounce.is_zero() {
            let deadline = tokio::time::Instant::now() + debounce;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline) => break,
                    updated = monitor.updated() => match updated {
                        Ok(state) => latest = state,
                        Err(_) => return,
                    }
                }
            }
        }
        let ips = usable_ips(&latest);
        let default_iface = latest.default_route_interface.clone();
        if ips == last_ips && default_iface == last_default_iface {
            continue;
        }
        last_ips = ips;
        last_default_iface = default_iface;
        network_changes.send_modify(|gen| *gen = gen.wrapping_add(1));
        if tx.send(Command::InterfacesChanged(latest)).await.is_err() {
            return;
        }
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
            if engine.sockets.iter().any(|s| Arc::ptr_eq(s, &reader.socket)) {
                engine.fail(TransportFailure::UdpReaderStopped);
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
            Ok((format!("instance={} alive={} consent={} prepared={:?} selected={selected:?} next_sdk_wake_ms={}",
                e.handle.instance, e.rtc.is_alive(), e.rtc.has_send_consent(), e.prepared_path,
                e.deadline.saturating_duration_since(Instant::now()).as_millis()),
                selected.is_some() && selected == e.prepared_path))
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
            let candidates = sockets.iter().flat_map(|socket| {
                host_candidates_from_state(*socket, Some(&state)).unwrap_or_default()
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
            let restarting = e.ice_restart_pending;
            if restarting {
                changes.ice_restart(true);
            }
            for (mid, remote) in &e.remote_media {
                if remote.flow_id.is_some() && !e.outputs.values().any(|out| out.mid == Some(*mid)) {
                    let direction = if remote.receive_requested { Direction::RecvOnly } else { Direction::Inactive };
                    changes.set_direction(*mid, direction);
                }
            }
            for channel in e.channels.values_mut().filter(|c| c.id.is_none()) {
                channel.id = Some(changes.add_channel_with_config(channel.config.clone()));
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
            if restarting {
                e.ice_restart_pending = false;
                e.pending_offer_ice_restart = true;
            } else {
                e.pending_offer_ice_restart = false;
            }
            Ok(Some(Description {
                kind: "offer".into(),
                sdp: Some(local_sdp(&offer)),
            }))
        })
        .await
    }
    pub async fn accept(&self, kind: String, sdp: String) -> Result<Option<Description>> {
        self.accept_flows(kind, sdp, HashMap::new()).await
    }
    pub async fn accept_flows(
        &self,
        kind: String,
        sdp: String,
        bindings: HashMap<String, (Uuid, DeclaredFamily)>,
    ) -> Result<Option<Description>> {
        self.call(move |e| {
            let parsed = SdpOffer::from_sdp_string(&sdp)?;
            let mut remote_media = HashMap::new();
            let mut directions = HashMap::new();
            let mut publisher_directions = Vec::new();
            for line in &parsed.media_lines {
                let mid = line.mid();
                let direction = line.direction();
                if !line.typ.is_media() {
                    continue;
                }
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
            let incoming_remote_ice = (!e.events.local())
                .then(|| remote_punch::parse_remote_ice(&sdp).map(|(creds, _)| creds))
                .flatten();
            let remote_ice_restart = kind == "offer"
                && e.remote_ice
                    .as_ref()
                    .zip(incoming_remote_ice.as_ref())
                    .is_some_and(|(prev, next)| prev.ufrag != next.ufrag || prev.pass != next.pass);
            let ufrag_before = e.rtc.direct_api().local_ice_credentials().ufrag;
            let answer = if kind == "offer" {
                e.pending = None;
                if e.pending_offer_ice_restart {
                    e.ice_restart_pending = true;
                    e.pending_offer_ice_restart = false;
                }
                if remote_ice_restart {
                    e.ice_restart_pending = false;
                    e.refresh_hosts_for_restart();
                }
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
                let answer = changes.accept_offer(parsed)?;
                Some(Description {
                    kind: "answer".into(),
                    sdp: Some(local_sdp(&answer)),
                })
            } else {
                let pending = e.pending.take().context("answer without pending offer")?;
                let _was_restart_offer = std::mem::take(&mut e.pending_offer_ice_restart);
                e.rtc
                    .sdp_api()
                    .accept_answer(pending, SdpAnswer::from_sdp_string(&sdp)?)?;
                None
            };
            if !e.events.local() {
                let ufrag_after = e.rtc.direct_api().local_ice_credentials().ufrag;
                if ufrag_after != ufrag_before {
                    e.refresh_connectivity_after_restart = false;
                    e.spawn_post_restart_connectivity();
                }
            }
            if !e.events.local() {
                e.update_remote_ice(&kind, &sdp);
                for line in sdp
                    .lines()
                    .filter_map(|line| line.strip_prefix("a=candidate:"))
                {
                    let raw = format!("candidate:{line}");
                    if let Ok(candidate) = Candidate::from_sdp_string(&raw) {
                        e.nat64_candidate(candidate.clone());
                        e.observe_remote_srflx(&candidate);
                    } else if let Some(mdns) = remote_punch::parse_mdns_candidate(&raw) {
                        e.spawn_mdns_resolution(mdns, false);
                    }
                }
                e.maybe_schedule_remote_punch();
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
                || e.ice_restart_pending
            {
                e.emit(Event::Negotiate(e.handle.pair));
            }
            Ok(answer)
        })
        .await
    }
    pub(super) async fn carrier_supplies(&self) -> Result<Vec<CarrierSupply>> {
        self.call(|e| Ok(e.remote_media.iter().filter_map(|(mid, remote)| remote.supply(*mid)).collect())).await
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
            e.emit(Event::Negotiate(e.handle.pair));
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
                e.emit(Event::Negotiate(e.handle.pair));
            }
            Ok(())
        }).await
    }

    pub async fn rollback(&self) -> Result<()> {
        self.call(|e| {
            e.pending = None;
            if e.pending_offer_ice_restart {
                e.ice_restart_pending = true;
                e.pending_offer_ice_restart = false;
            }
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
    pub(super) async fn clear_gateway_observation(&self) {
        if let Some(base) = &self.shared_v4 {
            let _ = self
                .tx
                .send(Command::SharedMapped(base.clone(), None))
                .await;
        }
    }

    fn shares(&self, socket: &Arc<UdpIo>) -> bool {
        self.shared_v4
            .as_ref()
            .is_some_and(|base| base.as_ptr() == Arc::as_ptr(socket))
    }
    pub(super) fn shares_ipv4(&self) -> bool {
        self.shared_v4.is_some()
    }
    pub(super) async fn add_gateway_candidate(&self, candidate: Candidate) -> Result<()> {
        if let Some(base) = &self.shared_v4 {
            return self
                .tx
                .send(Command::SharedMapped(base.clone(), Some(candidate)))
                .await
                .map_err(|_| anyhow!("transport closed"));
        }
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
            let candidate = match Candidate::from_sdp_string(&candidate) {
                Ok(parsed) => parsed,
                Err(error) => {
                    if !e.events.local() {
                        if let Some(mdns) = remote_punch::parse_mdns_candidate(&candidate) {
                            e.spawn_mdns_resolution(mdns, true);
                            return Ok(());
                        }
                    }
                    record(e, OrdinaryRemoteCandidateOutcome::ParseRejected);
                    return Err(error.into());
                }
            };
            e.rtc.add_remote_candidate(candidate.clone());
            record(e, OrdinaryRemoteCandidateOutcome::SubmittedToRtc);
            e.nat64_candidate(candidate.clone());
            e.observe_remote_srflx(&candidate);
            e.maybe_schedule_remote_punch();
            Ok(())
        })
        .await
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
                    low,
                    closed,
                },
            );
            e.emit(Event::Negotiate(e.handle.pair));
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
            e.emit(Event::Negotiate(e.handle.pair));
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
                        out.sample_video(e.handle.pair, id, (!rid.is_empty()).then(|| Rid::from(rid.as_str())), true);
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
            e.emit(Event::Negotiate(e.handle.pair));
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
        feed: Option<crate::media::video::Video>,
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
            // Padding has no media enqueue time and must yield to fresh video.
            // Keep backpressure for unsent media and actual retransmissions.
            use crate::diagnostics::{output_elapsed_ms, VideoBlockReason, VideoBlockSample, VideoWriteSample};
            let video_timestamp = (out.kind == MediaKind::Video)
                .then(|| packets.iter().find(|packet| !packet.payload.is_empty()))
                .flatten()
                .map(|packet| packet.header.timestamp);
            let blocked = if !can_send {
                Some(VideoBlockReason::TransportUnavailable)
            } else {
                match stream.queue_info() {
                    None => Some(VideoBlockReason::MissingQueueInfo),
                    Some(queue) if queue.first_unsent().is_some() => Some(VideoBlockReason::UnsentRtp),
                    Some(_) => None,
                }
            };
            if let Some(reason) = blocked {
                if let Some(rtp_timestamp) = video_timestamp {
                    out.video_outputs.entry(rid.clone()).or_default().last_blocked = Some(VideoBlockSample {
                        write: VideoWriteSample {
                            elapsed_ms: output_elapsed_ms(out.since, Instant::now()),
                            rtp_timestamp,
                        },
                        reason,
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
            if let Some(rtp_timestamp) = video_timestamp {
                if let Some((input, feed)) = scope.filter(|_| trial) {
                    input.sent_trial_packet(feed, selected.rtp_codec);
                }
                let video = out.video_outputs.entry(rid).or_default();
                video.codec = Some(actual_codec);
                video.frames += 1;
                video.last_submitted = Some(VideoWriteSample {
                    elapsed_ms: output_elapsed_ms(out.since, Instant::now()),
                    rtp_timestamp,
                });
                video.dimensions = dimensions;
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
    pub async fn poll(&self) -> Option<ChannelEvent> {
        self.rx.lock().await.recv().await.map(|queued| queued.event)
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
        let reports = self.reports.lock().unwrap();
        let (sr, at) = reports.get(&ssrc)?;
        Some(crate::media::clock::advance(
            *at,
            timestamp.wrapping_sub(sr.rtp_time) as i32 as i64,
            u64::from(self.first_codec.rtp_codec.clock_rate),
        ))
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
    fn add_rtc_local_candidate(&mut self, candidate: Candidate) -> Option<Candidate> {
        let candidate = self.rtc.add_local_candidate(candidate).cloned()?;
        let same = |existing: &Candidate| {
            existing.addr() == candidate.addr()
                && existing.local() == candidate.local()
                && existing.kind() == candidate.kind()
                && existing.proto() == candidate.proto()
        };
        if let Some(existing) = self.local_candidates.iter_mut().find(|c| same(c)) {
            *existing = candidate.clone();
        } else {
            self.local_candidates.push(candidate.clone());
        }
        Some(candidate)
    }

    fn has_direct_host_candidates(&self) -> bool {
        self.local_candidates
            .iter()
            .any(|c| c.kind() == str0m::CandidateKind::Host && !c.addr().ip().is_loopback())
    }

    fn cancel_speculative_turn(&mut self) {
        if let Some(gate) = self.turn_gate.take() {
            drop(gate.fire);
            gate.task.abort();
        }
    }

    fn trigger_speculative_turn_now(&mut self) {
        if let Some(gate) = &mut self.turn_gate {
            if let Some(fire) = gate.fire.take() {
                let _ = fire.send(());
            }
        }
    }

    fn arm_turn(&mut self, setup: turn::Setup, delay: Duration) {
        self.cancel_speculative_turn();
        if delay.is_zero() || self.ice_disconnected || !self.has_direct_host_candidates() {
            let task = self
                .connectivity_tasks
                .spawn(turn::setup(self.handle.clone(), setup));
            self.turn_gate = Some(TurnGate { fire: None, task });
            return;
        }
        let source = self.handle.candidate_source();
        let (fire_tx, fire_rx) = oneshot::channel();
        let handle = self.handle.clone();
        let task = self.connectivity_tasks.spawn(async move {
            let _source = source;
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                result = fire_rx => {
                    if result.is_err() {
                        return;
                    }
                }
            }
            turn::setup(handle, setup).await;
        });
        self.turn_gate = Some(TurnGate {
            fire: Some(fire_tx),
            task,
        });
    }

    fn in_mobility_grace(&self, now: Instant) -> bool {
        self.mobility_restart_until.is_some_and(|until| now < until)
    }

    fn selected_local_ip(&self) -> Option<std::net::IpAddr> {
        #[cfg(test)]
        if let Some(ip) = self.test_selected_local_ip {
            return Some(ip);
        }
        let addr = self.rtc.consented_send_path()?.source;
        Some(
            self.turn
                .values()
                .find(|ep| ep.relay == Some(addr))
                .map(|ep| ep.local().ip())
                .unwrap_or_else(|| addr.ip()),
        )
    }

    fn has_fresh_usable_ip(&self, live_ips: &HashSet<std::net::IpAddr>) -> bool {
        let known: HashSet<_> = self
            .local_candidates
            .iter()
            .filter(|c| c.kind() == str0m::CandidateKind::Host)
            .map(|c| c.addr().ip())
            .collect();
        live_ips.iter().any(|ip| !known.contains(ip))
    }

    fn has_usable_interface_in(&self, state: &netwatch::interfaces::State) -> bool {
        let addresses = || {
            state
                .interfaces
                .values()
                .filter(|iface| iface.is_up())
                .flat_map(|iface| iface.addrs())
        };
        self.sockets[..self.base_socket_count].iter().any(|socket| {
            let Ok(bound) = socket.local_addr() else {
                return false;
            };
            if !bound.ip().is_unspecified() && !bound.ip().is_loopback() {
                return addresses().any(|ip| ip.addr() == bound.ip());
            }
            !host_candidates_from_state(bound, Some(state)).unwrap_or_default().is_empty()
        })
    }

    fn add_host_candidates_from_state(
        &mut self,
        state: &netwatch::interfaces::State,
    ) -> Vec<Candidate> {
        let mut shared = Vec::new();
        let addresses = || {
            state
                .interfaces
                .values()
                .filter(|iface| iface.is_up())
                .flat_map(|iface| iface.addrs())
        };
        let mut to_add = Vec::new();
        for socket in &self.sockets[..self.base_socket_count] {
            let Ok(bound) = socket.local_addr() else {
                continue;
            };
            if !bound.ip().is_unspecified()
                && !bound.ip().is_loopback()
                && !addresses().any(|ip| ip.addr() == bound.ip())
            {
                continue;
            }
            let candidates = host_candidates_from_state(bound, Some(state)).unwrap_or_default();
            for candidate in candidates.into_iter().take(super::MAX_ICE_CANDIDATES) {
                to_add.push((candidate, socket.clone()));
            }
        }
        for (candidate, socket) in to_add {
            let Some(admitted) = self.add_rtc_local_candidate(candidate) else {
                continue;
            };
            let local = admitted.addr();
            if local.is_ipv4()
                && self.ipv4_bases.len() < 2
                && !self.ipv4_bases.iter().any(|existing| existing.local == local)
            {
                self.ipv4_bases.push(discovery::Base {
                    socket: socket.clone(),
                    local,
                });
            }
            if local.is_ipv4() && self.handle.shares(&socket) {
                self.remember_shared_host(local);
                shared.push(admitted);
            }
        }
        shared
    }

    fn refresh_hosts_for_restart(&mut self) {
        if let Some(state) = self.latest_interfaces.clone() {
            let _ = self.add_host_candidates_from_state(&state);
            return;
        }
        let mut explicit = Vec::new();
        for socket in &self.sockets[..self.base_socket_count] {
            let Ok(bound) = socket.local_addr() else {
                continue;
            };
            if !bound.ip().is_unspecified() {
                if let Ok(candidate) = Candidate::host(bound, "udp") {
                    explicit.push(candidate);
                }
            }
        }
        for candidate in explicit {
            let _ = self.add_rtc_local_candidate(candidate);
        }
    }

    fn start_mobility_restart(
        &mut self,
        state: &netwatch::interfaces::State,
        live_ips: &HashSet<std::net::IpAddr>,
    ) -> Vec<Candidate> {
        let mut surviving = Vec::with_capacity(self.local_candidates.len());
        let mut invalidated = Vec::new();
        for candidate in self.local_candidates.drain(..) {
            let ip = candidate.local().ip();
            if !ip.is_loopback() && !live_ips.contains(&ip) {
                invalidated.push(candidate);
            } else {
                surviving.push(candidate);
            }
        }
        self.local_candidates = surviving;
        if !invalidated.is_empty() {
            let mut direct = self.rtc.direct_api();
            for candidate in &invalidated {
                direct.invalidate_candidate(candidate);
            }
        }
        let gone_turn: Vec<_> = self
            .turn
            .iter()
            .filter(|(_, ep)| {
                let ip = ep.local().ip();
                !ip.is_loopback() && !live_ips.contains(&ip)
            })
            .map(|(key, _)| *key)
            .collect();
        for key in gone_turn {
            self.retire_turn_endpoint(key);
        }
        self.shared_hosts
            .retain(|addr| addr.ip().is_loopback() || live_ips.contains(&addr.ip()));
        self.ipv4_bases
            .retain(|base| base.local.ip().is_loopback() || live_ips.contains(&base.local.ip()));
        let shared = self.add_host_candidates_from_state(state);
        self.ice_restart_pending = true;
        self.refresh_connectivity_after_restart = true;
        self.mobility_restart_until
            .get_or_insert_with(|| Instant::now() + MOBILITY_RESTART_WINDOW);
        self.emit(Event::Negotiate(self.handle.pair));
        shared
    }

    fn on_interfaces_changed(
        &mut self,
        state: &netwatch::interfaces::State,
    ) -> (bool, Vec<Candidate>) {
        self.latest_interfaces = Some(state.clone());
        if !PeerState::established(self.state.load(Ordering::Acquire)) {
            self.default_route_interface = state.default_route_interface.clone();
            return (false, Vec::new());
        }
        let live_ips = usable_ips(state);
        let admitted = admitted_ips(state);
        let default_route_changed = self.default_route_interface != state.default_route_interface;
        self.default_route_interface = state.default_route_interface.clone();
        let selected_ip_gone = self
            .selected_local_ip()
            .is_some_and(|ip| !ip.is_loopback() && !live_ips.contains(&ip));
        let has_fresh_usable_ip = self.has_fresh_usable_ip(&admitted);
        if !(selected_ip_gone
            || !self.rtc.has_send_consent()
            || (self.ice_disconnected && (has_fresh_usable_ip || default_route_changed)))
        {
            return (false, Vec::new());
        }
        let shared = self.start_mobility_restart(state, &live_ips);
        (true, shared)
    }

    fn apply_mobility_check(&mut self, state: &netwatch::interfaces::State) {
        if self.fixed
            || self.events.local()
            || !self.rtc.is_alive()
            || !PeerState::established(self.state.load(Ordering::Acquire))
        {
            return;
        }
        if self
            .mobility_restart_until
            .is_some_and(|until| Instant::now() >= until)
        {
            self.fail(TransportFailure::SendSourceUnavailable);
            return;
        }
        if self.mobility_restart_until.is_some() {
            return;
        }
        self.latest_interfaces = Some(state.clone());
        self.default_route_interface = state.default_route_interface.clone();
        if !self.has_usable_interface_in(state) {
            self.fail(TransportFailure::SendSourceUnavailable);
            return;
        }
        let live_ips = usable_ips(state);
        let _ = self.start_mobility_restart(state, &live_ips);
    }

    fn current_discovery_bases(&self) -> Vec<discovery::Base> {
        let mut bases = Vec::new();
        for candidate in &self.local_candidates {
            if candidate.kind() != str0m::CandidateKind::Host {
                continue;
            }
            let local = candidate.addr();
            if let Some(socket) = self.sockets[..self.base_socket_count].iter().find(|s| {
                s.local_addr().is_ok_and(|bound| {
                    bound.port() == local.port()
                        && bound.is_ipv4() == local.is_ipv4()
                        && (bound.ip().is_unspecified() || bound.ip() == local.ip())
                })
            }) {
                if !bases.iter().any(|b: &discovery::Base| b.local == local) {
                    bases.push(discovery::Base {
                        socket: socket.clone(),
                        local,
                    });
                    if bases.len() >= super::MAX_ICE_CANDIDATES {
                        break;
                    }
                }
            }
        }
        bases
    }

    fn spawn_post_restart_connectivity(&mut self) {
        if self.events.local() || self.ice_servers.is_empty() {
            return;
        }
        while self.connectivity_tasks.try_join_next().is_some() {}
        let generation = self.rtc.direct_api().local_ice_credentials().ufrag;
        if self.ice_servers.iter().any(|url| !url.is_turn) {
            let bases = self.current_discovery_bases();
            if !bases.is_empty() {
                let (_closed, updates) = mpsc::channel(1);
                let config = discovery::Config::new(
                    bases,
                    &self.ice_servers,
                    generation,
                    false,
                    updates,
                );
                self.connectivity_tasks
                    .spawn(discovery::gather(self.handle.clone(), config));
            }
        }
        if self.handle.turn_possible && self.turn.is_empty() {
            let setup = turn::Setup {
                urls: self.ice_servers.clone(),
                ready: self.turn_ready.clone(),
            };
            let delay = if !self.rtc.has_send_consent() || self.ice_disconnected {
                Duration::ZERO
            } else {
                self.speculative_turn_delay
            };
            self.arm_turn(setup, delay);
        }
    }

    fn remember_shared_host(&mut self, local: SocketAddr) {
        if !self.shared_hosts.contains(&local) {
            self.shared_hosts.push(local);
        }
    }

    fn admit_resumed_candidate(&mut self, candidate: Candidate) {
        if let Some(candidate) = self.add_rtc_local_candidate(candidate) {
            self.emit(Event::ResumeCandidate(self.handle.pair, self.handle.instance, candidate));
        }
    }

    fn admit_local_candidate(&mut self, candidate: Candidate) -> Option<Candidate> {
        let candidate = self.add_rtc_local_candidate(candidate)?;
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
            if let Some(candidate) = self.add_rtc_local_candidate(candidate) {
                let local = candidate.addr();
                if local.is_ipv4() {
                    let wildcard = SocketAddr::new(std::net::Ipv4Addr::UNSPECIFIED.into(), local.port());
                    if let Some(socket) = self.sockets[..self.base_socket_count]
                        .iter()
                        .find(|s| s.local_addr().ok() == Some(wildcard))
                    {
                        let base = discovery::Base { socket: socket.clone(), local };
                        if self.ipv4_bases.len() < 2
                            && !self.ipv4_bases.iter().any(|existing| existing.local == local)
                        {
                            self.ipv4_bases.push(base.clone());
                        }
                        if let Some(updates) = &self.refreshed_bases {
                            let _ = updates.try_send((base, self.initial_candidates.clone()));
                        }
                    }
                }
                if candidate.addr().is_ipv4() && self.handle.shares_ipv4() {
                    self.remember_shared_host(candidate.addr());
                    shared.push(candidate.clone());
                }
                if let Some(bootstrap) = self.nat64.as_mut().filter(|_| candidate.addr().is_ipv6()) {
                    bootstrap.has_ipv6 = true;
                    bootstrap.start_if_ready(&self.handle);
                }
                self.emit(Event::Candidate(self.handle.pair, candidate, None));
            }
        }
        shared
    }
    fn linear_current(&mut self, ufrag: &str) -> bool {
        self.linear_enabled
            && !self.rtc.is_connected()
            && self.rtc.direct_api().local_ice_credentials().ufrag == ufrag
    }
    fn selected_direct(&self) -> bool {
        use str0m::CandidateKind::{Host, ServerReflexive};
        self.rtc.consented_send_path().is_some_and(|path| {
            path.protocol == Protocol::Udp && matches!(path.local_kind, Host | ServerReflexive)
                && matches!(path.remote_kind, Host | ServerReflexive)
        })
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

    fn update_remote_ice(&mut self, kind: &str, sdp: &str) {
        let Some((creds, remote_ice_lite)) = remote_punch::parse_remote_ice(sdp) else {
            return;
        };
        if !self.remote {
            self.ice_controlling = Some(if kind == "offer" { remote_ice_lite } else { true });
        }
        self.remote_punch
            .reset_for_ufrag(&creds.ufrag, &mut self.remote_punch_routes);
        self.remote_ice = Some(creds);
    }

    fn observe_remote_srflx(&mut self, candidate: &Candidate) {
        if !self.linear_enabled {
            return;
        }
        self.remote_punch.observe_srflx(candidate);
    }

    fn begin_remote_punch_for_ip(
        &mut self,
        ufrag: &str,
        ip: std::net::Ipv4Addr,
    ) -> Option<remote_punch::SweepPlan> {
        if !self.linear_enabled || !self.rtc.is_alive() {
            return None;
        }
        let remote_creds = self.remote_ice.as_ref()?.clone();
        if remote_creds.ufrag != ufrag {
            return None;
        }
        let controlling = self.ice_controlling?;
        let local_ufrag = self.rtc.direct_api().local_ice_credentials().ufrag;
        self.remote_punch.prepare_sweep_for_ip(
            ip,
            &self.ipv4_bases,
            &local_ufrag,
            &remote_creds,
            controlling,
            &mut self.remote_punch_routes,
        )
    }

    fn maybe_schedule_remote_punch(&mut self) {
        if !self.linear_enabled || !self.rtc.is_alive() {
            return;
        }
        let Some(ufrag) = self.remote_ice.as_ref().map(|c| c.ufrag.clone()) else {
            return;
        };
        if self.ice_controlling.is_none() || self.ipv4_bases.is_empty() {
            return;
        }
        while self.connectivity_tasks.try_join_next().is_some() {}
        match self.remote_punch.next_trigger() {
            Some(remote_punch::Trigger::Immediate(ip)) => {
                if let Some(plan) = self.begin_remote_punch_for_ip(&ufrag, ip) {
                    let source = self.handle.candidate_source();
                    let task = self
                        .connectivity_tasks
                        .spawn(remote_punch::run_sweep(self.handle.clone(), plan, source));
                    self.remote_punch.set_active_task(task);
                } else {
                    self.remote_punch.cancel(&mut self.remote_punch_routes);
                }
            }
            Some(remote_punch::Trigger::Debounce(ip)) => {
                let source = self.handle.candidate_source();
                let task = self.connectivity_tasks.spawn(remote_punch::debounce_and_sweep(
                    self.handle.clone(),
                    ufrag,
                    ip,
                    source,
                ));
                self.remote_punch.set_active_task(task);
            }
            None => {}
        }
    }

    fn spawn_mdns_resolution(
        &mut self,
        candidate: remote_punch::MdnsCandidate,
        record_outcome: bool,
    ) {
        if !self.rtc.is_alive() || !self.mdns.admit(&candidate.host, candidate.port) {
            return;
        }
        while self.connectivity_tasks.try_join_next().is_some() {}
        let source = self.handle.candidate_source();
        let task = self
            .connectivity_tasks
            .spawn(remote_punch::resolve_and_deliver_mdns(
                self.handle.clone(),
                candidate,
                record_outcome,
                source,
            ));
        self.mdns.track(task);
    }

    fn retire_remote_assistance(&mut self) {
        self.remote_punch.retire(&mut self.remote_punch_routes);
        self.mdns.retire();
    }

    async fn close(&mut self) {
        #[cfg(not(target_os = "android"))]
        if let Some(mut watcher) = self.host_refresh.take() {
            watcher.stop.take();
            let _ = watcher.task.await;
        }
        self.mobility_restart_until = None;
        self.cancel_speculative_turn();
        self.nat64.take();
        self.retire_remote_assistance();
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
        if let Some(candidate) = self.add_rtc_local_candidate(candidate) {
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
        true
    }
    fn send_failed(&mut self, source: SocketAddr, destination: SocketAddr, error: &std::io::Error) {
        let report = self
            .udp_send_failures
            .record(source, destination, error, self.peer_stats.as_ref());
        if error.kind() == std::io::ErrorKind::WouldBlock {
            return;
        }
        if self
            .peer_stats
            .as_ref()
            .and_then(|stats| stats.selected_candidate_pair.as_ref())
            .is_some_and(|pair| pair.local.addr == source && pair.remote.addr == destination)
        {
            self.source_error = Some(source);
        }
        if report {
            log::warn!("Native str0m UDP send: {error}");
        }
    }

    fn can_send_media(&self) -> bool {
        PeerState::established(self.state.load(Ordering::Acquire))
            && self.rtc.has_send_consent()
    }

    fn check_source(&mut self) {
        let Some(mut source) = self.source_error else {
            return;
        };
        if !PeerState::established(self.state.load(Ordering::Acquire)) {
            return;
        }
        // A local bind also recognizes usable addresses outside interface enumeration
        // (e.g. a configured loopback alias). Other bind errors are inconclusive.
        source.set_port(0);
        if std::net::UdpSocket::bind(source)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::AddrNotAvailable)
        {
            let now = Instant::now();
            if !self.fixed
                && !self.events.local()
                && self.mobility_restart_until.is_none_or(|until| now < until)
            {
                if self.mobility_restart_until.is_some() {
                    self.source_error = None;
                    return;
                }
                if self
                    .handle
                    .tx
                    .try_send(Command::CheckMobility(self.handle.pair, self.handle.instance))
                    .is_ok()
                {
                    self.source_error = None;
                    return;
                }
            }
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
        if !self.emit(Event::State(self.handle.pair, state)) {
            self.fail(TransportFailure::ConnectionEventUnavailable);
        }
    }

    fn fail(&mut self, reason: TransportFailure) {
        self.mobility_restart_until = None;
        self.cancel_speculative_turn();
        self.nat64.take();
        self.retire_remote_assistance();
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
                        if let Some(candidate) = self.add_rtc_local_candidate(candidate) {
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
    fn retire_turn_endpoint(&mut self, key: turn::Key) {
        if let Some(mut endpoint) = self.turn.remove(&key) {
            if let Some(relay) = endpoint.relay {
                self.local_candidates.retain(|c| c.addr() != relay);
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
    fn drain(&mut self) {
        self.drain_turn();
        if self.demand.has_changed().unwrap_or(false) {
            let demand = *self.demand.borrow_and_update();
            self.rtc.bwe().set_bitrate(
                Bitrate::bps(demand.minimum_bps),
                Bitrate::bps(demand.desired_bps.unwrap_or(0)),
            );
        }
        loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(at)) => {
                    let now = Instant::now();
                    if self.mobility_restart_until.is_some_and(|until| now >= until) {
                        self.mobility_restart_until = None;
                    }
                    if PeerState::established(self.state.load(Ordering::Acquire))
                        && !self.rtc.has_send_consent()
                    {
                        if self.in_mobility_grace(now) {
                            self.report_connection(PeerState::Disconnected);
                        } else {
                            self.fail(TransportFailure::SendConsentUnavailable);
                            continue;
                        }
                    }
                    if self.selected_direct() {
                        self.cancel_speculative_turn();
                    }
                    self.deadline = at;
                    if let Some(until) = self.mobility_restart_until {
                        self.deadline = self.deadline.min(until);
                    }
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
                    if let Some(socket) = self.sockets.iter().find(|s| {
                        s.local_addr().is_ok_and(|a| {
                            a.port() == packet.source.port()
                                && a.is_ipv4() == packet.source.is_ipv4()
                                && (a.ip().is_unspecified() || a.ip() == packet.source.ip())
                        })
                    }) {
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
                        } else if self.source_error == Some(packet.source) {
                            self.source_error = None;
                        }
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
                if let (Some(observer), RawPacket::RtcpRx(Rtcp::Pli(pli))) = (&self.test_received_pli, *packet) {
                    let _ = observer.try_send(pli);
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
                    if !self.ice_restart_pending
                        && !self.pending_offer_ice_restart
                        && self.rtc.consented_send_path().is_some()
                    {
                        self.mobility_restart_until = None;
                    }
                    self.nat64.take();
                    self.retire_remote_assistance();
                    #[cfg(not(target_os = "android"))]
                    self.stop_host_refresh();
                    if self.selected_direct() {
                        self.cancel_speculative_turn();
                    }
                    self.trace_pair(RtcPairEvent::IceConnected);
                } else if state.is_disconnected() {
                    self.trigger_speculative_turn_now();
                    self.trace_pair(RtcPairEvent::IceDisconnected);
                }
                if state.is_disconnected() && PeerState::established(self.state.load(Ordering::Acquire)) {
                    if !self.rtc.has_send_consent() {
                        if self.in_mobility_grace(Instant::now()) {
                            self.report_connection(PeerState::Disconnected);
                        } else {
                            self.mobility_restart_until = None;
                            self.fail(TransportFailure::SendConsentUnavailable);
                        }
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
                if self.selected_direct() {
                    self.cancel_speculative_turn();
                }
                self.report_connection(PeerState::Connected);
            }
            RtcEvent::Closed => {
                self.trace_pair(RtcPairEvent::TransportClosed);
                self.nat64.take();
                self.retire_remote_assistance();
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
                if let Some(channel) = self.channels.values().find(|c| c.id == Some(id)) {
                    let _ = channel.push(ChannelEvent::Open, &self.receive_memory);
                } else {
                    // A remote DCEP open is announced once. Reset an unclaimed stream
                    // so its creator observes closure and can reopen the lane.
                    let EventTarget::Peer(events) = &self.events else {
                        self.rtc.direct_api().close_data_channel(id);
                        return;
                    };
                    let Ok(slot) = events.try_reserve() else {
                        use crate::data::Lane;
                        if matches!(Lane::from_label(&label), Some(Lane::Control | Lane::Bulk)) {
                            self.overflow.store(true, Ordering::Release);
                        }
                        self.rtc.direct_api().close_data_channel(id);
                        return;
                    };
                    let token = Uuid::new_v4();
                    let (tx, rx) = mpsc::unbounded_channel();
                    let low = Arc::new(Notify::new());
                    let closed = Arc::new(AtomicBool::new(false));
                    let state = ChannelState {
                        id: Some(id),
                        config,
                        tx,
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
                    ));
                }
                if let Some(mut channel) = self.rtc.channel(id) {
                    channel.set_buffered_amount_low_threshold(0);
                }
            }
            RtcEvent::ChannelData(data) => {
                if let Some(channel) = self.channels.values().find(|c| c.id == Some(data.id)) {
                    if channel
                        .push(ChannelEvent::Message(data.data), &self.receive_memory)
                        .is_err()
                    {
                        self.rtc.direct_api().close_data_channel(data.id);
                    }
                }
            }
            RtcEvent::ChannelClose(id) => {
                if let Some(c) = self.channels.values().find(|c| c.id == Some(id)) {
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
                    self.source_error = None;
                    if let Some((_, local, _)) = selected {
                        self.trace_pair(RtcPairEvent::SelectedPair {
                            ipv6: local.is_ipv6(),
                        });
                    }
                }
                if let Some((local, remote)) = self.prepared_path {
                    let current = selected == Some((Protocol::Udp, local, remote));
                    if self.prepared_selected_reported != current
                        && self.emit(Event::PreparedPath(self.handle.pair, self.handle.instance, current))
                    {
                        self.prepared_selected_reported = current;
                    }
                }
                self.peer_stats = Some(stats.clone());
                // Recheck continuing selected-path errors on the existing SDK observation.
                // An address still assigned during a route outage can disappear later.
                self.check_source();
                // PeerStats.rtt is str0m's matched TWCC feedback, separate from ICE RTT.
                // The egress loss sample excludes packets sent more than one second ago.
                if !self.reported && stats.rtt.is_some() {
                    self.reported = true;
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
                        let video = video
                            .map(|video| VideoOutput {
                                frames: video.frames,
                                dimensions: video.dimensions,
                                encoder: video.feed.as_ref().and_then(|feed| feed.upgrade())
                                    .and_then(|feed| feed.implementation()),
                            })
                            .unwrap_or_default();
                        out.sample_video(self.handle.pair, *id, stats.rid, false);
                        video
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
                let info = feedback.sender_info;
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
                let stream = remote.stream.clone();
                let shared = self.clocks.entry(stream.clone()).or_default().clone();
                let mut anchor = shared.lock().unwrap();
                let (remote, local) = *anchor.get_or_insert((info.ntp_time, feedback.received_at));
                let at = match info.ntp_time.duration_since(remote) {
                    Ok(delta) => local + delta,
                    Err(error) => local - error.duration(),
                };
                drop(anchor);
                let sr = SourceClockReport {
                    ssrc,
                    ntp_time: ntp(info.ntp_time),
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
                    self.clocks.entry(remote.stream.clone()).or_default();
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

    fn end_receive_track(&mut self, mid: Mid) {
        if let Some(track) = self.tracks.remove(&mid) {
            let _ = track.tx.try_send(TrackEvent::End);
        }
        self.sender_reports.retain(|_, (report_mid, _, _)| *report_mid != mid);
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

    fn sender_rates(&self) -> TransportSendRates {
        let connected = self.state.load(Ordering::Acquire) == PeerState::Connected as u8;
        let window = self.send_window.filter(|_| connected);
        // PeerStats owns the current estimate even when TWCC emits no change event.
        let available_bps = window
            .filter(|_| self.reported)
            .and_then(|_| self.peer_stats.as_ref()?.bwe_tx)
            .map(|estimate| estimate.as_f64())
            .filter(|bps| bps.is_finite() && *bps > 0.0)
            .map(|bps| bps as u64);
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
        let estimate = if self.reported {
            Estimate::Feedback(self.estimate)
        } else {
            Estimate::Startup(self.estimate)
        };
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
