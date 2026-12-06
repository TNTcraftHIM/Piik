//! One desktop profile owns its two checkpoint files for the duration of the App service.
use super::{BUILD_REVISION, BUILD_VERSION, PACKAGE_TARGET};
use piik_channel_native::diagnostics;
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

pub(super) fn previous(directory: &Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(directory.join(PREVIOUS))
        .ok()?
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= MAX_BYTES).then_some(bytes)
}

struct Checkpoint {
    directory: PathBuf,
    started_at_ms: u128,
    sequence: u64,
    events: Vec<diagnostics::SessionEvent>,
}

impl Checkpoint {
    fn open(directory: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&directory)?;
        match fs::rename(directory.join(CURRENT), directory.join(PREVIOUS)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            result => result?,
        }
        let mut session = Self {
            directory,
            started_at_ms: SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            sequence: 0,
            events: Vec::new(),
        };
        session.write("unconfirmed_exit", true)?;
        Ok(session)
    }

    fn write(&mut self, status: &str, force: bool) -> io::Result<()> {
        if let Some(events) = diagnostics::session_tail(self.sequence) {
            self.events = events;
        } else if !force {
            return Ok(());
        }
        if status == "clean" && !self.events.iter().any(diagnostics::SessionEvent::is_webview_exit) {
            return fs::remove_file(self.directory.join(CURRENT));
        }
        let bytes = serde_json::to_vec(&serde_json::json!({
            "version": BUILD_VERSION, "revision": BUILD_REVISION, "packageTarget": PACKAGE_TARGET,
            "startedAtMs": self.started_at_ms, "outcome": status, "events": self.events,
        }))?;
        if bytes.len() > MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "App session checkpoint exceeded its limit",
            ));
        }
        let temporary = self.directory.join("current-session.tmp");
        fs::write(&temporary, bytes)?;
        fs::rename(temporary, self.directory.join(CURRENT))?;
        self.sequence = self.events.last().map_or(0, |event| event.sequence);
        Ok(())
    }
}

pub(crate) struct Session {
    finish: mpsc::Sender<&'static str>,
    worker: Option<thread::JoinHandle<io::Result<()>>>,
}

impl Session {
    pub(crate) fn for_profile(profile: &Path) -> Option<Self> {
        Self::start(profile)
            .map_err(|error| eprintln!("Cannot start App session checkpoint: {error}"))
            .ok()
    }

    pub(super) fn start(profile: &Path) -> io::Result<Self> {
        let mut checkpoint = Checkpoint::open(profile.join("diagnostics"))?;
        let (finish, stop) = mpsc::channel();
        let mut reported_error = false;
        let worker = thread::Builder::new()
            .name("piik-diagnostics".into())
            .spawn(move || loop {
                match stop.recv_timeout(Duration::from_secs(1)) {
                    Ok(outcome) => return checkpoint.write(outcome, true),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if let Err(error) = checkpoint.write("unconfirmed_exit", false) {
                            if !reported_error {
                                eprintln!("Cannot write App session checkpoint: {error}");
                                reported_error = true;
                            }
                        }
                    }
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
            .is_some_and(|worker| !matches!(worker.join(), Ok(Ok(()))))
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
        assert_eq!(events[0]["detail"], serde_json::json!({
            "event": "webview_process_exited", "role": "workspace", "kind": "render_process_exited"
        }));
        session.finish("clean");
        Ok(())
    }

    #[test]
    fn interrupted_session_survives_restart_and_clean_shutdown() -> anyhow::Result<()> {
        const PROFILE: &str = "PIIK_TEST_INTERRUPTED_SESSION_CHILD_PROFILE";
        if let Some(directory) = std::env::var_os(PROFILE) {
            let directory = PathBuf::from(directory);
            diagnostics::install()?;
            let _session = Session::start(&directory)?;
            let records = directory.join("diagnostics");
            let blocked = records.join("current-session.tmp");
            fs::create_dir(&blocked)?;
            for _ in 0..150 {
                diagnostics::app_retired(uuid::Uuid::new_v4(), None, "control_closed");
            }
            diagnostics::app_retired(
                uuid::Uuid::new_v4(),
                Some(uuid::Uuid::new_v4()),
                "webview_process_exited",
            );
            log::warn!(target: "piik.capture", "synthetic private detail: child-secret-938");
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

        let directory = tempfile::tempdir()?;
        let status = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", "app::session_history::tests::interrupted_session_survives_restart_and_clean_shutdown"])
            .env(PROFILE, directory.path()).status()?;
        assert_eq!(status.code(), Some(43));
        let session = Session::start(directory.path())?;
        let records = directory.path().join("diagnostics");
        let runtime = tokio::runtime::Builder::new_current_thread().build()?;
        let report = runtime.block_on(super::super::diagnostics::export_to_directory(
            records.clone(),
        ))?;
        let mut zip = zip::ZipArchive::new(fs::File::open(report)?)?;
        let mut bytes = Vec::new();
        zip.by_name("previous-session.json")?
            .read_to_end(&mut bytes)?;
        assert!(!String::from_utf8_lossy(&bytes).contains("child-secret-938"));
        let record: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(record["outcome"], "unconfirmed_exit");
        let events = record["events"].as_array().unwrap();
        assert_eq!(events.len(), 128);
        assert_eq!(events[126]["detail"]["reason"], "webview_process_exited");
        assert_eq!(events[127]["detail"]["component"], "piik.capture");
        session.finish("clean");
        let session = Session::start(directory.path())?;
        assert_eq!(previous(&records), Some(bytes));
        session.finish("clean");
        assert!(!records.join(CURRENT).exists());
        Ok(())
    }
}
