//! Native transport for authorized adjacent pairs. The domain supplies all leases.
use crate::diagnostics::{PreparationOutcome, PreparationStop, RetirementReason};
use crate::{
    capture::CaptureOptions,
    byte_delivery::Delivery,
    data::{self, DataLink, Lane},
    media::{
        MediaKind, Output, OutputStreams, Relay, RtpCodec, Source, SourceFeed,
        SourceOrigin, TrackKey,
    },
};
use anyhow::{anyhow, Context, Result};
use futures_util::StreamExt;
use piik_core::file_room::FilePlan;
use piik_core::forwarding::{LimitedCopies, PathRate, PendingScreenCopy, PendingScreenReference, SenderRates};
use piik_core::supports_audio_send_bitrate;
use piik_core::wire::Snapshot;
use piik_core::wire::{
    Candidate, Command, Description, FlowBinding, FlowState, Kind, LinkState, PairInfo,
    PublicationInfo, Signal, StrictCodec, Track as WireTrack, UdpSignal,
};
use rtc_rtp as rtp;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use str0m::{bwe::Bitrate, Candidate as IceCandidate};
use tokio::{
    sync::{mpsc, oneshot, watch, Notify},
    task::JoinHandle,
};
use transport::{BandwidthDemand, Channel, ChannelEvent, DeclaredFamily, Track, TrackEvent, Transport};
use uuid::Uuid;
#[path = "peer/metrics.rs"]
mod metrics;
use metrics::NativeStreamMetric;
pub use metrics::{NativeConnectionMetrics, PeerConnectionMetrics};
#[cfg(feature = "capture")]
#[path = "peer/external.rs"]
mod external;

pub struct PreparedExternal {
    pub answer: String,
    pub lease: ExternalLease,
}

/// One actual external stream. Its page owns cancellation; the Driver joins it.
pub struct ExternalLease {
    pub id: Uuid,
    pub session_id: Uuid,
    pub scope: CaptureScope,
    ready: oneshot::Receiver<Result<()>>,
    pub ended: Option<oneshot::Receiver<Result<(), String>>>,
    control: ExternalControl,
}
#[derive(Clone)]
pub struct ExternalControl(
    watch::Sender<Option<&'static str>>,
    Arc<std::sync::OnceLock<UnsupportedVideoFormat>>,
);
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsupportedVideoFormat {
    pub codec: &'static str,
    pub profile_idc: u8,
    pub constraint_flags: u8,
    pub level_idc: u8,
}
impl ExternalControl {
    pub fn unsupported_video_format(&self) -> Option<UnsupportedVideoFormat> {
        self.1.get().copied()
    }
    fn record_failure(&self, error: &anyhow::Error) {
        if let Some(crate::media::UnsupportedH264Format([profile_idc, constraint_flags, level_idc])) =
            error.downcast_ref::<crate::media::UnsupportedH264Format>()
        {
            let _ = self.1.set(UnsupportedVideoFormat {
                codec: "h264", profile_idc: *profile_idc,
                constraint_flags: *constraint_flags, level_idc: *level_idc,
            });
        }
    }
    pub fn stop(&self) {
        self.0.send_if_modified(|reason| {
            if reason.is_some() {
                false
            } else {
                *reason = Some("cancelled");
                true
            }
        });
    }
    pub fn is_stopped(&self) -> bool {
        self.0.borrow().is_some()
    }
    fn retire(&self) {
        self.0.send_replace(Some("room_unavailable"));
    }
}
impl ExternalLease {
    pub async fn ready(&mut self) -> Result<()> {
        (&mut self.ready)
            .await
            .context("external input stopped before its first frame")?
    }
    pub fn control(&self) -> ExternalControl {
        self.control.clone()
    }
    pub fn stop(&self) {
        self.control.stop();
    }
    pub fn is_stopped(&self) -> bool {
        self.control.is_stopped()
    }
}
impl Drop for ExternalLease {
    fn drop(&mut self) {
        self.stop();
    }
}

const MAX_ICE_CANDIDATES: usize = 128;

/// Local H264 ingest requires the same received-video adaptation as room relays.
pub fn supports_external_input() -> bool {
    crate::media::derived_codec(&RtpCodec {
        mime_type: "video/H264".into(),
        ..Default::default()
    })
    .is_some()
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceAudioSettings {
    pub bitrate: u32,
    pub gain: f32,
}
impl Default for SourceAudioSettings {
    fn default() -> Self {
        Self {
            bitrate: 128_000,
            gain: 1.0,
        }
    }
}
impl SourceAudioSettings {
    pub fn validate(self) -> Result<()> {
        anyhow::ensure!(
            supports_audio_send_bitrate(self.bitrate)
                && self.gain.is_finite()
                && (0.0..=2.0).contains(&self.gain),
            "invalid_audio_settings"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMicrophoneSettings {
    pub enabled: bool,
    pub device_id: String,
    pub volume: f32,
}
impl Default for SourceMicrophoneSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            device_id: String::new(),
            volume: 1.0,
        }
    }
}
impl SourceMicrophoneSettings {
    pub fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            self.volume.is_finite() && (0.0..=2.0).contains(&self.volume),
            "invalid_microphone_settings"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceAudioState {
    pub source_audio: bool,
    pub microphone: SourceMicrophoneSettings,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PeerState {
    New,
    Connected,
    Disconnected,
    Failed,
    Closed,
}

impl PeerState {
    fn established(state: u8) -> bool {
        state == Self::Connected as u8 || state == Self::Disconnected as u8
    }
}

pub struct NativePeers {
    #[cfg(feature = "capture")]
    capture_owner: Option<Arc<RetainedCaptures>>,
    bytes: crate::byte_delivery::Receiver,
    readers_retired: crate::byte_delivery::ReaderRetirement,
    cancel: watch::Sender<bool>,
    input: mpsc::Sender<Input>,
    task: JoinHandle<Result<()>>,
}
pub enum NativeEvent {
    Command(Command),
    CaptureEnded {
        publication_id: Uuid,
        error: Option<String>,
    },
}
/// The controlling page owns cancellation; the Driver owns and joins the worker.
pub struct CaptureLease {
    #[cfg(feature = "capture")]
    stage_system_audio: bool,
    pub id: Uuid,
    pub session_id: Uuid,
    pub scope: CaptureScope,
    pub binding: Option<watch::Receiver<Option<CaptureBinding>>>,
    ready: oneshot::Receiver<Result<()>>,
    encoding: watch::Receiver<Option<(crate::capture::VideoCodec, crate::capture::VideoCodecMode, crate::capture::EncodingExecution)>>,
    required_audio: Option<oneshot::Receiver<Result<()>>>,
    pub audio: Option<CaptureAudio>,
    pub audio_error: Option<oneshot::Receiver<String>>,
    pub ended: Option<oneshot::Receiver<Result<(), String>>>,
    pub remote: Option<crate::input::Source>,
    pub input_state: Option<watch::Receiver<crate::input::SourceView>>,
    #[cfg(feature = "capture")]
    control: Option<crate::media::local::Control>,
    #[cfg(feature = "capture")]
    system_audio: crate::media::local::AudioLeaseControl,
    #[cfg(feature = "capture")]
    mixer: crate::media::local::AudioControl,
    producer: Uuid,
}
/// The page's publication owner retains this across active and pending pictures.
pub struct CaptureAudio {
    room_id: String,
    #[cfg(feature = "capture")]
    control: crate::media::local::AudioControl,
}
impl CaptureAudio {
    #[cfg(feature = "capture")]
    pub(crate) fn new(room_id: String, control: crate::media::local::AudioControl) -> Self {
        Self { room_id, control }
    }

    pub fn configure_microphone(
        &self,
        room_id: &str,
        capture_id: Uuid,
        current_capture: Option<Uuid>,
        settings: SourceMicrophoneSettings,
        _picker: oneshot::Sender<Uuid>,
    ) -> Result<impl std::future::Future<Output = Result<SourceMicrophoneSettings>> + Send + 'static> {
        settings.validate()?;
        // Picture replacement retains this publication's live commentary mixer.
        anyhow::ensure!(
            self.room_id == room_id && !self.is_stopped()
                && (!settings.enabled || current_capture == Some(capture_id)),
            "capture_unavailable"
        );
        #[cfg(feature = "capture")]
        let control = self.control.clone();
        Ok(async move {
            #[cfg(feature = "capture")]
            {
                let settings = (current_capture == Some(capture_id)).then_some(settings);
                control.configure_microphone_with_picker(settings, Some(_picker)).await?;
                let microphone = control.state.borrow().microphone.clone();
                Ok(microphone)
            }
            #[cfg(not(feature = "capture"))]
            anyhow::bail!("capture_unavailable")
        })
    }

    pub fn is_stopped(&self) -> bool {
        #[cfg(feature = "capture")]
        return self.control.is_stopped();
        #[cfg(not(feature = "capture"))]
        true
    }
    pub fn configure(&self, _settings: SourceAudioSettings) -> Result<()> {
        anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        #[cfg(feature = "capture")]
        self.control.settings.send_replace(_settings);
        Ok(())
    }
    pub fn audio_state(&self) -> Option<watch::Receiver<SourceAudioState>> {
        #[cfg(feature = "capture")]
        return Some(self.control.state.clone());
        #[cfg(not(feature = "capture"))]
        None
    }
}
impl Drop for CaptureAudio {
    fn drop(&mut self) {
        #[cfg(feature = "capture")]
        self.control.stop();
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CaptureLifetime {
    NetworkSession,
    PageControl,
}

#[derive(Clone)]
pub struct CaptureScope {
    pub publication_id: Uuid,
    pub room_id: String,
    pub binding_id: Uuid,
}
impl CaptureScope {
    fn is_current(&self, state: &Snapshot) -> bool {
        state.channel.rooms.iter().any(|room| {
            room.id == self.room_id
                && room.reads()
                && room
                    .delivery
                    .as_ref()
                    .is_some_and(|delivery| delivery.binding_id == self.binding_id)
        })
    }
}
#[derive(Clone)]
pub struct CaptureBinding {
    pub scope: CaptureScope,
    pub session_id: Uuid,
    pub remote: Option<crate::input::Source>,
    pub input_state: Option<watch::Receiver<crate::input::SourceView>>,
}
#[cfg(feature = "capture")]
#[path = "peer/retained_capture.rs"]
mod retained_capture;
#[cfg(feature = "capture")]
pub(crate) use retained_capture::RetainedCaptures;

/// The existing Native snapshot supplies authority while a page awaits input.
#[derive(Clone)]
pub struct InputAuthority {
    pub scope: CaptureScope,
    pub snapshot: watch::Receiver<Option<Snapshot>>,
}
impl InputAuthority {
    pub fn is_current(&self) -> bool {
        self.snapshot.has_changed().is_ok()
            && self
                .snapshot
                .borrow()
                .as_ref()
                .is_some_and(|state| self.scope.is_current(state))
    }
    pub async fn retired(&mut self) {
        // None suspends admission while this session reconnects. An explicit loss of
        // authority or the end of this session's snapshot owner retires the input.
        let scope = &self.scope;
        let _ = self.snapshot.wait_for(|state| {
            state.as_ref().is_some_and(|state| !scope.is_current(state))
        }).await;
    }
}
pub struct CaptureInput {
    pub source: Option<piik_core::wire::ScreenSource>,
    pub remote: Option<crate::input::Source>,
    pub state: Option<watch::Receiver<crate::input::SourceView>>,
}
#[cfg(feature = "capture")]
// Keyed by producer.video: stopped predecessors stay owned until their worker
// reports completion, without sharing the successor's publication cleanup.
struct PreparedSource {
    scope: CaptureScope,
    selected: bool,
    prepared: Vec<SourceReady>,
    ended: oneshot::Sender<Result<(), String>>,
    producer: LocalProducer,
}
#[cfg(feature = "capture")]
enum LocalProducer {
    Capture(CaptureProducer),
    External(external::Producer),
}
#[cfg(feature = "capture")]
struct CaptureProducer {
    lifetime: CaptureLifetime,
    binding: watch::Sender<Option<CaptureBinding>>,
    target: crate::capture::Target,
    #[cfg(target_os = "windows")]
    show_capture_border: bool,
    show_cursor: Option<bool>,
    producer: crate::media::local::Producer,
    pending_audio: Option<(Uuid, crate::media::local::AudioLeaseControl)>,
    stage_system_audio: bool,
}
#[cfg(feature = "capture")]
impl LocalProducer {
    fn capture(&self) -> Option<&CaptureProducer> {
        match self {
            Self::Capture(value) => Some(value),
            Self::External(_) => None,
        }
    }
    fn capture_mut(&mut self) -> Option<&mut CaptureProducer> {
        match self {
            Self::Capture(value) => Some(value),
            Self::External(_) => None,
        }
    }
    fn is_stopped(&self) -> bool {
        match self {
            Self::Capture(value) => value.producer.control.is_stopped(),
            Self::External(value) => value.is_stopped(),
        }
    }
    fn stop(&self) {
        match self {
            Self::Capture(value) => value.producer.control.stop(),
            Self::External(value) => value.stop(),
        }
    }
    fn retire(&self) {
        match self {
            Self::Capture(value) => value.producer.control.stop(),
            Self::External(value) => value.control.retire(),
        }
    }
    async fn close(&mut self) -> Option<String> {
        match self {
            Self::Capture(value) => value.producer.close().await,
            Self::External(value) => value.close().await,
        }
    }
    fn stop_system_audio(&mut self) {
        if let Self::Capture(value) = self {
            value.producer.stop_system_audio();
        }
    }
    fn owns(&self, id: Uuid, kind: MediaKind) -> bool {
        match self {
            Self::Capture(value) => kind == MediaKind::Video && value.producer.video == id,
            Self::External(value) => value.owns(id, kind),
        }
    }
}
impl CaptureLease {
    pub fn video_codec(&self) -> Result<crate::capture::VideoCodec> {
        self.encoding.borrow().map(|(codec, _, _)| codec)
            .context("capture has no admitted video codec")
    }
    pub fn audio_state(&self) -> Option<watch::Receiver<SourceAudioState>> {
        #[cfg(feature = "capture")]
        return Some(self.mixer.state.clone());
        #[cfg(not(feature = "capture"))]
        None
    }
    pub fn cancel_microphone(
        &self,
    ) -> Result<impl std::future::Future<Output = Result<()>> + Send + 'static> {
        #[cfg(feature = "capture")]
        let control = self.mixer.clone();
        Ok(async move {
            #[cfg(feature = "capture")]
            return control.cancel_microphone().await;
            #[cfg(not(feature = "capture"))]
            anyhow::bail!("capture_unavailable")
        })
    }
    pub fn configure_video(
        &self,
        settings: crate::capture::Settings,
        publish: impl FnOnce(piik_core::wire::VideoSettings) -> futures_util::future::BoxFuture<'static, Result<()>> + Send + 'static,
    ) -> Result<impl std::future::Future<Output = Result<()>> + Send + 'static> {
        settings.validate()?;
        anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        #[cfg(feature = "capture")]
        let control = match self.control.as_ref() {
            Some(control) => control.clone(),
            _ => anyhow::bail!("capture_unavailable"),
        };
        Ok(async move {
            #[cfg(feature = "capture")]
            return control.configure_published_video(settings, async {
                publish(control.publication_settings().context("capture_unavailable")?).await
            }).await;
            #[cfg(not(feature = "capture"))]
            {
                let _ = publish;
                anyhow::bail!("capture_unavailable")
            }
        })
    }
    pub fn configure_encoding(
        &self,
        mode: crate::capture::VideoCodecMode,
        execution: crate::capture::EncodingExecution,
        publish: impl Fn(piik_core::wire::VideoSettings) -> futures_util::future::BoxFuture<'static, Result<()>> + Send + 'static,
    ) -> Result<impl std::future::Future<Output = Result<crate::capture::VideoCodec>> + Send + 'static> {
        #[cfg(feature = "capture")]
        let control = self.control.clone().context("capture_unavailable")?;
        Ok(async move {
            #[cfg(feature = "capture")]
            {
                return control.configure_encoding(mode, execution, Some(Box::new(publish))).await;
            }
            #[cfg(not(feature = "capture"))]
            {
                let _ = (mode, execution, publish);
                anyhow::bail!("capture_unavailable")
            }
        })
    }
    pub fn video_settings(&self) -> Option<piik_core::wire::VideoSettings> {
        #[cfg(feature = "capture")]
        if let Some(control) = &self.control {
            return control.publication_settings();
        }
        None
    }

    pub fn producer_id(&self) -> Uuid {
        self.producer
    }
    pub fn set_input_policy(
        &self,
        mode: crate::input::Mode,
        password: Option<String>,
        simultaneous: Option<bool>,
    ) -> Result<impl std::future::Future<Output = Result<()>> + Send + 'static> {
        let source = self.remote.as_ref().context("input_source_unavailable")?;
        #[cfg(all(feature = "capture", target_os = "linux"))]
        let (control, selected) = (
            match self.control.as_ref() {
                Some(control) => control.clone(),
                _ => anyhow::bail!("input_source_unavailable"),
            },
            source.clone(),
        );
        source.configure(mode, password, simultaneous, move |request| async move {
            #[cfg(all(feature = "capture", target_os = "linux"))]
            return control.authorize(selected, request).await;
            #[cfg(not(all(feature = "capture", target_os = "linux")))]
            {
                let _ = request;
                Ok(())
            }
        })
    }

    /// First encoded access unit, independent of any viewer's connection.
    pub async fn ready(&mut self) -> Result<()> {
        (&mut self.ready)
            .await
            .context("capture stopped before its first frame")??;
        if let Some(audio) = self.required_audio.take() {
            audio
                .await
                .context("source audio stopped before startup")??;
        }
        anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        #[cfg(feature = "capture")]
        if self.stage_system_audio {
            self.mixer.commit_system(&self.system_audio).await?;
            anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        }
        Ok(())
    }
    pub fn is_stopped(&self) -> bool {
        #[cfg(feature = "capture")]
        {
            match self.control.as_ref() {
                Some(control) => control.is_stopped(),
                None => self.system_audio.is_stopped(),
            }
        }
        #[cfg(not(feature = "capture"))]
        {
            true
        }
    }
    pub fn stop(&self) {
        if let Some(source) = &self.remote {
            source.retire_capture();
        }
        #[cfg(feature = "capture")]
        {
            if let Some(control) = &self.control {
                control.stop();
            }
            self.system_audio.stop();
        }
    }
    /// Transfer the retained producer's lifetime; dropping the old page lease
    /// must not stop its video or revoke its unchanged input source.
    pub fn adopt_previous(&mut self, previous: &mut Self) {
        if self.producer == previous.producer {
            self.binding = previous.binding.take();
            #[cfg(feature = "capture")]
            {
                self.control = previous.control.take();
            }
            self.remote = previous.remote.take();
            self.input_state = previous.input_state.take();
            self.ended = previous.ended.take();
        }
    }
    pub fn retains_video(&self) -> bool {
        #[cfg(feature = "capture")]
        {
            self.control.is_none()
        }
        #[cfg(not(feature = "capture"))]
        {
            false
        }
    }
}
impl Drop for CaptureLease {
    fn drop(&mut self) {
        self.stop();
    }
}
#[cfg(all(test, feature = "capture", target_os = "windows"))]
pub(crate) struct SelectedFixture {
    pub feed: crate::media::video::Video,
    pub control: crate::media::local::Control,
    pub changed: watch::Receiver<Option<CaptureBinding>>,
    pub ended: oneshot::Receiver<Result<(), String>>,
}

enum Input {
    #[cfg(feature = "capture")]
    AttachRetained(RetainedCaptures, Uuid, CaptureScope, oneshot::Sender<Result<()>>),
    ObservePreparation(PreparationUpdates),
    #[cfg(test)]
    BlockOutput(Command, oneshot::Sender<()>),
    #[cfg(all(test, feature = "capture"))]
    InstallReadyPool(Uuid, mpsc::Sender<UdpSignal>, JoinHandle<Result<preparation::Prepared>>, oneshot::Sender<()>),
    #[cfg(all(test, feature = "capture"))]
    InstallCaptureFixture(CaptureScope, bool, oneshot::Sender<()>),
    #[cfg(all(test, feature = "capture", target_os = "windows"))]
    InstallSelected(CaptureScope, CaptureLifetime, oneshot::Sender<Result<SelectedFixture>>),
    Registrations(Vec<piik_core::input::InputRegistration>, Vec<piik_core::input::InputReroute>),
    Update(
        Vec<PairInfo>,
        Vec<PublicationInfo>,
        Vec<FilePlan>,
        Vec<piik_core::wire::WatchBytePlan>,
        oneshot::Sender<()>,
    ),
    WithdrawForwarding(Vec<PairInfo>, Vec<FilePlan>, Vec<piik_core::wire::WatchBytePlan>, oneshot::Sender<()>),
    Signal(Uuid, Signal, oneshot::Sender<()>),
    Resync(Vec<(Uuid, Signal)>, bool, oneshot::Sender<()>),
    Resumed(oneshot::Sender<()>),
    Captures(oneshot::Sender<Vec<Uuid>>),
    ScreenCopy(Option<(ScreenCheck, oneshot::Sender<ScreenAnswer>)>),
    LocalDiagnostics(oneshot::Sender<Result<serde_json::Value>>),
    ConnectionMetrics(
        String,
        Option<Uuid>,
        oneshot::Sender<Result<Vec<PeerConnectionMetrics>>>,
    ),
    #[cfg(feature = "capture")]
    PrepareCapture(
        CaptureScope,
        Option<Uuid>,
        CaptureOptions,
        oneshot::Sender<Result<CaptureLease>>,
    ),
    #[cfg(feature = "capture")]
    PrepareExternal(
        CaptureScope,
        Option<Uuid>,
        String,
        oneshot::Sender<Result<PreparedExternal>>,
    ),
    CommitCapture(Uuid, CaptureLifetime, bool, oneshot::Sender<Result<CaptureInput>>),
    CaptureCurrent(Uuid, bool, oneshot::Sender<bool>),
}
pub(crate) enum VideoReadFailure {
    Unsupported(RtpCodec),
    Invalid,
}

pub(crate) enum Event {
    InputMessage(Uuid, Uuid, piik_core::input::InputFrame),
    InputClosed(Uuid, Uuid, bool),
    Candidate(
        Uuid,
        IceCandidate,
        Option<piik_core::wire::CandidateOrigin>,
    ),
    ResumeCandidate(Uuid, Uuid, IceCandidate),
    State(Uuid, PeerState),
    PreparedPath(Uuid, Uuid, std::sync::Weak<()>, bool),
    Track(Uuid, Track),
    Channel(Uuid, Arc<Channel>, Option<watch::Sender<()>>),
    Dc(Uuid, Uuid, bool),
    Bulk(Uuid, Uuid, bool),
    OutputFailed {
        pair: Uuid,
        key: TrackKey,
        source: Uuid,
        output: Uuid,
    },
    SourceEnded {
        pair: Uuid,
        key: TrackKey,
        reader: Uuid,
        failure: Option<VideoReadFailure>,
    },
    #[cfg(feature = "capture")]
    CaptureEnded {
        publication_id: Uuid,
        source: Uuid,
    },
    #[cfg(feature = "capture")]
    CaptureAudioEnded {
        publication_id: Uuid,
        source: Uuid,
    },
    #[cfg(feature = "capture")]
    CaptureAudioStopped {
        publication_id: Uuid,
        owner: watch::Receiver<bool>,
    },
    #[cfg(feature = "capture")]
    EncodingFailed {
        publication_id: Uuid,
        source: Uuid,
        video: crate::media::video::Video,
        retired_supply: Option<crate::media::video::Layers>,
        startup_codec: Option<crate::capture::VideoCodec>,
    },
    DataWriteFailed {
        pair: Uuid,
        lane: Lane,
        token: Uuid,
        failure: data::WriteFailure,
    },
}
pub(crate) struct SourceReady {
    pub source: Source,
    pub media: InitialMedia,
}
struct InstalledSource {
    ready: SourceReady,
    replaced: bool,
    forwardable: Option<(Uuid, Uuid)>,
}
pub(crate) enum InitialMedia {
    AttachedVideo,
    Rtp(Vec<rtp::Packet>),
    // WHIP preparation completes only after the driver stages this generation.
    Video(crate::EncodedFrame, Option<oneshot::Sender<Result<()>>>),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PreparationState { Running, Prepared, Selected, Unsuccessful }

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparationAttempt {
    pub flow_id: Uuid,
    pub room_id: String,
    pub binding_id: Uuid,
    pub publication_id: Uuid,
    pub pair_id: Uuid,
    pub connection_id: Uuid,
    pub peer_id: Uuid,
    pub direction: &'static str,
    pub state: PreparationState,
}
pub type PreparationUpdates = watch::Sender<Vec<PreparationAttempt>>;

fn preparation_result(outcome: PreparationOutcome) -> Option<PreparationState> {
    match outcome {
        PreparationOutcome::Succeeded => Some(PreparationState::Prepared),
        PreparationOutcome::Superseded => None,
        PreparationOutcome::Failed | PreparationOutcome::TimedOut | PreparationOutcome::PeerRefused
        | PreparationOutcome::TaskFailed | PreparationOutcome::CommitFailed
            => Some(PreparationState::Unsuccessful),
    }
}

mod carrier;
mod picture;
use picture::Picture;
struct RejectedOutput {
    source: Uuid,
    // A rejected companion or a sibling closed with a trial did not itself fail the flow.
    report: Option<FlowFailure>,
}

// The socket can disappear after a terminal report is queued. Keep the
// outcome with the media that failed, and retire it with that lease.
struct FlowFailure {
    publication: Uuid,
    publisher: Uuid,
    input: Option<Uuid>,
    strict: Option<StrictCodec>,
    state: FlowState,
}

impl FlowFailure {
    fn affects(flow: &FlowBinding, info: &PublicationInfo, kind: MediaKind) -> bool {
        !flow.selected || establishes_flow(info.kind, kind)
    }

    fn new(flow: &FlowBinding, info: &PublicationInfo, state: FlowState) -> Self {
        Self {
            publication: info.id,
            publisher: info.session_id,
            input: flow.input_flow_id,
            strict: info.video_settings.and_then(|settings| settings.strict_codec),
            state,
        }
    }

    fn current(&self, flow: &FlowBinding, info: &PublicationInfo, kind: MediaKind) -> bool {
        self.publication == info.id && self.publisher == info.session_id
            && self.input == flow.input_flow_id
            && self.strict == info.video_settings.and_then(|settings| settings.strict_codec)
            && Self::affects(flow, info, kind)
    }
}

struct Pair {
    picture: Option<Picture>,
    carriers: carrier::PairCarriers,
    preparation_result: Option<PreparationState>,
    plan: PairInfo,
    pc: Transport,
    mapping: Option<mapping::Mapping>,
    polite: bool,
    pending_offer: Option<PendingOffer>,
    stable_outputs: Option<HashSet<Uuid>>,
    answer: Option<Signal>,
    ignore_offer: bool,
    candidates: Vec<String>,
    remote: HashMap<String, Uuid>,
    floors: transport::FloorTracks,
    // Receiving tasks outlive encoded-format generations on the same track.
    latest: HashMap<TrackKey, Uuid>,
    ended_inputs: HashMap<TrackKey, EndedInput>,
    outputs: HashMap<TrackKey, Output>,
    rejected_outputs: HashMap<TrackKey, RejectedOutput>,
    reports: OutputStreams,
    bandwidth: watch::Receiver<transport::Estimate>,
    demand: watch::Sender<BandwidthDemand>,
    tasks: HashMap<Uuid, Reader>,
    dc: Option<(Uuid, Arc<Channel>, JoinHandle<()>)>,
    bulk: Option<(Uuid, Arc<Channel>, JoinHandle<()>)>,
    bulk_reopen_pending: bool,
    input: Option<(Uuid, Arc<Channel>, JoinHandle<()>)>,
    data: DataLink,
    state: Arc<AtomicU8>,
    room_data_failed: bool,
    reported: HashSet<String>,
    overflow: Arc<AtomicBool>,
}
struct EndedInput {
    mid: str0m::media::Mid,
    track: String,
    stream: String,
    failure: FlowFailure,
}

struct Reader {
    key: TrackKey,
    mid: str0m::media::Mid,
    track: String,
    stream: String,
    task: JoinHandle<()>,
}

#[derive(Clone)]
struct PendingOffer {
    signal: Signal,
    outputs: HashSet<Uuid>,
}

fn diagnostic_publication(info: &PublicationInfo) -> serde_json::Value {
    serde_json::json!({
        "publicationId": info.id, "roomId": info.room_id, "kind": info.kind,
        "sourceSessionId": info.session_id, "paused": info.paused
    })
}

impl Pair {
    fn input_failure(&self, flow: Uuid) -> Option<FlowState> {
        [MediaKind::Video, MediaKind::Audio].into_iter()
            .find_map(|kind| self.ended_inputs.get(&(flow, kind)).map(|end| end.failure.state))
    }

    fn rejected_source(&self, key: &TrackKey) -> Option<&Uuid> {
        self.rejected_outputs.get(key).map(|rejected| &rejected.source)
    }

    // A cancelled driver turn leaves every unfinished reader for close_pair to join.
    async fn close_room_lanes(&mut self) {
        for lane in [&mut self.dc, &mut self.bulk] {
            let Some((_, _, task)) = lane.as_mut() else { continue };
            task.abort();
            let _ = task.await;
            let (_, dc, _) = lane.take().unwrap();
            let _ = dc.close().await;
        }
    }

    // The driver owns both close events and incoming replacements. Finish the
    // old binding's delivery work exactly once before assigning the next token.
    async fn retire_bulk(&mut self, bytes: &Delivery) {
        let Some((token, dc, task)) = self.bulk.take() else { return };
        task.abort();
        let _ = task.await;
        self.data.unbind(Lane::Bulk);
        bytes.receiver().closed(self.plan.peer_id, Lane::Bulk, token).await;
        let _ = dc.close().await;
    }

    fn carrier_outputs(&self) -> impl Iterator<Item = (Uuid, &Output)> {
        self.carriers.outputs.iter().filter_map(|carrier| {
            let floor = self.outputs.get(&(carrier.flow, MediaKind::Video))?;
            carrier.belongs_to(floor).then_some((carrier.flow, &carrier.output))
        })
    }

    fn project_metrics(&self, measured: transport::TransportMetrics, scoped: impl Fn(Uuid) -> bool) -> PeerConnectionMetrics {
        let mut streams = Vec::new();
        for stream in measured.streams {
            let flow_id = if stream.outgoing {
                self.outputs
                    .iter()
                    .find(|((_, kind), output)| {
                        *kind == stream.media && output.stream == stream.stream
                            && stream.counters.output_id == Some(output.id)
                    })
                    .map(|((flow, _), _)| *flow)
                    .or_else(|| {
                        if stream.media != MediaKind::Video || stream.counters.packets == 0 {
                            return None;
                        }
                        self.carrier_outputs()
                            .find(|(_, output)| {
                                output.stream == stream.stream
                                    && stream.counters.output_id == Some(output.id)
                            })
                            .map(|(flow, _)| flow)
                    })
            } else {
                self.carriers.receiving.values().find_map(|input| {
                    let supply = &input.supply;
                    (stream.media == MediaKind::Video
                        && stream.counters.packets > 0
                        && supply.stream_id == stream.stream
                        && supply.mid.to_string() == stream.counters.mid)
                        .then_some(supply.flow_id)
                }).or_else(|| self.remote.get(&stream.stream).copied())
            };
            let plan = if stream.outgoing {
                &self.plan.outgoing
            } else {
                &self.plan.incoming
            };
            let Some(flow) = plan
                .iter()
                .find(|flow| Some(flow.id) == flow_id && scoped(flow.publication_id))
            else {
                continue;
            };
            streams.push(NativeStreamMetric {
                flow_id: flow.id,
                publication_id: flow.publication_id,
                selected: flow.selected,
                direction: if stream.outgoing { "send" } else { "receive" },
                media: if stream.media == MediaKind::Video {
                    "video"
                } else {
                    "audio"
                },
                counters: stream.counters,
            });
        }
        PeerConnectionMetrics {
            pair_id: self.plan.id,
            connection_id: measured.connection_id,
            peer_id: self.plan.peer_id,
            relayed: measured.relayed,
            sample_timestamp_ms: measured.sample_timestamp_ms,
            age_ms: measured.age_ms,
            rtt_ms: measured.rtt_ms,
            bwe_bps: measured.bwe_bps,
            streams,
        }
    }

    async fn record_withdrawn_streams(&self, withdrawn: impl Fn(&FlowBinding, bool) -> bool) {
        let outgoing = |flow: &FlowBinding| withdrawn(flow, true);
        let incoming = |flow: &FlowBinding| withdrawn(flow, false);
        if !self.plan.outgoing.iter().any(outgoing) && !self.plan.incoming.iter().any(incoming) {
            return;
        }
        match self.pc.connection_metrics().await {
            Ok(measured) => {
                let sample = self.project_metrics(measured, |_| true);
                for stream in sample.streams {
                    let (flows, outgoing) = if stream.direction == "send" {
                        (&self.plan.outgoing, true)
                    } else {
                        (&self.plan.incoming, false)
                    };
                    if flows.iter().any(|flow| flow.id == stream.flow_id && withdrawn(flow, outgoing)) {
                        record_retired_stream(self.plan.id, sample.connection_id, stream, log::Level::Info);
                    }
                }
            }
            Err(error) => crate::diagnostics::retired_rtc_sample(log::Level::Info, serde_json::json!({
                "event": "withdrawn_stream_sample_unavailable", "pairId": self.plan.id, "connectionId": self.pc.instance,
                "error": format!("{error:#}")
            })),
        }
    }

    fn connected(&self) -> bool {
        self.state.load(Ordering::Acquire) == PeerState::Connected as u8
    }

    fn established(&self) -> bool {
        PeerState::established(self.state.load(Ordering::Acquire))
    }

    fn declared_tracks(&self) -> Vec<WireTrack> {
        self.outputs
            .iter()
            .map(|((flow_id, _), out)| (*flow_id, out.stream.clone()))
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .map(|(flow_id, stream_id)| WireTrack { flow_id, stream_id, family: None })
            .chain(self.carriers.outputs.iter()
                .filter(|supply| self.outputs.get(&(supply.flow, MediaKind::Video))
                    .is_some_and(|floor| supply.belongs_to(floor)))
                .map(|supply| WireTrack {
                    flow_id: supply.flow,
                    stream_id: supply.output.stream.clone(),
                    family: Some(supply.family.as_str().into()),
                }))
            .collect()
    }

    fn output_ids(&self) -> HashSet<Uuid> {
        self.outputs.values().chain(self.picture.iter().map(|p| &p.output))
            .chain(self.carriers.outputs.iter().map(|supply| &supply.output)).map(|output| output.id).collect()
    }

    async fn confirm_outputs(&mut self, offered: Option<HashSet<Uuid>>, capture_source: impl Fn(Uuid) -> Option<Source>) -> Result<HashSet<Uuid>> {
        let mut stable = HashSet::new();
        let mut incompatible = HashSet::new();
        for output in self
            .outputs
            .values_mut()
            .chain(self.picture.iter_mut().map(|p| &mut p.output))
            .filter(|out| offered.as_ref().is_none_or(|ids| ids.contains(&out.id)))
        {
            let Some(codec) = self.pc.confirm(output.id).await? else {
                continue;
            };
            // A remote offer can arrive before our next offer. An idle MID
            // then describes the previous lease, not a rejection of its successor.
            if offered.is_none() && codec.is_none() && !output.has_negotiated_format() {
                continue;
            }
            output.network_muted = codec.is_none() && self.pc.output_muted(output.id).await?;
            if output.network_muted && output.has_negotiated_format() {
                output.set_paused(true);
                stable.insert(output.id);
                continue;
            }
            #[cfg(feature = "capture")]
            let previous = (output.trial_attempt.is_some() || output.wants_picture()).then(|| output.picture_receive_points());
            let explicit = codec.as_ref().is_some_and(|formats| !formats.is_empty());
            let available = output.confirm(codec, capture_source(output.source).as_ref());
            if !available && explicit {
                incompatible.insert(output.id);
            }
            #[cfg(feature = "capture")]
            if let Some(old)=previous {
                let current=output.picture_receive_points();
                if old!=current {
                    output.trial_attempt=None;
                    output.restore_removed_format();
                }
            }
            if available {
                stable.insert(output.id);
            }
        }
        for supply in &mut self.carriers.outputs {
            if let Some(codecs) = self.pc.confirm(supply.output.id).await? {
                supply.output.confirm(codecs, None);
            }
        }
        self.stable_outputs = Some(stable);
        Ok(incompatible)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ScreenCheck {
    Candidate(PendingScreenCopy),
    Reference(PendingScreenReference),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ScreenAnswer {
    Measured(bool),
    NeedsReference(u64),
    Unavailable,
}

impl ScreenCheck {
    fn without_reference(self, snapshot: &Snapshot, rates: &SenderRates) -> ScreenAnswer {
        let ScreenCheck::Candidate(candidate) = self else { return ScreenAnswer::Unavailable };
        rates.delegated_copy_cost(snapshot, candidate)
            .map_or(ScreenAnswer::Unavailable, ScreenAnswer::NeedsReference)
    }
}

enum CopyCost {
    Measured(u64),
    Configured(u64),
}

struct ScreenCopyCheck {
    pending: ScreenCheck,
    result: oneshot::Sender<ScreenAnswer>,
    reference: Option<ScreenCopyReference>,
    sample_by: Option<tokio::time::Instant>,
}

struct ScreenCopyReference {
    pair: Uuid,
    instance: Uuid,
    flow: Uuid,
    output: Uuid,
    path_since: Instant,
    started_at: Instant,
    extra_bps: u64,
}

struct Driver {
    screen_copy: Option<ScreenCopyCheck>,
    local_media: std::collections::BTreeSet<Uuid>,
    limited_copies: LimitedCopies,
    limited_readings: bandwidth::LimitedReadings,
    started: Instant,
    transport: transport::Runtime,
    session: Uuid,
    ice: Vec<IceServer>,
    server_udp: Option<Arc<server_udp::ServerUdp>>,
    commands: mpsc::Sender<NativeEvent>,
    cancel: watch::Receiver<bool>,
    events: mpsc::Sender<Event>,
    ready_sources: mpsc::Sender<SourceReady>,
    bandwidth_changed: Arc<Notify>,
    admitted: HashSet<Uuid>,
    pairs: HashMap<Uuid, Pair>,
    resuming_pairs: Vec<(Uuid, Uuid)>,
    retiring_pair: Option<JoinHandle<()>>,
    retirement_failed: mpsc::Sender<tokio::task::JoinError>,
    preparings: HashMap<Uuid, preparation::Pending>,
    in_turn: preparation::InTurn,
    publications: HashMap<Uuid, PublicationInfo>,
    sources: HashMap<Uuid, Source>,
    #[cfg(feature = "capture")]
    local_producers: HashMap<Uuid, PreparedSource>,
    #[cfg(feature = "capture")]
    capture_audio: HashMap<Uuid, (CaptureScope, crate::media::local::AudioProducer)>,
    preparation_updates: Option<PreparationUpdates>,
    snapshot: watch::Receiver<Option<Snapshot>>,
    #[cfg(all(
        feature = "capture",
        any(target_os = "windows", target_os = "linux", target_os = "macos")
    ))]
    derived: HashMap<Uuid, crate::media::derived::Producer>,
    relay: Relay,
    bytes: Delivery,
    inputs: input::Inputs,
}
impl NativePeers {
    pub fn new(
        session_id: Uuid,
        ice_servers: Vec<IceServer>,
        commands: mpsc::Sender<NativeEvent>,
    ) -> Self {
        Self::with_input(
            session_id,
            ice_servers,
            commands,
            watch::channel(None).1,
            None,
            None,
        )
    }
    pub fn with_input(
        session_id: Uuid,
        ice_servers: Vec<IceServer>,
        commands: mpsc::Sender<NativeEvent>,
        snapshot: watch::Receiver<Option<Snapshot>>,
        desktop: Option<crate::input::Desktop>,
        server_udp: Option<Arc<server_udp::ServerUdp>>,
    ) -> Self {
        Self::for_session(session_id, ice_servers, commands, snapshot, desktop, server_udp,
            #[cfg(feature = "capture")] None)
    }

    pub(crate) fn for_session(
        session_id: Uuid,
        ice_servers: Vec<IceServer>,
        commands: mpsc::Sender<NativeEvent>,
        snapshot: watch::Receiver<Option<Snapshot>>,
        desktop: Option<crate::input::Desktop>,
        server_udp: Option<Arc<server_udp::ServerUdp>>,
        #[cfg(feature = "capture")] retained: Option<RetainedCaptures>,
    ) -> Self {
        // Callback events are control-only. They must never await the PC driver that
        // invokes them. RTP has a separate bounded queue and separate poll tasks.
        let (cancel, mut cancelled) = watch::channel(false);
        let (input, mut inputs) = mpsc::channel(64);
        let (events, mut event_rx) = mpsc::channel(1024);
        let (ready_sources, mut ready_rx) = mpsc::channel(256);
        let bandwidth_changed = Arc::new(Notify::new());
        let bytes = Delivery::new(session_id);
        let readers = bytes.receiver();
        let readers_retired = bytes.retired.clone();
        let (retirement_failed, mut failure) = mpsc::channel(1);
        #[cfg(feature = "capture")]
        let capture_owner = retained.map(Arc::new);
        #[cfg(feature = "capture")]
        let retention = capture_owner.as_ref().map_or_else(std::sync::Weak::new, Arc::downgrade);
        let task = tokio::spawn(async move {
            let transport = transport::Runtime::new(server_udp.clone());
            let mut d = Driver {
                screen_copy: None,
                local_media: Default::default(),
                limited_copies: LimitedCopies::default(),
                limited_readings: Default::default(),
                started: Instant::now(),
                transport,
                session: session_id,
                ice: ice_servers,
                server_udp,
                commands,
                cancel: cancelled.clone(),
                events,
                ready_sources,
                bandwidth_changed: bandwidth_changed.clone(),
                admitted: HashSet::new(),
                pairs: HashMap::new(),
                resuming_pairs: Vec::new(),
                retiring_pair: None,
                retirement_failed,
                preparings: HashMap::new(),
                in_turn: Default::default(),
                publications: HashMap::new(),
                sources: HashMap::new(),
                #[cfg(feature = "capture")]
                local_producers: HashMap::new(),
                #[cfg(feature = "capture")]
                capture_audio: HashMap::new(),
                #[cfg(all(
                    feature = "capture",
                    any(target_os = "windows", target_os = "linux", target_os = "macos")
                ))]
                derived: HashMap::new(),
                preparation_updates: None,
                snapshot: snapshot.clone(),
                relay: Relay::default(),
                bytes,
                inputs: input::Inputs::new(session_id, snapshot, desktop),
            };
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            enum Turn {
                Authority,
                Input(Input),
                Reply(Uuid, crate::input::Reply),
                InputPresence(Uuid),
                Event(Event),
                SourceReady(SourceReady),
                Prepared(
                    Option<preparation::Pending>,
                    std::result::Result<Result<preparation::Prepared>, tokio::task::JoinError>,
                ),
                Bandwidth,
                Tick(tokio::time::Instant),
            }
            let result = loop {
                let sample_by = d.screen_copy.as_ref().and_then(|check| check.sample_by);
                let turn = tokio::select! {
                    Ok(()) = d.snapshot.changed() => Turn::Authority,
                    _=cancelled.changed()=>break Ok(()),
                    // A clean exit stops the runtime only in close(), after this loop.
                    _=d.transport.stopped()=>break Err(anyhow!("native transport runtime stopped")),
                    request=inputs.recv()=>match request {Some(request)=>Turn::Input(request),None=>break Ok(())},
                    Some(event)=event_rx.recv()=>Turn::Event(event),
                    Some(source)=ready_rx.recv()=>Turn::SourceReady(source),
                    Some((id, result))=preparation::next(&mut d.preparings)=>Turn::Prepared(d.preparings.remove(&id), result),
                    Some((video,reply))=d.inputs.replies.next()=>Turn::Reply(video,reply),
                    Some(publication)=d.inputs.presence.next()=>Turn::InputPresence(publication),
                    _=bandwidth_changed.notified()=>Turn::Bandwidth,
                    _ = async { tokio::time::sleep_until(sample_by.unwrap()).await }, if sample_by.is_some() => Turn::Bandwidth,
                    due=tick.tick()=>Turn::Tick(due + tick.period()),
                };
                let refresh_preparation = matches!(&turn,
                    Turn::Input(Input::Update(..) | Input::ObservePreparation(_) | Input::Signal(..) | Input::Resumed(_))
                    | Turn::Event(Event::PreparedPath(..) | Event::State(..)) | Turn::Prepared(..) | Turn::Authority);
                let refresh_keyframes = matches!(turn, Turn::Tick(_));
                let work = async {
                    #[cfg(feature = "capture")]
                    for capture in d.local_producers.values() {
                        // Input authority ends with capture, before its workers
                        // finish joining and before this turn can execute input.
                        if capture.selected && capture.producer.is_stopped() {
                            d.inputs.end_source(capture.scope.publication_id);
                        }
                    }
                    match turn {
                        Turn::Reply(video, reply) => {
                            if let Some(outgoing) = d.inputs.reply(video, reply) {
                                d.send_input(outgoing).await;
                            }
                        }
                        Turn::InputPresence(publication) => {
                            if let Some(command) = d.inputs.presence(publication) { d.send(command).await; }
                        }
                        Turn::Authority => {
                            // Without the signaling carrier these tasks cannot exchange their terminal messages.
                            if d.snapshot.borrow().is_none() {
                                d.inputs.signaling_lost();
                                for id in d.preparings.keys().copied().collect::<Vec<_>>() {
                                    d.close_preparation(id, PreparationStop::SignalingLost).await;
                                }
                            }
                        }
                        Turn::Input(Input::ObservePreparation(updates)) => d.preparation_updates = Some(updates),
                        Turn::Input(Input::Registrations(registrations, rerouting)) => {
                            for outgoing in d.inputs.registrations(registrations, rerouting) {
                                d.send_input(outgoing).await;
                            }
                        }
                        Turn::Input(Input::Update(plans, info, files, watch_bytes, done)) => {
                            d.update(plans, info, files, watch_bytes).await;
                            let _ = done.send(());
                        }
                        Turn::Input(Input::WithdrawForwarding(plans, files, watches, done)) => {
                            d.screen_copy = None;
                            d.withdraw_forwarding(plans, files, watches).await;
                            let _ = done.send(());
                        }
                        Turn::Input(Input::ScreenCopy(pending)) => {
                            d.screen_copy = pending.map(|(pending, result)| ScreenCopyCheck {
                                pending, result, reference: None, sample_by: None,
                            });
                        }
                        Turn::Input(Input::LocalDiagnostics(done)) => {
                            let _ = done.send(d.local_diagnostics().await);
                        }
                        Turn::Input(Input::ConnectionMetrics(room, publication, done)) => {
                            let _ = done.send(d.collect_connection_metrics(Some(&room), publication).await);
                        }
                        #[cfg(feature = "capture")]
                        Turn::Input(Input::AttachRetained(retained, id, scope, done)) => {
                            let _ = done.send(d.attach_retained(retained, id, scope).await);
                        }
                        Turn::Input(Input::Resumed(done)) => {
                            d.screen_copy = None;
                            d.resumed().await;
                            let _ = done.send(());
                        }
                        Turn::Input(Input::Resync(candidates, resumed, done)) => {
                            if resumed { d.resync().await; }
                            for (id, payload) in candidates {
                                let Some(pair) = d.pairs.get(&id) else { continue };
                                let Some(candidate) = &payload.candidate else { continue };
                                let Some(ufrag) = candidate.username_fragment.clone() else { continue };
                                if pair.pc.current_candidate(ufrag, candidate.origin.is_some()).await {
                                    d.send_signal(id, payload).await;
                                }
                            }
                            let _ = done.send(());
                        }
                        #[cfg(all(test, feature = "capture"))]
                        Turn::Input(Input::InstallReadyPool(id, input, task, installed)) => {
                            let pair = &d.pairs[&id];
                            let exchange = preparation::Exchange { pair: id, grant: pair.plan.udp_preparation.unwrap().0, connection_id: pair.pc.instance };
                            let pending = preparation::Pending::for_transport(&pair.pc, exchange, input, task, Default::default());
                            d.preparings.insert(id, pending);
                            let _ = installed.send(());
                        }
                        #[cfg(test)]
                        Turn::Input(Input::BlockOutput(command, blocked)) => {
                            let mut send = std::pin::pin!(d.send(command));
                            std::future::poll_fn(|cx| {
                                assert!(std::future::Future::poll(send.as_mut(), cx).is_pending());
                                std::task::Poll::Ready(())
                            }).await;
                            let _ = blocked.send(());
                            send.await;
                        }
                        #[cfg(all(test, feature = "capture", target_os = "windows"))]
                        Turn::Input(Input::InstallSelected(scope, lifetime, done)) => {
                            let _ = done.send(d.selected_fixture(scope, lifetime, crate::capture::VideoCodecMode::Vp8));
                        }
                        #[cfg(all(test, feature = "capture"))]
                        Turn::Input(Input::InstallCaptureFixture(scope, audio_only, installed)) => {
                            if audio_only {
                                let audio = crate::media::local::tests::active_audio_fixture();
                                d.capture_audio.insert(scope.publication_id, (scope, audio));
                            } else {
                                let id = Uuid::new_v4();
                                d.local_producers.insert(id, PreparedSource {
                                    scope, selected: true, prepared: vec![], ended: oneshot::channel().0,
                                    producer: LocalProducer::External(external::Producer::fixture(id)),
                                });
                            }
                            let _ = installed.send(());
                        }
                        Turn::Input(Input::Captures(done)) => {
                            #[cfg(feature = "capture")]
                            let mut publications: Vec<_> = d
                                .local_producers
                                .iter()
                                .filter(|(_, c)| !c.producer.is_stopped())
                                .map(|(_, c)| c.scope.publication_id)
                                .chain(
                                    d.capture_audio
                                        .iter()
                                        .filter(|(_, (_, audio))| !audio.control.is_stopped())
                                        .map(|(publication, _)| *publication),
                                )
                                .collect();
                            #[cfg(feature = "capture")]
                            if let Some(owner) = retention.upgrade() {
                                publications.extend(owner.current_publications(d.session));
                            }
                            #[cfg(not(feature = "capture"))]
                            let publications = vec![];
                            let _ = done.send(publications);
                        }
                        #[cfg(feature = "capture")]
                        Turn::Input(Input::PrepareCapture(scope, replaces, options, done)) => {
                            let _ = done.send(d.prepare_capture(scope, replaces, options).await);
                        }
                        Turn::Input(Input::CommitCapture(id, lifetime, control_off, done)) => {
                            let _ = done.send(d.commit_capture(id, lifetime, control_off).await);
                        }
                        #[cfg(feature = "capture")]
                        Turn::Input(Input::PrepareExternal(scope, replaces, offer, done)) => {
                            let _ = done.send(d.prepare_external(scope, replaces, offer).await);
                        }
                        Turn::Input(Input::CaptureCurrent(id, selected, done)) => {
                            let _ = done.send(d.capture_current(id, selected));
                        }
                        Turn::Input(Input::Signal(id, signal, done)) => {
                            if let Err(error) = d.signal(id, signal).await {
                                log::warn!("Native pair signaling failed: {error}");
                                d.fail(id, RetirementReason::SignalingFailed).await;
                            }
                            let _ = done.send(());
                        }
                        Turn::Event(event) => {
                            let id = match &event {
                                Event::InputMessage(..)
                                | Event::InputClosed(..)
                                | Event::DataWriteFailed {
                                    lane: Lane::Input, ..
                                } => None,
                                #[cfg(feature = "capture")]
                                Event::CaptureEnded { .. }
                                | Event::CaptureAudioEnded { .. }
                                | Event::CaptureAudioStopped { .. }
                                | Event::EncodingFailed { .. } => None,
                                Event::OutputFailed { pair, .. } => Some(*pair),
                                Event::SourceEnded { pair, .. } => Some(*pair),
                                Event::DataWriteFailed { pair, .. } => Some(*pair),
                                Event::Candidate(id, _, _)
                                | Event::ResumeCandidate(id, _, _)
                                | Event::PreparedPath(id, ..)
                                | Event::State(id, _)
                                | Event::Track(id, _)
                                | Event::Channel(id, ..)
                                | Event::Dc(id, _, _)
                                | Event::Bulk(id, ..) => Some(*id),
                            };
                            if let Err(error) = d.event(event).await {
                                log::warn!("Native pair event failed: {error}");
                                if let Some(id) = id.filter(|id| d.pairs.contains_key(id)) {
                                    d.fail(id, RetirementReason::EventFailed).await;
                                }
                            }
                        }
                        Turn::Prepared(pending, result) => {
                            if let Some(pending) = pending {
                                d.prepared(pending, result).await;
                            }
                        }
                        Turn::SourceReady(source) => {
                            d.source_ready(source).await;
                        }
                        turn @ (Turn::Tick(_) | Turn::Bandwidth) => {
                            if let Turn::Tick(next_due) = turn {
                                d.retire_obsolete_preparations().await;
                                d.report_limited_copies(next_due).await;
                            }
                            d.reconcile_pair_events().await;
                            d.refresh_outputs().await;
                            if let Some(result) = d.check_screen_copy().await {
                                if let Some(check) = d.screen_copy.take() {
                                    let _ = check.result.send(result);
                                }
                            }
                        }
                    }
                    if refresh_preparation { d.publish_preparation(); }
                    d.reconcile_encodings().await;
                    #[cfg(feature = "capture")]
                    d.cancelled_audio().await;
                    if refresh_keyframes {
                        d.request_pending_keyframes();
                    }
                };
                tokio::select! {
                    biased;
                    Some(error) = failure.recv() => break Err(anyhow::Error::new(error).context("pair retirement task failed")),
                    _ = cancelled.changed() => break Ok(()),
                    _ = work => {}
                }
            };
            // Every exit, including a failed child, retires through the same close.
            #[cfg(feature = "capture")]
            if result.is_ok() {
                if let Some(owner) = retention.upgrade() { d.detach_sources(&owner); }
            }
            let closed = d.close().await.context("pair retirement task failed");
            result.and(closed)
        });
        Self {
            #[cfg(feature = "capture")]
            capture_owner,
            bytes: readers,
            readers_retired,
            cancel,
            input,
            task,
        }
    }
    pub(crate) async fn observe_preparation(&self, updates: PreparationUpdates) -> Result<()> {
        self.input.send(Input::ObservePreparation(updates)).await.map_err(|_| anyhow!("peers closed"))
    }

    pub async fn update(
        &self,
        pairs: Vec<PairInfo>,
        publications: Vec<PublicationInfo>,
        files: Vec<FilePlan>,
        watch_bytes: Vec<piik_core::wire::WatchBytePlan>,
    ) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.input
            .send(Input::Update(pairs, publications, files, watch_bytes, tx))
            .await?;
        Ok(rx.await?)
    }
    pub(crate) async fn withdraw_forwarding(
        &self, plans: Vec<PairInfo>, files: Vec<FilePlan>, watches: Vec<piik_core::wire::WatchBytePlan>,
    ) -> Result<()> {
        let (done, completed) = oneshot::channel();
        self.input.send(Input::WithdrawForwarding(plans, files, watches, done)).await?;
        Ok(completed.await?)
    }
    pub async fn register_watch_reader(
        &self,
        resource: Uuid,
        reader: Arc<dyn crate::byte_delivery::Reader>,
    ) -> Result<watch::Receiver<bool>> {
        let retired = self.readers_retired.subscribe();
        anyhow::ensure!(!*retired.borrow(), "watch_source_retired");
        self.bytes.register(resource, reader).await?;
        anyhow::ensure!(!*retired.borrow(), "watch_source_retired");
        Ok(retired)
    }
    pub async fn revoke_watch_reader(&self, resource: Uuid) -> Result<()> {
        self.bytes.revoke(resource).await
    }
    pub async fn input_registrations(
        &self,
        registrations: Vec<piik_core::input::InputRegistration>,
        rerouting: Vec<piik_core::input::InputReroute>,
    ) -> Result<()> {
        self.input.send(Input::Registrations(registrations, rerouting)).await?;
        Ok(())
    }
    pub async fn signal(&self, pair_id: Uuid, payload: Signal) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.input.send(Input::Signal(pair_id, payload, tx)).await?;
        Ok(rx.await?)
    }
    pub async fn resync(&self, candidates: Vec<(Uuid, Signal)>) -> Result<()> {
        let submit = self.reserve_resync().await?;
        Ok(submit(candidates, true).await?)
    }
    // Reserve while the session is still draining peer output. Submission itself cannot suspend.
    pub(crate) async fn reserve_resync(&self) -> Result<impl FnOnce(Vec<(Uuid, Signal)>, bool) -> oneshot::Receiver<()>> {
        let permit = self.input.clone().reserve_owned().await?;
        Ok(move |candidates, resumed| {
            let (tx, rx) = oneshot::channel();
            permit.send(Input::Resync(candidates, resumed, tx));
            rx
        })
    }
    /// The session resumed: call before its first state is applied.
    pub async fn resumed(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.input.send(Input::Resumed(tx)).await?;
        Ok(rx.await?)
    }
    pub async fn prepare_capture(
        &self,
        scope: CaptureScope,
        replaces: Option<Uuid>,
        options: CaptureOptions,
    ) -> Result<CaptureLease> {
        #[cfg(feature = "capture")]
        {
            let (tx, rx) = oneshot::channel();
            self.input
                .send(Input::PrepareCapture(scope, replaces, options, tx))
                .await?;
            rx.await?
        }
        #[cfg(not(feature = "capture"))]
        {
            let _ = (scope, replaces, options);
            anyhow::bail!("capture_unavailable")
        }
    }
    pub async fn commit_capture(&self, id: Uuid, lifetime: CaptureLifetime, control_off: bool) -> Result<CaptureInput> {
        let (tx, rx) = oneshot::channel();
        self.input.send(Input::CommitCapture(id, lifetime, control_off, tx)).await?;
        rx.await?
    }
    pub async fn prepare_external(
        &self,
        scope: CaptureScope,
        replaces: Option<Uuid>,
        offer: String,
    ) -> Result<PreparedExternal> {
        #[cfg(feature = "capture")]
        {
            let (tx, rx) = oneshot::channel();
            self.input
                .send(Input::PrepareExternal(scope, replaces, offer, tx))
                .await?;
            rx.await?
        }
        #[cfg(not(feature = "capture"))]
        {
            let _ = (scope, replaces, offer);
            anyhow::bail!("external_input_unavailable")
        }
    }
    pub async fn capture_current(&self, id: Uuid, selected: bool) -> Result<bool> {
        let (tx, rx) = oneshot::channel();
        self.input
            .send(Input::CaptureCurrent(id, selected, tx))
            .await?;
        Ok(rx.await?)
    }
    #[cfg(test)]
    pub(crate) async fn block_output_for_test(&self, command: Command) -> Result<()> {
        let (ready, blocked) = oneshot::channel();
        self.input.send(Input::BlockOutput(command, ready)).await?;
        Ok(blocked.await?)
    }
    #[cfg(all(test, feature = "capture"))]
    pub(crate) async fn install_capture_fixture(&self, scope: CaptureScope, audio_only: bool) -> Result<()> {
        let (installed, ready) = oneshot::channel();
        self.input.send(Input::InstallCaptureFixture(scope, audio_only, installed)).await?;
        Ok(ready.await?)
    }
    #[cfg(all(test, feature = "capture", target_os = "windows"))]
    pub(crate) async fn selected_fixture(&self, scope: CaptureScope, lifetime: CaptureLifetime) -> Result<SelectedFixture> {
        let (done, result) = oneshot::channel();
        self.input.send(Input::InstallSelected(scope, lifetime, done)).await?;
        result.await?
    }

    pub async fn capture_publications(&self) -> Result<Vec<Uuid>> {
        let (tx, rx) = oneshot::channel();
        self.input.send(Input::Captures(tx)).await?;
        Ok(rx.await?)
    }
    pub(crate) async fn check_screen_copy(
        &self,
        pending: Option<ScreenCheck>,
    ) -> Result<Option<oneshot::Receiver<ScreenAnswer>>> {
        let (done, reply) = oneshot::channel();
        self.input.send(Input::ScreenCopy(pending.map(|pending| (pending, done)))).await?;
        Ok(pending.map(|_| reply))
    }

    pub async fn connection_metrics(
        &self,
        room: String,
        publication: Option<Uuid>,
    ) -> Result<Vec<PeerConnectionMetrics>> {
        let (done, reply) = oneshot::channel();
        self.input
            .send(Input::ConnectionMetrics(room, publication, done))
            .await?;
        reply.await?
    }
    pub(crate) async fn diagnostic_connection_metrics(&self) -> Result<serde_json::Value> {
        let (done, reply) = oneshot::channel();
        self.input.send(Input::LocalDiagnostics(done)).await?;
        reply.await?
    }
    #[cfg(feature = "capture")]
    pub(crate) async fn attach_retained(&self, retained: RetainedCaptures, id: Uuid, scope: CaptureScope) -> Result<()> {
        let (done, result) = oneshot::channel();
        self.input.send(Input::AttachRetained(retained, id, scope, done)).await?;
        result.await?
    }

    pub async fn close(&mut self) -> Result<()> {
        // A final close retires this actor's sources even when the Session survives.
        #[cfg(feature = "capture")]
        drop(self.capture_owner.take());
        self.disconnect().await
    }

    pub(crate) async fn disconnect(&mut self) -> Result<()> {
        self.readers_retired.retire();
        let _ = self.cancel.send(true);
        (&mut self.task).await?.inspect_err(|error| {
            log::warn!("Native peer driver stopped: {error:#}");
        })
    }
}
const OPUS_RECEIVE_BITRATE_FMTP: &str = "maxaveragebitrate=510000";

pub(crate) fn codec() -> RtpCodec {
    RtpCodec {
        mime_type: "audio/opus".into(),
        clock_rate: 48000,
        channels: 2,
        sdp_fmtp_line: format!("minptime=10;useinbandfec=1;stereo=1;{OPUS_RECEIVE_BITRATE_FMTP}"),
    }
}

fn strict_video(flow: &FlowBinding, publication: &PublicationInfo, kind: MediaKind) -> Option<StrictCodec> {
    if !flow.selected || flow.publication_id != publication.id || publication.kind != Kind::Screen || kind != MediaKind::Video {
        return None;
    }
    publication.video_settings?.strict_codec
}

// A disabled MID or an unrelated output failure says nothing about decoder support.
fn rejected_video(codec: StrictCodec, refused: Option<&RtpCodec>) -> FlowState {
    let (mime, reason) = match codec {
        StrictCodec::Av1 => ("video/AV1", FlowState::CodecUnsupportedAv1),
        StrictCodec::H265 => ("video/H265", FlowState::CodecUnsupportedHevc),
        StrictCodec::H264 => ("video/H264", FlowState::CodecUnsupportedH264),
        StrictCodec::Vp8 => ("video/VP8", FlowState::CodecUnsupportedVp8),
    };
    if refused.is_some_and(|actual| actual.mime_type.eq_ignore_ascii_case(mime)) {
        reason
    } else {
        FlowState::VideoUnavailable
    }
}

fn establishes_flow(publication: Kind, media: MediaKind) -> bool {
    match publication {
        Kind::Screen => media == MediaKind::Video,
        Kind::Voice => media == MediaKind::Audio,
    }
}

impl Driver {
    fn preparation_state(&self, pair: &Pair) -> Option<PreparationState> {
        if self.preparings.get(&pair.plan.id).is_some_and(|pending| pending.exchange.connection_id == pair.pc.instance) {
            Some(PreparationState::Running)
        } else {
            pair.preparation_result
        }
    }

    fn publish_preparation(&self) {
        let Some(updates) = &self.preparation_updates else { return };
        let snapshot = self.snapshot.borrow();
        let mut rows = Vec::new();
        if let Some(view) = snapshot.as_ref() {
            for plan in &view.pairs {
                let Some(pair) = self.pairs.get(&plan.id).filter(|p| p.plan.peer_id == plan.peer_id && plan.udp_preparation.is_some() && p.plan.udp_preparation == plan.udp_preparation) else { continue };
                let Some(state) = self.preparation_state(pair) else { continue };
                for (direction, flows) in [("send", &plan.outgoing), ("receive", &plan.incoming)] {
                    for flow in flows.iter().filter(|flow| flow.selected) {
                        let Some(publication) = view.publications.iter().find(|p| p.id == flow.publication_id) else { continue };
                        let Some(delivery) = view.channel.rooms.iter().find(|r| r.id == publication.room_id && r.reads() && r.available)
                            .and_then(|r| r.delivery.as_ref()) else { continue };
                        rows.push(PreparationAttempt { flow_id: flow.id, room_id: publication.room_id.clone(), binding_id: delivery.binding_id,
                            publication_id: publication.id, pair_id: plan.id, connection_id: pair.pc.instance,
                            peer_id: plan.peer_id, direction, state });
                    }
                }
            }
        }
        rows.sort_by_key(|r| (r.pair_id, r.flow_id));
        rows.dedup();
        updates.send_if_modified(|prior| {
            if *prior == rows { return false }
            *prior = rows;
            true
        });
    }

    async fn close(mut self) -> Result<(), tokio::task::JoinError> {
        if let Some(updates) = self.preparation_updates.take() { updates.send_replace(Vec::new()); }
        self.inputs.close();
        for (_, pending) in self.preparings.drain() {
            pending.close(PreparationStop::DriverShutdown).await;
        }
        #[cfg(feature = "capture")]
        {
            #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
            {
                for producer in self.derived.values_mut() {
                    producer.request_stop();
                }
                for (_, mut producer) in self.derived.drain() {
                    producer.stop().await;
                }
            }
            for capture in self.local_producers.values() {
                if let Some(details) = capture.producer.capture() {
                    details.producer.output.send_replace(None);
                }
                capture.producer.stop();
            }
            for (_, mut capture) in self.local_producers.drain() {
                capture.producer.close().await;
            }
            for (_, (_, mut audio)) in self.capture_audio.drain() {
                audio.close().await;
            }
        }
        let result = self.finish_pair_retirement().await;
        for (_, pair) in self.pairs.drain() {
            close_pair(pair, RetirementReason::DriverShutdown).await;
        }
        self.bytes.close().await;
        self.transport.close().await;
        result
    }

    async fn check_screen_copy(&mut self) -> Option<ScreenAnswer> {
        let check = self.screen_copy.as_ref()?;
        if check.result.is_closed() {
            return Some(ScreenAnswer::Unavailable);
        }
        let pending = check.pending;
        let Ok((mut rates, samples)) = self.sender_rates().await else {
            return Some(ScreenAnswer::Unavailable);
        };
        let check = self.screen_copy.as_ref()?;
        let snapshot = self.snapshot.borrow();
        let Some(snapshot) = snapshot.as_ref() else { return Some(ScreenAnswer::Unavailable) };
        let mut trial_needs_sample = false;
        if let ScreenCheck::Candidate(candidate) = pending {
            let Some(target) = snapshot.pairs.iter().find(|pair| pair.id == candidate.pair_id)
            else { return Some(ScreenAnswer::Unavailable) };
            let Some(flow) = target.outgoing.iter().find(|flow| flow.id == candidate.flow_id
                && flow.publication_id == candidate.publication_id && !flow.presentation
                && !snapshot.linked_outputs.local_media.contains(&flow.id))
            else { return Some(ScreenAnswer::Unavailable) };
            if rates.screen_copy_cost(snapshot, flow.publication_id, candidate.pair_id).is_none() {
                let Some(publication) = snapshot.publications.iter().find(|p| p.id == flow.publication_id
                    && p.kind == Kind::Screen && !p.paused)
                else { return Some(ScreenAnswer::Unavailable) };
                // A trial branch can forward an input before it becomes the selected picture.
                // Price and wait for the exact parent assigned to this copy.
                let parent = if let Some(input) = flow.input_flow_id {
                    let Some(pair) = self.pairs.values().find(|pair| pair.plan.incoming.iter().any(|binding|
                        binding.id == input && binding.publication_id == flow.publication_id && !binding.presentation))
                    else { return Some(ScreenAnswer::Unavailable) };
                    Some(pair)
                } else { None };
                if let Some(cost) = self.screen_copy_startup_cost(flow) {
                    let bps = match cost {
                        CopyCost::Measured(bps) => bps,
                        CopyCost::Configured(bps) => {
                            // A recovery can also be unselected. If the receiver is known to
                            // be waiting, use the configuration immediately. A transit-only
                            // snapshot deliberately omits the audience.
                            trial_needs_sample = parent.is_some() && !flow.selected
                                && publication.audience.iter().find(|viewer| viewer.session_id == target.peer_id)
                                    .is_none_or(|viewer| viewer.state == piik_core::wire::AudienceState::Active);
                            bps
                        }
                    };
                    rates.copy_costs.insert(flow.publication_id, bps);
                } else if check.reference.is_none() && check.sample_by.is_none()
                    && candidate.previous_flow_id.is_none_or(|id| rates.sent_outputs.contains(&id))
                    && parent.is_some_and(|pair| {
                        let state = pair.state.load(Ordering::Acquire);
                        state == PeerState::New as u8 || state == PeerState::Connected as u8
                    })
                {
                    return None;
                }
            }
        }
        if let Some(reference) = &check.reference {
            let Some(pair) = self.pairs.get(&reference.pair)
                .filter(|pair| pair.pc.instance == reference.instance) else {
                return Some(ScreenAnswer::Unavailable);
            };
            if !pair.plan.outgoing.iter().any(|flow| flow.id == reference.flow && flow.selected)
                || !pair.outputs.get(&(reference.flow, MediaKind::Video))
                    .is_some_and(|output| output.id == reference.output)
            {
                return Some(ScreenAnswer::Unavailable);
            }
            let Some(sample) = samples.get(&reference.pair)
                .filter(|sample| sample.path_since == reference.path_since) else {
                return Some(ScreenAnswer::Unavailable);
            };
            let window = sample.window?;
            if window.from < reference.started_at {
                return None;
            }
            if !sample.observed_video.contains(&reference.output) {
                return Some(ScreenAnswer::Unavailable);
            }
            let fits = match pending {
                ScreenCheck::Candidate(candidate) => rates.screen_copy_fits(snapshot, candidate, reference.pair),
                ScreenCheck::Reference(request) => rates.screen_reference_fits(snapshot, reference.pair, request.cost_bps),
            };
            return Some(fits.map_or(ScreenAnswer::Unavailable, ScreenAnswer::Measured));
        }
        if let Some(reference) = self.screen_copy_reference(snapshot, pending, &rates, &samples) {
            let check = self.screen_copy.as_mut()?;
            check.sample_by = None;
            check.reference = Some(reference);
            return None;
        }
        let answer = pending.without_reference(snapshot, &rates);
        if trial_needs_sample && matches!(answer, ScreenAnswer::NeedsReference(_)) {
            // A delegated check fixes the price before the linked member samples its path.
            // Wake once at the sample boundary even if the periodic tick falls just before it.
            let now = tokio::time::Instant::now();
            let deadline = self.screen_copy.as_mut()?.sample_by.get_or_insert(now + crate::media::RATE_WINDOW);
            if now < *deadline {
                return None;
            }
        }
        Some(answer)
    }

    fn screen_copy_reference(
        &self,
        snapshot: &Snapshot,
        request: ScreenCheck,
        rates: &SenderRates,
        samples: &HashMap<Uuid, metrics::TransportSendRates>,
    ) -> Option<ScreenCopyReference> {
        let publication = match request {
            ScreenCheck::Candidate(candidate) => Some(candidate.publication_id),
            ScreenCheck::Reference(_) => None,
        };
        let (id, flow) = rates.screen_reference(snapshot, publication, |id, flow| {
            let Some((pair, sample)) = self.pairs.get(&id).zip(samples.get(&id)) else { return false };
            sample.path.available_bps.is_some() && sample.path.sent_bps.is_some()
                && pair.plan.outgoing.iter().any(|binding| binding.id == flow && binding.selected)
                && pair.outputs.get(&(flow, MediaKind::Video))
                    .is_some_and(|out| sample.observed_video.contains(&out.id))
        })?;
        let pair = &self.pairs[&id];
        let extra_bps = match request {
            ScreenCheck::Candidate(candidate) => rates.screen_copy_cost(snapshot, candidate.publication_id, id)?,
            ScreenCheck::Reference(reference) => reference.cost_bps,
        };
        Some(ScreenCopyReference {
            pair: id, instance: pair.pc.instance, flow, output: pair.outputs[&(flow, MediaKind::Video)].id,
            path_since: samples[&id].path_since, started_at: Instant::now(), extra_bps,
        })
    }

    async fn sender_rates(&self) -> Result<(SenderRates, HashMap<Uuid, metrics::TransportSendRates>)> {
        let snapshot = self.snapshot.borrow().clone();
        let internal = |id| snapshot.as_ref().is_some_and(|s| s.linked_outputs.local_media.contains(&id));
        let requested = self.pairs.iter()
            .filter(|(_, pair)| pair.plan.outgoing.is_empty()
                || pair.plan.outgoing.iter().any(|flow| !internal(flow.id)))
            .map(|(id, pair)| (*id, pair.pc.instance))
            .collect();
        let mut rates = SenderRates::default();
        rates.paths.extend(self.admitted.iter().filter(|id| !self.pairs.contains_key(id))
            .map(|id| (*id, PathRate { available_bps: None, sent_bps: Some(0) })));
        let measured: HashMap<_, _> = self.transport.sender_rates(requested).await?.into_iter().collect();
        for (&pair_id, measured) in &measured {
            rates.paths.insert(pair_id, measured.path);
            let pair = &self.pairs[&pair_id];
            for flow in pair.plan.outgoing.iter().filter(|flow| !flow.presentation && !internal(flow.id)) {
                let Some(publication) = self.publications.get(&flow.publication_id) else { continue };
                if publication.paused {
                    continue;
                }
                if pair.outputs.get(&(flow.id, MediaKind::Video))
                    .is_some_and(|output| measured.observed_video.contains(&output.id))
                {
                    rates.sent_outputs.insert(flow.id);
                }
                let sources: Vec<_> = self.sources.values()
                    .filter(|source| source.matches(flow, source.kind))
                    .collect();
                if !sources.iter().any(|source| establishes_flow(publication.kind, source.kind)) {
                    continue;
                }
                let total = sources.into_iter().try_fold(0u64, |sum, source| {
                    let output = pair.outputs.get(&(flow.id, source.kind))
                        .filter(|out| out.source == source.id)?;
                    let bps = *measured.outputs.get(&output.id)?;
                    // Audio alone does not price a static video copy.
                    if publication.kind == Kind::Screen && source.kind == MediaKind::Video && bps == 0 {
                        return None;
                    }
                    Some(sum.saturating_add(bps))
                });
                if let Some(total) = total {
                    rates.outputs.insert(flow.id, total);
                }
            }
        }
        Ok((rates, measured))
    }

    fn screen_copy_startup_cost(&self, flow: &FlowBinding) -> Option<CopyCost> {
        let publication = self.publications.get(&flow.publication_id)?;
        if publication.paused || (flow.input_flow_id.is_none() && publication.session_id != self.session) {
            return None;
        }
        let sources: Vec<_> = self.sources.values().filter(|source| source.matches(flow, source.kind)).collect();
        if !sources.iter().any(|source| source.kind == MediaKind::Video) {
            return None;
        }
        let now = Instant::now();
        let mut video_bps = 0;
        let total = sources.into_iter().try_fold(0u64, |sum, source| {
            let cost = if source.video().is_some() {
                source.video_supply(|_| true).payload_bitrate(now)
            } else {
                self.relay.payload_bitrate(source.id, now)
            }?;
            if source.kind == MediaKind::Video {
                video_bps = cost;
            }
            Some(sum.saturating_add(cost))
        });
        total.filter(|_| video_bps > 0).map(CopyCost::Measured).or_else(|| {
            let ceiling = publication.video_settings?.ceiling.max_bitrate;
            (ceiling > 0).then_some(CopyCost::Configured(u64::from(ceiling)))
        })
    }

    #[cfg(test)]
    async fn connection_metrics(
        &self,
        room: &str,
        publication: Option<Uuid>,
    ) -> Result<Vec<PeerConnectionMetrics>> {
        self.collect_connection_metrics(Some(room), publication).await
    }

    async fn local_diagnostics(&self) -> Result<serde_json::Value> {
        #[cfg(feature = "capture")]
        let external: HashMap<_, _> = self.local_producers.values().filter_map(|prepared| {
            let LocalProducer::External(producer) = &prepared.producer else { return None };
            if producer.is_stopped() { return None; }
            let (pair, instance) = producer.diagnostic_transport?;
            Some((pair, (instance, prepared.scope.publication_id, producer)))
        }).collect();
        let requested = self.pairs.iter().map(|(id, pair)| (*id, pair.pc.instance));
        #[cfg(feature = "capture")]
        let requested = requested.chain(external.iter().map(|(id, (instance, _, _))| (*id, *instance)));
        let mut connections = Vec::new();
        #[cfg(feature = "capture")]
        let mut external_inputs = Vec::new();
        #[cfg(not(feature = "capture"))]
        let external_inputs = Vec::<serde_json::Value>::new();
        for (id, measured, path) in self.transport.diagnostic_metrics(requested.collect()).await? {
            let Some(pair) = self.pairs.get(&id) else {
                #[cfg(feature = "capture")]
                if let Some((_, publication, producer)) = external.get(&id) {
                    for stream in measured.streams.into_iter().filter(|stream| !stream.outgoing) {
                        let Some(source) = producer.source_id(stream.media) else { continue };
                        let mut row = serde_json::to_value(stream.counters)?;
                        row["connectionId"] = serde_json::to_value(measured.connection_id)?;
                        row["publicationId"] = serde_json::to_value(publication)?;
                        row["sourceId"] = serde_json::to_value(source)?;
                        row["media"] = if stream.media == MediaKind::Video { "video" } else { "audio" }.into();
                        external_inputs.push(row);
                    }
                }
                continue;
            };
            let mut connection = serde_json::to_value(pair.project_metrics(measured, |id| self.publications.contains_key(&id)))?;
            connection["preparation"] = serde_json::to_value(self.preparation_state(pair))?;
            connection["selectedPath"] = match path {
                Some(path) => {
                    let endpoint = |address: std::net::SocketAddr, kind: str0m::CandidateKind| serde_json::json!({
                        "address":address.ip(), "port":address.port(), "family":if address.is_ipv4() {"ipv4"} else {"ipv6"},
                        "candidateType":kind.to_string()
                    });
                    serde_json::json!({"protocol":path.protocol.to_string(),
                        "local":endpoint(path.source, path.local_kind), "remote":endpoint(path.destination, path.remote_kind)})
                }
                None => {
                    connection["selectedPathUnavailableReason"] = "no_consented_nomination".into();
                    serde_json::Value::Null
                }
            };
            connections.push(connection);
        }
        let publications: Vec<_> = self.publications.values().map(diagnostic_publication).collect();
        let sources: Vec<_> = self.sources.values().map(|source| {
            let (origin, pair, flow) = match &source.origin {
                SourceOrigin::Incoming { pair, flow_id, .. } => ("incoming", Some(*pair), Some(*flow_id)),
                #[cfg(any(feature = "capture", test))]
                SourceOrigin::Local => ("local", None, None),
                #[cfg(any(feature = "capture", test))]
                SourceOrigin::Capture(_) => ("capture", None, None),
            };
            serde_json::json!({"sourceId":source.id, "publicationId":source.publication_id,
                "origin":origin, "pairId":pair, "flowId":flow,
                "format":crate::media::diagnostic_format(source.codec()),
                "encoderCandidates":source.encoder_candidates()})
        }).collect();
        let picture_eligibility = self.picture_diagnostics();
        let outputs: Vec<_> = self.pairs.values().flat_map(|pair| {
            pair.outputs.iter().map(|((flow, _), output)| (*flow, output))
                .chain(pair.picture.iter().map(|picture| (picture.flow, &picture.output)))
                .chain(pair.carrier_outputs())
                .map(move |(flow, output)| {
                    let mut row = serde_json::json!({
                        "pairId":pair.plan.id, "flowId":flow, "outputId":output.id, "sourceId":output.source
                    });
                    let limitations = output.diagnostic_encoder_limitations();
                    if !limitations.is_empty() {
                        row["encoderLimitations"] = limitations.into();
                    }
                    row
                })
        }).collect();
        Ok(serde_json::json!({"connections": connections, "externalInputs": external_inputs,
            "publications": publications, "sources": sources, "outputs": outputs,
            "pictureEligibility": picture_eligibility}))
    }

    async fn collect_connection_metrics(
        &self, room: Option<&str>, publication: Option<Uuid>,
    ) -> Result<Vec<PeerConnectionMetrics>> {
        let scoped = |id: Uuid| {
            self.publications.get(&id).is_some_and(|info| {
                room.is_none_or(|room| info.room_id == room)
                    && publication.is_none_or(|selected| {
                        selected == id || info.kind == piik_core::wire::Kind::Voice
                    })
            })
        };
        let mut requested = Vec::new();
        for (id, pair) in &self.pairs {
            let has_flow = pair
                .plan
                .incoming
                .iter()
                .chain(&pair.plan.outgoing)
                .any(|flow| scoped(flow.publication_id));
            if !has_flow && (publication.is_some() || room.is_some_and(|room| !pair.plan.rooms.iter().any(|id| id == room)))
            {
                continue;
            }
            requested.push((*id, pair.pc.instance));
        }
        let mut connections = Vec::new();
        for (id, measured) in self.transport.connection_metrics(requested).await? {
            let pair = &self.pairs[&id];
            connections.push(pair.project_metrics(measured, &scoped));
        }
        Ok(connections)
    }
    fn request_pending_keyframes(&self) {
        // Both an upstream PLI and an encoder refresh are best effort.
        #[cfg(feature = "capture")]
        for capture in self.local_producers.values() {
            let Some(owner) = capture.producer.capture() else { continue };
            if capture.selected && !owner.producer.control.is_stopped() {
                owner.producer.request_pending_keyframes();
            }
        }
        for source in self.sources.values() {
            let mut requested: Vec<crate::media::video::WeakVideo> = Vec::new();
            if matches!(source.origin, SourceOrigin::Incoming { .. }) {
                let mut refresh = |video: &crate::media::video::Video| {
                    if !requested.iter().any(|feed| feed.points_to(video)) && video.request_pending_keyframe() {
                        requested.push(video.downgrade());
                    }
                };
                if let Some(layers) = &source.layers {
                    for (_, video) in layers.snapshot() {
                        if let Some(video) = video {
                            refresh(&video);
                        }
                    }
                } else if let Some(video) = source.video() {
                    refresh(video);
                }
            }
            // External inputs can also own a decoder, even though they are local publications.
            #[cfg(all(feature = "capture", any(windows, target_os = "linux", target_os = "macos")))]
            if let Some(producer) = self.derived.get(&source.id) {
                producer.refresh(requested);
            }
        }
    }
    async fn send_input(&mut self, outgoing: input::Outgoing) {
        let mut pending = std::collections::VecDeque::from([outgoing]);
        while let Some(outgoing) = pending.pop_front() {
            let Some(pair) = self
                .pairs
                .get(&outgoing.pair)
                .filter(|p| p.plan.peer_id == outgoing.peer && p.connected())
            else {
                continue;
            };
            let Some((token, _, _)) = &pair.input else {
                continue;
            };
            let token = *token;
            let senders = pair.data.senders();
            if senders.current(Lane::Input, token, true)
                && senders.input.try_send(outgoing.message).is_err()
            {
                pending.extend(self.close_input(outgoing.pair, token, true).await);
            }
        }
    }

    async fn close_input(&mut self, id: Uuid, token: Uuid, was_open: bool) -> Vec<input::Outgoing> {
        let Some(pair) = self.pairs.get_mut(&id) else {
            return vec![];
        };
        if !pair
            .input
            .as_ref()
            .is_some_and(|(current, _, _)| *current == token)
        {
            return vec![];
        }
        let messages = self.inputs.disconnected(id).unwrap_or_default();
        Self::retire_input_lane(pair).await;
        // An input lane that never opened waits for the next route update.
        if was_open {
            self.reopen_input(id).await;
        }
        messages
    }

    async fn retire_input_lane(pair: &mut Pair) {
        pair.data.unbind(Lane::Input);
        if let Some((_, channel, task)) = pair.input.take() {
            task.abort();
            let _ = task.await;
            let _ = channel.close().await;
        }
    }

    async fn disconnect_input(&mut self, id: Uuid) {
        let Some(messages) = self.inputs.disconnected(id) else { return };
        if let Some(pair) = self.pairs.get_mut(&id) {
            // The viewer may have missed this ICE state. Closing the physical
            // lane retires their endpoint even though the media pair survives.
            Self::retire_input_lane(pair).await;
        }
        for message in messages {
            self.send_input(message).await;
        }
    }

    async fn reopen_input(&mut self, id: Uuid) {
        let pair = &self.pairs[&id];
        let screen_selected = pair
            .plan
            .incoming
            .iter()
            .chain(&pair.plan.outgoing)
            .any(|flow| {
                flow.selected
                    && self
                        .publications
                        .get(&flow.publication_id)
                        .is_some_and(|p| p.kind == piik_core::wire::Kind::Screen)
            });
        if pair.connected() && screen_selected {
            if let Err(error) = self.ensure_input(id).await {
                log::warn!("Native input channel could not reopen: {error}");
            }
        }
    }

    async fn output_failed(&mut self, pair: Uuid, key: TrackKey, source: Uuid, output: Uuid) {
        self.retire_output(pair, key, source, output, false).await;
    }

    async fn retire_output(&mut self, pair: Uuid, key: TrackKey, source: Uuid, output: Uuid, incompatible: bool) {
        let Some(p) = self.pairs.get_mut(&pair) else {
            return;
        };
        if let Some(index) = p.carriers.outputs.iter().position(|supply|
            key.1 == MediaKind::Video && supply.flow == key.0
                && supply.output.source == source && supply.output.id == output)
        {
            let supply = p.carriers.outputs.swap_remove(index);
            #[cfg(feature = "capture")]
            if picture::live_capture(&self.local_producers, source)
                .is_some_and(|current| supply.matches_source(&current))
            {
                if let Some(floor) = p.outputs.get_mut(&key).filter(|floor| supply.belongs_to(floor)) {
                    floor.reject_carrier(&supply.floor, supply.family);
                }
            }
            supply.output.close(&p.pc).await;
            return;
        }
        if p.outputs.get(&key).is_some_and(|current|
            current.source == source && current.id == output && current.carrier_picture.is_some())
        {
            let old = p.outputs.remove(&key).unwrap();
            old.close(&p.pc).await;
            self.refresh_outputs().await;
            return;
        }
        let is_picture = p.picture.as_ref().is_some_and(|trial| {
            trial.output.id == output && trial.flow == key.0 && trial.output.source == source
        });
        if !is_picture && !p
            .outputs
            .get(&key)
            .is_some_and(|current| current.source == source && current.id == output)
        {
            return;
        }
        log::info!(target: "piik.rtc", "{}", serde_json::json!({
            "event": "failed_output_retired", "pairId": pair, "flowId": key.0,
            "sourceId": source, "output": output, "trial": is_picture
        }));
        if is_picture {
            let trial = p.picture.take().unwrap();
            p.reject_carrier_picture(&trial);
            trial.output.close(&p.pc).await;
            return;
        }
        let binding = p
            .plan
            .outgoing
            .iter()
            .find(|flow| flow.id == key.0)
            .copied();
        p.outputs.remove(&key).unwrap().close(&p.pc).await;
        let Some(flow) = binding else { return };
        let Some(publication) = self.publications.get(&flow.publication_id) else { return };
        let report = if let Some(codec) = strict_video(&flow, publication, key.1) {
            let Some(current) = self.sources.get(&source).filter(|s| s.matches(&flow, key.1)) else { return };
            Some(rejected_video(codec, incompatible.then(|| current.codec())))
        } else {
            FlowFailure::affects(&flow, publication, key.1).then_some(FlowState::Failed)
        };
        p.rejected_outputs.insert(key, RejectedOutput {
            source,
            report: report.map(|state| FlowFailure::new(&flow, publication, state)),
        });
        if report == Some(FlowState::Failed) {
            self.fail_flow(pair, key.0).await;
        } else if let Some(state) = report {
            self.send(Command::FlowState { pair_id: pair, flow_id: flow.id, state }).await;
        }
    }

    async fn fail_flow(&mut self, pair: Uuid, flow: Uuid) {
        let p = self.pairs.get_mut(&pair).unwrap();
        if p.plan
            .outgoing
            .iter()
            .any(|binding| binding.id == flow && !binding.selected)
        {
            let keys: Vec<_> = p
                .outputs
                .keys()
                .filter(|key| key.0 == flow)
                .copied()
                .collect();
            for key in keys {
                let output = p.outputs.remove(&key).unwrap();
                p.rejected_outputs.insert(key, RejectedOutput { source: output.source, report: None });
                output.close(&p.pc).await;
            }
        }
        let strict = p.plan.outgoing.iter().find(|binding| binding.id == flow)
            .and_then(|binding| strict_video(binding, self.publications.get(&binding.publication_id)?, MediaKind::Video));
        self.send(Command::FlowState {
            flow_id: flow,
            pair_id: pair,
            state: if strict.is_some() { FlowState::VideoUnavailable } else { FlowState::Failed },
        })
        .await;
    }

    #[cfg(feature = "capture")]
    fn check_local_preparation(&self, scope: &CaptureScope, replaces: Option<Uuid>) -> Result<()> {
        let publication = scope.publication_id;
        let existing = self
            .local_producers
            .iter()
            .find(|(_, c)| {
                c.scope.publication_id == publication && c.selected && !c.producer.is_stopped()
            })
            .map(|(id, _)| *id);
        anyhow::ensure!(existing == replaces, "capture_not_owned");
        anyhow::ensure!(
            !self
                .local_producers
                .values()
                .any(|c| c.scope.publication_id == publication
                    && (!c.selected
                        || c.producer
                            .capture()
                            .is_some_and(|c| c.pending_audio.is_some()))
                    && !c.producer.is_stopped()),
            "capture_pending"
        );
        Ok(())
    }

    #[cfg(feature = "capture")]
    async fn prepare_capture(
        &mut self,
        scope: CaptureScope,
        replaces: Option<Uuid>,
        options: CaptureOptions,
    ) -> Result<CaptureLease> {
        let publication = scope.publication_id;
        self.cancelled_audio().await;
        self.check_local_preparation(&scope, replaces)?;
        let CaptureOptions {
            target,
            settings,
            codec_mode: mode,
            encoding_execution: execution,
            audio,
            exclude_audio,
            audio_process,
            render_endpoint_id,
            show_capture_border,
            show_cursor,
        } = options;
        anyhow::ensure!(
            show_cursor.is_none() || crate::capture::capture_cursor_control(),
            "capture_cursor_control_unavailable"
        );
        let audio = crate::capture::AudioScope::from_request(
            &target, audio, exclude_audio, render_endpoint_id, audio_process,
        )?;
        if self
            .capture_audio
            .get(&publication)
            .is_some_and(|(_, audio)| audio.control.is_stopped())
        {
            self.retire_capture_audio(publication).await;
        }
        let audio_owner = if self.capture_audio.contains_key(&publication) {
            None
        } else {
            let audio = crate::media::local::AudioProducer::start(
                publication,
                self.ready_sources.clone(),
                self.events.clone(),
                self.relay.clone(),
            );
            let owner = CaptureAudio::new(scope.room_id.clone(), audio.control.clone());
            self.capture_audio
                .insert(publication, (scope.clone(), audio));
            Some(owner)
        };
        let mixer = self.capture_audio[&publication].1.control.clone();
        #[cfg(target_os = "windows")]
        if let Some(video) = self
            .local_producers
            .iter()
            .find(|(_, capture)| {
                let Some(details) = capture.producer.capture() else {
                    return false;
                };
                capture.scope.publication_id == publication
                    && capture.selected
                    && details.target.same_source(&target)
                    && details.show_capture_border == show_capture_border
                    && details.show_cursor == show_cursor
                    && details.producer.settings() == settings
                    && details.producer.control.encoding.borrow().is_some_and(|(_, current_mode, current)| {
                        current == execution && current_mode == mode
                    })
            })
            .map(|(id, _)| *id)
        {
            let capture = self
                .local_producers
                .get_mut(&video)
                .unwrap()
                .producer
                .capture_mut()
                .unwrap();
            let (control, ready, audio_error) = capture
                .producer
                .prepare_audio(target, audio, &mixer)
                .await?;
            let id = Uuid::new_v4();
            capture.pending_audio = Some((id, control.clone()));
            return Ok(CaptureLease {
                stage_system_audio: false,
                id,
                binding: None,
                session_id: self.session,
                scope,
                ready,
                encoding: capture.producer.control.encoding.subscribe(),
                required_audio: None,
                audio: audio_owner,
                audio_error,
                ended: None,
                remote: None,
                input_state: None,
                producer: video,
                control: None,
                system_audio: control,
                mixer,
            });
        }
        let audio_required = audio.required();
        if audio_required {
            mixer.stop_system().await?;
        }
        let (producer, ready, audio_error, required_audio) = crate::media::local::Producer::start(
            publication,
            target.clone(),
            settings,
            mode,
            execution,
            mixer.clone(),
            audio,
            show_capture_border,
            show_cursor,
            self.ready_sources.clone(),
            self.events.clone(),
            self.cancel.clone(),
            self.bandwidth_changed.clone(),
        )
        .await?;
        let id = producer.video;
        let (ended, completion) = oneshot::channel();
        let (binding, updates) = watch::channel(None);
        let stage_system_audio = replaces.is_none()
            && self.publications.get(&publication).is_some_and(|current| {
                current.session_id != self.session && current.kind == Kind::Screen
            });
        let lease = CaptureLease {
            stage_system_audio,
            id,
            binding: Some(updates),
            session_id: self.session,
            scope: scope.clone(),
            ready,
            encoding: producer.control.encoding.subscribe(),
            required_audio: audio_required.then_some(required_audio),
            audio: audio_owner,
            audio_error,
            ended: Some(completion),
            remote: None,
            input_state: None,
            control: Some(producer.control.clone()),
            system_audio: producer.system_audio().clone(),
            mixer,
            producer: id,
        };
        self.local_producers.insert(
            id,
            PreparedSource {
                scope,
                producer: LocalProducer::Capture(CaptureProducer {
                    lifetime: CaptureLifetime::NetworkSession,
                    binding,
                    target,
                    #[cfg(target_os = "windows")]
                    show_capture_border,
                    show_cursor,
                    producer,
                    pending_audio: None,
                    stage_system_audio,
                }),
                selected: false,
                prepared: Vec::new(),
                ended,
            },
        );
        Ok(lease)
    }

    fn capture_current(&self, id: Uuid, selected: bool) -> bool {
        #[cfg(feature = "capture")]
        return self.local_producers.iter().any(|(video, c)| {
            !c.producer.is_stopped()
                && ((*video == id && c.selected == selected)
                    || (!selected
                        && c.producer
                            .capture()
                            .and_then(|c| c.pending_audio.as_ref())
                            .is_some_and(|(pending, control)| {
                                *pending == id && !control.is_stopped()
                            })))
        });
        #[cfg(not(feature = "capture"))]
        {
            let _ = (id, selected);
            false
        }
    }

    async fn commit_capture(&mut self, id: Uuid, lifetime: CaptureLifetime, control_off: bool) -> Result<CaptureInput> {
        #[cfg(not(feature = "capture"))]
        {
            let _ = (id, lifetime, control_off);
            anyhow::bail!("capture_unavailable");
        }
        #[cfg(feature = "capture")]
        {
            anyhow::ensure!(self.capture_current(id, false), "capture_unavailable");
            if let Some(video) = self
                .local_producers
                .iter()
                .find(|(_, capture)| {
                    capture
                        .producer
                        .capture()
                        .and_then(|c| c.pending_audio.as_ref())
                        .is_some_and(|(pending, _)| *pending == id)
                })
                .map(|(video, _)| *video)
            {
                let capture = self.local_producers.get_mut(&video).unwrap();
                let details = capture.producer.capture_mut().unwrap();
                let (_, audio) = self.capture_audio.get(&capture.scope.publication_id).context("capture_unavailable")?;
                let (_, input) = details.pending_audio.take().unwrap();
                audio.control.commit_system(&input).await?;
                details.producer.replace_system_audio(input);
                let prepared = std::mem::take(&mut capture.prepared);
                self.commit_prepared_sources(prepared).await;
                return Ok(CaptureInput {
                    source: None,
                    remote: None,
                    state: None,
                });
            }
            let capture = &self.local_producers[&id];
            if matches!(capture.producer, LocalProducer::External(_)) {
                anyhow::ensure!(capture.prepared.iter().any(|ready| ready.source.id == id
                    && matches!(&ready.media, InitialMedia::Video(frame, None) if frame.keyframe)),
                    "capture_unavailable");
            }
            let publication = capture.scope.publication_id;
            anyhow::ensure!(
                self.publications
                    .get(&publication)
                    .is_some_and(|p| p.session_id == self.session),
                "publication_not_owned"
            );
            let (source, input) = if let Some(details) = capture.producer.capture() {
                let target = details.target.clone();
                if !details.stage_system_audio {
                    let (_, audio) = self.capture_audio.get(&publication).context("capture_unavailable")?;
                    audio.control.commit_system(details.producer.system_audio()).await?;
                }
                let input = self
                    .inputs
                    .source(publication, id, target.clone(), control_off)
                    .unwrap_or_else(|error| {
                        log::warn!("Native input unavailable: {error}");
                        None
                    });
                (target.screen_source(), input)
            } else {
                anyhow::ensure!(lifetime == CaptureLifetime::NetworkSession, "capture_unavailable");
                self.inputs.end_source(publication);
                (
                    piik_core::wire::ScreenSource {
                        name: Some("OBS".into()),
                        ..Default::default()
                    },
                    None,
                )
            };
            for (old, capture) in &mut self.local_producers {
                if *old != id && capture.scope.publication_id == publication && capture.selected {
                    capture.selected = false;
                    capture.producer.stop();
                    capture.producer.stop_system_audio();
                    self.sources
                        .retain(|source, value| !capture.producer.owns(*source, value.kind));
                }
            }
            self.relay.retain(&self.sources.keys().copied().collect());
            let capture = self.local_producers.get_mut(&id).unwrap();
            capture.selected = true;
            if let Some(video) = capture.producer.capture_mut() {
                video.lifetime = lifetime;
            }
            let external = capture.producer.capture().is_none();
            let prepared = std::mem::take(&mut capture.prepared);
            // The new source is selected before waiting for the predecessor's cleanup.
            if external && self.capture_audio.contains_key(&publication) {
                self.remove_capture_audio(publication).await;
            }
            self.commit_prepared_sources(prepared).await;
            Ok(match input {
                Some((remote, state)) => CaptureInput {
                    source: Some(source),
                    remote: Some(remote),
                    state: Some(state),
                },
                None => CaptureInput {
                    source: Some(source),
                    remote: None,
                    state: None,
                },
            })
        }
    }

    #[cfg(feature = "capture")]
    async fn capture_ended(&mut self, publication: Uuid, source_id: Uuid) {
        let Some(capture) = self.local_producers.get_mut(&source_id) else {
            return;
        };
        if capture.selected {
            self.inputs.end_source(publication);
        }
        let error = capture.producer.close().await;
        let capture = self.local_producers.remove(&source_id).unwrap();
        let _ = capture.ended.send(error.clone().map_or(Ok(()), Err));
        self.sources
            .retain(|id, source| !capture.producer.owns(*id, source.kind));
        self.relay.retain(&self.sources.keys().copied().collect());
        self.refresh_outputs().await;
        // Android can stop the incumbent when a new projection is authorized.
        // Its prepared replacement still owns the publication until commit/cancel.
        if self
            .local_producers
            .values()
            .any(|c| c.scope.publication_id == publication && !c.producer.is_stopped())
        {
            return;
        }
        let event = NativeEvent::CaptureEnded {
            publication_id: publication,
            error,
        };
        let mut cancelled = self.cancel.clone();
        tokio::select! { _ = cancelled.changed() => {}, _ = self.commands.send(event) => {} }
    }

    #[cfg(feature = "capture")]
    async fn capture_audio_ended(&mut self, publication: Uuid, source: Uuid) {
        for capture in self
            .local_producers
            .values_mut()
            .filter(|c| c.scope.publication_id == publication)
        {
            capture.prepared.retain(|ready| ready.source.id != source);
            if let LocalProducer::External(producer) = &mut capture.producer {
                producer.retire_audio(source);
            }
        }
        self.sources.remove(&source);
        self.relay.remove(source);
        self.refresh_outputs().await
    }

    #[cfg(feature = "capture")]
    async fn capture_audio_stopped(
        &mut self,
        publication: Uuid,
        owner: watch::Receiver<bool>,
    ) {
        if !self
            .capture_audio
            .get(&publication)
            .is_some_and(|(_, audio)| audio.control.same(&owner))
        {
            return;
        }
        self.retire_capture_audio(publication).await;
        if !self
            .local_producers
            .values()
            .any(|c| c.scope.publication_id == publication && !c.producer.is_stopped())
        {
            let mut cancelled = self.cancel.clone();
            tokio::select! {
                _ = cancelled.changed() => {},
                _ = self.commands.send(NativeEvent::CaptureEnded { publication_id: publication, error: None }) => {},
            }
        }
    }

    #[cfg(feature = "capture")]
    async fn retire_capture_audio(&mut self, publication: Uuid) {
        self.remove_capture_audio(publication).await;
        self.refresh_outputs().await;
    }

    #[cfg(feature = "capture")]
    async fn remove_capture_audio(&mut self, publication: Uuid) {
        let (_, audio) = self.capture_audio.get_mut(&publication).unwrap();
        let state = audio.control.source.clone();
        let source = *state.borrow();
        audio.close().await;
        self.capture_audio.remove(&publication);
        // Joining settles a first/final source report already in flight.
        for source in source.into_iter().chain(*state.borrow()) {
            self.sources.remove(&source);
            self.relay.remove(source);
        }
    }

    #[cfg(feature = "capture")]
    async fn cancelled_audio(&mut self) {
        for capture in self.local_producers.values_mut() {
            let Some(capture) = capture.producer.capture_mut() else {
                continue;
            };
            if capture
                .pending_audio
                .as_ref()
                .is_some_and(|(_, control)| control.is_stopped())
            {
                capture.pending_audio = None;
            }
        }
    }

    async fn send(&self, command: Command) {
        if let Some(slot) = self.command_slot().await {
            slot.send(NativeEvent::Command(command));
        }
    }
    async fn command_slot(&self) -> Option<mpsc::Permit<'_, NativeEvent>> {
        let mut cancel = self.cancel.clone();
        if *cancel.borrow() { return None; }
        tokio::select! {
            biased;
            _ = cancel.changed() => None,
            slot = self.commands.reserve() => slot.ok(),
        }
    }
    async fn update(
        &mut self,
        plans: Vec<PairInfo>,
        publications: Vec<PublicationInfo>,
        files: Vec<FilePlan>,
        watch_bytes: Vec<piik_core::wire::WatchBytePlan>,
    ) {
        self.inputs.reconcile();
        self.bytes.update(files, watch_bytes, &plans).await;
        #[cfg(feature = "capture")]
        let withdrawn: HashSet<_> = self
            .publications
            .values()
            .filter(|p| {
                p.session_id == self.session
                    && !publications
                        .iter()
                        .any(|next| next.id == p.id && next.session_id == self.session)
            })
            .map(|p| p.id)
            .collect();
        #[cfg(feature = "capture")]
        for info in &publications {
            if self.publications.get(&info.id).is_some_and(|old| old.video_settings != info.video_settings) {
                for pair in self.pairs.values_mut() {
                    for flow in pair.plan.outgoing.iter().filter(|f| f.publication_id == info.id) {
                        if let Some(output) = pair.outputs.get_mut(&(flow.id, MediaKind::Video)) {
                            output.trial_attempt = None;
                        }
                    }
                }
            }
        }
        self.publications = publications.into_iter().map(|p| (p.id, p)).collect();
        // Signaling loss clears the authority snapshot, but the applied outputs keep their roles.
        if let Some(snapshot) = self.snapshot.borrow().as_ref() {
            self.local_media.clone_from(&snapshot.linked_outputs.local_media);
        }
        let needed: HashSet<_> = plans
            .iter()
            .flat_map(|plan| plan.incoming.iter().map(|flow| flow.id))
            .collect();
        self.sources.retain(|_, source| {
            self.publications.contains_key(&source.publication_id)
                && match source.origin {
                    SourceOrigin::Incoming { flow_id, .. } => needed.contains(&flow_id),
                    #[cfg(any(feature = "capture", test))]
                    SourceOrigin::Local | SourceOrigin::Capture(_) => {
                        self.publications[&source.publication_id].session_id == self.session
                    }
                }
        });
        #[cfg(feature = "capture")]
        for (publication, (scope, audio)) in &self.capture_audio {
            if withdrawn.contains(publication)
                || self
                    .snapshot
                    .borrow()
                    .as_ref()
                    .is_none_or(|state| !scope.is_current(state))
            {
                audio.control.stop();
            }
        }
        #[cfg(feature = "capture")]
        for capture in self.local_producers.values() {
            let authority = self.snapshot.borrow();
            let admitted = authority
                .as_ref()
                .is_some_and(|state| capture.scope.is_current(state));
            if !admitted
                || (capture.selected
                    && !self
                        .publications
                        .get(&capture.scope.publication_id)
                        .is_some_and(|p| p.session_id == self.session))
            {
                capture.producer.retire();
            }
        }
        self.relay.retain(&self.sources.keys().copied().collect());
        let retained: HashSet<_> = plans.iter().map(|p| p.id).collect();
        self.admitted.retain(|id| retained.contains(id));
        let removed: Vec<_> = self
            .pairs
            .keys()
            .filter(|id| !retained.contains(id))
            .copied()
            .collect();
        for id in removed {
            self.retire_pair(id, RetirementReason::ProjectionRemoved).await;
        }
        for plan in plans {
            let id = plan.id;
            // One acquisition per admitted lease, including failure before a
            // runtime exists. Only authority withdrawal permits another lease.
            if !self.admitted.insert(id)
                && !self.pairs.contains_key(&id)
            {
                continue;
            }
            let result = async {
                let previous_grant = self.pairs.get(&id).and_then(|pair| pair.plan.udp_preparation);
                if !self.pairs.contains_key(&id) {
                    self.create_pair(&plan).await?;
                }
                let mut refusal = None;
                if previous_grant != plan.udp_preparation {
                    // Keep initial ICE candidate work continuous across a direct grant replacement.
                    let candidate_source = plan.udp_preparation.and_then(|_| self.pairs[&id].pc.candidate_source());
                    self.close_preparation(id, PreparationStop::GrantChanged).await;
                    let pair = self.pairs.get_mut(&id).unwrap();
                    let direct = pair.pc.selected_direct().await.unwrap_or(false);
                    pair.preparation_result = pair.preparation_result.filter(|state| direct && *state == PreparationState::Selected);
                    if let Some(grant) = plan.udp_preparation {
                        let urls = self.ice.iter().flat_map(|server| server.urls.iter().map(String::as_str));
                        if let (false, Some(servers)) = (direct, piik_core::udp::stun_servers(urls)) {
                            self.preparings.insert(id, preparation::Pending::start(
                                self.session, &plan, grant, &pair.pc, servers, self.commands.clone(), self.in_turn.clone(),
                            ));
                        } else {
                            // A responder can wait for Begin without ever sending a signal of its own.
                            let exchange = preparation::Exchange { pair: id, grant: grant.0, connection_id: pair.pc.instance };
                            exchange.stopped(if direct { PreparationStop::DirectSelected } else { PreparationStop::InsufficientStunServers });
                            refusal = Some(exchange.command(UdpSignal::Unavailable {}));
                        }
                    }
                    drop(candidate_source);
                }
                self.apply_pair(plan).await?;
                if let Some(command) = refusal {
                    self.send(command).await;
                }
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if let Err(error) = result {
                log::warn!("Native pair update failed: {error}");
                crate::diagnostics::rtc_pair_setup_failed(id);
                // Later pairs still have the old publication set. Refresh once after all plans are installed.
                self.retire_pair(id, RetirementReason::SetupFailed).await;
                self.send(Command::LinkState { pair_id: id, state: LinkState::Failed }).await;
            }
        }
        self.refresh_outputs().await;
        for id in self.pairs.keys().copied().collect::<Vec<_>>() {
            self.report_room_data_ready(id).await;
        }
    }
    async fn withdraw_forwarding(
        &mut self, plans: Vec<PairInfo>, files: Vec<FilePlan>, watches: Vec<piik_core::wire::WatchBytePlan>,
    ) {
        let outgoing: HashSet<_> = plans.iter().flat_map(|plan| plan.outgoing.iter().map(|flow| flow.id)).collect();
        for pair in self.pairs.values_mut() {
            pair.record_withdrawn_streams(|flow, send| send && !outgoing.contains(&flow.id)).await;
            pair.plan.outgoing.retain(|flow| outgoing.contains(&flow.id));
        }
        self.bytes.update(files, watches, &plans).await;
        self.refresh_outputs().await;
    }

    async fn create_pair(&mut self, plan: &PairInfo) -> Result<()> {
        let overflow = Arc::new(AtomicBool::new(false));
        let state = Arc::new(AtomicU8::new(PeerState::New as u8));
        let reports = OutputStreams::default();
        let (demand, requested) = watch::channel(BandwidthDemand {
            presentation: false,
            minimum_bps: 0,
            desired: Bitrate::ZERO,
        });
        let (pc, bandwidth) = Box::pin(self.transport.add(
            plan.id,
            plan.udp_preparation,
            self.events.clone(),
            overflow.clone(),
            state.clone(),
            requested,
            self.bandwidth_changed.clone(),
            &self.ice,
        ))
        .await?;
        let data = DataLink::new(plan.id, self.events.clone());
        self.pairs.insert(
            plan.id,
            Pair {
                preparation_result: None,
                polite: self.session > plan.peer_id,
                plan: plan.clone(),
                pc,
                mapping: None,
                pending_offer: None,
                stable_outputs: None,
                answer: None,
                ignore_offer: false,
                candidates: vec![],
                remote: HashMap::new(),
                floors: Default::default(),
                latest: HashMap::new(),
                ended_inputs: HashMap::new(),
                outputs: HashMap::new(),
                picture: None,
                carriers: Default::default(),
                rejected_outputs: HashMap::new(),
                reports,
                bandwidth,
                demand,
                tasks: HashMap::new(),
                dc: None,
                bulk: None,
                bulk_reopen_pending: false,
                input: None,
                data,
                state,
                room_data_failed: false,
                reported: HashSet::new(),
                overflow,
            },
        );
        self.bytes
            .attach(plan.peer_id, self.pairs[&plan.id].data.senders())
            .await;
        Ok(())
    }
    async fn apply_pair(&mut self, plan: PairInfo) -> Result<()> {
        let id = plan.id;
        let p = self.pairs.get_mut(&id).unwrap();
        if plan.rooms.iter().any(|r| !p.plan.rooms.contains(r)) {
            p.room_data_failed = false;
        }
        let retired_room_data = !p.plan.rooms.is_empty() && plan.rooms.is_empty();
        p.reported.retain(|r| plan.rooms.contains(r));
        if p.plan.can_receive_large_h264 != plan.can_receive_large_h264 {
            for output in p.outputs.values()
                .chain(p.picture.iter().map(|trial| &trial.output))
                .chain(p.carriers.outputs.iter().map(|supply| &supply.output))
            {
                output.set_large_h264_capability(plan.can_receive_large_h264);
            }
        }
        p.record_withdrawn_streams(|flow, send| {
            let retained = if send { &plan.outgoing } else { &plan.incoming };
            !retained.iter().any(|binding| binding.id == flow.id)
        }).await;
        p.plan = plan;
        p.ended_inputs.retain(|key, end| {
            p.remote.get(&end.stream) == Some(&key.0) && p.plan.incoming.iter().any(|flow| {
                flow.id == key.0 && self.publications.get(&flow.publication_id)
                    .is_some_and(|info| end.failure.current(flow, info, key.1))
            })
        });
        p.latest.retain(|(flow_id, _), _| {
            p.plan.incoming.iter().any(|flow| {
                flow.id == *flow_id && self.publications.contains_key(&flow.publication_id)
            })
        });
        let keep: HashSet<_> = p
            .latest
            .values()
            .copied()
            .chain(p.carriers.receiving.values().filter_map(|input| input.reader))
            .chain(self.sources.values().filter_map(|s| match s.origin {
                SourceOrigin::Incoming { pair, reader, .. } if pair == id => Some(reader),
                _ => None,
            }))
            .collect();
        let retired: Vec<_> = p
            .tasks
            .iter()
            .filter(|(id, _)| !keep.contains(id))
            .map(|(id, _)| *id)
            .collect();
        for id in retired {
            let task = p.tasks.remove(&id).unwrap();
            task.task.abort();
            let _ = task.task.await;
        }
        if !p.plan.rooms.is_empty() && self.bytes.stopped() {
            self.fail_room_data(id).await;
            return self.ensure_input(id).await;
        }
        if retired_room_data {
            p.close_room_lanes().await;
            p.data.unbind(Lane::Control);
            p.data.unbind(Lane::Bulk);
        } else if !p.plan.rooms.is_empty() && !p.polite && !p.room_data_failed && p.dc.is_none() {
            let dc = p.pc.create_channel("piik-room").await?;
            self.install_dc(id, dc).await?;
        }
        self.ensure_bulk(id).await?;
        self.ensure_input(id).await
    }

    async fn reopen_bulk(&mut self, id: Uuid) {
        let p = &self.pairs[&id];
        if p.bulk_reopen_pending && p.connected() && p.data.control_open() {
            if let Err(error) = self.ensure_bulk(id).await {
                log::warn!("Native bulk channel could not reopen: {error}");
            }
        }
    }

    async fn ensure_bulk(&mut self, id: Uuid) -> Result<()> {
        let p = self.pairs.get_mut(&id).expect("installed pair");
        p.bulk_reopen_pending = false;
        if !p.plan.rooms.is_empty() && !p.polite && !p.room_data_failed && p.bulk.is_none() {
            let dc = p.pc.create_channel("piik-file").await?;
            self.install_dc(id, dc).await?;
        }
        Ok(())
    }

    async fn ensure_input(&mut self, id: Uuid) -> Result<()> {
        let p = &self.pairs[&id];
        if !p.polite && p.input.is_none() {
            let dc = p.pc.create_channel("piik-input").await?;
            self.install_dc(id, dc).await?;
        }
        Ok(())
    }

    async fn retire_obsolete_preparations(&mut self) {
        let mut check = Vec::new();
        let mut unavailable = Vec::new();
        for (&id, pending) in &self.preparings {
            if pending.source_unavailable() {
                unavailable.push(id);
            } else if self.pairs.get(&id).is_some_and(|pair| pair.pc.instance == pending.exchange.connection_id) {
                check.push((id, pending.exchange.connection_id));
            }
        }
        // A refusal can precede the ordinary path or a later ICE nomination.
        check.extend(self.pairs.iter().filter_map(|(&id, pair)| {
            (pair.preparation_result == Some(PreparationState::Unsuccessful)
                && !self.preparings.contains_key(&id)).then_some((id, pair.pc.instance))
        }));
        // Release known failures before awaiting the pump. Release the entire
        // batch before a full signaling queue can hold up a sibling's turn.
        let mut notices = Vec::new();
        let mut changed = false;
        for id in unavailable {
            notices.extend(self.close_preparation(id, PreparationStop::SourceUnavailable).await);
            changed = true;
        }
        if let Ok(direct) = self.transport.direct_paths(check).await {
            for id in direct {
                if self.preparings.contains_key(&id) {
                    notices.extend(self.close_preparation(id, PreparationStop::DirectSelected).await);
                } else if let Some(pair) = self.pairs.get_mut(&id) {
                    pair.preparation_result = None;
                }
                changed = true;
            }
        }
        if changed { self.publish_preparation(); }
        for notice in notices { self.send(notice.command(UdpSignal::Unavailable {})).await; }
    }

    async fn stop_preparation(&mut self, id: Uuid, reason: PreparationStop) {
        if let Some(notice) = self.close_preparation(id, reason).await {
            self.send(notice.command(UdpSignal::Unavailable {})).await;
        }
    }

    /// A peer already stopping its preparation needs no reply.
    async fn close_preparation(&mut self, id: Uuid, reason: PreparationStop) -> Option<preparation::Exchange> {
        let pending = self.preparings.remove(&id)?;
        let exchange = pending.exchange;
        let outcome = pending.close(reason).await;
        if let Some(pair) = self.pairs.get_mut(&id).filter(|pair| pair.pc.instance == exchange.connection_id) {
            pair.preparation_result = preparation_result(outcome);
        }
        (!matches!(outcome, PreparationOutcome::PeerRefused)).then_some(exchange)
    }

    async fn resumed(&mut self) {
        // Resume can win the select before the snapshot notification.
        self.inputs.signaling_lost();
        self.transport.cancel_resume_observations().await;
        self.resuming_pairs = self.pairs.iter().map(|(&id, pair)| (id, pair.pc.instance)).collect();
        for command in self.inputs.current_presence() { self.send(command).await; }
    }

    async fn prepared(
        &mut self,
        mut pending: preparation::Pending,
        result: std::result::Result<Result<preparation::Prepared>, tokio::task::JoinError>,
    ) {
        let id = pending.exchange.pair;
        let refused = matches!(pending.outcome, PreparationOutcome::PeerRefused);
        let mut prepared = pending.joined(result);
        let Some(pair) = self.pairs.get_mut(&id).filter(|pair| {
            pair.pc.instance == pending.exchange.connection_id && pair.plan.udp_preparation.is_some_and(|grant| grant.0 == pending.exchange.grant)
        }) else {
            return;
        };
        if refused {
            pair.preparation_result = preparation_result(PreparationOutcome::PeerRefused);
            return;
        }
        // Completion removes the task from the periodic source check before adoption.
        if prepared.is_some() && pending.source_unavailable() {
            pending.exchange.stopped(PreparationStop::SourceUnavailable);
            pending.outcome = PreparationOutcome::Failed;
            prepared = None;
        }
        let notify = prepared.is_none();
        if let Some(prepared) = prepared {
            pending.outcome = match pair.pc.adopt(prepared).await {
                Ok(true) => PreparationOutcome::Succeeded,
                Ok(false) => PreparationOutcome::Superseded,
                Err(error) => {
                    log::warn!(target: "piik.rtc", "{}", serde_json::json!({"event":"preparation_failed",
                        "pairId":id,"connectionId":pending.exchange.connection_id,"grantId":pending.exchange.grant,"phase":"adoption","error":format!("{error:#}")}));
                    PreparationOutcome::CommitFailed
                },
            };
        }
        pair.preparation_result = preparation_result(pending.outcome);
        if notify {
            pending.candidate_source.take();
            self.send(pending.exchange.command(UdpSignal::Unavailable {})).await;
        }
    }

    fn local_signal(p: &Pair, exchange: Uuid, description: Description) -> Signal {
        Signal {
            picture: if description.kind == "offer" {p.picture.as_ref().map(|trial|trial.binding(exchange))} else {None},
            udp: None,
            description: Some(description),
            candidate: None,
            tracks: Some(p.declared_tracks()),
            resync: None,
            exchange_id: Some(exchange),
        }
    }
    async fn send_signal(&self, id: Uuid, mut payload: Signal) {
        // SDP/exchange are immutable protocol state. Flow bindings are a
        // projection of today's leases, so a replay can only remove old mappings.
        if let Some(mapping)=&payload.picture {
            if !self.pairs.get(&id).and_then(|p|p.picture.as_ref()).is_some_and(|trial|
              trial.flow==mapping.flow_id && trial.output.stream==mapping.stream_id && trial.exchange==Some(mapping.exchange_id)) {
                payload.picture=None;
            }
        }
        if let (Some(pair), Some(tracks)) = (self.pairs.get(&id), payload.tracks.as_mut()) {
            let declared = pair.declared_tracks();
            tracks.retain(|track| {
                pair.plan.outgoing.iter().any(|flow| flow.id == track.flow_id)
                    && declared.iter().any(|current| {
                        current.flow_id == track.flow_id
                            && current.stream_id == track.stream_id
                            && current.family == track.family
                    })
            });
        }
        self.send(Command::Signal {
            pair_id: id,
            payload,
        })
        .await;
    }
    async fn resync(&mut self) {
        for id in self.admitted.iter().copied() {
            let Some(pair) = self.pairs.get(&id) else {
                self.send(Command::LinkState { pair_id: id, state: LinkState::Failed }).await;
                continue;
            };
            let state = match pair.state.load(Ordering::Acquire) {
                state if state == PeerState::Connected as u8 => Some(LinkState::Connected),
                state if state == PeerState::Disconnected as u8 => Some(LinkState::Disconnected),
                _ => None,
            };
            if let Some(state) = state {
                self.send(Command::LinkState { pair_id: id, state }).await;
            }
            let failed = pair.room_data_failed || self.bytes.stopped();
            if failed || (pair.connected() && pair.data.control_open()) {
                for room_id in &pair.plan.rooms {
                    self.send(Command::RoomDataState {
                        room_id: room_id.clone(),
                        pair_id: id,
                        ready: !failed,
                    })
                    .await;
                }
            }
            self.send_signal(
                id,
                Signal {
                    picture: None,
                    udp: None,
                    description: None,
                    candidate: None,
                    tracks: None,
                    resync: Some(true),
                    exchange_id: None,
                },
            )
            .await;
            for flow in &pair.plan.incoming {
                if let Some(state) = pair.input_failure(flow.id) {
                    self.send(Command::FlowState { pair_id: id, flow_id: flow.id, state }).await;
                }
            }
            for flow in &pair.plan.outgoing {
                if let Some(state) = [MediaKind::Video, MediaKind::Audio].into_iter().find_map(|kind| {
                    pair.rejected_outputs.get(&(flow.id, kind))?.report.as_ref().map(|report| report.state)
                }) {
                    self.send(Command::FlowState { pair_id: id, flow_id: flow.id, state }).await;
                    continue;
                }
                if !self.external_screen_copy(flow) { continue; }
                let state = if self.limited_copies.reported(id, flow.id) { FlowState::Limited } else { FlowState::Clear };
                self.send(Command::FlowState { pair_id: id, flow_id: flow.id, state }).await;
            }
            self.replay_pending(id).await;
        }
        for source in self.sources.values() {
            let Some((pair_id, flow_id)) = self.incoming_source_flow(source) else {
                continue;
            };
            let pair = &self.pairs[&pair_id];
            // A trial's companion can fail while its primary reader is still live.
            if pair.connected() && pair.input_failure(flow_id).is_none()
                && self
                    .publications
                    .get(&source.publication_id)
                    .is_some_and(|p| establishes_flow(p.kind, source.kind))
            {
                self.send(Command::FlowState {
                    flow_id,
                    pair_id,
                    state: FlowState::Forwardable,
                })
                .await;
            }
        }
        let surviving = std::mem::take(&mut self.resuming_pairs).into_iter()
            .filter(|(id, instance)| self.pairs.get(id).is_some_and(|p| p.pc.instance == *instance))
            .collect();
        self.transport.observe_after_resume(surviving, &self.ice).await;
    }
    async fn replay_pending(&self, id: Uuid) {
        if let Some(offer) = self.pairs.get(&id).and_then(|pair| {
            pair.pending_offer
                .as_ref()
                .map(|offer| offer.signal.clone())
        }) {
            self.send_signal(id, offer).await;
        }
    }
    async fn offer(&mut self, id: Uuid) -> Result<()> {
        let Some(p) = self.pairs.get_mut(&id) else {
            return Ok(());
        };
        // Leave the request pending until the answer. Claim it before awaiting
        // the transport so an edit made during the offer schedules another turn.
        if p.pending_offer.is_some() || !p.pc.negotiation_needed.swap(false, Ordering::AcqRel) {
            return Ok(());
        }
        let Some(description) = p.pc.offer().await? else {
            return Ok(());
        };
        let outputs = p.output_ids();
        let exchange=Uuid::new_v4();
        if let Some(trial) = &mut p.picture {
            trial.begin_exchange(exchange);
        }
        let offer = Self::local_signal(p, exchange, description);
        p.pending_offer = Some(PendingOffer {
            signal: offer.clone(),
            outputs,
        });
        self.send_signal(id, offer).await;
        Ok(())
    }
    async fn signal(&mut self, id: Uuid, signal: Signal) -> Result<()> {
        if let Some(udp) = signal.udp {
            let Some(pair) = self.pairs.get(&id) else { return Ok(()) };
            let Some(grant) = pair.plan.udp_preparation.filter(|grant| Some(grant.0) == signal.exchange_id) else { return Ok(()) };
            if let Some(pending) = self.preparings.get_mut(&id) {
                if udp.unsupported() {
                    self.stop_preparation(id, PreparationStop::UnsupportedSignal).await;
                } else if pending.signal(udp).is_err() {
                    self.stop_preparation(id, PreparationStop::SignalQueueFull).await;
                }
            } else if matches!(udp, UdpSignal::Begin {} | UdpSignal::Offer { .. } | UdpSignal::Answer { .. } | UdpSignal::Ready {}) {
                // A late message gets the same reply without replacing the original stop reason.
                let exchange = preparation::Exchange { pair: id, grant: grant.0, connection_id: pair.pc.instance };
                self.send(exchange.command(UdpSignal::Unavailable {})).await;
            }
            return Ok(());
        }
        let Some(p) = self.pairs.get_mut(&id) else {
            return Ok(());
        };
        if signal.description.is_none() {
            if let Some(picture)=signal.picture.clone() {
                self.picture_receipt(id,picture).await;
                return Ok(());
            }
        }
        if signal.resync == Some(true) {
            self.replay_pending(id).await;
            return Ok(());
        }
        if let Some(description) = signal.description {
            let exchange = signal
                .exchange_id
                .ok_or_else(|| anyhow!("missing SDP exchange"))?;
            if description.kind == "answer"
                && p.pending_offer
                    .as_ref()
                    .and_then(|offer| offer.signal.exchange_id)
                    != Some(exchange)
            {
                return Ok(());
            }
            if description.kind == "offer"
                && p.answer
                    .as_ref()
                    .is_some_and(|answer| answer.exchange_id == Some(exchange))
            {
                let answer = p.answer.clone().unwrap();
                self.send_signal(id, answer).await;
                return Ok(());
            }
            let offer = description.kind == "offer";
            let collision = offer && p.pending_offer.is_some();
            p.ignore_offer = collision && !p.polite;
            if p.ignore_offer {
                return Ok(());
            }
            if collision {
                p.pc.rollback().await?;
                if let Some(trial)=p.picture.take(){
                    #[cfg(feature = "capture")]
                    p.clear_trial_attempt(&trial);
                    trial.output.close(&p.pc).await;
                }
                p.pending_offer = None;
                // The incoming offer replaces protocol state, not our desired
                // outputs. Existing MID direction changes need a fresh offer too.
                p.pc.negotiation_needed.store(true, Ordering::Release);
            }
            let admitted: Vec<_> = signal.tracks.unwrap_or_default().into_iter()
                .filter(|t| p.plan.incoming.iter().any(|flow| flow.id == t.flow_id))
                .collect();
            let transport::AcceptedMedia { answer, floors, supplies } = p
                .pc
                .accept_flows(
                    description.kind,
                    description.sdp.unwrap_or_default(),
                    admitted.iter().map(|track| {
                        let family = match (&track.family, track.carrier_family()) {
                            (None, _) => DeclaredFamily::Floor,
                            (Some(_), Some(family)) => DeclaredFamily::Carrier(family),
                            (Some(_), None) => DeclaredFamily::Unsupported,
                        };
                        (track.stream_id.clone(), (track.flow_id, family))
                    }).collect(),
                )
                .await?;
            p.floors = floors;
            p.remote = admitted.iter().filter(|track| track.family.is_none())
                .map(|track| (track.stream_id.clone(), track.flow_id)).collect();
            p.ended_inputs.retain(|key, end| p.remote.get(&end.stream) == Some(&key.0)
                && !p.floors.supersedes(*key, end.mid, &end.track));
            p.latest.retain(|key, reader| p.tasks.get(reader)
                .is_some_and(|reader| !p.floors.supersedes(*key, reader.mid, &reader.track)));
            let mut supplies: HashMap<_, _> = supplies.into_iter()
                .map(|supply| (supply.stream_id.clone(), supply)).collect();
            // A flow's declarations carry its publisher's encoding preference.
            p.carriers.supplies = admitted.into_iter()
                .filter_map(|track| supplies.remove(&track.stream_id)).collect();
            for c in p.candidates.drain(..) {
                let _ = p.pc.add_candidate(c).await;
            }
            #[cfg(feature = "capture")]
            let capture_source = |source| {
                let prepared = self.local_producers.get(&source)?;
                let capture = prepared.producer.capture()?;
                let current = capture.producer.source.borrow();
                current.as_ref().filter(|current| current.id == source).cloned()
            };
            #[cfg(not(feature = "capture"))]
            let capture_source = |_| None;
            let incompatible;
            if let Some(description) = answer {
                let answer = Self::local_signal(p, exchange, description);
                let confirmed = collision.then(|| p.stable_outputs.clone().unwrap_or_default());
                incompatible = p.confirm_outputs(confirmed, capture_source).await?;
                p.answer = Some(answer.clone());
                self.send_signal(id, answer).await;
            } else {
                let offered = p.pending_offer.take().unwrap().outputs;
                p.answer = None;
                incompatible = p.confirm_outputs(Some(offered), capture_source).await?;
                if let Some(trial) = p.picture.as_ref().filter(|trial| trial.exchange == Some(exchange)) {
                    let picture_received = signal.picture.is_some();
                    let has_floor = trial.floor_format_negotiated();
                    let has_trial_codec = trial.output.has_trial_codec();
                    if !picture_received || !has_floor || !has_trial_codec {
                        let trial = p.picture.take().unwrap();
                        p.reject_carrier_picture(&trial);
                        log::info!(target: "piik.rtc",
                            "Picture answer retired pair={id} exchange={exchange} flow={} stream={} output={} picture_received={picture_received} has_floor={has_floor} has_trial_codec={has_trial_codec}",
                            trial.flow, trial.output.stream, trial.output.id);
                        trial.output.close(&p.pc).await;
                    }
                }
                if let Some(receipt)=signal.picture { self.picture_receipt(id,receipt).await; }
            }
            // Retire rejected primary video in this exchange, before a queued
            // OutputFailed can outlive the format evidence that explains it.
            if !incompatible.is_empty() {
                let rejected: Vec<_> = self.pairs[&id].outputs.iter()
                    .filter(|(key, out)| key.1 == MediaKind::Video && incompatible.contains(&out.id))
                    .map(|(key, out)| (*key, out.source, out.id))
                    .collect();
                for (key, source, output) in rejected {
                    self.retire_output(id, key, source, output, true).await;
                }
            }
            self.offer(id).await?;
            self.reconcile_receivers(id).await?;
            self.refresh_outputs().await;
        } else if let Some(c) = signal.candidate {
            // Native admits ordinary ICE only, including before the first remote description.
            if !p.ignore_offer && c.origin.is_none() {
                // An empty candidate ends the remote gathering round. It has no address to parse.
                let Some(candidate) = c.candidate.filter(|s| !s.is_empty()) else { return Ok(()) };
                if p.pc.remote_description().await {
                    let _ = p.pc.add_candidate(candidate).await;
                } else {
                    p.candidates.push(candidate);
                }
            }
        }
        Ok(())
    }
    async fn install_dc(&mut self, id: Uuid, dc: Arc<Channel>) -> Result<()> {
        let p = self.pairs.get_mut(&id).unwrap();
        if !dc.belongs_to(&p.pc) {
            let _ = dc.close().await;
            return Ok(());
        }
        let label = dc.label.clone();
        let Some(lane) = Lane::from_label(&label) else {
            dc.close().await?;
            return Ok(());
        };
        if lane != Lane::Input && self.bytes.stopped() {
            let _ = dc.close().await;
            return Ok(());
        }
        // The pump marks a channel closed before its reader posts Event::Bulk.
        if lane == Lane::Bulk && p.polite && !data::terminal(&p.state) && !dc.is_closed()
            && p.bulk.as_ref().is_some_and(|(_, old, _)| old.is_closed())
        {
            p.retire_bulk(&self.bytes).await;
        }
        // DCEP can precede this endpoint's room projection on an existing media
        // pair. Physical slots do not grant access to bytes; the Core engine admits.
        if data::terminal(&p.state)
            || (lane == Lane::Control && p.dc.is_some())
            || (lane == Lane::Bulk && (p.bulk.is_some() || dc.is_closed()))
            || (lane == Lane::Input && p.input.is_some())
        {
            dc.close().await?;
            return Ok(());
        }
        let token = Uuid::new_v4();
        let ready = p.data.bind(lane, token, dc.clone());
        let events = self.events.clone();
        let bytes = self.bytes.receiver();
        let peer = p.plan.peer_id;
        let channel = dc.clone();
        let task = tokio::spawn(async move {
            while let Some(event) = channel.poll().await {
                match event {
                    ChannelEvent::Open => {
                        if ready.set(true) {
                            if lane == Lane::Control {
                                let _ = events.send(Event::Dc(id, token, true)).await;
                            }
                            if lane != Lane::Input {
                                bytes.opened(peer).await;
                            }
                        }
                    }
                    ChannelEvent::Message(message) => match lane {
                        Lane::Control => {
                            if !ready.open() {
                                continue;
                            }
                            if let Ok(control) =
                                piik_core::byte_delivery::decode_control(message.as_slice())
                            {
                                bytes.control(peer, token, control).await;
                            }
                        }
                        Lane::Bulk => bytes.chunk(peer, token, message.as_slice()).await,
                        Lane::Input => {
                            if !ready.open() || message.len() > piik_core::input::INPUT_FRAME_BYTES {
                                continue;
                            }
                            if let Ok(frame) = serde_json::from_slice(message.as_slice()) {
                                if events
                                    .send(Event::InputMessage(id, token, frame))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    },
                    ChannelEvent::Close => {
                        let was_open = ready.open();
                        if ready.set(false) {
                            if lane == Lane::Control {
                                bytes.closed(peer, lane, token).await;
                            }
                            let event = if lane == Lane::Control {
                                Event::Dc(id, token, false)
                            } else if lane == Lane::Bulk {
                                Event::Bulk(id, token, was_open)
                            } else {
                                Event::InputClosed(id, token, was_open)
                            };
                            let _ = events.send(event).await;
                        }
                        break;
                    }
                }
            }
        });
        let value = Some((token, dc, task));
        if lane == Lane::Control {
            p.dc = value;
        } else if lane == Lane::Bulk {
            p.bulk_reopen_pending = false;
            p.bulk = value;
        } else {
            p.input = value;
        }
        Ok(())
    }
    async fn report_room_data_ready(&mut self, id: Uuid) {
        if self.bytes.stopped() {
            self.fail_room_data(id).await;
            return;
        }
        let Some(p) = self.pairs.get_mut(&id) else {
            return;
        };
        if p.connected() && p.data.control_open() && !p.room_data_failed {
            let rooms: Vec<_> = p
                .plan
                .rooms
                .iter()
                .filter(|r| !p.reported.contains(*r))
                .cloned()
                .collect();
            p.reported.extend(rooms.clone());
            for room_id in rooms {
                self.send(Command::RoomDataState {
                    room_id,
                    pair_id: id,
                    ready: true,
                })
                .await;
            }
        }
    }
    async fn fail_room_data(&mut self, id: Uuid) {
        let Some(p) = self.pairs.get_mut(&id) else {
            return;
        };
        if p.room_data_failed || p.plan.rooms.is_empty() {
            return;
        }
        p.room_data_failed = true;
        p.bulk_reopen_pending = false;
        p.reported.clear();
        let rooms = p.plan.rooms.clone();
        self.bytes.lost(p.plan.peer_id).await;
        p.data.unbind(Lane::Control);
        p.data.unbind(Lane::Bulk);
        p.close_room_lanes().await;
        for room_id in rooms {
            self.send(Command::RoomDataState {
                room_id,
                pair_id: id,
                ready: false,
            })
            .await;
        }
    }
    async fn finish_pair_retirement(&mut self) -> Result<(), tokio::task::JoinError> {
        if let Some(retiring) = self.retiring_pair.as_mut() {
            let result = retiring.await;
            self.retiring_pair = None;
            return result;
        }
        Ok(())
    }
    async fn retire_pair(&mut self, id: Uuid, reason: RetirementReason) {
        if let Some(pending) = self.preparings.remove(&id) {
            pending.close(PreparationStop::PairRetired).await;
        }
        let Some(pair) = self.pairs.remove(&id) else {
            return;
        };
        self.publish_preparation();
        let peer = pair.plan.peer_id;
        if !matches!(reason, RetirementReason::ProjectionRemoved | RetirementReason::DriverShutdown) {
            let publications: HashSet<_> = pair.plan.incoming.iter().chain(&pair.plan.outgoing)
                .map(|flow| flow.publication_id).collect();
            for id in publications {
                if let Some(info) = self.publications.get(&id) {
                    log::warn!(target: "piik.rtc", "{}", serde_json::json!({
                        "event":"retired_publication_context", "pairId":pair.plan.id,
                        "connectionId":pair.pc.instance, "publication":diagnostic_publication(info)
                    }));
                }
            }
        }
        // Cleanup progresses even when a detach queue is full. Shutdown joins the same task.
        self.retiring_pair = Some(tokio::spawn(close_pair(pair, reason)));
        self.disconnect_input(id).await;
        self.sources.retain(
            |_, source| !matches!(source.origin, SourceOrigin::Incoming { pair, .. } if pair == id),
        );
        self.relay.retain(&self.sources.keys().copied().collect());
        self.bytes.detach(peer).await;
        if let Err(error) = self.finish_pair_retirement().await {
            // The driver drops this turn before acknowledging the request and closes its siblings.
            let _ = self.retirement_failed.send(error).await;
            std::future::pending::<()>().await;
        }
    }
    async fn fail(&mut self, id: Uuid, reason: RetirementReason) {
        self.retire_pair(id, reason).await;
        self.refresh_outputs().await;
        self.send(Command::LinkState {
            pair_id: id,
            state: LinkState::Failed,
        })
        .await;
    }
    async fn reconcile_pair_events(&mut self) {
        // The callback's atomic connection fact can precede the queued State event.
        for id in self.pairs.keys().copied().collect::<Vec<_>>() {
            if !self.pairs[&id].connected() {
                self.disconnect_input(id).await;
            }
            self.report_room_data_ready(id).await;

            let p = &self.pairs[&id];
            let established = p.established();
            if p.overflow.swap(false, Ordering::AcqRel) {
                if !established {
                    self.fail(id, RetirementReason::EventFailed).await;
                    continue;
                }
                self.fail_room_data(id).await;
            }
            if self.pairs[&id].pc.negotiation_needed.load(Ordering::Acquire) {
                if let Err(error) = self.offer(id).await {
                    log::warn!("Native pair negotiation failed: {error}");
                    self.fail(id, RetirementReason::EventFailed).await;
                }
            }
        }
    }
    async fn reconcile_receivers(&mut self, pair: Uuid) -> Result<()> {
        let Some(p) = self.pairs.get(&pair) else {
            return Ok(());
        };
        let mut ended = HashSet::new();
        ended.extend(p.pc.ended_receivers().await?);
        let retired: Vec<_> = p
            .tasks
            .iter()
            .filter(|(_, reader)| ended.contains(&reader.track))
            .map(|(source, reader)| (*source, reader.key))
            .collect();
        for (source, key) in retired {
            self.source_ended(pair, key, source, None).await;
        }
        Ok(())
    }
    async fn source_ended(&mut self, pair: Uuid, key: TrackKey, reader: Uuid, failure: Option<VideoReadFailure>) {
        if self.finish_carrier_reader(pair, key.0, reader).await {
            return;
        }
        // An old active source may end while its replacement is awaiting a first
        // packet. Reader ownership exists before its queued SourceReady is consumed.
        let source = self
            .sources
            .values()
            .find_map(|source| match &source.origin {
                SourceOrigin::Incoming {
                    pair: current_pair,
                    flow_id,
                    reader: current,
                    ..
                } if *current_pair == pair
                    && *flow_id == key.0
                    && source.kind == key.1
                    && *current == reader => Some(source.id),
                _ => None,
            });
        let assigned_latest = self.pairs.get(&pair).and_then(|p| {
            let current = p.tasks.get(&reader)?;
            p.plan
                .incoming
                .iter()
                .find(|flow| {
                    flow.id == key.0
                        && current.key == key
                        && p.latest.get(&key) == Some(&reader)
                        && p.remote.get(&current.stream) == Some(&flow.id)
                })
                .map(|flow| (*flow, current.stream.clone(), current.mid, current.track.clone()))
        });
        if let Some(p) = self.pairs.get_mut(&pair) {
            if p.latest.get(&key) == Some(&reader) {
                p.latest.remove(&key);
            }
            if let Some(reader) = p.tasks.remove(&reader) {
                reader.task.abort();
                let _ = reader.task.await;
            }
        }
        if let Some(source) = source {
            self.sources.remove(&source);
            self.relay.remove(source);
            for p in self.pairs.values_mut() {
                let retired: Vec<_> = p
                    .outputs
                    .iter()
                    .filter(|(_, output)| output.source == source)
                    .map(|(key, _)| *key)
                    .collect();
                for key in retired {
                    p.outputs.remove(&key).unwrap().close(&p.pc).await;
                }
            }
        }
        if let Some((flow, stream, mid, track)) = assigned_latest {
            let Some(info) = self.publications.get(&flow.publication_id)
                .filter(|info| FlowFailure::affects(&flow, info, key.1)) else { return };
            let strict = strict_video(&flow, info, key.1);
            let state = match (strict, failure) {
                (Some(codec), Some(VideoReadFailure::Unsupported(actual))) => rejected_video(codec, Some(&actual)),
                (Some(_), Some(VideoReadFailure::Invalid)) => FlowState::VideoUnavailable,
                _ => FlowState::Failed,
            };
            self.pairs.get_mut(&pair).unwrap().ended_inputs.insert(key, EndedInput {
                stream, mid, track, failure: FlowFailure::new(&flow, info, state),
            });
            self.send(Command::FlowState { flow_id: key.0, pair_id: pair, state }).await;
        }
    }
    async fn send_candidate(
        &mut self,
        id: Uuid,
        candidate: IceCandidate,
        origin: Option<piik_core::wire::CandidateOrigin>,
    ) -> Result<()> {
        if let Some(p) = self.pairs.get_mut(&id) {
            let Some(ufrag) = candidate.ufrag().map(str::to_owned) else { return Ok(()) };
            let pc = p.pc.clone();
            if origin.is_some() {
                if !pc.current_candidate(ufrag.clone(), true).await { return Ok(()); }
            } else if !pc.if_trickling(&ufrag, || {}) {
                return Ok(());
            }
            let mapped =
                if let Some(udp) = self.server_udp.as_ref().filter(|_| origin.is_none()) {
                    udp.mapped_candidate(&candidate)?
                } else {
                    None
                };
            if self.server_udp.is_none() && origin.is_none() && !p.pc.shares_ipv4() {
                mapping::Mapping::observe_or_start(&mut p.mapping, &candidate, || {
                    mapping::Mapping::start(&candidate, p.pc.clone())
                });
            }
            for candidate in std::iter::once(candidate).chain(mapped) {
                let candidate = signal_candidate(candidate, origin.clone());
                let signal = Command::Signal {
                    pair_id: id,
                    payload: Signal {
                        picture: None,
                        udp: None,
                        candidate: Some(candidate),
                        description: None,
                        tracks: None,
                        resync: None,
                        exchange_id: None,
                    },
                };
                // Nomination can happen while the queue is full or between
                // a host candidate and its server mapping.
                let Some(permit) = self.command_slot().await else { return Ok(()) };
                if !pc.if_trickling(&ufrag, || permit.send(NativeEvent::Command(signal))) {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    async fn event(&mut self, event: Event) -> Result<()> {
        match event {
            Event::InputMessage(id, token, frame) => {
                if let Some(p) = self
                    .pairs
                    .get(&id)
                    .filter(|p| p.connected() && p.data.senders().current(Lane::Input, token, true))
                {
                    if let Some(outgoing) = self.inputs.receive(p.plan.peer_id, frame) {
                        self.send_input(outgoing).await;
                    }
                }
            }
            Event::InputClosed(id, token, was_open) => {
                for message in self.close_input(id, token, was_open).await {
                    self.send_input(message).await;
                }
            }
            Event::DataWriteFailed { pair, lane, token, failure } => match failure {
                data::WriteFailure::Input => {
                    for message in self.close_input(pair, token, true).await {
                        self.send_input(message).await;
                    }
                }
                data::WriteFailure::Request { key, request_id } => {
                    if let Some(p) = self.pairs.get(&pair) {
                        self.bytes.receiver().write_failed(p.plan.peer_id, lane, token, key, request_id).await;
                    }
                }
            },
            Event::SourceEnded { pair, key, reader, failure } => self.source_ended(pair, key, reader, failure).await,
            #[cfg(feature = "capture")]
            Event::CaptureEnded {
                publication_id,
                source,
            } => self.capture_ended(publication_id, source).await,
            #[cfg(feature = "capture")]
            Event::CaptureAudioEnded {
                publication_id,
                source,
            } => self.capture_audio_ended(publication_id, source).await,
            #[cfg(feature = "capture")]
            Event::CaptureAudioStopped {
                publication_id,
                owner,
            } => self.capture_audio_stopped(publication_id, owner).await,
            #[cfg(feature = "capture")]
            Event::EncodingFailed {
                publication_id,
                source,
                video,
                retired_supply,
                startup_codec,
            } => {
                if self
                    .sources
                    .get(&source)
                    .filter(|current| current.publication_id == publication_id)
                    .is_some()
                {
                    let capture = picture::live_capture(&self.local_producers, source);
                    for p in self.pairs.values_mut() {
                        if p.picture.as_ref().is_some_and(|trial| trial.output.source == source &&
                            trial.output.encoding_failed(&video, retired_supply.as_ref())) {
                            let mut trial = p.picture.take().unwrap();
                            if let Some((codec, capture)) = startup_codec.zip(capture.as_ref()) {
                                p.reject_picture_encoder(&mut trial, capture, codec);
                            }
                            log::warn!(target: "piik.rtc", "encoding_supply_lost pair={} output={} trial=true", p.plan.id, trial.output.id);
                            trial.output.close(&p.pc).await;
                        }
                    }
                    let failed: Vec<_> = self
                        .pairs
                        .iter()
                        .flat_map(|(pair, p)| {
                            p.outputs.iter().filter_map(|(key, current)| {
                                (current.source == source
                                    && current.encoding_failed(&video, retired_supply.as_ref()))
                                .then_some((*pair, *key, current.id))
                            })
                        })
                        .collect();
                    for (pair, key, output) in failed {
                        log::warn!(target: "piik.rtc", "encoding_supply_lost pair={pair} output={output} trial=false");
                        self.output_failed(pair, key, source, output).await;
                    }
                }
            }
            Event::OutputFailed {
                pair,
                key,
                source,
                output,
            } => self.output_failed(pair, key, source, output).await,
            Event::ResumeCandidate(id, instance, candidate) => {
                if self.pairs.get(&id).is_some_and(|pair| pair.pc.instance == instance) {
                    self.send_candidate(id, candidate, None).await?;
                }
            }
            Event::Candidate(id, candidate, origin) => {
                self.send_candidate(id, candidate, origin).await?;
            }
            Event::PreparedPath(id, instance, path, selected) => {
                // A retained connection can have adopted another path while this event was queued.
                if path.upgrade().is_none() { return Ok(()); }
                if let Some(pair) = self.pairs.get_mut(&id).filter(|pair| pair.pc.instance == instance
                    && matches!(pair.preparation_result, Some(PreparationState::Prepared | PreparationState::Selected))) {
                    pair.preparation_result = Some(if selected { PreparationState::Selected } else { PreparationState::Prepared });
                    crate::diagnostics::rtc_pair(id, crate::diagnostics::RtcPairEvent::PreparedPathSelected {
                        connection_id: instance, selected,
                    });
                }
            }
            Event::State(id, state) => {
                if state != PeerState::Connected {
                    self.disconnect_input(id).await;
                }
                if self.pairs.contains_key(&id) {
                    if state == PeerState::Connected {
                        let notice = if self.preparings.contains_key(&id) && self.pairs[&id].pc.selected_direct().await.unwrap_or(false) {
                            self.close_preparation(id, PreparationStop::DirectSelected).await
                        } else { None };
                        self.reopen_input(id).await;
                        self.reopen_bulk(id).await;
                        self.send(Command::LinkState {
                            pair_id: id,
                            state: LinkState::Connected,
                        })
                        .await;
                        if let Some(notice) = notice { self.send(notice.command(UdpSignal::Unavailable {})).await; }
                        self.report_room_data_ready(id).await;
                    } else if state == PeerState::Disconnected {
                        self.send(Command::LinkState {
                            pair_id: id,
                            state: LinkState::Disconnected,
                        })
                        .await;
                    } else if matches!(state, PeerState::Failed | PeerState::Closed) {
                        self.fail(
                            id,
                            if state == PeerState::Closed {
                                RetirementReason::PeerClosed
                            } else {
                                RetirementReason::PeerFailed
                            },
                        )
                        .await;
                    }
                }
            }
            Event::Channel(id, dc, _installed) => {
                // Dropping the sender also releases the control reader on rejection.
                if self.pairs.contains_key(&id) {
                    self.install_dc(id, dc).await?;
                } else {
                    let _ = dc.close().await;
                }
            }
            Event::Dc(id, token, open) => {
                if let Some(p) = self.pairs.get_mut(&id) {
                    if p.dc.as_ref().is_some_and(|(t, _, _)| *t == token) {
                        if open {
                            self.reopen_bulk(id).await;
                            self.report_room_data_ready(id).await;
                        } else {
                            let terminal = data::terminal(&p.state);
                            p.data.unbind(Lane::Control);
                            let (_, dc, task) = p.dc.take().unwrap();
                            task.abort();
                            let _ = task.await;
                            let _ = dc.close().await;
                            if terminal {
                                self.fail(id, RetirementReason::TerminalDataChannel).await;
                            } else {
                                self.fail_room_data(id).await;
                            }
                        }
                    }
                }
            }
            Event::Bulk(id, token, was_open) => {
                if let Some(p) = self.pairs.get_mut(&id) {
                    if p.bulk
                        .as_ref()
                        .is_some_and(|(current, _, _)| *current == token)
                    {
                        p.retire_bulk(&self.bytes).await;
                        // A bulk lane that never opened waits for a new plan.
                        p.bulk_reopen_pending = was_open && !p.polite;
                        self.reopen_bulk(id).await;
                    }
                }
            }
            Event::Track(id, track) => {
                self.track(id, track).await?;
            }
        }
        Ok(())
    }
    async fn track(&mut self, id: Uuid, track: Track) -> Result<()> {
        let Some(p) = self.pairs.get_mut(&id) else {
            return Ok(());
        };
        let stream = track.stream.clone();
        let carrier_family = track.carrier_family;
        let Some(flow_id) = track.flow_id.filter(|flow| carrier_family.is_some() ||
            p.remote.get(&stream) == Some(flow)
                && !p.floors.supersedes((*flow, track.kind), track.mid, &track.id)) else {
            return Ok(());
        };
        let Some(binding) = p.plan.incoming.iter().find(|flow| flow.id == flow_id) else {
            return Ok(());
        };
        let Some(publication) = self.publications.get(&binding.publication_id) else {
            return Ok(());
        };
        let ssrc = track.first_ssrc;
        let codec = track.first_codec.rtp_codec.clone();
        let kind = track.kind;
        let track_id = track.id.clone();
        let mid = track.mid;
        let rids = track.rids.clone();
        if carrier_family.is_some_and(|family| {
            kind != MediaKind::Video || codec.carrier_family() != Some(family)
        }) {
            return Ok(());
        }
        let layered = carrier_family.is_none() && kind == MediaKind::Video && !rids.is_empty();
        if !crate::media::incoming::Incoming::supported_format(&codec, kind)
            || (kind == MediaKind::Video && !establishes_flow(publication.kind, kind))
        {
            if carrier_family.is_none() && FlowFailure::affects(binding, publication, kind) {
                let state = strict_video(binding, publication, kind)
                    .map_or(FlowState::Failed, |required| rejected_video(required, Some(&codec)));
                if !p.latest.contains_key(&(flow_id, kind)) {
                    p.ended_inputs.insert((flow_id, kind), EndedInput {
                        stream, mid, track: track_id, failure: FlowFailure::new(binding, publication, state),
                    });
                }
                self.send(Command::FlowState { flow_id, pair_id: id, state })
                .await;
            }
            return Ok(());
        }
        let key = (flow_id, kind);
        let reader = Uuid::new_v4();
        let report: crate::media::SourceReport = track.report(ssrc);
        let mut source = Source {
            id: Uuid::new_v4(),
            publication_id: publication.id,
            origin: SourceOrigin::Incoming {
                pair: id,
                flow_id,
                stream: stream.clone(),
                reader,
            },
            kind,
            feed: SourceFeed::Rtp {
                codec: codec.clone(),
                report: report.clone(),
            },
            layers: layered.then(|| crate::media::video::Layers::new(rids.clone())),
        };
        let mut time = None;
        let carrier = if let Some(family) = carrier_family {
            let Some(input) = p.carriers.receiving.get_mut(&flow_id).filter(|input| {
                input.supply.family == family && input.supply.stream_id == stream
                    && input.supply.mid == track.mid && input.reader.is_none()
            }) else { return Ok(()); };
            input.pictures.begin(&stream, family, reader);
            input.reader = Some(reader);
            time = Some(input.floor.time());
            Some((input.pictures.clone(), stream.clone(), family))
        } else {
            None
        };
        let previous = carrier.is_none().then(|| {
            p.ended_inputs.remove(&key);
            p.latest.insert(key, reader)
        }).flatten();
        if let Some(previous) = previous {
            if !self.sources.values().any(
                |s| matches!(s.origin, SourceOrigin::Incoming { reader, .. } if reader == previous),
            ) {
                if let Some(task) = p.tasks.remove(&previous) {
                    task.task.abort();
                    let _ = task.task.await;
                }
            }
        }
        let ready_sources = self.ready_sources.clone();
        let bandwidth_changed = self.bandwidth_changed.clone();
        let relay = self.relay.clone();
        let events = self.events.clone();
        // A finished reader still owns its queued terminal event until Driver handles it.
        let task = spawn_reader(events, id, key, reader, async move {
            let mut first = true;
            let mut input_codec = codec;
            let framed = kind == MediaKind::Video;
            struct Layer {
                rid: String,
                codec: RtpCodec,
                sequence: u64,
                report: crate::media::SourceReport,
                input: Option<(crate::media::incoming::Incoming, watch::Receiver<u64>)>,
            }
            let mut layers: HashMap<u32, Layer> = HashMap::new();
            let changed = Arc::new(Notify::new());
            'reading: loop {
                let event = tokio::select! {
                    event = track.poll() => match event {
                        Some(event) => event,
                        None => break,
                    },
                    ssrc = async {
                        // Requests have their own durable watch version. The Video
                        // Notify belongs to encoder selection, not upstream RTCP.
                        let mut waiting: futures_util::stream::FuturesUnordered<_> = layers
                            .iter_mut()
                            .filter_map(|(ssrc, layer)| {
                                layer.input.as_mut().map(|(_, requests)| async move {
                                    requests.changed().await.ok().map(|_| *ssrc)
                                })
                            })
                            .collect();
                        while let Some(ssrc) = waiting.next().await {
                            if let Some(ssrc) = ssrc { return ssrc; }
                        }
                        std::future::pending::<u32>().await
                    }, if framed => {
                        let _ = track.request_keyframe(ssrc).await;
                        continue;
                    }
                };
                match event {
                    TrackEvent::Rtp(packet, sequence, media_time, codec) => {
                        if framed {
                            if carrier.as_ref().is_some_and(|(_, _, family)| {
                                !packet.payload.is_empty() && codec.carrier_family() != Some(*family)
                            }) {
                                break 'reading;
                            }
                            let packet_ssrc = packet.header.ssrc;
                            if !layered && packet_ssrc != ssrc {
                                continue;
                            }
                            let mut format_changed = false;
                            if !layers.contains_key(&packet_ssrc) {
                                if packet.payload.is_empty() {
                                    continue;
                                }
                                let rid = track.rid(packet_ssrc).unwrap_or_default();
                                if layered && rid.is_empty() {
                                    continue;
                                }
                                // An SSRC successor replaces only its RID, not the source.
                                layers.retain(|_, layer| layer.rid != rid);
                                if let Some(group) = &source.layers {
                                    group.remove(&rid);
                                }
                                layers.insert(
                                    packet_ssrc,
                                    Layer {
                                        rid,
                                        codec: codec.clone(),
                                        sequence,
                                        report: track.report(packet_ssrc),
                                        input: None,
                                    },
                                );
                                format_changed = true;
                            } else if !packet.payload.is_empty() {
                                let layer = layers.get_mut(&packet_ssrc).unwrap();
                                if !crate::media::compatible(&layer.codec, &codec) {
                                    // A reordered packet from the previous format
                                    // cannot roll this SSRC back after its successor.
                                    if sequence <= layer.sequence {
                                        continue;
                                    }
                                    layer.codec = codec.clone();
                                    format_changed = true;
                                }
                                layer.sequence = layer.sequence.max(sequence);
                            }
                            if format_changed && !crate::media::compatible(&input_codec, &codec) {
                                if !crate::media::incoming::Incoming::supported_format(&codec, kind) {
                                    return Some(VideoReadFailure::Unsupported(codec));
                                }
                                source.id = Uuid::new_v4();
                                input_codec = codec;
                                source.layers =
                                    layered.then(|| crate::media::video::Layers::new(rids.clone()));
                                first = true;
                                // Keep each RID's actual format and RTP ordering.
                                // A lagging old-codec RID cannot flip the source back.
                                for layer in layers.values_mut() {
                                    layer.input = None;
                                }
                            }
                            let layer = layers.get_mut(&packet_ssrc).unwrap();
                            if !crate::media::compatible(&input_codec, &layer.codec) {
                                continue;
                            }
                            if layer.input.is_none() {
                                if packet.payload.is_empty() {
                                    continue;
                                }
                                let next_time = match &time {
                                    Some(root) => root.incoming_layer(packet.header.timestamp, &layer.report),
                                    None => track
                                        .presentation(packet.header.timestamp, packet_ssrc)
                                        .map(|at| {
                                            crate::media::clock::SourceTime::incoming(
                                                at,
                                                packet.header.timestamp,
                                                layer.report.clone(),
                                            )
                                        }),
                                };
                                let Some(next_time) = next_time else {
                                    continue;
                                };
                                let input = match crate::media::incoming::Incoming::for_codec(
                                    &input_codec,
                                    next_time.clone(),
                                    changed.clone(),
                                ) {
                                    Ok(input) => input,
                                    Err(error) => {
                                        log::warn!("Native encoded input failed: {error}");
                                        return Some(VideoReadFailure::Invalid);
                                    }
                                };
                                let requests = input.video().requests();
                                if time.is_none() {
                                    time = Some(next_time);
                                }
                                input.video().request_keyframe();
                                layer.input = Some((input, requests));
                            }
                            let (input, requests) = layer.input.as_mut().unwrap();
                            input.push(sequence, media_time, packet);
                            loop {
                                let previous = input.video().clone();
                                match input.pop() {
                                    Ok(Some(frame)) => {
                                        if frame.keyframe {
                                            if let Some(group) = &source.layers {
                                                group.insert(
                                                    layer.rid.clone(),
                                                    input.video().clone(),
                                                );
                                            }
                                        }
                                        let replaced = !previous.same(input.video());
                                        if replaced { *requests = input.video().requests(); }
                                        if let Some((pictures, stream, _)) = &carrier {
                                            if (first || replaced) && !pictures.admit(stream, reader, input.video(), &frame) {
                                                continue;
                                            }
                                            first = false;
                                            input.video().write(frame);
                                        } else if first || replaced {
                                            first = false;
                                            source.feed = SourceFeed::Video(input.video().clone());
                                            if ready_sources
                                                .send(SourceReady {
                                                    source: source.clone(),
                                                    media: InitialMedia::Video(frame, None),
                                                })
                                                .await
                                                .is_err()
                                            {
                                                break 'reading;
                                            }
                                        } else {
                                            input.video().write(frame);
                                            if let Some(group) = &source.layers {
                                                group.check_stall(
                                                    input.video(),
                                                    Instant::now(),
                                                    &bandwidth_changed,
                                                );
                                            }
                                        }
                                    }
                                    Ok(None) => break,
                                    Err(error) => {
                                        log::warn!("Native encoded input failed: {error}");
                                        return Some(VideoReadFailure::Invalid);
                                    }
                                }
                            }
                            continue;
                        }
                        if track.presentation(packet.header.timestamp, ssrc).is_none() {
                            continue;
                        }
                        if packet.header.ssrc != ssrc {
                            continue;
                        }
                        // Padding occupies the same sequence space, but cannot announce a source.
                        if packet.payload.is_empty() && (first || !packet.header.padding) {
                            continue;
                        }
                        if first {
                            first = false;
                            if ready_sources
                                .send(SourceReady {
                                    source: source.clone(),
                                    media: InitialMedia::Rtp(vec![packet]),
                                })
                                .await
                                .is_err()
                            {
                                break;
                            }
                        } else {
                            relay.write(source.id, packet);
                        }
                    }
                    TrackEvent::End => break,
                    TrackEvent::Report(packets) => {
                        for (received, at) in packets {
                            {
                                if framed {
                                    if let Some(layer) = layers.get(&received.ssrc) {
                                        *layer.report.lock().unwrap() =
                                            Some((received.clone(), at));
                                    }
                                } else if received.ssrc == ssrc {
                                    *report.lock().unwrap() = Some((received.clone(), at));
                                }
                            }
                        }
                        // A layer may miss its first keyframe while waiting for SRs
                        // or after a lost PLI. Retry until it can emit an independent frame.
                        if framed {
                            for (ssrc, layer) in &mut layers {
                                if layer
                                    .input
                                    .as_ref()
                                    .is_none_or(|(input, _)| input.waiting_for_keyframe())
                                    && layer.report.lock().unwrap().is_some()
                                {
                                    // This retry also covers requests already pending on this SSRC.
                                    if let Some((_, requests)) = &mut layer.input {
                                        requests.mark_unchanged();
                                    }
                                    let _ = track.request_keyframe(*ssrc).await;
                                }
                            }
                        }
                    }
                }
            }
            None
        });
        p.tasks.insert(
            reader,
            Reader {
                key,
                mid,
                track: track_id,
                stream,
                task,
            },
        );
        Ok(())
    }
    fn incoming_source_flow(&self, source: &Source) -> Option<(Uuid, Uuid)> {
        match &source.origin {
            SourceOrigin::Incoming {
                pair,
                flow_id,
                stream,
                reader,
            } => self
                .pairs
                .get(pair)
                .filter(|p| {
                    p.plan.incoming.iter().any(|flow| {
                        flow.id == *flow_id && flow.publication_id == source.publication_id
                    }) && p.remote.get(stream) == Some(flow_id)
                        && p.latest.get(&(*flow_id, source.kind)) == Some(reader)
                })
                .map(|_| (*pair, *flow_id)),
            #[cfg(any(feature = "capture", test))]
            SourceOrigin::Local | SourceOrigin::Capture(_) => None,
        }
    }

    async fn source_ready(&mut self, ready: SourceReady) {
        if let Some(installed) = self.install_source(ready).await {
            self.refresh_outputs().await;
            self.deliver_initial(installed).await;
        }
    }

    #[cfg(feature = "capture")]
    async fn commit_prepared_sources(&mut self, prepared: Vec<SourceReady>) {
        let mut installed = Vec::with_capacity(prepared.len());
        for ready in prepared {
            if let Some(source) = self.install_source(ready).await {
                installed.push(source);
            }
        }
        // Reconcile removals even when the prepared batch has no new audio.
        self.refresh_outputs().await;
        for source in installed { self.deliver_initial(source).await; }
    }

    async fn install_source(&mut self, ready: SourceReady) -> Option<InstalledSource> {
        #[cfg(feature = "capture")]
        let mut ready = ready;
        #[cfg(feature = "capture")]
        if matches!(ready.source.origin, SourceOrigin::Local | SourceOrigin::Capture(_)) {
            let captured_audio = ready.source.kind == MediaKind::Audio
                && self
                    .capture_audio
                    .get(&ready.source.publication_id)
                    .is_some_and(|(_, audio)| {
                        !audio.control.is_stopped() && audio.source() == Some(ready.source.id)
                    });
            if captured_audio {
                if let Some(capture) = self.local_producers.values_mut().find(|capture| {
                    !capture.selected
                        && capture.scope.publication_id == ready.source.publication_id
                        && capture.producer.capture().is_some_and(|raw| raw.stage_system_audio)
                }) {
                    capture.prepared.push(ready);
                    return None;
                }
            }
            if !captured_audio {
                let Some(capture) = self.local_producers.values_mut().find(|capture| {
                    capture.scope.publication_id == ready.source.publication_id
                        && capture.producer.owns(ready.source.id, ready.source.kind)
                }) else {
                    return None;
                };
                if capture.producer.is_stopped() {
                    return None;
                }
                if let Some(raw) = capture.producer.capture() {
                    let current = raw.producer.source.borrow();
                    let Some(current) = current.as_ref() else { return None };
                    if !ready.source.video().zip(current.video()).is_some_and(|(old, live)| old.same(live)) {
                        ready.media = InitialMedia::AttachedVideo;
                    }
                    ready.source = current.clone();
                    ready.source.publication_id = capture.scope.publication_id;
                }
                if !capture.selected {
                    let staged = match &mut ready.media {
                        InitialMedia::Video(_, ack) => ack.take(),
                        _ => None,
                    };
                    capture.prepared.push(ready);
                    if let Some(ack) = staged { let _ = ack.send(Ok(())); }
                    return None;
                }
            }
        }
        let SourceReady { mut source, media } = ready;
        let publication = source.publication_id;
        let Some(publication_kind) = self.publications.get(&publication).map(|p| p.kind) else {
            return None;
        };
        let incoming = match &source.origin {
            SourceOrigin::Incoming {
                pair,
                flow_id,
                reader,
                ..
            } => {
                if self.incoming_source_flow(&source).is_none() {
                    return None;
                }
                // A received successor replaces only its flow's encoded format.
                let old = self.sources.values().find_map(|old| match &old.origin {
                    SourceOrigin::Incoming {
                        pair: old_pair,
                        flow_id: old_flow,
                        reader,
                        ..
                    } if old.kind == source.kind && old_pair == pair && old_flow == flow_id => {
                        Some((old.id, *reader))
                    }
                    _ => None,
                });
                if let Some((old, old_reader)) = old.filter(|(id, _)| *id != source.id) {
                    self.sources.remove(&old);
                    self.relay.remove(old);
                    if old_reader != *reader {
                        if let Some(reader) =
                            self.pairs.get_mut(pair).unwrap().tasks.remove(&old_reader)
                        {
                            reader.task.abort();
                            let _ = reader.task.await;
                        }
                    }
                }
                Some((*pair, *flow_id))
            }
            #[cfg(any(feature = "capture", test))]
            SourceOrigin::Local | SourceOrigin::Capture(_) => {
                #[cfg(feature = "capture")]
                let active = (source.kind == MediaKind::Audio && {
                    self.capture_audio
                        .get(&publication)
                        .is_some_and(|(_, audio)| {
                            !audio.control.is_stopped() && audio.source() == Some(source.id)
                        })
                }) || self.local_producers.values().any(|c| {
                    c.scope.publication_id == publication
                        && c.producer.owns(source.id, source.kind)
                        && c.selected
                        && !c.producer.is_stopped()
                });
                #[cfg(not(feature = "capture"))]
                let active = false;
                if !active || self.publications[&publication].session_id != self.session {
                    return None;
                }
                None
            }
        };
        #[cfg(all(
            feature = "capture",
            any(target_os = "windows", target_os = "linux", target_os = "macos")
        ))]
        if let Some(codec) = (incoming.is_some()
            || self.local_producers.values().any(|producer| {
                producer.producer.capture().is_none()
                    && producer.producer.owns(source.id, source.kind)
            }))
        .then(|| crate::media::derived_codec(source.codec()))
        .flatten()
        {
            if let Some(video) = source.video() {
                self.derived.insert(
                    source.id,
                    crate::media::derived::Producer::start(
                        publication,
                        source.id,
                        video.clone(),
                        source.layers.clone(),
                        codec,
                        self.publications[&publication].video_settings.map_or(
                            piik_core::wire::DegradationPreference::Balanced,
                            |settings| settings.degradation_preference,
                        ),
                        self.events.clone(),
                    ),
                );
            }
        }
        if incoming.is_some() && source.kind == MediaKind::Video && !source.codec().is_picture_family() {
            if let Some(floor) = source.video().cloned() {
                let pictures = self.sources.get(&source.id)
                    .filter(|old| old.video().is_some_and(|previous| previous.same(&floor)))
                    .and_then(Source::carrier_pictures).cloned()
                    .unwrap_or_else(|| crate::media::carrier::CarrierPictures::new(self.bandwidth_changed.clone()));
                source.feed = SourceFeed::Carrier { floor, pictures };
            }
        }
        if let InitialMedia::Video(frame, _) = &media {
            if let Some(video) = source.video() { video.observe_initial_h264(frame); }
        }
        let replaced = self.sources.insert(source.id, source.clone()).is_some();
        #[cfg(feature = "capture")]
        if replaced && matches!(source.origin, SourceOrigin::Capture(_)) {
            for pair in self.pairs.values_mut() {
                for output in pair.outputs.values_mut().filter(|o| o.source == source.id) {
                    output.refresh_picture_candidates(&source);
                }
            }
        }
        let establishes = establishes_flow(publication_kind, source.kind);
        Some(InstalledSource {
            ready: SourceReady { source, media }, replaced,
            forwardable: incoming.filter(|_| establishes),
        })
    }

    async fn deliver_initial(&mut self, installed: InstalledSource) {
        let InstalledSource { ready: SourceReady { source, media }, replaced, forwardable } = installed;
        match media {
            InitialMedia::AttachedVideo => {
                if let Some(video) = source.video() { video.request_keyframe(); }
            }
            InitialMedia::Rtp(packets) => {
                for packet in packets {
                    self.relay.write(source.id, packet);
                }
            }
            InitialMedia::Video(frame, _) => {
                if replaced { self.reconcile_encodings().await; }
                if let Some(video) = source.video() {
                    video.write_initial(frame);
                }
            }
        }
        if let Some((pair_id, flow_id)) = forwardable.filter(|(pair_id, flow_id)| {
            self.pairs.get(pair_id).is_some_and(|pair| pair.input_failure(*flow_id).is_none())
        }) {
            self.send(Command::FlowState {
                flow_id,
                pair_id,
                state: FlowState::Forwardable,
            })
            .await;
        }
    }
    async fn refresh_outputs(&mut self) {
        // Forward the exact admitted input, including shadow branches. Selection
        // belongs to local playback and cannot recreate a prewarmed sender.
        for pair in self.pairs.values_mut() {
            pair.rejected_outputs.retain(|key, rejected| {
                pair.plan.outgoing.iter().any(|flow| {
                    flow.id == key.0
                        && rejected.report.as_ref().is_none_or(|report| {
                            self.publications.get(&flow.publication_id).is_some_and(|info| report.current(flow, info, key.1))
                        })
                        && self
                            .sources
                            .values()
                            .find(|source| source.matches(flow, key.1))
                            .is_some_and(|source| source.id == rejected.source)
                })
            });
            let retired: Vec<_> = pair
                .outputs
                .iter()
                .filter_map(|(key, output)| {
                    let source = pair
                        .plan
                        .outgoing
                        .iter()
                        .find(|flow| flow.id == key.0)
                        .and_then(|flow| {
                            self.sources
                                .values()
                                .find(|source| source.matches(flow, key.1))
                        });
                    (!source.is_some_and(|source| source.id == output.source))
                        .then_some((*key, source.map(|source| source.id)))
                })
                .collect();
            for (key, successor) in retired {
                let previous = pair.outputs.remove(&key).unwrap();
                let source = successor.and_then(|id| self.sources.get(&id));
                if let Some(source) = source.filter(|s| pair.picture.is_none() && previous.accepts_external_replacement(s)) {
                    match previous.replace_external(&pair.pc, source, pair.plan.id, key, self.events.clone()).await {
                        Ok(next) => { pair.outputs.insert(key, next); }
                        Err(e) => log::warn!("Native external sender replacement failed: {e}"),
                    }
                } else {
                    previous.close(&pair.pc).await;
                }
            }
        }
        let budgets = self.bandwidth_plans(Instant::now());
        let copies = self.screen_copy_limits(&budgets);
        self.limited_readings.refresh(self.started.elapsed().as_millis() as u64, &copies, &mut self.limited_copies);
        for (id, budget) in &budgets {
            for flow in &budget.rejected {
                if self.pairs[id].plan.outgoing.iter().any(|f|f.id==*flow) { self.fail_flow(*id, *flow).await; }
            }
        }
        let mut failed = HashSet::new();
        for source in self.sources.values() {
            let publication = &source.publication_id;
            let mut targets = Vec::new();
            for (id, p) in &mut self.pairs {
                if matches!(source.origin, SourceOrigin::Incoming { pair, .. } if *id == pair) {
                    continue;
                }
                for binding in p
                    .plan
                    .outgoing
                    .iter()
                    .filter(|flow| source.matches(flow, source.kind))
                {
                    let output_key = (binding.id, source.kind);
                    if budgets[id].rejected.contains(&binding.id)
                        || failed.contains(&(binding.id, *id))
                        || !binding.selected
                            && p.rejected_outputs.keys().any(|key| key.0 == binding.id)
                    {
                        continue;
                    }
                    if p.rejected_source(&output_key) == Some(&source.id) {
                        continue;
                    }
                    if !p.outputs.contains_key(&output_key) {
                        if budgets[id].waiting.contains(&binding.id) {
                            continue;
                        }
                        let stream = p
                            .outputs
                            .iter()
                            .find(|((flow, _), _)| *flow == binding.id)
                            .map(|(_, out)| out.stream.clone())
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        let next = match Output::new(
                            &p.pc,
                            source,
                            stream,
                            *id,
                            output_key,
                            self.events.clone(),
                            p.reports.clone(),
                            p.plan.can_receive_video_layers,
                            p.plan.can_receive_large_h264,
                            self.publications[publication].paused,
                        )
                        .await
                        {
                            Ok(next) => next,
                            Err(error) => {
                                log::warn!("Native encoded track attach failed: {error}");
                                let info = &self.publications[publication];
                                let report = FlowFailure::affects(binding, info, source.kind).then(|| {
                                    failed.insert((binding.id, *id));
                                    let state = if strict_video(binding, info, source.kind).is_some() {
                                        FlowState::VideoUnavailable
                                    } else {
                                        FlowState::Failed
                                    };
                                    FlowFailure::new(binding, info, state)
                                });
                                p.rejected_outputs.insert(output_key, RejectedOutput { source: source.id, report });
                                continue;
                            }
                        };
                        p.outputs.insert(output_key, next);
                    }
                    p.outputs[&output_key].set_paused(self.publications[publication].paused);
                    targets.extend(p.outputs[&output_key].rtp_sink());
                }
            }
            self.relay.set(source.id, targets);
        }
        for (flow_id, pair_id) in failed {
            self.fail_flow(pair_id, flow_id).await;
        }
    }
}
fn signal_candidate(
    c: IceCandidate,
    origin: Option<piik_core::wire::CandidateOrigin>,
) -> Candidate {
    Candidate {
        username_fragment: c.ufrag().map(str::to_owned),
        candidate: Some(c.to_sdp_string()),
        // Target the first bundled media section by index.
        sdp_mid: None,
        origin,
        sdp_m_line_index: Some(0),
    }
}
fn spawn_reader(
    events: mpsc::Sender<Event>,
    pair: Uuid,
    key: TrackKey,
    reader: Uuid,
    read: impl std::future::Future<Output = Option<VideoReadFailure>> + Send + 'static,
) -> JoinHandle<()> {
    use futures_util::FutureExt;
    tokio::spawn(async move {
        let failure = std::panic::AssertUnwindSafe(read).catch_unwind().await.ok().flatten();
        let _ = events.send(Event::SourceEnded { pair, key, reader, failure }).await;
    })
}

fn record_retired_stream(pair: Uuid, connection: Uuid, stream: NativeStreamMetric, level: log::Level) {
    crate::diagnostics::retired_rtc_sample(level, serde_json::json!({
        "event": "retired_stream_sample", "pairId": pair, "connectionId": connection, "stream": stream
    }));
}

fn close_pair(mut pair: Pair, reason: RetirementReason) -> impl std::future::Future<Output = ()> {
    crate::diagnostics::rtc_pair(
        pair.plan.id,
        crate::diagnostics::RtcPairEvent::RetirementStarted { reason },
    );
    pair.state.store(PeerState::Closed as u8, Ordering::Release);
    if let Some(mapping) = &pair.mapping {
        mapping.cancel();
    }
    for (_, _, task) in [&pair.dc, &pair.bulk, &pair.input].into_iter().flatten() {
        task.abort();
    }
    for reader in pair.tasks.values() {
        reader.task.abort();
    }
    async move {
        if let Some(mapping) = pair.mapping.as_mut() {
            mapping.close().await;
        }
        let normal = matches!(reason, RetirementReason::ProjectionRemoved | RetirementReason::DriverShutdown);
        let level = if normal { log::Level::Info } else { log::Level::Warn };
        let record = |fact| crate::diagnostics::retired_rtc_sample(level, fact);
        match pair.pc.connection_metrics().await {
            Ok(measured) => {
                let sample = pair.project_metrics(measured, |_| true);

                // One bounded record per stream keeps an active room's other streams readable.
                for stream in sample.streams {
                    record_retired_stream(pair.plan.id, sample.connection_id, stream, level);
                }
                record(serde_json::json!({
                    "event": "retired_connection_sample", "reason": reason,
                    "pairId": pair.plan.id, "connectionId": sample.connection_id, "peerId": sample.peer_id,
                    "sampleTimestampMs": sample.sample_timestamp_ms, "ageMs": sample.age_ms,
                    "rttMs": sample.rtt_ms, "bweBps": sample.bwe_bps
                }));
            }
            Err(error) => record(serde_json::json!({
                "event": "retired_connection_sample", "pairId": pair.plan.id, "connectionId": pair.pc.instance,
                "reason": reason, "sample": null, "error": format!("{error:#}")
            })),
        }
        let _ = pair.pc.close().await;
        for (_, _, task) in [pair.dc.take(), pair.bulk.take(), pair.input.take()]
            .into_iter()
            .flatten()
        {
            let _ = task.await;
        }
        pair.data.close().await;
        for input in pair.carriers.receiving.into_values() {
            if let Some(reader) = input.reader { input.pictures.end(&input.supply.stream_id, reader); }
        }
        for supply in pair.carriers.outputs { supply.output.close(&pair.pc).await; }
        for (_, task) in pair.tasks {
            let _ = task.task.await;
        }
        if let Some(trial)=pair.picture { trial.output.close(&pair.pc).await; }
        for (_, output) in pair.outputs {
            output.close(&pair.pc).await;
        }
    }
}

mod bandwidth;
mod input;
#[cfg(test)]
pub(crate) use input::tests::{presence_fixture, share_pause_projection};
mod mapping;
mod preparation;
#[cfg(all(test, feature = "capture"))]
pub(crate) use preparation::tests::pool_retirement;
#[cfg(all(test, feature = "capture"))]
pub(crate) fn hold_udp_for_test(udp: &server_udp::ServerUdp) -> impl Drop + '_ {
    udp.lease().expect("fixed sockets are available")
}
pub mod server_udp;
pub(crate) mod transport;

#[cfg(test)]
mod tests;
