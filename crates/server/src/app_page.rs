//! Page players belong to one approved App WebSocket, never to website messages.
#[path = "app_page/mpd_selection.rs"]
mod mpd_selection;
use crate::app::ControlEvent;
use anyhow::{anyhow, bail, ensure, Result};
use futures_util::{
    future::{AbortHandle, AbortRegistration, Abortable, BoxFuture},
    FutureExt,
};
use piik_native::session::{self, HostCommand};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Mutex,
};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use uuid::Uuid;
#[path = "app_page/indexed.rs"]
pub mod indexed;
#[path = "app_page/reader.rs"]
mod reader;
pub use piik_core::wire::WatchFormat as Format;
const MAX_METADATA_BYTES: u64 = 1024 * 1024;
const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub type Cookies = Arc<dyn Fn(String) -> BoxFuture<'static, Result<Option<String>>> + Send + Sync>;
/// Request facts belong to one successful WebView response and never enter room data.
#[derive(Clone, PartialEq, Eq)]
pub struct ObservedRequestContext {
    pub url: url::Url,
    pub referer: Option<reqwest::header::HeaderValue>,
    pub user_agent: Option<reqwest::header::HeaderValue>,
}
#[derive(Clone)]
pub struct MediaContext {
    pub request: Option<Arc<ObservedRequestContext>>,
    pub url: String,
    pub format: Format,
    pub size: Option<u64>,
    pub retired: watch::Receiver<bool>,
    pub cookies: Cookies,
}

/// The selected WebView choice owns the file reader across inspection and admission.
#[derive(Clone, Default)]
pub struct IndexedFile(Arc<Mutex<Option<Arc<reader::OriginReader>>>>);
impl IndexedFile {
    fn open(&self, context: MediaContext) -> Result<Arc<reader::OriginReader>> {
        let mut file = self.0.lock().unwrap();
        if let Some(reader) = file.as_ref() {
            return Ok(reader.clone());
        }
        let retired = context.retired.clone();
        let reader = reader::OriginReader::new(context, retired)?;
        *file = Some(reader.clone());
        Ok(reader)
    }
}

pub type Dispatcher = Arc<dyn Fn(Command) -> bool + Send + Sync>;
pub enum Command {
    #[cfg(target_os = "windows")]
    AudioProcess {
        target: piik_native::capture::Target,
        reply: oneshot::Sender<Result<Option<piik_native::capture::AudioProcess>, String>>,
    },
    Media {
        candidate_id: Option<Uuid>,
        owner: Uuid,
        page_id: Uuid,
        choice_id: Uuid,
        indexed: bool,
        reply: oneshot::Sender<Result<(MediaContext, IndexedFile), String>>,
    },
    Cookies {
        owner: Uuid,
        page_id: Uuid,
        document: Uuid,
        url: String,
        reply: oneshot::Sender<Result<Option<String>, String>>,
    },
    Request {
        owner: Uuid,
        operation: Operation,
        events: Events,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Retire {
        owner: Uuid,
    },
}

#[cfg(target_os = "windows")]
pub(super) async fn audio_process(
    target: &piik_native::capture::Target,
    dispatch: &Dispatcher,
) -> Result<Option<piik_native::capture::AudioProcess>, String> {
    if target.kind != piik_native::capture::TargetKind::Window || target.pid != std::process::id() {
        return Ok(None);
    }
    let (reply, result) = oneshot::channel();
    if !dispatch(Command::AudioProcess { target: target.clone(), reply }) {
        return Err("audio_window_closed".into());
    }
    result.await.map_err(|_| "audio_window_closed".to_owned())?
}
#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Operation {
    PagePrepare {
        page_id: Uuid,
        url: String,
    },
    PageSelect {
        page_id: Uuid,
        candidate_id: Uuid,
        #[serde(default)]
        original_page: bool,
        resource_id: Option<Uuid>,
    },
    PageRead {
        page_id: Uuid,
        #[serde(default)]
        candidate_id: Option<Uuid>,
    },
    PageReadElement {
        page_id: Uuid,
        candidate_id: Uuid,
    },
    PagePatchCandidate {
        page_id: Uuid,
        candidate_id: Uuid,
        original_page: bool,
        patch: Patch,
    },
    PageShareUsage { page_id: Uuid, active: bool },
    PageFocus {
        page_id: Uuid,
    },
    PageHide {
        page_id: Uuid,
    },
    PageClose {
        page_id: Uuid,
    },
    PageMediaSources {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
    },
    PageMediaPrepare {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        choice_id: Uuid,
    },
    PageMediaPrepareIndexed {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        video: indexed::TrackRecipe,
        audio: Option<indexed::TrackRecipe>,
    },
    PageMediaPrepareMpd {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        source_id: Uuid,
        video_id: Uuid,
        audio_id: Option<Uuid>,
        #[serde(default)]
        automatic: bool,
    },
    PageMediaResource(ResourceRequest),
    PageMediaStop {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
    },
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ResourceRequest {
    InspectMpd {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        choice_id: Uuid,
        read_id: Uuid,
        #[serde(default)]
        retain_catalog: bool,
    },
    ReadMetadata {
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        choice_id: Uuid,
        read_id: Uuid,
        offset: u64,
        length: usize,
    },
    Read {
        page_id: Uuid,
        source_id: Uuid,
        resource_id: Uuid,
        read_id: Uuid,
        offset: u64,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        length: Option<usize>,
    },
    Cancel {
        page_id: Uuid,
        read_id: Uuid,
    },
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Patch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate: Option<f64>,
}
impl Patch {
    pub fn validate(&self) -> Result<()> {
        if self.position.is_none() && self.paused.is_none() && self.rate.is_none() && self.volume.is_none() && self.muted.is_none() {
            bail!("invalid_watch_playback");
        }
        if self.volume.is_some_and(|v| !(0.0..=1.0).contains(&v))
            || self.position.is_some_and(|v| !v.is_finite() || v < 0.)
            || self
                .rate
                .is_some_and(|v| !v.is_finite() || v <= 0. || v > 16.)
        {
            bail!("invalid_watch_playback");
        }
        Ok(())
    }
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
    pub position: f64,
    pub paused: bool,
    pub rate: f64,
    pub duration: Option<f64>,
    pub ready_state: u8,
    pub ended: bool,
    pub buffered: Vec<(f64, f64)>,
}
impl MediaState {
    pub fn validate(&self) -> Result<()> {
        Patch {
            volume: self.volume,
            muted: self.muted,
            position: Some(self.position),
            rate: Some(self.rate),
            paused: None,
        }
        .validate()?;
        if self.ready_state > 4 || self.duration.is_some_and(|v| !v.is_finite() || v < 0.) {
            bail!("invalid_watch_playback");
        }
        if self.buffered.iter().any(|(start, end)| {
            !start.is_finite() || !end.is_finite() || *start < 0. || end < start
        }) {
            bail!("invalid_watch_playback");
        }
        Ok(())
    }
}
pub fn valid_url(value: &str) -> bool {
    value.len() <= 4096
        && url::Url::parse(value).ok().is_some_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
        })
}
#[derive(Clone)]
pub struct Events {
    pub(crate) origin: String,
    queue: mpsc::Sender<ControlEvent>,
    overflow: watch::Sender<bool>,
    media_changes: Arc<MediaChanges>,
}
#[derive(Default)]
struct MediaChanges {
    // The browser re-reads current sources once for each dirty page.
    pages: Mutex<BTreeSet<Uuid>>,
    ready: Notify,
}
impl Events {
    pub fn send(&self, event: ControlEvent) {
        if let ControlEvent::PageMediaChanged { page_id } = event {
            if self.media_changes.pages.lock().unwrap().insert(page_id) {
                self.media_changes.ready.notify_one();
            }
            return;
        }
        if matches!(
            self.queue.try_send(event),
            Err(mpsc::error::TrySendError::Full(_))
        ) {
            self.overflow.send_replace(true);
        }
    }
}
struct Registration {
    reader: Arc<dyn piik_native::byte_delivery::Reader>,
    source: piik_core::wire::WatchByteSource,
    retired: watch::Receiver<bool>,
    cancel: watch::Sender<bool>,
    provider_retired: watch::Receiver<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReaderDescription {
    resource_id: Uuid,
    format: Format,
}

#[derive(Default)]
pub(super) struct MediaSources {
    pub(super) reader: Option<ReaderDescription>,
    pub(super) byte_source: Option<piik_core::wire::WatchByteSource>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.cancel.send_replace(true);
    }
}
#[derive(Default)]
struct MediaSlot {
    inspection: Option<(Uuid, AbortHandle)>,
    mpd: Option<Arc<mpd_selection::MpdCatalog>>,
    pending: Option<(Uuid, watch::Sender<bool>)>,
    active: Option<Registration>,
}
impl Drop for MediaSlot {
    fn drop(&mut self) {
        if let Some((_, inspection)) = &self.inspection {
            inspection.abort();
        }
        if let Some((_, cancel)) = &self.pending {
            cancel.send_replace(true);
        }
    }
}
enum MediaSelection {
    Mpd {
        catalog: Arc<mpd_selection::MpdCatalog>,
        selected: Vec<Uuid>,
        anchors: Vec<Uuid>,
    },
    Direct(Uuid),
    Indexed {
        video: indexed::TrackRecipe,
        audio: Option<indexed::TrackRecipe>,
    },
}
type PendingPageRequest = (oneshot::Receiver<Result<Value, String>>, Option<(Uuid, Uuid, Uuid)>);

pub struct Connection {
    owner: Uuid,
    dispatch: Option<Dispatcher>,
    events: Events,
    overflow: watch::Receiver<bool>,
    provider_ready: std::sync::OnceLock<watch::Receiver<Option<Result<Uuid, String>>>>,
    media: Mutex<BTreeMap<(Uuid, Option<Uuid>), MediaSlot>>,
    resource_reads: Mutex<BTreeMap<Uuid, (Uuid, AbortHandle)>>,
}
struct ResourceRead {
    page_id: Uuid,
    connection: Arc<Connection>,
    id: Uuid,
}
impl Drop for ResourceRead {
    fn drop(&mut self) {
        let mut media = self.connection.media.lock().unwrap();
        media.retain(|(page, _), slot| {
            if *page != self.page_id || !slot.inspection.as_ref().is_some_and(|(id, _)| *id == self.id) {
                return true;
            }
            slot.inspection = None;
            slot.active.is_some() || slot.pending.is_some() || slot.mpd.is_some()
        });
        drop(media);
        self.connection.resource_reads.lock().unwrap().remove(&self.id);
    }
}
impl Connection {
    #[cfg(test)]
    pub fn new(dispatch: Option<Dispatcher>, events: mpsc::Sender<ControlEvent>) -> Self {
        Self::for_site(dispatch, events, String::new())
    }
    pub fn for_site(
        dispatch: Option<Dispatcher>,
        events: mpsc::Sender<ControlEvent>,
        origin: String,
    ) -> Self {
        let (overflow, failed) = watch::channel(false);
        Self {
            owner: Uuid::new_v4(),
            dispatch,
            events: Events {
                origin,
                queue: events,
                overflow,
                media_changes: Default::default(),
            },
            overflow: failed,
            provider_ready: Default::default(),
            media: Mutex::new(BTreeMap::new()),
            resource_reads: Mutex::new(BTreeMap::new()),
        }
    }
    pub(super) fn set_provider_ready(&self, ready: watch::Receiver<Option<Result<Uuid, String>>>) {
        self.provider_ready.set(ready).expect("one Native host per page connection");
    }

    pub(super) fn owner(&self) -> Uuid {
        self.owner
    }

    pub fn cancel_candidate(&self, page: Uuid, candidate: Uuid) { self.media.lock().unwrap().remove(&(page, Some(candidate))); }
    pub(super) fn media_sources(&self, page: Uuid, candidate: Option<Uuid>) -> MediaSources {
        let media = self.media.lock().unwrap();
        let Some(active) = media
            .get(&(page, candidate))
            .and_then(|slot| slot.active.as_ref())
            .filter(|active| !*active.cancel.borrow() && !*active.retired.borrow())
        else {
            return MediaSources::default();
        };
        let byte_source = (!*active.provider_retired.borrow()).then(|| active.source.clone());
        MediaSources {
            reader: Some(ReaderDescription {
                resource_id: active.source.resource_id,
                format: active.source.format,
            }),
            byte_source,
        }
    }
    fn retire_media(&self, page: Uuid, root: Uuid) {
        let removed = {
            let mut sources = self.media.lock().unwrap();
            let Some((&key, slot)) = sources.iter_mut().find(|((p, _), slot)| *p == page && slot.active.as_ref().is_some_and(|a| a.source.resource_id == root)) else { return };
            let removed = slot.active.take();
            if slot.pending.is_none() && slot.mpd.is_none() && slot.inspection.is_none() {
                sources.remove(&key);
            }
            removed
        };
        drop(removed); // Cancels this reader's in-flight origin reads before notifying the page.
        self.events
            .send(ControlEvent::PageMediaChanged { page_id: page });
    }
    pub fn stop_media(&self, page: Uuid) {
        // Stop the reader and any unfinished work. The last completed catalog
        // belongs to this document's picker, not to the stopped registration.
        let mut slots = self.media.lock().unwrap();
        if let Some(mut old) = slots.remove(&(page, None)) {
            if let Some(catalog) = old.mpd.take().filter(|catalog| catalog.retain_on_stop && catalog.current()) {
                slots.entry((page, None)).or_default().mpd = Some(catalog);
            }
        }
    }
    pub fn prepare_indexed_media(
        self: &Arc<Self>,
        page: Uuid,
        candidate_id: Option<Uuid>,
        video: indexed::TrackRecipe,
        audio: Option<indexed::TrackRecipe>,
        host: mpsc::Sender<HostCommand>,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        self.prepare_selection(page, candidate_id, MediaSelection::Indexed { video, audio }, host)
    }
    pub fn prepare_media(
        self: &Arc<Self>,
        page: Uuid,
        candidate_id: Option<Uuid>,
        choice: Uuid,
        host: mpsc::Sender<HostCommand>,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        self.prepare_selection(page, candidate_id, MediaSelection::Direct(choice), host)
    }
    fn prepare_selection(
        self: &Arc<Self>,
        page: Uuid,
        candidate_id: Option<Uuid>,
        selection: MediaSelection,
        host: mpsc::Sender<HostCommand>,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        let (cancel, mut cancelled) = watch::channel(false);
        let catalog_source = match &selection {
            MediaSelection::Mpd { catalog, .. } => Some(catalog.snapshot.source_id),
            _ => None,
        };
        let key = (page, candidate_id);
        let generation = Uuid::new_v4();
        {
            let mut sources = self.media.lock().unwrap();
            if candidate_id.is_some() && sources.keys().any(|(p, c)| *p == page && c.is_some() && *c != candidate_id) { bail!("watch_source_busy"); }
            let slot = sources.entry(key).or_default();
            if slot.pending.is_some() || slot.active.is_some() {
                bail!("watch_source_busy");
            }
            slot.pending = Some((generation, cancel.clone()));
        }
        let connection = self.clone();
        Ok(async move {
            let work = async {
                let dispatch = connection.dispatch.as_ref().ok_or_else(|| anyhow!("page_player_unavailable"))?;
                let owner = connection.owner;
                let resolve = |choice_id, indexed| async move {
                    let (reply, result) = oneshot::channel();
                    ensure_dispatch(dispatch(Command::Media { owner, page_id: page, candidate_id, choice_id, indexed, reply }))?;
                    result.await?.map_err(anyhow::Error::msg)
                };
                let (root, format, reader, retired): (
                    _,
                    _,
                    Arc<dyn piik_native::byte_delivery::Reader>,
                    watch::Receiver<bool>,
                ) = match selection {
                    MediaSelection::Mpd { catalog, selected, anchors } => {
                        // The same page can switch frames without closing. Ask the window
                        // for the current choice, without re-reading the manifest.
                        let (current, _) = resolve(catalog.choice, false).await?;
                        let original = &catalog.reader.context;
                        ensure!(current.format == Format::Dash && current.retired.same_channel(&original.retired)
                            && current.url == original.url && current.request == original.request
                            && current.size == original.size, "watch_source_changed");
                        let reader = catalog.reader.admit_mpd(
                            catalog.snapshot.clone(), selected, anchors, cancel.subscribe(),
                        ).await?;
                        (reader.root, Format::Dash, reader, catalog.reader.context.retired.clone())
                    }
                    MediaSelection::Direct(choice) => {
                        let (context, _) = resolve(choice, false).await?;
                        ensure!(
                            context.format != Format::Dash,
                            "watch_mpd_selection_required"
                        );
                        let format = context.format;
                        let retired = context.retired.clone();
                        let reader = reader::OriginReader::prepare(context, cancel.subscribe()).await?;
                        (reader.root, format, reader, retired)
                    }
                    MediaSelection::Indexed { video, audio } => {
                        let (video_context, file) = resolve(video.choice_id, true).await?;
                        let retired = video_context.retired.clone();
                        let video_reader = file.open(video_context)?;
                        let audio = if let Some(recipe) = audio {
                            let (context, file) = resolve(recipe.choice_id, true).await?;
                            Some((recipe, file.open(context)?))
                        } else { None };
                        let reader = indexed::IndexedReader::prepare((video, video_reader), audio, cancel.subscribe()).await?;
                        (reader.root, Format::Hls, reader, retired)
                    }
                };
                let (lifetime, admitted) = oneshot::channel::<watch::Receiver<bool>>();
                let owner = Arc::downgrade(&connection);
                let mut watching = retired.clone();
                let mut stop = cancel.subscribe();
                let commands = host.clone();
                let retained = reader.clone();
                let mut ready = connection.provider_ready.get().cloned();
                let registered = session::request(host.reserve().await, |result| HostCommand::RegisterWatchReader {
                    resource_id: root, reader: reader.clone(), result,
                });
                tokio::spawn(async move {
                    let registrations = async {
                        let Ok(mut retired) = admitted.await else { return; };
                        'registrations: loop {
                            let _ = retired.wait_for(|value| *value).await;
                            let Some(connection) = owner.upgrade() else { return; };
                            connection.events.send(
                                ControlEvent::PageMediaChanged { page_id: page },
                            );
                            drop(connection);
                            let Some(ready) = ready.as_mut() else { break; };
                            loop {
                                if ready.wait_for(|state| matches!(state, Some(Ok(_)))).await.is_err() {
                                    break 'registrations;
                                }
                                let response = session::request(commands.reserve().await, |result| HostCommand::RegisterWatchReader {
                                    resource_id: root, reader: retained.clone(), result,
                                }).await;
                                if let Ok(Ok(provider)) = response {
                                    let Some(connection) = owner.upgrade() else { return; };
                                    let mut slots = connection.media.lock().unwrap();
                                    let Some(active) = slots.iter_mut().filter(|((p, _), _)| *p == page)
                                        .filter_map(|(_, slot)| slot.active.as_mut()).find(|a| a.source.resource_id == root) else { return; };
                                    active.source.session_id = provider.session_id;
                                    retired = provider.retired;
                                    active.provider_retired = retired.clone();
                                    connection.events.send(
                                        ControlEvent::PageMediaChanged { page_id: page },
                                    );
                                    break;
                                }
                                if ready.changed().await.is_err() { break 'registrations; }
                            }
                        }
                        // The host can end before the page. Only source retirement stops local reads.
                        std::future::pending::<()>().await;
                    };
                    tokio::select! {
                        biased;
                        _ = watching.wait_for(|value| *value) => {},
                        _ = stop.wait_for(|value| *value) => {},
                        _ = registrations => {},
                    }
                    if let Some(connection) = owner.upgrade() {
                        connection.retire_media(page, root);
                    }
                    let _ = commands.send(HostCommand::RevokeWatchReader { resource_id: root }).await;
                });
                let provider = registered.await?.map_err(anyhow::Error::msg)?;
                let source = piik_core::wire::WatchByteSource { session_id: provider.session_id, resource_id: root, format };
                let registration = Registration { reader, source: source.clone(), retired, cancel: cancel.clone(), provider_retired: provider.retired.clone() };
                {
                    let mut sources = connection.media.lock().unwrap();
                    anyhow::ensure!(
                        !*registration.retired.borrow() && !*registration.provider_retired.borrow(),
                        "watch_source_retired"
                    );
                    let slot = sources
                        .get_mut(&key)
                        .ok_or_else(|| anyhow!("watch_source_retired"))?;
                    anyhow::ensure!(
                        slot.pending
                            .as_ref()
                            .is_some_and(|(id, _)| *id == generation),
                        "watch_source_retired"
                    );
                    ensure!(
                        catalog_source.is_none_or(|id| slot
                            .mpd
                            .as_ref()
                            .is_some_and(|catalog| catalog.snapshot.source_id == id)),
                        "watch_source_changed"
                    );
                    slot.active = Some(registration);
                    slot.pending = None;
                }
                let _ = lifetime.send(provider.retired);
                Ok(serde_json::to_value(source)?)
            };
            let result = tokio::select! {
                biased;
                _ = cancelled.wait_for(|value| *value) => Err(anyhow!("watch_source_retired")),
                result = work => result,
            };
            if result.is_err() {
                let mut sources = connection.media.lock().unwrap();
                if let Some(slot) = sources.get_mut(&key) {
                    if slot.pending.as_ref().is_some_and(|(id, _)| *id == generation) { slot.pending = None; }
                }
                sources.retain(|_, slot| {
                    slot.pending.is_some()
                        || slot.active.is_some()
                        || slot.mpd.is_some()
                        || slot.inspection.is_some()
                });
            }
            result
        }.boxed())
    }
    pub fn read_resource(
        self: &Arc<Self>,
        page_id: Uuid,
        source_id: Uuid,
        resource_id: Uuid,
        read_id: Uuid,
        offset: u64,
        length: impl Into<Option<usize>>,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        let length = length.into();
        anyhow::ensure!(
            length.map_or(offset == 0, |n| {
                n > 0 && offset.checked_add(n as u64).is_some_and(|end| end <= SAFE_INTEGER)
            }),
            "invalid_watch_range"
        );
        let reader = {
            let pages = self.media.lock().unwrap();
            let active = pages
                .iter().filter(|((p, _), _)| *p == page_id).filter_map(|(_, slot)| slot.active.as_ref()).find(|a| a.source.resource_id == source_id)
                .filter(|active| {
                    !*active.cancel.borrow()
                        && !*active.retired.borrow()
                })
                .ok_or_else(|| anyhow!("watch_source_retired"))?;
            active.reader.clone()
        };
        let (lease, cancelled) = self.begin_read(page_id, read_id)?;
        Ok(async move {
            use base64ct::{Base64, Encoding};
            let _lease = lease;
            let result = Abortable::new(reader.read(resource_id, offset, length), cancelled).await;
            let result = result.map_err(|_| anyhow!("watch_read_cancelled"))??;
            Ok(serde_json::json!({"mimeType":result.media_type,"totalSize":result.total_size,"bytesBase64":Base64::encode_string(&result.bytes),"eof":result.eof}))
        }.boxed())
    }
    fn begin_read(
        self: &Arc<Self>,
        page_id: Uuid,
        read_id: Uuid,
    ) -> Result<(ResourceRead, AbortRegistration)> {
        let (cancel, cancelled) = AbortHandle::new_pair();
        {
            let mut reads = self.resource_reads.lock().unwrap();
            anyhow::ensure!(!reads.contains_key(&read_id), "watch_read_busy");
            reads.insert(read_id, (page_id, cancel));
        }
        let lease = ResourceRead {
            page_id,
            connection: self.clone(),
            id: read_id,
        };
        Ok((lease, cancelled))
    }
    pub fn cancel_resource(&self, page_id: Uuid, read_id: Uuid) {
        if let Some((page, cancel)) = self.resource_reads.lock().unwrap().get(&read_id) {
            if *page == page_id {
                cancel.abort();
            }
        }
    }
    pub async fn overflowed(&self) {
        let mut failed = self.overflow.clone();
        let _ = failed.wait_for(|value| *value).await;
    }
    pub(super) async fn media_changes(&self) -> BTreeSet<Uuid> {
        loop {
            self.events.media_changes.ready.notified().await;
            let changes = self.take_media_changes();
            if !changes.is_empty() {
                return changes;
            }
        }
    }
    pub(super) fn take_media_changes(&self) -> BTreeSet<Uuid> {
        std::mem::take(&mut *self.events.media_changes.pages.lock().unwrap())
    }
    pub fn read_metadata(
        self: &Arc<Self>,
        page_id: Uuid,
        candidate_id: Option<Uuid>,
        choice_id: Uuid,
        read_id: Uuid,
        offset: u64,
        length: usize,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        anyhow::ensure!(
            length > 0
                && offset
                    .checked_add(length as u64)
                    .is_some_and(|end| end <= MAX_METADATA_BYTES),
            "invalid_watch_range"
        );
        let (lease, cancelled) = self.begin_read(page_id, read_id)?;
        Ok(async move {
            use base64ct::{Base64, Encoding};
            let connection = &lease.connection;
            let result = Abortable::new(async {
                let dispatch = connection.dispatch.as_ref().ok_or_else(|| anyhow!("page_player_unavailable"))?;
                let (reply, result) = oneshot::channel();
                ensure_dispatch(dispatch(Command::Media {
                    owner: connection.owner, page_id, candidate_id, choice_id, indexed: true, reply,
                }))?;
                let (context, file) = tokio::time::timeout(Duration::from_secs(5), result).await
                    .map_err(|_| anyhow!("page_player_timeout"))??.map_err(anyhow::Error::msg)?;
                file.open(context)?.read_metadata(offset, length).await
            }, cancelled).await.map_err(|_| anyhow!("watch_read_cancelled"))??;
            Ok(serde_json::json!({"mimeType":result.media_type,"totalSize":result.total_size,"bytesBase64":Base64::encode_string(&result.bytes)}))
        }.boxed())
    }
    pub(super) fn close_page(&self, page_id: Uuid) {
        self.media.lock().unwrap().retain(|(page, _), _| *page != page_id);
        self.events.media_changes.pages.lock().unwrap().remove(&page_id);
        for (page, cancel) in self.resource_reads.lock().unwrap().values() {
            if *page == page_id {
                cancel.abort();
            }
        }
    }
    // Dispatch before returning the future. The window sees socket order even if
    // another page answers first or the socket closes before the first poll.
    pub fn request(&self, operation: Operation) -> impl std::future::Future<Output = Result<Value>> + '_ {
        let sources = match &operation {
            Operation::PageMediaSources { page_id, candidate_id } => Some((*page_id, *candidate_id)),
            _ => None,
        };
        let pending = self.dispatch_request(operation);
        async move {
            let (mut result, commit) = pending?;
            let response = match tokio::time::timeout(Duration::from_secs(5), &mut result).await {
                Ok(reply) => reply.map_err(|_| anyhow!("page_player_closed"))?,
                Err(_) => {
                    // A UI reply can win the send while the timer wins the poll.
                    result.close();
                    result.try_recv().map_err(|_| anyhow!("page_player_timeout"))?
                }
            };
            let mut value = response.map_err(anyhow::Error::msg)?;
            if let Some((page, candidate, root)) = commit {
                let mut slots = self.media.lock().unwrap();
                let key = (page, Some(candidate));
                ensure!(slots.get(&key).and_then(|slot| slot.active.as_ref()).is_some_and(|reader| reader.source.resource_id == root), "watch_source_retired");
                let ready = slots.remove(&key).ok_or_else(|| anyhow!("watch_source_retired"))?;
                slots.insert((page, None), ready);
            }
            if let Some((page, candidate)) = sources {
                let media = self.media_sources(page, candidate);
                value["reader"] = serde_json::to_value(media.reader)?;
                value["byteSource"] = serde_json::to_value(media.byte_source)?;
            }
            Ok(value)
        }
    }

    fn dispatch_request(&self, operation: Operation) -> Result<PendingPageRequest> {
        if let Operation::PageClose { page_id } = &operation {
            self.close_page(*page_id);
        }
        let Some(dispatch) = &self.dispatch else {
            bail!("page_player_unavailable")
        };
        if let Operation::PagePatchCandidate { patch, .. } = &operation {
            patch.validate()?;
        }
        let commit = match &operation {
            Operation::PageSelect { page_id, candidate_id, resource_id: Some(root), .. } => {
                ensure!(self.media_sources(*page_id, Some(*candidate_id)).byte_source.is_some_and(|s| s.resource_id == *root), "watch_source_retired");
                Some((*page_id, *candidate_id, *root))
            }
            _ => None,
        };
        let (reply, result) = oneshot::channel();
        if !dispatch(Command::Request {
            owner: self.owner,
            operation,
            events: self.events.clone(),
            reply,
        }) {
            bail!("page_player_unavailable");
        }
        Ok((result, commit))
    }
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.media.lock().unwrap().clear();
        if let Some(dispatch) = &self.dispatch {
            dispatch(Command::Retire { owner: self.owner });
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn explicit_audio_resolution_preserves_external_windows_and_owned_errors() {
        use piik_native::capture::{AudioProcess, Target, TargetKind};
        let mut target = Target { kind: TargetKind::Window, source_id: "1".into(), title: "Window".into(),
            pid: std::process::id().wrapping_add(1), creation_time: Some("1".into()) };
        let unavailable: super::Dispatcher = std::sync::Arc::new(|_| panic!("external window must not use an App WebView"));
        assert_eq!(super::audio_process(&target, &unavailable).await.unwrap(), None);
        target.pid = std::process::id();
        for resolved in [Ok(None), Ok(Some(AudioProcess { pid: 42, creation_time: 123 })), Err("audio_window_closed".into())] {
            let answer = resolved.clone();
            let dispatch: super::Dispatcher = std::sync::Arc::new(move |command| {
                let super::Command::AudioProcess { reply, .. } = command else { panic!("audio target request") };
                let _ = reply.send(answer.clone());
                true
            });
            assert_eq!(super::audio_process(&target, &dispatch).await, resolved);
        }
        let dropped: super::Dispatcher = std::sync::Arc::new(|_| false);
        assert_eq!(super::audio_process(&target, &dropped).await.unwrap_err(), "audio_window_closed");
    }

    use super::*;
    #[tokio::test]
    async fn cancelling_after_native_registration_reply_was_queued_still_revokes_reader() {
        cancel_reader_registration(false).await;
    }

    #[tokio::test]
    async fn cancelling_while_host_queue_is_full_leaves_no_reader_commands() {
        cancel_reader_registration(true).await;
    }

    async fn cancel_reader_registration(full_queue: bool) {
        use piik_native::{peer::NativePeers, session::WatchReaderRegistration};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/owned", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, axum::Router::new().route("/owned", axum::routing::get(|headers: axum::http::HeaderMap| async move {
                let range = headers.get("range").unwrap().to_str().unwrap();
                let offset: usize = range.strip_prefix("bytes=").unwrap().split('-').next().unwrap().parse().unwrap();
                axum::http::Response::builder().status(206).header("content-type", "video/mp4")
                    .header("content-range", format!("bytes {offset}-{offset}/4"))
                    .body(axum::body::Body::from(vec![42])).unwrap()
            }))).await.unwrap();
        });
        let (_page_alive, retired) = watch::channel(false);
        let dispatch = Arc::new(move |command| {
            if let Command::Media { reply, .. } = command {
                let _ = reply.send(Ok((MediaContext { request: None, url: url.clone(), format: Format::File,
                    size: Some(4), retired: retired.clone(), cookies: Arc::new(|_| Box::pin(async { Ok(None) })) }, Default::default())));
            }
            true
        });
        let (events, _queue) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(Some(dispatch), events));
        let (host, mut commands) = mpsc::channel(1);
        let (events, _queue) = mpsc::channel(8);
        let session = Uuid::new_v4();
        let mut peers = NativePeers::new(session, vec![], events);
        let page = Uuid::new_v4();
        // Lose the initial reply after the actual native bank has accepted the reader.
        // The next prepare (below) also confirms that this slot is selectable again.
        let lost_reader = if !full_queue {
            let preparing = connection.prepare_media(page, None, Uuid::new_v4(), host.clone()).unwrap();
            let accept = async {
                let Some(HostCommand::RegisterWatchReader { resource_id, reader, result }) = commands.recv().await else { panic!("register expected") };
                let weak = Arc::downgrade(&reader);
                peers.register_watch_reader(resource_id, reader).await.unwrap();
                drop(result);
                (resource_id, weak)
            };
            let (failed, (root, weak)) = tokio::join!(preparing, accept);
            assert_eq!(failed.unwrap_err().to_string(), "hosting_unavailable");
            let Some(HostCommand::RevokeWatchReader { resource_id }) = commands.recv().await else { panic!("revoke expected") };
            assert_eq!(resource_id, root);
            assert!(weak.upgrade().is_some());
            peers.revoke_watch_reader(root).await.unwrap();
            Some(weak)
        } else { None };
        let mut preparing = connection.prepare_media(page, None, Uuid::new_v4(), host.clone()).unwrap();
        if full_queue {
            let blocked = host.reserve().await.unwrap();
            let waiting = async {
                while host.strong_count() < 3 {
                    tokio::task::yield_now().await;
                }
            };
            tokio::select! {
                _ = tokio::time::timeout(Duration::from_secs(5), waiting) => {
                    assert!(host.strong_count() >= 3, "reader never reached host registration");
                }
                result = preparing.as_mut() => panic!("unexpected preparation result: {result:?}"),
            }
            connection.stop_media(page);
            assert_eq!(preparing.await.unwrap_err().to_string(), "watch_source_retired");
            drop(blocked);
            drop(host);
            assert!(tokio::time::timeout(Duration::from_secs(1), commands.recv()).await.unwrap().is_none());
            peers.close().await.unwrap();
            server.abort();
            let _ = server.await;
            return;
        }
        let command = tokio::select! {
            command = commands.recv() => command.unwrap(),
            result = preparing.as_mut() => panic!("prepare completed before registration: {result:?}"),
        };
        let HostCommand::RegisterWatchReader { resource_id, reader, result } = command else { panic!("register expected") };
        let retired = peers.register_watch_reader(resource_id, reader.clone()).await.unwrap();
        // Registration is acknowledged on the same native queue, after revoking the old reader.
        assert!(lost_reader.unwrap().upgrade().is_none());
        result.send(Ok(WatchReaderRegistration { session_id: session, retired })).unwrap();
        // No poll of the App future occurs between accepted reply and cancellation.
        connection.stop_media(page);
        assert_eq!(preparing.await.unwrap_err().to_string(), "watch_source_retired");
        let revoked = tokio::time::timeout(Duration::from_millis(300), commands.recv()).await;
        peers.close().await.unwrap();
        server.abort(); let _ = server.await;
        let Some(HostCommand::RevokeWatchReader { resource_id: root }) = revoked.expect("accepted queued reply leaked its reader") else { panic!("accepted queued reply leaked its reader: no revocation") };
        assert_eq!(root, resource_id);
        assert!(connection.media_sources(page, None).byte_source.is_none());
        assert_eq!(reader.read(resource_id, 0, Some(1)).await.unwrap_err().to_string(), "watch_source_retired");
    }

    #[tokio::test]
    async fn fresh_native_provider_registers_the_same_live_page_reader() {
        use piik_native::{peer::NativePeers, session::WatchReaderRegistration};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/owned", listener.local_addr().unwrap());
        let (entered, mut requests) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, axum::Router::new().route("/owned", axum::routing::get(move |headers: axum::http::HeaderMap| {
                let entered = entered.clone();
                async move {
                    let range = headers.get("range").unwrap().to_str().unwrap();
                    if range == "bytes=2-2" {
                        entered.send(()).unwrap();
                        std::future::pending::<()>().await;
                    }
                    let offset: usize = range.strip_prefix("bytes=").unwrap().split('-').next().unwrap().parse().unwrap();
                    axum::http::Response::builder().status(206)
                        .header("content-type", "video/mp4")
                        .header("content-range", format!("bytes {offset}-{offset}/4"))
                        .body(axum::body::Body::from(vec![42])).unwrap()
                }
            }))).await.unwrap();
        });
        let (_page_retire, page_retired) = watch::channel(false);
        let dispatch = Arc::new(move |command| {
            if let Command::Media { reply, .. } = command {
                let _ = reply.send(Ok((MediaContext { request: None, url: url.clone(), format: Format::File,
                    size: Some(4), retired: page_retired.clone(), cookies: Arc::new(|_| Box::pin(async { Ok(None) })) }, Default::default())));
            }
            true
        });
        let (events, _queue) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(Some(dispatch), events));
        let (ready, next_ready) = watch::channel(Some(Ok(Uuid::new_v4())));
        connection.set_provider_ready(next_ready);
        let page = Uuid::new_v4();
        let (host, mut commands) = mpsc::channel(8);
        let (peer_events, _peer_queue) = mpsc::channel(8);
        let old_session = Uuid::new_v4();
        let mut peers = NativePeers::new(old_session, vec![], peer_events);
        let prepare = connection.prepare_media(page, None, Uuid::new_v4(), host.clone()).unwrap();
        let register = async {
            let Some(HostCommand::RegisterWatchReader { resource_id, reader, result }) = commands.recv().await else { panic!("register expected") };
            let retired = peers.register_watch_reader(resource_id, reader).await.unwrap();
            result.send(Ok(WatchReaderRegistration { session_id: old_session, retired })).unwrap();
        };
        let (prepared, ()) = tokio::join!(prepare, register);
        let old: piik_core::wire::WatchByteSource = serde_json::from_value(prepared.unwrap()).unwrap();
        assert_eq!(connection.media_sources(page, None).byte_source.unwrap().session_id, old_session);

        // Resynchronizing the same NativePeers is the short-resume path, not retirement.
        peers.resync(Vec::new()).await.unwrap();
        assert_eq!(connection.media_sources(page, None).byte_source.unwrap().resource_id, old.resource_id);
        let result = connection.read_resource(page, old.resource_id, old.resource_id, Uuid::new_v4(), 0, 1).unwrap().await.unwrap();
        assert_eq!(result["bytesBase64"], "Kg==");
        assert!(connection.take_media_changes().is_empty());

        let read = connection.read_resource(page, old.resource_id, old.resource_id, Uuid::new_v4(), 2, 1).unwrap();
        let waiting = tokio::spawn(read);
        tokio::time::timeout(Duration::from_secs(2), requests.recv()).await.unwrap().unwrap();
        ready.send_replace(None);
        peers.close().await.unwrap();
        let sources = connection.media_sources(page, None);
        assert!(sources.byte_source.is_none());
        let reader = sources.reader.unwrap();
        assert_eq!((reader.resource_id, reader.format), (old.resource_id, old.format));
        let changed = tokio::time::timeout(Duration::from_secs(2), connection.media_changes()).await.unwrap();
        assert_eq!(changed, BTreeSet::from([page]));
        assert!(!waiting.is_finished());
        assert!(commands.try_recv().is_err());
        let local = connection.read_resource(page, old.resource_id, old.resource_id, Uuid::new_v4(), 0, 1).unwrap().await.unwrap();
        assert_eq!(local["bytesBase64"], "Kg==");

        let new_session = Uuid::new_v4();
        let (events, _queue) = mpsc::channel(8);
        let mut next = NativePeers::new(new_session, vec![], events);
        ready.send_replace(Some(Ok(Uuid::new_v4())));
        let Some(HostCommand::RegisterWatchReader { resource_id, reader, result }) = commands.recv().await else { panic!("new register expected") };
        assert_eq!(resource_id, old.resource_id);
        let retired = next.register_watch_reader(resource_id, reader).await.unwrap();
        result.send(Ok(WatchReaderRegistration { session_id: new_session, retired })).unwrap();
        let changed = tokio::time::timeout(Duration::from_secs(2), connection.media_changes()).await.unwrap();
        assert_eq!(changed, BTreeSet::from([page]));
        let fresh = connection.media_sources(page, None).byte_source.unwrap();
        assert_eq!(fresh.session_id, new_session);
        assert_eq!(fresh.resource_id, old.resource_id);
        connection.stop_media(page);
        let sources = connection.media_sources(page, None);
        assert!(sources.reader.is_none() && sources.byte_source.is_none());
        assert_eq!(waiting.await.unwrap().unwrap_err().to_string(), "watch_source_retired");
        let Some(HostCommand::RevokeWatchReader { resource_id }) = commands.recv().await else { panic!("revoke expected") };
        assert_eq!(resource_id, old.resource_id);
        next.close().await.unwrap();
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn failed_candidate_mpd_inspection_releases_the_only_candidate_slot() {
        let (events, _) = mpsc::channel(1);
        let connection = Arc::new(Connection::new(None, events));
        let page = Uuid::new_v4();
        for _ in 0..2 {
            let inspection = connection.inspect_mpd(page, Some(Uuid::new_v4()), Uuid::new_v4(), Uuid::new_v4(), false)
                .expect("the previous failed inspection released its slot");
            assert_eq!(inspection.await.unwrap_err().to_string(), "page_player_unavailable");
        }
    }

    fn staged_reader(root: Uuid) -> MediaSlot {
        use piik_native::byte_delivery::{Reader, ReadResult};
        struct Fixture;
        impl Reader for Fixture {
            fn read(&self, _: Uuid, _: u64, _: Option<usize>) -> BoxFuture<'_, Result<ReadResult>> {
                Box::pin(async { unreachable!() })
            }
        }
        MediaSlot {
            active: Some(Registration {
                reader: Arc::new(Fixture),
                source: piik_core::wire::WatchByteSource { session_id: Uuid::new_v4(), resource_id: root, format: Format::File },
                retired: watch::channel(false).1,
                cancel: watch::channel(false).0,
                provider_retired: watch::channel(false).1,
            }),
            pending: None, mpd: None, inspection: None,
        }
    }

    #[test]
    fn candidate_lifetime_stop_and_close() {
        let connection = Connection::new(None, mpsc::channel(4).0);
        let page = Uuid::new_v4();
        let candidate = Uuid::new_v4();
        let root = Uuid::new_v4();
        connection.media.lock().unwrap().insert((page, None), staged_reader(Uuid::new_v4()));
        connection.media.lock().unwrap().insert((page, Some(candidate)), staged_reader(root));
        connection.stop_media(page);
        assert!(connection.media_sources(page, None).byte_source.is_none());
        assert_eq!(connection.media_sources(page, Some(candidate)).byte_source.unwrap().resource_id, root);
        connection.media.lock().unwrap().insert((page, None), staged_reader(Uuid::new_v4()));
        connection.close_page(page);
        assert!(connection.media_sources(page, None).byte_source.is_none());
        assert!(connection.media_sources(page, Some(candidate)).byte_source.is_none());
    }

    #[tokio::test]
    async fn candidate_lifetime_late_select_preserves_new_resource() {
        let (commands, mut queue) = mpsc::unbounded_channel();
        let connection = Arc::new(Connection::new(Some(Arc::new(move |cmd| commands.send(cmd).is_ok())), mpsc::channel(4).0));
        let page = Uuid::new_v4();
        let candidate = Uuid::new_v4();
        let root = Uuid::new_v4();
        let next = Uuid::new_v4();
        connection.media.lock().unwrap().insert((page, Some(candidate)), staged_reader(root));
        let owner = connection.clone();
        let selecting = tokio::spawn(async move { owner.request(Operation::PageSelect { page_id: page, candidate_id: candidate, original_page: false, resource_id: Some(root) }).await });
        let Some(Command::Request { reply, .. }) = queue.recv().await else { panic!("missing select"); };
        connection.media.lock().unwrap().insert((page, Some(candidate)), staged_reader(next));
        reply.send(Ok(Value::Null)).unwrap();
        assert_eq!(selecting.await.unwrap().unwrap_err().to_string(), "watch_source_retired");
        assert!(connection.media_sources(page, None).byte_source.is_none());
        assert_eq!(connection.media_sources(page, Some(candidate)).byte_source.unwrap().resource_id, next);
    }

    #[tokio::test]
    async fn active_resource_reads_share_the_registered_reader_and_cancel_only_their_read() {
        use piik_native::byte_delivery::{ReadResult, Reader};
        struct OwnedReader {
            stopped: watch::Receiver<bool>,
            root: Uuid,
            calls: std::sync::atomic::AtomicUsize,
        }
        impl Reader for OwnedReader {
            fn read(
                &self,
                id: Uuid,
                offset: u64,
                _: Option<usize>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<ReadResult>> + Send + '_>>
            {
                Box::pin(async move {
                    ensure!(!*self.stopped.borrow(), "watch_source_retired");
                    self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    anyhow::ensure!(id == self.root, "watch_resource_unavailable");
                    if offset == 1 {
                        let mut stopped = self.stopped.clone();
                        let _ = stopped.wait_for(|v| *v).await;
                        bail!("watch_source_retired");
                    }
                    Ok(ReadResult {
                        media_type: Some("video/mp4".into()),
                        total_size: Some(1),
                        bytes: vec![42],
                        eof: true,
                    })
                })
            }
        }
        let (events, _) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(None, events));
        let page = Uuid::new_v4();
        let root = Uuid::new_v4();
        let (cancel, stopped) = watch::channel(false);
        let reader = Arc::new(OwnedReader {
            stopped,
            root,
            calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let (_retire, retired) = watch::channel(false);
        connection.media.lock().unwrap().insert(
            (page, None),
            MediaSlot {
                inspection: None,
                mpd: None,
                pending: None,
                active: Some(Registration {
                    reader: reader.clone(),
                    source: piik_core::wire::WatchByteSource {
                        session_id: Uuid::new_v4(),
                        resource_id: root,
                        format: Format::File,
                    },
                    retired,
                    cancel,
                    provider_retired: watch::channel(false).1,
                }),
            },
        );
        assert!(Arc::ptr_eq(
            &connection.media.lock().unwrap()[&(page, None)]
                .active
                .as_ref()
                .unwrap()
                .reader,
            &(reader.clone() as Arc<dyn Reader>)
        ));
        let result = connection
            .read_resource(page, root, root, Uuid::new_v4(), 0, 1)
            .unwrap()
            .await
            .unwrap();
        assert_eq!(result["bytesBase64"], "Kg==");
        assert_eq!(result["eof"], true);
        assert!(connection
            .read_resource(Uuid::new_v4(), root, root, Uuid::new_v4(), 0, 1)
            .is_err());
        assert!(connection
            .read_resource(page, Uuid::new_v4(), root, Uuid::new_v4(), 0, 1)
            .is_err());
        assert!(connection
            .read_resource(page, root, Uuid::new_v4(), Uuid::new_v4(), 0, 1)
            .unwrap()
            .await
            .is_err());
        let first = Uuid::new_v4();
        let mut pending = vec![];
        for id in [first, Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()] {
            pending.push(
                connection
                    .read_resource(page, root, root, id, 1, 1)
                    .unwrap(),
            );
        }
        for read in &mut pending {
            assert!(futures_util::poll!(read.as_mut()).is_pending());
        }
        // An independent read can complete while the other registered reads wait on their sources.
        let outstanding: Vec<_> = (pending.len()..256).map(|_| {
            connection.read_resource(page, root, root, Uuid::new_v4(), 1, 1).unwrap()
        }).collect();
        let independent = connection.read_resource(page, root, root, Uuid::new_v4(), 0, 1).unwrap();
        assert_eq!(independent.await.unwrap()["bytesBase64"], "Kg==");
        drop(outstanding);
        connection.cancel_resource(Uuid::new_v4(), first);
        assert!(!connection.resource_reads.lock().unwrap()[&first]
            .1
            .is_aborted());
        assert!(futures_util::poll!(pending[0].as_mut()).is_pending());
        connection.cancel_resource(page, first);
        assert_eq!(
            pending.remove(0).await.unwrap_err().to_string(),
            "watch_read_cancelled"
        );
        assert_eq!(connection.resource_reads.lock().unwrap().len(), 3);
        let mut stopping = connection
            .read_resource(page, root, root, Uuid::new_v4(), 1, 1)
            .unwrap();
        assert!(futures_util::poll!(stopping.as_mut()).is_pending());
        let stale = connection.read_resource(page, root, root, Uuid::new_v4(), 0, 1).unwrap();
        let calls = reader.calls.load(std::sync::atomic::Ordering::SeqCst);
        connection.stop_media(page);
        let next = Uuid::new_v4();
        let (next_cancel, next_stopped) = watch::channel(false);
        connection.media.lock().unwrap().entry((page, None)).or_default().active = Some(Registration {
            source: piik_core::wire::WatchByteSource {
                session_id: Uuid::new_v4(), resource_id: next, format: Format::File,
            },
            reader: Arc::new(OwnedReader {
                root: next, stopped: next_stopped, calls: std::sync::atomic::AtomicUsize::new(0),
            }),
            retired: watch::channel(false).1, cancel: next_cancel, provider_retired: watch::channel(false).1,
        });
        // A read accepted before replacement may first be polled afterwards.
        assert_eq!(stale.await.unwrap_err().to_string(), "watch_source_retired");
        assert_eq!(reader.calls.load(std::sync::atomic::Ordering::SeqCst), calls);
        assert_eq!(
            stopping.await.unwrap_err().to_string(),
            "watch_source_retired"
        );
        for read in pending {
            assert_eq!(read.await.unwrap_err().to_string(), "watch_source_retired");
        }
        let next_result = connection.read_resource(page, next, next, Uuid::new_v4(), 0, 1).unwrap().await.unwrap();
        assert_eq!(next_result["bytesBase64"], "Kg==");
        assert!(connection
            .read_resource(page, root, root, Uuid::new_v4(), 0, 1)
            .is_err());
    }
    #[test]
    fn resource_operations_keep_their_admitted_ids_with_extra_fields() {
        for action in ["read", "read_metadata", "cancel"] {
            let mut value = serde_json::json!({"type":"page_media_resource","action":action,"pageId":Uuid::new_v4(),"readId":Uuid::new_v4()});
            if action == "read" {
                value["sourceId"] = serde_json::json!(Uuid::new_v4());
                value["resourceId"] = serde_json::json!(Uuid::new_v4());
                value["offset"] = serde_json::json!(0);
                value["length"] = serde_json::json!(1);
            }
            if action == "read_metadata" {
                value["choiceId"] = serde_json::json!(Uuid::new_v4());
                value["offset"] = serde_json::json!(0);
                value["length"] = serde_json::json!(1);
            }
            let page = value["pageId"].as_str().unwrap().parse::<Uuid>().unwrap();
            let read = value["readId"].as_str().unwrap().parse::<Uuid>().unwrap();
            value["url"] = serde_json::json!("https://not-admitted.test");
            let Operation::PageMediaResource(request) = serde_json::from_value(value).unwrap() else { panic!() };
            match request {
                ResourceRequest::Read { page_id, read_id, .. }
                | ResourceRequest::ReadMetadata { page_id, read_id, .. }
                | ResourceRequest::Cancel { page_id, read_id } => assert_eq!((page_id, read_id), (page, read)),
                _ => panic!(),
            }
        }
    }
    #[tokio::test]
    async fn concurrent_metadata_reads_reach_the_origin_and_retire_with_their_page() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/media?grant=private",
            listener.local_addr().unwrap()
        );
        let (received, mut requests) = mpsc::unbounded_channel();
        let (release, held) = watch::channel(false);
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                axum::Router::new().route(
                    "/media",
                    axum::routing::get(move || {
                        let received = received.clone();
                        let mut held = held.clone();
                        async move {
                            received.send(()).unwrap();
                            held.wait_for(|value| *value).await.unwrap();
                            axum::http::Response::builder()
                                .status(206)
                                .header("content-range", "bytes 0-15/1000")
                                .header("content-length", 16)
                                .body(axum::body::Body::from(vec![42; 16]))
                                .unwrap()
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let (retire, retired) = watch::channel(false);
        let (events, _) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(
            Some(Arc::new(move |command| {
                if let Command::Media {
                    indexed: true,
                    reply,
                    ..
                } = command
                {
                    let _ = reply.send(Ok((MediaContext {
                        url: url.clone(),
                        request: None,
                        format: Format::File,
                        size: Some(1000),
                        retired: retired.clone(),
                        cookies: Arc::new(|_| Box::pin(async { Ok(None) })),
                    }, Default::default())));
                }
                true
            })),
            events,
        ));
        let mut reads = Vec::new();
        for _ in 0..5 {
            reads.push(tokio::spawn(connection.read_metadata(
                Uuid::new_v4(), None, Uuid::new_v4(), Uuid::new_v4(), 0, 16,
            ).unwrap()));
        }
        for _ in 0..reads.len() {
            tokio::time::timeout(Duration::from_secs(2), requests.recv()).await.unwrap().unwrap();
        }
        assert_eq!(connection.resource_reads.lock().unwrap().len(), reads.len());
        release.send_replace(true);
        for read in reads {
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), read)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap()["bytesBase64"],
                "KioqKioqKioqKioqKioqKg=="
            );
        }
        assert!(connection.resource_reads.lock().unwrap().is_empty());
        // Navigation retires every existing read, even while the App connection stays open.
        release.send_replace(false);
        let mut old_page = Vec::new();
        let page = Uuid::new_v4();
        let choice = Uuid::new_v4();
        for _ in 0..5 {
            old_page.push(tokio::spawn(
                connection.read_metadata(page, None, choice, Uuid::new_v4(), 0, 16).unwrap()
            ));
        }
        for _ in 0..old_page.len() {
            tokio::time::timeout(Duration::from_secs(2), requests.recv()).await.unwrap().unwrap();
        }
        retire.send_replace(true);
        for work in old_page {
            let error = tokio::time::timeout(Duration::from_secs(2), work)
                .await.unwrap().unwrap().unwrap_err();
            assert_eq!(error.to_string(), "watch_source_retired");
        }
        assert!(requests.try_recv().is_err());
        assert_eq!(
            connection
                .read_metadata(Uuid::new_v4(), None, Uuid::new_v4(), Uuid::new_v4(), 0, 16)
                .unwrap()
                .await
                .unwrap_err()
                .to_string(),
            "watch_source_retired"
        );
        server.abort();
    }

    #[tokio::test]
    async fn metadata_cancel_drops_http_body_and_the_next_read_succeeds() {
        use axum::{
            body::{Body, Bytes},
            extract::Request,
            http::Response,
            routing::get,
            Router,
        };
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/media?grant=private",
            listener.local_addr().unwrap()
        );
        let (entered, mut requests) = mpsc::unbounded_channel();
        let (dropped, mut drops) = mpsc::unbounded_channel();
        struct PendingBody(mpsc::UnboundedSender<()>);
        impl Drop for PendingBody {
            fn drop(&mut self) {
                let _ = self.0.send(());
            }
        }
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/media",
                    get(move |request: Request| {
                        let entered = entered.clone();
                        let dropped = dropped.clone();
                        async move {
                            let range = request.headers()["range"].to_str().unwrap();
                            let start: u64 = range
                                .strip_prefix("bytes=")
                                .unwrap()
                                .split_once('-')
                                .unwrap()
                                .0
                                .parse()
                                .unwrap();
                            let body = if start == 0 {
                                let pending = PendingBody(dropped);
                                Body::from_stream(futures_util::stream::poll_fn(move |_| {
                                    let _ = &pending;
                                    std::task::Poll::Pending::<Option<std::io::Result<Bytes>>>
                                }))
                            } else if start == 32 {
                                Body::from_stream(futures_util::stream::once(async {
                                    Err::<Bytes, _>(std::io::Error::other("fixture body failed"))
                                }))
                            } else {
                                Body::from(vec![42; 16])
                            };
                            entered.send(start).unwrap();
                            Response::builder()
                                .status(206)
                                .header("content-range", format!("bytes {start}-{}/64", start + 15))
                                .header("content-length", 16)
                                .body(body)
                                .unwrap()
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let (_page, retired) = watch::channel(false);
        let (events, _) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(
            Some(Arc::new(move |command| {
                if let Command::Media { reply, .. } = command {
                    let _ = reply.send(Ok((MediaContext {
                        url: url.clone(),
                        request: None,
                        format: Format::File,
                        size: Some(64),
                        retired: retired.clone(),
                        cookies: Arc::new(|_| Box::pin(async { Ok(None) })),
                    }, Default::default())));
                }
                true
            })),
            events,
        ));
        let page = Uuid::new_v4();
        let choice = Uuid::new_v4();
        let id = Uuid::new_v4();
        let reading = tokio::spawn(connection.read_metadata(page, None, choice, id, 0, 16).unwrap());
        assert_eq!(requests.recv().await, Some(0));
        connection.cancel_resource(page, id);
        assert_eq!(
            reading.await.unwrap().unwrap_err().to_string(),
            "watch_read_cancelled"
        );
        tokio::time::timeout(Duration::from_secs(1), drops.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(connection.resource_reads.lock().unwrap().is_empty());
        let result = connection
            .read_metadata(page, None, choice, Uuid::new_v4(), 16, 16)
            .unwrap()
            .await
            .unwrap();
        use base64ct::{Base64, Encoding};
        assert_eq!(
            Base64::decode_vec(result["bytesBase64"].as_str().unwrap()).unwrap(),
            vec![42; 16]
        );
        let error = connection
            .read_metadata(page, None, choice, Uuid::new_v4(), 32, 16)
            .unwrap()
            .await
            .unwrap_err();
        assert!(!format!("{error:?}").contains("grant=private"));
        assert!(connection.resource_reads.lock().unwrap().is_empty());
        connection
            .read_metadata(page, None, choice, Uuid::new_v4(), 16, 16)
            .unwrap()
            .await
            .unwrap();
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn native_page_closed_retires_only_its_pending_reads() {
        let (events, mut queue) = mpsc::channel(1);
        let connection = Arc::new(Connection::new(None, events));
        let page = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let (_read, cancelled) = connection.begin_read(page, Uuid::new_v4()).unwrap();
        let (_other, retained) = connection.begin_read(sibling, Uuid::new_v4()).unwrap();

        for _ in 0..128 {
            connection.events.send(ControlEvent::PageMediaChanged { page_id: page });
        }
        connection.events.send(ControlEvent::PageMediaChanged { page_id: sibling });
        connection.events.send(ControlEvent::PageClosed { page_id: page });
        let event = queue.try_recv().unwrap();
        assert!(matches!(event, ControlEvent::PageClosed { page_id } if page_id == page));
        let _ = super::super::control_event_message(&connection, event);
        assert_eq!(connection.media_changes().now_or_never(), Some(BTreeSet::from([sibling])));
        assert!(futures_util::poll!(Box::pin(connection.overflowed())).is_pending());
        assert!(Abortable::new(std::future::ready(()), cancelled).await.is_err());
        assert!(Abortable::new(std::future::ready(()), retained).await.is_ok());
    }

    #[tokio::test]
    async fn page_close_cancels_metadata_before_its_context_arrives() {
        let replies = Arc::new(Mutex::new(vec![]));
        let pending = replies.clone();
        let (events, _) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(
            Some(Arc::new(move |command| {
                match command {
                    Command::Media { reply, .. } => pending.lock().unwrap().push(reply),
                    Command::Request { reply, .. } => {
                        let _ = reply.send(Ok(Value::Null));
                    }
                    _ => {}
                }
                true
            })),
            events,
        ));
        let page = Uuid::new_v4();
        let mut reading = connection
            .read_metadata(page, None, Uuid::new_v4(), Uuid::new_v4(), 0, 16)
            .unwrap();
        assert!(futures_util::poll!(reading.as_mut()).is_pending());
        connection
            .request(Operation::PageClose { page_id: page })
            .await
            .unwrap();
        assert_eq!(
            reading.await.unwrap_err().to_string(),
            "watch_read_cancelled"
        );
        assert!(replies
            .lock()
            .unwrap()
            .pop()
            .unwrap()
            .send(Err("late context".into()))
            .is_err());
        assert!(connection.resource_reads.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn metadata_bounds_reject_before_resolving_a_page_context() {
        let (sent, mut commands) = mpsc::unbounded_channel();
        let (events, _) = mpsc::channel(8);
        let connection = Arc::new(Connection::new(
            Some(Arc::new(move |command| sent.send(command).is_ok())),
            events,
        ));
        for (offset, length) in [(0, 0), (1024 * 1024, 1), (u64::MAX, 1)] {
            assert_eq!(
                connection
                    .read_metadata(
                        Uuid::new_v4(), None,
                        Uuid::new_v4(),
                        Uuid::new_v4(),
                        offset,
                        length
                    )
                    .err()
                    .unwrap()
                    .to_string(),
                "invalid_watch_range"
            );
        }
        assert!(commands.try_recv().is_err());
        assert!(matches!(
            serde_json::from_value::<Operation>(serde_json::json!({"type":"page_media_read_metadata","pageId":Uuid::new_v4(),"choiceId":Uuid::new_v4(),"offset":0,"length":1,"url":"https://other.test"})),
            Ok(Operation::Unknown)
        ));
    }

    #[tokio::test]
    async fn connection_owns_requests_and_retires_on_drop() {
        let (sent, mut commands) = mpsc::unbounded_channel();
        let (events, _) = mpsc::channel(8);
        let connection = Connection::new(
            Some(Arc::new(move |command| sent.send(command).is_ok())),
            events,
        );
        let request = connection.request(Operation::PageRead {
            page_id: Uuid::new_v4(),
            candidate_id: None,
        });
        let answer = async {
            let Command::Request { owner, reply, .. } = commands.recv().await.unwrap() else {
                panic!()
            };
            reply.send(Ok(Value::Null)).unwrap();
            owner
        };
        let (result, owner) = tokio::join!(request, answer);
        assert_eq!(result.unwrap(), Value::Null);
        drop(connection);
        assert!(
            matches!(commands.recv().await,Some(Command::Retire{owner:actual}) if actual==owner)
        );
    }
    #[test]
    fn share_usage_requires_a_page_and_an_explicit_boolean() {
        let page = Uuid::new_v4();
        let value = serde_json::json!({"type":"page_share_usage","pageId":page,"active":true});
        assert!(matches!(serde_json::from_value::<Operation>(value.clone()), Ok(Operation::PageShareUsage { page_id, active: true }) if page_id == page));
        for missing in ["pageId", "active"] {
            let mut invalid = value.clone();
            invalid.as_object_mut().unwrap().remove(missing);
            assert!(serde_json::from_value::<Operation>(invalid).is_err());
        }
    }

    #[tokio::test]
    async fn hide_is_a_page_owned_command_and_does_not_retire_the_connection() {
        let (sent, mut commands) = mpsc::unbounded_channel();
        let (events, _queue) = mpsc::channel(8);
        let connection = Connection::new(
            Some(Arc::new(move |command| sent.send(command).is_ok())),
            events,
        );
        let id = Uuid::new_v4();
        let operation: Operation =
            serde_json::from_value(serde_json::json!({"type":"page_hide","pageId":id})).unwrap();
        let request = connection.request(operation);
        let respond = async {
            let Command::Request {
                owner,
                operation: Operation::PageHide { page_id },
                reply,
                ..
            } = commands.recv().await.unwrap()
            else {
                panic!("wrong page operation");
            };
            assert_eq!(page_id, id);
            reply.send(Ok(Value::Null)).unwrap();
            owner
        };
        let (result, owner) = tokio::join!(request, respond);
        assert_eq!(result.unwrap(), Value::Null);
        assert!(commands.try_recv().is_err());
        drop(connection);
        assert!(
            matches!(commands.recv().await,Some(Command::Retire {owner: actual}) if owner==actual)
        );
        assert!(matches!(serde_json::from_value::<Operation>(
            serde_json::json!({"type":"page_hide","pageId":id,"viewId":Uuid::new_v4()})
        ), Ok(Operation::PageHide { page_id }) if page_id == id));
    }

    #[tokio::test]
    async fn media_changes_leave_room_for_selection_loss_and_notify_again_after_delivery() {
        let (events, mut queue) = mpsc::channel(1);
        let connection = Connection::new(None, events);
        let page = Uuid::new_v4();
        let candidate = Uuid::new_v4();
        for _ in 0..128 {
            connection.events.send(ControlEvent::PageMediaChanged { page_id: page });
        }
        connection.events.send(ControlEvent::PageSelectionLost { page_id: page, candidate_id: candidate });
        assert!(matches!(queue.try_recv().unwrap(), ControlEvent::PageSelectionLost { page_id, candidate_id }
            if page_id == page && candidate_id == candidate));
        assert_eq!(connection.media_changes().now_or_never(), Some(BTreeSet::from([page])));
        assert!(futures_util::poll!(Box::pin(connection.media_changes())).is_pending());
        connection.events.send(ControlEvent::PageMediaChanged { page_id: page });
        assert_eq!(connection.media_changes().now_or_never(), Some(BTreeSet::from([page])));
        assert!(futures_util::poll!(Box::pin(connection.overflowed())).is_pending());
    }

    #[tokio::test]
    async fn event_overflow_does_not_silently_lose_retirement() {
        let (events, _queue) = mpsc::channel(1);
        let connection = Connection::new(None, events);
        connection
            .events
            .send(ControlEvent::PageShareRequested { page_id: Uuid::nil() });
        connection
            .events
            .send(ControlEvent::PageClosed { page_id: Uuid::nil() });
        tokio::time::timeout(Duration::from_millis(100), connection.overflowed())
            .await
            .unwrap();
    }
    #[tokio::test]
    async fn page_patch_requires_a_known_change_before_dispatch() {
        let (events, _queue) = mpsc::channel(8);
        let connection = Connection::new(Some(Arc::new(|command| {
            if let Command::Request { operation, reply, .. } = command {
                let Operation::PagePatchCandidate { patch, .. } = operation else { panic!("wrong operation") };
                assert_eq!(serde_json::to_value(patch).unwrap(), serde_json::json!({"position":1.0}));
                reply.send(Ok(Value::Bool(true))).unwrap();
            }
            true
        })), events);
        let id = Uuid::new_v4();
        let operation = |patch: Value| serde_json::from_value(serde_json::json!({
            "type":"page_patch_candidate", "pageId":id, "candidateId":Uuid::new_v4(), "originalPage":true, "patch":patch
        })).unwrap();
        for empty in [serde_json::json!({}), serde_json::json!({"volume":1.5})] {
            assert_eq!(connection.request(operation(empty)).await.unwrap_err().to_string(), "invalid_watch_playback");
        }
        let change = serde_json::json!({"position":1,"headers":{}});
        assert_eq!(connection.request(operation(change)).await.unwrap(), Value::Bool(true));
    }

    #[test]
    fn page_input_is_media_only() {
        assert!(valid_url("https://example.com/watch"));
        assert!(!valid_url("file:///secret"));
        assert!(!valid_url("https://name:password@example.com/"));
        assert!(Patch {
            volume: None,
            muted: None,
            position: None,
            paused: None,
            rate: Some(17.)
        }
        .validate()
        .is_err());
    }
}

fn ensure_dispatch(ok: bool) -> Result<()> {
    if !ok {
        bail!("page_player_unavailable");
    }
    Ok(())
}

#[cfg(test)]
#[path = "app_page/mpd_selection_tests.rs"]
mod mpd_selection_tests;

#[cfg(test)]
#[path = "app_page/indexed_file_tests.rs"]
mod indexed_file_tests;
