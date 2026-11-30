//! Read a freshly spawned child's piped output before polling its Tokio stdio.
use std::io;
use tokio::{io::AsyncRead, process::Child};

pub fn stdout(child: &mut Child) -> io::Result<impl AsyncRead + Unpin> {
    let stream = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("child stdout was not piped"))?;
    #[cfg(windows)]
    let stream = register(stream.into_owned_handle()?)?;
    Ok(stream)
}

pub fn stderr(child: &mut Child) -> io::Result<impl AsyncRead + Unpin> {
    let stream = child
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("child stderr was not piped"))?;
    #[cfg(windows)]
    let stream = register(stream.into_owned_handle()?)?;
    Ok(stream)
}

#[cfg(windows)]
fn register(
    handle: std::os::windows::io::OwnedHandle,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    use std::os::windows::io::IntoRawHandle;
    // Rust 1.91 creates the parent end of Stdio::piped as an overlapped NPFS server.
    // SAFETY: this fresh handle has one owner and no pending read. Mio takes ownership
    // before registration, including when registration fails.
    unsafe {
        tokio::net::windows::named_pipe::NamedPipeServer::from_raw_handle(handle.into_raw_handle())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{io::Write, process::Stdio, time::Duration};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        process::Command,
        time::timeout,
    };

    fn waiting_child() -> io::Result<Child> {
        Command::new("cmd.exe")
            .args(["/d", "/q", "/c"])
            .raw_arg("set /p line= & (echo out)&(echo err) >&2")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x08000000)
            .kill_on_drop(true)
            .spawn()
    }

    #[tokio::test]
    async fn piped_parent_supports_iocp_and_both_streams_reach_eof() -> io::Result<()> {
        timeout(Duration::from_secs(5), async {
            let mut child = waiting_child()?;
            let mut output = stdout(&mut child)?;
            let mut diagnostics = stderr(&mut child)?;
            child.stdin.take().unwrap().write_all(b"go\r\n").await?;
            let (mut out, mut err) = (String::new(), String::new());
            tokio::try_join!(
                output.read_to_string(&mut out),
                diagnostics.read_to_string(&mut err)
            )?;
            assert!(child.wait().await?.success());
            assert_eq!(out.trim(), "out");
            assert_eq!(err.trim(), "err");
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn pending_read_can_be_dropped_before_child_is_reaped() -> io::Result<()> {
        timeout(Duration::from_secs(5), async {
            let mut child = waiting_child()?;
            let mut output = stdout(&mut child)?;
            let mut diagnostics = stderr(&mut child)?;
            let mut byte = [0; 1];
            assert!(timeout(Duration::from_millis(30), output.read(&mut byte))
                .await
                .is_err());
            drop(output);
            child.kill().await?;
            assert!(child.try_wait()?.is_some());
            assert_eq!(diagnostics.read(&mut byte).await?, 0);
            Ok(())
        })
        .await?
    }

    #[test]
    fn registration_error_closes_the_transferred_handle() -> io::Result<()> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .build()?;
        let handle = runtime.handle().clone();
        drop(runtime);
        let _entered = handle.enter();
        let (reader, mut writer) = std::io::pipe()?;
        assert!(register(reader.into()).is_err());
        assert_eq!(
            writer.write(b"x").unwrap_err().kind(),
            io::ErrorKind::BrokenPipe
        );
        Ok(())
    }
}
