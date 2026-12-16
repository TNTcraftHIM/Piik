use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

pub const USAGE: &str = "\
Usage:
  piik-app [--browser]
  piik-app --version | -V
  piik-app --help | -h

Options:
  --browser      Open the App interface in the system browser instead of the desktop window
  -V, --version  Print build version and revision
  -h, --help     Show this help message

Environment variables:
  PIIK_APP_DATA_DIR      Persistent App data directory
  PIIK_APP_WEB_DIR       Override the bundled Web directory
  PIIK_APP_PORT          Fixed loopback port for App management/discovery
  PIIK_APP_NO_BROWSER    Set to 1, true, or yes to skip opening a window or browser
  PIIK_CLOUDFLARED       Path to the cloudflared executable
  PIIK_ICE_SERVERS       WebRTC ICE servers JSON array";

#[derive(Debug, PartialEq, Eq)]
pub enum AppCommand {
    Run { browser: bool },
    Version,
    Help,
}

pub fn parse_bool_flag(value: Option<&str>) -> bool {
    matches!(
        value.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes")
    )
}

pub fn no_browser() -> bool {
    parse_bool_flag(env::var("PIIK_APP_NO_BROWSER").ok().as_deref())
}

/// Locate the Web assets and tunnel helper relative to the running App.
pub fn bundled_paths(bin: &Path) -> (PathBuf, PathBuf) {
    if cfg!(target_os = "macos") && bin.ends_with("Contents/MacOS") {
        (
            bin.with_file_name("Resources").join("web"),
            bin.join("cloudflared"),
        )
    } else {
        let tunnel = format!("cloudflared{}", env::consts::EXE_SUFFIX);
        (bin.join("web"), bin.join("runtime/tunnel").join(tunnel))
    }
}

pub fn parse_args(arguments: impl IntoIterator<Item = OsString>) -> Result<AppCommand, String> {
    let mut filtered = Vec::new();
    for raw in arguments {
        let arg = raw
            .into_string()
            .map_err(|_| "Arguments must be valid Unicode".to_owned())?;
        if arg.starts_with("-psn_") {
            continue;
        }
        filtered.push(arg);
    }
    match filtered.as_slice() {
        [] => Ok(AppCommand::Run { browser: false }),
        [flag] if flag == "--browser" => Ok(AppCommand::Run { browser: true }),
        [flag] if flag == "--version" || flag == "-V" => Ok(AppCommand::Version),
        [flag] if flag == "--help" || flag == "-h" => Ok(AppCommand::Help),
        args => {
            if let Some(legacy) = args.iter().find(|arg| {
                matches!(arg.as_str(), "--link" | "--public-origin" | "--port")
                    || arg.starts_with("--public-origin=")
                    || arg.starts_with("--port=")
            }) {
                return Err(format!(
                    "Unsupported Piik 2.x flag `{legacy}`. In Piik 3.0, configure Existing address and channel Port in the App launcher (or set PIIK_APP_PORT for the App management listener)."
                ));
            }
            Err(format!("Unknown or invalid arguments: {}", args.join(" ")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<AppCommand, String> {
        parse_args(args.iter().map(OsString::from))
    }

    #[test]
    fn relocated_app_finds_its_web_and_tunnel() {
        let root = Path::new("Moved Piik.app/Contents");
        if cfg!(target_os = "macos") {
            assert_eq!(
                bundled_paths(&root.join("MacOS")),
                (root.join("Resources/web"), root.join("MacOS/cloudflared"))
            );
        }
        let bin = Path::new("portable");
        let name = format!("cloudflared{}", env::consts::EXE_SUFFIX);
        assert_eq!(
            bundled_paths(bin),
            (bin.join("web"), bin.join("runtime/tunnel").join(name))
        );
    }

    #[test]
    fn parses_app_cli_args_and_ignores_macos_psn() {
        assert_eq!(parse(&[]), Ok(AppCommand::Run { browser: false }));
        assert_eq!(
            parse(&["-psn_0_123456"]),
            Ok(AppCommand::Run { browser: false })
        );
        assert_eq!(
            parse(&["-psn_0_123456", "--browser"]),
            Ok(AppCommand::Run { browser: true })
        );
        assert_eq!(
            parse(&["--browser"]),
            Ok(AppCommand::Run { browser: true })
        );
        assert_eq!(parse(&["--version"]), Ok(AppCommand::Version));
        assert_eq!(parse(&["-V"]), Ok(AppCommand::Version));
        assert_eq!(parse(&["--help"]), Ok(AppCommand::Help));
        assert_eq!(parse(&["-h"]), Ok(AppCommand::Help));

        for legacy in [
            "--link",
            "--public-origin",
            "--public-origin=https://example.com",
            "--port",
            "--port=8787",
        ] {
            let error = parse(&[legacy]).unwrap_err();
            assert!(error.contains("Piik 2.x"), "{error}");
            assert!(error.contains(legacy), "{error}");
        }
        assert!(parse(&["--unknown"]).is_err());
        assert!(parse(&["--browser", "--version"]).is_err());
    }

    #[test]
    fn parses_no_browser_boolean_values() {
        for enabled in ["1", "true", "TRUE", "True", "yes", "YES", " yes "] {
            assert!(
                parse_bool_flag(Some(enabled)),
                "expected true for {enabled:?}"
            );
        }
        for disabled in [
            None,
            Some(""),
            Some("0"),
            Some("false"),
            Some("FALSE"),
            Some("no"),
            Some("NO"),
        ] {
            assert!(
                !parse_bool_flag(disabled),
                "expected false for {disabled:?}"
            );
        }
    }
}
