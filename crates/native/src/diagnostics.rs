//! Bounded App diagnostics, with a small desktop session history. A report can always be made: it
//! holds what each pair last said of itself, which is the state of the connections, and the
//! recent history, which the App records from its start once it calls [`install`]. Both carry
//! reviewed technical facts without credentials or content; export controls network addresses. Active probes that cost
//! work of their own run only when a developer asks for them ([`probes`]).
use anyhow::{anyhow, Result};
use log::{LevelFilter, Log, Metadata, Record};
use serde::Serialize;
use std::{
    any::Any,
    cell::Cell,
    collections::VecDeque,
    fmt::{self, Write as _},
    io::Write,
    panic::PanicHookInfo,
    sync::{Mutex, MutexGuard, OnceLock, TryLockError},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

mod report;
pub use report::{project_report, ExportOptions};
use report::technical_text;

/// Identify certificate endpoints independently of the original error-chain messages.
pub fn tls_name_failure(mut cause: &(dyn std::error::Error + 'static)) -> Option<serde_json::Value> {
    let mut io_kind = None;
    loop {
        if let Some(rustls::Error::InvalidCertificate(rustls::CertificateError::NotValidForNameContext { expected, presented })) =
            cause.downcast_ref::<rustls::Error>()
        {
            return Some(serde_json::json!({
                "reason": "certificate_not_valid_for_name", "ioKind": io_kind,
                "serverHost": expected.to_str(), "presentedNameCount": presented.len(),
                "certificateNames": presented.iter().map(|name| serde_json::json!({"hostname":name})).collect::<Vec<_>>(),
            }));
        }
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            io_kind = Some(format!("{:?}", io.kind()));
            if let Some(inner) = io.get_ref() {
                cause = inner;
                continue;
            }
        }
        cause = cause.source()?;
    }
}


#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEnvironment {
    pub os_version: Option<String>,
    pub device_manufacturer: Option<String>,
    pub device_model: Option<String>,
    pub api_level: Option<u32>,
    pub abi: Option<String>,
    pub kernel_release: Option<String>,
    pub available_parallelism: Option<usize>,
}

impl RuntimeEnvironment {
    fn at_export(mut self) -> Self {
        self.available_parallelism = std::thread::available_parallelism().ok().map(|count| count.get());
        #[cfg(windows)]
        if self.os_version.is_none() {
            let version = windows_version::OsVersion::current();
            if version.major != 0 {
                self.os_version = Some(format!("{}.{}.{}", version.major, version.minor, version.build));
            }
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if self.kernel_release.is_none() {
            let mut info = std::mem::MaybeUninit::<libc::utsname>::uninit();
            // uname initializes the structure on success, including a NUL-terminated release.
            if unsafe { libc::uname(info.as_mut_ptr()) } == 0 {
                let info = unsafe { info.assume_init() };
                self.kernel_release = unsafe { std::ffi::CStr::from_ptr(info.release.as_ptr()) }
                    .to_str().ok().filter(|release| !release.is_empty()).map(str::to_owned);
            }
        }
        self
    }
}

pub fn set_runtime_environment(environment: RuntimeEnvironment) {
    RECORDER.lock().environment = Some(environment);
}

use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[cfg(any(test, all(feature = "capture", target_os = "android")))]
pub(crate) mod android_frames;
#[cfg(all(feature = "capture", windows))]
mod capture_frames;
#[cfg(all(feature = "capture", windows))]
pub(crate) use capture_frames::CaptureFrames;

const MAX_RECORDS: usize = 8_192;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 8 * 1024;
/// Pairs whose last facts are kept. A pair leaves when the oldest gives its place to a new one.
const MAX_PAIRS: usize = 256;
static RECORDER: Recorder = Recorder::new();
static INSTALLED: OnceLock<std::result::Result<(), log::SetLoggerError>> = OnceLock::new();

/// Whether a developer asked for the active probes, by setting `PIIK_DIAGNOSTIC_PROBES=1`.
pub fn probes() -> bool {
    static PROBES: OnceLock<bool> = OnceLock::new();
    *PROBES.get_or_init(|| {
        std::env::var_os("PIIK_DIAGNOSTIC_PROBES").is_some_and(|value| value == "1")
    })
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PreparationStep {
    LocalAddress,
    StunResolution,
    Survey,
    PeerObservation,
    Checks,
    Ready,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MappingKind {
    MultipleAddresses,
    Observed,
    Stable,
    Named,
    Irregular,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PreparationOutcome {
    Superseded,
    Succeeded,
    Failed,
    TimedOut,
    PeerRefused,
    TaskFailed,
    CommitFailed,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PreparationStop {
    DirectSelected,
    InsufficientStunServers,
    SourceUnavailable,
    UnsupportedSignal,
    SignalQueueFull,
    PeerUnavailable,
    GrantChanged,
    SignalingLost,
    PairRetired,
    DriverShutdown,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RetirementReason {
    ProjectionRemoved,
    SetupFailed,
    PeerFailed,
    PeerClosed,
    TerminalDataChannel,
    SignalingFailed,
    EventFailed,
    DriverShutdown,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TransportFailure {
    SendConsentUnavailable,
    SendSourceUnavailable,
    RtcOutputFailed,
    DeadlineWaitFailed,
    UdpReaderStopped,
    ConnectionEventUnavailable,
}
#[derive(Clone, Copy, Default, Serialize)]
pub(crate) struct PreparationChecks {
    pub socket_count: usize,
    pub pool_opened: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind_os_error: Option<i32>,
    pub pool_primed: usize,
    pub search_targets_sent: usize,
    pub checks_sent: usize,
    pub datagrams_received: usize,
    pub authenticated_request: bool,
    pub authenticated_reply: bool,
    /// A received Complete survives cancellation. No conclusion is drawn from a cancelled wait.
    pub peer_complete: Option<bool>,
    pub ready_sent: bool,
    pub ready_received: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OrdinaryRemoteCandidateOutcome {
    ParseRejected,
    SubmittedToRtc,
}

/// One-based positions in the distinct configured STUN authorities, never addresses.
/// A group is the lowest matching configuration position in this survey only.
/// Both groups are absent until a usable reply has been accepted.
#[derive(Clone, Copy, Serialize)]
pub(crate) struct StunObservation {
    pub server: u8,
    pub ip_group: Option<u8>,
    pub endpoint_group: Option<u8>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub(crate) enum RtcPairEvent {
    PreparationStarted {
        initiator: bool,
        connection_id: Uuid,
        grant_id: Uuid,
        session_id: Uuid,
        peer_id: Uuid,
    },
    Preparation {
        connection_id: Uuid,
        grant_id: Uuid,
        step: PreparationStep,
    },
    Mappings {
        connection_id: Uuid,
        grant_id: Uuid,
        local: MappingKind,
        remote: MappingKind,
    },
    Hypotheses {
        connection_id: Uuid,
        grant_id: Uuid,
        count: usize,
        random: bool,
    },
    /// Why the driver declined or stopped a grant. A task failure may already have occurred.
    PreparationStopped {
        connection_id: Uuid,
        grant_id: Uuid,
        reason: PreparationStop,
    },
    PreparationFinished {
        connection_id: Uuid,
        grant_id: Uuid,
        outcome: PreparationOutcome,
    },
    PreparationInitialSurveyFinished {
        connection_id: Uuid,
        grant_id: Uuid,
        /// Destinations whose initial STUN transaction was started.
        destinations_attempted: usize,
        /// Successful STUN datagram sends, including retransmissions.
        requests_sent: usize,
        /// Binding successes with an IPv4 mapping accepted by the transaction.
        responses_accepted: usize,
        /// Distinct mapped IPv4 addresses on the original socket, regardless of port.
        distinct_mapped_ips: usize,
        /// Started transactions in first-send order. Empty slots were not attempted.
        observations: [Option<StunObservation>; piik_core::wire::UdpObservation::SURVEY_DESTINATIONS],
        #[serde(skip_serializing_if = "Option::is_none")]
        send_os_error: Option<i32>,
    },
    PreparationChecksFinished {
        connection_id: Uuid,
        grant_id: Uuid,
        #[serde(flatten)]
        checks: PreparationChecks,
    },
    PreparedPathSelected {
        connection_id: Uuid,
        selected: bool,
    },
    TransportCreated,
    PairSetupFailed,
    RetirementStarted {
        reason: RetirementReason,
    },
    GatewayProbe {
        upnp: bool,
        pcp: bool,
        nat_pmp: bool,
    },
    GatewayCandidateAdmitted,
    OrdinaryRemoteCandidate {
        connection_id: Uuid,
        outcome: OrdinaryRemoteCandidateOutcome,
    },
    IceConnected,
    IceDisconnected,
    TransportConnected,
    TransportFailed {
        reason: TransportFailure,
    },
    TransportClosed,
    SelectedPair {
        ipv6: bool,
        local_address: std::net::SocketAddr,
        remote_address: std::net::SocketAddr,
    },
}

/// Record a terminal failure to set up a Native pair.
pub fn rtc_pair_setup_failed(pair: Uuid) {
    rtc_pair(pair, RtcPairEvent::PairSetupFailed);
}

pub(crate) fn rtc_pair(pair: Uuid, event: RtcPairEvent) {
    RECORDER.rtc_pair(pair, event);
}

pub(crate) fn encoded_output_failure(pair: Uuid, output: Uuid, error: &anyhow::Error) -> serde_json::Value {
    serde_json::json!({"event": "encoded_output_failed", "pairId": pair, "output": output, "error": format!("{error:#}")})
}

pub(crate) fn output_elapsed_ms(since: std::time::Instant, at: std::time::Instant) -> u64 {
    at.saturating_duration_since(since).as_millis() as u64
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoReadySample {
    pub elapsed_ms: u64,
    pub clock_due_elapsed_ms: u64,
    pub rtp_timestamp: u32,
    pub keyframe: bool,
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoReaderSample {
    pub active: bool,
    pub closed: bool,
    pub waiting_keyframe: bool,
    pub changing_feed: bool,
    pub queued_aus: usize,
    pub last_ready: Option<VideoReadySample>,
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoWriteSample {
    pub elapsed_ms: u64,
    pub rtp_timestamp: u32,
    pub au_packet_count: usize,
    pub au_payload_bytes: usize,
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoSubmittedSample {
    #[serde(flatten)]
    pub write: VideoWriteSample,
    pub last_known_dimensions: Option<(u32, u32)>,
    pub encoding_origin: Option<crate::media::video::EncodingOrigin>,
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VideoBlockReason {
    TransportUnavailable,
    UnsentRtp,
    MissingQueueInfo,
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoBlockSample {
    #[serde(flatten)]
    pub write: VideoWriteSample,
    pub reason: VideoBlockReason,
    pub sdk_queue: Option<VideoSendQueueSample>,
}

#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoSendQueueSample {
    // SDK totals include any padding and pending retransmissions.
    pub packet_count: usize,
    pub byte_size: usize,
    pub oldest_unsent_age_ms: Option<u64>,
}

/// Cumulative SDK submissions for one output RID, across reader and encoder changes.
/// Adjacency follows submitted AUs, including across sample boundaries and pauses.
#[derive(Clone, Copy, Default, serde::Serialize)]
pub(crate) struct SubmittedH264Idrs {
    pub confirmed: u64,
    pub adjacent_pairs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_elapsed_ms: Option<u64>,
    pub payload_bytes: u64,
    #[serde(skip)]
    previous: bool,
}

impl SubmittedH264Idrs {
    pub(crate) fn record(&mut self, mime: &str, keyframe: bool, dimensions: Option<(u32, u32)>, bytes: usize, elapsed_ms: u64) {
        // On a flagged H264 keyframe the packetizer refreshes dimensions only from
        // an IDR with matching parameter sets. A delta can carry old dimensions.
        let confirmed = keyframe && dimensions.is_some() && mime.eq_ignore_ascii_case("video/H264");
        if confirmed {
            self.first_elapsed_ms.get_or_insert(elapsed_ms);
            self.confirmed += 1;
            self.adjacent_pairs += u64::from(self.previous);
            self.payload_bytes += bytes as u64;
        }
        self.previous = confirmed;
    }
}

/// One RID's SDK egress interval. The estimate is shared by the connection.
#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct VideoSendWindow {
    pub from_elapsed_ms: u64,
    pub through_elapsed_ms: u64,
    pub payload_bps: u64,
    pub connection_feedback_seen: bool,
    pub connection_available_bps: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct VideoAdmission {
    pub send_window: Option<VideoSendWindow>,
    pub pair: Uuid,
    pub output: Uuid,
    pub rid: Option<str0m::media::Rid>,
    pub output_elapsed_ms: u64,
    pub admitted_video_aus: u64,
    pub submitted_h264_idrs: SubmittedH264Idrs,
    pub reader: Option<VideoReaderSample>,
    pub last_blocked: Option<VideoBlockSample>,
    pub last_submitted: Option<VideoSubmittedSample>,
    pub retired: bool,
}

pub(crate) fn video_admission(sample: VideoAdmission) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        buffer.sample_video(sample);
    }
}

/// Samples complete encoded input access units admitted after RTP depacketization
/// and codec recovery filtering, before downstream media processing.
pub(crate) fn video_input_admission(source: Uuid, admitted_video_aus: u64, phase: &str) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        let fact = serde_json::json!({
            "event": "video_input_admission", "sourceId": source,
            "admittedVideoAus": admitted_video_aus, "phase": phase,
        });
        buffer.push(
            &Record::builder()
                .level(log::Level::Info)
                .args(format_args!("{fact}"))
                .build(),
            "piik.rtc",
        );
    }
}

pub(crate) fn video_output_retired(pair: Uuid, output: Uuid, rid: &str, count: u64, elapsed: std::time::Duration) {
    let mut state = RECORDER.lock();
    if let Some(buffer) = state.buffer.as_mut() {
        buffer.push(
            &Record::builder()
                .level(log::Level::Info)
                .args(format_args!("Video output: pair={pair} output={output} rid={rid} elapsed_ms={} admitted_video_aus={count} retired=true", elapsed.as_millis()))
                .build(),
            "piik.rtc",
        );
    }
}

#[cfg(all(feature = "capture", windows))]
pub(crate) fn encoder_exit(status: std::process::ExitStatus) {
    record_capture_fact(serde_json::json!({
        "event": "encoder_process_exited", "success": status.success(), "code": status.code()
    }));
}

#[cfg(all(feature = "capture", windows))]
pub(crate) fn capture_catalog_failed(reason: &'static str) {
    record_capture_fact(serde_json::json!({"event": "capture_catalog_failed", "reason": reason}));
}

#[cfg(all(feature = "capture", windows))]
pub(crate) fn capture_preview(kind: crate::capture::TargetKind) -> impl FnMut(&'static str) {
    let started = Instant::now();
    let mut previous = None;
    move |stage| {
        let mut state = RECORDER.lock();
        let Some(buffer) = state.buffer.as_mut() else { return };
        // Keep just the latest stage of this request in the restart checkpoint.
        // A new sequence lets the existing writer notice progress after a flush.
        if let Some(index) = previous.and_then(|seq| buffer.session.iter().rposition(|e| e.sequence == seq)) {
            buffer.session.remove(index);
        }
        buffer.fact("piik.capture", log::Level::Info, serde_json::json!({
            "event": "capture_preview", "kind": kind, "stage": stage, "elapsedMs": started.elapsed().as_millis()
        }));
        previous = Some(buffer.sequence);
    }
}

#[cfg(all(feature = "capture", windows))]
fn record_capture_fact(fact: serde_json::Value) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        buffer.fact("piik.capture", log::Level::Info, fact);
    }
}

/// Record the affected view without its title, address or document identifiers.
pub fn webview_process_exited(role: &'static str, kind: &'static str) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        let fact = serde_json::json!({"event": "webview_process_exited", "role": role, "kind": kind});
        buffer.fact("piik.app", log::Level::Warn, fact);
    }
}

/// Record an Android WebView TLS rejection without URL, host or certificate identifiers.
pub fn webview_ssl_error(primary_error: i32, main_frame: bool) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        let fact = serde_json::json!({
            "event": "webview_ssl_error",
            "primaryError": primary_error,
            "mainFrame": main_frame,
        });
        buffer.fact("piik.app", log::Level::Warn, fact);
    }
}

/// Cumulative milliseconds from launcher Open ingress, present for stages reached.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherOpenMilestones {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handler_ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_send_ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_headers_ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatched_ms: Option<u128>,
}

pub fn launcher_open_finished(level: log::Level, status: Option<u16>, duration_ms: u128, milestones: &LauncherOpenMilestones) {
    RECORDER.launcher_open_finished(level, status, duration_ms, milestones);
}

/// Records a fixed App tunnel lifecycle fact without provider output or the public address.
pub fn public_address_fact(level: log::Level, fact: serde_json::Value) {
    if let Some(buffer) = RECORDER.lock().buffer.as_mut() {
        buffer.fact("piik.app", level, fact);
    }
}

/// Observations accepted from an approved page. Each field has a fixed technical meaning.
#[derive(serde::Deserialize, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PageReceiverObservation {
    Assigned { publication_id: Uuid, input_flow_id: Option<Uuid> },
    Associated,
    Decoded,
    Presented,
    PlaybackError { code: Option<u8> },
    VoicePlaying,
    VoicePlayRejected { exception_name: VoicePlayException },
    LastDecodeSample { frames_decoded: u64, observed_at_ms: u64 },
    InboundStats { kind: ReceiverMediaKind, bytes_received: Option<u64>, packets_received: Option<u64>, frames_decoded: Option<u64> },
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiverMediaKind { Audio, Video }

#[derive(serde::Deserialize, Serialize)]
pub enum VoicePlayException {
    NotAllowedError,
    NotSupportedError,
    AbortError,
    #[serde(rename = "unknown")]
    Unknown,
}

pub fn page_receiver_observed(owner: Uuid, pair: Uuid, flow: Uuid, observation: PageReceiverObservation) {
    RECORDER.retained_media_fact("piik.page", log::Level::Info, serde_json::json!({
        "event":"page_receiver_observed","ownerId":owner,"pairId":pair,"flowId":flow,"observation":observation
    }));
}

pub(crate) fn retired_rtc_sample(level: log::Level, fact: serde_json::Value) {
    RECORDER.retired_rtc_sample(level, fact);
}

/// Record one terminal App control or page lifetime event.
pub fn app_retired(owner: Uuid, page: Option<Uuid>, reason: &'static str) {
    let mut state = RECORDER.lock();
    let Some(buffer) = state.buffer.as_mut() else {
        return;
    };
    let event = if page.is_some() {
        "page_retired"
    } else {
        "control_retired"
    };
    buffer.note_session(serde_json::json!({"event": event, "reason": reason}));
    let message = serde_json::json!({"event": event, "ownerId": owner, "pageId": page, "reason": reason});
    buffer.push(
        &Record::builder()
            .level(log::Level::Info)
            .args(format_args!("{message}"))
            .build(),
        "piik.app",
    );
}

/// A bounded summary from the local Windows presentation loop.
#[cfg(all(feature = "capture", windows))]
pub fn window_loop_lateness(
    window_ms: u128,
    samples: u32,
    max_ms: u128,
    at_least_16_ms: u32,
    at_least_50_ms: u32,
    at_least_100_ms: u32,
) {
    let mut state = RECORDER.lock();
    let Some(buffer) = state.buffer.as_mut() else {
        return;
    };
    let message = serde_json::json!({
        "event": "window_loop_lateness",
        "window_ms": window_ms,
        "samples": samples,
        "max_ms": max_ms,
        "at_least_16_ms": at_least_16_ms,
        "at_least_50_ms": at_least_50_ms,
        "at_least_100_ms": at_least_100_ms,
    });
    buffer.push(
        &Record::builder()
            .level(log::Level::Info)
            .args(format_args!("{message}"))
            .build(),
        "piik.app",
    );
}
/// The selected sound scope is useful even when capture succeeds without an error.
#[cfg(all(feature = "capture", windows))]
pub(crate) fn system_audio_source(process: Option<(u32, bool)>) {
    RECORDER.system_audio_source(process);
}

thread_local! {
    static IN_PANIC_HOOK: Cell<bool> = const { Cell::new(false) };
}

struct PanicHookGuard;
impl Drop for PanicHookGuard {
    fn drop(&mut self) {
        IN_PANIC_HOOK.with(|active| active.set(false));
    }
}

fn panic_payload(payload: &(dyn Any + Send)) -> &str {
    if let Some(text) = payload.downcast_ref::<&str>() {
        text
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.as_str()
    } else {
        "non-string panic payload"
    }
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let reentrant = IN_PANIC_HOOK.with(|active| active.replace(true));
        if !reentrant {
            let _guard = PanicHookGuard;
            RECORDER.record_panic(info);
            previous(info);
        } else {
            previous(info);
        }
    }));
}

/// Starts this process's history and installs its logger. The App calls it before anything can
/// log; a later call changes nothing, so it survives Android runtime restarts in one PID.
pub fn install() -> Result<()> {
    INSTALLED
        .get_or_init(|| {
            log::set_logger(&RECORDER)?;
            log::set_max_level(LevelFilter::Info);
            install_panic_hook();
            Ok(())
        })
        .as_ref()
        .map_err(|error| anyhow!("App diagnostics could not start: {error}"))?;
    let mut state = RECORDER.lock();
    state.buffer.get_or_insert_with(Buffer::new);
    Ok(())
}

/// CLI entry points keep their terminal output through the same recorder.
pub fn install_console() -> Result<()> {
    install()?;
    RECORDER.lock().console_echo = true;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecentEvent {
    pub sequence: u64,
    pub elapsed_ms: u64,
    pub level: &'static str,
    pub target: String,
    pub message: String,
}

/// Returns up to `limit` newest sanitized diagnostic events already held in memory.
pub fn recent_events(limit: usize) -> Vec<RecentEvent> {
    RECORDER.recent_events(limit)
}

/// A report of this process as it stands: the pairs' state and the history recorded since
/// [`install`].
pub fn snapshot() -> Snapshot {
    RECORDER.snapshot()
}

#[derive(Clone, Serialize)]
struct Event {
    sequence: u64,
    at_ms: u64,
    elapsed_ms: u64,
    level: &'static str,
    target: String,
    module: Option<String>,
    file: Option<String>,
    line: Option<u32>,
    message: Box<str>,
}
/// A bounded tail of lifecycle facts and recorded failures for the next start.
const SESSION_EVENTS: usize = 128;

#[derive(Clone, Serialize)]
pub struct SessionEvent {
    pub sequence: u64,
    at_ms: u64,
    detail: serde_json::Value,
}

impl SessionEvent {
    pub fn is_webview_exit(&self) -> bool {
        self.detail["event"] == "webview_process_exited"
    }
    pub fn is_error(&self) -> bool {
        self.detail["level"].as_str() == Some("ERROR")
    }
    pub fn is_failure(&self) -> bool {
        matches!(self.detail["level"].as_str(), Some("WARN" | "ERROR"))
    }
    pub fn retains_clean_session(&self) -> bool {
        self.is_webview_exit() || self.is_failure() || self.is_media_outcome()
    }
    fn is_media_outcome(&self) -> bool {
        match self.detail["event"].as_str() {
            Some("page_receiver_observed" | "retired_stream_sample"
                | "android_capture_window" | "android_encode_window") => true,
            Some("retired_connection_sample") => !self.detail["sampleTimestampMs"].is_null() || !self.detail["bweBps"].is_null(),
            None => match self.detail["event"]["stage"].as_str() {
                Some("selected_pair" | "transport_connected") => true,
                Some("preparation_finished") => self.detail["event"]["outcome"] == "succeeded",
                _ => false,
            },
            _ => false,
        }
    }
    fn preparation_key(&self) -> Option<(&str, &str, &str)> {
        let event = &self.detail["event"];
        Some((self.detail["pairId"].as_str()?, event["connection_id"].as_str()?, event["grant_id"].as_str()?))
    }
    pub fn message_truncated(&self) -> bool { self.detail["truncated"] == true }
}

/// Keep at most one observation per stage for an attempt. A later connection
/// or grant on the same pair cannot fill a gap in an earlier attempt.
const PREPARATION_STAGES: [&str; 6] = [
    "preparation", "preparation_initial_survey_finished", "mappings",
    "hypotheses", "preparation_checks_finished", "preparation_stopped",
];

/// Both limits preserve the last failure and the evidence that a path came up later.
pub fn session_tail_removal_index(events: &[SessionEvent]) -> Option<usize> {
    let (mut view, mut panic, mut error, mut failure) = (None, None, None, None);
    let (mut selected, mut connected, mut succeeded) = (None, None, None);
    let mut timeout = None;
    let mut within_attempt = false;
    let mut context = [None; PREPARATION_STAGES.len()];
    let mut pending = [None; PREPARATION_STAGES.len()];
    for (index, entry) in events.iter().enumerate().rev() {
        if entry.is_webview_exit() { view.get_or_insert(index); }
        if entry.is_failure() {
            failure.get_or_insert(index);
            if entry.is_error() { error.get_or_insert(index); }
        }
        let event = &entry.detail["event"];
        if event == "panic" { panic.get_or_insert(index); }
        let Some(stage) = event["stage"].as_str() else { continue };
        if within_attempt && matches!(stage, "preparation_started" | "preparation_finished")
            && entry.preparation_key() == timeout.map(|(_, key)| key)
        {
            within_attempt = false;
        }
        match stage {
            "selected_pair" => { selected.get_or_insert(index); }
            "transport_connected" => { connected.get_or_insert(index); }
            "preparation_finished" if event["outcome"] == "succeeded" => { succeeded.get_or_insert(index); }
            "preparation_finished" if event["outcome"] == "timed_out" && timeout.is_none() => {
                timeout = entry.preparation_key().map(|key| (index, key));
                within_attempt = timeout.is_some();
            }
            _ => {
                let Some(slot) = PREPARATION_STAGES.iter().position(|&name| name == stage) else { continue };
                if let Some((_, key)) = timeout {
                    if within_attempt && entry.preparation_key() == Some(key) { context[slot].get_or_insert(index); }
                } else {
                    // The count limit evicts before inserting the terminal event.
                    // Leave room for the most recent checks until their outcome is known.
                    pending[slot].get_or_insert(index);
                }
            }
        }
    }
    let protected = [view, panic, error, failure, selected, connected, succeeded, timeout.map(|(index, _)| index)];
    let (mut media, mut warning, mut recent) = (None, None, None);
    for (index, entry) in events.iter().enumerate() {
        if protected.contains(&Some(index)) || context.contains(&Some(index)) { continue; }
        if pending.contains(&Some(index)) {
            recent.get_or_insert(index);
        } else if entry.is_failure() {
            warning.get_or_insert(index);
        } else if entry.is_media_outcome() {
            media.get_or_insert(index);
        } else {
            return Some(index);
        }
    }
    media.or(warning).or(recent)
}

pub fn current_sequence() -> u64 {
    RECORDER.lock().buffer.as_ref().map_or(0, |buffer| buffer.sequence)
}

/// Rotate the checkpoint tail independently of the process-wide log and sequence.
pub fn begin_session_checkpoint() -> u64 {
    let mut state = RECORDER.lock();
    let Some(buffer) = state.buffer.as_mut() else { return 0 };
    buffer.session.clear();
    buffer.session_evictions = 0;
    buffer.sequence
}

/// Return the current run's retained facts and capacity evictions only after a new fact.
pub fn session_changes(after: u64) -> Option<(Vec<SessionEvent>, usize)> {
    let state = RECORDER.lock();
    let buffer = state.buffer.as_ref()?;
    (buffer.session.back()?.sequence > after)
        .then(|| (buffer.session.iter().cloned().collect(), buffer.session_evictions))
}

pub fn session_tail_after(baseline: u64, after: u64) -> Option<Vec<SessionEvent>> {
    let (mut events, _) = session_changes(after.max(baseline))?;
    events.retain(|event| event.sequence > baseline);
    Some(events)
}

#[cfg(test)]
fn session_tail(after: u64) -> Option<Vec<SessionEvent>> {
    session_tail_after(0, after)
}

struct Buffer {
    session: VecDeque<SessionEvent>,
    session_evictions: usize,
    started: Instant,
    started_at_ms: u64,
    events: VecDeque<Event>,
    video_samples: VecDeque<(u64, VideoAdmission)>,
    bytes: usize,
    sequence: u64,
    evicted: u64,
    truncated: u64,
}
impl Buffer {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            session: VecDeque::new(),
            session_evictions: 0,
            started_at_ms: now_ms(),
            events: VecDeque::new(),
            video_samples: VecDeque::new(),
            bytes: 0,
            sequence: 0,
            evicted: 0,
            truncated: 0,
        }
    }

    // push merges warning details into the fact reserved for this same sequence.
    fn fact(&mut self, target: &str, level: log::Level, fact: serde_json::Value) -> u64 {
        let message = fact.to_string();
        let at_ms = self.note_session(fact);
        self.push(&Record::builder().level(level).args(format_args!("{message}")).build(), target);
        at_ms
    }

    fn note_session(&mut self, detail: serde_json::Value) -> u64 {
        if self.session.len() == SESSION_EVENTS {
            self.session_evictions += 1;
            if let Some(oldest) = session_tail_removal_index(self.session.make_contiguous()) {
                self.session.remove(oldest);
            } else {
                self.session.pop_front();
            }
        }
        let at_ms = now_ms();
        self.session.push_back(SessionEvent { sequence: self.sequence + 1, at_ms, detail });
        at_ms
    }

    fn sample_video(&mut self, sample: VideoAdmission) {
        if self.video_samples.len() == MAX_RECORDS {
            self.video_samples.pop_front();
        }
        self.video_samples.push_back((now_ms(), sample));
    }

    fn push(&mut self, record: &Record<'_>, target: &str) {
        let mut text = LimitedText::default();
        let _ = write!(text, "{}", record.args());
        let mut clean = LimitedText::default();
        let _ = clean.write_str(&technical_text(&text.text));
        self.truncated += u64::from(text.truncated || clean.truncated);
        if record.level() <= log::Level::Warn {
            let detail = serde_json::json!({
                "component":target,"level":record.level().as_str(),"module":record.module_path(),
                "file":record.file().and_then(|name| std::path::Path::new(name).file_name()?.to_str()),"line":record.line(),
                "message":&clean.text,"truncated":text.truncated || clean.truncated
            });
            let upcoming = self.sequence + 1;
            if let Some(current) = self.session.back_mut().filter(|event| event.sequence == upcoming) {
                if let (serde_json::Value::Object(fields), Some(object)) = (detail, current.detail.as_object_mut()) {
                    for (name, value) in fields {
                        object.entry(name).or_insert(value);
                    }
                }
            } else { self.note_session(detail); }
        }
        self.sequence += 1;
        let at_ms = self.session.back().filter(|event| event.sequence == self.sequence)
            .map_or_else(now_ms, |event| event.at_ms);
        let event = Event {
            sequence: self.sequence,
            at_ms,
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            level: record.level().as_str(),
            target: target.into(),
            module: record.module_path().map(str::to_owned),
            file: record.file().and_then(|name| std::path::Path::new(name).file_name()?.to_str()).map(str::to_owned),
            line: record.line(),
            message: clean.text.into_boxed_str(),
        };
        self.bytes += event_bytes(&event);
        self.events.push_back(event);
        while self.events.len() > MAX_RECORDS || self.bytes > MAX_BYTES {
            let Some(removed) = self.events.pop_front() else { break };
            self.bytes = self.bytes.saturating_sub(event_bytes(&removed));
            self.evicted += 1;
        }
    }
}
fn event_bytes(event: &Event) -> usize {
    std::mem::size_of::<Event>() + event.message.len() + event.target.len()
        + event.module.as_ref().map_or(0, String::len) + event.file.as_ref().map_or(0, String::len)
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn own_target(value: &str) -> bool { value == "piik" || value.starts_with("piik.") || value.starts_with("piik_") }
fn target(value: &str) -> Option<&str> {
    let dependency = value.split("::").next().unwrap_or(value);
    (own_target(value) || matches!(dependency, "str0m" | "is" | "dimpl" | "rtc_turn" | "rtc_stun" | "rtc_crypto" | "netwatch" | "portmapper" | "noq_udp" | "rustls" | "tungstenite" | "tokio_tungstenite" | "reqwest" | "hyper"))
        .then_some(value)
}
fn enabled_target(value: &str, level: log::Level) -> bool {
    target(value).is_some() && level <= if own_target(value) { log::Level::Info } else { log::Level::Warn }
}
#[derive(Clone, Copy, Serialize)]
struct PairFact {
    at_ms: u64,
    #[serde(flatten)]
    event: RtcPairEvent,
}

/// The last fact of each stage for each pair this process has known, newest pairs kept. It is
/// the answer to "how does this connection stand, and how did it get there": whether a
/// preparation ran, what it observed and how it ended, which path was selected, how it closed.
struct Pairs {
    order: VecDeque<Uuid>,
    facts: std::collections::BTreeMap<Uuid, Vec<PairFact>>,
}
impl Pairs {
    const fn new() -> Self {
        Self {
            order: VecDeque::new(),
            facts: std::collections::BTreeMap::new(),
        }
    }
    fn note(&mut self, pair: Uuid, event: RtcPairEvent, at_ms: u64) {
        if !self.facts.contains_key(&pair) {
            self.order.push_back(pair);
            while self.order.len() > MAX_PAIRS {
                let oldest = self.order.pop_front().unwrap();
                self.facts.remove(&oldest);
            }
        }
        // The last fact of each stage, in the order the stages last happened: a pair that
        // disconnected and connected again ends on connected.
        let facts = self.facts.entry(pair).or_default();
        let stage = std::mem::discriminant(&event);
        facts.retain(|known| std::mem::discriminant(&known.event) != stage);
        facts.push(PairFact { at_ms, event });
    }
    fn snapshot(&self) -> Vec<(Uuid, Vec<PairFact>)> {
        self.order
            .iter()
            .filter_map(|pair| Some((*pair, self.facts.get(pair)?.clone())))
            .collect()
    }
}

struct RecorderState {
    buffer: Option<Buffer>,
    console_echo: bool,
    pairs: Pairs,
    environment: Option<RuntimeEnvironment>,
    #[cfg(all(feature = "capture", windows))]
    captures: capture_frames::Captures,
}

struct Recorder(Mutex<RecorderState>);
impl Recorder {
    fn lock(&self) -> MutexGuard<'_, RecorderState> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn retired_rtc_sample(&self, level: log::Level, mut fact: serde_json::Value) {
        if let Some(error) = fact["error"].as_str() {
            let mut summary = LimitedText::default();
            let _ = summary.write_str(&technical_text(error));
            fact["error"] = summary.text.into();
            fact["truncated"] = summary.truncated.into();
        }
        self.retained_media_fact("piik.rtc", level, fact);
    }

    fn retained_media_fact(&self, target: &str, level: log::Level, fact: serde_json::Value) {
        let mut state = self.lock();
        if let Some(buffer) = state.buffer.as_mut() {
            buffer.fact(target, level, fact);
        }
    }

    fn launcher_open_finished(&self, level: log::Level, status: Option<u16>, duration_ms: u128, milestones: &LauncherOpenMilestones) {
        if let Some(buffer) = self.lock().buffer.as_mut() {
            let mut fact = serde_json::json!({
                "event": if status.is_some() { "launcher_open_completed" } else { "launcher_open_interrupted" },
                "durationMs": duration_ms, "milestones": milestones,
            });
            if let Some(status) = status {
                fact["status"] = status.into();
            }
            buffer.fact("piik.app", level, fact);
        }
    }

    fn record_panic(&self, info: &PanicHookInfo<'_>) {
        let thread = std::thread::current();
        let location = info.location();
        self.record_panic_detail(
            thread.name(),
            location.map(std::panic::Location::file),
            location.map(std::panic::Location::line),
            location.map(std::panic::Location::column),
            panic_payload(info.payload()),
        );
    }

    fn record_panic_detail(
        &self,
        thread: Option<&str>,
        file: Option<&str>,
        line: Option<u32>,
        column: Option<u32>,
        raw_message: &str,
    ) {
        let mut state = match self.0.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        let Some(buffer) = state.buffer.as_mut() else {
            return;
        };
        let mut raw = LimitedText::default();
        let _ = raw.write_str(raw_message);
        let mut clean = LimitedText::default();
        let _ = clean.write_str(&technical_text(&raw.text));
        let file = file.and_then(|name| std::path::Path::new(name).file_name()?.to_str());
        let thread = thread.map(technical_text);
        let fact = serde_json::json!({
            "event": "panic",
            "thread": thread,
            "file": file,
            "line": line,
            "column": column,
            "message": clean.text,
        });
        let mut session_fact = fact.clone();
        if raw.truncated || clean.truncated {
            if let Some(object) = session_fact.as_object_mut() {
                object.insert("truncated".into(), serde_json::Value::Bool(true));
            }
        }
        buffer.note_session(session_fact);
        buffer.push(
            &Record::builder()
                .level(log::Level::Error)
                .file(file)
                .line(line)
                .args(format_args!("{fact}"))
                .build(),
            "piik.app",
        );
    }

    fn recent_events(&self, limit: usize) -> Vec<RecentEvent> {
        if limit == 0 {
            return Vec::new();
        }
        let state = self.lock();
        let Some(buffer) = state.buffer.as_ref() else {
            return Vec::new();
        };
        let skip = buffer.events.len().saturating_sub(limit);
        buffer
            .events
            .iter()
            .skip(skip)
            .map(|event| RecentEvent {
                sequence: event.sequence,
                elapsed_ms: event.elapsed_ms,
                level: event.level,
                target: event.target.clone(),
                message: event.message.to_string(),
            })
            .collect()
    }

    fn snapshot(&self) -> Snapshot {
        let state = self.lock();
        let buffer = state.buffer.as_ref();
        Snapshot {
            previous_sessions: Vec::new(),
            page_report: None,
            collector_errors: Vec::new(),
            app_state: None,
            environment: state.environment.clone(),
            #[cfg(all(feature = "capture", windows))]
            capture_sources: state.captures.samples(),
            started_at_ms: buffer.map(|buffer| buffer.started_at_ms),
            evicted: buffer.map_or(0, |buffer| buffer.evicted),
            truncated: buffer.map_or(0, |buffer| buffer.truncated),
            retained_bytes: buffer.map_or(0, |buffer| buffer.bytes),
            events: buffer
                .map(|buffer| buffer.events.iter().cloned().collect())
                .unwrap_or_default(),
            pairs: state.pairs.snapshot(),
            video_samples: buffer.map(|buffer| buffer.video_samples.clone()).unwrap_or_default(),
        }
    }

    const fn new() -> Self {
        Self(Mutex::new(RecorderState {
            buffer: None,
            console_echo: false,
            pairs: Pairs::new(),
            environment: None,
            #[cfg(all(feature = "capture", windows))]
            captures: capture_frames::Captures::new(),
        }))
    }

    fn rtc_pair(&self, pair: Uuid, event: RtcPairEvent) {
        let mut state = self.lock();
        let at_ms = if let Some(buffer) = state.buffer.as_mut() {
            let level = match event {
                RtcPairEvent::PairSetupFailed
                | RtcPairEvent::TransportFailed { .. }
                | RtcPairEvent::PreparationFinished {
                    outcome: PreparationOutcome::Failed
                        | PreparationOutcome::TimedOut
                        | PreparationOutcome::PeerRefused
                        | PreparationOutcome::TaskFailed
                        | PreparationOutcome::CommitFailed,
                    ..
                } => log::Level::Warn,
                _ => log::Level::Info,
            };
            // Fields are reviewed values. Keep the existing UUID for correlation with the page.
            let fact = serde_json::json!({"pairId": pair, "event": event});
            buffer.fact("piik.rtc", level, fact)
        } else {
            now_ms()
        };
        state.pairs.note(pair, event, at_ms);
    }
    #[cfg(any(test, all(feature = "capture", windows)))]
    fn system_audio_source(&self, process: Option<(u32, bool)>) {
        let mut state = self.lock();
        let Some(buffer) = state.buffer.as_mut() else {
            return;
        };
        let (scope, process_id) = match process {
            None => ("default-output", None),
            Some((pid, true)) => ("include-process-tree", Some(pid)),
            Some((pid, false)) => ("exclude-process-tree", Some(pid)),
        };
        buffer.note_session(serde_json::json!({"event": "system_audio_configured", "scope": scope}));
        buffer.push(
            &Record::builder()
                .level(log::Level::Info)
                .args(format_args!(
                    "System audio configured: scope={scope} selected_pid={process_id:?} native_process_id={}",
                    std::process::id(),
                ))
                .build(),
            "piik.capture",
        );
    }
}
impl Log for Recorder {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        enabled_target(metadata.target(), metadata.level())
            && self.lock().buffer.is_some()
    }
    fn log(&self, record: &Record<'_>) {
        // Log callers may bypass enabled(); the sink enforces its own boundary.
        let Some(target) = target(record.target()) else {
            return;
        };
        if !enabled_target(target, record.level()) {
            return;
        }
        let echo = {
            let mut state = self.lock();
            let console = state.console_echo;
            state.buffer.as_mut().and_then(|buffer| {
                buffer.push(record, target);
                if console { buffer.events.back().map(|event| event.message.clone()) } else { None }
            })
        };
        if let Some(message) = echo {
            let _ = writeln!(std::io::stderr().lock(), "{message}");
        }
    }
    fn flush(&self) {}
}
#[derive(Default)]
struct LimitedText {
    text: String,
    truncated: bool,
}
impl fmt::Write for LimitedText {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        let mut length = (MAX_RECORD_BYTES - self.text.len()).min(value.len());
        while !value.is_char_boundary(length) {
            length -= 1;
        }
        self.text.push_str(&value[..length]);
        self.truncated |= length != value.len();
        Ok(())
    }
}
pub struct Snapshot {
    previous_sessions: Vec<(usize, serde_json::Value)>,
    page_report: Option<serde_json::Value>,
    collector_errors: Vec<serde_json::Value>,
    app_state: Option<serde_json::Value>,
    environment: Option<RuntimeEnvironment>,
    #[cfg(all(feature = "capture", windows))]
    capture_sources: Vec<capture_frames::Sample>,
    started_at_ms: Option<u64>,
    evicted: u64,
    truncated: u64,
    retained_bytes: usize,
    events: Vec<Event>,
    video_samples: VecDeque<(u64, VideoAdmission)>,
    pairs: Vec<(Uuid, Vec<PairFact>)>,
}
impl Snapshot {
    pub fn with_previous_session(self, previous: Option<Vec<u8>>) -> Self {
        self.with_session_at(1, previous)
    }
    pub fn with_session_at(mut self, slot: usize, previous: Option<Vec<u8>>) -> Self {
        if let Some(bytes) = previous {
            match serde_json::from_slice(&bytes) {
                Ok(value) => self.previous_sessions.push((slot, value)),
                Err(error) => self.collector_errors.push(serde_json::json!({
                    "collector":"previous-session", "slot":slot, "reason":"invalid_json", "error":error.to_string()
                })),
            }
        }
        self
    }
    pub fn with_page_report(mut self, page: serde_json::Value) -> Self { self.page_report = Some(page); self }
    pub fn with_app_state(mut self, state: serde_json::Value) -> Self { self.app_state = Some(state); self }
    pub fn with_collector_error(mut self, collector: &str, reason: &str) -> Self {
        self.collector_errors.push(serde_json::json!({"collector":collector,"reason":reason}));
        self
    }
    pub fn partial(&self) -> bool {
        self.evicted > 0 || self.truncated > 0 || !self.collector_errors.is_empty()
            || self.previous_sessions.iter().any(|(_, v)| v["partial"] == true)
            || self.page_report.as_ref().is_some_and(|v| v["partial"] == true)
            || self.app_state.as_ref().is_some_and(|v| v["partial"] == true)
    }

    /// All sections share one projection; the recorder lock is already released.
    pub fn write_archive(self, output: impl Write, version: &str, revision: &str,
        package_target: &str, options: ExportOptions) -> Result<()> {
        use serde_json::{json, Map, Value};
        let partial = self.partial();
        let mut sections = Map::new();
        sections.insert("metadata.json".into(), json!({
            "version":version,"revision":revision,"packageTarget":package_target,
            "os":std::env::consts::OS,"arch":std::env::consts::ARCH,"runtimeEnvironment":self.environment.unwrap_or_default().at_export(),
            "probes":probes(),"pairs":self.pairs.len(),"includeNetworkAddresses":options.include_network_addresses,
            "startedAtMs":self.started_at_ms,"exportedAtMs":now_ms(),
            "maxRecords":MAX_RECORDS,"maxBytes":MAX_BYTES,"maxRecordBytes":MAX_RECORD_BYTES,
            "retainedRecords":self.events.len(),"retainedBytes":self.retained_bytes,
            "firstRecordAtMs":self.events.first().map(|event|event.at_ms),"lastRecordAtMs":self.events.last().map(|event|event.at_ms),
            "evicted":self.evicted,"truncated":self.truncated,"partial":partial,"collectorErrors":self.collector_errors
        }));
        sections.insert("connections.json".into(), json!(self.pairs.iter().map(|(pair, facts)|
            json!({"pairId":pair,"facts":facts})).collect::<Vec<_>>()));
        sections.insert("events.ndjson".into(), serde_json::to_value(self.events)?);
        if !self.video_samples.is_empty() {
            sections.insert("video-admission.ndjson".into(), json!(self.video_samples.into_iter().map(|(at_ms, sample)| json!({
                "pairId":sample.pair,"output":sample.output,
                "rid":sample.rid.as_deref().unwrap_or(""),"at_ms":at_ms,
                "output_elapsed_ms":sample.output_elapsed_ms,"admitted_video_aus":sample.admitted_video_aus,
                "submitted_h264_idrs":sample.submitted_h264_idrs,"send_window":sample.send_window,
                "reader":sample.reader,"last_blocked":sample.last_blocked,
                "last_submitted":sample.last_submitted,"retired":sample.retired
            })).collect::<Vec<_>>()));
        }
        #[cfg(all(feature = "capture", windows))]
        if !self.capture_sources.is_empty() { sections.insert("capture-frames.json".into(), serde_json::to_value(self.capture_sources)?); }
        for (slot, value) in self.previous_sessions {
            let name = if slot == 1 { "previous-session.json".into() }
                else { format!("previous-session-{slot}.json") };
            sections.insert(name, value);
        }
        if let Some(value) = self.page_report { sections.insert("page-report.json".into(), value); }
        if let Some(value) = self.app_state { sections.insert("app-state.json".into(), value); }
        let projected = project_report(Value::Object(sections), options);
        let mut zip = ZipWriter::new_stream(output);
        let file_options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, value) in projected.as_object().expect("report sections") {
            zip.start_file(name, file_options)?;
            if name.ends_with(".ndjson") {
                for record in value.as_array().expect("record array") {
                    serde_json::to_writer(&mut zip, record)?; zip.write_all(b"\n")?;
                }
            } else { serde_json::to_writer(&mut zip, value)?; }
        }
        zip.finish()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_frame_summaries_survive_clean_session_trimming_alongside_legacy_media_facts() -> Result<()> {
        for event in ["android_capture_window", "android_encode_window", "retired_stream_sample"] {
            let mut buffer = Buffer::new();
            buffer.fact("piik.capture", log::Level::Info, serde_json::json!({"event": event}));
            assert!(buffer.session.iter().any(SessionEvent::retains_clean_session), "{event}");
            for _ in 0..SESSION_EVENTS {
                buffer.fact("piik.app", log::Level::Info, serde_json::json!({"event": "fixture"}));
            }
            assert_eq!(buffer.session.len(), SESSION_EVENTS);
            assert_eq!(buffer.session_evictions, 1);
            let history = serde_json::to_vec(&serde_json::json!({"events": &buffer.session}))?;
            let snapshot = Recorder::new().snapshot().with_previous_session(Some(history));
            assert_eq!(snapshot.previous_sessions[0].1["events"][0]["detail"]["event"], event);
        }
        Ok(())
    }

    #[test]
    fn one_warning_fact_owns_the_log_timestamp_and_the_checkpoint_sequence() {
        let mut buffer = Buffer::new();
        let fact = serde_json::json!({"event":"fixture", "durationMs":9_007_199_254_740_993_u64});
        let at_ms = buffer.fact("piik.app", log::Level::Warn, fact.clone());
        assert_eq!((buffer.session.len(), buffer.events.len()), (1, 1));
        let retained = &buffer.session[0];
        let logged = &buffer.events[0];
        assert_eq!((retained.sequence, logged.sequence), (1, 1));
        assert_eq!((retained.at_ms, logged.at_ms), (at_ms, at_ms));
        assert_eq!(retained.detail["durationMs"], fact["durationMs"]);
        assert_eq!(retained.detail["component"], "piik.app");
        assert_eq!(retained.detail["level"], "WARN");
        assert_eq!(retained.detail["message"].as_str(), Some(logged.message.as_ref()));
    }

    #[test]
    fn launcher_open_completion_survives_as_structured_previous_session_fact() -> Result<()> {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        recorder.launcher_open_finished(log::Level::Warn, Some(503), 5_017, &LauncherOpenMilestones {
            handler_ms: Some(9), probe_send_ms: Some(17), probe_headers_ms: Some(53),
            ..Default::default()
        });
        let history = {
            let state = recorder.lock();
            let buffer = state.buffer.as_ref().unwrap();
            assert_eq!(buffer.events.len(), 1);
            serde_json::to_vec(&serde_json::json!({"events": &buffer.session}))?
        };
        let mut bytes = Vec::new();
        Recorder::new().snapshot().with_previous_session(Some(history))
            .write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let previous: serde_json::Value = serde_json::from_reader(zip.by_name("previous-session.json")?)?;
        let detail = &previous["events"][0]["detail"];
        assert_eq!(detail["level"], "WARN");
        let outcome: serde_json::Value = serde_json::from_str(detail["message"].as_str().unwrap())?;
        assert_eq!(outcome, serde_json::json!({
            "event": "launcher_open_completed", "status": 503, "durationMs": 5_017,
            "milestones": { "handlerMs": 9, "probeSendMs": 17, "probeHeadersMs": 53 },
        }));
        for (key, value) in outcome.as_object().unwrap() {
            assert_eq!(&detail[key], value);
        }
        Ok(())
    }

    #[test]
    fn preparation_failure_causes_reach_the_export_in_both_detail_modes() -> Result<()> {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let pair = Uuid::new_v4();
        let connection = Uuid::new_v4();
        for phase in ["task", "preparation", "adoption"] {
            let error = anyhow!("synthetic I/O failure errno=10051 cookie=preparation-private-value")
                .context(format!("{phase} failed"));
            let fact = serde_json::json!({"event":"preparation_failed", "pairId":pair,
                "connectionId":connection, "phase":phase, "error":format!("{error:#}")});
            recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
                .args(format_args!("{fact}")).build());
        }
        for include_network_addresses in [false, true] {
            let mut bytes = Vec::new();
            recorder.snapshot().write_archive(&mut bytes, "test", "revision", "fixture",
                ExportOptions { include_network_addresses })?;
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let text = std::io::read_to_string(archive.by_name("events.ndjson")?)?;
            let records = text.lines().map(serde_json::from_str::<serde_json::Value>)
                .collect::<std::result::Result<Vec<_>, _>>()?;
            assert_eq!(records.len(), 3);
            for (record, phase) in records.iter().zip(["task", "preparation", "adoption"]) {
                assert_eq!(record["target"], "piik.rtc");
                assert_eq!(record["level"], "WARN");
                let fact: serde_json::Value = serde_json::from_str(record["message"].as_str().unwrap())?;
                assert_eq!(fact["event"], "preparation_failed");
                assert_eq!(fact["pairId"], pair.to_string());
                assert_eq!(fact["connectionId"], connection.to_string());
                assert_eq!(fact["phase"], phase);
                let cause = fact["error"].as_str().unwrap();
                assert!(cause.contains(&format!("{phase} failed")) && cause.contains("synthetic I/O failure errno=10051"));
            }
            assert!(!text.contains("preparation-private-value"));
        }
        Ok(())
    }

    #[test]
    fn preparation_check_evidence_survives_a_full_tail_before_the_timeout() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let [pair, connection_id, grant_id] = [10, 11, 12].map(Uuid::from_u128);
        for index in 0..SESSION_EVENTS {
            recorder.log(&Record::builder().target("piik.app").level(log::Level::Warn)
                .args(format_args!("warning before the checks {index}")).build());
        }
        recorder.rtc_pair(pair, RtcPairEvent::Mappings {
            connection_id, grant_id, local: MappingKind::Named, remote: MappingKind::Irregular,
        });
        recorder.rtc_pair(pair, RtcPairEvent::PreparationChecksFinished {
            connection_id, grant_id,
            checks: PreparationChecks { socket_count: 1, checks_sent: 7, ..Default::default() },
        });
        recorder.rtc_pair(pair, RtcPairEvent::PreparationFinished {
            connection_id, grant_id, outcome: PreparationOutcome::TimedOut,
        });
        let state = recorder.lock();
        let buffer = state.buffer.as_ref().unwrap();
        assert_eq!(buffer.session.len(), SESSION_EVENTS);
        assert_eq!(buffer.session_evictions, 3);
        let stages: Vec<_> = buffer.session.iter().filter_map(|e| e.detail["event"]["stage"].as_str()).collect();
        assert_eq!(stages, ["mappings", "preparation_checks_finished", "preparation_finished"]);
    }

    #[test]
    fn session_tail_keeps_only_matching_context_for_the_latest_preparation_timeout() -> Result<()> {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let [pair, connection_id, grant_id, stale] = [1, 2, 3, 4].map(Uuid::from_u128);
        let mappings = |connection_id, grant_id| RtcPairEvent::Mappings {
            connection_id, grant_id, local: MappingKind::Named, remote: MappingKind::Irregular,
        };
        let timeout = |grant_id| RtcPairEvent::PreparationFinished {
            connection_id, grant_id, outcome: PreparationOutcome::TimedOut,
        };
        recorder.rtc_pair(pair, mappings(connection_id, stale));
        recorder.rtc_pair(pair, timeout(stale));
        recorder.rtc_pair(pair, mappings(connection_id, grant_id));
        recorder.rtc_pair(pair, RtcPairEvent::Hypotheses { connection_id, grant_id, count: 3, random: false });
        // These newer facts each match only two of the three identifiers.
        recorder.rtc_pair(stale, mappings(connection_id, grant_id));
        recorder.rtc_pair(pair, mappings(stale, grant_id));
        recorder.rtc_pair(pair, mappings(connection_id, stale));
        recorder.rtc_pair(pair, RtcPairEvent::PreparationChecksFinished {
            connection_id, grant_id,
            checks: PreparationChecks { socket_count: 1, checks_sent: 17, ..Default::default() },
        });
        recorder.rtc_pair(pair, RtcPairEvent::PreparationStopped {
            connection_id, grant_id, reason: PreparationStop::DirectSelected,
        });
        recorder.rtc_pair(pair, timeout(grant_id));
        recorder.rtc_pair(pair, RtcPairEvent::SelectedPair {
            ipv6: false, local_address: "192.0.2.1:1234".parse()?, remote_address: "198.51.100.2:5678".parse()?,
        });
        recorder.rtc_pair(pair, RtcPairEvent::TransportConnected);
        recorder.record_panic_detail(None, None, None, None, "fixture panic");
        recorder.log(&Record::builder().target("piik.app").level(log::Level::Error)
            .args(format_args!("later error")).build());
        recorder.rtc_pair(pair, RtcPairEvent::PreparationFinished {
            connection_id, grant_id: stale, outcome: PreparationOutcome::Succeeded,
        });
        for i in 0..SESSION_EVENTS + 1 {
            recorder.log(&Record::builder().target("piik.app").level(log::Level::Warn)
                .args(format_args!("later warning {i}")).build());
        }
        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), SESSION_EVENTS);
        let mut events: Vec<_> = session.iter().cloned().collect();
        // The checkpoint byte limit asks the same selector to trim an existing tail.
        while events.len() > 11 {
            events.remove(session_tail_removal_index(&events).unwrap());
        }
        let stages: Vec<_> = events.iter().filter_map(|e| e.detail["event"]["stage"].as_str()).collect();
        assert_eq!(stages, ["mappings", "hypotheses", "preparation_checks_finished", "preparation_stopped",
            "preparation_finished", "selected_pair", "transport_connected", "preparation_finished"]);
        for event in &events[..5] {
            assert_eq!(event.detail["pairId"], pair.to_string());
            assert_eq!(event.detail["event"]["connection_id"], connection_id.to_string());
            assert_eq!(event.detail["event"]["grant_id"], grant_id.to_string());
        }
        assert_eq!(events[2].detail["event"]["checks_sent"], 17);
        assert_eq!(events[3].detail["event"]["reason"], "direct_selected");
        assert_eq!(events[4].detail["event"]["outcome"], "timed_out");
        assert_eq!(events[7].detail["event"], "panic");
        assert_eq!(events[8].detail["message"], "later error");
        assert_eq!(events[9].detail["event"]["outcome"], "succeeded");
        assert_eq!(events[10].detail["message"], format!("later warning {SESSION_EVENTS}"));
        let history = serde_json::to_vec(&serde_json::json!({"events": events}))?;
        for include_network_addresses in [false, true] {
            let mut bytes = Vec::new();
            Recorder::new().snapshot().with_previous_session(Some(history.clone()))
                .write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions { include_network_addresses })?;
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let previous: serde_json::Value = serde_json::from_reader(zip.by_name("previous-session.json")?)?;
            assert_eq!(previous["events"][2]["detail"]["event"]["checks_sent"], 17);
            assert_eq!(previous["events"][4]["detail"]["event"]["outcome"], "timed_out");
            assert_eq!(previous.to_string().contains("192.0.2.1:1234"), include_network_addresses);
            assert_eq!(previous.to_string().contains("198.51.100.2:5678"), include_network_addresses);
        }
        Ok(())
    }

    #[test]
    fn session_tail_keeps_the_last_failure_without_persisting_long_info_messages() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        recorder.log(&Record::builder().target("piik.capture").level(log::Level::Error)
            .args(format_args!("safeErrorCause errno=5 token=session-private-value")).build());
        for _ in 0..SESSION_EVENTS + 10 {
            recorder.log(&Record::builder().target("piik.capture").level(log::Level::Info)
                .args(format_args!("normal lifecycle information {}", "i".repeat(MAX_RECORD_BYTES))).build());
        }
        let state = recorder.lock();
        let buffer = state.buffer.as_ref().unwrap();
        assert_eq!(buffer.events.len(), SESSION_EVENTS + 11);
        assert_eq!(buffer.session.len(), 1);
        let failure = &buffer.session[0];
        assert!(failure.is_error() && failure.is_failure());
        assert!(failure.detail["message"].as_str().unwrap().contains("safeErrorCause errno=5"));
        assert!(!failure.detail.to_string().contains("session-private-value"));
    }

    #[test]
    fn session_tail_protects_latest_error_and_warn_across_info_flood_and_eviction() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        recorder.log(&Record::builder().target("piik.app").level(log::Level::Error)
            .args(format_args!("earlier fatal cause errno=42")).build());
        for _ in 0..SESSION_EVENTS + 20 {
            recorder.log(&Record::builder().target("piik.storage").level(log::Level::Info)
                .args(format_args!("sqlite timing ms=3")).build());
        }
        recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
            .args(format_args!("later transient warning errno=10051")).build());
        for _ in 0..SESSION_EVENTS + 20 {
            let mut state = recorder.lock();
            let buffer = state.buffer.as_mut().unwrap();
            buffer.note_session(serde_json::json!({"event": "page_retired", "reason": "closed"}));
            buffer.push(&Record::builder().level(log::Level::Info).args(format_args!("retired")).build(), "piik.app");
        }
        {
            let state = recorder.lock();
            let session = &state.buffer.as_ref().unwrap().session;
            assert_eq!(session.len(), SESSION_EVENTS);
            assert!(session.iter().any(|e| e.is_error() && e.detail["message"].as_str().unwrap().contains("earlier fatal cause errno=42")));
            assert!(session.iter().any(|e| e.is_failure() && !e.is_error() && e.detail["message"].as_str().unwrap().contains("later transient warning errno=10051")));
        }
        // Filling the entire tail with warnings evicts non-failures first, then older warnings,
        // while keeping both the earlier ERROR and the latest WARN.
        for index in 0..SESSION_EVENTS + 10 {
            recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
                .args(format_args!("warning burst {index}")).build());
        }
        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), SESSION_EVENTS);
        assert!(session.iter().all(SessionEvent::is_failure));
        assert!(session.iter().any(|e| e.is_error() && e.detail["message"].as_str().unwrap().contains("earlier fatal cause errno=42")));
        assert!(session.back().unwrap().detail["message"].as_str().unwrap().contains(&format!("warning burst {}", SESSION_EVENTS + 9)));
    }

    #[test]
    fn recovery_survives_a_session_full_of_warnings() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let pair = Uuid::new_v4();
        let flood = || {
            for _ in 0..SESSION_EVENTS {
                recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
                    .args(format_args!("binding failed")).build());
            }
        };
        flood();
        recorder.rtc_pair(pair, RtcPairEvent::SelectedPair {
            ipv6: false,
            local_address: "192.0.2.1:1234".parse().unwrap(),
            remote_address: "192.0.2.2:5678".parse().unwrap(),
        });
        recorder.rtc_pair(pair, RtcPairEvent::TransportConnected);
        flood();
        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), SESSION_EVENTS);
        assert!(session.iter().any(|e| e.detail["event"]["remote_address"] == "192.0.2.2:5678"));
        assert!(session.iter().any(|e| e.detail["event"]["stage"] == "transport_connected"));
        assert!(session.back().unwrap().is_failure());
    }

    #[test]
    fn session_tail_evicts_info_media_outcomes_before_older_failures() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let owner = Uuid::from_u128(1);
        let pair = Uuid::from_u128(2);
        let flow = Uuid::from_u128(3);
        recorder.log(&Record::builder().target("piik.app").level(log::Level::Error)
            .args(format_args!("root error errno=7")).build());
        recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
            .args(format_args!("earlier warning errno=8")).build());
        recorder.log(&Record::builder().target("piik.rtc").level(log::Level::Warn)
            .args(format_args!("latest warning errno=9")).build());
        // Flood with Info-level page_receiver_observed events past SESSION_EVENTS.
        for index in 0..SESSION_EVENTS + 20 {
            let mut state = recorder.lock();
            let buffer = state.buffer.as_mut().unwrap();
            let fact = serde_json::json!({
                "event": "page_receiver_observed",
                "ownerId": owner,
                "pairId": pair,
                "flowId": flow,
                "observation": PageReceiverObservation::LastDecodeSample {
                    frames_decoded: index as u64,
                    observed_at_ms: index as u64,
                },
            });
            let message = fact.to_string();
            buffer.note_session(fact);
            buffer.push(
                &Record::builder().level(log::Level::Info).args(format_args!("{message}")).build(),
                "piik.page",
            );
        }
        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), SESSION_EVENTS);
        // Every earlier WARN/ERROR must survive ahead of Info page_receiver_observed events.
        for marker in ["root error errno=7", "earlier warning errno=8", "latest warning errno=9"] {
            assert!(
                session.iter().any(|e| e.is_failure() && e.detail["message"].as_str().is_some_and(|m| m.contains(marker))),
                "failure evicted before info media outcomes: {marker}"
            );
        }
        // Check explicit trimming choice directly via session_tail_removal_index as well.
        let events: Vec<_> = session.iter().cloned().collect();
        let removed = session_tail_removal_index(&events).expect("removable info media outcome");
        assert!(!events[removed].is_failure() && events[removed].is_media_outcome());
    }

    #[test]
    fn retired_rtc_sample_warn_retains_typed_failure_ahead_of_info_receiver_observations() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let owner = Uuid::from_u128(10);
        let pair = Uuid::from_u128(11);
        let connection = Uuid::from_u128(12);
        let flow = Uuid::from_u128(13);

        recorder.retired_rtc_sample(
            log::Level::Info,
            serde_json::json!({
                "event": "retired_connection_sample",
                "reason": RetirementReason::ProjectionRemoved,
                "pairId": pair,
                "connectionId": connection,
                "sampleTimestampMs": 1_000,
                "bweBps": 2_000_000,
            }),
        );
        recorder.retired_rtc_sample(
            log::Level::Warn,
            serde_json::json!({
                "event": "retired_stream_sample",
                "pairId": pair,
                "connectionId": connection,
                "stream": { "kind": "video", "packetsLost": 12 },
            }),
        );
        recorder.retired_rtc_sample(
            log::Level::Warn,
            serde_json::json!({
                "event": "retired_connection_sample",
                "reason": RetirementReason::PeerFailed,
                "pairId": pair,
                "connectionId": connection,
                "sample": null,
                "error": "metrics channel closed errno=10054 token=retired-secret",
            }),
        );

        {
            let state = recorder.lock();
            let buffer = state.buffer.as_ref().unwrap();
            assert_eq!(buffer.events.len(), 3);
            assert_eq!(buffer.events[0].level, "INFO");
            assert_eq!(buffer.events[1].level, "WARN");
            assert_eq!(buffer.events[2].level, "WARN");
            assert_eq!(buffer.events[1].target, "piik.rtc");
            assert_eq!(buffer.events[2].target, "piik.rtc");

            assert!(!buffer.session[0].is_failure());
            assert_eq!(buffer.session[0].detail["event"], "retired_connection_sample");

            let stream = &buffer.session[1];
            assert!(stream.is_failure() && !stream.is_error());
            assert!(stream.retains_clean_session());
            assert_eq!(stream.detail["level"], "WARN");
            assert_eq!(stream.detail["component"], "piik.rtc");
            assert_eq!(stream.detail["event"], "retired_stream_sample");

            let connection_err = &buffer.session[2];
            assert!(connection_err.is_failure() && !connection_err.is_error());
            assert!(connection_err.retains_clean_session());
            assert_eq!(connection_err.detail["level"], "WARN");
            assert_eq!(connection_err.detail["component"], "piik.rtc");
            assert_eq!(connection_err.detail["event"], "retired_connection_sample");
            assert!(connection_err.detail["error"].as_str().is_some_and(|e| e.contains("errno=10054")));
            assert!(!connection_err.detail.to_string().contains("retired-secret"));
        }

        // Flood with Info-level page_receiver_observed events past SESSION_EVENTS.
        for index in 0..SESSION_EVENTS + 20 {
            recorder.retained_media_fact(
                "piik.page",
                log::Level::Info,
                serde_json::json!({
                    "event": "page_receiver_observed",
                    "ownerId": owner,
                    "pairId": pair,
                    "flowId": flow,
                    "observation": PageReceiverObservation::LastDecodeSample {
                        frames_decoded: index as u64,
                        observed_at_ms: index as u64,
                    },
                }),
            );
        }

        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), SESSION_EVENTS);
        assert!(
            session.iter().any(|e| e.is_failure() && e.detail["event"] == "retired_stream_sample"),
            "WARN retired_stream_sample evicted before info page_receiver_observed events"
        );
        assert!(
            session.iter().any(|e| e.is_failure() && e.detail["event"] == "retired_connection_sample"),
            "WARN retired_connection_sample evicted before info page_receiver_observed events"
        );
        assert!(
            !session.iter().any(|e| !e.is_failure() && e.detail["event"] == "retired_connection_sample"),
            "normal INFO retired sample should have been evicted during info media flood"
        );
        let events: Vec<_> = session.iter().cloned().collect();
        let removed = session_tail_removal_index(&events).expect("removable info media outcome");
        assert!(!events[removed].is_failure());
        assert_eq!(events[removed].detail["event"], "page_receiver_observed");
    }

    #[test]
    fn panic_hook_records_sanitized_structured_error_with_basename_path() -> Result<()> {
        const CHILD: &str = "PIIK_TEST_DIAGNOSTIC_PANIC_HOOK";
        if std::env::var_os(CHILD).is_some() {
            install()?;
            let _ = std::panic::catch_unwind(|| {
                panic!("synthetic panic token=panic-hook-secret https://private.invalid/secret?a=1");
            });
            let tail = session_tail(0).expect("panic recorded in session tail");
            let session_panic = tail.iter().find(|event| event.detail["event"] == "panic").expect("session panic entry");
            assert!(session_panic.is_error());
            assert_eq!(session_panic.detail["file"], "diagnostics.rs");
            assert!(session_panic.detail["line"].as_u64().is_some_and(|line| line > 0));
            assert!(session_panic.detail["column"].as_u64().is_some_and(|col| col > 0));
            let session_msg = session_panic.detail["message"].as_str().unwrap();
            assert!(session_msg.contains("synthetic panic"));
            assert!(!session_msg.contains("panic-hook-secret") && !session_msg.contains("/secret"));

            let mut bytes = Vec::new();
            snapshot().write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())?;
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let events = std::io::read_to_string(zip.by_name("events.ndjson")?)?;
            let record = events
                .lines()
                .map(serde_json::from_str::<serde_json::Value>)
                .collect::<std::result::Result<Vec<_>, _>>()?
                .into_iter()
                .find(|entry| entry["level"] == "ERROR" && entry["message"].as_str().is_some_and(|m| m.contains("\"event\":\"panic\"")))
                .expect("panic event in events.ndjson");
            let detail: serde_json::Value = serde_json::from_str(record["message"].as_str().unwrap())?;
            assert_eq!(detail["event"], "panic");
            assert_eq!(detail["file"], "diagnostics.rs");
            assert!(!events.contains("panic-hook-secret") && !events.contains("private.invalid"));
            return Ok(());
        }

        // Direct helper check for path basename stripping and poisoned-mutex recovery.
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = recorder.lock();
            panic!("poison recorder lock");
        }));
        let source = std::path::Path::new("secret_dir").join("worker.rs");
        recorder.record_panic_detail(
            Some("piik-worker"),
            source.to_str(),
            Some(99),
            Some(12),
            "boom access_token=inline-panic-secret",
        );
        let state = recorder.lock();
        let buffer = state.buffer.as_ref().unwrap();
        assert_eq!(buffer.events.len(), 1);
        assert_eq!(buffer.session.len(), 1);
        assert_eq!(buffer.session[0].detail["event"], "panic");
        assert_eq!(buffer.session[0].detail["thread"], "piik-worker");
        assert_eq!(buffer.session[0].detail["file"], "worker.rs");
        assert_eq!(buffer.session[0].detail["line"], 99);
        assert_eq!(buffer.session[0].detail["column"], 12);
        assert_eq!(buffer.session[0].detail["level"], "ERROR");
        assert!(!buffer.session[0].detail.to_string().contains("inline-panic-secret"));
        assert!(!buffer.session[0].detail.to_string().contains("secret_dir"));
        drop(state);
        let record = Record::builder()
            .target("piik.app")
            .level(log::Level::Warn)
            .args(format_args!("post-panic event errno=5"))
            .build();
        assert!(recorder.enabled(record.metadata()));
        recorder.log(&record);
        let mut bytes = Vec::new();
        recorder.snapshot().write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let events = std::io::read_to_string(zip.by_name("events.ndjson")?)?;
        assert!(events.contains("post-panic event errno=5"));
        assert!(events.contains("boom [redacted credential]"));
        assert!(!events.contains("inline-panic-secret"));

        let output = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "diagnostics::tests::panic_hook_records_sanitized_structured_error_with_basename_path", "--nocapture"])
            .env(CHILD, "1")
            .output()?;
        assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        Ok(())
    }

    #[test]
    fn cli_console_echo_keeps_the_same_error_in_the_report_and_app_silent() -> Result<()> {
        const CHILD: &str = "PIIK_TEST_DIAGNOSTIC_CONSOLE";
        const MESSAGE: &str = "Native CLI synthetic failure errno=5";
        if let Ok(mode) = std::env::var(CHILD) {
            match mode.as_str() {
                "console" => install_console()?,
                "silent" => install()?,
                _ => panic!("unknown console test mode"),
            }
            log::error!(target: "piik.cli", "{MESSAGE}");
            let mut bytes = Vec::new();
            snapshot().write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())?;
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let mut events = String::new();
            std::io::Read::read_to_string(&mut zip.by_name("events.ndjson")?, &mut events)?;
            assert_eq!(events.lines().filter(|line| line.contains(MESSAGE)).count(), 1);
            return Ok(());
        }
        for mode in ["console", "silent"] {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args(["--exact", "diagnostics::tests::cli_console_echo_keeps_the_same_error_in_the_report_and_app_silent", "--nocapture"])
                .env(CHILD, mode)
                .output()?;
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            assert_eq!(String::from_utf8_lossy(&output.stderr).matches(MESSAGE).count(), usize::from(mode == "console"));
            assert!(!String::from_utf8_lossy(&output.stdout).contains(MESSAGE));
        }
        Ok(())
    }

    fn assert_monotonic_fact_timestamps(mut facts: serde_json::Value) -> serde_json::Value {
        let items = facts.as_array_mut().expect("facts array");
        let mut timestamps = Vec::with_capacity(items.len());
        for item in items.iter_mut() {
            let at_ms = item
                .as_object_mut()
                .expect("fact object")
                .remove("at_ms")
                .and_then(|value| value.as_u64())
                .expect("fact has at_ms timestamp");
            assert!(at_ms > 0);
            timestamps.push(at_ms);
        }
        assert!(timestamps.windows(2).all(|pair| pair[0] <= pair[1]), "timestamps not monotonic: {timestamps:?}");
        facts
    }

    #[test]
    fn a_pair_keeps_the_last_fact_of_each_stage_and_the_oldest_pair_gives_its_place() {
        let mut pairs = Pairs::new();
        let first = Uuid::new_v4();
        let session = Uuid::new_v4();
        let peer = Uuid::new_v4();
        pairs.note(first, RtcPairEvent::PreparationStarted {
            initiator: true, connection_id: first, grant_id: first, session_id: session, peer_id: peer,
        }, 1);
        pairs.note(
            first,
            RtcPairEvent::Mappings {
                connection_id: first, grant_id: first,
                local: MappingKind::Stable,
                remote: MappingKind::Irregular,
            },
            1,
        );
        pairs.note(
            first,
            RtcPairEvent::PreparationFinished {
                connection_id: first, grant_id: first,
                outcome: PreparationOutcome::Failed,
            },
            1,
        );
        // A second preparation of the same pair replaces what the first said at that stage.
        pairs.note(
            first,
            RtcPairEvent::PreparationFinished {
                connection_id: first, grant_id: first,
                outcome: PreparationOutcome::Succeeded,
            },
            1,
        );
        pairs.note(first, RtcPairEvent::SelectedPair {
            ipv6: false,
            local_address: "192.0.2.1:1234".parse().unwrap(),
            remote_address: "192.0.2.2:5678".parse().unwrap(),
        }, 1);
        pairs.note(first, RtcPairEvent::PreparedPathSelected { connection_id: first, selected: true }, 1);
        let state = assert_monotonic_fact_timestamps(serde_json::to_value(&pairs.snapshot()[0].1).unwrap());
        assert_eq!(
            state,
            serde_json::json!([
                {"stage":"preparation_started","initiator":true,"connection_id":first,"grant_id":first,"session_id":session,"peer_id":peer},
                {"stage":"mappings","connection_id":first,"grant_id":first,"local":"stable","remote":"irregular"},
                {"stage":"preparation_finished","connection_id":first,"grant_id":first,"outcome":"succeeded"},
                {"stage":"selected_pair","ipv6":false,"local_address":"192.0.2.1:1234","remote_address":"192.0.2.2:5678"},
                {"stage":"prepared_path_selected","connection_id":first,"selected":true},
            ])
        );
        // A closed pair keeps how it ended; it leaves only when newer pairs need its place.
        pairs.note(first, RtcPairEvent::TransportClosed, 1);
        assert_eq!(pairs.snapshot()[0].1.len(), 6);
        for _ in 0..MAX_PAIRS {
            pairs.note(Uuid::new_v4(), RtcPairEvent::TransportCreated, 1);
        }
        let kept = pairs.snapshot();
        assert_eq!(kept.len(), MAX_PAIRS);
        assert!(kept.iter().all(|(pair, _)| *pair != first));
        assert_eq!(pairs.facts.len(), MAX_PAIRS);
    }

    #[test]
    fn a_stage_that_happens_again_is_the_latest_fact() {
        let mut pairs = Pairs::new();
        let pair = Uuid::new_v4();
        for event in [
            RtcPairEvent::IceConnected,
            RtcPairEvent::IceDisconnected,
            RtcPairEvent::IceConnected,
        ] {
            pairs.note(pair, event, 1);
        }
        assert_eq!(
            assert_monotonic_fact_timestamps(serde_json::to_value(&pairs.snapshot()[0].1).unwrap()),
            serde_json::json!([{"stage":"ice_disconnected"},{"stage":"ice_connected"}])
        );
    }

    #[test]
    fn a_report_holds_the_pairs_state_with_nothing_switched_on() {
        let pair = Uuid::new_v4();
        // No call to install() here: another test in this process may have made it, and the
        // state must be in the report either way.
        rtc_pair(
            pair,
            RtcPairEvent::Mappings {
                connection_id: pair, grant_id: pair,
                local: MappingKind::Observed,
                remote: MappingKind::Named,
            },
        );
        rtc_pair(pair, RtcPairEvent::IceConnected);
        let mut bytes = Vec::new();
        snapshot()
            .write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())
            .unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let metadata: serde_json::Value =
            serde_json::from_reader(archive.by_name("metadata.json").unwrap()).unwrap();
        assert!(metadata["probes"].is_boolean());
        let runtime = &metadata["runtimeEnvironment"];
        assert!(runtime.is_object());
        #[cfg(windows)]
        assert!(runtime["osVersion"].as_str().is_some_and(|version| !version.is_empty()));
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        assert!(runtime["kernelRelease"].as_str().is_some_and(|release| !release.is_empty()));
        if std::thread::available_parallelism().is_ok() {
            assert!(runtime["availableParallelism"].as_u64().is_some_and(|count| count > 0));
        }
        assert!(metadata.get("recording").is_none());
        assert!(metadata["pairs"].as_u64().unwrap() >= 1);
        let connections: serde_json::Value =
            serde_json::from_reader(archive.by_name("connections.json").unwrap()).unwrap();
        let mine = connections
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["pairId"] == pair.to_string())
            .expect("the pair by its UUID");
        assert_eq!(
            assert_monotonic_fact_timestamps(mine["facts"].clone()),
            serde_json::json!([
                {"stage":"mappings","connection_id":pair,"grant_id":pair,"local":"observed","remote":"named"},
                {"stage":"ice_connected"},
            ])
        );
        assert_eq!(mine["pairId"], pair.to_string());
        assert!(mine.get("pair").is_none());
        assert!(archive.by_name("events.ndjson").is_ok());
    }

    #[test]
    fn recent_events_returns_bounded_sanitized_events_in_order() {
        let recorder = Recorder::new();
        assert!(recorder.recent_events(10).is_empty());
        recorder.lock().buffer = Some(Buffer::new());
        for (level, msg) in [
            (log::Level::Info, "first startup token=secret-one"),
            (log::Level::Warn, "second warning errno=10048"),
            (log::Level::Error, "third failure https://user:pass@example.com/invite#key"),
        ] {
            recorder.log(&Record::builder().target("piik.app").level(level).args(format_args!("{msg}")).build());
        }
        assert!(recorder.recent_events(0).is_empty());
        let events = recorder.recent_events(2);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].level, "WARN");
        assert!(events[0].message.contains("second warning errno=10048"));
        assert_eq!(events[1].level, "ERROR");
        assert!(events[1].message.contains("https://example.com"));
        assert!(!events[1].message.contains("pass") && !events[1].message.contains("invite"));
    }

    #[cfg(all(feature = "capture", windows))]
    #[test]
    fn capture_samples_keep_sources_and_stage_counts_separate() {
        const CHILD: &str = "PIIK_CAPTURE_SAMPLE_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "diagnostics::tests::capture_samples_keep_sources_and_stage_counts_separate",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            return;
        }
        let source = CaptureFrames::start();
        source.callback();
        source.received();
        // Counting needs nothing switched on.
        assert_eq!(snapshot().capture_sources[0].wgc_callbacks, 1);
        install().unwrap();
        source.published();
        source.callback();
        source.cadence_skipped();
        source.received();
        let second_source = CaptureFrames::start();
        second_source.callback();

        let active = snapshot().capture_sources;
        assert_eq!(active.len(), 2);
        assert_eq!(active[0].wgc_callbacks, 2);
        assert_eq!(active[0].raw_published, 1);
        assert_eq!(active[0].cadence_skipped, 1);
        assert_eq!(active[0].encoded_aus_read_all_outputs, 2);
        assert_eq!(active[1].wgc_callbacks, 1);
        assert_eq!(active[1].encoded_aus_read_all_outputs, 0);
        assert_ne!(active[0].source, active[1].source);
        // A second installation changes nothing.
        install().unwrap();
        assert_eq!(snapshot().capture_sources[0].raw_published, 1);

        drop(source);
        let report = snapshot();
        assert_eq!(report.capture_sources.len(), 1);
        assert_eq!(report.capture_sources[0].source, active[1].source);
        let summaries: Vec<serde_json::Value> = report
            .events
            .iter()
            .filter_map(|event| event.message.strip_prefix("Capture frame summary: "))
            .map(|value| serde_json::from_str(value).unwrap())
            .collect();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0]["source"], active[0].source);
        assert_eq!(summaries[0]["encoded_aus_read_all_outputs"], 2);
    }

    #[test]
    fn pair_stages_export_without_conflating_preparation_and_ice() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        let first = Uuid::parse_str("00000000-0000-4000-8000-000000000001").unwrap();
        let second = Uuid::parse_str("00000000-0000-4000-8000-000000000002").unwrap();
        recorder.rtc_pair(
            first,
            RtcPairEvent::Mappings {
                connection_id: first, grant_id: first,
                local: MappingKind::Stable,
                remote: MappingKind::Irregular,
            },
        );
        recorder.rtc_pair(
            first,
            RtcPairEvent::Hypotheses {
                connection_id: first, grant_id: first,
                count: 256,
                random: true,
            },
        );
        recorder.rtc_pair(
            first,
            RtcPairEvent::PreparationFinished {
                connection_id: first, grant_id: first,
                outcome: PreparationOutcome::TimedOut,
            },
        );
        recorder.rtc_pair(first, RtcPairEvent::TransportCreated);
        recorder.rtc_pair(
            first,
            RtcPairEvent::GatewayProbe {
                upnp: false,
                pcp: false,
                nat_pmp: true,
            },
        );
        recorder.rtc_pair(first, RtcPairEvent::GatewayCandidateAdmitted);
        recorder.rtc_pair(first, RtcPairEvent::SelectedPair {
            ipv6: true,
            local_address: "[2001:db8::1]:1234".parse().unwrap(),
            remote_address: "[2001:db8::2]:5678".parse().unwrap(),
        });
        recorder.rtc_pair(first, RtcPairEvent::TransportConnected);
        recorder.rtc_pair(
            second,
            RtcPairEvent::PreparationFinished {
                connection_id: second, grant_id: second,
                outcome: PreparationOutcome::Succeeded,
            },
        );
        recorder.rtc_pair(
            first,
            RtcPairEvent::RetirementStarted {
                reason: RetirementReason::ProjectionRemoved,
            },
        );
        for reason in [
            TransportFailure::SendConsentUnavailable,
            TransportFailure::SendSourceUnavailable,
            TransportFailure::RtcOutputFailed,
            TransportFailure::DeadlineWaitFailed,
            TransportFailure::ConnectionEventUnavailable,
        ] {
            recorder.rtc_pair(first, RtcPairEvent::TransportFailed { reason });
        }
        recorder.rtc_pair(second, RtcPairEvent::PreparationFinished {
            connection_id: second,
            grant_id: second,
            outcome: PreparationOutcome::Superseded,
        });
        recorder.rtc_pair(second, RtcPairEvent::TransportClosed);
        let mut state = recorder.lock();
        let buffer = state.buffer.as_mut().unwrap();
        // Six minutes of SDK observations across twelve single-RID outputs.
        for tick in 0..720 {
            for output in 0..12 {
                buffer.sample_video(VideoAdmission {
                    send_window: (tick > 0).then(|| VideoSendWindow {
                        from_elapsed_ms: (tick - 1) * 500,
                        through_elapsed_ms: tick * 500,
                        payload_bps: 1_600_000,
                        connection_feedback_seen: true,
                        connection_available_bps: Some(5_000_000),
                    }),
                    pair: first,
                    output: Uuid::from_u128(output),
                    rid: None,
                    output_elapsed_ms: tick * 500,
                    admitted_video_aus: tick * 15,
                    submitted_h264_idrs: SubmittedH264Idrs::default(),
                    reader: None,
                    last_blocked: None,
                    last_submitted: None,
                    retired: false,
                });
            }
        }
        assert_eq!(buffer.video_samples.len(), MAX_RECORDS);
        assert_eq!(buffer.video_samples[0].1.output_elapsed_ms, 18_500);
        assert_eq!(buffer.evicted, 0);
        drop(state);
        let mut bytes = Vec::new();
        recorder
            .snapshot()
            .write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())
            .unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let first_sample = serde_json::Deserializer::from_reader(archive.by_name("video-admission.ndjson").unwrap())
            .into_iter::<serde_json::Value>().next().unwrap().unwrap();
        assert_eq!(first_sample["pairId"], first.to_string());
        assert_eq!(first_sample["send_window"], serde_json::json!({
            "from_elapsed_ms": 18_000, "through_elapsed_ms": 18_500, "payload_bps": 1_600_000,
            "connection_feedback_seen": true, "connection_available_bps": 5_000_000,
        }));
        let mut text = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("events.ndjson").unwrap(), &mut text)
            .unwrap();
        let events: Vec<serde_json::Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(events.len(), 17);
        assert!(events.iter().all(|event| event["target"] == "piik.rtc"));
        let state = recorder.lock();
        let session = &state.buffer.as_ref().unwrap().session;
        assert_eq!(session.len(), events.len());
        for (index, (event, fact)) in events.iter().zip(session).enumerate() {
            let level = if index == 2 || (10..15).contains(&index) { "WARN" } else { "INFO" };
            assert_eq!(event["level"], level);
            assert_eq!(fact.retains_clean_session(), level == "WARN" || (6..=8).contains(&index));
            assert_eq!(event["at_ms"], fact.at_ms);
        }
        let timeout = state.pairs.facts[&first].iter().find(|fact| {
            matches!(fact.event, RtcPairEvent::PreparationFinished { .. })
        }).unwrap();
        assert_eq!(timeout.at_ms, session[2].at_ms);
        for include_network_addresses in [false, true] {
            let projected = project_report(serde_json::to_value(session).unwrap(), ExportOptions { include_network_addresses });
            let selected = &projected[6]["detail"]["event"];
            assert_eq!(selected["ipv6"], true);
            for (name, address) in [("local_address", "[2001:db8::1]:1234"), ("remote_address", "[2001:db8::2]:5678")] {
                assert_eq!(selected[name].as_str(), include_network_addresses.then_some(address));
            }
        }
        drop(state);
        let details: Vec<serde_json::Value> = events
            .iter()
            .map(|event| serde_json::from_str(event["message"].as_str().unwrap()).unwrap())
            .collect();
        assert!(details[..8]
            .iter()
            .all(|event| event["pairId"] == first.to_string()));
        assert_eq!(details[8]["pairId"], second.to_string());
        assert!(details.iter().all(|event| event.get("pair").is_none()));
        assert_eq!(
            details[0]["event"],
            serde_json::json!({"stage":"mappings","connection_id":first,"grant_id":first,"local":"stable","remote":"irregular"})
        );
        assert_eq!(details[1]["event"]["count"], 256);
        assert_eq!(details[2]["event"]["outcome"], "timed_out");
        assert_eq!(details[3]["event"]["stage"], "transport_created");
        assert_eq!(
            details[4]["event"],
            serde_json::json!({"stage":"gateway_probe","upnp":false,"pcp":false,"nat_pmp":true})
        );
        assert_eq!(
            details[5]["event"],
            serde_json::json!({"stage":"gateway_candidate_admitted"})
        );
        assert_eq!(
            details[6]["event"],
            serde_json::json!({"stage":"selected_pair","ipv6":true})
        );
        assert_eq!(details[7]["event"]["stage"], "transport_connected");
        assert_eq!(details[8]["event"]["stage"], "preparation_finished");
        assert_eq!(
            details[9],
            serde_json::json!({"pairId":first,"event":{"stage":"retirement_started","reason":"projection_removed"}})
        );
        for (record, reason) in details[10..15].iter().zip([
            "send_consent_unavailable",
            "send_source_unavailable",
            "rtc_output_failed",
            "deadline_wait_failed",
            "connection_event_unavailable",
        ]) {
            assert_eq!(
                *record,
                serde_json::json!({"pairId":first,"event":{"stage":"transport_failed","reason":reason}})
            );
        }
        for raw in [first.to_string(), second.to_string()] {
            assert!(text.contains(&raw));
        }
        assert!(
            !text.contains("address") && !text.contains("\"port\"") && !text.contains("secret")
        );
    }

    #[test]
    fn audio_scope_distinguishes_process_exclusion() {
        let recorder = Recorder::new();
        recorder.lock().buffer = Some(Buffer::new());
        recorder.system_audio_source(None);
        recorder.system_audio_source(Some((41, true)));
        recorder.system_audio_source(Some((42, false)));
        let state = recorder.lock();
        let events = &state.buffer.as_ref().unwrap().events;
        assert_eq!(events.len(), 3);
        assert!(events[0]
            .message
            .contains("scope=default-output selected_pid=None"));
        assert!(events[1]
            .message
            .contains("scope=include-process-tree selected_pid=Some(41)"));
        assert!(events[2]
            .message
            .contains("scope=exclude-process-tree selected_pid=Some(42)"));
        assert!(events.iter().all(|event| event.level == "INFO"
            && event
                .message
                .contains(&format!("native_process_id={}", std::process::id()))));
    }

    #[test]
    fn report_options_cover_history_live_page_and_environment_without_losing_context() {
        let recorder = Recorder::new();
        {
            let mut state = recorder.lock();
            state.buffer = Some(Buffer::new());
            state.environment = Some(RuntimeEnvironment { device_model: Some("Xiaomi 17 Ultra".into()),
                os_version: Some("17".into()), api_level: Some(37), abi: Some("arm64-v8a".into()), ..Default::default() });
        }
        let pair = Uuid::new_v4();
        recorder.rtc_pair(pair, RtcPairEvent::TransportConnected);
        recorder.log(&Record::builder().target("piik_native::room_owner").level(log::Level::Info)
            .module_path(Some("piik_native::room_owner")).file(Some("src/room_owner.rs")).line(Some(17))
            .args(format_args!("store open schema=1 errno=0")).build());
        recorder.log(&Record::builder().target("rtc_turn::client").level(log::Level::Warn)
            .args(format_args!("refresh failed errno=10051")).build());
        let previous = serde_json::json!({"outcome":"service_error","events":[{"detail":{
            "file":"worker.rs","line":81,"fileName":"private-name","localAddress":"192.0.2.8:4567","error":"connect to 192.0.2.8:4567 failed errno=10051"}}]});
        let page = serde_json::json!({"partial":false,
            "events":[{"scope":"window","event":"error","details":{"error":{"name":"Error",
                "cause":{"name":"RuntimeError","stack":[{"wasmFunction":78,"wasmOffset":47},
                    {"asset":"app-test.js","line":3,"column":4}]}}}}],
            "state":{"deviceId":"origin-scoped", "sdpLineNumber":7,
            "host":{"pending":0,"active":false}, "role":{"host":"native"},
            "identity":{"title":"fixture-title","user_name":"fixture-user","display-name":"fixture-name","fileName":"fixture-file","fileSize":17},
            "route":{"address":["192.0.2.41","edge.invalid",{"protocol":"udp","port":56432}],"port":[56432],"message":"retry edge.invalid"},
            "ownerKey":"private-owner-key", "inviteKey":"private-invite-key",
            "content":{"chatText":"private-chat-text", "text":"private-message-text", "clipboard":"private-clipboard",
                "body":"private-body", "payload":[117,118,119], "data":[120,121,122]},
            "body":{"status":403}, "data":{"bytes":0}, "payload":96,
            "ice":{"urls":["turn:relay.invalid:3478?transport=tcp&token=private-value"]},
            "url":"https://relay.invalid/private?token=private-value", "cookie":"private-cookie"}});
        for include_network_addresses in [false, true] {
            let mut bytes = Vec::new();
            let report = recorder.snapshot().with_previous_session(Some(previous.to_string().into_bytes()))
                .with_page_report(page.clone())
                .with_app_state(serde_json::json!({"pending":0,"credential":"private-credential"}));
            let partial = report.partial();
            report.write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions { include_network_addresses }).unwrap();
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
            let metadata: serde_json::Value = serde_json::from_reader(zip.by_name("metadata.json").unwrap()).unwrap();
            assert_eq!(metadata["runtimeEnvironment"]["deviceModel"], "Xiaomi 17 Ultra");
            assert_eq!(metadata["includeNetworkAddresses"], include_network_addresses);
            assert_eq!(metadata["partial"], partial);
            let exported_page: serde_json::Value = serde_json::from_reader(zip.by_name("page-report.json").unwrap()).unwrap();
            assert_eq!(exported_page["state"]["host"], page["state"]["host"]);
            assert_eq!(exported_page["state"]["role"], page["state"]["role"]);
            assert_eq!(exported_page["state"]["body"], page["state"]["body"]);
            assert_eq!(exported_page["state"]["data"], page["state"]["data"]);
            assert_eq!(exported_page["state"]["payload"], 96);
            let prior: serde_json::Value = serde_json::from_reader(zip.by_name("previous-session.json").unwrap()).unwrap();
            assert_eq!(prior["outcome"], "service_error");
            let detail = &prior["events"][0]["detail"];
            assert_eq!(detail["file"], "worker.rs");
            assert_eq!(detail["line"], 81);
            assert!(detail.get("fileName").is_none());
            assert_eq!(exported_page["events"], page["events"]);
            assert_eq!(exported_page["state"]["identity"], serde_json::json!({"fileSize":17}));
            let route = &exported_page["state"]["route"];
            if include_network_addresses {
                assert_eq!(route, &page["state"]["route"]);
            } else {
                assert_eq!(route, &serde_json::json!({"address":[{"protocol":"udp"}],"port":[],"message":"retry [endpoint]"}));
            }
            assert_eq!(exported_page["state"]["content"], serde_json::json!({}));
            assert_eq!(exported_page["state"]["ice"]["urls"][0], if include_network_addresses {
                "turn://relay.invalid:3478?transport=tcp"
            } else { "turn:?transport=tcp" });
            let mut all = String::new();
            for name in ["connections.json", "events.ndjson", "previous-session.json", "page-report.json", "app-state.json"] {
                std::io::Read::read_to_string(&mut zip.by_name(name).unwrap(), &mut all).unwrap();
            }
            for kept in ["store open schema=1 errno=0", "refresh failed errno=10051", "origin-scoped", "sdpLineNumber", "room_owner.rs"] { assert!(all.contains(kept), "lost {kept}"); }
            assert!(all.contains(&pair.to_string()));
            for secret in ["private-value", "private-cookie", "private-credential", "private-owner-key", "private-invite-key",
                "private-chat-text", "private-message-text", "private-clipboard", "private-body", "/private"] { assert!(!all.contains(secret), "retained {secret}"); }
            assert_eq!(all.contains("192.0.2.8:4567"), include_network_addresses);
            assert_eq!(all.contains("relay.invalid"), include_network_addresses);
        }
    }

    #[test]
    fn partial_uses_the_prepared_report_and_keeps_available_sections() {
        let recorder = Recorder::new();
        assert!(!recorder.snapshot().partial());
        for report in [
            recorder.snapshot().with_previous_session(Some(b"{".to_vec())),
            recorder.snapshot().with_collector_error("previous-session", "access denied (os error 5)"),
        ] {
            let report = report.with_page_report(serde_json::json!({"partial":false,"state":{"pending":0}}));
            assert!(report.partial());
            let mut bytes = Vec::new();
            report.write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default()).unwrap();
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
            let metadata: serde_json::Value = serde_json::from_reader(zip.by_name("metadata.json").unwrap()).unwrap();
            assert_eq!(metadata["partial"], true);
            assert_eq!(metadata["collectorErrors"][0]["collector"], "previous-session");
            assert!(zip.by_name("events.ndjson").is_ok());
            assert!(zip.by_name("page-report.json").is_ok());
            assert!(zip.by_name("previous-session.json").is_err());
        }
    }

    #[test]
    fn history_bounds_targets_and_export() {
        let recorder = Recorder::new();
        let emit = |target: &str, args: fmt::Arguments<'_>| {
            recorder.log(
                &Record::builder()
                    .target(target)
                    .level(log::Level::Warn)
                    .args(args)
                    .build(),
            );
        };
        recorder.lock().buffer = Some(Buffer::new());
        emit("unrelated.module", format_args!("not an accepted target"));
        recorder.log(&Record::builder().target("str0m").level(log::Level::Info).args(format_args!("packet trace not requested")).build());
        assert!(recorder.lock()
            .buffer
            .as_ref()
            .unwrap()
            .events
            .is_empty());
        for _ in 0..MAX_RECORDS + 1 {
            emit("piik.capture", format_args!("capture ended"));
        }
        let mut state = recorder.lock();
        let buffer = state.buffer.as_mut().unwrap();
        assert_eq!(buffer.events.len(), MAX_RECORDS);
        assert_eq!(buffer.evicted, 1);
        drop(state);
        let large = "界".repeat(MAX_RECORD_BYTES);
        for _ in 0..MAX_BYTES / MAX_RECORD_BYTES + 1 {
            emit("piik.input", format_args!("{large}"));
        }
        emit("piik.app", format_args!("App startup tunnel-start: https://synthetic-private.invalid/?invite=synthetic-invite#owner=synthetic-owner credential=synthetic-credential"));
        emit("piik.rtc", format_args!("UDP send failures: last_os_error:10051"));
        let output = Uuid::new_v4();
        let rejected = encoded_output_failure(Uuid::new_v4(), output, &anyhow!("encoded codec no longer negotiated"));
        emit("piik.rtc", format_args!("{rejected}"));
        emit("piik.rtc", format_args!("{}", serde_json::json!({"localAddress":"192.0.2.7:4567"})));
        let unknown = encoded_output_failure(Uuid::new_v4(), output,
            &anyhow!("unclassified source 192.0.2.7:4567 https://private.invalid cookie=private-cookie"));
        emit("piik.rtc", format_args!("{unknown}"));
        emit(
            "unrelated.module",
            format_args!("synthetic-chat-body synthetic-source-title"),
        );
        let state = recorder.lock();
        let buffer = state.buffer.as_ref().unwrap();
        assert!(buffer.bytes <= MAX_BYTES && buffer.truncated > 0);
        assert!(buffer
            .events
            .iter()
            .all(|e| e.message.len() <= MAX_RECORD_BYTES));
        assert_eq!(
            technical_text("codec failed: https://private.invalid/#key token=private"),
            "codec failed: https://private.invalid/ [redacted credential]"
        );
        drop(state);
        let mut bytes = Vec::new();
        recorder
            .snapshot()
            .write_archive(&mut bytes, "test", "revision", "fixture", ExportOptions::default())
            .unwrap();
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        // The build, the connections' state and the history.
        assert_eq!(zip.len(), 3);
        let metadata: serde_json::Value =
            serde_json::from_reader(zip.by_name("metadata.json").unwrap()).unwrap();
        assert_eq!(metadata["version"], "test");
        assert_eq!(metadata["revision"], "revision");
        assert_eq!(metadata["packageTarget"], "fixture");
        let mut events = String::new();
        std::io::Read::read_to_string(&mut zip.by_name("events.ndjson").unwrap(), &mut events)
            .unwrap();
        assert!(events.contains("App startup tunnel-start"));
        assert!(
            events.contains("piik.rtc")
                && events.contains("UDP send failures")
                && events.contains("10051")
        );
        assert!(events.contains("encoded_output_failed") && events.contains("encoded codec no longer negotiated"));
        assert!(events.contains(&output.to_string()));
        assert!(!events.contains("192.0.2.7") && !events.contains("private-cookie"));
        assert!(events.contains("[endpoint]"));
        for marker in [
            "synthetic-private",
            "synthetic-invite",
            "synthetic-owner",
            "synthetic-credential",
            "synthetic-chat-body",
            "synthetic-source-title",
        ] {
            assert!(
                !events.contains(marker),
                "private marker retained: {marker}"
            );
        }
    }
}
