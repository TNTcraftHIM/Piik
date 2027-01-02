//! One App profile owns the active checkpoint and nine earlier runs.
use super::{BUILD_REVISION, BUILD_VERSION, PACKAGE_TARGET};
use piik_native::diagnostics;
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::{Duration, SystemTime},
};

const CURRENT: &str = "current-session.json";
const PREVIOUS: &str = "previous-session.json";
const MAX_BYTES: usize = 128 * 1024;

#[cfg(test)]
fn previous(directory: &Path) -> io::Result<Option<Vec<u8>>> {
    read_checkpoint(&directory.join(PREVIOUS))
}

const HISTORY: [&str; 9] = [
    PREVIOUS,
    "previous-session-2.json",
    "previous-session-3.json",
    "previous-session-4.json",
    "previous-session-5.json",
    "previous-session-6.json",
    "previous-session-7.json",
    "previous-session-8.json",
    "previous-session-9.json",
];

/// A damaged checkpoint must not hide earlier runs from the exporter.
pub(super) fn history(directory: &Path, include_history: bool) -> impl Iterator<Item = io::Result<Option<Vec<u8>>>> + '_ {
    let slots = if include_history { &HISTORY[..] } else { &HISTORY[..1] };
    slots.iter().map(|name| read_checkpoint(&directory.join(name)))
}

fn rotate(directory: &Path) -> io::Result<()> {
    let current = directory.join(CURRENT);
    if !current.try_exists()? {
        return Ok(());
    }
    // Stop at the first free slot, including a gap left by an interrupted rotation.
    let mut last = 0;
    while last + 1 < HISTORY.len() && directory.join(HISTORY[last]).try_exists()? {
        last += 1;
    }
    for index in (1..=last).rev() {
        fs::rename(directory.join(HISTORY[index - 1]), directory.join(HISTORY[index]))?;
    }
    fs::rename(current, directory.join(PREVIOUS))
}

fn read_checkpoint(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "previous session exceeds checkpoint limit"));
    }
    Ok(Some(bytes))
}

struct Checkpoint {
    written: bool,
    directory: PathBuf,
    started_at_ms: u128,
    sequence: u64,
    events: Vec<diagnostics::SessionEvent>,
    trimmed_events: usize,
}

impl Checkpoint {
    fn new(directory: PathBuf) -> Self {
        let sequence = diagnostics::begin_session_checkpoint();
        Self {
            written: false,
            directory,
            started_at_ms: SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            sequence,
            events: Vec::new(),
            trimmed_events: 0,
        }
    }

    fn write(&mut self, status: &str, force: bool) -> io::Result<()> {
        if !self.written {
            fs::create_dir_all(&self.directory)?;
            // A completed rotation leaves no current file until the first rename succeeds.
            rotate(&self.directory)?;
        }
        if let Some((events, trimmed)) = diagnostics::session_changes(self.sequence) {
            self.events = events;
            self.trimmed_events = trimmed;
        } else if self.written && !force {
            return Ok(());
        }
        if status == "clean" && !self.events.iter().any(diagnostics::SessionEvent::retains_clean_session) {
            return if self.written { fs::remove_file(self.directory.join(CURRENT)) } else { Ok(()) };
        }
        let sequence = self.sequence.max(self.events.last().map_or(0, |event| event.sequence));
        let mut record = serde_json::json!({
            "version": BUILD_VERSION, "revision": BUILD_REVISION, "packageTarget": PACKAGE_TARGET,
            "startedAtMs": self.started_at_ms, "outcome": status, "events": [], "maxBytes":MAX_BYTES,
            "trimmedEvents":self.trimmed_events,"partial":false
        });
        let mut sizes = self.events.iter().map(|event| serde_json::to_vec(event).map(|bytes| bytes.len()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut events_size = sizes.iter().sum::<usize>() + self.events.len().saturating_sub(1);
        loop {
            record["trimmedEvents"] = self.trimmed_events.into();
            record["partial"] = (self.trimmed_events > 0 || self.events.iter().any(diagnostics::SessionEvent::message_truncated)).into();
            if serde_json::to_vec(&record)?.len() + events_size <= MAX_BYTES { break; }
            let Some(oldest) = diagnostics::session_tail_removal_index(&self.events) else {
                // Only protected facts remain. One control byte can take six
                // bytes in JSON. Keep the causes and their structured fields.
                record["partial"] = true.into();
                break;
            };
            events_size -= sizes.remove(oldest) + usize::from(self.events.len() > 1);
            self.events.remove(oldest);
            self.trimmed_events += 1;
        }
        record["events"] = serde_json::to_value(&self.events)?;
        let mut bytes = serde_json::to_vec(&record)?;
        if bytes.len() > MAX_BYTES {
            for event in record["events"].as_array_mut().unwrap() {
                let detail = &mut event["detail"];
                let Some(text) = detail["message"].as_str() else { continue };
                // Do not cut a nested JSON message in half. Export still needs
                // to parse it to remove private fields and network addresses.
                let escaped = |c: char| c < ' ' && !matches!(c, '\n' | '\r' | '\t');
                if text.contains(escaped) {
                    detail["message"] = text.replace(escaped, " ").into();
                    detail["truncated"] = true.into();
                }
            }
            bytes = serde_json::to_vec(&record)?;
            if bytes.len() > MAX_BYTES {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "Retained session failure exceeds checkpoint limit"));
            }
        }
        let temporary = self.directory.join("current-session.tmp");
        fs::write(&temporary, bytes)?;
        fs::rename(temporary, self.directory.join(CURRENT))?;
        self.written = true;
        self.sequence = sequence;
        Ok(())
    }
}

pub(crate) struct Session {
    finish: mpsc::Sender<&'static str>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Session {
    pub(crate) fn for_profile(profile: &Path) -> Option<Self> {
        Self::start(profile)
            .map_err(|error| eprintln!("Cannot start App session checkpoint: {error}"))
            .ok()
    }

    pub(super) fn start(profile: &Path) -> io::Result<Self> {
        let mut checkpoint = Checkpoint::new(profile.join("diagnostics"));
        let (finish, stop) = mpsc::channel();
        let mut reported_error = false;
        let mut save = move |outcome: &'static str, force| {
            if let Err(error) = checkpoint.write(outcome, force) {
                if !reported_error {
                    if super::terminal::full_screen() {
                        log::error!(target: "piik.app", "Cannot write App session checkpoint: {:?}", error.kind());
                    } else {
                        eprintln!("Cannot write App session checkpoint: {:?}", error.kind());
                    }
                    reported_error = true;
                }
            }
        };
        // Keep the immediate checkpoint and the same owner even if the first write fails.
        save("unconfirmed_exit", true);
        let worker = thread::Builder::new()
            .name("piik-diagnostics".into())
            .spawn(move || loop {
                match stop.recv_timeout(Duration::from_secs(1)) {
                    Ok(outcome) => return save(outcome, true),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    Err(mpsc::RecvTimeoutError::Timeout) => save("unconfirmed_exit", false),
                }
            })?;
        Ok(Self {
            finish,
            worker: Some(worker),
        })
    }

    pub(crate) fn finish(mut self, outcome: &'static str) {
        let _ = self.finish.send(outcome);
        self.join();
    }

    fn join(&mut self) {
        if self
            .worker
            .take()
            .is_some_and(|worker| worker.join().is_err())
        {
            eprintln!("App session checkpoint unavailable");
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if self.worker.is_some() {
            let _ = self.finish.send(if thread::panicking() {
                "owner_panic"
            } else {
                "unconfirmed_exit"
            });
            self.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_keeps_nine_runs_across_empty_restarts_and_isolates_read_errors() -> anyhow::Result<()> {
        let profile = tempfile::tempdir()?;
        let dir = profile.path();
        fs::write(dir.join(PREVIOUS), b"legacy")?;
        fs::write(dir.join("other.json"), b"unrelated")?;
        for run in 1..=11u8 {
            fs::write(dir.join(CURRENT), [run])?;
            rotate(dir)?;
            rotate(dir)?;
        }
        fs::write(dir.join(CURRENT), b"active")?;
        let runs = history(dir, true).filter_map(Result::transpose).collect::<io::Result<Vec<_>>>()?;
        assert_eq!(runs, (3..=11u8).rev().map(|run| vec![run]).collect::<Vec<_>>());
        assert_eq!(previous(dir)?, Some(vec![11]));
        assert_eq!(fs::read(dir.join("other.json"))?, b"unrelated");

        fs::write(dir.join("previous-session-2.json"), vec![0; MAX_BYTES + 1])?;
        let runs = history(dir, true).filter_map(Result::transpose).collect::<Vec<_>>();
        assert_eq!(runs[1].as_ref().unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(runs[2].as_ref().unwrap(), &vec![9]);
        Ok(())
    }

    #[test]
    fn startup_write_failure_keeps_this_sessions_tail_and_previous_run() -> anyhow::Result<()> {
        const CHILD: &str = "PIIK_TEST_CHECKPOINT_START_RETRY";
        if let Some(profile) = std::env::var_os(CHILD) {
            let profile = PathBuf::from(profile);
            let records = profile.join("diagnostics");
            diagnostics::install()?;
            fs::create_dir_all(&records)?;
            fs::write(records.join(CURRENT), b"prior run")?;
            let blocked = records.join("current-session.tmp");
            fs::create_dir(&blocked)?;
            let session = Session::start(&profile)?;
            assert_eq!(previous(&records)?.unwrap(), b"prior run");
            log::warn!(target: "piik.capture", "synthetic startup failure errno=5 token=must-not-export");
            fs::remove_dir(blocked)?;
            session.finish("service_error");
            let bytes = fs::read(records.join(CURRENT))?;
            let text = String::from_utf8(bytes)?;
            assert!(text.contains("synthetic startup failure errno=5"));
            assert!(!text.contains("must-not-export"));
            assert_eq!(serde_json::from_str::<serde_json::Value>(&text)?["outcome"], "service_error");
            assert_eq!(previous(&records)?.unwrap(), b"prior run");
            assert!(!records.join(HISTORY[1]).exists());

            // Drive the exact scheduled write without sleeping or creating another timer.
            let missing = profile.join("not-yet-a-directory");
            fs::write(&missing, b"synthetic obstacle")?;
            let mut pending = Checkpoint::new(missing.clone());
            let started = pending.started_at_ms;
            assert!(pending.write("unconfirmed_exit", true).is_err());
            fs::remove_file(&missing)?;
            pending.write("unconfirmed_exit", false)?;
            let marker: serde_json::Value = serde_json::from_slice(&fs::read(missing.join(CURRENT))?)?;
            assert_eq!(marker["startedAtMs"], serde_json::json!(started));
            assert_eq!(marker["outcome"], "unconfirmed_exit");
            assert_eq!(marker["events"], serde_json::json!([]));
            pending.write("clean", true)?;
            assert!(!missing.join(CURRENT).exists());

            // A failed rotation must leave the previous current file intact.
            let other = profile.join("blocked");
            let dir = other.join("diagnostics");
            fs::create_dir_all(&dir)?;
            fs::write(dir.join(CURRENT), b"untouched")?;
            // A directory at the last slot makes the first rename fail.
            for name in &HISTORY[..HISTORY.len() - 1] { fs::write(dir.join(name), b"older")?; }
            fs::create_dir(dir.join(HISTORY[HISTORY.len() - 1]))?;
            let session = Session::start(&other)?;
            assert_eq!(fs::read(dir.join(CURRENT))?, b"untouched");
            fs::remove_dir(dir.join(HISTORY[HISTORY.len() - 1]))?;
            // Finish immediately, without relying on a timer tick.
            session.finish("clean");
            assert_eq!(previous(&dir)?.unwrap(), b"untouched");
            assert!(!dir.join(CURRENT).exists());
            Ok(())
        } else {
            let profile = tempfile::tempdir()?;
            let output = std::process::Command::new(std::env::current_exe()?)
                .args(["--exact", "app::session_history::tests::startup_write_failure_keeps_this_sessions_tail_and_previous_run", "--nocapture"])
                .env(CHILD, profile.path()).output()?;
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            Ok(())
        }
    }

    #[test]
    fn launcher_open_history_preserves_negative_outcomes_without_rotating_for_short_cancels() -> anyhow::Result<()> {
        use super::super::{record_launcher_open, EXTERNAL_OPEN_TIMEOUT};
        const CHILD: &str = "PIIK_TEST_LAUNCHER_OPEN_HISTORY";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args(["--exact", "app::session_history::tests::launcher_open_history_preserves_negative_outcomes_without_rotating_for_short_cancels", "--nocapture"])
                .env(CHILD, "1").output()?;
            assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            return Ok(());
        }
        diagnostics::install()?;
        let profile = tempfile::tempdir()?;
        let records = profile.path().join("diagnostics");
        let milestones = diagnostics::LauncherOpenMilestones { handler_ms: Some(1), ..Default::default() };
        for (status, duration) in [
            (Some(422), Duration::from_millis(17)),
            (Some(503), Duration::from_millis(18)),
            (None, EXTERNAL_OPEN_TIMEOUT),
        ] {
            let session = Session::start(profile.path())?;
            record_launcher_open(status, duration, &milestones);
            for _ in 0..150 {
                record_launcher_open(Some(200), Duration::from_millis(2), &milestones);
            }
            session.finish("clean");
            assert!(records.join(CURRENT).exists(), "lost {status:?} after {duration:?}");
        }
        let routine = Session::start(profile.path())?;
        for status in [Some(200), Some(409), None] {
            record_launcher_open(status, EXTERNAL_OPEN_TIMEOUT - Duration::from_millis(1), &milestones);
        }
        routine.finish("clean");
        assert!(!records.join(CURRENT).exists());

        let restarted = Session::start(profile.path())?;
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        let report = runtime.block_on(super::super::diagnostics::export_to_directory(records))?;
        let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
        for (slot, status) in HISTORY.iter().zip([None, Some(503_u64), Some(422)]) {
            let checkpoint: serde_json::Value = serde_json::from_reader(zip.by_name(slot)?)?;
            assert_eq!(checkpoint["partial"], true);
            let detail = &checkpoint["events"][0]["detail"];
            assert_eq!(detail["level"], "WARN");
            assert_eq!(detail["milestones"]["handlerMs"], 1);
            if let Some(code) = status {
                assert_eq!(detail["event"], "launcher_open_completed");
                assert_eq!(detail["status"], code);
            } else {
                assert_eq!(detail["event"], "launcher_open_interrupted");
                assert_eq!(detail["durationMs"], EXTERNAL_OPEN_TIMEOUT.as_millis() as u64);
                assert!(detail.get("status").is_none());
            }
        }
        restarted.finish("clean");
        Ok(())
    }

    #[test]
    fn protected_checkpoint_keeps_panic_and_error_when_json_escaping_exceeds_budget() -> anyhow::Result<()> {
        const CHILD: &str = "PIIK_TEST_ESCAPED_CHECKPOINT";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args(["--exact", "app::session_history::tests::protected_checkpoint_keeps_panic_and_error_when_json_escaping_exceeds_budget"])
                .env(CHILD, "1").output()?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(output.status.success() && stdout.contains("1 passed"), "{stdout}");
            return Ok(());
        }

        diagnostics::install()?;
        let profile = tempfile::tempdir()?;
        let mut checkpoint = Checkpoint::new(profile.path().to_owned());
        checkpoint.write("unconfirmed_exit", true)?;
        // Each message fits the recorder. Three JSON-escaped bodies alone need 131076 bytes.
        let padding = "\u{1}".repeat(MAX_BYTES / (3 * 6) + 1);
        let caught = std::panic::catch_unwind(|| panic!("capture panic {padding}"));
        assert!(caught.is_err());
        log::error!(target: "piik.app", "later error {padding}");
        log::warn!(target: "piik.app", "later warning {padding}");

        checkpoint.write("unconfirmed_exit", false)?;
        let bytes = fs::read(profile.path().join(CURRENT))?;
        assert!(bytes.len() <= MAX_BYTES);
        let saved: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(saved["partial"], true);
        assert_eq!(saved["trimmedEvents"], 0);
        let events = saved["events"].as_array().unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["detail"]["event"], "panic");
        for (event, cause) in events.iter().zip(["capture panic", "later error", "later warning"]) {
            assert_eq!(event["detail"]["truncated"], true);
            assert_eq!(event["detail"]["message"].as_str().unwrap().trim_end(), cause);
        }
        checkpoint.write("clean", true)?;
        rotate(profile.path())?;
        let previous = previous(profile.path())?.unwrap();
        let previous: serde_json::Value = serde_json::from_slice(&previous)?;
        assert_eq!(previous["outcome"], "clean");
        assert_eq!(previous["events"], saved["events"]);
        Ok(())
    }

    #[test]
    fn failed_clean_session_keeps_bounded_causes_for_restart_export() -> anyhow::Result<()> {
        const PROFILE: &str = "PIIK_TEST_FAILURE_CHECKPOINT_PROFILE";
        const STAGE: &str = "PIIK_TEST_FAILURE_CHECKPOINT_STAGE";
        const CAUSE: &str = "safeErrorCause provider=synthetic_io errno=5";
        if let Some(profile) = std::env::var_os(PROFILE) {
            let profile = PathBuf::from(profile);
            let records = profile.join("diagnostics");
            diagnostics::install()?;
            let session = Session::start(&profile)?;
            let stage = std::env::var(STAGE)?;
            if stage != "recovery" {
                #[cfg(windows)]
                diagnostics::webview_process_exited("workspace", "render_process_exited");
                // Short records exercise only the count limit. Large ones also hit the byte limit.
                let padding = if stage == "large" { "p".repeat(MAX_BYTES / 32) } else { String::new() };
                for index in 0..150 {
                    log::warn!(target: "piik.capture", "checkpoint pressure {index}: {padding}");
                }
                log::error!(target: "piik.capture", "{CAUSE} token=checkpoint-private-value");
                log::info!(target: "piik.capture", "ordinary lifecycle information {padding}");
                session.finish("clean");
                let bytes = fs::read(records.join(CURRENT))?;
                assert!(bytes.len() <= MAX_BYTES);
                let text = String::from_utf8_lossy(&bytes);
                assert!(text.contains(CAUSE));
                assert!(!text.contains("checkpoint-private-value"));
                assert!(!text.contains("ordinary lifecycle information"));
                let value: serde_json::Value = serde_json::from_slice(&bytes)?;
                let retained = value["events"].as_array().unwrap().len();
                let recorded = 151 + usize::from(cfg!(windows));
                assert!(retained < recorded);
                assert_eq!(value["trimmedEvents"], recorded - retained);
                assert_eq!(value["partial"], true);
                return Ok(());
            }
            let expected = previous(&records)?.unwrap();
            let runtime = tokio::runtime::Builder::new_current_thread().build()?;
            let report = runtime.block_on(super::super::diagnostics::export_to_directory(records.clone()))?;
            let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
            let metadata: serde_json::Value = serde_json::from_reader(zip.by_name("metadata.json")?)?;
            assert_eq!(metadata["partial"], true);
            let mut bytes = Vec::new();
            zip.by_name(PREVIOUS)?.read_to_end(&mut bytes)?;
            assert_eq!(bytes, expected);
            let value: serde_json::Value = serde_json::from_slice(&bytes)?;
            assert_eq!(value["outcome"], "clean");
            assert!(value["trimmedEvents"].as_u64().unwrap() > 0);
            assert!(String::from_utf8_lossy(&bytes).contains(CAUSE));
            #[cfg(windows)]
            assert!(value["events"].as_array().unwrap().iter().any(|event| event["detail"]["event"] == "webview_process_exited"));
            session.finish("clean");
            assert!(!records.join(CURRENT).exists());
            assert_eq!(previous(&records)?, Some(expected));
            return Ok(());
        }
        for pressure in ["short", "large"] {
            let directory = tempfile::tempdir()?;
            for stage in [pressure, "recovery"] {
                let output = std::process::Command::new(std::env::current_exe()?)
                    .args(["--exact", "app::session_history::tests::failed_clean_session_keeps_bounded_causes_for_restart_export", "--nocapture"])
                    .env(PROFILE, directory.path()).env(STAGE, stage).output()?;
                assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            }
        }
        Ok(())
    }

    #[test]
    fn clean_receiver_session_survives_restart_in_export() -> anyhow::Result<()> {
        use diagnostics::PageReceiverObservation as Observation;
        let owner = uuid::Uuid::from_u128(1);
        let pair = uuid::Uuid::from_u128(2);
        let first = uuid::Uuid::from_u128(3);
        let second = uuid::Uuid::from_u128(4);
        let publication = uuid::Uuid::from_u128(5);
        let upstream = uuid::Uuid::from_u128(6);
        let voice_flow = uuid::Uuid::from_u128(7);
        let voice_publication = uuid::Uuid::from_u128(8);
        let failed_pair = uuid::Uuid::from_u128(9);
        const CHILD: &str = "PIIK_TEST_CLEAN_RECEIVER_PROFILE";
        if let Some(profile) = std::env::var_os(CHILD) {
            diagnostics::install()?;
            let session = Session::start(Path::new(&profile))?;
            diagnostics::page_receiver_observed(owner, pair, first, Observation::Assigned { publication_id: publication, input_flow_id: Some(upstream) });
            diagnostics::page_receiver_observed(owner, pair, first, Observation::Associated);
            diagnostics::page_receiver_observed(owner, pair, first, Observation::PlaybackError { code: Some(3) });
            diagnostics::page_receiver_observed(owner, pair, voice_flow, Observation::Assigned {
                publication_id: voice_publication, input_flow_id: None,
            });
            diagnostics::page_receiver_observed(owner, pair, voice_flow, Observation::Associated);
            for (flow, observation) in [
                (second, serde_json::json!({"stage":"presented","url":"https://example.invalid/private-capability"})),
                (voice_flow, serde_json::json!({"stage":"voice_play_rejected","exceptionName":"NotAllowedError",
                    "message":"https://example.invalid/private-capability"})),
                (voice_flow, serde_json::json!({"stage":"voice_playing"})),
            ] {
                let message = serde_json::json!({"id":"fixture","type":"receiver_observation","pairId":pair,
                    "flowId":flow,"observation":observation});
                let request = super::super::control_request(&message.to_string()).unwrap().unwrap();
                let super::super::Operation::ReceiverObservation { pair_id, flow_id, observation } = request.operation else {
                    panic!("typed receiver observation expected");
                };
                diagnostics::page_receiver_observed(owner, pair_id, flow_id, observation);
            }
            diagnostics::page_receiver_observed(owner, pair, second, Observation::InboundStats {
                kind: diagnostics::ReceiverMediaKind::Video, bytes_received: Some(123), packets_received: None, frames_decoded: Some(0)
            });
            diagnostics::rtc_pair_setup_failed(failed_pair);
            for _ in 0..150 { diagnostics::app_retired(owner, None, "control_closed"); }
            session.finish("clean");
            return Ok(());
        }
        let directory = tempfile::tempdir()?;
        let child = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "app::session_history::tests::clean_receiver_session_survives_restart_in_export"])
            .env(CHILD, directory.path()).status()?;
        assert!(child.success());
        let session = Session::start(directory.path())?;
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        let report = runtime.block_on(super::super::diagnostics::export_to_directory(directory.path().join("diagnostics")))?;
        let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
        let record: serde_json::Value = serde_json::from_reader(zip.by_name(PREVIOUS)?)?;
        assert_eq!(record["outcome"], "clean");
        assert!(!record.to_string().contains("private-capability"));
        let pair_failure = record["events"].as_array().unwrap().iter()
            .map(|row| &row["detail"])
            .find(|fact| fact["pairId"] == failed_pair.to_string())
            .expect("typed RTC failure survived routine close churn");
        assert_eq!(pair_failure["event"], serde_json::json!({"stage":"pair_setup_failed"}));
        assert_eq!(pair_failure["level"], "WARN");
        let observed = |flow: uuid::Uuid| record["events"].as_array().unwrap().iter()
            .map(|row| &row["detail"]).filter(|fact| fact["pairId"] == pair.to_string() && fact["flowId"] == flow.to_string())
            .map(|fact| fact["observation"].clone()).collect::<Vec<_>>();
        assert_eq!(observed(first), serde_json::json!([{"stage":"assigned","publicationId":publication,"inputFlowId":upstream},{"stage":"associated"},{"stage":"playback_error","code":3}]).as_array().unwrap().clone());
        assert_eq!(observed(second), serde_json::json!([{"stage":"presented"},{"stage":"inbound_stats","kind":"video","bytesReceived":123,"packetsReceived":null,"framesDecoded":0}]).as_array().unwrap().clone());
        assert_eq!(observed(voice_flow), serde_json::json!([
            {"stage":"assigned","publicationId":voice_publication,"inputFlowId":null},
            {"stage":"associated"},
            {"stage":"voice_play_rejected","exceptionName":"NotAllowedError"},
            {"stage":"voice_playing"}
        ]).as_array().unwrap().clone());
        session.finish("clean");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn clean_view_loss_survives_restart_in_export() -> anyhow::Result<()> {
        const CHILD: &str = "PIIK_TEST_CLEAN_VIEW_LOSS_PROFILE";
        if let Some(path) = std::env::var_os(CHILD) {
            let profile = PathBuf::from(path);
            diagnostics::install()?;
            let session = Session::start(&profile)?;
            diagnostics::webview_process_exited("workspace", "render_process_exited");
            for _ in 0..150 {
                diagnostics::app_retired(uuid::Uuid::new_v4(), None, "control_closed");
            }
            session.finish("clean");
            return Ok(());
        }
        let directory = tempfile::tempdir()?;
        let status = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "app::session_history::tests::clean_view_loss_survives_restart_in_export"])
            .env(CHILD, directory.path()).status()?;
        assert!(status.success());
        let session = Session::start(directory.path())?;
        let records = directory.path().join("diagnostics");
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        let report = runtime.block_on(super::super::diagnostics::export_to_directory(records.clone()))?;
        let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
        let record: serde_json::Value = serde_json::from_reader(zip.by_name(PREVIOUS)?)?;
        assert_eq!(record["outcome"], "clean");
        let events = record["events"].as_array().unwrap();
        assert_eq!(events.len(), 128);
        assert_eq!(events[0]["detail"]["event"], "webview_process_exited");
        assert_eq!(events[0]["detail"]["role"], "workspace");
        assert_eq!(events[0]["detail"]["kind"], "render_process_exited");
        assert_eq!(events[0]["detail"]["level"], "WARN");
        session.finish("clean");
        Ok(())
    }

    #[test]
    fn interrupted_session_survives_restart_and_clean_shutdown() -> anyhow::Result<()> {
        const PROFILE: &str = "PIIK_TEST_INTERRUPTED_SESSION_CHILD_PROFILE";
        const STAGE: &str = "PIIK_TEST_INTERRUPTED_SESSION_STAGE";
        if let Some(directory) = std::env::var_os(PROFILE) {
            let directory = PathBuf::from(directory);
            let records = directory.join("diagnostics");
            if std::env::var(STAGE)?.as_str() == "restart" {
                let session = Session::start(&directory)?;
                let runtime = tokio::runtime::Builder::new_current_thread().build()?;
                let report = runtime.block_on(super::super::diagnostics::export_to_directory(
                    records.clone(),
                ))?;
                let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
                let mut bytes = Vec::new();
                zip.by_name("previous-session.json")?
                    .read_to_end(&mut bytes)?;
                assert!(!String::from_utf8_lossy(&bytes).contains("child-secret-938"));
                assert!(String::from_utf8_lossy(&bytes).contains("synthetic read failed errno=5"));
                let record: serde_json::Value = serde_json::from_slice(&bytes)?;
                assert_eq!(record["outcome"], "unconfirmed_exit");
                let events = record["events"].as_array().unwrap();
                assert_eq!(events.len(), 128);
                #[cfg(all(windows, feature = "capture"))]
                {
                    let mut previews = events.iter().map(|e| &e["detail"]).filter(|d| d["event"] == "capture_preview");
                    let preview = previews.next().unwrap();
                    assert_eq!(preview["kind"], "window");
                    assert_eq!(preview["stage"], "start_failed");
                    assert!(preview["elapsedMs"].is_u64());
                    assert!(previews.next().is_none());
                }
                assert_eq!(events[126]["detail"]["reason"], "webview_process_exited");
                assert_eq!(events[127]["detail"]["component"], "piik.capture");
                session.finish("clean");
                let session = Session::start(&directory)?;
                assert_eq!(previous(&records)?, Some(bytes));
                session.finish("clean");
                assert!(!records.join(CURRENT).exists());
                return Ok(());
            }
            diagnostics::install()?;
            let _session = Session::start(&directory)?;
            let blocked = records.join("current-session.tmp");
            fs::create_dir(&blocked)?;
            for _ in 0..150 {
                diagnostics::app_retired(uuid::Uuid::new_v4(), None, "control_closed");
            }
            #[cfg(all(windows, feature = "capture"))]
            {
                use piik_native::capture::{preview, Target, TargetKind};
                // An unparseable handle fails before any window or device access.
                let target = Target {
                    kind: TargetKind::Window, source_id: "child-secret-938".into(),
                    title: "child-secret-938".into(), pid: 0, creation_time: None,
                };
                let (_cancel, cancelled) = tokio::sync::oneshot::channel();
                let runtime = tokio::runtime::Builder::new_current_thread().build()?;
                assert!(runtime.block_on(preview(target, cancelled)).is_err());
            }
            diagnostics::app_retired(
                uuid::Uuid::new_v4(),
                Some(uuid::Uuid::new_v4()),
                "webview_process_exited",
            );
            log::warn!(target: "piik.capture", "synthetic read failed errno=5 token=child-secret-938");
            // The first scheduled replacement cannot open the temporary path as a file.
            thread::sleep(Duration::from_millis(1300));
            let current = records.join(CURRENT);
            assert!(!fs::read_to_string(&current)?.contains("webview_process_exited"));
            fs::remove_dir(blocked)?;
            for _ in 0..100 {
                if fs::read_to_string(&current)?.contains("webview_process_exited") {
                    std::process::exit(43);
                }
                thread::sleep(Duration::from_millis(50));
            }
            anyhow::bail!("session events were never checkpointed");
        }

        // Each half is a process of its own. A clean session that recorded a failure keeps its
        // record, and this binary's other tests record failures in the recorder they share.
        let directory = tempfile::tempdir()?;
        let stage = |stage: &str| std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "app::session_history::tests::interrupted_session_survives_restart_and_clean_shutdown"])
            .env(PROFILE, directory.path()).env(STAGE, stage).status();
        assert_eq!(stage("interrupt")?.code(), Some(43));
        assert!(stage("restart")?.success());
        Ok(())
    }

    #[test]
    fn same_pid_restart_isolates_new_session_tail_from_earlier_run() -> anyhow::Result<()> {
        const CHILD: &str = "PIIK_TEST_SAME_PID_SESSION_ISOLATION";
        if let Some(path) = std::env::var_os(CHILD) {
            let profile = PathBuf::from(path);
            let records = profile.join("diagnostics");
            diagnostics::install()?;

            // Run 1 records a failure and WebView exit, then ends with service_error.
            let first = Session::start(&profile)?;
            diagnostics::webview_process_exited("workspace", "render_process_crashed");
            for n in 0..150 { log::warn!(target: "piik.app", "earlier run {n}"); }
            log::error!(target: "piik.app", "run1 fatal failure errno=11");
            first.finish("service_error");
            assert!(records.join(CURRENT).exists());

            // Run 2 starts in the same PID: Run 1 rotates into previous-session.json,
            // and a clean Run 2 with only ordinary lifecycle events removes current-session.json.
            let second = Session::start(&profile)?;
            let run1_previous = previous(&records)?.expect("run 1 rotated to previous");
            let run1_text = String::from_utf8_lossy(&run1_previous);
            assert!(run1_text.contains("run1 fatal failure errno=11"));
            assert!(run1_text.contains("render_process_crashed"));
            diagnostics::app_retired(uuid::Uuid::new_v4(), None, "control_closed");
            second.finish("clean");
            assert!(!records.join(CURRENT).exists(), "clean run 2 must not inherit run 1 failures");
            assert_eq!(previous(&records)?, Some(run1_previous.clone()));

            // Old warnings must not displace this run's sole media outcome on a routine close.
            let media = Session::start(&profile)?;
            let owner = uuid::Uuid::new_v4();
            diagnostics::page_receiver_observed(owner, uuid::Uuid::new_v4(), uuid::Uuid::new_v4(),
                diagnostics::PageReceiverObservation::Presented);
            diagnostics::app_retired(owner, None, "control_closed");
            media.finish("clean");
            let media_record = fs::read(records.join(CURRENT))?;
            let record: serde_json::Value = serde_json::from_slice(&media_record)?;
            assert_eq!(record["trimmedEvents"], 0);
            assert_eq!(record["events"][0]["detail"]["event"], "page_receiver_observed");

            // Run 3 starts in the same PID and records its own warning; it keeps ONLY Run 3's events.
            let third = Session::start(&profile)?;
            log::warn!(target: "piik.app", "run3 isolated warning errno=22");
            third.finish("clean");
            let run3_current = fs::read(records.join(CURRENT))?;
            // Evicting older runs' records must not count as a loss in this one.
            let record: serde_json::Value = serde_json::from_slice(&run3_current)?;
            assert_eq!(record["trimmedEvents"], 0);
            assert_eq!(record["partial"], false);
            let run3_text = String::from_utf8_lossy(&run3_current);
            assert!(run3_text.contains("run3 isolated warning errno=22"));
            assert!(!run3_text.contains("run1 fatal failure errno=11"));
            assert!(!run3_text.contains("render_process_crashed"));
            let fourth = Session::start(&profile)?;
            let runs = history(&records, true).filter_map(Result::transpose).collect::<io::Result<Vec<_>>>()?;
            assert_eq!(runs, vec![run3_current, media_record, run1_previous]);
            fourth.finish("clean");
            return Ok(());
        }
        let directory = tempfile::tempdir()?;
        let output = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "app::session_history::tests::same_pid_restart_isolates_new_session_tail_from_earlier_run", "--nocapture"])
            .env(CHILD, directory.path())
            .output()?;
        assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        Ok(())
    }
}
