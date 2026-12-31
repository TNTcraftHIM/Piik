//! Private local-operator IPC transport shared by `piik-server owner-link` and
//! `piik-server tunnel revoke`. Uses a private `0700` `.operator/<name>.sock` Unix socket
//! checked via `peer_cred` on Unix, and a local-only SDDL-protected Named Pipe on Windows.

#[cfg(unix)]
pub use unix_transport::{connect, Listener, Stream};
#[cfg(windows)]
pub use windows_transport::{connect, Listener, Stream};

impl Listener {
    /// Long-lived operator endpoints retry on the same listener. The owner
    /// cancels this future on shutdown, including during the retry delay.
    pub async fn accept_with_retry(&mut self) -> Stream {
        let mut delay = std::time::Duration::ZERO;
        loop {
            match self.accept().await {
                Ok(stream) => return stream,
                Err(error) if delay.is_zero() => log::warn!("Local operator IPC accept failed: {error}"),
                Err(_) => {}
            }
            delay = next_accept_delay(delay);
            tokio::time::sleep(delay).await;
        }
    }
}

// A listener can stay readable while the process has no free descriptors.
// Give a transient error a quick retry, and bound the cost of a long outage.
fn next_accept_delay(previous: std::time::Duration) -> std::time::Duration {
    use std::time::Duration;
    (previous * 2).clamp(Duration::from_millis(50), Duration::from_secs(1))
}

#[test]
fn repeated_accept_errors_back_off_to_one_second() {
    let mut delay = std::time::Duration::ZERO;
    for expected in [50, 100, 200, 400, 800, 1000, 1000] {
        delay = next_accept_delay(delay);
        assert_eq!(delay.as_millis(), expected);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use anyhow::{Context, Result};
    use std::time::Duration;

    #[tokio::test]
    async fn cancelling_a_pending_owner_accept_keeps_the_next_request_available() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let mut listener = Listener::bind(directory.path(), "owner")?;
        assert!(tokio::time::timeout(Duration::from_millis(10), listener.accept_with_retry()).await.is_err());
        let client = connect(directory.path(), "owner").await?;
        let accepted = tokio::time::timeout(Duration::from_secs(3), listener.accept_with_retry()).await?;
        drop((accepted, client));
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_local_client_does_not_retire_listener() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let mut listener = Listener::bind(directory.path(), "owner")?;
        drop(connect(directory.path(), "owner").await?);
        let accepted = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await?;
        drop(accepted.context("accept after the cancelled client")?);
        let client = connect(directory.path(), "owner").await?;
        drop(tokio::time::timeout(Duration::from_secs(3), listener.accept()).await??);
        drop(client);
        Ok(())
    }
}

#[cfg(unix)]
mod unix_transport {
    use anyhow::{ensure, Context, Result};
    use std::{
        fs,
        os::unix::{
            fs::{symlink, DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
            net::SocketAddr,
        },
        path::{Path, PathBuf},
    };
    use tempfile::TempDir;
    use tokio::net::{UnixListener, UnixStream};

    pub type Stream = UnixStream;
    pub struct Listener(UnixListener, PathBuf);

    fn path(directory: &Path, endpoint: &str) -> PathBuf {
        directory.join(".operator").join(format!("{endpoint}.sock"))
    }

    fn call_path(socket: &Path) -> Result<(PathBuf, Option<TempDir>)> {
        if SocketAddr::from_pathname(socket).is_ok() {
            return Ok((socket.to_owned(), None));
        }
        // Each caller needs its own short spelling only until bind or connect returns.
        let parent = socket.parent().unwrap().canonicalize()?;
        let alias = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .context("Create a temporary directory for the operator socket address")?;
        let link = alias.path().join("d");
        symlink(parent, &link)?;
        Ok((link.join(socket.file_name().unwrap()), Some(alias)))
    }

    pub async fn connect(directory: &Path, endpoint: &str) -> Result<UnixStream> {
        let (address, _alias) = call_path(&path(directory, endpoint))?;
        Ok(UnixStream::connect(address).await?)
    }

    impl Listener {
        pub fn bind(directory: &Path, endpoint: &str) -> Result<Self> {
            let socket = path(directory, endpoint);
            let parent = socket.parent().unwrap();
            match fs::DirBuilder::new().mode(0o700).create(parent) {
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                other => other?,
            }
            let meta = fs::symlink_metadata(parent)?;
            ensure!(
                meta.is_dir()
                    && meta.uid() == unsafe { libc::geteuid() }
                    && meta.mode() & 0o077 == 0,
                "Server requires a private .operator directory"
            );
            if let Ok(meta) = fs::symlink_metadata(&socket) {
                ensure!(meta.file_type().is_socket(), "Unexpected operator endpoint");
                fs::remove_file(&socket)?;
            }
            let (address, _alias) = call_path(&socket)?;
            Ok(Self(UnixListener::bind(address)?, socket))
        }

        pub async fn accept(&mut self) -> Result<UnixStream> {
            loop {
                let (stream, _) = self.0.accept().await?;
                if stream
                    .peer_cred()
                    .is_ok_and(|cred| cred.uid() == unsafe { libc::geteuid() })
                {
                    return Ok(stream);
                }
            }
        }
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.1);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        #[tokio::test]
        async fn operator_socket_follows_the_data_directory() -> Result<()> {
            let root = tempfile::tempdir_in(".")?;
            let relative = Path::new(root.path().file_name().unwrap());
            let long = relative.join("x".repeat(128));
            fs::create_dir(&long)?;
            for directory in [relative, long.as_path()] {
                let marker = directory.join("marker");
                fs::write(&marker, b"data")?;
                let mut listener = Listener::bind(directory, "owner")?;
                assert!(fs::metadata(path(directory, "owner"))?.file_type().is_socket());
                let mut client = connect(directory, "owner").await?;
                let mut server = listener.accept().await?;
                client.write_u8(42).await?;
                assert_eq!(server.read_u8().await?, 42);
                drop(listener);
                assert!(!path(directory, "owner").try_exists()?);
                assert_eq!(fs::read(marker)?, b"data");
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
mod windows_transport {
    use anyhow::Result;
    use std::{io, os::windows::ffi::OsStrExt, path::Path};
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
    };

    pub type Stream = NamedPipeServer;
    pub struct Listener(NamedPipeServer, String);

    fn name(directory: &Path, endpoint: &str) -> Result<String> {
        let bytes: Vec<_> = directory
            .canonicalize()?
            .as_os_str()
            .encode_wide()
            .flat_map(u16::to_le_bytes)
            .collect();
        let hash = ring::digest::digest(&ring::digest::SHA256, &bytes);
        let suffix: String = hash
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(format!(r"\\.\pipe\piik-{endpoint}-{suffix}"))
    }

    fn pipe(name: &str, first: bool) -> Result<NamedPipeServer> {
        // OW grants the object's owner access. BA grants elevated local administrators access.
        let sddl: Vec<u16> = "D:P(A;;GA;;;OW)(A;;GA;;;BA)\0".encode_utf16().collect();
        let mut descriptor = std::ptr::null_mut();
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                std::ptr::null_mut(),
            ) == 0
            {
                return Err(io::Error::last_os_error().into());
            }
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let result = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    name,
                    (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
                );
            LocalFree(descriptor);
            Ok(result?)
        }
    }

    pub async fn connect(directory: &Path, endpoint: &str) -> Result<NamedPipeClient> {
        Ok(ClientOptions::new().open(name(directory, endpoint)?)?)
    }

    impl Listener {
        pub fn bind(directory: &Path, endpoint: &str) -> Result<Self> {
            let name = name(directory, endpoint)?;
            Ok(Self(pipe(&name, true)?, name))
        }

        pub async fn accept(&mut self) -> Result<NamedPipeServer> {
            self.0.connect().await?;
            let next = pipe(&self.1, false)?;
            Ok(std::mem::replace(&mut self.0, next))
        }
    }
}
