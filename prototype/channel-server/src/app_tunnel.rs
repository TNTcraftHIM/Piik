//! A Quick Tunnel is one owned cloudflared child; cloudflared owns reconnection.
//! A site's public address is a [`Link`]: the site outlives the child that carries it.
use anyhow::{Context, Result};
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::{Child, Command},
    sync::{oneshot, watch},
    task::JoinHandle,
    time::{timeout_at, Instant},
};
use url::Url;
use uuid::Uuid;

/// Once registered, how long the App asks the new public name for its first answer.
const HEALTH_CHECK_WINDOW: Duration = Duration::from_secs(30);
/// A terminated child may leave its last pipe open in a descendant. Only drain buffered diagnostics.
const EXIT_OUTPUT_GRACE: Duration = Duration::from_secs(1);
/// How often a name that has not answered yet is asked again.
const PROBE_INTERVAL: Duration = Duration::from_secs(1);
// Match cloudflared's default edge backoff window: https://github.com/cloudflare/cloudflared/blob/dc57315806d5faa8715f728fd37b5302c81c467b/retry/backoffhandler.go
const RETRY_FIRST: Duration = Duration::from_secs(2);
const RETRY_MAX: Duration = Duration::from_secs(32);
const MAX_LOG_LINE: usize = 64 * 1024;

#[derive(Debug)]
pub struct Failure {
    ended: Ended,
    detail: String,
}
impl Failure {
    fn new(reason: &'static str, detail: impl std::fmt::Display) -> Self {
        Self {
            ended: Ended::of(reason),
            detail: detail.to_string(),
        }
    }
}

/// Why a site has no carrier: a fixed class, and the child's exit code where it exited by itself.
/// Diagnostics retain only recognized progress and numeric HTTP status.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ended {
    pub reason: &'static str,
    pub status: Option<i32>,
    progress: Progress,
}
impl Ended {
    pub fn provider(self) -> Option<serde_json::Value> {
        let stage = match self.progress {
            Progress::NotObserved => return None,
            Progress::RequestingAddress => "requesting-address",
            Progress::AddressRequestFailed => "address-request-failed",
            Progress::AddressResponseInvalid => "address-response-invalid",
            Progress::AllocationHttpStatus(status) => return Some(serde_json::json!({
                "stage": "allocation-http-status", "httpStatus": status
            })),
            Progress::AddressRejected => "address-rejected",
            Progress::AwaitingEdgeRegistration => "awaiting-edge-registration",
            Progress::EdgeRegistered => "edge-registered",
        };
        Some(serde_json::json!({"stage": stage}))
    }

    fn record(self) {
        piik_channel_native::diagnostics::public_address_ended(self.reason, self.status, self.provider().as_ref());
    }

    const fn of(reason: &'static str) -> Self {
        Self { reason, status: None, progress: Progress::NotObserved }
    }
}
/// Printed by the pinned provider as JSON progress and a plain final CLI error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Progress {
    NotObserved,
    RequestingAddress,
    AddressRequestFailed,
    AddressResponseInvalid,
    AllocationHttpStatus(u16),
    AddressRejected,
    AwaitingEdgeRegistration,
    EdgeRegistered,
}

impl Progress {
    fn allocation(message: &str) -> Option<Self> {
        let message = message.trim_end();
        if message == "Requesting new quick Tunnel on trycloudflare.com..." {
            Some(Self::RequestingAddress)
        } else if let Some(status) = message.strip_prefix("quick tunnel provisioning failed with status ") {
            let code = status.split_once(':').map_or(status, |(code, _)| code);
            let status = code
                .parse::<u16>()
                .ok()
                .filter(|value| code.len() == 3 && (100..=599).contains(value));
            Some(status.map_or(Self::AddressRejected, Self::AllocationHttpStatus))
        } else if message == "quick tunnel provisioning failed" || message.starts_with("quick tunnel provisioning failed:") {
            Some(Self::AddressRejected)
        } else if message.starts_with("failed to request quick Tunnel:") {
            Some(Self::AddressRequestFailed)
        } else if message.starts_with("failed to unmarshal quick Tunnel:") || message.starts_with("failed to read quick-tunnel response:") {
            Some(Self::AddressResponseInvalid)
        } else {
            None
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}
impl std::error::Error for Failure {}

pub struct Tunnel {
    origin: String,
    // Dropping an unfinished start or a live owner also wakes the child owner.
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<Result<Ended>>>,
}

impl Tunnel {
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// Resolves when the child is gone, with how it went.
    pub async fn wait(&mut self) -> Ended {
        let Some(task) = self.task.as_mut() else {
            return Ended::of("tunnel-stopped");
        };
        let result = task.await;
        self.task = None;
        match result {
            Ok(Ok(ended)) => ended,
            // Our own description of what went wrong with the child, never its output.
            Ok(Err(error)) => {
                log::warn!(target: "piik.app", "public tunnel failed: {error}");
                Ended::of("tunnel-failed")
            }
            Err(_) => Ended::of("tunnel-failed"),
        }
    }

    pub async fn close(mut self) -> Ended {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.wait().await
    }
}

/// Asks a public address for this site's own health marker, as a visitor's request would.
pub type Probe = std::sync::Arc<dyn Fn(String) -> HealthCheck + Send + Sync>;
type HealthCheck = Pin<Box<dyn Future<Output = bool> + Send>>;

/// What a site started with a temporary public address has for one at a moment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    Acquiring { last_failure: Option<Ended> },
    /// `reachable` is what asking the public name from this computer last found, if known.
    /// It is a report: this computer's own name service or proxy can fail a name that works.
    Published { origin: String, reachable: Option<bool> },
    Unavailable(Ended),
}
impl Address {
    pub fn origin(&self) -> Option<&str> {
        match self {
            Self::Published { origin, .. } => Some(origin),
            _ => None,
        }
    }
}

enum Carrier {
    Acquiring {
        last_failure: Option<Ended>,
        cancel: watch::Sender<bool>,
        task: JoinHandle<std::result::Result<Tunnel, Ended>>,
    },
    Published { tunnel: Tunnel, reachable: Option<bool>, check: Option<HealthCheck> },
    Unavailable(Ended),
}

/// The temporary public address of one local site, which outlives every carrier of it. A carrier is
/// acquired at startup and when its person asks. Failed attempts back off until the link is given out.
pub struct Link {
    executable: PathBuf,
    local_origin: String,
    probe: Probe,
    /// How long to check a registered public name before reporting it as unconfirmed.
    patience: Duration,
    retry: Duration,
    carrier: Carrier,
}

impl Link {
    pub fn acquiring(executable: PathBuf, local_origin: String, probe: Probe) -> Self {
        let mut link = Self {
            executable,
            local_origin,
            probe,
            patience: HEALTH_CHECK_WINDOW,
            retry: RETRY_FIRST,
            carrier: Carrier::Unavailable(Ended::of("tunnel-stopped")),
        };
        link.acquire(None);
        link
    }

    pub fn address(&self) -> Address {
        match &self.carrier {
            Carrier::Acquiring { last_failure, .. } => Address::Acquiring { last_failure: *last_failure },
            Carrier::Published { tunnel, reachable, .. } => Address::Published {
                origin: tunnel.origin().to_owned(),
                reachable: *reachable,
            },
            Carrier::Unavailable(ended) => Address::Unavailable(*ended),
        }
    }

    /// Resolves with the new address when it changes: an acquisition finished either way, or the
    /// carrier's reachability was checked or it ended.
    pub async fn changed(&mut self) -> Address {
        self.carrier = match &mut self.carrier {
            Carrier::Unavailable(_) => std::future::pending().await,
            Carrier::Published { tunnel, reachable, check } => {
                tokio::select! {
                    biased;
                    ended = tunnel.wait() => Carrier::Unavailable(ended),
                    found = async {
                        match check.as_mut() {
                            Some(check) => check.await,
                            None => std::future::pending().await,
                        }
                    } => {
                        *reachable = Some(found);
                        *check = None;
                        return self.address();
                    }
                }
            }
            Carrier::Acquiring { task, .. } => match task.await {
                Ok(Ok(tunnel)) => {
                    let check = Box::pin(check_public_name(self.probe.clone(), tunnel.origin().to_owned(), self.patience));
                    Carrier::Published { tunnel, reachable: None, check: Some(check) }
                }
                result => {
                    let ended = match result {
                        Ok(Err(ended)) => ended,
                        _ => Ended::of("tunnel-failed"),
                    };
                    if ended.reason != "tunnel-unavailable" {
                        ended.record();
                        self.acquire(Some(ended));
                        return self.address();
                    }
                    Carrier::Unavailable(ended)
                }
            },
        };
        if let Carrier::Unavailable(ended) = &self.carrier {
            ended.record();
        }
        self.address()
    }

    /// The person asks for another address. An acquisition already under way is the answer.
    pub async fn replace(&mut self) -> Address {
        if !matches!(self.carrier, Carrier::Acquiring { .. }) {
            self.retire().await;
            self.retry = RETRY_FIRST;
            self.acquire(None);
        }
        self.address()
    }

    /// End only an outstanding request. A late click cannot retire a published address.
    pub async fn cancel(&mut self) -> Address {
        if matches!(self.carrier, Carrier::Acquiring { .. }) {
            self.retire().await;
        }
        self.address()
    }

    /// What asking the address found, where it is still the address that was asked.
    pub fn checked(&mut self, asked: &str, found: bool) -> Address {
        if let Carrier::Published { tunnel, reachable, check } = &mut self.carrier {
            if tunnel.origin() == asked {
                *reachable = Some(found);
                *check = None;
            }
        }
        self.address()
    }

    pub async fn close(mut self) {
        self.retire().await;
    }

    fn acquire(&mut self, last_failure: Option<Ended>) {
        let delay = last_failure.map(|_| self.retry);
        if let Some(backoff) = delay {
            log::info!(target: "piik.app", "{}", serde_json::json!({"event":"public_address_retry","delayMs":backoff.as_millis()}));
            self.retry = self.retry.saturating_mul(2).min(RETRY_MAX);
        }
        let (cancel, cancelled) = watch::channel(false);
        let (executable, local_origin) = (self.executable.clone(), self.local_origin.clone());
        let task = tokio::spawn(async move {
            let stopped = |mut cancelled: watch::Receiver<bool>| async move {
                let _ = cancelled.wait_for(|cancelled| *cancelled).await;
            };
            if let Some(delay) = delay {
                tokio::select! {
                    biased;
                    _ = stopped(cancelled.clone()) => return Err(Ended::of("tunnel-stopped")),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            start(&executable, &local_origin, stopped(cancelled))
                .await
                .map_err(|failure| failure.ended)
        });
        self.carrier = Carrier::Acquiring { last_failure, cancel, task };
    }

    async fn retire(&mut self) {
        match std::mem::replace(&mut self.carrier, Carrier::Unavailable(Ended::of("tunnel-stopped"))) {
            Carrier::Published { tunnel, check, .. } => {
                drop(check);
                tunnel.close().await;
            }
            Carrier::Acquiring { cancel, task, .. } => {
                cancel.send_replace(true);
                // An acquisition that had just finished hands its carrier over to be closed.
                if let Ok(Ok(tunnel)) = task.await {
                    tunnel.close().await;
                }
            }
            Carrier::Unavailable(_) => {}
        }
    }
}

async fn check_public_name(probe: Probe, origin: String, patience: Duration) -> bool {
    let deadline = Instant::now() + patience;
    loop {
        if matches!(timeout_at(deadline, probe(origin.clone())).await, Ok(true)) {
            return true;
        }
        if Instant::now() + PROBE_INTERVAL > deadline {
            return false;
        }
        tokio::time::sleep(PROBE_INTERVAL).await;
    }
}

/// The provider owns registration and transport fallback until the caller cancels. A returned tunnel is closed
/// after the caller has drained its local service, preserving ordered App shutdown.
pub async fn start(
    executable: &Path,
    local_origin: &str,
    cancelled: impl Future<Output = ()>,
) -> std::result::Result<Tunnel, Failure> {
    let config = TemporaryConfig::new().map_err(|error| Failure::new("tunnel-start", error))?;
    let mut command = Command::new(executable);
    command
        .args(["tunnel", "--config"])
        .arg(&config.0)
        .args([
            "--no-autoupdate",
            "--loglevel",
            "info",
            "--output",
            "json",
            "--protocol",
            "auto",
            "--max-edge-addr-retries",
            "0",
            "--url",
            local_origin,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // An inherited named-tunnel selection must not replace this Quick Tunnel.
    for (key, _) in std::env::vars_os() {
        if key
            .to_str()
            .is_some_and(|key| key.to_ascii_uppercase().starts_with("TUNNEL_"))
        {
            command.env_remove(key);
        }
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    #[cfg(windows)]
    let job = piik_channel_native::windows_job::Job::new()
        .map_err(|error| Failure::new("tunnel-start", error))?;
    let mut child = command.spawn().map_err(|error| {
        log::warn!(target: "piik.app", "{}", serde_json::json!({"event":"tunnel_spawn_failed","kind":format!("{:?}",error.kind()), "osError":error.raw_os_error()}));
        Failure::new(
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
            ) {
                "tunnel-unavailable"
            } else {
                "tunnel-start"
            },
            error,
        )
    })?;
    let setup = (|| -> Result<_> {
        #[cfg(windows)]
        job.assign(
            child
                .raw_handle()
                .context("missing tunnel process handle")?,
        )?;
        let stdout = piik_channel_native::child_output::stdout(&mut child)?;
        let stderr = piik_channel_native::child_output::stderr(&mut child)?;
        Ok((stdout, stderr))
    })();
    let (stdout, stderr) = match setup {
        Ok(streams) => streams,
        Err(error) => {
            child
                .kill()
                .await
                .map_err(|error| Failure::new("tunnel-start", error))?;
            return Err(Failure::new("tunnel-start", error));
        }
    };
    let (ready, registered) = oneshot::channel();
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        #[cfg(windows)]
        let _job = job;
        let _config = config;
        let result = supervise(&mut child, stdout, stderr, ready, stopped).await;
        // Join the child before releasing its temporary configuration.
        if child.try_wait()?.is_none() {
            child.kill().await.context("public tunnel could not stop")?;
        }
        result
    });
    let mut tunnel = Tunnel {
        origin: String::new(),
        stop: Some(stop),
        task: Some(task),
    };
    let acquired = tokio::select! {
        biased;
        _ = cancelled => Err(Failure::new("tunnel-stopped", "public tunnel startup cancelled")),
        result = registered => result.map_err(|_| Failure::new("tunnel-exited", "public tunnel exited before connecting")),
    };
    match acquired {
        Ok(origin) => {
            tunnel.origin = origin;
            Ok(tunnel)
        }
        Err(mut error) => {
            // The child that exited before it connected says with what status.
            let ended = tunnel.close().await;
            error.ended.status = ended.status;
            error.ended.progress = ended.progress;
            Err(error)
        }
    }
}

async fn supervise(
    child: &mut Child,
    stdout: impl AsyncRead + Unpin,
    stderr: impl AsyncRead + Unpin,
    ready: oneshot::Sender<String>,
    mut stopped: oneshot::Receiver<()>,
) -> Result<Ended> {
    let (mut stdout, mut stderr) = (BufReader::new(stdout), BufReader::new(stderr));
    // Each pipe keeps its partial line, or None while skipping an oversized one.
    let (mut stdout_line, mut stderr_line) = (Some(Vec::new()), Some(Vec::new()));
    let (mut stdout_closed, mut stderr_closed) = (false, false);
    let mut ready = Some(ready);
    let mut origin = None;
    let mut registered = false;
    let mut progress = Progress::NotObserved;
    let mut exited = None;
    let drain = tokio::time::sleep(EXIT_OUTPUT_GRACE);
    tokio::pin!(drain);
    loop {
        // A published link ends immediately. Before registration, collect the final CLI error.
        if exited.is_some() && (ready.is_none() || (stdout_closed && stderr_closed)) {
            break;
        }
        let line = tokio::select! {
            _ = &mut stopped => break,
            _ = &mut drain, if exited.is_some() => break,
            status = child.wait(), if exited.is_none() => {
                exited = Some(status?);
                drain.as_mut().reset(Instant::now() + EXIT_OUTPUT_GRACE);
                None
            },
            line = log_line(&mut stdout, &mut stdout_line), if !stdout_closed => {
                let line = line?;
                stdout_closed = line.is_none();
                line
            },
            line = log_line(&mut stderr, &mut stderr_line), if !stderr_closed => {
                let line = line?;
                stderr_closed = line.is_none();
                line
            },
        };
        if let Some(line) = line.filter(|_| ready.is_some()) {
            let entry = serde_json::from_str::<serde_json::Value>(&line).ok();
            let message = entry
                .as_ref()
                .and_then(|entry| entry.get("message"))
                .and_then(|message| message.as_str())
                .unwrap_or(&line);
            if origin.is_none() {
                origin = quick_origin(message);
            }
            registered |= message.contains("Registered tunnel connection");
            let previous = progress;
            if registered {
                progress = Progress::EdgeRegistered;
            } else if origin.is_some() {
                progress = Progress::AwaitingEdgeRegistration;
            } else if let Some(observed) = Progress::allocation(message) {
                progress = observed;
            }
            if progress != previous {
                let provider = Ended { progress, ..Ended::of("tunnel-progress") }.provider();
                log::info!(target: "piik.app", "{}", serde_json::json!({"event":"tunnel_progress","provider":provider}));
            }
            // Dependency output is consumed, not forwarded: it may include
            // credentials and private path identifiers as structured fields.
        }
        if exited.is_none() && registered && origin.is_some() && ready.is_some() {
            if child.try_wait()?.is_some() {
                // Let the wait arm record the exit and start its bounded output drain.
                continue;
            }
            let _ = ready.take().unwrap().send(origin.take().unwrap());
        }
    }
    Ok(Ended {
        reason: if exited.is_some() { "tunnel-exited" } else { "tunnel-stopped" },
        status: exited.and_then(|status| status.code()),
        progress,
    })
}

async fn log_line(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    line: &mut Option<Vec<u8>>,
) -> Result<Option<String>> {
    loop {
        let buffer = reader.fill_buf().await?;
        if buffer.is_empty() {
            return Ok(line.take().filter(|bytes| !bytes.is_empty())
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned()));
        }
        let end = buffer
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|end| end + 1);
        let length = end.unwrap_or(buffer.len());
        if let Some(bytes) = line {
            if length <= MAX_LOG_LINE - bytes.len() {
                bytes.extend_from_slice(&buffer[..length]);
            } else {
                *line = None;
            }
        }
        reader.consume(length);
        if end.is_some() {
            if let Some(bytes) = line.replace(Vec::new()) {
                return Ok(Some(String::from_utf8_lossy(&bytes).into_owned()));
            }
        }
    }
}

fn quick_origin(message: &str) -> Option<String> {
    message.split_ascii_whitespace().find_map(quick_tunnel_origin)
}

pub(super) fn quick_tunnel_origin(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    let label = url.host_str()?.strip_suffix(".trycloudflare.com")?;
    if url.scheme() != "https"
        || label.is_empty()
        || !label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

struct TemporaryConfig(PathBuf);
impl TemporaryConfig {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("piik-quick-tunnel-{}.yml", Uuid::new_v4()));
        let config = Self(path);
        std::fs::write(&config.0, "metrics: 127.0.0.1:0\n")
            .context("public tunnel configuration could not be created")?;
        Ok(config)
    }
}
impl Drop for TemporaryConfig {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A child that behaves as the tunnel program does toward its owner, and touches no network: it
/// prints the address it finds in a file and a registered connection, then lives until told to end.
#[cfg(test)]
pub(super) mod stand_in {
    use std::path::{Path, PathBuf};

    #[cfg(windows)]
    const NAME: &str = "tunnel.cmd";
    #[cfg(windows)]
    const SCRIPT: &str = "@echo off\r\n\
        echo start>>\"%~dp0starts.txt\"\r\n\
        :registration\r\n\
        if not exist \"%~dp0hold.txt\" goto publish\r\n\
        waitfor /t 1 piik-tunnel-stand-in >nul 2>nul\r\n\
        goto registration\r\n\
        :publish\r\n\
        if exist \"%~dp0diagnostic.txt\" type \"%~dp0diagnostic.txt\"\r\n\
        set /p origin=<\"%~dp0origin.txt\"\r\n\
        echo {\"message\":\"%origin%\"}\r\n\
        echo {\"message\":\"Registered tunnel connection\"}\r\n\
        if exist \"%~dp0diagnostic.txt\" type \"%~dp0diagnostic.txt\"\r\n\
        :wait\r\n\
        if exist \"%~dp0end.txt\" goto end\r\n\
        waitfor /t 1 piik-tunnel-stand-in >nul 2>nul\r\n\
        goto wait\r\n\
        :end\r\n\
        del \"%~dp0end.txt\"\r\n\
        exit /b 3\r\n";
    #[cfg(not(windows))]
    const NAME: &str = "tunnel.sh";
    #[cfg(not(windows))]
    const SCRIPT: &str = "#!/bin/sh\n\
        dir=$(dirname \"$0\")\n\
        echo start >> \"$dir/starts.txt\"\n\
        while [ -e \"$dir/hold.txt\" ]; do sleep 0.05; done\n\
        if [ -f \"$dir/diagnostic.txt\" ]; then cat \"$dir/diagnostic.txt\"; fi\n\
        printf '{\"message\":\"%s\"}\\n{\"message\":\"Registered tunnel connection\"}\\n' \"$(cat \"$dir/origin.txt\")\"\n\
        if [ -f \"$dir/diagnostic.txt\" ]; then cat \"$dir/diagnostic.txt\"; fi\n\
        while [ ! -e \"$dir/end.txt\" ]; do sleep 0.05; done\n\
        rm \"$dir/end.txt\"\n\
        exit 3\n";

    /// Where the program is, or will be once it is created.
    pub fn path(directory: &Path) -> PathBuf {
        directory.join(NAME)
    }

    /// The program, in a directory of its own, with the address its next start will print.
    pub fn create(directory: &Path, label: &str) -> PathBuf {
        let program = path(directory);
        std::fs::write(&program, SCRIPT).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        next(directory, label);
        program
    }

    pub fn origin(label: &str) -> String {
        format!("https://{label}.trycloudflare.com")
    }

    pub async fn wait_for_start(directory: &Path) {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !directory.join("starts.txt").exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.expect("provider was launched");
    }

    /// The address the next start prints.
    pub fn next(directory: &Path, label: &str) {
        std::fs::write(directory.join("origin.txt"), origin(label)).unwrap();
    }

    /// The running child exits by itself, as a carrier that is lost does.
    pub fn end(directory: &Path) {
        std::fs::write(directory.join("end.txt"), "").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tokio::time::timeout;

    const LOCAL: &str = "http://127.0.0.1:8790";

    /// A probe that answers no this many times and yes after, and counts what it was asked.
    fn probe(refusals: usize) -> (Probe, Arc<AtomicUsize>) {
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        (Arc::new(move |_| {
            let reached = count.fetch_add(1, Ordering::SeqCst) >= refusals;
            Box::pin(async move { reached })
        }), asked)
    }

    async fn next(link: &mut Link) -> Address {
        timeout(Duration::from_secs(20), link.changed()).await.expect("the address changes")
    }

    fn link_with(program: PathBuf, probe: Probe, patience: Duration) -> Link {
        Link {
            executable: program,
            local_origin: LOCAL.into(),
            probe,
            patience,
            retry: RETRY_FIRST,
            carrier: Carrier::Unavailable(Ended::of("tunnel-stopped")),
        }
    }

    fn published(label: &str, reachable: Option<bool>) -> Address {
        Address::Published { origin: stand_in::origin(label), reachable }
    }

    #[tokio::test]
    async fn partial_and_oversized_records_survive_the_other_pipe_winning_select() {
        use tokio::io::AsyncWriteExt;

        for prefix in [b"partial ".to_vec(), vec![b'x'; MAX_LOG_LINE + 1]] {
            let (mut writer, stream) = tokio::io::duplex(MAX_LOG_LINE + 1);
            writer.write_all(&prefix).await.unwrap();
            let mut stdout = BufReader::new(stream);
            let mut stdout_line = Some(Vec::new());
            let mut stderr = &b"other pipe\n"[..];
            let mut stderr_line = Some(Vec::new());
            tokio::select! {
                biased;
                result = log_line(&mut stdout, &mut stdout_line) => panic!("unfinished line: {result:?}"),
                result = log_line(&mut stderr, &mut stderr_line) => assert_eq!(result.unwrap().as_deref(), Some("other pipe\n")),
            }
            writer.write_all(b"suffix\nreal final line").await.unwrap();
            drop(writer);
            if prefix.len() <= MAX_LOG_LINE {
                assert_eq!(log_line(&mut stdout, &mut stdout_line).await.unwrap().as_deref(), Some("partial suffix\n"));
            }
            assert_eq!(log_line(&mut stdout, &mut stdout_line).await.unwrap().as_deref(), Some("real final line"));
            assert!(log_line(&mut stdout, &mut stdout_line).await.unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn an_early_exit_keeps_only_the_provider_status_and_drain_is_cancellable() {
        use tokio::io::AsyncWriteExt;

        for (drain, cancel) in [(true, false), (false, true), (false, false)] {
            #[cfg(windows)]
            let mut child = Command::new("cmd.exe").args(["/d", "/c", "exit 1"]).spawn().unwrap();
            #[cfg(unix)]
            let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
            assert_eq!(child.wait().await.unwrap().code(), Some(1));
            let (mut writer, pipe) = tokio::io::duplex(1024);
            let (ready, _registered) = oneshot::channel();
            let (stop, stopped) = oneshot::channel();
            let mut owner = tokio::spawn(async move {
                supervise(&mut child, tokio::io::empty(), pipe, ready, stopped).await.unwrap()
            });
            tokio::task::yield_now().await;
            if drain {
                writer.write_all(b"quick tunnel provisioning failed with status 429: private-provider-text").await.unwrap();
                drop(writer);
                let ended = owner.await.unwrap();
                assert_eq!(ended.status, Some(1));
                assert_eq!(ended.progress, Progress::AllocationHttpStatus(429));
            } else {
                assert!(timeout(Duration::from_millis(20), &mut owner).await.is_err());
                if cancel {
                    stop.send(()).unwrap();
                }
                let ended = timeout(EXIT_OUTPUT_GRACE + Duration::from_secs(1), owner)
                    .await.expect("an inherited pipe cannot hold the owner").unwrap();
                assert_eq!(ended.status, Some(1));
            }
        }
        assert_eq!(Progress::allocation("failed to request quick Tunnel: Post <private>"), Some(Progress::AddressRequestFailed));
        assert_eq!(Progress::allocation("failed to unmarshal quick Tunnel: <private>"), Some(Progress::AddressResponseInvalid));
        assert_eq!(Progress::allocation("unrecognized private output"), None);
    }

    #[tokio::test]
    async fn a_provider_rejection_reaches_the_existing_report_without_its_message() {
        use std::io::Read;

        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "refused-address");
        #[cfg(windows)]
        let script = "@echo off\r\necho quick tunnel provisioning failed with status 429: opaque-mock-content 1>&2\r\nexit /b 1\r\n";
        #[cfg(unix)]
        let script = "#!/bin/sh\nprintf '%s\\n' 'quick tunnel provisioning failed with status 429: opaque-mock-content' >&2\nexit 1\n";
        std::fs::write(&program, script).unwrap();
        piik_channel_native::diagnostics::install().unwrap();
        let (probe, asked) = probe(0);
        let mut link = link_with(program.clone(), probe, HEALTH_CHECK_WINDOW);
        link.retry = Duration::from_millis(400);
        link.acquire(None);
        let Address::Acquiring { last_failure: Some(ended) } = next(&mut link).await else { panic!("expected the provider failure") };
        // Read at once: the tail is bounded, and the process's other tests write to it too.
        let facts = serde_json::to_string(&piik_channel_native::diagnostics::session_tail(0)).unwrap();
        assert_eq!(ended.status, Some(1));
        assert_eq!(asked.load(Ordering::SeqCst), 0);
        assert!(timeout(Duration::from_millis(100), link.changed()).await.is_err(), "retry waits for backoff");
        // Replace the deliberately failing fixture before the next attempt.
        stand_in::create(directory.path(), "recovered-address");
        assert_eq!(next(&mut link).await, published("recovered-address", None));
        assert_eq!(next(&mut link).await, published("recovered-address", Some(true)));
        link.close().await;
        let mut output = std::io::Cursor::new(Vec::new());
        piik_channel_native::diagnostics::snapshot().write_archive(&mut output, "test", "test", "test", Default::default()).unwrap();
        let mut zip = zip::ZipArchive::new(output).unwrap();
        let mut events = String::new();
        zip.by_name("events.ndjson").unwrap().read_to_string(&mut events).unwrap();
        assert_eq!(ended.provider(), Some(serde_json::json!({"stage":"allocation-http-status","httpStatus":429})));
        assert!(events.contains("public_address_ended"));
        assert!(facts.contains("allocation-http-status"));
        assert!(!facts.contains("opaque-mock-content"));
        assert!(!events.contains("opaque-mock-content"));
    }

    #[tokio::test]
    async fn a_lost_address_stays_lost_until_its_person_asks() {
        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "first-address");
        let mut diagnostic = vec![b'x'; MAX_LOG_LINE + 1];
        diagnostic.push(b'\n');
        std::fs::write(directory.path().join("diagnostic.txt"), diagnostic).unwrap();
        let (probe, asked) = probe(0);
        let mut link = Link::acquiring(program, LOCAL.into(), probe);
        assert_eq!(link.address(), Address::Acquiring { last_failure: None });
        assert_eq!(next(&mut link).await, published("first-address", None));
        assert_eq!(asked.load(Ordering::SeqCst), 0, "the link is available before the check");
        assert_eq!(next(&mut link).await, published("first-address", Some(true)));

        // Lost: the status the child left with is kept, and nothing is acquired unasked.
        stand_in::next(directory.path(), "second-address");
        stand_in::end(directory.path());
        assert_eq!(next(&mut link).await, Address::Unavailable(Ended { reason: "tunnel-exited", status: Some(3), progress: Progress::EdgeRegistered }));
        assert!(timeout(Duration::from_millis(300), link.changed()).await.is_err());

        // Asked: one acquisition, however often it is asked meanwhile.
        assert_eq!(link.replace().await, Address::Acquiring { last_failure: None });
        assert_eq!(link.replace().await, Address::Acquiring { last_failure: None });
        assert_eq!(next(&mut link).await, published("second-address", None));

        // Asked while it works: the working carrier ends first, so two never run for one site.
        stand_in::next(directory.path(), "third-address");
        assert_eq!(link.replace().await, Address::Acquiring { last_failure: None });
        assert_eq!(next(&mut link).await, published("third-address", None));
        assert_eq!(link.checked(&stand_in::origin("second-address"), false), published("third-address", None));
        assert_eq!(next(&mut link).await, published("third-address", Some(true)));
        link.close().await;
    }

    #[tokio::test]
    async fn registration_can_finish_after_the_former_deadline() {
        let directory = tempfile::tempdir().unwrap();
        let hold = directory.path().join("hold.txt");
        std::fs::write(&hold, "").unwrap();
        let program = stand_in::create(directory.path(), "late-address");
        let (probe, asked) = probe(0);
        let mut link = Link::acquiring(program, LOCAL.into(), probe);
        stand_in::wait_for_start(directory.path()).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(31)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        assert_eq!(asked.load(Ordering::SeqCst), 0);
        std::fs::remove_file(hold).unwrap();
        assert_eq!(next(&mut link).await, published("late-address", None));
        assert_eq!(next(&mut link).await, published("late-address", Some(true)));
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert_eq!(std::fs::read_to_string(directory.path().join("starts.txt")).unwrap().lines().count(), 1);
        link.close().await;
    }

    #[tokio::test]
    async fn the_local_check_reports_an_answer_or_a_timeout_after_publication() {
        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "slow-name");
        // It answers on the third asking, as a name still spreading does.
        let (answers_late, asked) = probe(2);
        let mut link = Link::acquiring(program.clone(), LOCAL.into(), answers_late);
        assert_eq!(next(&mut link).await, published("slow-name", None));
        assert_eq!(next(&mut link).await, published("slow-name", Some(true)));
        assert_eq!(asked.load(Ordering::SeqCst), 3);
        link.close().await;

        // A hung health check ends with its own window. The registered carrier stays alive.
        let first_check = Arc::new(std::sync::OnceLock::new());
        let started = first_check.clone();
        let silent: Probe = Arc::new(move |_| {
            started.get_or_init(Instant::now);
            Box::pin(std::future::pending())
        });
        let patience = Duration::from_secs(6);
        let mut link = link_with(program, silent, patience);
        assert_eq!(link.replace().await, Address::Acquiring { last_failure: None });
        assert_eq!(next(&mut link).await, published("slow-name", None));
        assert_eq!(next(&mut link).await, published("slow-name", Some(false)));
        assert!(first_check.get().expect("health probe ran").elapsed() < patience + PROBE_INTERVAL, "the health check is bounded");
        // A later check that finds it answering is taken, and one about another name is not.
        assert_eq!(link.checked(&stand_in::origin("other-name"), true), published("slow-name", Some(false)));
        assert_eq!(link.checked(&stand_in::origin("slow-name"), true), published("slow-name", Some(true)));
        link.close().await;
    }

    #[tokio::test]
    async fn a_process_exit_withdraws_the_address_while_its_check_is_pending() {
        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "short-lived");
        let (never, asked) = probe(usize::MAX);
        let mut link = link_with(program, never, HEALTH_CHECK_WINDOW);
        assert_eq!(link.replace().await, Address::Acquiring { last_failure: None });
        assert_eq!(next(&mut link).await, published("short-lived", None));
        assert!(timeout(Duration::from_millis(30), link.changed()).await.is_err());
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        stand_in::end(directory.path());
        assert_eq!(next(&mut link).await, Address::Unavailable(Ended { reason: "tunnel-exited", status: Some(3), progress: Progress::EdgeRegistered }));
        link.close().await;
    }

    #[tokio::test]
    async fn a_program_that_cannot_start_leaves_no_address_and_its_class() {
        let directory = tempfile::tempdir().unwrap();
        let (probe, asked) = probe(0);
        let mut link = Link::acquiring(directory.path().join("missing"), LOCAL.into(), probe);
        assert_eq!(next(&mut link).await, Address::Unavailable(Ended::of("tunnel-unavailable")));
        assert_eq!(asked.load(Ordering::SeqCst), 0);
        link.close().await;
    }
}
