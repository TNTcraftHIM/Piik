//! Same-build child processes for encoding and the Windows source picker.
use super::{
    gpu, output, CaptureClock, EncoderImplementation, EncodingExecution, FrameTiming, Settings,
    VideoCodec, WorkerExecutableMissing,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use std::io::Read;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
};
pub(super) const ARG: &str = "--piik-encoder-worker";
const MAX_HEADER: usize = 64 * 1024;
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Command {
    Start {
        settings: Settings,
        timing: FrameTiming,
        codec: VideoCodec,
        execution: EncodingExecution,
    },
    RegisterSurface {
        surface: gpu::SurfaceRegistration,
    },
    Frame {
        frame: gpu::Frame,
        keyframe: bool,
    },
    Read,
    Bitrate {
        bitrate: u32,
    },
    RefreshLatest,
    Stop,
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Reply {
    NeedFrame {
        after: Option<i64>,
        limitation: super::adaptation::LimitationObservation,
    },
    Au {
        qpc: i64,
        keyframe: bool,
        non_reference: bool,
        length: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        implementation: Option<EncoderImplementation>,
    },
    EncodingEnded {
        error: Option<String>,
        device_removed: Option<i32>,
        encoder_failed: bool,
    },
}
pub(super) async fn write_json<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
) -> Result<()> {
    let header = serde_json::to_vec(value)?;
    writer.write_u32_le(header.len() as u32).await?;
    writer.write_all(&header).await?;
    Ok(())
}
pub(super) async fn read_json<R: AsyncRead + Unpin, T: for<'de> Deserialize<'de>>(
    reader: &mut R,
) -> Result<T> {
    let size = reader.read_u32_le().await? as usize;
    ensure!(size <= MAX_HEADER, "capture IPC header too large");
    let mut header = vec![0; size];
    reader.read_exact(&mut header).await?;
    Ok(serde_json::from_slice(&header)?)
}

pub(super) fn read_command<T: serde::de::DeserializeOwned>(reader: &mut impl Read) -> Result<T> {
    let mut size = [0; 4];
    reader.read_exact(&mut size)?;
    let size = u32::from_le_bytes(size) as usize;
    ensure!(size <= MAX_HEADER, "capture IPC header too large");
    let mut header = vec![0; size];
    reader.read_exact(&mut header)?;
    Ok(serde_json::from_slice(&header)?)
}

fn launch_error(error: std::io::Error) -> anyhow::Error {
    // Only the current executable lookup and process creation own this classification.
    // A missing pipe, a device error or unrelated NotFound must not stop future attempts.
    match error.raw_os_error() {
        Some(2 | 3) => WorkerExecutableMissing.into(), // ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND
        _ => error.into(),
    }
}

/// Attach the job before writing a request. Closing the last job handle
/// also retires a worker when the request owner disappears without a reply.
pub(super) async fn spawn(arg: &str) -> Result<(crate::windows_job::Job, tokio::process::Child, impl AsyncRead + Unpin)> {
    use std::process::Stdio;
    let job = crate::windows_job::Job::new()?;
    let executable = std::env::current_exe().map_err(launch_error).context("locate App executable")?;
    let mut child = tokio::process::Command::new(executable)
        .arg(arg)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .creation_flags(0x08000000)
        .kill_on_drop(true)
        .spawn()
        .map_err(launch_error)
        .context("start capture worker")?;
    let setup = (|| -> Result<_> {
        job.assign(child.raw_handle().context("missing capture process handle")?)?;
        Ok(crate::child_output::stdout(&mut child)?)
    })();
    match setup {
        Ok(output) => Ok((job, child, output)),
        Err(error) => {
            child.kill().await?;
            Err(error)
        }
    }
}

pub fn worker_entry() -> Result<bool> {
    match std::env::args_os().nth(1).as_deref().and_then(|s| s.to_str()) {
        Some(super::picker::ARG) => return super::picker::run().map(|()| true),
        Some(ARG) => {}
        _ => return Ok(false),
    }
    let _runtime = super::Runtime::new()?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(run())?;
    Ok(true)
}
async fn run() -> Result<()> {
    let (commands, mut receiver) = mpsc::channel(4);
    let reader = std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        while let Ok(command) = read_command(&mut stdin) {
            let stop = matches!(command, Command::Stop);
            if commands.blocking_send(command).is_err() || stop {
                break;
            }
        }
    });
    let mut stdout = tokio::io::stdout();
    let result = encode(&mut receiver, &mut stdout).await;
    // Deliver terminal state before waiting for stdin: the parent then closes it.
    write_ended(&mut stdout, &result).await?;
    drop(receiver);
    reader
        .join()
        .map_err(|_| anyhow!("encoding stdin reader panicked"))?;
    result
}

async fn write_ended(stdout: &mut (impl AsyncWrite + Unpin), result: &Result<()>) -> Result<()> {
    write_json(
        stdout,
        &Reply::EncodingEnded {
            error: result.as_ref().err().map(|e| format!("{e:#}")),
            encoder_failed: result
                .as_ref()
                .err()
                .is_some_and(|e| e.is::<super::mf_common::HardwareEncoderFailed>()),
            device_removed: result
                .as_ref()
                .err()
                .and_then(gpu::device_lost)
                .map(|c| c.0),
        },
    )
    .await?;
    stdout.flush().await?;
    Ok(())
}

async fn encode(
    receiver: &mut mpsc::Receiver<Command>,
    stdout: &mut tokio::io::Stdout,
) -> Result<()> {
    let (settings, timing, codec, execution) = match receiver.recv().await {
        Some(Command::Start {
            settings,
            timing,
            codec,
            execution,
        }) => (settings, timing, codec, execution),
        Some(Command::Stop) | None => return Ok(()),
        _ => bail!("expected encoding Start"),
    };
    let clock = CaptureClock::new()?;
    let (requests, frames) = mpsc::channel(1);
    let (encoding, ended) =
        output::Encoding::start(settings, codec, execution, clock, timing, requests)?;
    serve(receiver, stdout, frames, encoding, ended, clock).await
}

async fn serve(
    receiver: &mut mpsc::Receiver<Command>,
    stdout: &mut (impl AsyncWrite + Unpin),
    mut frames: mpsc::Receiver<Option<i64>>,
    mut encoding: output::Encoding,
    mut ended: tokio::sync::oneshot::Receiver<()>,
    clock: CaptureClock,
) -> Result<()> {
    let control = encoding.control();
    let mut gpu = None;
    let mut read = false;
    let result = async {
        loop {
            let mut paired_grant = None;
            let output = tokio::select! {
                biased;
                _ = &mut ended => break,
                command = receiver.recv() => {
                    match command {
                        Some(Command::RegisterSurface { surface }) => {
                            if gpu.is_none() {
                                gpu = Some(gpu::Receiver::new(&surface)?);
                            }
                            gpu.as_mut().unwrap().register(surface)?;
                        }
                        Some(Command::Frame { frame, keyframe }) => {
                            let receiver = gpu.as_mut().ok_or_else(|| {
                                anyhow!("GPU frame arrived before surface registration")
                            })?;
                            let frame = receiver.receive(frame)?;
                            encoding.shared.input(Some(frame), keyframe)?;
                        }
                        Some(Command::Read) => read = true,
                        Some(Command::Bitrate { bitrate }) => control.set_bitrate(bitrate)?,
                        Some(Command::RefreshLatest) => encoding.shared.input(None, true)?,
                        Some(Command::Stop) | None => break,
                        _ => bail!("duplicate encoding Start"),
                    }
                    continue;
                },
                Some(after) = frames.recv() => {
                    let limitation = encoding.shared.state.lock().unwrap().limitation;
                    let grant = Reply::NeedFrame { after, limitation };
                    let ready = if read { encoding.recv().now_or_never() } else { None };
                    match ready {
                        Some(Some(Ok(output))) => {
                            paired_grant = Some(grant);
                            Some(Ok(output))
                        }
                        other => {
                            write_json(stdout, &grant).await?;
                            stdout.flush().await?;
                            match other {
                                Some(terminal) => terminal,
                                None => continue,
                            }
                        }
                    }
                },
                output = encoding.recv(), if read => output,
            };
            match output {
                Some(Ok((frame, implementation))) => {
                    let reply = Reply::Au {
                        qpc: clock.presentation_qpc(frame.presentation_time),
                        keyframe: frame.keyframe,
                        non_reference: frame.vp8.is_some_and(|metadata| metadata.non_reference),
                        length: frame.bytes.len(),
                        implementation,
                    };
                    if let Some(grant) = paired_grant {
                        // Preserve both wire frames; only their small headers share an async write.
                        let mut headers = Vec::new();
                        write_json(&mut headers, &grant).await?;
                        write_json(&mut headers, &reply).await?;
                        stdout.write_all(&headers).await?;
                    } else {
                        write_json(stdout, &reply).await?;
                    }
                    stdout.write_all(&frame.bytes).await?;
                    stdout.flush().await?;
                    read = false;
                }
                Some(Err(error)) => return Err(error),
                None => break,
            }
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    control.stop();
    let joined = tokio::task::spawn_blocking(move || encoding.stop()).await?;
    let result = joined_result(result, joined);
    result.map_err(|error| match gpu {
        Some(gpu) => gpu::failure(error, &gpu.device),
        None => error,
    })
}

fn joined_result(result: Result<()>, joined: Result<()>) -> Result<()> {
    // A command can observe the stop flag before the join reports the worker's cause.
    match (result, joined) {
        (Err(stopped), Err(cause)) if stopped.is::<output::EncodingStopped>() => Err(cause),
        (result, joined) => result.and(joined),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_worker_executable_is_distinct_from_other_launch_failures() {
        use std::io::{Error, ErrorKind};

        for code in [2, 3] {
            let error = launch_error(Error::from_raw_os_error(code));
            assert_eq!(error.to_string(), "capture_worker_executable_missing");
            assert!(error.context("encoding replacement").is::<WorkerExecutableMissing>());
        }
        // Access denied, invalid executable format, and a missing module are different failures.
        for code in [5, 193, 126] {
            let error = launch_error(Error::from_raw_os_error(code));
            assert!(!error.is::<WorkerExecutableMissing>());
            assert_eq!(error.downcast_ref::<Error>().unwrap().raw_os_error(), Some(code));
        }
        assert!(!launch_error(ErrorKind::NotFound.into()).is::<WorkerExecutableMissing>());
    }

    #[tokio::test]
    async fn ready_worker_replies_preserve_wire_order_through_backpressure() -> Result<()> {
        use super::super::mf_common::HardwareEncoderFailed;

        // A complete exchange, an encoder failure and a reader closing mid-pair
        // all use the same stdout framing as the child.
        for (encoder_fails, reader_closes) in [(false, false), (true, false), (true, true)] {
            let clock = CaptureClock::new()?;
            let at = clock.now()?;
            let bytes: Vec<_> = (0..=255_u8).cycle().take(4096).collect();
            let implementation = EncoderImplementation {
                provider: Some("Synthetic encoder".into()),
                execution: super::super::ActualEncoderExecution::Software,
            };
            let (requests, frames) = mpsc::channel(1);
            let (ready, queued) = tokio::sync::oneshot::channel();
            let (release, finish) = std::sync::mpsc::channel();
            let au = bytes.clone();
            let provider = implementation.clone();
            let (encoding, ended) = output::Encoding::spawn(requests.clone(), move |worker| {
                assert!(!matches!(
                    worker.output(
                        crate::EncodedFrame {
                            bytes: au,
                            presentation_time: clock.instant(at),
                            keyframe: true,
                            vp8: None,
                        },
                        &provider,
                    ),
                    output::OutputStatus::Stopped
                ));
                requests.blocking_send(Some(at))?;
                let _ = ready.send(());
                finish.recv()?;
                if encoder_fails {
                    return Err(HardwareEncoderFailed.into());
                }
                Ok(())
            })?;
            let (commands, mut receiver) = mpsc::channel(1);
            commands.try_send(Command::Read)?;
            let (mut wire, mut writer) = tokio::io::duplex(32);
            let ipc = async {
                let result =
                    serve(&mut receiver, &mut writer, frames, encoding, ended, clock).await;
                let terminal_write = write_ended(&mut writer, &result).await;
                (result, terminal_write)
            };
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                queued.await?;
                tokio::pin!(ipc);
                // Neither header fits before the reader starts draining the pipe.
                assert!(futures_util::poll!(&mut ipc).is_pending());
                let drain = async {
                    let Reply::NeedFrame { after, .. } = read_json(&mut wire).await? else {
                        bail!("expected frame grant first");
                    };
                    assert_eq!(after, Some(at));
                    let Reply::Au {
                        qpc,
                        keyframe,
                        non_reference,
                        length,
                        implementation: actual,
                    } = read_json(&mut wire).await?
                    else {
                        bail!("expected AU after grant");
                    };
                    assert_eq!(qpc, clock.presentation_qpc(clock.instant(at)));
                    assert!(keyframe);
                    assert!(!non_reference);
                    assert_eq!(actual, Some(implementation));
                    assert_eq!(length, bytes.len());
                    if reader_closes {
                        assert_eq!(wire.read_u8().await?, bytes[0]);
                        drop(wire);
                        release.send(())?;
                        return Ok(());
                    }
                    let mut payload = vec![0; length];
                    wire.read_exact(&mut payload).await?;
                    assert_eq!(payload, bytes);
                    release.send(())?;
                    let Reply::EncodingEnded {
                        error,
                        device_removed,
                        encoder_failed,
                    } = read_json(&mut wire).await?
                    else {
                        bail!("expected terminal reply after AU bytes");
                    };
                    assert_eq!(
                        error,
                        encoder_fails.then(|| HardwareEncoderFailed.to_string())
                    );
                    assert_eq!(device_removed, None);
                    assert_eq!(encoder_failed, encoder_fails);
                    Ok::<_, anyhow::Error>(())
                };
                let ((result, terminal_write), drained) = tokio::join!(&mut ipc, drain);
                drained?;
                if reader_closes {
                    for error in [result.unwrap_err(), terminal_write.unwrap_err()] {
                        assert_eq!(
                            error.downcast_ref::<std::io::Error>().unwrap().kind(),
                            std::io::ErrorKind::BrokenPipe
                        );
                    }
                } else {
                    terminal_write?;
                    if encoder_fails {
                        assert!(result.unwrap_err().is::<HardwareEncoderFailed>());
                    } else {
                        result?;
                    }
                }
                Ok::<_, anyhow::Error>(())
            })
            .await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn implementation_crosses_worker_ipc_only_when_independent_output_changes_it() -> Result<()> {
        let (requests, frames) = mpsc::channel(1);
        let clock = CaptureClock::new()?;
        let at = clock.now()?;
        let provider = |name: &str| EncoderImplementation {
            provider: Some(name.into()),
            execution: super::super::ActualEncoderExecution::Software,
        };
        let (first, next) = (provider("First MFT"), provider("Replacement MFT"));
        let implementations = [first.clone(), first.clone(), next.clone(), next.clone()];
        let (encoding, ended) = output::Encoding::spawn(requests, move |worker| {
            for (index, implementation) in implementations.iter().enumerate() {
                if matches!(
                    worker.output(
                        crate::EncodedFrame {
                            bytes: vec![index as u8],
                            presentation_time: clock.instant(at + index as i64),
                            keyframe: index != 2,
                            vp8: None,
                        },
                        implementation,
                    ),
                    output::OutputStatus::Stopped
                ) {
                    break;
                }
            }
            let mut state = worker.state.lock().unwrap();
            while !state.stop {
                state = worker.changed.wait(state).unwrap();
            }
            Ok(())
        })?;
        let (commands, mut receiver) = mpsc::channel(1);
        let (mut wire, mut writer) = tokio::io::duplex(4096);
        let run = serve(&mut receiver, &mut writer, frames, encoding, ended, clock);
        let read = async {
            for (index, expected) in [Some(first), None, None, Some(next)].into_iter().enumerate() {
                commands.send(Command::Read).await?;
                let Reply::Au { implementation, length, .. } = read_json(&mut wire).await? else {
                    bail!("expected access unit");
                };
                assert_eq!(implementation, expected);
                assert_eq!(length, 1);
                assert_eq!(wire.read_u8().await?, index as u8);
            }
            commands.send(Command::Stop).await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::try_join!(run, read)
        }).await??;
        Ok(())
    }

    #[tokio::test]
    async fn limitation_record_crosses_worker_ipc_without_access_unit() -> Result<()> {
        for with_read in [false, true] {
            let (requests, frames) = mpsc::channel(1);
            let clock = CaptureClock::new()?;
            let at = clock.now()?;
            use super::super::adaptation::{LimitationDurations, LimitationObservation};
            let record = LimitationObservation {
                durations: LimitationDurations { none: 40, bandwidth: 900, cpu: 0 },
                processing_since: Some(50),
            };
            let (encoding, ended) = output::Encoding::spawn(requests.clone(), move |worker| {
                worker.state.lock().unwrap().limitation = record;
                requests.blocking_send(Some(at))?;
                let mut state = worker.state.lock().unwrap();
                while !state.stop {
                    state = worker.changed.wait(state).unwrap();
                }
                Ok(())
            })?;
            let (commands, mut receiver) = mpsc::channel(1);
            if with_read {
                commands.try_send(Command::Read)?;
            }
            let (mut wire, writer) = tokio::io::duplex(4096);
            let mut writer = tokio::io::BufWriter::new(writer);
            let run = serve(&mut receiver, &mut writer, frames, encoding, ended, clock);
            let read = async {
                let Reply::NeedFrame { after, limitation } = read_json(&mut wire).await? else {
                    bail!("expected frame request without AU");
                };
                assert_eq!((after, limitation), (Some(at), record));
                commands.send(Command::Stop).await?;
                Ok::<_, anyhow::Error>(())
            };
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                tokio::try_join!(run, read)
            })
            .await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn encoder_exit_wakes_idle_ipc_and_preserves_the_worker_cause() -> Result<()> {
        use super::super::mf_common::HardwareEncoderFailed;
        for unwind in [false, true] {
            let (requests, frames) = mpsc::channel(1);
            let (release, start) = std::sync::mpsc::channel();
            let (encoding, ended) = output::Encoding::spawn(requests, move |worker| {
                start.recv().unwrap();
                if unwind {
                    let _state = worker.state.lock().unwrap();
                    panic!("synthetic encoder panic");
                }
                Err(HardwareEncoderFailed.into())
            })?;
            let (_commands, mut receiver) = mpsc::channel(1);
            let mut sink = tokio::io::sink();
            let ipc = serve(
                &mut receiver,
                &mut sink,
                frames,
                encoding,
                ended,
                CaptureClock::new()?,
            );
            tokio::pin!(ipc);
            assert!(futures_util::poll!(&mut ipc).is_pending());
            release.send(())?;
            let error = tokio::time::timeout(std::time::Duration::from_secs(3), ipc)
                .await?
                .unwrap_err();
            if unwind {
                assert_eq!(error.to_string(), "encoder worker panicked");
            } else {
                assert!(error.is::<HardwareEncoderFailed>());
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn active_bitrate_command_joins_encoder_after_a_locked_panic() -> Result<()> {
        let (commands, mut receiver) = mpsc::channel(1);
        commands.try_send(Command::Bitrate { bitrate: 500_000 })?;
        let (requests, frames) = mpsc::channel(1);
        let (holding, locked) = tokio::sync::oneshot::channel();
        let (encoding, ended) = output::Encoding::spawn(requests, move |worker| {
            let _state = worker.state.lock().unwrap();
            holding.send(()).unwrap();
            // Capacity returns only after IPC has selected the bitrate command.
            commands.blocking_send(Command::Stop).unwrap();
            panic!("synthetic encoder panic with a bitrate command in flight");
        })?;
        locked.await?;
        let error = serve(
            &mut receiver,
            &mut tokio::io::sink(),
            frames,
            encoding,
            ended,
            CaptureClock::new()?,
        )
        .await
        .unwrap_err();
        assert_eq!(error.to_string(), "encoder worker panicked");
        Ok(())
    }

    #[test]
    fn stopped_command_yields_to_joined_cause_but_ipc_failure_does_not() {
        use super::super::mf_common::HardwareEncoderFailed;
        let joined = || Err(HardwareEncoderFailed.into());
        let stopped = Err(anyhow::Error::from(output::EncodingStopped).context("bitrate command"));
        assert!(joined_result(stopped, joined())
            .unwrap_err()
            .is::<HardwareEncoderFailed>());
        assert!(joined_result(Ok(()), joined())
            .unwrap_err()
            .is::<HardwareEncoderFailed>());
        let ipc = Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into());
        assert!(joined_result(ipc, joined())
            .unwrap_err()
            .is::<std::io::Error>());
        let stopped = Err(output::EncodingStopped.into());
        assert!(joined_result(stopped, Ok(()))
            .unwrap_err()
            .is::<output::EncodingStopped>());
    }
}
