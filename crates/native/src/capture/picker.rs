//! Windows drivers and WGC run outside the desktop process. Each request
//! owns its job, pipes and child, including when the picker is dismissed.
use super::{worker, Catalog, Target, MAX_PREVIEW_BYTES};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::{io::Write, time::Duration};
use tokio::{io::AsyncReadExt, sync::oneshot};

pub(super) const ARG: &str = "--piik-picker-worker";
const MAX_CATALOG_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
enum Request {
    Catalog,
    Preview(Target),
}

// Only fixed stage names cross into the parent's diagnostics. No source
// names, window handles or device addresses in arguments, files or logs.
const STAGES: &[&str] = &[
    "codecs", "software_codecs", "windows", "displays", "capture_options", "audio_devices",
    "window_enumeration_failed", "display_enumeration_failed",
    "starting", "start_failed", "waiting_for_frame", "stopping", "stop_failed",
    "frame_timeout", "frame_failed", "encoding", "encode_failed",
    "device_failed", "item_conversion_failed", "wgc_access_denied", "wgc_unsupported",
    "wgc_config_failed", "handler_init_failed", "worker_thread_join_error",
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
        Request::Preview(target) => super::preview::windows::capture(target, report)?,
    };
    out.write_all(&[u8::MAX])?;
    out.write_all(&bytes)?;
    out.flush()?;
    Ok(())
}

// The worker returns an ordinary source error by reporting its stage and
// closing stdout. A later exchange timeout or process crash overrides it.
fn source_failure(stage: &str, timed_out: bool, exited: Option<i32>) -> bool {
    (stage.ends_with("_failed") || matches!(stage, "frame_timeout" | "wgc_access_denied" | "wgc_unsupported"))
        && !timed_out
        && exited.is_none_or(|code| code == 1)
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
    let exchange = async {
        let mut input = child.stdin.take().ok_or_else(|| anyhow::anyhow!("missing picker pipe"))?;
        worker::write_json(&mut input, &request).await?;
        drop(input);
        loop {
            let stage = stdout.read_u8().await?;
            if stage == u8::MAX { break; }
            last = STAGES.get(stage as usize).ok_or_else(|| anyhow::anyhow!("invalid picker stage"))?;
            progress(last);
        }
        let mut bytes = Vec::new();
        stdout.take(limit as u64 + 1).read_to_end(&mut bytes).await?;
        ensure!(!bytes.is_empty() && bytes.len() <= limit, "invalid picker response size");
        let status = child.wait().await?;
        ensure!(status.success(), "picker worker exited {status}");
        Ok(Some(bytes))
    };
    // Covers device initialization and teardown in addition to the frame wait.
    let mut timed_out = false;
    let result: Result<_> = tokio::select! {
        biased;
        _ = cancelled => Ok(None),
        result = tokio::time::timeout(Duration::from_secs(10), exchange) =>
            result.unwrap_or_else(|_| {
                timed_out = true;
                Err(anyhow::anyhow!("picker worker timed out"))
            }),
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
            log::warn!(target: "piik.capture", "Picker {operation} failed at {last} ({exit}): {error}");
            if !source_failure(last, timed_out, exited.and_then(|status| status.code())) {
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
    serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("capture_targets_failed"))
}

pub(super) async fn preview(mut target: Target, mut cancelled: oneshot::Receiver<()>) -> Result<Option<Vec<u8>>> {
    if !matches!(cancelled.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
        return Ok(None);
    }
    let mut progress = crate::diagnostics::capture_preview(target.kind);
    let source = target.source_id.parse::<std::num::NonZeroUsize>().inspect_err(|_| progress("start_failed"))?;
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
        "start_failed", "frame_timeout", "stop_failed", "encode_failed", "device_failed",
        "item_conversion_failed", "wgc_access_denied", "wgc_unsupported", "wgc_config_failed", "handler_init_failed",
    ] {
        assert!(STAGES.contains(&stage));
        assert!(source_failure(stage, false, Some(1)));
        assert!(source_failure(stage, false, None));
        assert!(!source_failure(stage, true, None));
        assert!(!source_failure(stage, false, Some(0xc0000005u32 as i32)));
    }
    assert!(!source_failure("waiting_for_frame", false, Some(1)));
    // The capture thread can panic even when its supervising process exits normally with code 1.
    assert!(STAGES.contains(&"worker_thread_join_error"));
    for exit in [None, Some(1)] {
        assert!(!source_failure("worker_thread_join_error", false, exit));
    }
}
