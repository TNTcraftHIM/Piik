//! Native capture producers, independent of rooms and RTP.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderImplementation {
    pub provider: Option<String>,
    pub execution: ActualEncoderExecution,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ActualEncoderExecution {
    Hardware,
    Software,
}

#[cfg(any(feature = "capture", test))]
mod source_thread;
mod preview;
pub use preview::{preview, MAX_PREVIEW_BYTES};
#[cfg(all(feature = "capture", windows))]
mod picker;
#[cfg(feature = "capture")]
mod catalog;
#[cfg(feature = "capture")]
pub use catalog::{catalog, Catalog};
#[cfg(all(feature = "capture", target_os = "android"))]
mod android;
#[cfg(any(test, all(feature = "capture", target_os = "android")))]
#[path = "android/projection_cadence.rs"]
mod projection_cadence;
#[cfg(any(test, all(feature = "capture", target_os = "android")))]
#[path = "android/audio_clock.rs"]
mod audio_clock;
#[cfg(all(feature = "capture", target_os = "android"))]
pub use android::{
    audio_capabilities, microphones, targets, AudioCapture, AudioControl, Capture, Control,
    Encoding, EncodingControl,
};

/// Foreground handoff supplied by the installed App, separate from capture consent.
pub fn activation_url() -> anyhow::Result<Option<String>> {
    #[cfg(all(feature = "capture", target_os = "android"))]
    return android::activation_url().map(Some);
    #[cfg(not(all(feature = "capture", target_os = "android")))]
    Ok(None)
}

pub fn capture_cursor_control() -> bool {
    #[cfg(all(feature = "capture", target_os = "windows"))]
    return windows::capture_cursor_control();
    #[cfg(not(all(feature = "capture", target_os = "windows")))]
    false
}

pub fn capture_border_control() -> bool {
    #[cfg(all(feature = "capture", target_os = "windows"))]
    return windows::capture_border_control();
    #[cfg(not(all(feature = "capture", target_os = "windows")))]
    false
}

/// Whether the system chooses the screen or window, so `targets` lists its one picker and no source of its own.
pub fn system_picker() -> bool {
    cfg!(all(feature = "capture", any(target_os = "android", target_os = "linux")))
}
#[cfg(any(feature = "capture", test))]
mod adaptation;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod audio;
#[cfg(any(feature = "capture", test))]
mod cadence;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod converter;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod decoder;
#[cfg(all(feature = "capture", any(target_os = "windows", target_os = "linux")))]
mod decoder_sps;
#[cfg(any(feature = "capture", test))]
mod encode_usage;
#[cfg(any(
    all(feature = "capture", any(target_os = "android", target_os = "macos")),
    test
))]
mod encoding;
#[cfg(any(feature = "capture", test))]
mod frame_dropper;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod frames;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod gpu;
#[cfg(all(feature = "capture", target_os = "linux"))]
mod linux;
#[cfg(any(test, all(feature = "capture", target_os = "linux")))]
#[path = "linux/rates.rs"]
mod linux_rates;
#[cfg(all(feature = "capture", target_os = "macos"))]
mod macos;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod mf;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod mf_common;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod mf_software;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod output;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod process;
#[cfg(feature = "capture")]
mod qp;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod sdr;
#[cfg(all(feature = "capture", any(target_os = "windows", target_os = "macos")))]
mod aom_software;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod software;
#[cfg(all(feature = "capture", any(windows, target_os = "android", target_os = "macos", target_os = "linux")))]
mod processing_feedback;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod vp8;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod vp8_decoder;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod windows;
#[cfg(all(feature = "capture", target_os = "windows"))]
mod worker;
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use audio::{audio_capabilities, microphones, render_endpoints, AudioCapture, AudioControl};
#[cfg(all(feature = "capture", target_os = "windows"))]
pub(crate) use decoder::Decoder;
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use frames::Control;
#[cfg(all(feature = "capture", target_os = "windows"))]
pub(crate) use frames::{Frames, SourceFailure};
#[cfg(all(feature = "capture", target_os = "linux"))]
pub use linux::{
    audio_capabilities, microphones, targets, AudioCapture, AudioControl, Capture, Control,
    Encoding, EncodingControl,
};
#[cfg(all(feature = "capture", target_os = "linux"))]
pub(crate) use linux::{decoder, Frames};
#[cfg(all(feature = "capture", target_os = "macos"))]
pub use macos::{
    audio_capabilities, microphones, targets, AudioCapture, AudioControl, Capture, Control,
    Encoding, EncodingControl,
};
#[cfg(all(feature = "capture", target_os = "macos"))]
pub(crate) use macos::{Decoder, Frames};
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use process::{Encoding, EncodingControl};
#[cfg(feature = "capture")]
pub(crate) use adaptation::LimitationReading;
#[cfg(all(feature = "capture", test))]
pub(crate) use adaptation::{LimitationDurations, LimitationObservation};
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use windows::targets;
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use windows::{Capture, CaptureSupportFailure};
#[cfg(all(feature = "capture", target_os = "windows"))]
pub use worker::worker_entry;

/// Keep this guard at the process entry point, outside the async runtime.
/// WinRT caches agile factories across captures; their MTA must outlive every
/// worker, including the idle gaps between captures and capability probes.
pub struct Runtime {
    #[cfg(all(feature = "capture", target_os = "windows"))]
    mta: ::windows::Win32::System::Com::CO_MTA_USAGE_COOKIE,
}
impl Runtime {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            #[cfg(all(feature = "capture", target_os = "windows"))]
            mta: unsafe { ::windows::Win32::System::Com::CoIncrementMTAUsage()? },
        })
    }
}
#[cfg(all(feature = "capture", target_os = "windows"))]
impl Drop for Runtime {
    fn drop(&mut self) {
        let _ = unsafe { ::windows::Win32::System::Com::CoDecrementMTAUsage(self.mta) };
    }
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCapabilities {
    pub process_audio: bool,
    pub process_audio_exclusion: bool,
    pub system_audio: bool,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct AudioDevice {
    pub id: String,
    pub label: String,
}

#[cfg(not(feature = "capture"))]
pub fn microphones() -> anyhow::Result<Vec<AudioDevice>> {
    anyhow::bail!("microphone_unavailable")
}

#[cfg(not(feature = "capture"))]
pub fn audio_capabilities() -> AudioCapabilities {
    AudioCapabilities::default()
}

#[derive(Debug)]
pub struct AudioFrame {
    /// Continuity segment within this capture's lifetime.
    pub segment: u64,
    /// First per-channel sample frame in this segment, at 48 kHz.
    pub sample_position: u64,
    /// 960 interleaved stereo sample frames (20 ms at 48 kHz).
    pub samples: Vec<f32>,
    /// The first sample's capture time, never buffer delivery time.
    pub presentation_time: std::time::Instant,
}

#[cfg(any(test, all(feature = "capture", any(target_os = "windows", target_os = "linux", target_os = "macos"))))]
#[derive(Default)]
pub(crate) struct AudioPosition {
    segment: u64,
    next: u64,
}

#[cfg(any(test, all(feature = "capture", any(target_os = "windows", target_os = "linux", target_os = "macos"))))]
impl AudioPosition {
    pub fn skip(&mut self, samples: u64) {
        self.next += samples;
    }
    pub fn discontinuity(&mut self) {
        self.segment += 1;
        self.next = 0;
    }
    pub fn frame(
        &mut self,
        samples: Vec<f32>,
        presentation_time: std::time::Instant,
    ) -> AudioFrame {
        let frame = AudioFrame {
            segment: self.segment,
            sample_position: self.next,
            samples,
            presentation_time,
        };
        self.next += frame.samples.len() as u64 / 2;
        frame
    }
}

#[cfg(all(
    feature = "capture",
    any(target_os = "windows", target_os = "linux", target_os = "macos")
))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Format {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

/// WGC and WASAPI both timestamp capture in QPC units of 100 ns.
#[cfg(all(feature = "capture", target_os = "windows"))]
#[derive(Clone, Copy)]
struct CaptureClock {
    frequency: i64,
    qpc: i64,
    instant: std::time::Instant,
}
#[cfg(all(feature = "capture", target_os = "windows"))]
impl CaptureClock {
    fn new() -> anyhow::Result<Self> {
        let mut frequency = 0;
        let mut ticks = 0;
        unsafe {
            ::windows::Win32::System::Performance::QueryPerformanceFrequency(&mut frequency)?;
            ::windows::Win32::System::Performance::QueryPerformanceCounter(&mut ticks)?;
        }
        Ok(Self {
            frequency,
            qpc: ((ticks as i128) * 10_000_000 / frequency as i128) as i64,
            instant: std::time::Instant::now(),
        })
    }
    fn now(&self) -> anyhow::Result<i64> {
        let mut ticks = 0;
        unsafe { ::windows::Win32::System::Performance::QueryPerformanceCounter(&mut ticks)? };
        Ok(((ticks as i128) * 10_000_000 / self.frequency as i128) as i64)
    }
    fn instant(&self, qpc: i64) -> std::time::Instant {
        let delta = qpc - self.qpc;
        let duration = std::time::Duration::from_nanos(delta.unsigned_abs() * 100);
        if delta >= 0 {
            self.instant + duration
        } else {
            self.instant - duration
        }
    }
    // Invert this exact capture anchor, not an encoding/IPC delivery timestamp.
    fn presentation_qpc(&self, time: std::time::Instant) -> i64 {
        if time >= self.instant {
            self.qpc + (time.duration_since(self.instant).as_nanos() / 100) as i64
        } else {
            self.qpc - (self.instant.duration_since(time).as_nanos() / 100) as i64
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Window,
    Display,
    Picker,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodec {
    H264,
    Vp8,
    #[cfg(feature = "capture")]
    Av1,
    #[cfg(feature = "capture")]
    Hevc { main_tier_ceiling: u8 },
}
#[cfg(feature = "capture")]
// ITU-T H.265 Annex A, Tables A.8 and A.9: Main tier, Main profile.
// (level_idc, MaxLumaPs, MaxLumaSr, MaxBR in kbit/s).
const HEVC_LEVEL_LIMITS: &[(u8, u64, u64, u32)] = &[
    (30, 36_864, 552_960, 128), (60, 122_880, 3_686_400, 1_500),
    (63, 245_760, 7_372_800, 3_000), (90, 552_960, 16_588_800, 6_000),
    (93, 983_040, 33_177_600, 10_000), (120, 2_228_224, 66_846_720, 12_000),
    (123, 2_228_224, 133_693_440, 20_000), (150, 8_912_896, 267_386_880, 25_000),
    (153, 8_912_896, 534_773_760, 40_000), (156, 8_912_896, 1_069_547_520, 60_000),
    (180, 35_651_584, 1_069_547_520, 60_000), (183, 35_651_584, 2_139_095_040, 120_000),
    (186, 35_651_584, 4_278_190_080, 240_000),
];
#[cfg(all(windows, feature = "capture"))]
fn hevc_max_bitrate(level: u8) -> Option<u32> {
    HEVC_LEVEL_LIMITS.iter().find(|row| row.0 == level).map(|row| row.3 * 1000)
}
#[cfg(feature = "capture")]
fn hevc_level(settings: Settings, ceiling: u8) -> Option<u8> {
    let area = u64::from(settings.width) * u64::from(settings.height);
    let edge = u64::from(settings.width.max(settings.height));
    HEVC_LEVEL_LIMITS.iter().find_map(|&(id, picture, rate, kbps)| {
        (id <= ceiling && area <= picture && edge * edge <= 8 * picture
            && area * u64::from(settings.fps) <= rate && settings.bitrate <= kbps * 1000)
            .then_some(id)
    })
}

#[cfg(feature = "capture")]
pub(crate) fn hevc_worker_codec(codec: VideoCodec, source: Settings) -> VideoCodec {
    match codec {
        VideoCodec::Hevc { main_tier_ceiling } => VideoCodec::Hevc {
            main_tier_ceiling: hevc_level(source, main_tier_ceiling).unwrap_or(main_tier_ceiling),
        },
        other => other,
    }
}

#[cfg(all(test, feature = "capture"))]
#[test]
fn hevc_worker_level_covers_later_source_grants() {
    let source = Settings {
        width: 1920, height: 1080, fps: 30, bitrate: 15_000_000,
        degradation_preference: DegradationPreference::Balanced,
    };
    let codec = hevc_worker_codec(VideoCodec::Hevc { main_tier_ceiling: 123 }, source);
    let VideoCodec::Hevc { main_tier_ceiling } = codec else { unreachable!() };
    assert_eq!(main_tier_ceiling, 123);
    assert_eq!(hevc_level(Settings { bitrate: 5_000_000, ..source }, main_tier_ceiling), Some(120));
    assert_eq!(hevc_level(source, main_tier_ceiling), Some(123));
    assert_eq!(hevc_level(Settings { bitrate: 21_000_000, ..source }, main_tier_ceiling), None);
}

impl VideoCodec {
    /// App-Link names a family. The negotiated HEVC level belongs to the media path.
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Vp8 => "vp8",
            #[cfg(feature = "capture")]
            Self::Av1 => "av1",
            #[cfg(feature = "capture")]
            Self::Hevc { .. } => "hevc",
        }
    }

    pub const fn supported(self) -> bool {
        #[cfg(feature = "capture")]
        if matches!(self, Self::Av1 | Self::Hevc { .. }) {return false;} // Optional formats require platform encoder discovery.
        cfg!(feature = "capture")
            && (matches!(self, Self::H264)
                || cfg!(any(target_os = "windows", target_os = "android")))
    }
}

#[cfg(any(feature = "capture", test))]
fn h264_max_axis_macroblocks(max_fs: u32) -> u32 {
    (8 * max_fs).isqrt()
}

#[cfg(any(feature = "capture", test))]
impl VideoCodec {
    /// Constrain this encoder's fitted output format. Source-timed transcodes supply
    /// None because their nominal FPS is a decoder hint, not a capture request.
    fn encoding_settings(self, requested: Settings, capture_fps: Option<u32>) -> (Settings, Option<u32>) {
        if self != Self::H264 {
            return (requested, capture_fps);
        }
        let limits = h264_reader::nal::sps::Level::L5_2.limits().unwrap();
        let mut frame_budget = limits.max_fs;
        if requested.degradation_preference == DegradationPreference::MaintainFramerate {
            if let Some(fps) = capture_fps {
                frame_budget = frame_budget.min((limits.max_mbps / fps).max(1));
            }
        }

        // Preserve the source aspect and account for partial edge macroblocks.
        let longest = requested.width.max(requested.height);
        let fit = |edge: u32| {
            let even = |pixels: u32| {
                let scaled = u64::from(pixels) * u64::from(edge) / u64::from(longest);
                (scaled as u32 & !1).max(2)
            };
            (even(requested.width), even(requested.height))
        };
        let macroblocks = |(width, height): (u32, u32)| width.div_ceil(16) * height.div_ceil(16);
        let mut hi = longest.min(h264_max_axis_macroblocks(limits.max_fs) * 16) / 2;
        let mut lo = 1;
        if macroblocks(fit(hi * 2)) > frame_budget {
            while lo < hi {
                let mid = lo + (hi - lo).div_ceil(2);
                if macroblocks(fit(mid * 2)) <= frame_budget {
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
        }
        let (width, height) = fit(hi * 2);
        let level_fps = limits.max_mbps / macroblocks((width, height));
        let admission_fps = capture_fps.map_or(level_fps, |fps| fps.min(level_fps));
        let settings = Settings {
            width,
            height,
            fps: requested.fps.min(admission_fps),
            ..requested
        };
        (settings, Some(admission_fps))
    }
}

fn floor_codecs() -> anyhow::Result<Vec<VideoCodec>> {
    #[cfg(all(feature = "capture", target_os = "linux"))]
    if !linux::encoding_available()? {
        return Ok(Vec::new());
    }
    Ok([VideoCodec::H264, VideoCodec::Vp8]
        .into_iter()
        .filter(|codec| codec.supported())
        .collect())
}

#[cfg(all(feature = "capture", target_os = "windows"))]
const WINDOWS_HEVC: VideoCodec = VideoCodec::Hevc { main_tier_ceiling: 30 };

pub fn video_codecs() -> anyhow::Result<Vec<VideoCodec>> {
    let mut codecs = floor_codecs()?;
    #[cfg(feature = "capture")]
    if !codecs.is_empty() {
        #[cfg(target_os = "windows")]
        {
            codecs.push(VideoCodec::Av1); // libaom is bundled.
            if mf::has_encoder(None, WINDOWS_HEVC).unwrap_or(false) { codecs.push(WINDOWS_HEVC); }
        }
        #[cfg(any(target_os = "android", target_os = "linux", target_os = "macos"))]
        {
            #[cfg(target_os = "android")] use android::platform_video_codecs;
            #[cfg(target_os = "linux")] use linux::platform_video_codecs;
            #[cfg(target_os = "macos")] use macos::platform_video_codecs;
            codecs.extend(platform_video_codecs(EncodingExecution::Auto)?.into_iter().filter(|codec| codec.is_picture_candidate()));
        }
    }
    Ok(codecs)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodecMode {
    #[default]
    #[serde(alias = "adaptive")]
    Auto,
    H264,
    Vp8,
    // Existing pages request an optional picture above a compatible stream.
    Av1,
    Hevc,
    // Distinct values keep older Apps from mistaking a lock for a preference.
    #[serde(rename = "strictAv1")]
    StrictAv1,
    #[serde(rename = "strictHevc")]
    StrictHevc,
}

/// Local encoder execution intent, independent of its codec family.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EncodingExecution {
    #[default]
    Auto,
    Hardware,
    Software,
    #[serde(rename = "hardwareOnly")]
    HardwareOnly,
}

impl EncodingExecution {
    pub fn validate(self, mode: VideoCodecMode) -> anyhow::Result<()> {
        let available = match self {
            Self::Auto | Self::Hardware => return Ok(()),
            Self::Software => software_video_codecs()?,
            Self::HardwareOnly => {
                anyhow::ensure!(mode.strict_codec().is_some(), "unsupported_encoding_execution");
                hardware_video_codecs(None)?
            }
        };
        anyhow::ensure!(mode.can_start_with(&available), "unsupported_encoding_execution");
        Ok(())
    }
}

#[cfg(all(feature = "capture", target_os = "windows"))]
fn windows_hardware_codecs(
    catalog: Option<&[VideoCodec]>,
    mut probe: impl FnMut(VideoCodec) -> anyhow::Result<bool>,
) -> Vec<VideoCodec> {
    [VideoCodec::H264, VideoCodec::Av1, WINDOWS_HEVC]
        .into_iter()
        .filter(|codec| match (catalog, codec) {
            // HEVC is the only Windows format whose availability already proves hardware support.
            (Some(available), VideoCodec::Hevc { .. }) => available.contains(codec),
            _ => probe(*codec).unwrap_or(false),
        })
        .collect()
}

fn hardware_video_codecs(_catalog: Option<&[VideoCodec]>) -> anyhow::Result<Vec<VideoCodec>> {
    #[cfg(all(feature = "capture", target_os = "windows"))]
    {
        // Enumeration is advisory. The selected adapter and its first frame are authoritative.
        Ok(windows_hardware_codecs(_catalog, |codec| mf::has_encoder(None, codec)))
    }
    #[cfg(all(feature = "capture", target_os = "linux"))]
    { linux::platform_video_codecs(EncodingExecution::HardwareOnly) }
    #[cfg(all(feature = "capture", target_os = "android"))]
    { android::platform_video_codecs(EncodingExecution::HardwareOnly) }
    #[cfg(all(feature = "capture", target_os = "macos"))]
    { macos::platform_video_codecs(EncodingExecution::HardwareOnly) }
    #[cfg(not(all(feature = "capture", any(target_os = "windows", target_os = "linux", target_os = "android", target_os = "macos"))))]
    { Ok(Vec::new()) }
}

/// Optional software execution choices, established from actual local components.
pub fn software_video_codecs() -> anyhow::Result<Vec<VideoCodec>> {
    #[cfg(all(feature = "capture", target_os = "windows"))]
    {
        return Ok(windows_software_codecs(mf_software::available()));
    }
    #[cfg(all(feature = "capture", target_os = "linux"))]
    return linux::platform_video_codecs(EncodingExecution::Software);
    #[cfg(all(feature = "capture", target_os = "android"))]
    return android::platform_video_codecs(EncodingExecution::Software);
    #[cfg(all(feature = "capture", target_os = "macos"))]
    return macos::platform_video_codecs(EncodingExecution::Software);
    #[cfg(not(all(feature = "capture", any(target_os = "windows", target_os = "linux", target_os = "android", target_os = "macos"))))]
    Ok(Vec::new())
}

#[cfg(all(feature = "capture", target_os = "windows"))]
fn windows_software_codecs(h264: anyhow::Result<bool>) -> Vec<VideoCodec> {
    match h264 {
        Ok(true) => return vec![VideoCodec::H264, VideoCodec::Vp8, VideoCodec::Av1],
        Ok(false) => {}
        Err(error) => log::warn!(target: "piik.capture", "Software H264 probe failed: {error}"),
    }
    vec![VideoCodec::Vp8, VideoCodec::Av1]
}

impl VideoCodecMode {
    pub fn strict_codec(self) -> Option<piik_core::wire::StrictCodec> {
        use piik_core::wire::StrictCodec;
        match self {
            Self::H264 => Some(StrictCodec::H264),
            Self::Vp8 => Some(StrictCodec::Vp8),
            Self::StrictAv1 => Some(StrictCodec::Av1),
            Self::StrictHevc => Some(StrictCodec::H265),
            Self::Auto | Self::Av1 | Self::Hevc => None,
        }
    }

    fn can_start_with(self, available: &[VideoCodec]) -> bool {
        if let Some(family) = self.strict_codec() {
            return available.iter().any(|codec| match family {
                piik_core::wire::StrictCodec::H264 => *codec == VideoCodec::H264,
                piik_core::wire::StrictCodec::Vp8 => *codec == VideoCodec::Vp8,
                piik_core::wire::StrictCodec::Av1 => codec.wire_name() == "av1",
                piik_core::wire::StrictCodec::H265 => codec.wire_name() == "hevc",
            });
        }
        available.iter().any(|c| matches!(c, VideoCodec::H264 | VideoCodec::Vp8))
            && (self == Self::Auto || available.iter().any(|c| self.allows_picture(*c)))
    }

    pub(crate) fn allows_picture(self, codec: VideoCodec) -> bool {
        #[cfg(feature = "capture")]
        { matches!((self, codec), (Self::Av1, VideoCodec::Av1)
            | (Self::Hevc, VideoCodec::Hevc { .. })) }
        #[cfg(not(feature = "capture"))]
        { let _ = codec; false }
    }

    #[cfg(feature = "capture")]
    pub(crate) fn flexible_floor(self) -> bool { self.strict_codec().is_none() }

    #[cfg(feature = "capture")]
    pub(crate) fn candidates(self, baseline: VideoCodec, execution: EncodingExecution) -> Vec<VideoCodec> {
        let mut candidates = vec![baseline];
        if self.flexible_floor() {
            let available = if execution == EncodingExecution::Software { software_video_codecs() } else { floor_codecs() };
            if let Ok(available) = available {
                candidates.extend(available.into_iter().filter(|c| *c != baseline && (!c.is_picture_candidate() || self.allows_picture(*c))));
            }
            if matches!(self, Self::Av1 | Self::Hevc) && matches!(execution, EncodingExecution::Auto | EncodingExecution::Hardware) {
                if let Ok(software) = software_video_codecs() {
                    candidates.extend(software.into_iter().filter(|c| self.allows_picture(*c)));
                }
            }
        }
        candidates
    }

    #[cfg(feature = "capture")]
    pub(crate) fn initial(self) -> VideoCodec {
        match self {
            Self::Auto | Self::Av1 | Self::Hevc | Self::H264 => VideoCodec::H264,
            Self::Vp8 => VideoCodec::Vp8,
            Self::StrictAv1 => VideoCodec::Av1,
            Self::StrictHevc => VideoCodec::Hevc { main_tier_ceiling: HEVC_LEVEL_LIMITS.last().unwrap().0 },
        }
    }
}

/// Starting a different codec would need the same missing App executable.
#[derive(Debug)]
pub struct WorkerExecutableMissing;

impl std::fmt::Display for WorkerExecutableMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("capture_worker_executable_missing")
    }
}

impl std::error::Error for WorkerExecutableMissing {}

/// A provider could not start with the selected video settings. Only the
/// stable code crosses the App bridge. The underlying cause stays local.
#[derive(Debug)]
pub struct EncoderConfigurationFailed;

impl std::fmt::Display for EncoderConfigurationFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("capture_encoder_configuration_failed")
    }
}

/// One decoded Native capture request. The driver resolves source audio after
/// admitting the capture or its replacement.
pub struct CaptureOptions {
    pub target: Target,
    pub settings: Settings,
    pub codec_mode: VideoCodecMode,
    pub encoding_execution: EncodingExecution,
    pub audio: bool,
    pub exclude_audio: Option<Target>,
    /// Resolved by the owning native window, never accepted from a webpage.
    pub audio_process: std::result::Result<Option<AudioProcess>, String>,
    pub render_endpoint_id: Option<String>,
    pub show_capture_border: bool,
    pub show_cursor: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AudioProcess {
    pub pid: u32,
    pub creation_time: u64,
}

#[cfg(all(feature = "capture", target_os = "windows"))]
impl AudioProcess {
    pub fn current(pid: u32) -> anyhow::Result<Self> {
        Ok(Self { pid, creation_time: windows::creation_time(pid)? })
    }
}

#[derive(Debug)]
pub(crate) enum AudioScope {
    Off,
    Source(std::result::Result<Option<AudioProcess>, String>),
    ExcludeProcessTree(Target, std::result::Result<Option<AudioProcess>, String>),
    RenderEndpoint(String),
}

impl AudioScope {
    pub(crate) fn from_request(
        target: &Target,
        enabled: bool,
        excluded: Option<Target>,
        endpoint: Option<String>,
        process: std::result::Result<Option<AudioProcess>, String>,
    ) -> anyhow::Result<Self> {
        let explicit = cfg!(target_os = "windows") && enabled && target.kind == TargetKind::Display;
        if let Some(window) = excluded {
            anyhow::ensure!(explicit && window.kind == TargetKind::Window, "audio exclusion unavailable");
            anyhow::ensure!(endpoint.is_none(), "render endpoint unavailable");
            return Ok(Self::ExcludeProcessTree(window, process));
        }
        if let Some(id) = endpoint {
            anyhow::ensure!(explicit && !id.is_empty(), "render endpoint unavailable");
            return Ok(Self::RenderEndpoint(id));
        }
        Ok(if enabled { Self::Source(process) } else { Self::Off })
    }

    pub(crate) fn required(&self) -> bool {
        matches!(self, Self::ExcludeProcessTree(..) | Self::RenderEndpoint(_))
    }
}

/// The existing picker identity. Window handles are fenced by process creation.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub kind: TargetKind,
    pub source_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation_time: Option<String>,
}
impl Target {
    fn title_for(&self, max_utf16_units: usize) -> String {
        let mut units = 0;
        self.title
            .trim()
            .chars()
            .take_while(|ch| {
                units += ch.len_utf16();
                units <= max_utf16_units
            })
            .collect()
    }

    pub fn with_catalog_title(mut self) -> Self {
        // The App control wire accepts up to 4096 UTF-16 units per source label.
        self.title = self.title_for(4096);
        if self.title.is_empty() {
            self.title = match self.kind {
                TargetKind::Window => "Window".into(),
                TargetKind::Display => "Display".into(),
                TargetKind::Picker => "Screen or window".into(),
            };
        }
        self
    }

    pub(crate) fn screen_source(&self) -> piik_core::wire::ScreenSource {
        let named = self.kind == TargetKind::Window
            || (cfg!(target_os = "windows") && self.kind == TargetKind::Display);
        let name = self.title_for(piik_core::wire::NAME_UTF16_LIMIT);
        piik_core::wire::ScreenSource {
            kind: piik_core::wire::ScreenSourceKind::screen(),
            name: (named && !name.is_empty()).then_some(name),
        }
    }

    pub(crate) fn same_source(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.source_id == other.source_id
            && self.pid == other.pid
            && self.creation_time == other.creation_time
    }
}
fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// Keyframes are sent on request. This interval only bounds an encoder's own
/// reference chain and follows stock WebRTC: 3,000 frames for libvpx and
/// OpenH264 (`api/video_codecs/video_encoder.cc`) and for Chromium's Media
/// Foundation encoder (`kDefaultGOPLength`).
#[cfg(all(feature = "capture", any(target_os = "windows", target_os = "linux")))]
const KEYFRAME_INTERVAL_FRAMES: u32 = 3000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Settings {
    #[serde(rename = "degradationPreference")]
    pub degradation_preference: DegradationPreference,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
}
pub use piik_core::wire::DegradationPreference;
impl From<Settings> for piik_core::wire::VideoSettings {
    fn from(settings: Settings) -> Self {
        Self {
            strict_codec: None,
            ceiling: piik_core::wire::VideoCeiling {
                resolution: piik_core::wire::VideoResolution {
                    width: settings.width,
                    height: settings.height,
                },
                max_framerate: settings.fps as f64,
                max_bitrate: settings.bitrate,
            },
            degradation_preference: settings.degradation_preference,
        }
    }
}
#[cfg(any(test, all(feature = "capture", any(target_os = "linux", target_os = "macos"))))]
pub(super) struct FramerateRequest {
    pub fps: u32,
    pub result: tokio::sync::oneshot::Sender<anyhow::Result<()>>,
}
impl Settings {
    /// Match the shared screen profile's half-size, same-FPS simulcast encoding.
    #[cfg(any(feature = "capture", test))]
    pub(crate) fn lower_layer(self) -> Self {
        Self {
            width: (self.width / 2 & !1).max(2),
            height: (self.height / 2 & !1).max(2),
            bitrate: self.bitrate.min((self.bitrate / 4).max(150_000)),
            ..self
        }
    }

    /// Fit within the source's natural pixel size and this encoding's ceiling.
    pub fn fitted(self, width: f64, height: f64) -> Self {
        let scale = (self.width as f64 / width)
            .min(self.height as f64 / height)
            .min(1.0);
        Self {
            width: ((width * scale) as u32 & !1).max(2),
            height: ((height * scale) as u32 & !1).max(2),
            ..self
        }
    }

    pub fn validate(self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.width > 0
                && self.height > 0
                && self.width % 2 == 0
                && self.height % 2 == 0
                && self.width <= i32::MAX as u32
                && self.height <= i32::MAX as u32,
            "capture dimensions must be positive even rectangle dimensions"
        );
        anyhow::ensure!(
            self.fps > 0 && self.bitrate > 0,
            "capture fps and bitrate must be positive"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn h264_ceiling_survives_window_growth_and_keeps_source_timing() {
        let requested = super::Settings {
            width: 3840, height: 2160, fps: 120, bitrate: 80_000_000,
            degradation_preference: super::DegradationPreference::MaintainResolution,
        };
        let (effective, rate) = super::VideoCodec::H264.encoding_settings(requested, Some(120));
        assert_eq!((effective.width, effective.height, effective.fps, rate), (3840, 2160, 64, Some(64)));
        assert_eq!(effective.bitrate, requested.bitrate);
        for (w, h, fps) in [(640., 360., 120), (3840., 2160., 64), (640., 360., 120)] {
            let fitted = requested.fitted(w, h);
            let (configured, cap) = super::VideoCodec::H264.encoding_settings(fitted, Some(120));
            assert_eq!((configured.fps, cap), (fps, Some(fps)));
        }
        let wide = super::Settings { degradation_preference: super::DegradationPreference::MaintainFramerate, ..requested }.fitted(3840., 720.);
        assert_eq!(super::VideoCodec::H264.encoding_settings(wide, Some(120)), (wide, Some(120)));
        let nominal = super::Settings { fps: 30, ..requested };
        let (effective, limit) = super::VideoCodec::H264.encoding_settings(nominal, None);
        assert_eq!((effective.fps, limit), (30, Some(64)));
        let mut cadence = super::cadence::Cadence::new(limit.unwrap());
        let admitted = (0..240).filter(|i| cadence.accept(i * 10_000_000 / 120)).count();
        assert_eq!(admitted, 128);
        assert_eq!(super::VideoCodec::Vp8.encoding_settings(requested, Some(120)), (requested, Some(120)));
        assert_eq!(super::VideoCodec::Vp8.encoding_settings(nominal, None), (nominal, None));
    }

    #[test]
    fn h264_spatial_fit_accounts_for_padded_edges() {
        for (width, height) in [(7680, 4320), (4320, 7680), (8192, 8192), (8688, 16), (8704, 16), (16_384, 2), (3842, 2162)] {
            let requested = super::Settings {
                width, height, fps: 120, bitrate: 20_000_000,
                degradation_preference: super::DegradationPreference::MaintainFramerate,
            };
            let (s, rate) = super::VideoCodec::H264.encoding_settings(requested, Some(120));
            let mbs = s.width.div_ceil(16) * s.height.div_ceil(16);
            assert!(s.width <= width.min(8688) && s.height <= height.min(8688));
            if height == 16 {
                assert_eq!(s.width, 8688);
            }
            assert!(s.width % 2 == 0 && s.height % 2 == 0);
            assert_eq!((s.fps, rate), (120, Some(120)));
            assert!(mbs <= 36_864 && mbs * s.fps <= 2_073_600);
        }
    }

    #[cfg(all(feature = "capture", target_os = "windows"))]
    #[test]
    fn windows_catalog_probes_hevc_only_once_per_read() {
        use super::{windows_hardware_codecs, VideoCodec::{Av1, H264, Vp8}, WINDOWS_HEVC};
        for available in [&[H264, Vp8, Av1, WINDOWS_HEVC][..], &[H264, Vp8, Av1]] {
            let mut checked = Vec::new();
            let hardware = windows_hardware_codecs(Some(available), |codec| {
                checked.push(codec);
                Ok(codec == H264)
            });
            assert_eq!(checked, [H264, Av1]);
            assert_eq!(hardware.contains(&WINDOWS_HEVC), available.contains(&WINDOWS_HEVC));
            assert!(hardware.contains(&H264) && !hardware.contains(&Av1));
        }
        // Starting a hardware-only share still checks current capabilities.
        let hardware = windows_hardware_codecs(None, |codec| {
            if codec == H264 { anyhow::bail!("probe failed"); }
            Ok(codec == WINDOWS_HEVC)
        });
        assert_eq!(hardware, [WINDOWS_HEVC]);
    }

    #[cfg(all(feature = "capture", target_os = "windows"))]
    #[test]
    fn software_h264_probe_failure_preserves_vp8() {
        use super::{windows_software_codecs, VideoCodec};
        assert_eq!(
            windows_software_codecs(Err(anyhow::anyhow!("MFT enumeration failed"))),
            vec![VideoCodec::Vp8, VideoCodec::Av1]
        );
    }

    #[cfg(feature = "capture")]
    #[test]
    fn automatic_wire_modes_only_offer_compatible_formats() {
        use super::{VideoCodec, VideoCodecMode};
        let pictures = [VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 30 }];
        for wire in ["auto", "adaptive"] {
            let mode: VideoCodecMode = serde_json::from_value(serde_json::json!(wire)).unwrap();
            assert_eq!(mode, VideoCodecMode::Auto);
            assert_eq!(serde_json::to_value(mode).unwrap(), "auto");
            assert_eq!(mode.initial(), VideoCodec::H264);
            assert!(mode.flexible_floor());
            assert!(mode.can_start_with(&[VideoCodec::Vp8]));
            assert!(!mode.can_start_with(&pictures));
            assert!(pictures.iter().all(|&codec| !mode.allows_picture(codec)));
        }
    }

    #[cfg(all(feature = "capture", target_os = "windows"))]
    #[test]
    fn strict_codec_startup_does_not_require_an_unrelated_encoder() {
        use super::{EncodingExecution, VideoCodec, VideoCodecMode};
        let hevc = VideoCodec::Hevc { main_tier_ceiling: 30 };
        for (wire, mode, codec) in [
            ("strictAv1", VideoCodecMode::StrictAv1, VideoCodec::Av1),
            ("strictHevc", VideoCodecMode::StrictHevc, hevc),
        ] {
            assert_eq!(serde_json::to_value(mode).unwrap(), wire);
            assert_eq!(mode.initial().wire_name(), codec.wire_name());
            assert!(mode.can_start_with(&[codec]));
            assert!(!mode.can_start_with(&[VideoCodec::H264, VideoCodec::Vp8]));
            assert_eq!(mode.candidates(codec, EncodingExecution::Auto), [codec]);
        }
        assert!(!VideoCodecMode::Av1.can_start_with(&[VideoCodec::Av1]));
        assert!(VideoCodecMode::Av1.can_start_with(&[VideoCodec::Av1, VideoCodec::Vp8]));
    }

    #[cfg(all(feature = "capture", target_os = "windows"))]
    #[test]
    fn windows_software_av1_candidates_follow_explicit_preferences() {
        use super::{EncodingExecution, VideoCodec, VideoCodecMode};
        let hevc = VideoCodec::Hevc { main_tier_ceiling: 30 };
        for (mode, allows_av1, allows_hevc) in [
            (VideoCodecMode::Auto, false, false),
            (VideoCodecMode::H264, false, false),
            (VideoCodecMode::Vp8, false, false),
            (VideoCodecMode::Av1, true, false),
            (VideoCodecMode::Hevc, false, true),
        ] {
            assert_eq!(mode.allows_picture(VideoCodec::Av1), allows_av1, "{mode:?}/AV1");
            assert_eq!(mode.allows_picture(hevc), allows_hevc, "{mode:?}/HEVC");
        }
        for (mode, execution, expects_av1) in [
            (VideoCodecMode::Auto, EncodingExecution::Auto, false),
            (VideoCodecMode::Auto, EncodingExecution::Hardware, false),
            (VideoCodecMode::Auto, EncodingExecution::Software, false),
            (VideoCodecMode::Av1, EncodingExecution::Auto, true),
            (VideoCodecMode::Av1, EncodingExecution::Hardware, true),
            (VideoCodecMode::Av1, EncodingExecution::Software, true),
            (VideoCodecMode::Hevc, EncodingExecution::Software, false),
        ] {
            let candidates = mode.candidates(VideoCodec::Vp8, execution);
            assert_eq!(candidates.contains(&VideoCodec::Av1), expects_av1, "{mode:?}/{execution:?}");
            assert!(!candidates.contains(&hevc), "{mode:?}/{execution:?}");
        }
    }

    #[test]
    fn audio_positions_keep_queue_loss_and_discontinuity_separate_from_capture_time() {
        let mut position = super::AudioPosition::default();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let now = std::time::Instant::now();
        sender
            .try_send(position.frame(vec![0.25; 1920], now))
            .unwrap();
        assert!(sender
            .try_send(position.frame(vec![0.5; 1920], now))
            .is_err());
        let first = receiver.try_recv().unwrap();
        let next = position.frame(vec![0.75; 1920], now);
        assert_eq!((first.segment, first.sample_position), (0, 0));
        assert_eq!((next.segment, next.sample_position), (0, 1920));
        assert_eq!(next.presentation_time, now);
        position.discontinuity();
        let restarted = position.frame(vec![0.0; 1920], now);
        assert_eq!((restarted.segment, restarted.sample_position), (1, 0));
        position.skip(480);
        assert_eq!(position.frame(vec![0.0; 1920], now).sample_position, 1440);
    }
    #[test]
    fn source_metadata_uses_selected_names_without_exporting_picker_or_display_ids() {
        let mut target = super::Target {
            kind: super::TargetKind::Window,
            source_id: "opaque-handle".into(),
            title: "  Editor  ".into(),
            pid: 0,
            creation_time: None,
        };
        assert_eq!(target.screen_source().name.as_deref(), Some("Editor"));
        target.kind = super::TargetKind::Picker;
        target.title = "Screen or app".into();
        assert_eq!(target.screen_source().name, None);
        target.kind = super::TargetKind::Display;
        assert_eq!(
            target.screen_source().name.is_some(),
            cfg!(target_os = "windows")
        );
        target.kind = super::TargetKind::Window;
        let limit = piik_core::wire::NAME_UTF16_LIMIT;
        target.title = "\u{1f600}".repeat(limit / 2 + 1);
        assert_eq!(
            target.screen_source().name.unwrap().encode_utf16().count(),
            limit
        );
    }

    #[test]
    fn catalog_title_preserves_identity_and_whole_unicode_characters() {
        let window = super::Target {
            kind: super::TargetKind::Window,
            source_id: "1".into(),
            title: format!("{}\u{1f5a5}", "a".repeat(4095)),
            pid: 42,
            creation_time: Some("10".into()),
        };
        let advertised = window.clone().with_catalog_title();
        assert!(window.same_source(&advertised));
        assert_eq!(advertised.title, "a".repeat(4095));
        let display = super::Target {
            kind: super::TargetKind::Display,
            title: String::new(),
            ..window
        };
        assert_eq!(display.with_catalog_title().title, "Display");
    }

    use super::Settings;

    #[test]
    fn lower_layer_uses_the_shared_profile_and_retains_its_frame_rate() {
        let profile = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 1920,
            height: 1080,
            fps: 60,
            bitrate: 2_000_000,
        };
        for (bitrate, expected) in [(2_000_000, 500_000), (600_000, 150_000), (100_000, 100_000)] {
            let lower = Settings { bitrate, ..profile }.lower_layer();
            assert_eq!(
                (lower.width, lower.height, lower.fps, lower.bitrate),
                (960, 540, 60, expected)
            );
            lower.validate().unwrap();
        }
        let smallest = Settings {
            width: 2,
            height: 2,
            ..profile
        }
        .lower_layer();
        smallest.validate().unwrap();
        assert_eq!((smallest.width, smallest.height), (2, 2));
    }

    #[test]
    fn encoding_ceiling_fits_the_source_without_enlarging_it() {
        let ceiling = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 1920,
            height: 1080,
            fps: 30,
            bitrate: 600_000,
        };
        for (source, expected) in [
            ((640.0, 360.0), (640, 360)),
            ((360.0, 640.0), (360, 640)),
            ((3840.0, 2160.0), (1920, 1080)),
            ((1080.0, 1920.0), (606, 1080)),
            ((641.0, 481.0), (640, 480)),
            ((200.5, 300.5), (200, 300)),
        ] {
            let fitted = ceiling.fitted(source.0, source.1);
            assert_eq!((fitted.width, fitted.height), expected);
            assert_eq!((fitted.fps, fitted.bitrate), (ceiling.fps, ceiling.bitrate));
        }
    }
}

#[cfg(all(
    feature = "capture",
    any(target_os = "windows", target_os = "linux", target_os = "macos")
))]
#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub(crate) enum FrameTiming {
    /// Local capture: Settings::fps limits admission from the capture clock.
    Capture,
    /// Decoded source timestamps stay authoritative. Settings::fps is only the
    /// decoder's nominal format hint, not a receiver's requested frame-rate cap.
    Source,
}
