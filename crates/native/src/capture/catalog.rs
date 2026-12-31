use super::{AudioDevice, Target, VideoCodec};
use anyhow::Result;

#[cfg(windows)]
mod icons;

#[cfg_attr(windows, derive(serde::Serialize, serde::Deserialize))]
pub struct Catalog {
    #[cfg(windows)]
    pub cloaked_windows: Vec<String>,
    #[cfg(windows)]
    pub window_icons: std::collections::BTreeMap<String, String>,
    pub sources: Vec<Target>,
    pub codecs: Vec<VideoCodec>,
    pub software: Vec<VideoCodec>,
    pub hardware: Vec<VideoCodec>,
    pub audio: super::AudioCapabilities,
    pub activation: Option<String>,
    pub border: bool,
    pub cursor: bool,
    pub endpoints: Option<Vec<AudioDevice>>,
}

pub async fn catalog() -> Result<Catalog> {
    #[cfg(windows)]
    return super::picker::catalog().await;
    #[cfg(not(windows))]
    tokio::task::spawn_blocking(|| enumerate(|_| {})).await?
}

pub(super) fn enumerate(mut progress: impl FnMut(&'static str)) -> Result<Catalog> {
    progress("codecs");
    let codecs = super::video_codecs()?;
    let sources: Vec<Target> = if codecs.is_empty() {
        Vec::new()
    } else {
        #[cfg(windows)]
        let targets = super::windows::catalog_targets(&mut progress)?;
        #[cfg(not(windows))]
        let targets = super::targets()?;
        targets.into_iter().map(Target::with_catalog_title).collect()
    };
    progress("software_codecs");
    let software = super::software_video_codecs()?;
    progress("capture_options");
    let border = super::capture_border_control();
    let cursor = super::capture_cursor_control();
    progress("audio_devices");
    Ok(Catalog {
        #[cfg(windows)]
        cloaked_windows: super::windows::cloaked_windows(&sources),
        #[cfg(windows)]
        window_icons: icons::collect(&sources),
        sources,
        hardware: super::hardware_video_codecs(Some(&codecs)).unwrap_or_default(),
        codecs,
        software,
        audio: super::audio_capabilities(),
        activation: super::activation_url()?,
        border,
        cursor,
        #[cfg(windows)]
        endpoints: super::render_endpoints().ok(),
        #[cfg(not(windows))]
        endpoints: None,
    })
}
