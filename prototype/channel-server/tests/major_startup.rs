use std::{net::TcpListener, path::Path, time::Duration};
use tokio::process::Command;

fn server(directory: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_piik-channel-prototype"));
    command
        .kill_on_drop(true)
        .env_clear()
        .env("PIIK_CHANNEL_DATA_DIR", directory)
        .env("PIIK_CHANNEL_BIND_ADDRESS", "127.0.0.1")
        .env("PIIK_CHANNEL_PORT", "0")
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
        "SITE_ACCESS_PASSWORD",
        "ROOM_DATABASE_PATH",
        "PUBLIC_BASE_URL",
    ] {
        let output = tokio::time::timeout(
            Duration::from_secs(10),
            server(&directory)
                .env("PIIK_CHANNEL_PORT", &port)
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
        .env("PIIK_CHANNEL_PORT", &port)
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
        .env("PIIK_CHANNEL_WEB_DIR", missing_web)
        .output()
        .await
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(error.contains("Load Server frontend"), "{error}");
    assert!(!directory.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn unreadable_startup_setting_names_the_key_before_io() {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("new-site");
    let key = "PIIK_CHANNEL_UDP_PUBLIC_ADDRESS";
    let output = server(&directory)
        .env("PIIK_CHANNEL_WEB_DIR", temp.path().join("missing-web"))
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
