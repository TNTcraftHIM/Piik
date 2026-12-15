//! A Quick Tunnel is one owned cloudflared child; cloudflared owns reconnection.
//! A site's public address is a [`Link`]: the site outlives the child that carries it.
use anyhow::{Context, Result};
use piik_native::diagnostics::public_address_fact;
use serde_json::json;
use std::{
    future::Future,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::{Child, Command},
    sync::{oneshot, watch},
    task::JoinHandle,
    time::Instant,
};
use url::Url;
use uuid::Uuid;

/// A terminated child may leave its last pipe open in a descendant. Only drain buffered diagnostics.
const EXIT_OUTPUT_GRACE: Duration = Duration::from_secs(1);

// Restarting a child creates a new Quick Tunnel. Use the creation window from cloudflared's component tests:
// https://github.com/cloudflare/cloudflared/commit/11136385a2
const CREATION_RETRY_FIRST: Duration = Duration::from_secs(10);
const CREATION_RETRY_MAX: Duration = Duration::from_secs(60);
// Match the three one-second pauses of the 2.9 launcher on a transient refusal.
// A provider deadline takes precedence. Persistent refusals back off.
const STARTUP_RETRIES: u64 = 3;
const STARTUP_PAUSE: Duration = Duration::from_secs(1);
const RATE_LIMIT_RETRY_MAX: Duration = Duration::from_secs(240);
const MAX_LOG_LINE: usize = 64 * 1024;
const MAX_EDGE_ISSUE_FACTS: u8 = 16;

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
/// Diagnostics retain only recognized progress and numeric HTTP status and provider error codes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ended {
    pub reason: &'static str,
    pub status: Option<i32>,
    progress: Progress,
}
impl Ended {
    pub fn provider(self) -> Option<serde_json::Value> {
        self.progress.provider()
    }

    const fn of(reason: &'static str) -> Self {
        Self { reason, status: None, progress: Progress::NotObserved }
    }
}

fn service(alternative: bool) -> &'static str {
    if alternative { "localhost.run" } else { "cloudflare" }
}

fn record_attempt_result(attempt: u64, alternative: bool, outcome: &'static str, ended: Option<Ended>) {
    let provider = if alternative {
        ended.is_none().then(|| json!({"stage":"forwarding-ready"}))
    } else {
        ended.map_or(Progress::EdgeRegistered, |ended| ended.progress).provider()
    };
    let level = if outcome == "failed" { log::Level::Warn } else { log::Level::Info };
    public_address_fact(level, json!({
        "event": "public_address_attempt_finished",
        "service": service(alternative),
        "attempt": attempt,
        "outcome": outcome,
        "reason": ended.map(|ended| ended.reason),
        "status": ended.and_then(|ended| ended.status),
        "provider": provider,
    }));
}
/// Printed by the pinned provider as JSON progress and a plain final CLI error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Progress {
    NotObserved,
    RequestingAddress,
    AddressRequestFailed,
    AddressResponseInvalid,
    AllocationHttpStatus { status: u16, error_code: Option<i32>, retry_after: Option<u64> },
    AddressRejected,
    AwaitingEdgeRegistration,
    EdgeRegistered,
}

impl Progress {
    fn provider(self) -> Option<serde_json::Value> {
        let stage = match self {
            Self::NotObserved => return None,
            Self::RequestingAddress => "requesting-address",
            Self::AddressRequestFailed => "address-request-failed",
            Self::AddressResponseInvalid => "address-response-invalid",
            Self::AllocationHttpStatus { status, error_code, retry_after } => {
                let mut provider = json!({"stage": "allocation-http-status", "httpStatus": status});
                if let Some(code) = error_code {
                    provider["errorCode"] = json!(code);
                }
                if let Some(seconds) = retry_after {
                    provider["retryAfterSeconds"] = json!(seconds);
                }
                return Some(provider);
            }
            Self::AddressRejected => "address-rejected",
            Self::AwaitingEdgeRegistration => "awaiting-edge-registration",
            Self::EdgeRegistered => "edge-registered",
        };
        Some(json!({"stage": stage}))
    }

    // The header event and final CLI error can arrive on different pipes in either order.
    // Keep a 429 even if the provider's response body cannot be read.
    fn observe(self, message: &str, entry: Option<&serde_json::Value>) -> Self {
        if let Some(entry) = entry.filter(|_| message == "Quick Tunnel allocation throttled") {
            // retryAfterMs crosses the WebView as an exact JavaScript integer.
            let seconds = entry["retryAfterSeconds"].as_u64().filter(|value| {
                *value > 0 && *value <= ((1_u64 << 53) - 1) / 1000
                    && Instant::now().checked_add(Duration::from_secs(*value)).is_some()
            });
            let error_code = match self {
                Self::AllocationHttpStatus { status: 429, error_code, .. } => error_code,
                _ => None,
            };
            return Self::AllocationHttpStatus { status: 429, error_code, retry_after: seconds };
        }
        let Some(observed) = Self::allocation(message) else { return self };
        match (self, observed) {
            (Self::AllocationHttpStatus { status: 429, retry_after, .. },
             Self::AllocationHttpStatus { status: 429, error_code, .. }) =>
                Self::AllocationHttpStatus { status: 429, error_code, retry_after },
            (Self::AllocationHttpStatus { .. }, _) => self,
            _ => observed,
        }
    }

    fn allocation(message: &str) -> Option<Self> {
        let message = message.trim_end();
        if message == "Requesting new quick Tunnel on trycloudflare.com..." {
            Some(Self::RequestingAddress)
        } else if let Some(response) = message.strip_prefix("quick tunnel provisioning failed with status ") {
            let (status_text, details) = response.split_once(':').unwrap_or((response, ""));
            let status = status_text
                .parse::<u16>()
                .ok()
                .filter(|value| status_text.len() == 3 && (100..=599).contains(value));
            // cloudflared starts structured errors with "[code] message". Read only the first code.
            let error_code = details.trim_start().strip_prefix('[')
                .and_then(|entry| entry.split_once(']'))
                .and_then(|(code, _)| code.parse().ok());
            Some(status.map_or(Self::AddressRejected, |status| Self::AllocationHttpStatus { status, error_code, retry_after: None }))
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

fn edge_issue(message: &str) -> Option<&'static str> {
    let message = message.trim_end();
    if message.starts_with("Unable to establish connection with Cloudflare edge") {
        Some("edge-connect-failed")
    } else if message.starts_with("Failed to dial a quic connection")
        || message.starts_with("Failed to serve quic connection")
    {
        Some("quic-dial-failed")
    } else if message.starts_with("Switching to fallback protocol") {
        Some("protocol-fallback")
    } else if message.starts_with("Serve tunnel error") {
        Some("edge-serve-error")
    } else {
        None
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
    alternative: bool,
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

/// What a site started with a temporary public address has for one at a moment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    AlternativePending,
    Acquiring { attempt: u64 },
    Waiting { attempt: u64, failure: Ended, retry_at: Instant, manual_at: Option<Instant> },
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
        alternative: bool,
        attempt: u64,
        cancel: watch::Sender<bool>,
        task: JoinHandle<std::result::Result<Tunnel, Ended>>,
    },
    Waiting { attempt: u64, failure: Ended, retry_at: Instant },
    Published { tunnel: Tunnel, reachable: Option<bool> },
    Unavailable(Ended),
}

/// A provider cooldown survives cancellation of the carrier that incurred it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cooldown {
    pub attempt: u64,
    pub retry_at: Instant,
    pub manual_at: Instant,
}

/// The temporary public address of one local site, which outlives every carrier of it. A carrier is
/// acquired at startup and when its person asks. Failed attempts back off until the link is given out.
pub struct Link {
    executable: PathBuf,
    local_origin: String,
    retry: RetryWindow,
    cooldown: Option<Cooldown>,
    carrier: Carrier,
}

#[derive(Default)]
struct RetryWindow {
    limited: bool,
    failures: u64,
}

impl RetryWindow {
    fn delay(&mut self, progress: Progress) -> Duration {
        let limited = matches!(progress, Progress::AllocationHttpStatus { status: 429, .. });
        self.failures = if self.limited == limited { self.failures.saturating_add(1) } else { 1 };
        self.limited = limited;
        let random = f64::from(Uuid::new_v4().as_fields().0) / f64::from(u32::MAX);
        if let Progress::AllocationHttpStatus { status: 429, retry_after, .. } = progress {
            // An explicit wait replaces our estimate. Spread clients sharing the same deadline.
            if let Some(seconds) = retry_after {
                return Duration::from_secs(seconds) + Duration::from_secs_f64(random);
            }
            if self.failures <= STARTUP_RETRIES {
                return STARTUP_PAUSE;
            }
            let window = STARTUP_PAUSE * (1 << (self.failures - STARTUP_RETRIES + 1).min(8));
            return window.min(RATE_LIMIT_RETRY_MAX).mul_f64(0.5 + random * 0.5);
        }
        let window = CREATION_RETRY_FIRST * (1 << (self.failures - 1).min(3));
        window.min(CREATION_RETRY_MAX).mul_f64(0.5 + random * 0.5)
    }
}

impl Link {
    pub fn acquiring(executable: PathBuf, local_origin: String, cooldown: Option<Cooldown>) -> Self {
        let mut link = Self {
            executable,
            local_origin,
            retry: RetryWindow::default(),
            cooldown,
            carrier: Carrier::Unavailable(Ended::of("tunnel-stopped")),
        };
        link.acquire(1);
        link
    }

    pub fn address(&self) -> Address {
        match &self.carrier {
            Carrier::Acquiring { alternative: true, .. } => Address::AlternativePending,
            Carrier::Acquiring { attempt, .. } => Address::Acquiring { attempt: *attempt },
            Carrier::Waiting { attempt, failure, retry_at } => Address::Waiting {
                attempt: *attempt,
                failure: *failure,
                retry_at: *retry_at,
                manual_at: self.cooldown.map(|limit| limit.manual_at),
            },
            Carrier::Published { tunnel, reachable } => Address::Published {
                origin: tunnel.origin().to_owned(),
                reachable: *reachable,
            },
            Carrier::Unavailable(ended) => Address::Unavailable(*ended),
        }
    }

    /// Wait for the next acquisition transition or the published carrier to exit.
    pub async fn changed(&mut self) -> Address {
        self.carrier = match &mut self.carrier {
            Carrier::Unavailable(_) => std::future::pending().await,
            Carrier::Published { tunnel, .. } => {
                let ended = tunnel.wait().await;
                public_address_fact(log::Level::Warn, json!({
                    "event": "public_address_ended",
                    "service": service(tunnel.alternative),
                    "reason": ended.reason,
                    "status": ended.status,
                    "provider": ended.provider(),
                }));
                Carrier::Unavailable(ended)
            }
            Carrier::Waiting { attempt, retry_at, .. } => {
                tokio::time::sleep_until(*retry_at).await;
                let attempt = attempt.saturating_add(1);
                self.acquire(attempt);
                return self.address();
            }
            Carrier::Acquiring { attempt, alternative, task, .. } => match task.await {
                Ok(Ok(tunnel)) => {
                    record_attempt_result(*attempt, *alternative, "succeeded", None);
                    self.retry = RetryWindow::default();
                    Carrier::Published { tunnel, reachable: None }
                }
                result => {
                    let ended = match result {
                        Ok(Err(ended)) => ended,
                        _ => Ended::of("tunnel-failed"),
                    };
                    record_attempt_result(*attempt, *alternative, "failed", Some(ended));
                    if *alternative {
                        Carrier::Unavailable(Ended { reason: "alternative-failed", ..ended })
                    } else if ended.reason != "tunnel-unavailable" {
                        let attempt = *attempt;
                        let (backoff, retry_at) = self.backoff(attempt, ended);
                        public_address_fact(log::Level::Info, json!({
                            "event": "public_address_retry", "attempt": attempt, "delayMs": backoff.as_millis(),
                        }));
                        Carrier::Waiting { attempt, failure: ended, retry_at }
                    } else {
                        Carrier::Unavailable(ended)
                    }
                }
            },
        };
        self.address()
    }

    /// Only a person can switch providers, and only after a failed acquisition.
    pub async fn use_alternative(&mut self) -> Address {
        if matches!(self.carrier, Carrier::Waiting { .. })
            || matches!(&self.carrier, Carrier::Unavailable(ended) if ended.reason != "tunnel-stopped")
        {
            self.retire().await;
            self.spawn_attempt(1, true);
        }
        self.address()
    }

    /// The person asks for another address. An acquisition already under way is the answer.
    pub async fn replace(&mut self) -> Address {
        if !matches!(self.carrier, Carrier::Acquiring { .. } | Carrier::Waiting { .. }) {
            self.retire().await;
            if self.cooldown().is_none() {
                self.retry = RetryWindow::default();
            }
            self.acquire(1);
        }
        self.address()
    }

    /// Only wake a pending retry. The timer or an earlier click may already have won.
    pub fn retry_now(&mut self) -> Address {
        if let Carrier::Waiting { attempt, .. } = &self.carrier {
            if self.cooldown.is_none_or(|limit| Instant::now() >= limit.manual_at) {
                self.start_attempt(attempt.saturating_add(1));
            }
        }
        self.address()
    }

    /// End only an outstanding request. A late click cannot retire a published address.
    pub async fn cancel(&mut self) -> Address {
        if matches!(self.carrier, Carrier::Acquiring { .. } | Carrier::Waiting { .. }) {
            self.retire().await;
        }
        self.address()
    }

    /// What asking the address found, where it is still the address that was asked.
    pub fn checked(&mut self, asked: &str, found: bool) -> Address {
        if let Carrier::Published { tunnel, reachable } = &mut self.carrier {
            if tunnel.origin() == asked {
                *reachable = Some(found);
            }
        }
        self.address()
    }

    pub async fn close(mut self) -> Option<Cooldown> {
        self.retire().await;
        self.cooldown()
    }

    pub fn cooldown(&self) -> Option<Cooldown> {
        self.cooldown.filter(|value| value.retry_at > Instant::now())
    }

    fn backoff(&mut self, attempt: u64, failure: Ended) -> (Duration, Instant) {
        let delay = self.retry.delay(failure.progress);
        let now = Instant::now();
        let retry_at = now + delay;
        if let Progress::AllocationHttpStatus { status: 429, retry_after, .. } = failure.progress {
            let manual_at = now + retry_after.map(Duration::from_secs).unwrap_or_else(|| delay.min(CREATION_RETRY_MAX));
            self.cooldown = Some(Cooldown { attempt, retry_at, manual_at });
        }
        (delay, retry_at)
    }

    fn acquire(&mut self, attempt: u64) {
        if let Some(Cooldown { attempt, retry_at, .. }) = self.cooldown() {
            // Reopening the launcher cannot restart the short retry sequence.
            if !self.retry.limited {
                self.retry = RetryWindow {
                    limited: true,
                    failures: attempt,
                };
            }
            let progress = Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: None };
            let failure = Ended { progress, ..Ended::of("tunnel-exited") };
            self.carrier = Carrier::Waiting { attempt, failure, retry_at };
            return;
        }
        self.start_attempt(attempt);
    }

    fn start_attempt(&mut self, attempt: u64) {
        self.cooldown = None;
        self.spawn_attempt(attempt, false);
    }

    fn spawn_attempt(&mut self, attempt: u64, alternative: bool) {
        let (cancel, mut cancelled) = watch::channel(false);
        let (executable, local_origin) = (self.executable.clone(), self.local_origin.clone());
        // The App owns one Link at a time. Attempt one starts a new acquisition in the session.
        public_address_fact(log::Level::Info, json!({
            "event": "public_address_attempt_started", "attempt": attempt, "service": service(alternative),
        }));
        let task = tokio::spawn(async move {
            let stopped = async move {
                let _ = cancelled.wait_for(|cancelled| *cancelled).await;
            };
            start(&executable, &local_origin, attempt, alternative, stopped)
                .await
                .map_err(|failure| failure.ended)
        });
        self.carrier = Carrier::Acquiring { attempt, alternative, cancel, task };
    }

    async fn retire(&mut self) {
        match std::mem::replace(&mut self.carrier, Carrier::Unavailable(Ended::of("tunnel-stopped"))) {
            Carrier::Published { tunnel, .. } => {
                tunnel.close().await;
            }
            Carrier::Acquiring { attempt, alternative, cancel, task } => {
                cancel.send_replace(true);
                // An acquisition that had just finished hands its carrier over to be closed.
                let ended = match task.await {
                    Ok(Ok(tunnel)) => tunnel.close().await,
                    Ok(Err(ended)) => ended,
                    Err(_) => Ended::of("tunnel-stopped"),
                };
                // Cancellation can race with a completed, throttled request.
                if matches!(ended.progress, Progress::AllocationHttpStatus { status: 429, .. }) {
                    self.backoff(attempt, ended);
                }
                record_attempt_result(attempt, alternative, "cancelled", Some(ended));
            }
            Carrier::Waiting { attempt, .. } => {
                public_address_fact(log::Level::Info, json!({
                    "event": "public_address_retry_cancelled", "attempt": attempt,
                }));
            }
            Carrier::Unavailable(_) => {}
        }
    }
}

/// The provider owns registration and transport fallback until the caller cancels. A returned tunnel is closed
/// after the caller has drained its local service, preserving ordered App shutdown.
async fn start(
    executable: &Path,
    local_origin: &str,
    attempt: u64,
    alternative: bool,
    cancelled: impl Future<Output = ()>,
) -> std::result::Result<Tunnel, Failure> {
    let config = (!alternative).then(TemporaryConfig::new).transpose()
        .map_err(|error| Failure::new("tunnel-start", error))?;
    let mut command = Command::new(executable);
    if let Some(config) = &config {
        command.args(["tunnel", "--config"]).arg(&config.0).args([
            "--no-autoupdate",
            "--loglevel",
            "info",
            "--output",
            "json",
            "--protocol",
            "auto",
            "--max-edge-addr-retries",
            "0",
        ]);
    } else {
        command.arg("piik-localhost-run");
    }
    command.args(["--url", local_origin])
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
    let job = piik_native::windows_job::Job::new()
        .map_err(|error| Failure::new("tunnel-start", error))?;
    let mut child = command.spawn().map_err(|error| {
        log::warn!(target: "piik.app", "{}", json!({"event":"tunnel_spawn_failed","attempt":attempt,"kind":format!("{:?}",error.kind()), "osError":error.raw_os_error()}));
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
        let stdout = piik_native::child_output::stdout(&mut child)?;
        let stderr = piik_native::child_output::stderr(&mut child)?;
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
        let result = supervise(&mut child, stdout, stderr, ready, stopped, attempt, alternative).await;
        // Join the child before releasing its temporary configuration.
        if child.try_wait()?.is_none() {
            child.kill().await.context("public tunnel could not stop")?;
        }
        result
    });
    let mut tunnel = Tunnel {
        origin: String::new(),
        alternative,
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
    attempt: u64,
    alternative: bool,
) -> Result<Ended> {
    let (mut stdout, mut stderr) = (BufReader::new(stdout), BufReader::new(stderr));
    // Each pipe keeps its partial line, or None while skipping an oversized one.
    let (mut stdout_line, mut stderr_line) = (Some(Vec::new()), Some(Vec::new()));
    let (mut stdout_closed, mut stderr_closed) = (false, false);
    let mut ready = Some(ready);
    let mut origin = None;
    let mut registered = false;
    let mut progress = Progress::NotObserved;
    let mut edge_issues = 0u8;
    let mut exited = None;
    let mut stopping = false;
    let drain = tokio::time::sleep(EXIT_OUTPUT_GRACE);
    tokio::pin!(drain);
    loop {
        // A published link ends immediately. Before registration, collect the final CLI error.
        if exited.is_some() && (ready.is_none() || (stdout_closed && stderr_closed)) {
            break;
        }
        let line = tokio::select! {
            _ = &mut stopped, if !stopping => {
                if ready.is_none() { break; }
                // Stop the allocation first, then drain any throttle event already in its pipes.
                stopping = true;
                if exited.is_none() && child.try_wait()?.is_none() {
                    child.start_kill()?;
                }
                None
            }
            _ = &mut drain, if exited.is_some() => break,
            status = child.wait(), if exited.is_none() => {
                exited = Some(status?);
                drain.as_mut().reset(Instant::now() + EXIT_OUTPUT_GRACE);
                None
            },
            line = log_line(&mut stdout, &mut stdout_line), if !stdout_closed => {
                let line = line?;
                stdout_closed = line.is_none();
                anyhow::ensure!(!alternative || !stdout_closed || ready.is_none() || stopping,
                    "alternative tunnel exited before registration");
                line
            },
            line = log_line(&mut stderr, &mut stderr_line), if !stderr_closed => {
                let line = line?;
                stderr_closed = line.is_none();
                if alternative { None } else { line }
            },
        };
        if alternative {
            if let Some(line) = line.filter(|_| ready.is_some()) {
                let entry = serde_json::from_str::<serde_json::Value>(&line).ok();
                origin = entry.as_ref().filter(|value| value["event"] == "ready")
                    .and_then(|value| value["origin"].as_str())
                    .filter(|value| alternative_origin(value)).map(str::to_owned);
                anyhow::ensure!(origin.is_some(), "invalid alternative tunnel response");
                registered = true;
            }
        } else if let Some(line) = line {
            let entry = serde_json::from_str::<serde_json::Value>(&line).ok();
            let message = entry
                .as_ref()
                .and_then(|entry| entry.get("message"))
                .and_then(|message| message.as_str())
                .unwrap_or(&line);
            if ready.is_none() {
                // Quick Tunnels use one connection. The pinned provider's observer, control
                // stream and supervisor report its lifecycle on slot zero. Keep the startup
                // milestone for Ended; cloudflared owns recovery on the published address.
                if entry.as_ref().and_then(|value| value["connIndex"].as_u64()) != Some(0) {
                    continue;
                }
                let connected = match message {
                    "Unregistered tunnel connection" | "Connection terminated" => false,
                    "Registered tunnel connection" => true,
                    _ => continue,
                };
                if registered != connected {
                    registered = connected;
                    let stage = if registered { "edge-registered" } else { "edge-disconnected" };
                    public_address_fact(log::Level::Info, json!({
                        "event": "tunnel_progress", "attempt": attempt, "provider": {"stage": stage},
                    }));
                }
                continue;
            }
            if origin.is_none() {
                origin = quick_origin(message);
            }
            registered |= message.contains("Registered tunnel connection");
            let previous = progress;
            if registered {
                progress = Progress::EdgeRegistered;
            } else if origin.is_some() {
                progress = Progress::AwaitingEdgeRegistration;
            } else {
                progress = progress.observe(message, entry.as_ref());
            }
            if progress != previous {
                public_address_fact(log::Level::Info, json!({
                    "event": "tunnel_progress", "attempt": attempt, "provider": progress.provider(),
                }));
            }
            if !registered && edge_issues < MAX_EDGE_ISSUE_FACTS {
                if let Some(kind) = edge_issue(message) {
                    edge_issues += 1;
                    public_address_fact(log::Level::Warn, json!({
                        "event": "tunnel_edge_issue", "attempt": attempt, "kind": kind,
                    }));
                }
            }
            // Dependency output is consumed, not forwarded: it may include
            // credentials and private path identifiers as structured fields.
        }
        if !stopping && exited.is_none() && registered && origin.is_some() && ready.is_some() {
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

pub(super) fn alternative_origin(address: &str) -> bool {
    let Some(label) = address.strip_prefix("https://").and_then(|s| s.strip_suffix(".app.lhr.life")) else {
        return false;
    };
    (1..=63).contains(&label.len()) && !label.starts_with('-') && !label.ends_with('-')
        && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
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
        if exist \"%~dp0lifetime.txt\" type \"%~dp0lifetime.txt\"\r\n\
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
        if [ -f \"$dir/lifetime.txt\" ]; then cat \"$dir/lifetime.txt\"; fi\n\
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
    use tokio::time::timeout;

    const LOCAL: &str = "http://127.0.0.1:8790";

    #[test]
    fn alternative_origin_is_one_canonical_label() {
        assert!(alternative_origin("https://a-b2.app.lhr.life"));
        for label in ["", "a.b", "bad-", "-bad", "Upper", "name@host", &"a".repeat(64)] {
            assert!(!alternative_origin(&format!("https://{label}.app.lhr.life")));
        }
        for suffix in ["/", ":443", ".example", "?x", "#x"] {
            assert!(!alternative_origin(&format!("https://a.app.lhr.life{suffix}")));
        }
        assert!(!alternative_origin("http://a.app.lhr.life"));
    }

    #[tokio::test]
    async fn switching_is_explicit_and_preserves_the_original_cooldown() {
        let directory = tempfile::tempdir().unwrap();
        let executable = stand_in::create(directory.path(), "unused");
        let retry_at = Instant::now() + Duration::from_secs(600);
        let saved = Cooldown { attempt: 2, retry_at, manual_at: retry_at };
        let mut link = Link::acquiring(executable, LOCAL.into(), Some(saved));
        let waiting = link.address();
        assert_eq!(link.use_alternative().await, Address::AlternativePending);
        assert_eq!(link.use_alternative().await, Address::AlternativePending);
        // The default provider's output cannot publish an alternative address.
        assert!(matches!(next(&mut link).await, Address::Unavailable(Ended { reason: "alternative-failed", .. })));
        assert_eq!(link.replace().await, waiting);
        let origin = "https://meeting.app.lhr.life";
        std::fs::write(directory.path().join("diagnostic.txt"),
            format!("{}\n", json!({"event":"ready", "origin":origin}))).unwrap();
        assert_eq!(link.use_alternative().await, Address::AlternativePending);
        let active = next(&mut link).await;
        assert_eq!(active.origin(), Some(origin));
        assert_eq!(link.use_alternative().await, active);
        assert_eq!(link.cancel().await, active);
        assert_eq!(link.replace().await, waiting);
        assert_eq!(link.use_alternative().await, Address::AlternativePending);
        let stopped = link.cancel().await;
        assert!(matches!(stopped, Address::Unavailable(_)));
        assert_eq!(link.use_alternative().await, stopped);
        assert_eq!(link.close().await, Some(saved));
    }

    async fn next(link: &mut Link) -> Address {
        timeout(Duration::from_secs(20), link.changed()).await.expect("the address changes")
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
                supervise(&mut child, tokio::io::empty(), pipe, ready, stopped, 1, false).await.unwrap()
            });
            tokio::task::yield_now().await;
            if drain {
                writer.write_all(b"quick tunnel provisioning failed with status 429").await.unwrap();
                drop(writer);
                let ended = owner.await.unwrap();
                assert_eq!(ended.status, Some(1));
                assert_eq!(ended.provider(), Some(json!({"stage":"allocation-http-status","httpStatus":429})));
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

    #[test]
    fn a_provider_deadline_overrides_short_initial_retries() {
        let mut window = RetryWindow::default();
        let limited = Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: None };
        for _ in 0..3 {
            assert_eq!(window.delay(limited), Duration::from_secs(1));
        }
        assert!((Duration::from_secs(2)..=Duration::from_secs(4)).contains(&window.delay(limited)));
        let marker = "Quick Tunnel allocation throttled";
        let entry = json!({"retryAfterSeconds": 600});
        let message = "quick tunnel provisioning failed with status 429: [10000] refused";
        let header = Progress::NotObserved.observe(marker, Some(&entry));
        let full = header.observe(message, None);
        assert_eq!(full, Progress::NotObserved.observe(message, None).observe(marker, Some(&entry)));
        assert_eq!(full.provider(), Some(json!({"stage":"allocation-http-status","httpStatus":429,
            "errorCode":10000,"retryAfterSeconds":600})));
        assert_eq!(full.observe("failed to read quick-tunnel response: EOF", None), full);
        assert!((Duration::from_secs(600)..=Duration::from_secs(601)).contains(&window.delay(full)));
        let delay = window.delay(Progress::AwaitingEdgeRegistration);
        assert!(delay <= CREATION_RETRY_FIRST);
    }

    #[tokio::test(start_paused = true)]
    async fn repeated_provider_deadlines_replace_the_estimate_without_delaying_manual_retry() {
        let progress = Progress::AllocationHttpStatus { status: 429, error_code: Some(10000), retry_after: Some(21) };
        let failure = Ended { progress, ..Ended::of("tunnel-exited") };
        let mut link = Link {
            executable: "missing".into(), local_origin: LOCAL.into(), retry: RetryWindow::default(),
            cooldown: None, carrier: Carrier::Unavailable(failure),
        };
        for attempt in 1..=20 {
            let now = Instant::now();
            let (delay, retry_at) = link.backoff(attempt, failure);
            assert!((Duration::from_secs(21)..=Duration::from_secs(22)).contains(&delay));
            assert_eq!(link.cooldown().unwrap().manual_at, now + Duration::from_secs(21));
            tokio::time::advance(retry_at - now).await;
        }
        let long = Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: Some(3600) };
        assert!((Duration::from_secs(3600)..=Duration::from_secs(3601)).contains(&link.retry.delay(long)));
        assert!(link.retry.delay(Progress::AddressRequestFailed) <= CREATION_RETRY_FIRST);
        assert!(link.retry.delay(progress) <= Duration::from_secs(22));
    }

    #[tokio::test(start_paused = true)]
    async fn manual_retry_only_wakes_one_eligible_wait() {
        for (progress, minimum) in [
            (Progress::AddressRequestFailed, 0),
            (Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: None }, 1),
            (Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: Some(21) }, 21),
            (Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: Some(600) }, 600),
        ] {
            let now = Instant::now();
            let failure = Ended { progress, ..Ended::of("tunnel-exited") };
            let mut link = Link {
                executable: "missing".into(), local_origin: LOCAL.into(), retry: RetryWindow::default(),
                cooldown: None, carrier: Carrier::Unavailable(failure),
            };
            // Keep these attempts distinct from the concurrent diagnostics fixture.
            let (_, retry_at) = link.backoff(7, failure);
            link.carrier = Carrier::Waiting { attempt: 7, failure, retry_at };
            if minimum > 0 {
                assert!(retry_at >= now + Duration::from_secs(minimum));
                let saved = link.cooldown().unwrap();
                link.cancel().await;
                assert!(matches!(link.retry_now(), Address::Unavailable(_)));
                link.replace().await;
                assert_eq!(link.cooldown(), Some(saved));
                tokio::time::advance(saved.manual_at - now - Duration::from_millis(1)).await;
                assert!(matches!(link.retry_now(), Address::Waiting { .. }));
                tokio::time::advance(Duration::from_millis(1)).await;
            }
            assert_eq!(link.retry_now(), Address::Acquiring { attempt: 8 });
            assert_eq!(link.retry_now(), Address::Acquiring { attempt: 8 });
            link.close().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cancelled_or_reopened_links_keep_the_same_provider_deadline() {
        let retry_at = Instant::now() + Duration::from_secs(600);
        let saved = Cooldown { attempt: 7, retry_at, manual_at: retry_at };
        let mut link = Link::acquiring("missing".into(), LOCAL.into(), Some(saved));
        let waiting = link.address();
        assert!(matches!(waiting, Address::Waiting { attempt: 7, retry_at, .. } if retry_at == saved.retry_at));
        link.cancel().await;
        tokio::time::advance(Duration::from_secs(300)).await;
        assert_eq!(link.replace().await, waiting);
        assert_eq!(link.retry_now(), waiting);
        assert_eq!(link.close().await, Some(saved));
        let mut link = Link::acquiring("missing".into(), LOCAL.into(), Some(saved));
        assert_eq!(link.changed().await, Address::Acquiring { attempt: 8 });
        assert!(Instant::now() >= saved.retry_at);
        let limited = Progress::AllocationHttpStatus { status: 429, error_code: None, retry_after: None };
        let next = link.retry.delay(limited);
        assert!((Duration::from_secs(32)..=Duration::from_secs(64)).contains(&next));
        assert_eq!(link.close().await, None);
    }

    #[tokio::test]
    async fn quick_tunnel_attempts_reach_the_report_without_provider_text_or_addresses() {
        use std::io::Read;

        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "refused-address");
        let message = "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed";
        #[cfg(windows)]
        let script = format!("@echo off\r\necho {message} 1>&2\r\nexit /b 1\r\n");
        #[cfg(unix)]
        let script = format!("#!/bin/sh\nprintf '%s\\n' '{message}' >&2\nexit 1\n");
        std::fs::write(&program, &script).unwrap();
        let with_code = json!({"stage":"allocation-http-status","httpStatus":429,"errorCode":10000});
        let without_code = json!({"stage":"allocation-http-status","httpStatus":429});
        piik_native::diagnostics::install().unwrap();
        let baseline = piik_native::diagnostics::current_sequence();
        let mut link = Link::acquiring(program.clone(), LOCAL.into(), None);
        let before = Instant::now();
        let waiting = next(&mut link).await;
        let Address::Waiting { attempt: 1, failure: ended, retry_at, manual_at: Some(manual_at) } = waiting else { panic!("expected the provider failure") };
        assert!(retry_at >= before + STARTUP_PAUSE);
        assert!(retry_at <= Instant::now() + STARTUP_PAUSE);
        assert_eq!(link.cooldown(), Some(Cooldown { attempt: 1, retry_at, manual_at }));
        assert_eq!(ended.status, Some(1));
        assert_eq!(ended.provider().as_ref(), Some(&with_code));
        assert_eq!(link.replace().await, waiting, "another request shares the scheduled retry");
        assert!(timeout(Duration::from_millis(100), link.changed()).await.is_err(), "retry waits for backoff");
        let script = script.replace("[10000] Tunnelstore request failed", "[invalid-mock-code] opaque-mock-content [99999]");
        std::fs::write(&program, &script).unwrap();
        tokio::time::pause();
        assert_eq!(tokio::time::timeout_at(retry_at + Duration::from_secs(1), link.changed()).await.unwrap(), Address::Acquiring { attempt: 2 });
        tokio::time::resume();
        assert!(Instant::now() >= retry_at);
        let before = Instant::now();
        let Address::Waiting { attempt: 2, failure: ended, retry_at, .. } = next(&mut link).await else { panic!("expected a second provider failure") };
        assert_eq!(ended.provider().as_ref(), Some(&without_code));
        assert!(retry_at >= before + STARTUP_PAUSE);
        assert!(retry_at <= Instant::now() + STARTUP_PAUSE);

        stand_in::create(directory.path(), "recovered-address");
        let lifetime = directory.path().join("lifetime.txt");
        std::fs::write(&lifetime, concat!(
            "Connection terminated\n",
            "{\"message\":\"Connection terminated\",\"connIndex\":1}\n",
            "{\"message\":\"Registered tunnel connection\",\"connIndex\":0}\n",
            "{\"message\":\"Unregistered tunnel connection\",\"connIndex\":0,\"ip\":\"private-mock-edge\"}\n",
            "{\"message\":\"Connection terminated\",\"connIndex\":0}\n",
            "{\"message\":\"Registered tunnel connection\",\"connIndex\":0,\"connection\":\"private-mock-id\"}\n",
            "{\"message\":\"Registered tunnel connection\",\"connIndex\":0}\n",
            "{\"message\":\"Connection terminated\",\"connIndex\":0}\n",
            "{\"message\":\"Registered tunnel connection\",\"connIndex\":0}\n",
        )).unwrap();
        tokio::time::pause();
        assert_eq!(tokio::time::timeout_at(retry_at + Duration::from_secs(1), link.changed()).await.unwrap(), Address::Acquiring { attempt: 3 });
        tokio::time::resume();
        assert_eq!(next(&mut link).await, published("recovered-address", None));
        assert_eq!(link.retry_now(), published("recovered-address", None));
        assert!(timeout(Duration::from_millis(300), link.changed()).await.is_err());
        assert_eq!(link.address(), published("recovered-address", None));

        stand_in::end(directory.path());
        assert!(matches!(next(&mut link).await, Address::Unavailable(_)));
        std::fs::remove_file(lifetime).unwrap();
        std::fs::write(&program, script).unwrap();
        assert_eq!(link.replace().await, Address::Acquiring { attempt: 1 });
        let Address::Waiting { attempt: 1, retry_at, .. } = next(&mut link).await else { panic!("expected a failed replacement") };
        let before_cancel = piik_native::diagnostics::current_sequence();
        assert_eq!(link.cancel().await, Address::Unavailable(Ended::of("tunnel-stopped")));
        assert_eq!(link.cancel().await, Address::Unavailable(Ended::of("tunnel-stopped")));
        tokio::time::pause();
        let after_cancel = piik_native::diagnostics::current_sequence();
        let after_retry = retry_at + Duration::from_secs(1);
        assert!(tokio::time::timeout_at(after_retry, link.changed()).await.is_err(), "cancelled backoff never starts another child");
        tokio::time::resume();

        let hold = directory.path().join("hold.txt");
        std::fs::write(&hold, "").unwrap();
        std::fs::remove_file(directory.path().join("starts.txt")).unwrap();
        stand_in::create(directory.path(), "held-address");
        assert_eq!(link.replace().await, Address::Acquiring { attempt: 1 });
        stand_in::wait_for_start(directory.path()).await;
        assert_eq!(link.cancel().await, Address::Unavailable(Ended::of("tunnel-stopped")));
        link.close().await;

        stand_in::create(directory.path(), "first-attempt-address");
        std::fs::remove_file(hold).unwrap();
        let mut link = Link::acquiring(program, LOCAL.into(), None);
        assert_eq!(next(&mut link).await, published("first-attempt-address", None));
        link.close().await;

        let mut output = std::io::Cursor::new(Vec::new());
        piik_native::diagnostics::snapshot().write_archive(&mut output, "test", "test", "test", Default::default()).unwrap();
        let mut zip = zip::ZipArchive::new(output).unwrap();
        let mut events = String::new();
        zip.by_name("events.ndjson").unwrap().read_to_string(&mut events).unwrap();
        let facts_since = |start: u64, end: u64| events.lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .filter(move |record| (start..=end).contains(&record["sequence"].as_u64().unwrap()))
            .filter_map(|record| serde_json::from_str::<serde_json::Value>(record["message"].as_str()?).ok());
        let facts: Vec<_> = facts_since(baseline + 1, u64::MAX).collect();
        let relevant = facts.iter().filter_map(|fact| {
            let event = fact["event"].as_str()?;
            event.starts_with("public_address_").then_some((event, fact))
        }).collect::<Vec<_>>();
        let expected = [
            ("public_address_attempt_started", 1, None),
            ("public_address_attempt_finished", 1, Some("failed")),
            ("public_address_retry", 1, None),
            ("public_address_attempt_started", 2, None),
            ("public_address_attempt_finished", 2, Some("failed")),
            ("public_address_retry", 2, None),
            ("public_address_attempt_started", 3, None),
            ("public_address_attempt_finished", 3, Some("succeeded")),
            ("public_address_attempt_started", 1, None),
            ("public_address_attempt_finished", 1, Some("failed")),
            ("public_address_retry", 1, None),
            ("public_address_retry_cancelled", 1, None),
            ("public_address_attempt_started", 1, None),
            ("public_address_attempt_finished", 1, Some("cancelled")),
            ("public_address_attempt_started", 1, None),
            ("public_address_attempt_finished", 1, Some("succeeded")),
        ];
        // Other tests can write to the same recorder. Only this test schedules a 429 retry or
        // reaches attempts two and three.
        let mut remaining = relevant.iter();
        let mut failed_providers = [&with_code, &without_code, &without_code].into_iter();
        for (event, attempt, outcome) in expected {
            let (_, fact) = remaining.find(|(kind, fact)| {
                *kind == event && fact["attempt"] == attempt && fact["outcome"].as_str() == outcome
                    && (!event.starts_with("public_address_attempt_") || fact["service"] == "cloudflare")
                    && (outcome != Some("failed") || fact["provider"]["httpStatus"] == 429)
            }).unwrap_or_else(|| panic!("missing {event} {attempt} {outcome:?} in {relevant:?}"));
            if outcome == Some("failed") {
                assert_eq!(&fact["provider"], failed_providers.next().unwrap());
                assert_eq!(fact["status"], 1);
            } else if outcome == Some("succeeded") {
                assert_eq!(fact["provider"]["stage"], "edge-registered");
            } else if event == "public_address_retry" {
                let delay = fact["delayMs"].as_u64().unwrap();
                assert_eq!(delay, 1_000);
            }
        }
        // The process recorder also includes other sites cancelling their first retry.
        let cancellations = facts_since(before_cancel + 1, after_cancel)
            .filter(|fact| fact["event"] == "public_address_retry_cancelled" && fact["attempt"] == 1);
        assert_eq!(cancellations.count(), 1);
        assert_eq!(relevant.iter().filter(|(kind, fact)| *kind == "public_address_attempt_finished" && fact["provider"]["httpStatus"] == 429).count(), 3);
        assert!(facts.iter().any(|fact| {
            fact["event"] == "tunnel_progress" && fact["attempt"] == 1 && fact["provider"] == with_code
        }));
        let stages: Vec<_> = facts.iter()
            .filter(|fact| fact["event"] == "tunnel_progress" && fact["attempt"] == 3)
            .map(|fact| fact["provider"]["stage"].as_str().unwrap())
            .collect();
        assert_eq!(stages, [
            "awaiting-edge-registration", "edge-registered", "edge-disconnected", "edge-registered",
            "edge-disconnected", "edge-registered",
        ]);
        assert!(!events.contains("private-mock-"));
        for private in ["Tunnelstore request failed", "invalid-mock-code", "opaque-mock-content", "recovered-address", "held-address", "first-attempt-address"] {
            assert!(!events.contains(private));
        }
    }

    #[tokio::test]
    async fn a_lost_address_stays_lost_until_its_person_asks() {
        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "first-address");
        let mut diagnostic = vec![b'x'; MAX_LOG_LINE + 1];
        diagnostic.push(b'\n');
        std::fs::write(directory.path().join("diagnostic.txt"), diagnostic).unwrap();
        let mut link = Link::acquiring(program, LOCAL.into(), None);
        assert_eq!(link.address(), Address::Acquiring { attempt: 1 });
        assert_eq!(next(&mut link).await, published("first-address", None));

        // Lost: the status the child left with is kept, and nothing is acquired unasked.
        stand_in::next(directory.path(), "second-address");
        stand_in::end(directory.path());
        assert_eq!(next(&mut link).await, Address::Unavailable(Ended { reason: "tunnel-exited", status: Some(3), progress: Progress::EdgeRegistered }));
        assert!(timeout(Duration::from_millis(300), link.changed()).await.is_err());

        // Asked: one acquisition, however often it is asked meanwhile.
        assert_eq!(link.replace().await, Address::Acquiring { attempt: 1 });
        assert_eq!(link.replace().await, Address::Acquiring { attempt: 1 });
        assert_eq!(next(&mut link).await, published("second-address", None));

        // Asked while it works: the working carrier ends first, so two never run for one site.
        stand_in::next(directory.path(), "third-address");
        assert_eq!(link.replace().await, Address::Acquiring { attempt: 1 });
        assert_eq!(next(&mut link).await, published("third-address", None));
        assert_eq!(link.checked(&stand_in::origin("second-address"), false), published("third-address", None));
        link.close().await;
    }

    #[tokio::test]
    async fn registration_can_finish_after_the_former_deadline() {
        let directory = tempfile::tempdir().unwrap();
        let hold = directory.path().join("hold.txt");
        std::fs::write(&hold, "").unwrap();
        let program = stand_in::create(directory.path(), "late-address");
        let mut link = Link::acquiring(program, LOCAL.into(), None);
        stand_in::wait_for_start(directory.path()).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(31)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        std::fs::remove_file(hold).unwrap();
        assert_eq!(next(&mut link).await, published("late-address", None));
        assert_eq!(std::fs::read_to_string(directory.path().join("starts.txt")).unwrap().lines().count(), 1);
        link.close().await;
    }

    #[tokio::test]
    async fn an_exit_before_edge_registration_uses_creation_backoff() {
        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::create(directory.path(), "unregistered-address");
        #[cfg(windows)]
        let script = "@echo off\r\ntype \"%~dp0origin.txt\"\r\nexit /b 1\r\n";
        #[cfg(unix)]
        let script = "#!/bin/sh\ncat \"$(dirname \"$0\")/origin.txt\"\nexit 1\n";
        std::fs::write(&program, script).unwrap();
        let mut link = Link::acquiring(program, LOCAL.into(), None);
        let before = Instant::now();
        let Address::Waiting { attempt: 1, failure, retry_at, manual_at: None } = next(&mut link).await else {
            panic!("expected the acquisition to wait after edge registration failed");
        };
        assert_eq!(failure.status, Some(1));
        assert_eq!(failure.progress, Progress::AwaitingEdgeRegistration);
        assert!(retry_at >= before + Duration::from_secs(5));
        assert!(retry_at <= Instant::now() + Duration::from_secs(10));
    }

    #[tokio::test]
    async fn a_program_that_cannot_start_leaves_no_address_and_its_class() {
        let directory = tempfile::tempdir().unwrap();
        let mut link = Link::acquiring(directory.path().join("missing"), LOCAL.into(), None);
        assert_eq!(next(&mut link).await, Address::Unavailable(Ended::of("tunnel-unavailable")));
        link.close().await;
    }

    #[tokio::test]
    async fn edge_issues_before_registration_are_recorded_without_provider_text_or_addresses() {
        use std::io::Read;
        piik_native::diagnostics::install().unwrap();
        let baseline = piik_native::diagnostics::current_sequence();

        let directory = tempfile::tempdir().unwrap();
        let program = stand_in::path(directory.path());
        #[cfg(windows)]
        let script = "@echo off\r\n\
            echo %*>\"%~dp0args.txt\"\r\n\
            echo {\"message\":\"https://edge-issue-sample.trycloudflare.com\"}\r\n\
            echo {\"message\":\"Failed to dial a quic connection: timeout 198.41.192.7:7844\"}\r\n\
            echo {\"message\":\"Switching to fallback protocol http2\"}\r\n\
            echo {\"message\":\"Unable to establish connection with Cloudflare edge: dial tcp 198.41.192.7:7844: i/o timeout\"}\r\n\
            echo {\"message\":\"Serve tunnel error: private-edge-detail\"}\r\n\
            echo {\"message\":\"Registered tunnel connection\"}\r\n\
            :wait\r\n\
            if exist \"%~dp0end.txt\" exit /b 0\r\n\
            waitfor /t 1 piik-tunnel-edge-test >nul 2>nul\r\n\
            goto wait\r\n";
        #[cfg(not(windows))]
        let script = "#!/bin/sh\n\
            dir=$(dirname \"$0\")\n\
            printf '%s\\n' \"$*\" > \"$dir/args.txt\"\n\
            printf '{\"message\":\"https://edge-issue-sample.trycloudflare.com\"}\\n'\n\
            printf '{\"message\":\"Failed to dial a quic connection: timeout 198.41.192.7:7844\"}\\n'\n\
            printf '{\"message\":\"Switching to fallback protocol http2\"}\\n'\n\
            printf '{\"message\":\"Unable to establish connection with Cloudflare edge: dial tcp 198.41.192.7:7844: i/o timeout\"}\\n'\n\
            printf '{\"message\":\"Serve tunnel error: private-edge-detail\"}\\n'\n\
            printf '{\"message\":\"Registered tunnel connection\"}\\n'\n\
            while [ ! -e \"$dir/end.txt\" ]; do sleep 0.05; done\n";
        std::fs::write(&program, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let mut link = Link::acquiring(program, LOCAL.into(), None);
        assert_eq!(next(&mut link).await, published("edge-issue-sample", None));
        let args = std::fs::read_to_string(directory.path().join("args.txt")).unwrap();
        assert!(args.contains("--protocol auto"), "unexpected args: {args}");
        assert!(args.contains("--max-edge-addr-retries 0"), "unexpected args: {args}");
        stand_in::end(directory.path());
        link.close().await;

        let mut output = std::io::Cursor::new(Vec::new());
        piik_native::diagnostics::snapshot().write_archive(&mut output, "test", "test", "test", Default::default()).unwrap();
        let mut zip = zip::ZipArchive::new(output).unwrap();
        let mut events = String::new();
        zip.by_name("events.ndjson").unwrap().read_to_string(&mut events).unwrap();
        let facts: Vec<serde_json::Value> = events.lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .filter(|record| record["sequence"].as_u64().unwrap() > baseline)
            .filter_map(|record| serde_json::from_str(record["message"].as_str()?).ok())
            .collect();
        let edge_kinds: Vec<_> = facts.iter()
            .filter(|fact| fact["event"] == "tunnel_edge_issue")
            .filter_map(|fact| fact["kind"].as_str())
            .collect();
        assert_eq!(edge_kinds, ["quic-dial-failed", "protocol-fallback", "edge-connect-failed", "edge-serve-error"]);
        assert!(!events.contains("198.41.192.7"));
        assert!(!events.contains("private-edge-detail"));
        assert!(!events.contains("edge-issue-sample"));
    }
}
