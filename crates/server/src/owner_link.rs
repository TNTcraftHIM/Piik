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

pub struct Listener(operator_ipc::Listener, url::Url);

impl Listener {
    pub fn bind(directory: &Path, domain: &Domain) -> Result<Self> {
        let target = url::Url::parse(domain.origin())?.join("/")?;
        Ok(Self(operator_ipc::Listener::bind(directory, ENDPOINT)?, target))
    }
}

pub async fn serve(Listener(mut listener, target): Listener, domain: &Domain) -> ! {
    loop {
        let mut stream = listener.accept_with_retry().await;
        let _ = tokio::time::timeout(EXCHANGE_TIMEOUT, async {
            let ticket = domain.operator_launch_ticket().await;
            let link = format!("{target}#launch={ticket}\n");
            stream.write_all(link.as_bytes()).await?;
            stream.read_u8().await
        })
        .await;
    }
}
