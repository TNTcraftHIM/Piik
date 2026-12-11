//! Socket owner for one TURN/TCP or TURN/TLS allocation.
use super::*;
use bytes::BytesMut;
use rtc_shared::turn_framing::TurnStreamDecoder;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::MaybeTlsStream;

// Complete TURN frames only. Partial writes stay with this connection's writer.
const WRITE_FRAMES: usize = 128;
pub(super) struct Stream {
    pub id: Uuid,
    outgoing: mpsc::Sender<BytesMut>,
    task: JoinHandle<()>,
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Stream {
    pub fn closed(&self) -> bool {
        self.outgoing.is_closed()
    }

    pub fn write(&self, frame: BytesMut) -> Result<bool> {
        // A slow stream can shed a whole relayed datagram before writing it.
        // Preserve queue space for allocate, refresh and permission requests.
        if self.outgoing.capacity() <= 4 {
            use rtc_stun::message::{MessageType, CLASS_INDICATION, METHOD_SEND};
            use rtc_turn::proto::chandata::ChannelData;
            let send_indication = MessageType::new(METHOD_SEND, CLASS_INDICATION).value();
            if ChannelData::is_channel_data(&frame)
                || frame.starts_with(&send_indication.to_be_bytes())
            {
                return Ok(false);
            }
        }
        self.outgoing
            .try_send(frame)
            .map(|()| true)
            .map_err(|_| anyhow!("TURN stream write queue unavailable"))
    }

    pub async fn connect(
        url: &IceServerUrl,
        server: Option<SocketAddr>,
        handle: Transport,
    ) -> Result<(Self, SocketAddr, SocketAddr)> {
        let (tcp, local, peer) = crate::proxy::turn_stream(
            &url.host,
            url.port,
            server,
            url.transport == IceTransport::Tls,
        )
        .await?;
        let socket = if url.transport == IceTransport::Tls {
            let name = rustls::pki_types::ServerName::try_from(url.host.clone())?;
            let tls = tokio_rustls::TlsConnector::from(tls_config().await?);
            MaybeTlsStream::Rustls(tls.connect(name, tcp).await?)
        } else {
            MaybeTlsStream::Plain(tcp)
        };
        let id = Uuid::new_v4();
        let (outgoing, pending) = mpsc::channel(WRITE_FRAMES);
        let task = tokio::spawn(async move {
            if let Err(error) = drive(socket, pending, &handle, id).await {
                log::warn!("Native TURN stream: {error}");
            }
            // drive drops the receiver first. The pump notices the closed
            // queue even when no new media or timer is due on this pair.
            let _ = handle.call(|_| Ok(())).await;
        });
        Ok((Self { id, outgoing, task }, local, peer))
    }
}

async fn drive(
    socket: MaybeTlsStream<crate::proxy::Transport>,
    mut writes: mpsc::Receiver<BytesMut>,
    handle: &Transport,
    id: Uuid,
) -> Result<()> {
    let (mut reader, mut writer) = tokio::io::split(socket);
    let read = async {
        let mut decoder = TurnStreamDecoder::new();
        let mut buffer = [0; 8192];
        loop {
            let len = reader.read(&mut buffer).await?;
            if len == 0 {
                return Ok::<(), anyhow::Error>(());
            }
            let at = Instant::now();
            decoder.extend_from_slice(&buffer[..len]);
            let mut messages = Vec::new();
            while let Some(message) = decoder.next_message()? {
                messages.push(message);
            }
            if !messages.is_empty() {
                handle
                    .call(move |engine| {
                        if let Some(endpoint) = engine.turn.get_mut(&Key::Stream(id)) {
                            for message in messages {
                                endpoint.read_message(at, &message);
                            }
                        }
                        Ok(())
                    })
                    .await?;
            }
        }
    };
    let write = async {
        while let Some(frame) = writes.recv().await {
            writer.write_all(&frame).await?;
            writer.flush().await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    tokio::select! { result = read => result, result = write => result }
}

async fn tls_config() -> Result<Arc<rustls::ClientConfig>> {
    static CONFIG: tokio::sync::OnceCell<Arc<rustls::ClientConfig>> =
        tokio::sync::OnceCell::const_new();
    Ok(CONFIG
        .get_or_try_init(|| async { crate::proxy::platform_tls().await.map(Arc::new) })
        .await?
        .clone())
}
