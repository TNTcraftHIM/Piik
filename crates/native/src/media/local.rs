//! One capture owns its encoders and source clocks, independently of its Outputs.
use super::{
    clock::SourceTime, packetizer::Packetizer, video::Video, Relay, Source, SourceFeed,
    SourceOrigin,
};
#[cfg(target_os = "windows")]
use crate::capture::AudioCapture;
use crate::media::MediaKind;
use crate::media::RtpCodec;
use crate::{
    capture::{
        Capture, Control as VideoControl, EncodingExecution, Settings, Target, VideoCodec,
        VideoCodecMode,
    },
    peer::{Event, InitialMedia, SourceReady},
};
use anyhow::{anyhow, Result};
use rtc_shared::time::SystemInstant;
use std::{
    sync::Arc,
    time::Instant,
};
use tokio::{
    sync::{mpsc, oneshot, watch, Notify},
    task::JoinHandle,
};
use uuid::Uuid;

mod audio;
mod encodings;
pub(crate) use audio::{AudioLeaseControl, Control as AudioControl};

pub(crate) use super::encodings::VideoDemand;

/// The current room publication can be replaced while the capture device stays open.
#[derive(Clone)]
pub(crate) struct CaptureOutput {
    pub publication: Uuid,
    pub sources: mpsc::Sender<SourceReady>,
    pub events: mpsc::Sender<Event>,
    pub relay: Relay,
    pub bandwidth: Arc<Notify>,
}

impl CaptureOutput {
    pub async fn event(
        current: &watch::Receiver<Option<Self>>,
        make: impl FnOnce(Uuid) -> Event,
    ) {
        let mut observed = current.clone();
        let Some(output) = observed.borrow_and_update().clone() else { return };
        tokio::select! {
            biased;
            _ = observed.changed() => {}
            _ = output.events.send(make(output.publication)) => {}
        }
    }
}

/// A picture worker owns only its capture and encoders.
#[derive(Clone)]
pub(crate) struct Control {
    video: VideoControl,
    pub(crate) encoding: watch::Sender<Option<(VideoCodec, VideoCodecMode, EncodingExecution)>>,
    video_settings: watch::Sender<Settings>,
    video_requests: mpsc::Sender<VideoSettingsRequest>,
}
#[derive(Clone, Copy)]
enum VideoChange {
    Quality(Settings),
    Encoding(VideoCodecMode, EncodingExecution),
}

struct VideoSettingsRequest {
    change: VideoChange,
    publish: Option<PublishSettings>,
    result: oneshot::Sender<Result<VideoCodec>>,
}

type PublishSettings = Box<dyn Fn(piik_core::wire::VideoSettings) -> futures_util::future::BoxFuture<'static, Result<()>> + Send>;

fn publication_settings(settings: Settings, mode: VideoCodecMode) -> piik_core::wire::VideoSettings {
    let mut wire: piik_core::wire::VideoSettings = settings.into();
    wire.strict_codec = mode.strict_codec();
    wire
}

impl Control {
    pub fn settings(&self) -> Settings {
        *self.video_settings.borrow()
    }
    pub fn publication_settings(&self) -> Option<piik_core::wire::VideoSettings> {
        let (_, mode, _) = (*self.encoding.borrow())?;
        Some(publication_settings(self.settings(), mode))
    }
    pub async fn stopped(&self) {
        let _ = self.video.stopped().await;
    }
    pub async fn configure_video(&self, settings: Settings) -> Result<()> {
        self.change_video(VideoChange::Quality(settings), None).await.map(|_| ())
    }
    pub async fn configure_encoding(&self, mode: VideoCodecMode, execution: EncodingExecution, publish: Option<PublishSettings>) -> Result<VideoCodec> {
        execution.validate(mode)?;
        self.change_video(VideoChange::Encoding(mode, execution), publish).await
    }
    async fn change_video(&self, change: VideoChange, publish: Option<PublishSettings>) -> Result<VideoCodec> {
        anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        let (result, applied) = oneshot::channel();
        self.video_requests
            .send(VideoSettingsRequest { change, publish, result })
            .await
            .map_err(|_| anyhow!("capture_unavailable"))?;
        // An edit can race the source stopping. Keep source and worker details local.
        match applied.await.map_err(|_| anyhow!("capture_unavailable"))? {
            #[cfg(windows)]
            Err(error) if error.is::<crate::capture::SourceFailure>() => Err(anyhow!("capture_unavailable")),
            Err(error) if error.is::<crate::capture::WorkerExecutableMissing>() => {
                Err(crate::capture::WorkerExecutableMissing.into())
            }
            result => result,
        }
    }
    pub async fn configure_published_video(
        &self,
        settings: Settings,
        published: impl std::future::Future<Output = Result<()>>,
    ) -> Result<()> {
        let previous = self.settings();
        self.configure_video(settings).await?;
        if let Err(error) = published.await {
            if !self.is_stopped() {
                if let Err(rollback) = self.configure_video(previous).await {
                    log::warn!(target: "piik.encoder", "capture quality rollback failed: {rollback:#}");
                    return Err(error.context("capture_quality_rollback_failed"));
                }
            }
            return Err(error);
        }
        anyhow::ensure!(!self.is_stopped(), "capture_unavailable");
        Ok(())
    }
    #[cfg(target_os = "linux")]
    pub(crate) async fn authorize(
        &self,
        source: crate::input::Source,
        request: futures_util::future::AbortHandle,
    ) -> Result<()> {
        self.video.authorize(source, request).await
    }

    pub fn stop(&self) {
        self.video.stop();
    }
    pub fn is_stopped(&self) -> bool {
        self.video.is_stopped()
    }
}

/// One publication retains its mixer, microphone and RTP clock across pictures.
pub(crate) struct AudioProducer {
    pub control: AudioControl,
    pub output: watch::Sender<Option<CaptureOutput>>,
    task: JoinHandle<()>,
    joining: Option<oneshot::Sender<()>>,
}
impl AudioProducer {
    pub fn start(
        publication: Uuid,
        ready_sources: mpsc::Sender<SourceReady>,
        events: mpsc::Sender<Event>,
        relay: Relay,
    ) -> Self {
        let epoch = Instant::now();
        let (joining, joined) = oneshot::channel();
        let (output, route) = watch::channel(Some(CaptureOutput {
            publication,
            sources: ready_sources,
            events,
            relay,
            bandwidth: Arc::new(Notify::new()),
        }));
        let (control, task) = audio::start(epoch, SystemInstant::now(epoch), route, joined);
        Self {
            control,
            output,
            task,
            joining: Some(joining),
        }
    }
    pub fn source(&self) -> Option<Uuid> {
        *self.control.source.borrow()
    }
    pub async fn close(&mut self) {
        if let Some(joining) = self.joining.take() {
            let _ = joining.send(());
        }
        self.control.stop();
        let _ = (&mut self.task).await;
    }
}

pub(crate) struct Producer {
    pub video: Uuid,
    pub output: watch::Sender<Option<CaptureOutput>>,
    pub source: watch::Sender<Option<Source>>,
    pub control: Control,
    task: Option<JoinHandle<Option<String>>>,
    demands: watch::Sender<Vec<VideoDemand>>,
    system_audio: Option<AudioLeaseControl>,
}
impl Producer {
    // Keep the completion outside the worker, including its pending edit.
    // After an unwind that edit must be dropped, never polled to completion.
    fn spawn_video(
        video: Uuid,
        route: watch::Receiver<Option<CaptureOutput>>,
        worker: impl std::future::Future<Output = Option<String>> + Send + 'static,
    ) -> JoinHandle<Option<String>> {
        use futures_util::FutureExt;
        use std::panic::{resume_unwind, AssertUnwindSafe};

        tokio::spawn(async move {
            let outcome = AssertUnwindSafe(worker).catch_unwind().await;
            CaptureOutput::event(&route, |publication_id| Event::CaptureEnded {
                publication_id, source: video,
            }).await;
            outcome.unwrap_or_else(|payload| resume_unwind(payload))
        })
    }

    pub fn settings(&self) -> Settings {
        self.control.settings()
    }
    #[cfg(all(test, target_os = "windows"))]
    pub(crate) fn observe_demands(&self) -> watch::Receiver<Vec<VideoDemand>> {
        self.demands.subscribe()
    }

    pub(crate) fn diagnostics_demands(&self) -> watch::Ref<'_, Vec<VideoDemand>> {
        self.demands.borrow()
    }

    pub(crate) fn request_pending_keyframes(&self) {
        use super::video::EncodingDemand;
        // The worker re-resolves each RID against the latest source. Only the
        // output grant is authoritative here. Release the watch before locking inputs.
        let readers: Vec<_> = self.demands.borrow().iter()
            .filter(|d| !matches!(d.allocation.forwarding, EncodingDemand::Paused | EncodingDemand::Limited(0)))
            .filter_map(|d| d.input.upgrade())
            .collect();
        super::video::Input::refresh_capture(readers);
    }

    pub fn set_demands(&self, next: Vec<VideoDemand>) {
        self.demands.send_if_modified(|current| {
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }
    pub async fn start(
        publication_id: Uuid,
        target: Target,
        settings: Settings,
        mode: VideoCodecMode,
        execution: EncodingExecution,
        audio_control: AudioControl,
        scope: crate::capture::AudioScope,
        show_capture_border: bool,
        show_cursor: Option<bool>,
        ready_sources: mpsc::Sender<SourceReady>,
        events: mpsc::Sender<Event>,
        cancelled: watch::Receiver<bool>,
        bandwidth_changed: Arc<Notify>,
    ) -> Result<(
        Self,
        oneshot::Receiver<Result<()>>,
        Option<oneshot::Receiver<String>>,
        oneshot::Receiver<Result<()>>,
    )> {
        #[cfg(target_os = "android")]
        let audio = !matches!(scope, crate::capture::AudioScope::Off);
        // The picture and the retained audio clock both project capture PTS to NTP.
        let now = Instant::now();
        let clock = SystemInstant::now(now);
        encodings::check_codec(mode.initial())?;
        let video = Uuid::new_v4();
        #[cfg(target_os = "android")]
        let capture = {
            let _ = (show_capture_border, show_cursor, execution);
            Capture::start(target.clone(), settings.fps, audio, video)
        };
        #[cfg(target_os = "windows")]
        let capture = Capture::start(
            target.clone(),
            settings.fps,
            show_capture_border,
            show_cursor,
        );
        #[cfg(not(any(target_os = "windows", target_os = "android")))]
        let capture = {
            let _ = (show_capture_border, show_cursor, execution);
            Capture::start(target.clone(), settings.fps)
        };
        let capture = capture.inspect_err(|error| {
            log::warn!(target: "piik.capture", "Capture startup failed: {error:#}");
        })?;
        let video_control = capture.control();
        let required = scope.required();
        #[cfg(target_os = "windows")]
        let input = AudioCapture::start_scoped(target, scope);
        #[cfg(not(target_os = "windows"))]
        let input = match scope {
            crate::capture::AudioScope::Off => Ok(None),
            crate::capture::AudioScope::Source(_) => capture.audio(target).map(Some),
            _ => Err(anyhow!("audio exclusion unavailable")),
        };
        let (input, failure) = match input {
            Ok(input) => (input, None),
            Err(error) => (None, Some(format!("{error:#}"))),
        };
        let (system_audio, mut audio_ready, mut warning) =
            audio_control.prepare_system(input).await?;
        if let Some(error) = failure {
            let (failed, received) = oneshot::channel();
            let _ = failed.send(error.clone());
            warning = Some(received);
            if required {
                let (failed, received) = oneshot::channel();
                let _ = failed.send(Err(anyhow!(error)));
                audio_ready = received;
            }
        }
        let (video_settings, _) = watch::channel(settings);
        let (video_requests, changes) = mpsc::channel(1);
        let control = Control {
            video: video_control,
            encoding: watch::channel(None).0,
            video_settings,
            video_requests,
        };
        let (ready, started) = oneshot::channel();
        let (demands, requests) = watch::channel(Vec::new());
        let source = watch::channel(None).0;
        let (output, route) = watch::channel(Some(CaptureOutput {
            publication: publication_id,
            sources: ready_sources.clone(),
            events,
            relay: Relay::default(),
            bandwidth: bandwidth_changed,
        }));
        let task = Self::spawn_video(video, route.clone(), encodings::run(
            capture,
            settings,
            mode,
            execution,
            publication_id,
            video,
            SourceTime::local(now, clock),
            control.clone(),
            ready,
            ready_sources,
            route,
            source.clone(),
            cancelled,
            requests,
            changes,
        ));
        Ok((
            Self {
                video,
                output,
                source,
                control,
                task: Some(task),
                demands,
                system_audio: Some(system_audio),
            },
            started,
            warning,
            audio_ready,
        ))
    }

    pub fn system_audio(&self) -> &AudioLeaseControl {
        self.system_audio.as_ref().unwrap()
    }
    pub fn replace_system_audio(&mut self, next: AudioLeaseControl) {
        if let Some(old) = self.system_audio.replace(next) {
            old.stop();
        }
    }

    pub fn stop_system_audio(&mut self) {
        if let Some(control) = self.system_audio.take() {
            control.stop();
        }
    }

    pub async fn close(&mut self) -> Option<String> {
        self.control.stop();
        self.stop_system_audio();
        let error = if let Some(task) = self.task.as_mut() {
            let result = (&mut *task).await;
            self.task = None;
            match result {
                Ok(error) => error,
                Err(error) if error.is_panic() => Some("capture_failed".into()),
                Err(error) => Some(error.to_string()),
            }
        } else {
            None
        };
        error
    }

    #[cfg(target_os = "windows")]
    pub async fn prepare_audio(
        &mut self,
        target: Target,
        scope: crate::capture::AudioScope,
        mixer: &AudioControl,
    ) -> Result<(
        AudioLeaseControl,
        oneshot::Receiver<Result<()>>,
        Option<oneshot::Receiver<String>>,
    )> {
        if scope.required() {
            mixer.stop_system().await?;
        }
        anyhow::ensure!(!self.control.is_stopped(), "capture_unavailable");
        let capture = AudioCapture::start_scoped(target, scope)?;
        mixer.prepare_system(capture).await
    }
}

fn encode_audio(
    encoder: &mut rusty_opus::OpusEncoder,
    samples: &mut [f32],
    settings: crate::peer::SourceAudioSettings,
    encoded: &mut [u8],
) -> Result<usize> {
    encoder.bitrate_bps = settings.bitrate as i32;
    for sample in samples.iter_mut() {
        *sample = (*sample * settings.gain).clamp(-1.0, 1.0);
    }
    Ok(encoder.encode(samples, 960, encoded)?)
}

/// Audio RTP follows sample positions; sender reports retain capture time.
struct RtpSource {
    source: Source,
    packetizer: Packetizer,
}
impl RtpSource {
    fn new(
        id: Uuid,
        publication_id: Uuid,
        codec: RtpCodec,
        payload_type: u8,
        epoch: Instant,
        clock: SystemInstant,
    ) -> Result<Self> {
        let ssrc = u32::from_be_bytes(id.as_bytes()[..4].try_into().unwrap());
        let report: super::SourceReport = Default::default();
        let packetizer = Packetizer::new(
            &codec,
            payload_type,
            ssrc,
            SourceTime::local(epoch, clock),
            report.clone(),
        )?;
        Ok(Self {
            source: Source {
                id,
                publication_id,
                origin: SourceOrigin::Local,
                kind: MediaKind::Audio,
                layers: None,
                feed: SourceFeed::Rtp {
                    codec,
                    report,
                },
            },
            packetizer,
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::time::Duration;

    #[cfg(target_os = "windows")]
    pub(crate) fn selected_video(publication: Uuid, mode: VideoCodecMode) -> Result<Producer> {
        let frames = crate::capture::Frames::new(crate::capture::FrameTiming::Source)?;
        let epoch = Instant::now();
        let feed = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
        let codec = RtpCodec { mime_type: "video/VP8".into(), clock_rate: 90000, ..Default::default() };
        feed.set_codec(codec)?;
        let video = Uuid::new_v4();
        let family = VideoCodec::Vp8;
        let execution = EncodingExecution::Auto;
        let source = Source { id: video, publication_id: publication, origin: SourceOrigin::Capture(mode.candidates(family, execution).into()),
            kind: MediaKind::Video, layers: None, feed: SourceFeed::Video(feed) };
        let control = Control { video: frames.control(), encoding: watch::channel(Some((family, mode, execution))).0,
            video_settings: watch::channel(Settings { width: 640, height: 360, fps: 30, bitrate: 1_000_000,
                degradation_preference: crate::capture::DegradationPreference::Balanced }).0, video_requests: mpsc::channel(1).0 };
        let stopping = control.clone();
        let task = tokio::spawn(async move { stopping.stopped().await; None });
        Ok(Producer { video, source: watch::channel(Some(source)).0,
            output: watch::channel(None).0, task: Some(task), demands: watch::channel(vec![]).0, control,
            system_audio: Some(AudioControl::fixture().1) })
    }

    pub(crate) fn active_audio_fixture() -> AudioProducer {
        let (control, _, requests) = AudioControl::fixture_with_receiver();
        let (joining, joined) = oneshot::channel();
        let task = tokio::spawn(async move {
            let _ = joined.await;
            drop(requests);
        });
        AudioProducer { control, output: watch::channel(None).0, task, joining: Some(joining) }
    }

    pub(crate) fn controlled_audio_retirement(
        started: oneshot::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
        finished: oneshot::Sender<()>,
    ) -> AudioProducer {
        let (control, _) = AudioControl::fixture();
        let (joining, joined) = oneshot::channel();
        let worker = tokio::task::spawn_blocking(move || {
            // Dropping the test's sender also releases this worker on failure.
            let _ = release.recv_timeout(Duration::from_secs(3));
        });
        let task = tokio::spawn(async move {
            let _ = joined.await;
            let _ = started.send(());
            let _ = worker.await;
            let _ = finished.send(());
        });
        AudioProducer {
            control,
            output: watch::channel(None).0,
            task,
            joining: Some(joining),
        }
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn video_settings_wait_for_publication_and_rollback_only_the_live_producer() -> Result<()>
    {
        tokio::time::timeout(Duration::from_secs(3), async {
            let frames = crate::capture::Frames::new(crate::capture::FrameTiming::Source)?;
            let epoch = Instant::now();
            let (sources, _ready) = mpsc::channel(1);
            let (events, _events) = mpsc::channel(1);
            let (_joining, joined) = oneshot::channel();
            let (_output, route) = watch::channel(Some(CaptureOutput { publication: Uuid::new_v4(), sources, events, relay: Relay::default(), bandwidth: Arc::new(Notify::new()) }));
            let (audio, audio_task) = audio::start(epoch, SystemInstant::now(epoch), route, joined);
            let previous = Settings { degradation_preference: piik_core::wire::DegradationPreference::Balanced,  width: 640, height: 360, fps: 30, bitrate: 1_000_000 };
            let next = Settings { degradation_preference: piik_core::wire::DegradationPreference::MaintainFramerate, ..previous };
            let (video_settings, _) = watch::channel(previous);
            let (video_requests, mut requests) = mpsc::channel(1);
            let control = Control { video: frames.control(), encoding: watch::channel(None).0,
                video_settings, video_requests };

            for edit in [
                VideoChange::Encoding(VideoCodecMode::Auto, EncodingExecution::Auto),
                VideoChange::Quality(next),
            ] {
                let fail = async {
                    let request = requests.recv().await.unwrap();
                    let error = anyhow::Error::new(crate::capture::WorkerExecutableMissing)
                        .context("private replacement detail");
                    request.result.send(Err(error)).unwrap();
                };
                let (result, ()) = tokio::join!(control.change_video(edit, None), fail);
                assert_eq!(result.unwrap_err().to_string(), "capture_worker_executable_missing");
                let stop = async {
                    let request = requests.recv().await.unwrap();
                    let error = anyhow::Error::msg(crate::capture::SourceFailure("private source detail".into()));
                    request.result.send(Err(error.context("private context"))).unwrap();
                };
                let (result, ()) = tokio::join!(control.change_video(edit, None), stop);
                assert_eq!(result.unwrap_err().to_string(), "capture_unavailable");
                assert_eq!(control.settings(), previous);
            }

            // A codec edit and a quality edit can arrive before the actor takes the first.
            let codec = control.configure_encoding(VideoCodecMode::Auto, EncodingExecution::Auto, None);
            tokio::pin!(codec);
            assert!(futures_util::poll!(&mut codec).is_pending());

            // The existing encoder acknowledgement is separate from room authority.
            let (accepted, reply) = oneshot::channel();
            let (publishing, mut started) = oneshot::channel();
            let update = control.configure_published_video(next, async {
                publishing.send(()).unwrap();
                reply.await?
            });
            tokio::pin!(update);
            assert!(futures_util::poll!(&mut update).is_pending());
            let encoding = requests.recv().await.unwrap();
            assert!(matches!(encoding.change, VideoChange::Encoding(..)));
            encoding.result.send(Ok(VideoCodec::Vp8)).unwrap();
            assert_eq!(codec.await?, VideoCodec::Vp8);
            let request = tokio::select! {
                request = requests.recv() => request.unwrap(),
                result = &mut update => panic!("configuration completed before encoder: {result:?}"),
            };
            assert!(matches!(started.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
            assert!(matches!(request.change, VideoChange::Quality(value) if value == next));
            let VideoChange::Quality(value) = request.change else { panic!("expected quality request") };
            control.video_settings.send_replace(value);
            request.result.send(Ok(VideoCodec::Vp8)).unwrap();
            tokio::select! {
                result = started => result.unwrap(),
                result = &mut update => panic!("configuration completed before room reply: {result:?}"),
            }
            accepted.send(Ok(())).unwrap();
            update.await?;
            assert_eq!(control.settings(), next);

            let rejected = control.configure_published_video(previous, async { Err(anyhow!("room_rejected")) });
            tokio::pin!(rejected);
            let request = tokio::select! {
                request = requests.recv() => request.unwrap(),
                result = &mut rejected => panic!("missing local apply: {result:?}"),
            };
            let VideoChange::Quality(value) = request.change else { panic!("expected quality request") };
            control.video_settings.send_replace(value);
            request.result.send(Ok(VideoCodec::Vp8)).unwrap();
            let rollback = tokio::select! {
                request = requests.recv() => request.unwrap(),
                result = &mut rejected => panic!("room rejection escaped before rollback: {result:?}"),
            };
            assert!(matches!(rollback.change, VideoChange::Quality(value) if value == next));
            control.video_settings.send_replace(next);
            rollback.result.send(Ok(VideoCodec::Vp8)).unwrap();
            assert_eq!(rejected.await.unwrap_err().to_string(), "room_rejected");
            assert_eq!(control.settings(), next);

            // An unsuccessful rollback keeps platform details out of the control reply.
            let change = control.configure_published_video(previous, async { Err(anyhow!("room_rejected")) });
            let respond = async {
                let apply = requests.recv().await.unwrap();
                control.video_settings.send_replace(previous);
                apply.result.send(Ok(VideoCodec::Vp8)).unwrap();
                let undo = requests.recv().await.unwrap();
                assert!(matches!(undo.change, VideoChange::Quality(value) if value == next));
                let failure = anyhow!("private provider detail").context(crate::capture::EncoderConfigurationFailed);
                undo.result.send(Err(failure)).unwrap();
            };
            let (result, ()) = tokio::join!(change, respond);
            let error = result.unwrap_err();
            assert_eq!(error.to_string(), "capture_quality_rollback_failed");
            assert_eq!(error.root_cause().to_string(), "room_rejected");
            assert_eq!(control.settings(), previous);

            let (accepted, reply) = oneshot::channel();
            let retired = control.configure_published_video(previous, async { reply.await? });
            tokio::pin!(retired);
            let request = tokio::select! {
                request = requests.recv() => request.unwrap(),
                result = &mut retired => panic!("missing last apply: {result:?}"),
            };
            let VideoChange::Quality(value) = request.change else { panic!("expected quality request") };
            control.video_settings.send_replace(value);
            request.result.send(Ok(VideoCodec::Vp8)).unwrap();
            let queued = control.configure_encoding(VideoCodecMode::Auto, EncodingExecution::Auto, None);
            let waiting = control.configure_video(next);
            tokio::pin!(queued, waiting);
            assert!(futures_util::poll!(&mut queued).is_pending());
            assert!(futures_util::poll!(&mut waiting).is_pending());
            control.stop(); // Stop and replacement retire this exact Control.
            assert!(!audio.is_stopped(), "picture retirement must retain the share mixer");
            accepted.send(Ok(())).unwrap();
            assert_eq!(retired.await.unwrap_err().to_string(), "capture_unavailable");
            let queued_request = requests.try_recv().unwrap();
            assert!(matches!(queued_request.change, VideoChange::Encoding(..)));
            assert!(matches!(requests.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
            // Once the actor exits, both callers settle, including the one waiting for a slot.
            drop(queued_request);
            drop(requests);
            assert_eq!(queued.await.unwrap_err().to_string(), "capture_unavailable");
            assert_eq!(waiting.await.unwrap_err().to_string(), "capture_unavailable");
            audio.stop();
            audio_task.await?;
            Ok::<_, anyhow::Error>(())
        }).await??;
        Ok(())
    }

    #[test]
    fn source_audio_settings_update_the_same_stereo_opus_encoder() -> Result<()> {
        use crate::peer::SourceAudioSettings;
        let mut encoder = rusty_opus::OpusEncoder::new(48_000, 2, rusty_opus::Application::Audio)?;
        encoder.use_cbr = true;
        let mut decoder = rusty_opus::OpusDecoder::new(48_000, 2)?;
        let mut encoded = [0u8; 1500];
        let mut decoded = [0.0f32; 1920];
        let mut energy = Vec::new();
        let mut frame_index = 0usize;
        for (bitrate, gain) in [
            (64_000, 1.0),
            (192_000, 0.5),
            (128_000, 0.0),
            (128_000, 2.0),
        ] {
            let settings = SourceAudioSettings { bitrate, gain };
            settings.validate()?;
            let mut sum = [0.0f64; 2];
            for frame in 0..12 {
                let mut pcm = [0.0; 1920];
                for (index, pair) in pcm.chunks_exact_mut(2).enumerate() {
                    let at = (frame_index * 960 + index) as f32 / 48_000.0;
                    pair[0] = (at * 440.0 * std::f32::consts::TAU).sin() * 0.1;
                    pair[1] = (at * 880.0 * std::f32::consts::TAU).sin() * 0.2;
                }
                let length = encode_audio(&mut encoder, &mut pcm, settings, &mut encoded)?;
                assert_eq!(length, bitrate as usize / 400);
                assert_eq!(decoder.decode(&encoded[..length], 960, &mut decoded)?, 960);
                if frame >= 4 {
                    for pair in decoded.chunks_exact(2) {
                        sum[0] += (pair[0] as f64).powi(2);
                        sum[1] += (pair[1] as f64).powi(2);
                    }
                }
                frame_index += 1;
            }
            energy.push(sum);
        }
        for channel in 0..2 {
            assert!((0.15..0.4).contains(&(energy[1][channel] / energy[0][channel])));
            assert!(energy[2][channel] < energy[0][channel] * 0.0001);
            assert!((3.0..5.0).contains(&(energy[3][channel] / energy[0][channel])));
        }
        assert!(energy[0][1] > energy[0][0] * 2.0);
        for settings in [
            SourceAudioSettings {
                bitrate: 5_999,
                gain: 1.0,
            },
            SourceAudioSettings {
                bitrate: 320_001,
                gain: 1.0,
            },
            SourceAudioSettings {
                bitrate: 128_000,
                gain: f32::NAN,
            },
            SourceAudioSettings {
                bitrate: 128_000,
                gain: 2.01,
            },
        ] {
            assert!(settings.validate().is_err());
        }
        Ok(())
    }

    #[test]
    fn audio_packets_and_reports_keep_the_shared_capture_clock_across_pcm_gaps() -> Result<()> {
        let epoch = Instant::now();
        let clock = SystemInstant::now(epoch);
        let publication = Uuid::new_v4();
        let mut audio = RtpSource::new(
            Uuid::from_u128(1 << 96),
            publication,
            crate::peer::codec(),
            111,
            epoch,
            clock,
        )?;
        let mut video = RtpSource::new(
            Uuid::from_u128(2 << 96),
            publication,
            RtpCodec {
                mime_type: "video/H264".into(),
                clock_rate: 90_000,
                ..Default::default()
            },
            102,
            epoch,
            clock,
        )?;
        let mut encoder = rusty_opus::OpusEncoder::new(48_000, 2, rusty_opus::Application::Audio)?;
        encoder.bitrate_bps = 128_000;
        encoder.use_cbr = true;
        let mut pcm = [0.0; 1920];
        for (index, frame) in pcm.chunks_exact_mut(2).enumerate() {
            frame[0] = (index as f32 * 0.1).sin() * 0.2;
            frame[1] = (index as f32 * 0.07).sin() * 0.2;
        }
        let mut encoded = [0u8; 1500];
        let length = encoder.encode(&pcm, 960, &mut encoded)?;
        assert_eq!(length, 320);
        let at = |millis| epoch + Duration::from_millis(millis);
        let first_audio = audio.packetizer.packetize_audio(encoded[..length].to_vec(), at(100), 0)?;
        let second_audio = audio.packetizer.packetize_audio(encoded[..length].to_vec(), at(120), 960)?;
        let after_gap = audio.packetizer.packetize_audio(encoded[..length].to_vec(), at(180), 3840)?;
        assert_eq!(
            second_audio[0]
                .header
                .timestamp
                .wrapping_sub(first_audio[0].header.timestamp),
            960
        );
        assert_eq!(
            after_gap[0]
                .header
                .timestamp
                .wrapping_sub(second_audio[0].header.timestamp),
            2880
        );
        let first_video = video
            .packetizer
            .packetize(vec![0x65, 1, 2, 3], at(100), None)?;
        let last_video = video
            .packetizer
            .packetize(vec![0x65, 4, 5, 6], at(180), None)?;
        assert_eq!(
            last_video[0]
                .header
                .timestamp
                .wrapping_sub(first_video[0].header.timestamp),
            7200
        );
        let SourceFeed::Rtp {
            report: audio_report,
            ..
        } = &audio.source.feed
        else {
            unreachable!()
        };
        let SourceFeed::Rtp {
            report: video_report,
            ..
        } = &video.source.feed
        else {
            unreachable!()
        };
        let audio_report = audio_report.lock().unwrap().clone().unwrap();
        let video_report = video_report.lock().unwrap().clone().unwrap();
        assert_eq!(audio_report.0.ntp_time, video_report.0.ntp_time);
        assert_eq!(audio_report.1, at(180));
        assert_eq!(audio_report.0.rtp_time, after_gap[0].header.timestamp);
        assert_ne!(audio.source.id, video.source.id);
        let mut decoder = rusty_opus::OpusDecoder::new(48_000, 2)?;
        assert_eq!(decoder.decode(&first_audio[0].payload, 960, &mut pcm)?, 960);
        assert!(pcm.iter().all(|sample| sample.is_finite()));
        Ok(())
    }
}
