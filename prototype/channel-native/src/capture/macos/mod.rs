//! ScreenCaptureKit source owners and independent VideoToolbox encodings.
mod audio;
mod decoder;
mod encoding;
mod frames;
mod source;
#[cfg(test)]
mod tests;

pub use audio::{audio_capabilities, microphones, AudioCapture, AudioControl};
pub(crate) use decoder::Decoder;
pub use encoding::{platform_video_codecs, Encoding, EncodingControl};
pub(crate) use frames::ImageCopy;
pub use frames::{Clock, Control, Frames, Image, RawFrame};
pub use source::{targets, Capture};

fn checked<T, E: std::fmt::Debug>(result: Result<T, E>) -> anyhow::Result<T> {
    result.map_err(|error| anyhow::anyhow!("{error:?}"))
}
