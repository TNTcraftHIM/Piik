use anyhow::{ensure, Context, Result};
use piik_server::{domain::Domain, operator_ipc};
use std::{path::Path, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const ENDPOINT: &str = "owner";
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_LINK_BYTES: u64 = 8 * 1024;

pub async fn request(directory: &Path) -> Result<String> {
    let stream = operator_ipc::connect(directory, ENDPOINT)
        .await
        .context("Connect to the running Server as its local operator")?;
    tokio::time::timeout(EXCHANGE_TIMEOUT, async {
        let mut stream = BufReader::new(stream);
        let mut line = String::new();
        let n = (&mut stream).take(MAX_LINK_BYTES).read_line(&mut line).await?;
        ensure!(
            n > 0 && line.ends_with('\n'),
            "Server returned no complete owner link"
        );
        stream.write_all(b"K").await?;
        Ok(line.trim_end().to_string())
    })
    .await?
}

pub struct Listener(operator_ipc::Listener);

impl Listener {
    pub fn bind(directory: &Path) -> Result<Self> {
        Ok(Self(operator_ipc::Listener::bind(directory, ENDPOINT)?))
    }
}

pub async fn serve(mut listener: Listener, domain: &Domain) -> Result<()> {
    let target = url::Url::parse(domain.origin())?.join("/")?;
    loop {
        let mut stream = listener.0.accept().await?;
        let ticket = domain.launch_ticket();
        let link = format!("{target}#launch={ticket}\n");
        let _ = tokio::time::timeout(EXCHANGE_TIMEOUT, async {
            stream.write_all(link.as_bytes()).await?;
            stream.read_u8().await
        })
        .await;
    }
}
