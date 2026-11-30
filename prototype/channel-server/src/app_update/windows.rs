//! The copied, installed executable waits for the exact parent process, then swaps two directories.
use super::{
    package::{self, BundleLayout, Installation, Prepared},
    Options, Selection,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::{self, File},
    io::{Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const RECORD: &str = "update-workspace.json";
const PENDING_DOWNLOAD: &str = "update-download.json";
const HELPER: &str = "apply-update.exe";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    schema: u8,
    operation: uuid::Uuid,
    root: PathBuf,
    data_root: PathBuf,
    working_directory: PathBuf,
    arguments: Vec<OsString>,
    headless: bool,
    parent: u32,
    selection: Selection,
    layout: BundleLayout,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    operation: uuid::Uuid,
    workspace: PathBuf,
}

#[derive(Serialize)]
struct Outcome<'a> {
    state: &'a str,
    detail: Option<String>,
}

struct Process(isize);

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
    fn CloseHandle(handle: isize) -> i32;
    fn SetStdHandle(kind: u32, handle: isize) -> i32;
}

impl Process {
    fn open(pid: u32) -> Result<Self> {
        // SYNCHRONIZE only: the updater cannot terminate the running App.
        let handle = unsafe { OpenProcess(0x00100000, 0, pid) };
        ensure!(
            handle != 0,
            "Open original App process: {}",
            std::io::Error::last_os_error()
        );
        let result = Self(handle);
        ensure!(
            unsafe { WaitForSingleObject(handle, 0) } == 0x102,
            "Original App already exited"
        );
        Ok(result)
    }
    fn wait(&self) -> Result<()> {
        match unsafe { WaitForSingleObject(self.0, 30_000) } {
            0 => Ok(()),
            0x102 => {
                anyhow::bail!("Original App did not finish shutting down; files were preserved")
            }
            _ => Err(std::io::Error::last_os_error().into()),
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let mut bytes = vec![];
    File::open(path)?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024 * 1024, "Update record is too large");
    Ok(serde_json::from_slice(&bytes)?)
}

fn write_new(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("Update record directory")?)?;
    serde_json::to_writer(&mut file, value)?;
    file.as_file().sync_all()?;
    file.persist_noclobber(path)?;
    Ok(())
}

fn matching_workspace(workspace: &Path, plan: &Plan) -> Result<()> {
    ensure!(plan.schema == 1, "Invalid update workspace schema");
    check_workspace_name(workspace, plan.operation)?;
    matching_workspace_path(workspace, &plan.root, &plan.data_root)?;
    ensure_directory(&fs::symlink_metadata(workspace)?)
}

fn ensure_directory(metadata: &fs::Metadata) -> Result<()> {
    ensure!(
        package::entry_kind(metadata)? == package::EntryKind::Directory,
        "Update workspace must be a real directory"
    );
    Ok(())
}

fn check_workspace_name(workspace: &Path, operation: uuid::Uuid) -> Result<()> {
    ensure!(
        workspace
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(&format!(".piik-update-{operation}-"))),
        "Update workspace does not match the operation"
    );
    Ok(())
}

fn matching_workspace_path(workspace: &Path, root: &Path, data_root: &Path) -> Result<()> {
    ensure!(
        workspace.is_absolute() && root.is_absolute() && data_root.is_absolute(),
        "Invalid update workspace"
    );
    ensure!(
        workspace
            .parent()
            .zip(root.parent())
            .is_some_and(|(a, b)| package::same_path(a, b))
            && package::outside(workspace, data_root),
        "Update workspace does not belong to this installation"
    );
    Ok(())
}

fn download_name(operation: uuid::Uuid) -> String {
    format!(".piik-update-{operation}-download")
}

fn download_workspace(installation: &Installation, operation: uuid::Uuid) -> Result<PathBuf> {
    let parent = installation
        .root
        .parent()
        .context("App has no installation parent")?;
    Ok(parent.join(download_name(operation)))
}

fn recorded_workspace_exists(workspace: &Path, installation: &Installation) -> Result<bool> {
    // Portable installs can move while retaining the same locked data directory.
    ensure!(
        workspace.is_absolute()
            && package::outside(workspace, &installation.data_root)
            && package::outside(workspace, &installation.root)
            && package::outside(&installation.root, workspace),
        "Invalid recorded update workspace"
    );
    match fs::symlink_metadata(workspace) {
        Ok(metadata) => ensure_directory(&metadata)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    }
    ensure!(
        package::same_path(workspace, &fs::canonicalize(workspace)?),
        "Recorded update workspace path changed"
    );
    Ok(true)
}

pub(super) fn retire_download(installation: &Installation) -> Result<()> {
    let pending = installation.data_root.join(PENDING_DOWNLOAD);
    if !pending.try_exists()? {
        return Ok(());
    }
    let record: Record = read_json(&pending)?;
    let workspace = &record.workspace;
    let expected_name = download_name(record.operation);
    ensure!(
        workspace.file_name() == Some(std::ffi::OsStr::new(&expected_name)),
        "Invalid pending download workspace"
    );
    if let Ok(retained) = read_json::<Record>(&installation.data_root.join(RECORD)) {
        ensure!(
            !package::same_path(workspace, &retained.workspace),
            "Pending download matches the retained update"
        );
    }
    if !recorded_workspace_exists(workspace, installation)? {
        fs::remove_file(pending)?;
        return Ok(());
    }
    let allowed = ["update.json", "update.json.sig", "package.zip", "plan.json"];
    for entry in fs::read_dir(workspace)? {
        let entry = entry?;
        ensure!(
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| allowed.contains(&name))
                && package::entry_kind(&fs::symlink_metadata(entry.path())?)?
                    == package::EntryKind::File,
            "Pending download contains unknown files",
        );
    }
    fs::remove_dir_all(workspace)?;
    fs::remove_file(pending)?;
    Ok(())
}

pub(super) struct DownloadWorkspace {
    path: PathBuf,
    record: Option<PathBuf>,
}

impl DownloadWorkspace {
    pub(super) fn create(installation: &Installation, operation: uuid::Uuid) -> Result<Self> {
        retire_download(installation)?;
        let path = download_workspace(installation, operation)?;
        ensure!(
            package::outside(&path, &installation.data_root),
            "Update directory contains App data"
        );
        let record = installation.data_root.join(PENDING_DOWNLOAD);
        // Record the workspace before creating it, so termination cannot orphan the archive.
        write_new(
            &record,
            &Record {
                operation,
                workspace: path.clone(),
            },
        )?;
        if let Err(error) = fs::create_dir(&path) {
            let _ = fs::remove_file(&record);
            return Err(error.into());
        }
        Ok(Self {
            path,
            record: Some(record),
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    fn transfer(mut self, record: PathBuf) -> Result<()> {
        // The App holds its data-directory lock and retired the previous handoff.
        fs::rename(self.record.as_ref().unwrap(), &record)?;
        self.record = None;
        Ok(())
    }
}

impl Drop for DownloadWorkspace {
    fn drop(&mut self) {
        if let Some(record) = &self.record {
            if let Err(error) =
                fs::remove_dir_all(&self.path).and_then(|()| fs::remove_file(record))
            {
                log::warn!(target: "piik.update", "Remove update workspace: {error}");
            }
        }
    }
}

fn retire_previous(installation: &Installation) -> Result<()> {
    let record_path = installation.data_root.join(RECORD);
    if !record_path.exists() {
        return Ok(());
    }
    let record: Record = read_json(&record_path)?;
    check_workspace_name(&record.workspace, record.operation)?;
    if !recorded_workspace_exists(&record.workspace, installation)? {
        fs::remove_file(record_path)?;
        return Ok(());
    }
    // A directory handle or process exit can interrupt the last remove_dir.
    if fs::read_dir(&record.workspace)?.next().is_none() {
        fs::remove_dir(&record.workspace)?;
        fs::remove_file(record_path)?;
        return Ok(());
    }
    let plan_path = record.workspace.join("plan.json");
    let plan: Plan = read_json(&plan_path)?;
    ensure!(
        plan.schema == 1
            && record.operation == plan.operation
            && package::same_path(&plan.data_root, &installation.data_root),
        "Previous update record does not match this App"
    );
    matching_workspace_path(&record.workspace, &plan.root, &plan.data_root)?;
    let allowed = [
        HELPER,
        "plan.json",
        "update.json",
        "update.json.sig",
        "package.zip",
        "incoming",
        "previous",
        "result.json",
    ];
    for entry in fs::read_dir(&record.workspace)? {
        let entry = entry?;
        ensure!(
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| allowed.contains(&name)),
            "Previous update contains unknown files"
        );
    }
    // Do not follow a junction or clean an old program directory to which the
    // user added files after updating. A mismatched record stays recoverable.
    let entries = package::entries(&record.workspace)?;
    let previous = record.workspace.join("previous");
    if previous.exists() {
        plan.layout.check_remaining(&previous)?;
    }
    // Keep the plan available for validation until all payloads are gone.
    for entry in entries.into_iter().rev() {
        if entry.path == "plan.json" {
            continue;
        }
        let path = record.workspace.join(entry.path);
        match entry.kind {
            package::EntryKind::File => fs::remove_file(path)?,
            package::EntryKind::Directory => fs::remove_dir(path)?,
        }
    }
    fs::remove_file(plan_path)?;
    fs::remove_dir(&record.workspace)?;
    fs::remove_file(record_path)?;
    Ok(())
}

pub(super) async fn handoff(
    options: &Options,
    installation: &Installation,
    prepared: Prepared,
    closing: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    ensure!(!*closing.borrow(), "App is closing");
    options.layout.check(&installation.root)?;
    ensure!(
        package::outside(
            &installation.root,
            &fs::canonicalize(&installation.data_root)?
        ),
        "App data is inside program files"
    );
    retire_previous(installation)?;
    let workspace = fs::canonicalize(prepared.directory.path())?;
    let plan = Plan {
        schema: 1,
        operation: prepared.operation,
        root: installation.root.clone(),
        data_root: installation.data_root.clone(),
        working_directory: installation.working_directory.clone(),
        arguments: options.arguments.clone(),
        headless: std::env::var_os("PIIK_CHANNEL_APP_NO_BROWSER").is_some(),
        parent: std::process::id(),
        selection: prepared.selection,
        layout: options.layout.clone(),
    };
    matching_workspace(&workspace, &plan)?;
    // A pre-handoff crash leaves a known file in the pending download workspace.
    let mut plan_file = File::options()
        .write(true)
        .create_new(true)
        .open(workspace.join("plan.json"))?;
    serde_json::to_writer(&mut plan_file, &plan)?;
    plan_file.sync_all()?;
    drop(plan_file);
    prepared
        .directory
        .transfer(installation.data_root.join(RECORD))?;
    launch_helper(options, &workspace, closing)
        .await
        .inspect_err(|_| {
            if let Err(error) = retire_previous(installation) {
                log::warn!(target: "piik.update", "Remove failed update workspace: {error:#}");
            }
        })
}

async fn launch_helper(
    options: &Options,
    workspace: &Path,
    mut closing: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    fs::copy(&options.executable, workspace.join(HELPER))?;

    let mut command = tokio::process::Command::new(workspace.join(HELPER));
    command
        .arg("--apply-update")
        .arg(workspace.join("plan.json"))
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000);
    let mut child = command.spawn().context("Start update helper")?;
    let launch = async {
        let mut output = BufReader::new(piik_channel_native::child_output::stdout(&mut child).context("Update helper stdout")?);
        let mut line = String::new();
        let ready = tokio::select! {
            biased;
            _ = closing.changed() => anyhow::bail!("App closed before the update helper was ready"),
            ready = tokio::time::timeout(Duration::from_secs(60), output.read_line(&mut line)) => ready,
        };
        ensure!(
            matches!(ready, Ok(Ok(_))) && line.trim_end() == "PIIK_UPDATE_READY",
            "Update helper did not become ready"
        );
        ensure!(!*closing.borrow(), "App closed before update handoff");
        // EOF before this acknowledgement means handoff failed: the helper must
        // exit without renaming anything, even if the App subsequently closes.
        child
            .stdin
            .take()
            .context("Update helper stdin")?
            .write_all(b"APPLY\n")
            .await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    match launch {
        Ok(()) => Ok(()),
        Err(error) => {
            // Before APPLY this helper has no permission to replace anything.
            // Reap it before its workspace is removed; never terminate the App.
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(error)
        }
    }
}

fn start(plan: &Plan) -> Result<()> {
    let mut command = Command::new(plan.root.join(&plan.layout.entrypoint));
    command
        .args(&plan.arguments)
        .current_dir(&plan.working_directory)
        .env("PIIK_CHANNEL_APP_DATA_DIR", &plan.data_root)
        .env_remove("PIIK_CHANNEL_APP_WEB_DIR")
        .env_remove("PIIK_CHANNEL_CLOUDFLARED");
    if plan.headless {
        command
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
    }
    command.spawn().context("Create updated App process")?;
    Ok(())
}

fn show_failure(plan: &Plan, error: &anyhow::Error) {
    #[cfg(feature = "capture")]
    if !plan.headless {
        crate::app_windows::report_error(&format!("{error:#}"));
    }
    #[cfg(not(feature = "capture"))]
    let _ = (plan, error);
}

fn restart_old(plan: &Plan, update_error: anyhow::Error) -> anyhow::Error {
    // The message holds this helper and its workspace open. Let the user
    // dismiss it before reopening the App that can retry the update.
    show_failure(plan, &update_error);
    if let Err(error) = start(plan) {
        let error = error.context("The old App could not restart");
        show_failure(plan, &error);
        return error.context(format!("{update_error:#}"));
    }
    update_error
}

fn replace(plan: &Plan, workspace: &Path) -> Result<()> {
    let incoming = workspace.join("incoming");
    let previous = workspace.join("previous");
    let show_failure = |error: &anyhow::Error| show_failure(plan, error);
    plan.layout.check(&plan.root).inspect_err(show_failure)?;
    if let Err(error) = fs::rename(&plan.root, &previous) {
        let hint = if error.raw_os_error() == Some(32) {
            if plan.headless {
                " Close other Apps using this installation and retry."
            } else {
                " Close other Apps using this installation, then dismiss this message to reopen Piik."
            }
        } else {
            ""
        };
        let error = anyhow::Error::new(error).context(format!(
            "Update could not move the App directory. The old version is intact.{hint}"
        ));
        return Err(restart_old(plan, error));
    }
    if let Err(error) = fs::rename(&incoming, &plan.root) {
        fs::rename(&previous, &plan.root)
            .with_context(|| {
                format!("Replacement failed ({error}); old App remains in the update workspace")
            })
            .inspect_err(show_failure)?;
        let error = anyhow::Error::new(error).context("Replacement failed; old App restored");
        return Err(restart_old(plan, error));
    }
    if let Err(error) = start(plan) {
        fs::rename(&plan.root, &incoming)
            .with_context(|| {
                format!("New process could not start ({error:#}); preserve both program copies")
            })
            .inspect_err(show_failure)?;
        fs::rename(&previous, &plan.root)
            .with_context(|| format!("New process could not start ({error:#}); old App remains in the update workspace"))
            .inspect_err(show_failure)?;
        return Err(restart_old(
            plan,
            error.context("New process could not start; old App restored"),
        ));
    }
    let _ = fs::remove_file(workspace.join("package.zip"));
    // Creating the process is the boundary. Its subsequent exit is not permission
    // to downgrade code after it may have changed durable authority.
    Ok(())
}

pub(super) fn run(path: PathBuf) -> Result<()> {
    let executable = std::env::current_exe()?;
    let workspace = fs::canonicalize(executable.parent().context("Update helper directory")?)?;
    ensure!(
        package::same_path(&fs::canonicalize(&path)?, &workspace.join("plan.json")),
        "Unexpected update plan path"
    );
    let plan: Plan = read_json(&path)?;
    let handoff = (|| -> Result<Process> {
        matching_workspace(&workspace, &plan)?;
        let options = match super::Config::packaged() {
            super::Config::Enabled(options) => options,
            _ => anyhow::bail!("Installed App does not have an update trust root"),
        };
        ensure!(
            serde_json::to_value(&plan.layout)? == serde_json::to_value(&options.layout)?,
            "Update plan changed its installed layout"
        );
        package::validate_selection(&options.version, &plan.selection)?;
        let record: Record = read_json(&plan.data_root.join(RECORD))?;
        ensure!(
            record.operation == plan.operation && package::same_path(&record.workspace, &workspace),
            "Update handoff no longer belongs to this App"
        );
        let parent = Process::open(plan.parent)?;
        options.layout.check(&plan.root)?;
        ensure!(
            package::outside(&plan.root, &fs::canonicalize(&plan.data_root)?),
            "App data is inside program files"
        );
        let package = package::verify_index(
            &options.public_key,
            &fs::read(workspace.join("update.json"))?,
            &fs::read(workspace.join("update.json.sig"))?,
            &plan.selection,
            &options.target,
        )?;
        package::verify_archive(&workspace.join("package.zip"), &package)?;
        package::extract(
            &workspace.join("package.zip"),
            &workspace.join("incoming"),
            &plan.layout.entrypoint,
        )?;
        ensure!(
            fs::read_to_string(workspace.join("incoming/REVISION"))?.trim()
                == plan.selection.revision,
            "New package revision differs from signed release"
        );
        println!("PIIK_UPDATE_READY");
        std::io::stdout().flush()?;
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        ensure!(line == "APPLY\n", "Update handoff was cancelled");
        Ok(parent)
    })();
    let outcome = handoff.and_then(|parent| {
        let ready = (|| -> Result<()> {
            parent.wait()?;
            // The single-threaded helper has finished its pipe handshake. Null
            // inherited handles let CreateProcess initialize the new console's own
            // streams instead of inheriting this helper's closed readiness pipe.
            for kind in [-10i32, -11, -12] {
                ensure!(
                    unsafe { SetStdHandle(kind as u32, 0) } != 0,
                    "Reset updater standard handles"
                );
            }
            Ok(())
        })();
        ready.inspect_err(|error| show_failure(&plan, error))?;
        replace(&plan, &workspace)
    });
    let _ = write_new(
        &workspace.join("result.json"),
        &Outcome {
            state: if outcome.is_ok() { "started" } else { "failed" },
            detail: outcome.as_ref().err().map(|error| format!("{error:#}")),
        },
    );
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, Plan, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let parent = fs::canonicalize(directory.path()).unwrap();
        let root = parent.join("app");
        let data = parent.join("data");
        let workspace = parent.join("work");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&data).unwrap();
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(workspace.join("incoming")).unwrap();
        let executable =
            PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/where.exe");
        fs::copy(&executable, root.join("piik-app.exe")).unwrap();
        fs::copy(&executable, workspace.join("incoming/piik-app.exe")).unwrap();
        fs::write(root.join("version.txt"), "old").unwrap();
        fs::write(workspace.join("incoming/version.txt"), "new").unwrap();
        fs::write(data.join("state.txt"), "retained identity").unwrap();
        let layout = BundleLayout {
            schema: 1,
            entrypoint: "piik-app.exe".into(),
            entries: package::entries(&root).unwrap(),
        };
        let plan = Plan {
            schema: 1,
            operation: uuid::Uuid::new_v4(),
            root,
            data_root: data,
            working_directory: directory.path().to_owned(),
            arguments: vec!["/?".into()],
            headless: true,
            parent: std::process::id(),
            selection: Selection {
                version: "v3.0.1".into(),
                revision: "a".repeat(40),
            },
            layout,
        };
        (directory, plan, workspace)
    }

    #[test]
    fn incomplete_record_can_be_retried_without_clobbering() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(RECORD);
        let invalid = std::collections::BTreeMap::from([((1, 2), 3)]);
        assert!(write_new(&path, &invalid).is_err());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
        write_new(&path, &1).unwrap();
        assert!(write_new(&path, &2).is_err());
        assert_eq!(read_json::<u8>(&path).unwrap(), 1);
    }
    #[test]
    fn retire_previous_after_interrupted_cleanup() {
        let (dir, mut plan, _) = fixture();
        let mut installation = Installation {
            root: plan.root.clone(),
            data_root: plan.data_root.clone(),
            working_directory: dir.path().into(),
        };
        let marker = plan.data_root.join(RECORD);
        let workspace = plan
            .root
            .with_file_name(format!(".piik-update-{}-test", plan.operation));
        let record = Record {
            operation: plan.operation,
            workspace: workspace.clone(),
        };
        fs::create_dir(&workspace).unwrap();
        write_new(&marker, &record).unwrap();
        fs::remove_dir(&workspace).unwrap();
        retire_previous(&installation).unwrap();
        assert!(!marker.exists());

        write_new(
            &marker,
            &Record {
                operation: uuid::Uuid::new_v4(),
                workspace: workspace.clone(),
            },
        )
        .unwrap();
        assert!(retire_previous(&installation).is_err());
        assert!(marker.exists());
        fs::remove_file(&marker).unwrap();

        fs::create_dir(&workspace).unwrap();
        write_new(&marker, &record).unwrap();
        let unknown = workspace.join("personal.txt");
        fs::write(&unknown, "personal data").unwrap();
        assert!(retire_previous(&installation).is_err());
        assert!(marker.exists());
        assert!(unknown.is_file());
        fs::remove_file(unknown).unwrap();
        let portable = plan.root.with_file_name("portable");
        fs::create_dir(&portable).unwrap();
        installation.root = portable.join("renamed");
        fs::rename(&plan.root, &installation.root).unwrap();
        let previous = workspace.join("previous");
        fs::create_dir(&previous).unwrap();
        fs::write(previous.join("version.txt"), "old").unwrap();
        let installed_at = std::mem::replace(&mut plan.root, installation.root.clone());
        let plan_path = workspace.join("plan.json");
        write_new(&plan_path, &plan).unwrap();
        assert!(retire_previous(&installation).is_err());
        assert!(previous.join("version.txt").is_file());
        plan.root = installed_at;
        fs::remove_file(&plan_path).unwrap();
        write_new(&plan_path, &plan).unwrap();
        retire_previous(&installation).unwrap();
        assert!(!workspace.exists());
        assert!(!marker.exists());
        assert!(installation.root.join("piik-app.exe").is_file());
        assert!(plan.data_root.join("state.txt").is_file());
    }
    #[test]
    fn retire_partly_removed_previous_after_file_unlock() {
        use std::os::windows::fs::OpenOptionsExt;
        let (dir, plan, prepared) = fixture();
        let installation = Installation {
            root: plan.root.clone(),
            data_root: plan.data_root.clone(),
            working_directory: dir.path().into(),
        };
        let workspace = download_workspace(&installation, plan.operation).unwrap();
        fs::rename(prepared, &workspace).unwrap();
        let marker = installation.data_root.join(RECORD);
        write_new(
            &marker,
            &Record {
                operation: plan.operation,
                workspace: workspace.clone(),
            },
        )
        .unwrap();
        write_new(&workspace.join("plan.json"), &plan).unwrap();
        let previous = workspace.join("previous");
        fs::rename(workspace.join("incoming"), &previous).unwrap();
        let lock = File::options()
            .read(true)
            .share_mode(3)
            .open(previous.join("piik-app.exe"))
            .unwrap();
        assert_eq!(
            retire_previous(&installation)
                .unwrap_err()
                .downcast_ref::<std::io::Error>()
                .unwrap()
                .raw_os_error(),
            Some(32)
        );
        assert!(!previous.join("version.txt").exists());
        assert!(plan.layout.check(&previous).is_err());
        drop(lock);
        let unknown = previous.join("personal.txt");
        fs::write(&unknown, "personal data").unwrap();
        assert!(retire_previous(&installation).is_err());
        assert!(previous.join("piik-app.exe").is_file());
        assert!(unknown.is_file());
        fs::remove_file(unknown).unwrap();
        retire_previous(&installation).unwrap();
        assert!(!marker.exists());
        assert!(!workspace.exists());
    }

    #[test]
    fn replacement_failure_restores_old_files_before_a_new_process_exists() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_directory, plan, workspace) = fixture();
        let lock = File::options()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02000000)
            .open(workspace.join("incoming"))
            .unwrap();
        assert!(replace(&plan, &workspace).is_err());
        assert_eq!(
            fs::read_to_string(plan.root.join("version.txt")).unwrap(),
            "old"
        );
        assert!(workspace.join("incoming/piik-app.exe").is_file());
        assert!(!workspace.join("previous").exists());
        drop(lock);
    }

    #[test]
    fn process_creation_failure_restores_old_files_without_restoring_data() {
        let (_directory, plan, workspace) = fixture();
        fs::write(workspace.join("incoming/piik-app.exe"), "not an executable").unwrap();
        assert!(replace(&plan, &workspace).is_err());
        assert_eq!(
            fs::read_to_string(plan.root.join("version.txt")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(plan.data_root.join("state.txt")).unwrap(),
            "retained identity"
        );
    }

    #[test]
    fn successfully_created_process_keeps_new_program_and_previous_copy() {
        let (_directory, plan, workspace) = fixture();
        replace(&plan, &workspace).unwrap();
        assert_eq!(
            fs::read_to_string(plan.root.join("version.txt")).unwrap(),
            "new"
        );
        assert_eq!(
            fs::read_to_string(workspace.join("previous/version.txt")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(plan.data_root.join("state.txt")).unwrap(),
            "retained identity"
        );
    }
}
