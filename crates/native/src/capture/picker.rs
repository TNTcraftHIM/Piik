//! Windows drivers and WGC run outside the desktop process. Each request
//! owns its job, pipes and child, including when the picker is dismissed.
use super::{worker, Catalog, Target, MAX_PREVIEW_BYTES};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::{io::Write, time::Duration};
use tokio::{io::AsyncReadExt, sync::oneshot};

pub(super) const ARG: &str = "--piik-picker-worker";
const PREVIEW_FAILURE: u8 = u8::MAX - 1;
const MAX_CATALOG_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
enum Request {
    Catalog,
    Preview(Target),
}

// Only fixed stages and a numeric preview HRESULT cross into diagnostics. No source
// names, window handles or device addresses in arguments, files or logs.
const STAGES: &[&str] = &[
    "codecs", "software_codecs", "windows", "displays", "capture_options", "audio_devices",
    "window_enumeration_failed", "display_enumeration_failed",
    "starting", "start_failed", "waiting_for_frame", "stopping", "stop_failed",
    "frame_timeout", "frame_failed", "encoding", "encode_failed",
    "device_failed", "item_conversion_failed", "wgc_access_denied", "wgc_unsupported",
    "wgc_config_failed", "handler_init_failed", "worker_thread_join_error",
    "capture_support",
];

pub(super) fn run() -> Result<()> {
    let request = worker::read_command(&mut std::io::stdin().lock())?;
    let _runtime = super::Runtime::new()?;
    let mut out = std::io::stdout().lock();
    let report = |stage: &'static str| {
        if let Some(index) = STAGES.iter().position(|&name| name == stage) {
            let _ = out.write_all(&[index as u8]).and_then(|_| out.flush());
        }
    };
    let bytes = match request {
        Request::Catalog => {
            let mut catalog = super::catalog::enumerate(report)?;
            let mut bytes = serde_json::to_vec(&catalog)?;
            if bytes.len() > MAX_CATALOG_BYTES && !catalog.window_icons.is_empty() {
                catalog.window_icons.clear();
                bytes = serde_json::to_vec(&catalog)?;
            }
            bytes
        }
        Request::Preview(target) => match super::preview::windows::capture(target, report) {
            Ok(bytes) => bytes,
            Err(error) => {
                let code = super::preview::windows::failure_hresult(&error).unwrap_or(0);
                out.write_all(&[PREVIEW_FAILURE])?;
                out.write_all(&code.to_le_bytes())?;
                out.flush()?;
                anyhow::bail!("capture_preview_failed");
            }
        },
    };
    out.write_all(&[u8::MAX])?;
    out.write_all(&bytes)?;
    out.flush()?;
    Ok(())
}

// Keep the worker's progress order. Only a failed preview has a fixed-width
// HRESULT (zero if unavailable) followed by EOF instead of the success payload.
async fn read_progress(
    input: &mut (impl tokio::io::AsyncRead + Unpin),
    preview: bool,
    mut progress: impl FnMut(&'static str),
) -> Result<Option<i32>> {
    let mut terminal = false;
    for _ in 0..=STAGES.len() {
        let index = input.read_u8().await?;
        if terminal {
            ensure!(index == PREVIEW_FAILURE, "missing preview failure marker");
            let code = input.read_i32_le().await?;
            ensure!(code <= 0 && input.read(&mut [0]).await? == 0, "invalid preview failure");
            return Ok(Some(code));
        }
        if index == u8::MAX { return Ok(None); }
        let stage = *STAGES.get(index as usize).ok_or_else(|| anyhow::anyhow!("invalid picker stage"))?;
        ensure!(!preview || !stage.ends_with("_enumeration_failed"), "catalog failure in preview");
        progress(stage);
        terminal = preview && (stage.ends_with("_failed")
            || matches!(stage, "frame_timeout" | "wgc_access_denied" | "wgc_unsupported" | "worker_thread_join_error"));
    }
    anyhow::bail!("excess picker progress")
}

// Only an acknowledged failure of one target can leave its siblings running.
// The default device, handler context and WGC support are common to the batch.
fn source_failure(stage: &str, acknowledged: bool) -> bool {
    acknowledged && matches!(stage, "start_failed" | "frame_timeout" | "frame_failed"
        | "stop_failed" | "encode_failed" | "item_conversion_failed" | "wgc_access_denied" | "wgc_config_failed")
}

fn launch_failure(request: &Request, error: anyhow::Error) -> anyhow::Error {
    if matches!(request, Request::Catalog) && error.is::<super::WorkerExecutableMissing>() {
        return super::WorkerExecutableMissing.into();
    }
    // The preview batch retires on this code, including when the App file disappeared.
    anyhow::anyhow!("capture_picker_unavailable")
}

async fn request(
    request: Request,
    cancelled: impl std::future::Future,
    mut progress: impl FnMut(&'static str),
) -> Result<Option<Vec<u8>>> {
    let (operation, limit) = match &request {
        Request::Catalog => ("catalog", MAX_CATALOG_BYTES),
        Request::Preview(_) => ("preview", MAX_PREVIEW_BYTES),
    };
    let (job, mut child, mut stdout) = worker::spawn(ARG).await.map_err(|error| {
        log::warn!(target: "piik.capture", "Picker {operation} could not start: {error:#}");
        launch_failure(&request, error)
    })?;
    let mut last = "starting";
    let preview = matches!(&request, Request::Preview(_));
    let mut failure = None;
    let exchange = async {
        let mut input = child.stdin.take().ok_or_else(|| anyhow::anyhow!("missing picker pipe"))?;
        worker::write_json(&mut input, &request).await?;
        drop(input);
        if let Some(code) = read_progress(&mut stdout, preview, |stage| {
            last = stage;
            progress(stage);
        }).await? {
            let status = child.wait().await?;
            ensure!(status.code() == Some(1), "preview worker exited {status}");
            failure = Some(code);
            anyhow::bail!("capture_preview_failed");
        }
        let mut bytes = Vec::new();
        stdout.take(limit as u64 + 1).read_to_end(&mut bytes).await?;
        ensure!(!bytes.is_empty() && bytes.len() <= limit, "invalid picker response size");
        let status = child.wait().await?;
        ensure!(status.success(), "picker worker exited {status}");
        Ok(Some(bytes))
    };
    // Covers device initialization and teardown in addition to the frame wait.
    let result: Result<_> = tokio::select! {
        biased;
        _ = cancelled => Ok(None),
        result = tokio::time::timeout(Duration::from_secs(10), exchange) =>
            result.unwrap_or_else(|_| Err(anyhow::anyhow!("picker worker timed out"))),
    };
    if !matches!(result, Ok(Some(_))) {
        // Unconfirmed teardown must stop the batch before another preview starts.
        let unavailable = |step: &str, code: Option<i32>| {
            log::warn!(target: "piik.capture",
                "Picker {operation} teardown failed at {last} ({step}, os_error={code:?})");
            anyhow::anyhow!("capture_picker_unavailable")
        };
        let exited = child.try_wait().map_err(|e| unavailable("try_wait", e.raw_os_error()))?;
        let exit = if let Some(status) = exited {
            format!("exit={:?}", status.code())
        } else {
            drop(job);
            let status = tokio::time::timeout(Duration::from_secs(1), child.wait())
                .await.map_err(|_| unavailable("wait_timeout", None))?
                .map_err(|e| unavailable("wait", e.raw_os_error()))?;
            format!("stopped={:?}", status.code())
        };
        if let Err(error) = &result {
            if let Some(hr) = failure.filter(|&code| code != 0) {
                log::warn!(target: "piik.capture", "Picker {operation} failed at {last} ({exit}) hresult=0x{hr:08X}");
            } else {
                log::warn!(target: "piik.capture", "Picker {operation} failed at {last} ({exit}): {error}");
            }
            if !source_failure(last, failure.is_some()) {
                anyhow::bail!("capture_picker_unavailable");
            }
        } else {
            progress("cancelled");
        }
    }
    result
}

pub async fn catalog() -> Result<Catalog> {
    let bytes = request(Request::Catalog, std::future::pending::<()>(), |stage| {
        if stage.ends_with("_failed") { crate::diagnostics::capture_catalog_failed(stage); }
    }).await.map_err(|error| {
        if error.is::<super::WorkerExecutableMissing>() { return error; }
        anyhow::anyhow!("capture_targets_failed")
    })?.ok_or_else(|| anyhow::anyhow!("capture_targets_failed"))?;
    let catalog: Catalog = serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("capture_targets_failed"))?;
    if let Some(failure) = catalog.capture_failure {
        log::warn!(target: "piik.capture", "Picker catalog: {:#}", failure.error());
    }
    Ok(catalog)
}

pub(super) async fn preview(mut target: Target, mut cancelled: oneshot::Receiver<()>) -> Result<Option<Vec<u8>>> {
    if !matches!(cancelled.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
        return Ok(None);
    }
    let mut progress = crate::diagnostics::capture_preview(target.kind);
    let source = target.source_id.parse::<std::num::NonZeroUsize>().map_err(|_| {
        progress("start_failed");
        anyhow::anyhow!("capture_preview_failed")
    })?;
    // The window can be minimised or moved to another desktop after enumeration.
    if !super::windows::can_preview(target.kind, source) {
        return Ok(None);
    }
    target.title.clear();
    let image = request(Request::Preview(target), cancelled, &mut progress).await?;
    if image.is_some() { progress("completed"); }
    Ok(image)
}

#[test]
fn missing_executable_reports_catalog_failure_and_stops_preview_batch() {
    use super::{TargetKind, WorkerExecutableMissing};
    let preview = Request::Preview(Target {
        kind: TargetKind::Window, source_id: "1".into(), title: String::new(), pid: 0, creation_time: None,
    });
    let error = launch_failure(&Request::Catalog, WorkerExecutableMissing.into());
    assert!(error.is::<WorkerExecutableMissing>());
    assert_eq!(launch_failure(&preview, WorkerExecutableMissing.into()).to_string(), "capture_picker_unavailable");
    let other = launch_failure(&Request::Catalog, anyhow::anyhow!("private capture detail"));
    assert_eq!(other.to_string(), "capture_picker_unavailable");
}

#[test]
fn picker_deadline_or_crash_overrides_a_source_failure() {
    for stage in [
        "start_failed", "frame_timeout", "stop_failed", "encode_failed", "frame_failed",
        "item_conversion_failed", "wgc_access_denied", "wgc_config_failed",
    ] {
        assert!(STAGES.contains(&stage));
        assert!(source_failure(stage, true));
        assert!(!source_failure(stage, false));
    }
    assert!(!source_failure("waiting_for_frame", true));
    // The capture thread can panic even when its supervising process exits normally with code 1.
    for stage in ["worker_thread_join_error", "device_failed", "handler_init_failed", "wgc_unsupported"] {
        assert!(STAGES.contains(&stage));
        assert!(!source_failure(stage, true));
        assert!(!source_failure(stage, false));
    }
}

#[tokio::test]
async fn preview_reply_requires_a_complete_failure_or_the_original_success_marker() {
    let mut last = "";
    let mut image = &[8, 10, 11, 15, 255, 255, 216][..];
    assert_eq!(read_progress(&mut image, true, |_| {}).await.unwrap(), None);
    assert_eq!(image, &[255, 216]);
    for (prefix, expected) in [
        (&[8u8, 19][..], "wgc_access_denied"), (&[8, 17], "device_failed"),
        (&[8, 10, 11, 17], "device_failed"), (&[8, 10, 11, 19], "wgc_access_denied"),
        (&[8, 10, 11, 13], "frame_timeout"), (&[8, 10, 11, 15, 16], "encode_failed"),
    ] {
        let code = if expected == "frame_timeout" { 0 } else { 0x80070005u32 as i32 };
        let packet = [prefix, &[PREVIEW_FAILURE], &code.to_le_bytes()].concat();
        assert_eq!(read_progress(&mut packet.as_slice(), true, |stage| last = stage).await.unwrap(), Some(code));
        assert_eq!(last, expected);
        for end in 0..packet.len() {
            assert!(read_progress(&mut &packet[..end], true, |_| {}).await.is_err());
        }
        let extra = [packet.as_slice(), &[0]].concat();
        assert!(read_progress(&mut extra.as_slice(), true, |_| {}).await.is_err());
    }
    for mut invalid in [
        &[8u8, 254, 0, 0, 0, 0][..], &[8, 253], &[8, 9, 255], &[8, 9, 254, 1, 0, 0, 0],
        &[8, 7, 254, 0, 0, 0, 0], &[8u8; 64],
    ] {
        assert!(read_progress(&mut invalid, true, |_| {}).await.is_err());
    }
    let mut catalog = &[2u8, 6, 3, 255, b'{'][..];
    assert_eq!(read_progress(&mut catalog, false, |_| {}).await.unwrap(), None);
    assert_eq!(catalog, b"{");
}
