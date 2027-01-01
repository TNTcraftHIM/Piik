//! A picker-owned still image; never a publication or a retained asset.
use super::{Target, TargetKind};
use anyhow::Result;
use tokio::sync::oneshot;

#[cfg(all(feature = "capture", target_os = "macos"))]
mod macos;
#[cfg(all(feature = "capture", target_os = "windows"))]
pub(super) mod windows;

/// Released pages cap the JPEG data URL at the base64 length of a 64 KiB preview.
pub const MAX_PREVIEW_BYTES: usize = 64 * 1024;

#[cfg(all(feature = "capture", any(target_os = "windows", target_os = "macos")))]
const FRAME_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(all(feature = "capture", any(target_os = "windows", target_os = "macos")))]
fn encode_preview(
    width: u32,
    height: u32,
    encode: impl Fn(u32, u32, f64) -> Result<Option<Vec<u8>>>,
) -> Result<Vec<u8>> {
    // A full-width card or a high-DPI pair needs twice the detail. Retry the
    // same frame at the old size only if its JPEG exceeds the worker limit.
    for (w, h, quality) in [(640.0, 360.0, 0.8), (320.0, 180.0, 0.7)] {
        let scale = (w / width as f64).min(h / height as f64).min(1.0);
        if let Some(bytes) = encode(
            (width as f64 * scale).max(1.0) as u32,
            (height as f64 * scale).max(1.0) as u32,
            quality,
        )? {
            return Ok(bytes);
        }
    }
    anyhow::bail!("preview exceeds image limit")
}

/// Cancellation is acknowledged only after the independent capture is joined.
/// Dropping this future also wakes its worker; no image survives its picker.
pub async fn preview(target: Target, cancelled: oneshot::Receiver<()>) -> Result<Option<String>> {
    if matches!(target.kind, TargetKind::Picker) {
        return Ok(None);
    }
    #[cfg(all(feature = "capture", any(target_os = "windows", target_os = "macos")))]
    {
        use base64::Engine;
        #[cfg(target_os = "windows")]
        let bytes = super::picker::preview(target, cancelled).await?;
        #[cfg(target_os = "macos")]
        let bytes = {
            let (mut completed, image) = oneshot::channel();
            tokio::task::spawn_blocking(move || {
                let result = macos::capture(target, &mut completed, cancelled);
                let _ = completed.send(result);
            });
            image.await??
        };
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        Ok(Some(format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )))
    }
    #[cfg(not(all(feature = "capture", any(target_os = "windows", target_os = "macos"))))]
    {
        let _ = cancelled;
        Ok(None)
    }
}
