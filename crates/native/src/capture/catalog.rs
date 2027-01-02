use super::{AudioDevice, Target, VideoCodec};
use anyhow::Result;

#[cfg(windows)]
mod icons;

#[cfg_attr(windows, derive(serde::Serialize, serde::Deserialize))]
pub struct Catalog {
    #[cfg(windows)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_failure: Option<super::CaptureSupportFailure>,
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

// One probe per requested catalog. A failed probe only removes the picture
// sources, not the independent audio devices or encoder capabilities.
#[cfg(windows)]
fn windows_targets(
    check: impl FnOnce() -> Result<(), super::CaptureSupportFailure>,
    enumerate: impl FnOnce() -> Result<Vec<Target>>,
) -> Result<(Vec<Target>, Option<super::CaptureSupportFailure>)> {
    match check() {
        Ok(()) => Ok((enumerate()?, None)),
        Err(failure) => Ok((Vec::new(), Some(failure))),
    }
}

pub(super) fn enumerate(mut progress: impl FnMut(&'static str)) -> Result<Catalog> {
    progress("codecs");
    let codecs = super::video_codecs()?;
    #[cfg(windows)]
    let (targets, capture_failure) = if codecs.is_empty() {
        (Vec::new(), None)
    } else {
        progress("capture_support");
        windows_targets(super::windows::check_capture_support, || super::windows::catalog_targets(&mut progress))?
    };
    #[cfg(not(windows))]
    let targets = if codecs.is_empty() { Vec::new() } else { super::targets()? };
    let sources: Vec<_> = targets.into_iter().map(Target::with_catalog_title).collect();
    progress("software_codecs");
    let software = super::software_video_codecs()?;
    progress("capture_options");
    #[cfg(windows)]
    let border = !codecs.is_empty() && capture_failure.is_none() && super::windows::border_options_available();
    #[cfg(not(windows))]
    let border = super::capture_border_control();
    let cursor = super::capture_cursor_control();
    progress("audio_devices");
    Ok(Catalog {
        #[cfg(windows)]
        capture_failure,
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

#[cfg(all(windows, test))]
#[test]
fn an_unavailable_capture_only_skips_pictures_until_the_next_request() {
    use super::CaptureSupportFailure::{Contract, Session};
    for failure in [Contract(None), Session(Some(0x8007000eu32 as i32))] {
        let (sources, reason) = windows_targets(|| Err(failure), || panic!("must skip enumeration")).unwrap();
        assert!(sources.is_empty());
        assert_eq!(reason, Some(failure));
    }
    let (sources, reason) = windows_targets(|| Ok(()), || Ok(vec![Target {
        kind: super::TargetKind::Display, source_id: "1".into(), title: "Fixture".into(), pid: 0, creation_time: None,
    }])).unwrap();
    assert_eq!(sources.len(), 1);
    assert!(reason.is_none());
    assert!(windows_targets(|| Ok(()), || anyhow::bail!("catalog failed")).is_err());
}
