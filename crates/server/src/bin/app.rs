#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use anyhow::{Context, Result};
use piik_server::{
    app::{listen, serve, Config},
    app_cli::{self, AppCommand},
};
use std::{env, path::PathBuf, process::ExitCode};

const BUILD_VERSION: &str = match option_env!("PIIK_BUILD_VERSION") {
    Some(value) => value,
    None => "development",
};
const BUILD_REVISION: &str = match option_env!("PIIK_BUILD_REVISION") {
    Some(value) => value,
    None => "development",
};

fn main() -> ExitCode {
    #[cfg(target_os = "windows")]
    match piik_native::capture::worker_entry() {
        Ok(true) => return ExitCode::SUCCESS,
        Ok(false) => {}
        Err(error) => {
            eprintln!("Error: {error:#}");
            return ExitCode::FAILURE;
        }
    }
    let command = match app_cli::parse_args(env::args_os().skip(1)) {
        Ok(command) => command,
        Err(message) => {
            #[cfg(target_os = "windows")]
            let _ = piik_server::app_windows::attach_console(false);
            eprintln!("{message}\n\n{}", app_cli::USAGE);
            return ExitCode::from(2);
        }
    };
    match command {
        AppCommand::Version => {
            #[cfg(target_os = "windows")]
            let _ = piik_server::app_windows::attach_console(false);
            println!("piik-app {BUILD_VERSION} ({BUILD_REVISION})");
            ExitCode::SUCCESS
        }
        AppCommand::Help => {
            #[cfg(target_os = "windows")]
            let _ = piik_server::app_windows::attach_console(false);
            println!("{}", app_cli::USAGE);
            ExitCode::SUCCESS
        }
        AppCommand::Run { browser } => match app_main(browser) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                #[cfg(target_os = "windows")]
                if !browser && !app_cli::no_browser() {
                    piik_server::app_windows::report_error(&error, BUILD_VERSION, BUILD_REVISION);
                }
                eprintln!("Error: {error:#}");
                ExitCode::FAILURE
            }
        },
    }
}

fn app_main(browser: bool) -> Result<()> {
    #[cfg(not(target_os = "windows"))]
    let _ = browser;
    #[cfg(unix)]
    piik_native::raise_open_file_limit();
    // The App may load bundled resources throughout its lifetime. Keep their
    // directory in place while any profile is using this installation.
    #[cfg(windows)]
    let _program_directory = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let executable = env::current_exe().context("Locate the App executable")?;
        std::fs::File::options()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(executable.parent().context("Locate the App directory")?)
            .context("Open the App program directory")?
    };
    #[cfg(target_os = "windows")]
    let terminal = app_cli::no_browser() || browser;
    #[cfg(target_os = "windows")]
    if terminal {
        piik_server::app_windows::attach_console(false)
            .context("Attach to the App terminal")?;
    }
    let _capture_runtime = piik_native::capture::Runtime::new()?;
    #[cfg(target_os = "windows")]
    if !terminal {
        let (config, port) = configuration()?;
        return piik_server::app_windows::run(config, port);
    }
    #[cfg(target_os = "macos")]
    return piik_server::app_macos::run(run);
    #[cfg(not(target_os = "macos"))]
    run()
}

#[tokio::main]
async fn run(
    #[cfg(target_os = "macos")] quit: Option<tokio::sync::oneshot::Receiver<()>>,
    #[cfg(target_os = "macos")] ready: Option<tokio::sync::oneshot::Sender<String>>,
    #[cfg(target_os = "macos")] quit_check: Option<piik_server::app::QuitCheck>,
) -> Result<()> {
    let stop = piik_native::shutdown_signal()?;
    #[cfg(target_os = "macos")]
    let stop = async move {
        match quit {
            Some(quit) => tokio::select! {
                _ = stop => {},
                _ = quit => {},
            },
            None => stop.await,
        }
    };
    let (config, port) = configuration()?;
    let listener = listen(port).await?;
    #[cfg(not(target_os = "macos"))]
    let ready = None;
    #[cfg(target_os = "macos")]
    return piik_server::app::serve_with_shell(listener, config, stop, ready, quit_check, Default::default()).await;
    #[cfg(not(target_os = "macos"))]
    serve(listener, config, stop, ready).await
}

fn configuration() -> Result<(Config, Option<u16>)> {
    let executable = env::current_exe().context("Locate the App executable")?;
    let resources = executable.parent().context("Locate the App directory")?;
    let config = Config {
        data_root: match env::var_os("PIIK_APP_DATA_DIR") {
            Some(directory) => PathBuf::from(directory),
            None => dirs::data_local_dir()
                .context("No local application data directory")?
                .join("Piik")
                .join("channel-app"),
        },
        assets: env::var_os("PIIK_APP_WEB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| resources.join("web")),
        open_browser: !app_cli::no_browser(),
        terminal_notice: None,
        page_player: None,
        website_permission_reset: None,
        window_navigation: None,
        cloudflared: env::var_os("PIIK_CLOUDFLARED")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                resources
                    .join("runtime")
                    .join("tunnel")
                    .join(format!("cloudflared{}", env::consts::EXE_SUFFIX))
            }),
        ice_servers: piik_server::ice_servers_from_environment()?,
    };
    anyhow::ensure!(
        config.assets.join("index.html").is_file(),
        "App frontend is missing: {}",
        config.assets.join("index.html").display()
    );
    let port = env::var("PIIK_APP_PORT")
        .ok()
        .map(|port| port.parse())
        .transpose()?;
    Ok((config, port))
}
