//! Origin reads remain inside a selected page lease; peers address admitted IDs only.
use super::{Format, MediaContext};
#[path = "mpd_native.rs"]
mod mpd_native;
#[path = "segments.rs"]
mod segments;
use anyhow::{anyhow, bail, ensure, Result};
use piik_native::byte_delivery::{ReadResult, Reader};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{watch, Mutex, OnceCell};
use uuid::Uuid;

const MAX_MPD: usize = piik_core::wire::WATCH_MEDIA_MANIFEST_BYTES;
pub(super) fn memory_read(bytes: &[u8], mime: &str, offset: u64, length: Option<usize>) -> Result<ReadResult> {
    let start = usize::try_from(offset).unwrap_or(usize::MAX).min(bytes.len());
    let end = match length {
        Some(0) => bail!("invalid_watch_range"),
        Some(length) => start.saturating_add(length).min(bytes.len()),
        None if offset == 0 && mime == "application/vnd.apple.mpegurl" => bytes.len(),
        None => bail!("invalid_watch_range"),
    };
    let mut output = Vec::new();
    output.try_reserve_exact(end - start)?;
    output.extend_from_slice(&bytes[start..end]);
    Ok(ReadResult {
        media_type: Some(mime.to_owned()),
        total_size: Some(bytes.len() as u64),
        bytes: output,
        eof: end == bytes.len(),
    })
}

fn request_failure(error: reqwest::Error) -> anyhow::Error {
    let code = if error.is_timeout() {
        "watch_media_timeout"
    } else {
        "watch_media_unavailable"
    };
    // The App recorder receives derived transport facts, never the source URL or text.
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&error);
    let mut io_kind = None;
    for _ in 0..8 {
        let Some(current) = source else { break };
        if let Some(io) = current.downcast_ref::<std::io::Error>() {
            io_kind = Some(io.kind());
            break;
        }
        source = current.source();
    }
    log::warn!(target: "piik.app", "Media request failed: timeout={} connect={} request={} redirect={} io_kind={io_kind:?}",
        error.is_timeout(), error.is_connect(), error.is_request(), error.is_redirect());
    anyhow::Error::new(error.without_url()).context(code)
}
struct Snapshot {
    bytes: Vec<u8>,
    live: bool,
    children: BTreeMap<Uuid, Duration>,
}
#[derive(Clone, Default)]
struct Retention {
    grace: Duration,
    until: Option<Instant>,
}
type FileValidator = std::sync::OnceLock<Option<(url::Url, reqwest::header::HeaderValue)>>;
#[derive(Clone)]
enum Resource {
    Memory {
        bytes: Arc<Vec<u8>>,
        mime_type: String,
    },
    File {
        url: url::Url,
        size: Option<u64>,
        retention: Retention,
        validator: Arc<FileValidator>,
        vod_segment: bool,
    },
    Playlist {
        url: url::Url,
        snapshot: Option<Arc<Snapshot>>,
        reload: Arc<Mutex<()>>,
    },
}
impl Resource {
    fn file(url: url::Url, size: Option<u64>) -> Self {
        Self::File {
            url,
            size,
            retention: Retention::default(),
            validator: Default::default(),
            vod_segment: false,
        }
    }
}
#[derive(Clone)]
pub struct OriginReader {
    pub root: Uuid,
    pub(super) context: MediaContext,
    stopped: watch::Receiver<bool>,
    direct_client: Arc<OnceCell<reqwest::Client>>,
    external_client: Arc<OnceCell<reqwest::Client>>,
    resources: Arc<Mutex<BTreeMap<Uuid, Resource>>>,
    segments: Arc<Mutex<segments::Reads>>,
}
impl OriginReader {
    pub async fn read_metadata(
        &self,
        offset: u64,
        length: usize,
    ) -> Result<ReadResult> {
        ensure!(self.context.size.is_some_and(|size| offset < size), "invalid_watch_range");
        self.read(self.root, offset, Some(length)).await
    }

    pub async fn prepare(
        context: MediaContext,
        stopped: watch::Receiver<bool>,
    ) -> Result<Arc<Self>> {
        let reader = Self::new(context, stopped)?;
        reader.prove_root().await?;
        Ok(reader)
    }
    pub(super) async fn prove_root(&self) -> Result<()> {
        let root = self.root;
        // Prove the root before replacing an active source lease.
        let length = (self.context.format != Format::Hls).then_some(1);
        self.read(root, 0, length).await?;
        if self.context.format == Format::File && self.context.size.is_some_and(|size| size > 1) {
            self.read(root, 1, Some(1)).await?;
        }
        Ok(())
    }
    pub(super) fn new(context: MediaContext, stopped: watch::Receiver<bool>) -> Result<Arc<Self>> {
        let root = Uuid::new_v4();
        let url = url::Url::parse(&context.url)?;
        let resource = match context.format {
            Format::File => Resource::file(url, context.size),
            Format::Hls | Format::Dash => Resource::Playlist {
                url,
                snapshot: None,
                reload: Arc::new(Mutex::new(())),
            },
        };
        let reader = Arc::new(Self {
            root,
            context,
            stopped,
            direct_client: Arc::default(),
            external_client: Arc::default(),
            resources: Arc::new(Mutex::new(BTreeMap::from([(root, resource)]))),
            segments: Default::default(),
        });
        Ok(reader)
    }
    async fn response(
        &self,
        url: &url::Url,
        offset: u64,
        length: Option<usize>,
        mut first_cookie: Option<Option<String>>,
    ) -> Result<(reqwest::Response, usize)> {
        let observed = self
            .context
            .request
            .as_ref()
            .filter(|request| url.origin() == request.url.origin());
        let mut target = url.clone();
        let mut page_cookies = target.origin() == url::Url::parse(&self.context.url)?.origin();
        let mut redirects = 0;
        let range = if let Some(length) = length {
            let end = offset
                .checked_add(length as u64 - 1)
                .ok_or_else(|| anyhow!("invalid_watch_range"))?;
            Some(format!("bytes={offset}-{end}"))
        } else {
            None
        };
        let response = loop {
            let client = if piik_native::proxy::is_loopback(&target) {
                &self.direct_client
            } else {
                &self.external_client
            };
            let client = client.get_or_try_init(|| async {
                // Bound connect and per-chunk read stalls without capping total long-stream playback.
                const ORIGIN_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
                const ORIGIN_READ_TIMEOUT: Duration = Duration::from_secs(30);
                crate::outbound::client(&target)
                    .redirect(reqwest::redirect::Policy::none())
                    .referer(false)
                    .connect_timeout(ORIGIN_CONNECT_TIMEOUT)
                    .read_timeout(ORIGIN_READ_TIMEOUT)
                    .build()
                    .map_err(request_failure)
            }).await?;
            let mut request = client
                .get(target.clone())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = &range {
                request = request.header(reqwest::header::RANGE, range.as_str());
            }
            if page_cookies {
                let cookie = match first_cookie.take() {
                    Some(value) => value,
                    None => (self.context.cookies)(target.to_string()).await?,
                };
                if let Some(cookie) = cookie {
                    request = request.header(reqwest::header::COOKIE, cookie);
                }
            }
            if let Some(observed) = observed {
                if let Some(value) = &observed.referer {
                    request = request.header(reqwest::header::REFERER, value);
                }
                if let Some(value) = &observed.user_agent {
                    request = request.header(reqwest::header::USER_AGENT, value);
                }
            }
            let response = request.send().await.map_err(request_failure)?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                break response;
            }
            if redirects >= 10 {
                log::warn!(
                    target: "piik.app",
                    "Watch media rejected: reason=redirect_limit status={} redirects={redirects}",
                    response.status().as_u16()
                );
                bail!("watch_media_unavailable");
            }
            let Some(next) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|location| location.to_str().ok())
                .and_then(|location| target.join(location).ok())
                .filter(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                })
            else {
                log::warn!(
                    target: "piik.app",
                    "Watch media rejected: reason=invalid_redirect_location status={} redirects={redirects}",
                    response.status().as_u16()
                );
                bail!("watch_media_unavailable");
            };
            if next.origin() != target.origin() {
                if observed.is_some() {
                    log::warn!(
                        target: "piik.app",
                        "Watch media rejected: reason=cross_origin_redirect status={} redirects={redirects}",
                        response.status().as_u16()
                    );
                    bail!("watch_media_unavailable");
                }
                // Once a redirect leaves the source origin, page cookies stay detached.
                page_cookies = false;
            }
            target = next;
            redirects += 1;
        };
        let status = response.status().as_u16();
        if !response.status().is_success() && status != 416 {
            log::warn!(
                target: "piik.app",
                "Watch media rejected: reason=http_status status={status} redirects={redirects}"
            );
            bail!("watch_media_unavailable");
        }
        if status == 416 {
            return Ok((response, redirects));
        }
        ensure!(
            response
                .headers()
                .get(reqwest::header::CONTENT_ENCODING)
                .is_none_or(|v| v == "identity"),
            "watch_media_encoding_unsupported"
        );
        Ok((response, redirects))
    }
    async fn window(&self, id: Uuid, offset: u64, length: Option<usize>) -> Result<ReadResult> {
        ensure!(length.map_or(offset == 0, |n| n > 0 && offset.checked_add(n as u64).is_some()), "invalid_watch_range");
        let resource = {
            let mut resources = self.resources.lock().await;
            maintain(&mut resources, Instant::now());
            resources
                .get(&id)
                .cloned()
                .ok_or_else(|| anyhow!("watch_resource_unavailable"))?
        };
        if let (Resource::File { url, vod_segment: true, .. }, Some(size)) = (&resource, length) {
            if size <= piik_core::byte_delivery::RANGE_BYTES {
                // Check the page context before joining work or serving a retained range.
                let cookie = if url.origin() == url::Url::parse(&self.context.url)?.origin() {
                    (self.context.cookies)(url.to_string()).await?
                } else { None };
                if cookie.is_none() {
                    return self.segment(id, resource, offset, size).await;
                }
                self.retire_segment(id).await;
                return self.fetch(id, resource, offset, length, Some(cookie), None).await;
            }
        }
        self.fetch(id, resource, offset, length, None, None).await
    }

    async fn fetch(&self, id: Uuid, resource: Resource, offset: u64, length: Option<usize>,
        first_cookie: Option<Option<String>>, mut reuse: Option<&mut segments::Reuse>) -> Result<ReadResult> {
        match resource {
            Resource::Memory { bytes, mime_type } => memory_read(&bytes, &mime_type, offset, length),
            Resource::Playlist {
                url,
                snapshot,
                reload,
            } => {
                ensure!(
                    !snapshot.as_ref().is_some_and(|s| s.live)
                        || length.is_none(),
                    "watch_live_hls_atomic_read_required"
                );
                let snapshot = match snapshot {
                    Some(snapshot) if !snapshot.live => snapshot,
                    previous => {
                        drop(previous);
                        self.playlist(id, &url, reload).await?
                    }
                };
                ensure!(
                    !snapshot.live || length.is_none(),
                    "watch_live_hls_atomic_read_required"
                );
                memory_read(&snapshot.bytes, "application/vnd.apple.mpegurl", offset, length)
            }
            Resource::File {
                url,
                size,
                retention,
                validator,
                vod_segment,
            } => {
                let length = length.ok_or_else(|| anyhow!("invalid_watch_range"))?;
                if let Some(size) = size {
                    if offset >= size {
                        return Ok(ReadResult {
                            media_type: Some("application/octet-stream".into()),
                            total_size: Some(size),
                            bytes: vec![],
                            eof: true,
                        });
                    }
                }
                let started = Instant::now();
                let (mut response, redirects) = self.response(&url, offset, Some(length), first_cookie).await?;
                let status = response.status().as_u16();
                if let Some(reuse) = reuse.as_deref_mut() {
                    *reuse = if redirects == 0 && status == 206 {
                        segments::policy(response.headers(), started, strong_etag(response.headers()).is_some())
                    } else {
                        segments::Reuse::Never
                    };
                    if matches!(reuse, segments::Reuse::Never) {
                        self.retire_segment(id).await;
                    }
                }
                let range = response
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok());
                if status == 416 {
                    let total = range
                        .and_then(|v| v.strip_prefix("bytes */"))
                        .and_then(|v| v.parse::<u64>().ok())
                        .ok_or_else(|| anyhow!("invalid_watch_range_response"))?;
                    ensure!(
                        offset >= total && size.is_none_or(|size| size == total),
                        "invalid_watch_range_response"
                    );
                    return Ok(ReadResult {
                        media_type: Some("application/octet-stream".into()),
                        total_size: Some(total),
                        bytes: vec![],
                        eof: true,
                    });
                }
                if !matches!(status, 200 | 206) {
                    log::warn!(
                        target: "piik.app",
                        "Watch media rejected: reason=unexpected_file_status status={status} redirects={redirects}"
                    );
                    bail!("watch_media_unavailable");
                }
                let (available, total) = if status == 206 {
                    let (start, end, total) =
                        parse_range(range.ok_or_else(|| anyhow!("invalid_watch_range_response"))?)?;
                    ensure!(
                        start == offset
                            && end - start + 1 <= length as u64
                            && size.is_none_or(|size| size == total),
                        "invalid_watch_range_response"
                    );
                    (end - start + 1, total)
                } else {
                    ensure!(
                        offset == 0,
                        "watch_media_range_unsupported"
                    );
                    let total = response
                        .content_length()
                        .ok_or_else(|| anyhow!("watch_media_size_unavailable"))?;
                    ensure!(size.is_none_or(|size| size == total), "watch_media_changed");
                    (total.min(length as u64), total)
                };
                let mime_type = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| v.len() <= 256)
                    .unwrap_or("application/octet-stream")
                    .to_owned();
                if status == 206 {
                    ensure!(
                        response.content_length().is_none_or(|v| v == available),
                        "invalid_watch_range_response"
                    );
                }
                let mut bytes = Vec::new();
                while bytes.len() < available as usize {
                    let chunk = response
                        .chunk()
                        .await
                        .map_err(reqwest::Error::without_url)?
                        .ok_or_else(|| anyhow!("watch_media_truncated"))?;
                    if status == 206 {
                        ensure!(
                            chunk.len() <= available as usize - bytes.len(),
                            "invalid_watch_range_response"
                        );
                    }
                    let count = chunk.len().min(available as usize - bytes.len());
                    bytes.extend_from_slice(&chunk[..count]);
                }
                if status == 206 {
                    ensure!(
                        response
                            .chunk()
                            .await
                            .map_err(reqwest::Error::without_url)?
                            .is_none(),
                        "invalid_watch_range_response"
                    );
                }
                ensure!(
                    available == length as u64 || offset + available == total,
                    "watch_media_truncated"
                );
                // Live HLS owns segment identity for its advertised window and grace period.
                if retention.grace.is_zero() {
                    let strong_tag = strong_etag(response.headers());
                    let validator = validator.get_or_init(|| {
                        strong_tag.map(|tag| {
                            let mut owner = response.url().clone();
                            owner.set_fragment(None);
                            (owner, tag.clone())
                        })
                    });
                    if let Some((owner, tag)) = validator {
                        let url_changed = owner[..url::Position::AfterQuery]
                            != response.url()[..url::Position::AfterQuery];
                        let etag_changed = strong_tag != Some(tag);
                        if url_changed || etag_changed {
                            if vod_segment {
                                self.retire_segment(id).await;
                            }
                            log::warn!(
                                target: "piik.app",
                                "Watch media rejected: reason=etag_mismatch status={status} redirects={redirects} url_changed={url_changed} etag_changed={etag_changed}"
                            );
                            bail!("watch_media_unavailable");
                        }
                    } else if let Some(reuse @ segments::Reuse::Fresh(_)) = reuse {
                        *reuse = segments::Reuse::Concurrent;
                    }
                }
                if !retention.grace.is_zero() {
                    if let Some(Resource::File { size, .. }) =
                        self.resources.lock().await.get_mut(&id)
                    {
                        ensure!(
                            size.is_none_or(|known| known == total),
                            "watch_media_changed"
                        );
                        *size = Some(total);
                    }
                }
                Ok(ReadResult {
                    media_type: Some(mime_type),
                    total_size: Some(total),
                    eof: offset + available == total,
                    bytes,
                })
            }
        }
    }
    async fn read_manifest(&self, url: &url::Url) -> Result<(url::Url, Vec<u8>)> {
        let (mut response, redirects) = self.response(url, 0, None, None).await?;
        if !response.status().is_success() {
            log::warn!(
                target: "piik.app",
                "Watch media rejected: reason=manifest_http_status status={} redirects={redirects}",
                response.status().as_u16()
            );
            bail!("watch_media_unavailable");
        }
        ensure!(
            self.context.format != Format::Dash || response.content_length().is_none_or(|size| size <= MAX_MPD as u64),
            "watch_manifest_limit"
        );
        let resolved_url = response.url().clone();
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await.map_err(request_failure)? {
            ensure!(
                self.context.format != Format::Dash || bytes.len() + chunk.len() <= MAX_MPD,
                "watch_manifest_limit"
            );
            bytes.try_reserve(chunk.len())?;
            bytes.extend_from_slice(&chunk);
        }
        Ok((resolved_url, bytes))
    }
    async fn playlist(&self, id: Uuid, url: &url::Url, reload: Arc<Mutex<()>>) -> Result<Arc<Snapshot>> {
        // Serialize only this manifest; other resources never wait on origin I/O.
        let _loading = reload.lock().await;
        let was_live = if let Some(Resource::Playlist {
            snapshot: Some(snapshot),
            ..
        }) = self.resources.lock().await.get(&id)
        {
            if !snapshot.live {
                return Ok(snapshot.clone());
            }
            true
        } else {
            false
        };
        let (resolved_url, bytes) = self.read_manifest(url).await?;
        let mut resources = self.resources.lock().await;
        maintain(&mut resources, Instant::now());
        // rewrite publishes its pending resources only after validation succeeds.
        let snapshot = Arc::new(rewrite(bytes, &resolved_url, &mut resources, was_live)?);
        for (child, grace) in &snapshot.children {
            if let Some(Resource::File { retention, .. }) = resources.get_mut(child) {
                retention.grace = retention.grace.max(*grace);
                retention.until = None;
            }
        }
        resources.insert(
            id,
            Resource::Playlist {
                url: url.clone(),
                snapshot: Some(snapshot.clone()),
                reload: reload.clone(),
            },
        );
        maintain(&mut resources, Instant::now());
        Ok(snapshot)
    }
}
impl Reader for OriginReader {
    fn read(
        &self,
        id: Uuid,
        offset: u64,
        length: Option<usize>,
    ) -> Pin<Box<dyn Future<Output = Result<ReadResult>> + Send + '_>> {
        Box::pin(self.source_operation(self.window(id, offset, length)))
    }
}
fn strong_etag(headers: &reqwest::header::HeaderMap) -> Option<&reqwest::header::HeaderValue> {
    headers.get(reqwest::header::ETAG).filter(|v| {
        matches!(v.as_bytes(), [b'"', opaque @ .., b'"'] if opaque.iter().all(|b| matches!(b, 0x21 | 0x23..=0x7e | 0x80..=0xff)))
    })
}

fn parse_range(value: &str) -> Result<(u64, u64, u64)> {
    let (span, total) = value
        .strip_prefix("bytes ")
        .and_then(|v| v.split_once('/'))
        .ok_or_else(|| anyhow!("invalid_watch_range_response"))?;
    let (start, end) = span
        .split_once('-')
        .ok_or_else(|| anyhow!("invalid_watch_range_response"))?;
    let (start, end, total) = (start.parse()?, end.parse()?, total.parse()?);
    ensure!(start <= end && end < total, "invalid_watch_range_response");
    Ok((start, end, total))
}

fn maintain(resources: &mut BTreeMap<Uuid, Resource>, now: Instant) {
    let referenced: BTreeSet<_> = resources
        .values()
        .filter_map(|r| match r {
            Resource::Playlist { snapshot, .. } => snapshot.as_ref(),
            _ => None,
        })
        .flat_map(|snapshot| snapshot.children.keys().copied())
        .collect();
    resources.retain(|id, resource| {
        if let Resource::File { retention, .. } = resource {
            if !retention.grace.is_zero() && !referenced.contains(id) {
                let until = retention.until.get_or_insert_with(|| {
                    now.checked_add(retention.grace)
                        .expect("validated manifest duration")
                });
                return now < *until;
            }
        }
        true
    });
}

fn low_latency_line(line: &str) -> bool {
    matches!(
        line.split([':', '\r', '\n']).next(),
        Some("#EXT-X-PART" | "#EXT-X-PART-INF" | "#EXT-X-SERVER-CONTROL"
            | "#EXT-X-PRELOAD-HINT" | "#EXT-X-RENDITION-REPORT")
    )
}

fn parse_hls(mut bytes: Vec<u8>, was_live: bool) -> Result<(m3u8_rs::Playlist, bool, Duration)> {
    use m3u8_rs::Playlist;
    let source = std::str::from_utf8(&bytes)?;
    // The room player reloads ordinary complete segments. Omit part resources and
    // delivery directives before the parser can attach them to a segment as unknown tags.
    let has_parts = source.lines().any(low_latency_line);
    let pending = has_parts && source.lines().rev()
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .any(|line| line.starts_with("#EXT-X-PART:"));
    if has_parts {
        let mut kept = 0;
        let mut start = 0;
        while start < bytes.len() {
            let remaining = &bytes[start..];
            let length = remaining.iter().position(|&byte| byte == b'\n')
                .map_or(remaining.len(), |n| n + 1);
            let end = start + length;
            if !low_latency_line(std::str::from_utf8(&bytes[start..end])?) {
                bytes.copy_within(start..end, kept);
                kept += length;
            }
            start = end;
        }
        bytes.truncate(kept);
    }
    let text = std::str::from_utf8(&bytes)?;
    let (rest, playlist) = m3u8_rs::parse_playlist(text.as_bytes())
        .map_err(|_| anyhow!("watch_invalid_manifest"))?;
    ensure!(
        rest.iter().all(u8::is_ascii_whitespace),
        "watch_invalid_manifest"
    );
    if has_parts {
        ensure!(
            matches!(&playlist, Playlist::MediaPlaylist(media) if !media.segments.is_empty()
                && media.segments.iter().all(|s| s.duration.is_finite() && s.duration > 0.)),
            "watch_manifest_extension_unsupported"
        );
    }
    // Unknown URI-bearing extensions cannot be passed through to the remote Browser.
    for line in text.lines().filter(|line| line.starts_with("#EXT")) {
        let tag = line.split(':').next().unwrap_or("");
        if line.contains("URI=") || (tag == "#EXT-X-DATERANGE" && line.contains("X-ASSET-LIST=")) {
            ensure!(
                matches!(
                    tag,
                    "#EXT-X-MEDIA"
                        | "#EXT-X-I-FRAME-STREAM-INF"
                        | "#EXT-X-KEY"
                        | "#EXT-X-SESSION-KEY"
                        | "#EXT-X-MAP"
                        | "#EXT-X-SESSION-DATA"
                ),
                "watch_manifest_extension_unsupported"
            );
        }
        ensure!(
            !matches!(tag, "#EXT-X-DEFINE" | "#EXT-X-SKIP"),
            "watch_manifest_extension_unsupported"
        );
    }
    let live = matches!(&playlist,Playlist::MediaPlaylist(media) if !media.end_list);
    let grace = if let Playlist::MediaPlaylist(media) = &playlist {
        if live || was_live {
            // A pending parent may have its own PDT. It enters the shared timeline
            // on the reload that publishes its full segment URI.
            ensure!(
                text.lines().rev()
                    .skip_while(|line| pending && (line.is_empty() || line.starts_with('#')))
                    .filter(|line| line.starts_with("#EXT-X-PROGRAM-DATE-TIME:"))
                    .count()
                    == media
                        .segments
                        .iter()
                        .filter(|s| s.program_date_time.is_some())
                        .count(),
                "watch_live_hls_timeline_unsupported"
            );
            let mut previous_anchor = None;
            for segment in &media.segments {
                ensure!(
                    segment.duration.is_finite() && segment.duration > 0.,
                    "watch_invalid_manifest"
                );
                if segment.discontinuity {
                    ensure!(
                        segment.program_date_time.is_some(),
                        "watch_live_hls_timeline_unsupported"
                    );
                }
                if let Some(pdt) = segment.program_date_time {
                    ensure!(
                        previous_anchor.is_none_or(|previous| pdt > previous),
                        "watch_live_hls_timeline_unsupported"
                    );
                    previous_anchor = Some(pdt);
                }
            }
            ensure!(previous_anchor.is_some(), "watch_live_hls_timeline_unsupported");
            let window: f64 = media.segments.iter().map(|s| f64::from(s.duration)).sum();
            let longest = media
                .segments
                .iter()
                .map(|s| f64::from(s.duration))
                .fold(0., f64::max);
            {
                let grace = Duration::try_from_secs_f64(window + longest)
                    .map_err(|_| anyhow!("watch_invalid_manifest"))?;
                ensure!(
                    Instant::now().checked_add(grace).is_some(),
                    "watch_invalid_manifest"
                );
                grace
            }
        } else {
            Duration::ZERO
        }
    } else {
        Duration::ZERO
    };
    Ok((playlist, live, grace))
}

fn rewrite(
    bytes: Vec<u8>,
    base: &url::Url,
    resources: &mut BTreeMap<Uuid, Resource>,
    was_live: bool,
) -> Result<Snapshot> {
    use m3u8_rs::{Playlist, SessionDataField};
    let (mut playlist, live, grace) = parse_hls(bytes, was_live)?;
    let mut children = BTreeMap::new();
    let mut pending = BTreeMap::new();
    let mut known: BTreeMap<String, Uuid> = resources
        .iter()
        .filter_map(|(id, r)| match r {
            Resource::Memory { .. } => None,
            Resource::File { url, .. } | Resource::Playlist { url, .. } => {
                Some((url.as_str().to_owned(), *id))
            }
        })
        .collect();
    // A URL may appear in several roles. Once a key, map, session datum or live
    // resource, it cannot become a reusable segment within this graph.
    enum Role { Playlist, Segment, Other }
    let mut exclude = BTreeSet::new();
    let mut admit = |uri: &mut String, role: Role| -> Result<()> {
        let segment = matches!(role, Role::Segment) && !live && !was_live;
        let url = base.join(uri)?;
        ensure!(super::valid_url(url.as_str()), "invalid_watch_url");
        let existing = known.get(url.as_str()).copied();
        let id = if let Some(id) = existing {
            id
        } else {
            let id = Uuid::new_v4();
            known.insert(url.as_str().to_owned(), id);
            pending.insert(
                id,
                if matches!(role, Role::Playlist) {
                    Resource::Playlist {
                        url,
                        snapshot: None,
                        reload: Arc::new(Mutex::new(())),
                    }
                } else {
                    let mut file = Resource::file(url, None);
                    if let Resource::File { vod_segment, .. } = &mut file { *vod_segment = segment; }
                    file
                },
            );
            id
        };
        if !segment { exclude.insert(id); }
        children.insert(id, grace);
        *uri = id.to_string();
        Ok(())
    };
    let key = |key: &mut m3u8_rs::Key,
               admit: &mut dyn FnMut(&mut String, Role) -> Result<()>|
     -> Result<()> {
        ensure!(
            matches!(
                key.method,
                m3u8_rs::KeyMethod::None | m3u8_rs::KeyMethod::AES128
            ) && key.keyformat.as_deref().is_none_or(|v| v == "identity"),
            "watch_media_encryption_unsupported"
        );
        if let Some(uri) = &mut key.uri {
            admit(uri, Role::Other)?;
        }
        Ok(())
    };
    match &mut playlist {
        Playlist::MasterPlaylist(master) => {
            safe_unknown(&master.unknown_tags)?;
            for variant in &mut master.variants {
                safe_attributes(variant.other_attributes.as_ref())?;
                admit(&mut variant.uri, Role::Playlist)?;
            }
            for alternative in &mut master.alternatives {
                safe_attributes(alternative.other_attributes.as_ref())?;
                if let Some(uri) = &mut alternative.uri {
                    admit(uri, Role::Playlist)?;
                }
            }
            for session in &mut master.session_key {
                key(&mut session.0, &mut admit)?;
            }
            for data in &mut master.session_data {
                safe_attributes(data.other_attributes.as_ref())?;
                if let SessionDataField::Uri(uri) = &mut data.field {
                    admit(uri, Role::Other)?;
                }
            }
        }
        Playlist::MediaPlaylist(media) => {
            safe_unknown(&media.unknown_tags)?;
            for segment in &mut media.segments {
                safe_unknown(&segment.unknown_tags)?;
                // A byte-range playlist may put many different segments in one file.
                let role = if segment.byte_range.is_none() { Role::Segment } else { Role::Other };
                admit(&mut segment.uri, role)?;
                if let Some(map) = &mut segment.map {
                    safe_attributes(Some(&map.other_attributes))?;
                    admit(&mut map.uri, Role::Other)?;
                }
                if let Some(encryption) = &mut segment.key {
                    key(encryption, &mut admit)?;
                }
            }
        }
    }
    let mut rewritten = vec![];
    playlist.write_to(&mut rewritten)?;
    resources.extend(pending);
    for id in exclude {
        if let Some(Resource::File { vod_segment, .. }) = resources.get_mut(&id) { *vod_segment = false; }
    }
    Ok(Snapshot {
        bytes: rewritten,
        live,
        children,
    })
}

fn safe_unknown(tags: &[m3u8_rs::ExtTag]) -> Result<()> {
    for tag in tags {
        ensure!(
            !tag.rest.as_ref().is_some_and(|v| v.contains("URI=")),
            "watch_manifest_extension_unsupported"
        );
    }
    Ok(())
}
fn safe_attributes(
    attributes: Option<&std::collections::HashMap<String, m3u8_rs::QuotedOrUnquoted>>,
) -> Result<()> {
    if let Some(attributes) = attributes {
        ensure!(
            !attributes.keys().any(|key| key.contains("URI")),
            "watch_manifest_extension_unsupported"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request, http::Response, routing::get, Router};
    async fn origin(request: Request) -> Response<Body> {
        let path = request.uri().path();
        if path == "/denied" {
            return Response::builder()
                .status(403)
                .header("content-encoding", "gzip")
                .body(Body::empty())
                .unwrap();
        }
        if path == "/long.m3u8" {
            let title = "a".repeat(1024 * 1024);
            return Response::builder().header("content-type", "application/vnd.apple.mpegurl")
                .body(Body::from(format!("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n#EXTINF:2,{title}\nsegment.ts\n"))).unwrap();
        }
        if path == "/master.m3u8" {
            return Response::builder()
                .header("content-type", "application/vnd.apple.mpegurl")
                .body(Body::from(
                    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvod.m3u8\n",
                ))
                .unwrap();
        }
        if path == "/replace.m3u8" {
            return Response::builder().body(Body::from(
                "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nreplace\n#EXT-X-ENDLIST\n"
            )).unwrap();
        }
        if path == "/vod.m3u8" {
            return Response::builder().body(Body::from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST\n")).unwrap();
        }
        if path == "/slow" {
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        }
        let size = if path == "/big" {
            200 * 1024 * 1024u64
        } else {
            if path == "/key.bin" {
                16
            } else {
                128
            }
        };
        let (start, requested_end) = request
            .headers()
            .get("range")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("bytes="))
            .and_then(|v| v.split_once('-'))
            .map(|(a, b)| (a.parse::<u64>().unwrap(), b.parse::<u64>().unwrap()))
            .unwrap_or((0, size - 1));
        if start >= size {
            return Response::builder()
                .status(416)
                .header("content-range", format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap();
        }
        let end = requested_end.min(size - 1);
        let bytes = (start..=end).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        let mut response = Response::builder()
            .status(if path == "/ignore" { 200 } else { 206 })
            .header(
                "content-type",
                if path == "/segment.ts" {
                    "video/mp2t"
                } else {
                    "video/mp4"
                },
            );
        if path != "/ignore" {
            if path == "/redirect-version" {
                let target = if start < 2 {
                    "/object?a#one"
                } else {
                    "/object?b#two"
                };
                return Response::builder()
                    .status(307)
                    .header("location", target)
                    .body(Body::empty())
                    .unwrap();
            }
            if path == "/object" {
                let byte = if request.uri().query() == Some("a") {
                    1
                } else {
                    2
                };
                return response
                    .header("etag", r#""same""#)
                    .header("content-range", format!("bytes {start}-{end}/{size}"))
                    .body(Body::from(vec![byte; bytes.len()]))
                    .unwrap();
            }
            if matches!(path, "/weak" | "/absent") {
                assert!(request.headers().get("if-match").is_none());
                if start > 0 {
                    response = response.header("etag", format!(r#""{start}""#));
                } else if path == "/weak" {
                    response = response.header("etag", r#"W/"weak""#);
                }
            }
            if path == "/replace" {
                assert!(request.headers().get("if-match").is_none());
                let tag = if start < 2 { r#""a""# } else { r#""b""# };
                return response
                    .header("etag", tag)
                    .header("content-range", format!("bytes {start}-{end}/{size}"))
                    .body(Body::from(vec![if start < 2 { 1 } else { 2 }; bytes.len()]))
                    .unwrap();
            }
            response = response.header(
                "content-range",
                format!(
                    "bytes {}-{end}/{size}",
                    if path == "/wrong" { start + 1 } else { start }
                ),
            );
        }
        if path == "/short" {
            return response
                .body(Body::from(bytes[..bytes.len().saturating_sub(1)].to_vec()))
                .unwrap();
        }
        response.body(Body::from(bytes)).unwrap()
    }
    async fn fixture() -> (String, tokio::task::JoinHandle<()>) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, Router::new().route("/{*path}", get(origin)))
                .await
                .unwrap();
        });
        (url, task)
    }
    fn context(
        url: String,
        format: Format,
        size: Option<u64>,
    ) -> (MediaContext, watch::Sender<bool>, watch::Receiver<bool>) {
        let (page, retired) = watch::channel(false);
        let (_, stop) = watch::channel(false);
        (
            MediaContext {
                url,
                request: None,
                format,
                size,
                retired,
                cookies: Arc::new(|_| Box::pin(async { Ok(None) })),
            },
            page,
            stop,
        )
    }

    #[tokio::test]
    async fn environment_proxy_redirect_detaches_source_cookie_and_dials_loopback_directly() -> Result<()> {
        use std::process::Command;

        if let Ok(proxy) = std::env::var("PIIK_TEST_PROXY_CHILD") {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let (mut context, _page, _) =
                context("http://media.invalid/etc".into(), Format::File, Some(4));
            let (_stop, stopped) = watch::channel(false);
            context.cookies = Arc::new(|_| Box::pin(async { Ok(Some("fixture=synthetic".into())) }));
            let reader = OriginReader::new(context, stopped)?;
            let result = tokio::time::timeout(Duration::from_secs(3), reader.read_metadata(0, 4)).await??;
            assert_eq!(result.bytes, b"test");
            assert!(reader.direct_client.get().is_some());
            assert!(reader.external_client.get().is_some());
            assert_eq!(std::env::var("HTTP_PROXY")?, proxy);
            return Ok(());
        }

        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let location = format!("http://{}/binary", origin.local_addr()?);
        let origin_task = tokio::spawn(async move {
            axum::serve(origin, Router::new().route("/binary", get(|request: Request| async move {
                assert!(request.headers().get("cookie").is_none());
                assert_eq!(request.headers()["range"], "bytes=0-3");
                Response::builder().status(206).header("content-range", "bytes 0-3/4").body(Body::from("test")).unwrap()
            }))).await
        });

        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let proxy_addr = format!("http://{}", proxy.local_addr()?);
        let proxy_task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};

            let (mut socket, _) = proxy.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await?);
                ensure!(request.len() < 4096);
            }
            let request = String::from_utf8(request)?;
            assert!(request.starts_with("GET http://media.invalid/etc HTTP/1.1\r\n"));
            assert!(request.contains("cookie: fixture=synthetic\r\n"));
            socket.write_all(format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ).as_bytes()).await?;
            Result::<()>::Ok(())
        });
        let mut command = Command::new(std::env::current_exe()?);
        for key in ["http_proxy", "https_proxy", "all_proxy", "no_proxy",
                    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "REQUEST_METHOD"] {
            command.env_remove(key);
        }
        command.arg("environment_proxy_redirect_detaches_source_cookie_and_dials_loopback_directly")
            .arg("--nocapture")
            .env("HTTP_PROXY", &proxy_addr)
            .env("PIIK_TEST_PROXY_CHILD", &proxy_addr);
        let output = tokio::task::spawn_blocking(move || command.output()).await??;
        origin_task.abort();
        assert!(output.status.success(), "proxy child failed: {}{}",
            String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        tokio::time::timeout(Duration::from_secs(1), proxy_task).await???;
        Ok(())
    }

    #[derive(Default)]
    struct LiveOrigin {
        segment_reads: std::sync::atomic::AtomicUsize,
        cacheable: std::sync::atomic::AtomicBool,
        no_store: std::sync::atomic::AtomicBool,
        changed: std::sync::atomic::AtomicBool,
        hold_body: std::sync::atomic::AtomicBool,
        file_size: std::sync::atomic::AtomicU64,
        sequence: std::sync::atomic::AtomicUsize,
        ended: std::sync::atomic::AtomicBool,
        status: std::sync::atomic::AtomicU16,
        reads: std::sync::atomic::AtomicUsize,
        slow_manifest: std::sync::atomic::AtomicBool,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }
    async fn live_fixture() -> (String, Arc<LiveOrigin>, tokio::task::JoinHandle<()>) {
        use std::sync::atomic::Ordering::SeqCst;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(LiveOrigin::default());
        let observed = state.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener,Router::new().route("/{*path}",get(move |request:Request| {
                let state=observed.clone();async move {
                    let path=request.uri().path();
                    if path.ends_with(".m3u8") {
                        state.reads.fetch_add(1,SeqCst);
                        if path=="/live.m3u8" && state.slow_manifest.load(SeqCst) {
                            state.entered.notify_one();state.release.notified().await;
                        }
                        let status=state.status.load(SeqCst);
                        if status!=0 {return Response::builder().status(status).body(Body::empty()).unwrap();}
                        let sequence=if path=="/other.m3u8" {0} else {state.sequence.load(SeqCst)};
                        let tail=if state.ended.load(SeqCst) {"#EXT-X-ENDLIST\n"} else {""};
                        return Response::builder().header("content-type","application/vnd.apple.mpegurl").body(Body::from(format!(
                            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:{sequence}\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:{:02}Z\n#EXTINF:2,\ns{sequence}.ts\n#EXTINF:2,\ns{}.ts\n{tail}",sequence*2,sequence+1))).unwrap();
                    }
                    state.segment_reads.fetch_add(1,SeqCst);
                    if path=="/s0.ts" && state.slow_manifest.load(SeqCst) {
                        state.entered.notify_one();state.release.notified().await;
                    }
                    let size=state.file_size.load(SeqCst);
                    if size>0 {
                        let range=request.headers().get("range").unwrap().to_str().unwrap().strip_prefix("bytes=").unwrap();
                        let (start,end)=range.split_once('-').unwrap();let start=start.parse::<u64>().unwrap();let end=end.parse::<u64>().unwrap().min(size-1);
                        let mut response = Response::builder().status(206);
                        if state.cacheable.load(SeqCst) {
                            let policy = if state.no_store.load(SeqCst) { "no-store" } else { "max-age=60" };
                            response = response.header("cache-control", policy)
                                .header("etag", if state.changed.load(SeqCst) { "\"new\"" } else { "\"old\"" });
                        }
                        let data = vec![1u8; (end-start+1) as usize];
                        let body = if state.hold_body.swap(false, SeqCst) {
                            Body::from_stream(futures_util::stream::once(async move {
                                state.entered.notify_one();
                                state.release.notified().await;
                                Ok::<_, std::io::Error>(data)
                            }))
                        } else { Body::from(data) };
                        return response.header("content-type","video/mp2t").header("content-range",format!("bytes {start}-{end}/{size}"))
                            .body(body).unwrap();
                    }
                    origin(request).await
                }
            }))).await.unwrap();
        });
        (base, state, server)
    }
    #[tokio::test]
    async fn concurrent_watch_segment_requests() {
        use std::sync::atomic::Ordering::SeqCst;
        let (base, state, server) = live_fixture().await;
        state.ended.store(true, SeqCst);
        let (ctx, _page, _) = context(format!("{base}/live.m3u8"), Format::Hls, None);
        let (stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx.clone(), stopped).await.unwrap();
        let segment = segment_ids(&reader.read(reader.root, 0, None).await.unwrap().bytes)[0];
        let range = || reader.read(segment, 0, Some(32));
        let check = |reply: ReadResult| assert_eq!(reply.bytes, (0..32).collect::<Vec<_>>());

        // With no freshness information, only requests already in flight can join.
        check(range().await.unwrap());
        check(range().await.unwrap());
        assert_eq!(state.segment_reads.swap(0, SeqCst), 2);
        state.slow_manifest.store(true, SeqCst);
        let first = tokio::spawn({
            let reader = reader.clone();
            async move { reader.read(segment, 0, Some(32)).await }
        });
        tokio::time::timeout(Duration::from_secs(3), state.entered.notified()).await.unwrap();
        let mut second = range();
        assert!(futures_util::poll!(&mut second).is_pending());
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        state.slow_manifest.store(false, SeqCst);
        state.release.notify_one();
        check(tokio::time::timeout(Duration::from_secs(3), second).await.unwrap().unwrap());
        assert_eq!(state.segment_reads.swap(0, SeqCst), 1);

        // A dropped last caller owns no background fetch. Poll the new read
        // before releasing the old HTTP handler; it must open a new request.
        state.slow_manifest.store(true, SeqCst);
        let mut last = range();
        tokio::select! {
            _ = state.entered.notified() => {},
            _ = &mut last => panic!("origin was not held"),
            _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("no request"),
        }
        drop(last);
        state.slow_manifest.store(false, SeqCst);
        check(tokio::time::timeout(Duration::from_secs(3), range()).await.unwrap().unwrap());
        state.release.notify_one();
        assert_eq!(state.segment_reads.swap(0, SeqCst), 2);

        // A cacheable reply cannot cross a source replacement, even at the same URL.
        state.cacheable.store(true, SeqCst);
        state.file_size.store(128, SeqCst);
        // Start a new lease so the first accepted reply establishes a strong validator.
        stop.send_replace(true);
        assert!(range().await.is_err());
        let (stop, stopped) = watch::channel(false);
        let fresh = OriginReader::prepare(ctx.clone(), stopped).await.unwrap();
        let id = segment_ids(&fresh.read(fresh.root, 0, None).await.unwrap().bytes)[0];
        let read = |offset| fresh.read(id, offset, Some(32));
        let (first, second) = tokio::join!(read(0), read(0));
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(read(0).await.unwrap().bytes.len(), 32);
        assert_eq!(state.segment_reads.load(SeqCst), 1);
        assert_eq!(read(32).await.unwrap().bytes.len(), 32);
        assert_eq!(state.segment_reads.load(SeqCst), 2);
        state.changed.store(true, SeqCst);
        assert!(read(64).await.is_err());
        assert!(read(0).await.is_err());
        assert_eq!(state.segment_reads.load(SeqCst), 4);
        state.changed.store(false, SeqCst);
        assert!(read(0).await.is_ok());
        stop.send_replace(true);
        assert!(read(0).await.is_err());
        let (_next, stopped) = watch::channel(false);
        let next = OriginReader::prepare(ctx, stopped).await.unwrap();
        let id = segment_ids(&next.read(next.root, 0, None).await.unwrap().bytes)[0];
        assert!(next.read(id, 0, Some(32)).await.is_ok());
        assert_eq!(state.segment_reads.load(SeqCst), 6);
        state.no_store.store(true, SeqCst);
        let read = || next.read(id, 32, Some(32));
        let (one, two) = tokio::join!(read(), read());
        assert_eq!(one.unwrap(), two.unwrap());
        assert!(read().await.is_ok());
        assert_eq!(state.segment_reads.load(SeqCst), 9);
        let cache = Arc::downgrade(&next.segments);
        drop(next);
        assert!(cache.upgrade().is_none());
        server.abort();
    }

    #[tokio::test]
    async fn private_responses_and_changed_segments_release_other_readers() {
        use std::sync::atomic::Ordering::SeqCst;
        let (base, state, server) = live_fixture().await;
        state.ended.store(true, SeqCst);
        state.cacheable.store(true, SeqCst);
        state.file_size.store(128, SeqCst);
        let (ctx, _page, _) = context(format!("{base}/live.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let ids = segment_ids(&reader.read(reader.root, 0, None).await.unwrap().bytes);
        let timeout = Duration::from_secs(3);

        // An older range cannot re-populate the cache after a different
        // range reported an incompatible version of this segment.
        let read = |offset| reader.read(ids[0], offset, Some(32));
        read(0).await.unwrap();
        state.hold_body.store(true, SeqCst);
        let first = tokio::spawn({
            let reader = reader.clone();
            let id = ids[0];
            async move { reader.read(id, 32, Some(32)).await }
        });
        tokio::time::timeout(timeout, state.entered.notified()).await.unwrap();
        state.changed.store(true, SeqCst);
        assert!(read(64).await.is_err());
        state.release.notify_one();
        tokio::time::timeout(timeout, first).await.unwrap().unwrap().unwrap();
        assert!(read(32).await.is_err());
        assert_eq!(state.segment_reads.swap(0, SeqCst), 4);

        // The second caller must not wait for the first no-store body.
        state.no_store.store(true, SeqCst);
        state.hold_body.store(true, SeqCst);
        let first = tokio::spawn({
            let reader = reader.clone();
            let id = ids[1];
            async move { reader.read(id, 0, Some(32)).await }
        });
        tokio::time::timeout(timeout, state.entered.notified()).await.unwrap();
        let second = reader.read(ids[1], 0, Some(32));
        tokio::time::timeout(timeout, second).await.unwrap().unwrap();
        assert_eq!(state.segment_reads.load(SeqCst), 2);
        state.release.notify_one();
        tokio::time::timeout(timeout, first).await.unwrap().unwrap().unwrap();
        server.abort();
    }

    #[test]
    fn only_ended_media_segments_have_a_reuse_lease() {
        let base = url::Url::parse("https://media.test/vod.m3u8").unwrap();
        let mut graph = BTreeMap::new();
        let playlist = b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n#EXTINF:2,\ns.ts\n#EXT-X-ENDLIST\n";
        let snapshot = rewrite(playlist.to_vec(), &base, &mut graph, false).unwrap();
        let segment = segment_ids(&snapshot.bytes)[0];
        assert!(matches!(graph[&segment], Resource::File { vod_segment: true, .. }));
        rewrite(playlist.to_vec(), &base, &mut graph, true).unwrap();
        assert!(matches!(graph[&segment], Resource::File { vod_segment: false, .. }));

        // Sharing a URL with a key or initialization map disqualifies a segment.
        let mixed = b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI=\"secret\"\n#EXT-X-MAP:URI=\"init\"\n#EXTINF:2,\nsecret\n#EXTINF:2,\ninit\n#EXT-X-ENDLIST\n";
        let snapshot = rewrite(mixed.to_vec(), &base, &mut graph, false).unwrap();
        for id in segment_ids(&snapshot.bytes) {
            assert!(matches!(graph[&id], Resource::File { vod_segment: false, .. }));
        }
    }

    fn segment_ids(bytes: &[u8]) -> Vec<Uuid> {
        String::from_utf8_lossy(bytes)
            .lines()
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(|line| Uuid::parse_str(line).unwrap())
            .collect()
    }
    #[tokio::test]
    async fn live_refresh_is_atomic_bounded_shared_and_freezes_at_endlist() {
        use std::sync::atomic::Ordering::SeqCst;
        let (base, state, server) = live_fixture().await;
        let (ctx, _page, _) = context(format!("{base}/live.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let first = reader.read(reader.root, 0, None).await.unwrap();
        assert!(first.eof);
        assert_eq!(first.total_size, Some(first.bytes.len() as u64));
        let old = segment_ids(&first.bytes);
        assert_eq!(
            reader
                .read(reader.root, 0, Some(1))
                .await
                .unwrap_err()
                .to_string(),
            "watch_live_hls_atomic_read_required"
        );
        let sibling = Uuid::new_v4();
        reader.resources.lock().await.insert(
            sibling,
            Resource::Playlist {
                url: url::Url::parse(&format!("{base}/other.m3u8")).unwrap(),
                snapshot: None,
                reload: Arc::new(Mutex::new(())),
            },
        );
        let other = reader.read(sibling, 0, None).await.unwrap();
        assert_eq!(segment_ids(&other.bytes), old);
        state.sequence.store(1, SeqCst);
        let next = reader.read(reader.root, 0, None).await.unwrap();
        let current = segment_ids(&next.bytes);
        assert_eq!(old[1], current[0]);
        assert_ne!(first.bytes, next.bytes);
        assert!(!reader.read(old[0], 0, Some(32)).await.unwrap().bytes.is_empty());
        // Another rendition's current window keeps the same exact resource alive.
        maintain(
            &mut *reader.resources.lock().await,
            Instant::now() + Duration::from_secs(60),
        );
        assert!(reader.resources.lock().await.contains_key(&old[0]));
        reader.resources.lock().await.remove(&sibling);
        {
            let mut graph = reader.resources.lock().await;
            maintain(&mut graph, Instant::now());
            let Resource::File { retention, .. } = &graph[&old[0]] else {
                panic!()
            };
            assert_eq!(retention.grace, Duration::from_secs(6));
            maintain(&mut graph, Instant::now() + Duration::from_secs(7));
        }
        assert_eq!(
            reader.read(old[0], 0, Some(1)).await.unwrap_err().to_string(),
            "watch_resource_unavailable"
        );
        for sequence in 2..30 {
            state.sequence.store(sequence, SeqCst);
            let read = reader.read(reader.root, 0, None).await.unwrap();
            assert!(read.eof);
            maintain(
                &mut *reader.resources.lock().await,
                Instant::now() + Duration::from_secs(60),
            );
            assert!(reader.resources.lock().await.len() <= 3);
        }
        state.ended.store(true, SeqCst);
        let final_bytes = reader.read(reader.root, 0, None).await.unwrap().bytes;
        let fetched = state.reads.load(SeqCst);
        state.sequence.store(100, SeqCst);
        assert_eq!(
            reader.read(reader.root, 0, None).await.unwrap().bytes,
            final_bytes
        );
        assert_eq!(state.reads.load(SeqCst), fetched);
        server.abort();
    }
    #[tokio::test]
    async fn live_origin_failure_is_visible_and_reload_never_blocks_segments_or_retirement() {
        use std::sync::atomic::Ordering::SeqCst;
        let (base, state, server) = live_fixture().await;
        let (ctx, page, _) = context(format!("{base}/live.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let old = segment_ids(&reader.read(reader.root, 0, None).await.unwrap().bytes);
        for code in [404, 410] {
            state.status.store(code, SeqCst);
            assert!(reader.read(reader.root, 0, None).await.is_err());
            assert!(reader.resources.lock().await.contains_key(&old[0]));
        }
        state.status.store(0, SeqCst);
        reader.read(old[1], 0, Some(32)).await.unwrap();
        state.file_size.store(129, SeqCst);
        assert!(
            reader.read(old[1], 0, Some(32)).await.is_err(),
            "a growing file cannot change total size under one admitted resource"
        );
        state.file_size.store(0, SeqCst);
        state.slow_manifest.store(true, SeqCst);
        let reading = reader.clone();
        let reload = tokio::spawn(async move { reading.read(reading.root, 0, None).await });
        state.entered.notified().await;
        // Unrelated segment I/O proceeds while the manifest is held at the origin.
        tokio::time::timeout(Duration::from_secs(1), reader.read(old[1], 0, Some(32)))
            .await
            .unwrap()
            .unwrap();
        page.send_replace(true);
        assert_eq!(
            reload.await.unwrap().unwrap_err().to_string(),
            "watch_source_retired"
        );
        server.abort();
    }
    #[tokio::test]
    async fn admitted_segment_read_survives_graph_expiry() {
        use std::sync::atomic::Ordering::SeqCst;
        let (base, state, server) = live_fixture().await;
        let (ctx, _page, _) = context(format!("{base}/live.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let old = segment_ids(&reader.read(reader.root, 0, None).await.unwrap().bytes)[0];
        state.slow_manifest.store(true, SeqCst);
        let reading = reader.clone();
        let segment = tokio::spawn(async move { reading.read(old, 0, Some(32)).await });
        state.entered.notified().await;
        state.slow_manifest.store(false, SeqCst);
        state.sequence.store(2, SeqCst);
        reader.read(reader.root, 0, None).await.unwrap();
        maintain(
            &mut *reader.resources.lock().await,
            Instant::now() + Duration::from_secs(60),
        );
        assert!(!reader.resources.lock().await.contains_key(&old));
        state.release.notify_one();
        assert_eq!(
            segment.await.unwrap().unwrap().bytes,
            (0..32).collect::<Vec<_>>()
        );
        server.abort();
    }
    #[tokio::test]
    async fn metadata_http_failure_is_distinct_from_an_ignored_successful_range() {
        let (base, server) = fixture().await;
        let (_stop, stopped) = watch::channel(false);
        for (path, error) in [
            ("denied", "watch_media_unavailable"),
            ("ignore", "watch_media_range_unsupported"),
        ] {
            let (ctx, _page, _) = context(format!("{base}/{path}"), Format::File, Some(128));
            assert_eq!(
                OriginReader::new(ctx, stopped.clone()).unwrap().read_metadata(10, 16)
                    .await
                    .unwrap_err()
                    .to_string(),
                error
            );
        }
        server.abort();
    }
    #[tokio::test]
    async fn failed_metadata_http_does_not_disclose_a_source_grant() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        // A bound, non-listening socket reserves the port and refuses connections.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let url = format!(
            "http://{}/media?grant=private",
            socket.local_addr().unwrap()
        );
        let (ctx, _page, _) = context(url.clone(), Format::File, Some(1000));
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::new(ctx, stopped).unwrap();
        let error = reader.read_metadata(0, 16)
            .await
            .unwrap_err();
        drop(socket);
        assert_eq!(error.to_string(), "watch_media_unavailable");
        assert!(error.downcast_ref::<reqwest::Error>().unwrap().is_connect());
        assert!(!format!("{error:?}").contains(&url));
        assert!(!format!("{error:?}").contains("grant=private"));
    }
    #[tokio::test]
    async fn progressing_http_range_has_no_independent_total_deadline() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/progress", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new().route("/progress", get(|| async {
                let body = futures_util::stream::unfold(0u8, |index| async move {
                    if index == 3 { return None; }
                    if index > 0 { tokio::time::sleep(Duration::from_secs(8)).await; }
                    Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![index])), index + 1))
                });
                Response::builder().status(206).header("content-range", "bytes 0-2/3")
                    .header("content-length", 3).body(Body::from_stream(body)).unwrap()
            }))).await.unwrap();
        });
        let (context, _page, _) = context(url, Format::File, Some(3));
        let (_stop, stopped) = watch::channel(false);
        let started = Instant::now();
        let result = tokio::time::timeout(Duration::from_secs(19),
            OriginReader::new(context, stopped).unwrap().read_metadata(0, 3)).await;
        server.abort(); let _ = server.await;
        println!("progressing HTTP range completed after {:?}", started.elapsed());
        assert_eq!(result.unwrap().unwrap().bytes, vec![0, 1, 2]);
    }

    #[tokio::test]
    async fn request_failures_retain_timeout_and_redirect_causes_without_source_urls() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new()
                    .route(
                        "/slow",
                        get(|| async { std::future::pending::<String>().await }),
                    )
                    .route(
                        "/redirect",
                        get(|| async {
                            Response::builder()
                                .status(302)
                                .header("location", "/redirect?grant=private")
                                .body(Body::empty())
                                .unwrap()
                        }),
                    ),
            )
            .await
            .unwrap();
        });
        for (path, code) in [
            ("slow", "watch_media_timeout"),
            ("redirect", "watch_media_unavailable"),
        ] {
            let url = format!("{base}/{path}?grant=private");
            let error = reqwest::Client::builder()
                .no_proxy()
                .timeout(std::time::Duration::from_millis(50))
                .redirect(reqwest::redirect::Policy::limited(1))
                .build()
                .unwrap()
                .get(&url)
                .send()
                .await
                .unwrap_err();
            let expected_timeout = error.is_timeout();
            let expected_redirect = error.is_redirect();
            let failure = request_failure(error);
            assert_eq!(failure.to_string(), code);
            let source = failure.downcast_ref::<reqwest::Error>().unwrap();
            assert_eq!(source.is_timeout(), expected_timeout);
            assert_eq!(source.is_redirect(), expected_redirect);
            assert!(source.url().is_none());
            assert!(!format!("{failure:?}").contains("grant=private"));
            if path == "slow" {
                assert!(source.is_timeout());
            } else {
                assert!(source.is_redirect());
            }
        }
        server.abort();
    }
    #[tokio::test]
    async fn metadata_reads_the_selected_origin_at_a_nonzero_range_without_registration() {
        let (base, server) = fixture().await;
        let (ctx, _page, _) = context(format!("{base}/big"), Format::File, Some(200 * 1024 * 1024));
        let (_stop, stopped) = watch::channel(false);
        let result = OriginReader::new(ctx, stopped).unwrap().read_metadata(65536, 65537)
            .await
            .unwrap();
        assert_eq!(result.total_size, Some(200 * 1024 * 1024));
        assert_eq!(result.bytes.len(), 65537);
        assert!(result
            .bytes
            .iter()
            .enumerate()
            .all(|(i, b)| *b == ((65536 + i) % 251) as u8));
        server.abort();
    }
    #[tokio::test]
    async fn selected_file_rejects_replacement() {
        let (base, server) = fixture().await;
        let (ctx, _page, _) = context(format!("{base}/./replace#local"), Format::File, Some(128));
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        assert_eq!(reader.read(reader.root, 0, Some(2)).await.unwrap().bytes, [1, 1]);
        assert_eq!(
            reader
                .read(reader.root, 2, Some(2))
                .await
                .err()
                .unwrap()
                .to_string(),
            "watch_media_unavailable"
        );
        server.abort();
    }

    #[tokio::test]
    async fn complete_live_playlist_read_preserves_the_rewritten_tail() {
        let (base, server) = fixture().await;
        let (ctx, _page, _) = context(format!("{base}/long.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let snapshot = reader.read(reader.root, 0, None).await.unwrap();
        assert!(snapshot.eof && snapshot.bytes.len() > 1024 * 1024);
        assert_eq!(snapshot.total_size, Some(snapshot.bytes.len() as u64));
        let children = segment_ids(&snapshot.bytes);
        assert_eq!(children.len(), 1);
        assert!(reader.read(children[0], 0, None).await.is_err());
        assert_eq!(reader.read(children[0], 0, Some(1)).await.unwrap().bytes.len(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn static_playlist_child_rejects_replacement_between_ranges() {
        let (base, server) = fixture().await;
        let (ctx, _page, _) = context(format!("{base}/replace.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let manifest = reader.read(reader.root, 0, Some(65536)).await.unwrap();
        let child = segment_ids(&manifest.bytes)[0];
        assert_eq!(reader.read(child, 0, Some(2)).await.unwrap().bytes, [1, 1]);
        assert_eq!(
            reader.read(child, 2, Some(2)).await.unwrap_err().to_string(),
            "watch_media_unavailable"
        );
        server.abort();
    }
    #[tokio::test]
    async fn selected_file_scopes_validator_to_final_url_and_first_accepted_read() {
        let (base, server) = fixture().await;
        for path in ["redirect-version", "weak", "absent"] {
            let (ctx, _page, _) = context(format!("{base}/{path}"), Format::File, Some(128));
            let (_stop, stopped) = watch::channel(false);
            let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
            let read = reader.read(reader.root, 2, Some(2)).await;
            if path == "redirect-version" {
                assert_eq!(read.err().unwrap().to_string(), "watch_media_unavailable");
            } else {
                assert_eq!(read.unwrap().bytes, [2, 3]);
            }
        }
        server.abort();
    }
    #[tokio::test]
    async fn file_ranges_validate_real_http_and_source_cancellation() {
        let (base, server) = fixture().await;
        let (ctx, page, _) = context(format!("{base}/big"), Format::File, Some(200 * 1024 * 1024));
        let (stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let offset = 200 * 1024 * 1024 - 65537;
        let data = reader.read(reader.root, offset, Some(65538)).await.unwrap();
        assert_eq!(data.bytes.len(), 65537);
        assert_eq!(data.total_size, Some(200 * 1024 * 1024));
        assert!(data.eof);
        assert!(data
            .bytes
            .iter()
            .enumerate()
            .all(|(i, b)| *b == ((offset + i as u64) % 251) as u8));
        let eof = reader
            .read(reader.root, 200 * 1024 * 1024, Some(65536))
            .await
            .unwrap();
        assert!(eof.eof && eof.bytes.is_empty());
        for path in ["ignore", "wrong", "short"] {
            let id = Uuid::new_v4();
            reader.resources.lock().await.insert(
                id,
                Resource::file(url::Url::parse(&format!("{base}/{path}")).unwrap(), None),
            );
            assert!(reader.read(id, 10, Some(64)).await.is_err(), "{path}");
        }
        let id = Uuid::new_v4();
        reader.resources.lock().await.insert(
            id,
            Resource::file(url::Url::parse(&format!("{base}/slow")).unwrap(), None),
        );
        let work = reader.read(id, 0, Some(64));
        let cancel = async {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            page.send_replace(true);
        };
        let (result, _) = tokio::join!(work, cancel);
        assert_eq!(result.unwrap_err().to_string(), "watch_source_retired");
        drop(stop);
        server.abort();
    }
    #[tokio::test]
    async fn vod_graph_rewrites_master_keys_maps_and_segments_to_admitted_ids() {
        let (base, server) = fixture().await;
        let (ctx, _page, _) = context(format!("{base}/master.m3u8"), Format::Hls, None);
        let (_stop, stopped) = watch::channel(false);
        let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
        let root = reader.read(reader.root, 0, Some(65536)).await.unwrap();
        let master = String::from_utf8(root.bytes).unwrap();
        assert!(!master.contains("vod.m3u8") && !master.contains(&base));
        let child = Uuid::parse_str(
            master
                .lines()
                .find(|l| !l.starts_with('#') && !l.is_empty())
                .unwrap(),
        )
        .unwrap();
        let media = reader.read(child, 0, Some(65536)).await.unwrap();
        let media = String::from_utf8(media.bytes).unwrap();
        assert!(
            !media.contains("key.bin")
                && !media.contains("init.mp4")
                && !media.contains("segment.ts")
        );
        let segment = Uuid::parse_str(
            media
                .lines()
                .find(|l| !l.starts_with('#') && !l.is_empty())
                .unwrap(),
        )
        .unwrap();
        let bytes = reader.read(segment, 10, Some(64)).await.unwrap();
        assert_eq!(bytes.bytes, (10..74).collect::<Vec<_>>());
        let ids = media
            .split("URI=\"")
            .skip(1)
            .map(|s| Uuid::parse_str(s.split('"').next().unwrap()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids.len(), 2);
        for id in ids {
            assert!(!reader.read(id, 0, Some(64)).await.unwrap().bytes.is_empty());
        }
        assert!(reader.read(Uuid::new_v4(), 0, Some(64)).await.is_err());
        server.abort();
    }
    #[tokio::test]
    async fn observed_context_follows_same_origin_and_never_crosses_an_origin_boundary() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let foreign = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let foreign_url = format!("http://{}", foreign.local_addr().unwrap());
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = seen.clone();
        let foreign_task = tokio::spawn(async move {
            axum::serve(
                foreign,
                Router::new().route(
                    "/file",
                    get(move |request: Request| {
                        let seen = observed.clone();
                        async move {
                            assert!(request.headers().get("referer").is_none());
                            assert!(request.headers().get("user-agent").is_none());
                            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            origin(request).await
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let source = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source_url = format!("http://{}", source.local_addr().unwrap());
        let target = foreign_url.clone();
        let source_task = tokio::spawn(async move {
            axum::serve(
                source,
                Router::new().route(
                    "/{*path}",
                    get(move |request: Request| {
                        let target = target.clone();
                        async move {
                            assert_eq!(
                                request.headers().get("referer").unwrap(),
                                "https://page.test/"
                            );
                            assert_eq!(
                                request.headers().get("user-agent").unwrap(),
                                "Owned browser"
                            );
                            assert_eq!(request.headers().get("range").unwrap(), "bytes=0-15");
                            if request.uri().path() == "/file" {
                                assert_eq!(request.headers().get("cookie").unwrap(), "fixture=file");
                            }
                            if request.uri().path() == "/same" || request.uri().path() == "/cross" {
                                let location = if request.uri().path() == "/same" {
                                    "/file".into()
                                } else {
                                    format!("{target}/file")
                                };
                                return Response::builder()
                                    .status(302)
                                    .header("location", location)
                                    .body(Body::empty())
                                    .unwrap();
                            }
                            origin(request).await
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        for (path, succeeds) in [("same", true), ("cross", false)] {
            let url = format!("{source_url}/{path}");
            let (mut ctx, _page, _) = context(url.clone(), Format::File, Some(128));
            ctx.cookies = Arc::new(|url| Box::pin(async move {
                Ok((url::Url::parse(&url)?.path() == "/file").then(|| "fixture=file".into()))
            }));
            ctx.request = Some(Arc::new(super::super::ObservedRequestContext {
                url: url::Url::parse(&url).unwrap(),
                referer: Some("https://page.test/".parse().unwrap()),
                user_agent: Some("Owned browser".parse().unwrap()),
            }));
            let (_stop, stopped) = watch::channel(false);
            let reader = OriginReader::new(ctx, stopped).unwrap();
            let result = reader.read(reader.root, 0, Some(16)).await;
            if succeeds {
                assert_eq!(result.unwrap().bytes, (0..16).collect::<Vec<_>>());
            } else {
                assert_eq!(result.unwrap_err().to_string(), "watch_media_unavailable");
            }
            assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 0);
            let child = Uuid::new_v4();
            reader.resources.lock().await.insert(
                child,
                Resource::file(url::Url::parse(&format!("{foreign_url}/file")).unwrap(), Some(128)),
            );
            assert_eq!(
                reader.read(child, 0, Some(16)).await.unwrap().bytes,
                (0..16).collect::<Vec<_>>()
            );
            seen.store(0, std::sync::atomic::Ordering::SeqCst);
        }
        source_task.abort();
        foreign_task.abort();
    }
    #[tokio::test]
    async fn redirects_keep_ranges_strip_credentials_and_resolve_hls_at_final_url() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let cdn = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_url = format!("http://{}", cdn.local_addr().unwrap());
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = seen.clone();
        let cdn_task = tokio::spawn(async move {
            axum::serve(cdn, Router::new().route("/cdn/{*path}", get(move |request: Request| {
                let seen = observed.clone();
                async move {
                    assert!(request.headers().get("cookie").is_none());
                    assert!(request.headers().get("authorization").is_none());
                    assert!(request.headers().get("referer").is_none());
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if request.uri().path() == "/cdn/root.m3u8" {
                        return Response::builder().body(Body::from("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.bin\n#EXT-X-ENDLIST\n")).unwrap();
                    }
                    origin(request).await
                }
            }))).await.unwrap();
        });
        let source = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source_url = format!("http://{}", source.local_addr().unwrap());
        let target = cdn_url.clone();
        let source_task = tokio::spawn(async move {
            axum::serve(
                source,
                Router::new().route(
                    "/{*path}",
                    get(move |request: Request| {
                        let target = target.clone();
                        async move {
                            assert_eq!(
                                request.headers().get("cookie").unwrap(),
                                "owned=source-only"
                            );
                            let path = request.uri().path();
                            Response::builder()
                                .status(302)
                                .header("location", format!("{target}/cdn{path}"))
                                .body(Body::empty())
                                .unwrap()
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        for (path, format) in [("/file.mp4", Format::File), ("/root.m3u8", Format::Hls)] {
            let (mut ctx, _page, _) = context(
                format!("{source_url}{path}"),
                format,
                (format == Format::File).then_some(128),
            );
            ctx.cookies = Arc::new(|_| Box::pin(async { Ok(Some("owned=source-only".into())) }));
            let (_stop, stopped) = watch::channel(false);
            let reader = OriginReader::prepare(ctx, stopped).await.unwrap();
            if format == Format::File {
                let data = reader.read(reader.root, 12, Some(64)).await.unwrap();
                assert_eq!(data.bytes, (12..76).collect::<Vec<_>>());
            } else {
                let root = reader.read(reader.root, 0, Some(65536)).await.unwrap();
                let manifest = String::from_utf8(root.bytes).unwrap();
                assert!(!manifest.contains("http") && !manifest.contains("segment.bin"));
                let child = Uuid::parse_str(
                    manifest
                        .lines()
                        .find(|l| !l.is_empty() && !l.starts_with('#'))
                        .unwrap(),
                )
                .unwrap();
                match reader.resources.lock().await.get(&child).unwrap() {
                    Resource::File { url, .. } => {
                        assert_eq!(url.as_str(), format!("{cdn_url}/cdn/segment.bin"))
                    }
                    _ => panic!("expected media resource"),
                }
                assert_eq!(
                    reader.read(child, 0, Some(64)).await.unwrap().bytes,
                    (0..64).collect::<Vec<_>>()
                );
            }
        }
        assert!(seen.load(std::sync::atomic::Ordering::SeqCst) >= 5);
        source_task.abort();
        cdn_task.abort();
    }

    #[test]
    fn low_latency_playlist_publishes_only_complete_segments_and_their_keys() {
        let base = url::Url::parse("https://owned.test/live.m3u8").unwrap();
        let published = concat!(
            "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:12\n",
            "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXT-X-PART-INF:PART-TARGET=1\n",
            "#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n",
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n",
            "#EXT-X-PART:DURATION=1,URI=\"private-part\"\n#EXTINF:4,\na.ts\n",
            "#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\nb.ts\n",
            "#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:08Z\n",
            "#EXT-X-PART:DURATION=1,URI=\"private-tail\"\n",
        );
        let pending = format!("{published}#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"private-hint\"\n\
            #EXT-X-RENDITION-REPORT:URI=\"private-report\"\n");
        let mut resources = BTreeMap::new();
        let first = rewrite(pending.into_bytes(), &base, &mut resources, false).unwrap();
        let manifest = std::str::from_utf8(&first.bytes).unwrap();
        assert!(first.live);
        assert_eq!(resources.len(), 3);
        assert_eq!(manifest.matches("#EXTINF:").count(), 2);
        assert_eq!(manifest.matches("#EXT-X-PROGRAM-DATE-TIME:").count(), 1);
        assert!(manifest.contains("#EXT-X-MEDIA-SEQUENCE:12"));
        assert!(manifest.contains("#EXT-X-KEY:METHOD=NONE\n#EXTINF:"));
        assert!(!manifest.contains("private") && !manifest.lines().any(low_latency_line));
        let children: Vec<_> = manifest.lines().filter(|line| !line.starts_with('#')).collect();
        for (line, path) in children.iter().zip(["/a.ts", "/b.ts"]) {
            let id = Uuid::parse_str(line).unwrap();
            assert!(matches!(&resources[&id], Resource::File { url, .. } if url.path() == path));
        }
        let ended = format!("{published}#EXTINF:4,\nc.ts\n#EXT-X-ENDLIST\n");
        let last = rewrite(ended.into_bytes(), &base, &mut resources, true).unwrap();
        let final_manifest = std::str::from_utf8(&last.bytes).unwrap();
        assert!(!last.live && final_manifest.contains("#EXT-X-ENDLIST"));
        assert_eq!(resources.len(), 4);
        assert_eq!(final_manifest.matches("#EXT-X-PROGRAM-DATE-TIME:").count(), 2);
        assert_eq!(final_manifest.matches("#EXTINF:").count(), 3);
    }

    #[test]
    fn low_latency_hints_do_not_admit_delta_or_external_extensions() {
        let base = url::Url::parse("https://owned.test/live.m3u8").unwrap();
        for extension in [
            "#EXT-X-SKIP:SKIPPED-SEGMENTS=3",
            "#EXT-X-DEFINE:NAME=\"v\",VALUE=\"local\"",
            "#EXT-X-DATERANGE:ID=\"ad\",START-DATE=\"2026-11-15T00:00:00Z\",X-ASSET-LIST=\"private\"",
            "#EXT-X-PART-CUSTOM:URI=\"private\"",
        ] {
            let playlist = format!("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PART-INF:PART-TARGET=1\n\
                {extension}\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n");
            let mut resources = BTreeMap::new();
            let failure = rewrite(playlist.into_bytes(), &base, &mut resources, false).err().unwrap();
            assert_eq!(failure.to_string(), "watch_manifest_extension_unsupported");
            assert!(resources.is_empty());
        }
    }

    #[test]
    fn live_mapping_accepts_rounded_extinf_before_an_explicit_anchor() {
        let playlist = b"#EXTM3U\n#EXT-X-VERSION:2\n#EXT-X-TARGETDURATION:3\n\
#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n\
#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:03.600Z\n#EXTINF:2,\nc.ts\n";
        assert!(parse_hls(playlist.to_vec(), false).is_ok());
    }

    #[test]
    fn live_mapping_requires_timestamps_and_preserves_large_snapshots() {
        let base = url::Url::parse("https://owned.test/live.m3u8").unwrap();
        for content in [
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n",
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:broken\n#EXTINF:2,\na.ts\n",
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nb.ts\n",
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:02Z\n#EXTINF:2,\na.ts\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:01Z\n#EXTINF:2,\nb.ts\n",
        ] {
            let content=content.replace("\\n","\n");
            assert!(rewrite(content.into_bytes(),&base,&mut BTreeMap::new(),false).is_err());
        }
        let mut large = String::from(
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z\n",
        );
        for i in 0..1800 {
            large.push_str(&format!("#EXTINF:2,\n{i}.ts\n"));
        }
        let mut resources = BTreeMap::new();
        let live = rewrite(large.as_bytes().to_vec(), &base, &mut resources, false).unwrap();
        assert!(live.live && live.bytes.len() > piik_core::byte_delivery::RANGE_BYTES);
        large.push_str("#EXT-X-ENDLIST\n");
        let ended = rewrite(large.into_bytes(), &base, &mut resources, true).unwrap();
        assert!(!ended.live);
        assert_eq!(segment_ids(&live.bytes), segment_ids(&ended.bytes));
        assert!(ended.bytes.ends_with(b"#EXT-X-ENDLIST\n"));
    }
    #[test]
    fn unsupported_hls_is_explicit_and_long_vod_is_not_truncated() {
        let base = url::Url::parse("https://media.example/video/root.m3u8").unwrap();
        for content in ["#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts\n", "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"license\"\n#EXTINF:6,\na.ts\n#EXT-X-ENDLIST\n", "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"private\"\n#EXT-X-ENDLIST\n"]{assert!(rewrite(content.as_bytes().to_vec(),&base,&mut BTreeMap::new(),false).is_err());}
        let mut vod = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-CUSTOM:harmless\n");
        for i in 0..3600 {
            vod.push_str(&format!("#EXTINF:2,\n{i}.ts\n"));
        }
        vod.push_str("#EXT-X-ENDLIST\n");
        let mut resources = BTreeMap::new();
        let output = rewrite(vod.into_bytes(), &base, &mut resources, false).unwrap();
        assert_eq!(resources.len(), 3600);
        assert!(String::from_utf8(output.bytes)
            .unwrap()
            .contains("#EXT-CUSTOM:harmless"));
    }

    #[tokio::test]
    async fn watch_http_rejections_log_reason_and_status_without_leaking_url_or_cookies() {
        piik_native::diagnostics::install().unwrap();
        let baseline = piik_native::diagnostics::current_sequence();
        let (base, server) = fixture().await;

        let (mut denied_ctx, _page, _) =
            context(format!("{base}/denied?secret=watch-url-secret"), Format::File, Some(128));
        let (_stop1, stopped1) = watch::channel(false);
        denied_ctx.cookies = Arc::new(|_| Box::pin(async { Ok(Some("session=watch-cookie-secret".into())) }));
        let denied = OriginReader::new(denied_ctx, stopped1).unwrap();
        let err = denied.read(denied.root, 0, Some(4)).await.unwrap_err();
        assert_eq!(err.to_string(), "watch_media_unavailable");

        let (replace_ctx, _page2, _) =
            context(format!("{base}/replace?secret=watch-url-secret"), Format::File, Some(128));
        let (_stop2, stopped2) = watch::channel(false);
        let replace = OriginReader::new(replace_ctx, stopped2).unwrap();
        replace.read(replace.root, 0, Some(2)).await.unwrap();
        let err = replace.read(replace.root, 2, Some(2)).await.unwrap_err();
        assert_eq!(err.to_string(), "watch_media_unavailable");

        server.abort();
        let _ = server.await;

        let tail = piik_native::diagnostics::session_tail_after(baseline, baseline)
            .expect("watch rejections recorded in diagnostics");
        let joined = serde_json::to_string(&tail).unwrap();
        assert!(joined.contains("reason=http_status status=403 redirects=0"), "missing 403 rejection log: {joined}");
        assert!(joined.contains("reason=etag_mismatch status=206 redirects=0"), "missing etag mismatch log: {joined}");
        for secret in ["watch-url-secret", "watch-cookie-secret", "/denied", "/replace"] {
            assert!(!joined.contains(secret), "leaked {secret} in {joined}");
        }
    }
}
