use std::{net::TcpListener, path::Path, time::Duration};
use tokio::process::Command;

fn server(directory: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_piik-server"));
    command
        .kill_on_drop(true)
        .env_clear()
        .env("PIIK_DATA_DIR", directory)
        .env("PIIK_BIND_ADDRESS", "127.0.0.1")
        .env("PIIK_PORT", "0")
        .env("PORT", "9");
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", root);
    }
    command
}

#[tokio::test]
async fn legacy_startup_refuses_before_binding_or_writing() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("new-site");
    let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = occupied.local_addr().unwrap().port().to_string();
    for key in [
        "PIIK_ENV",
        "SFU_ONLY",
        "SITE_ACCESS_PASSWORD",
        "ROOM_DATABASE_PATH",
        "PUBLIC_BASE_URL",
        "TLS_SELF_SIGNED",
        "TLS_CERT_FILE",
        "TLS_KEY_FILE",
        "SFU_UDP_PORT",
        "SFU_LISTEN_HOST",
        "SFU_PUBLIC_IP",
        "STUN_URLS",
        "STUN_LISTEN_HOST",
        "NAT_PREDICTION_ENABLED",
        "LISTEN_HOST",
        "ALLOWED_ORIGINS",
        "MAX_VIEWERS_PER_ROOM",
        "ROOM_EMPTY_TIMEOUT_SECONDS",
        "ENDPOINT_MEDIA_COPY_CAPACITY",
    ] {
        let output = tokio::time::timeout(
            Duration::from_secs(10),
            server(&directory)
                .env("PIIK_PORT", &port)
                .env(key, "fixture-secret-must-not-leak")
                .output(),
        )
        .await
        .expect("legacy configuration must stop before service startup")
        .unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success());
        assert!(error.contains("Detected Piik 2.x configuration"), "{error}");
        assert!(error.contains(key), "{error}");
        assert!(!error.contains("fixture-secret-must-not-leak"));
        assert!(!directory.exists());
    }
    std::fs::create_dir(&directory).unwrap();
    let legacy = directory.join("rooms.sqlite");
    std::fs::write(&legacy, b"synthetic legacy marker").unwrap();
    let output = server(&directory)
        .env("PIIK_PORT", &port)
        .output()
        .await
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(error.contains("rooms.sqlite"), "{error}");
    assert_eq!(std::fs::read(&legacy).unwrap(), b"synthetic legacy marker");
    assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
}

#[tokio::test]
async fn current_configuration_reaches_the_next_startup_check() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("new-site");
    let missing_web = temp.path().join("missing-web");
    let output = server(&directory)
        .env("PIIK_WEB_DIR", missing_web)
        .output()
        .await
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(error.contains("Load Server frontend"), "{error}");
    assert!(!directory.exists());
}

#[tokio::test]
async fn server_cli_supports_version_help_and_exit_two_on_usage_errors() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("cli-site");

    for flag in ["--version", "-V"] {
        let output = server(&directory).arg(flag).output().await.unwrap();
        assert_eq!(output.status.code(), Some(0));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.trim().starts_with("piik-server "), "{stdout}");
        assert!(stdout.contains('(') && stdout.contains(')'), "{stdout}");
        assert!(!directory.exists());
    }

    for flag in ["--help", "-h"] {
        let output = server(&directory).arg(flag).output().await.unwrap();
        assert_eq!(output.status.code(), Some(0));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("owner-link"), "{stdout}");
        assert!(stdout.contains("--check-release"), "{stdout}");
        assert!(stdout.contains("--version"), "{stdout}");
        assert!(stdout.contains("PIIK_PORT"), "{stdout}");
        assert!(stdout.contains("8787"), "{stdout}");
        for setting in [
            "PIIK_SERVICE_TRANSIT_SCREEN",
            "PIIK_SERVICE_TRANSIT_VOICE",
            "PIIK_SERVICE_TRANSIT_FILES",
        ] {
            assert!(stdout.contains(setting), "{stdout}");
        }
        assert!(!directory.exists());
    }

    for invalid in [
        &["--unknown"][..],
        &["--port", "8787"][..],
        &["--api-url", "https://example.test"][..],
        &["owner-link", "extra"][..],
    ] {
        let output = server(&directory).args(invalid).output().await.unwrap();
        assert_eq!(
            output.status.code(),
            Some(2),
            "expected exit 2 for {invalid:?}, stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Usage:"), "{stderr}");
        assert!(stderr.contains("owner-link"), "{stderr}");
        assert!(!directory.exists());
    }
}

#[cfg(feature = "capture")]
#[tokio::test]
async fn app_cli_supports_version_help_and_exit_two_on_legacy_or_unknown_flags() {
    let mut base = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_piik-app"));
        command.kill_on_drop(true).env_clear();
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
        command
    };

    for flag in ["--version", "-V"] {
        let output = base().arg(flag).output().await.unwrap();
        assert_eq!(output.status.code(), Some(0));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.trim().starts_with("piik-app "), "{stdout}");
    }

    for flag in ["--help", "-h"] {
        let output = base().arg(flag).output().await.unwrap();
        assert_eq!(output.status.code(), Some(0));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("--browser"), "{stdout}");
        assert!(stdout.contains("PIIK_APP_NO_BROWSER"), "{stdout}");
    }

    for invalid in [
        &["--link"][..],
        &["--public-origin", "https://example.com"][..],
        &["--port", "8787"][..],
        &["--unknown"][..],
    ] {
        let output = base().args(invalid).output().await.unwrap();
        assert_eq!(output.status.code(), Some(2), "expected exit 2 for {invalid:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Usage:"), "{stderr}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn unreadable_startup_setting_names_the_key_before_io() {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("new-site");
    let key = "PIIK_UDP_PUBLIC_ADDRESS";
    let output = server(&directory)
        .env("PIIK_WEB_DIR", temp.path().join("missing-web"))
        .env(key, OsString::from_vec(b"fixture-secret-\xff".to_vec()))
        .output()
        .await
        .unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains(&format!("{key} must be valid Unicode")), "{error}");
    assert!(!error.contains("fixture-secret"));
    assert!(!directory.exists());
}
