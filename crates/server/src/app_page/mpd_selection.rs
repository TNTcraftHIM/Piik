use super::*;
use piik_mpd::MpdSnapshot;
pub(super) struct MpdCatalog {
    pub choice: Uuid,
    pub retain_on_stop: bool,
    _retirement: tokio_util::task::AbortOnDropHandle<()>,
    pub reader: Arc<reader::OriginReader>,
    pub snapshot: Arc<MpdSnapshot>,
}
impl MpdCatalog {
    pub(super) fn current(&self) -> bool {
        let retired = &self.reader.context.retired;
        !*retired.borrow() && retired.has_changed().is_ok()
    }
}
impl Connection {
    pub fn inspect_mpd(
        self: &Arc<Self>,
        page: Uuid,
        candidate_id: Option<Uuid>,
        choice: Uuid,
        read_id: Uuid,
        retain_catalog: bool,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        let (read, cancelled) = self.begin_read(page, read_id)?;
        {
            let mut media = self.media.lock().unwrap();
            ensure!(candidate_id.is_none() || !media.keys().any(|(p,c)| *p == page && c.is_some() && *c != candidate_id), "watch_source_busy");
            let slot = media.entry((page, candidate_id)).or_default();
            ensure!(slot.inspection.is_none(), "watch_read_busy");
            slot.inspection = Some((read_id, cancelled.handle()));
        }
        Ok(async move {
            let connection = &read.connection;
            let (cancel, _) = watch::channel(false);
            let work = async {
                let dispatch = connection
                    .dispatch
                    .as_ref()
                    .ok_or_else(|| anyhow!("page_player_unavailable"))?;
                let (reply, result) = oneshot::channel();
                ensure_dispatch(dispatch(Command::Media {
                    owner: connection.owner,
                    page_id: page, candidate_id,
                    choice_id: choice,
                    indexed: false,
                    reply,
                }))?;
                let (context, _) = result.await?.map_err(anyhow::Error::msg)?;
                ensure!(context.format == Format::Dash, "watch_mpd_unsupported");
                let mut retired = context.retired.clone();
                let (reader, snapshot) =
                    reader::OriginReader::prepare_mpd(context, cancel.subscribe()).await?;
                let tracks = snapshot
                    .choices()
                    .iter()
                    .map(|c| {
                        let mut value = serde_json::to_value(&c.info).unwrap();
                        value["id"] = json!(c.id);
                        value
                    })
                    .collect::<Vec<_>>();
                // A staged candidate's choices are owned by its selection and end with it.
                let mut reply = json!({"sourceId":snapshot.source_id,"tracks":tracks});
                let bytes = serde_json::to_vec(&reply)?.len();
                const LIMIT: usize = 256 * 1024;
                ensure!(bytes <= LIMIT, "watch_resource_limit");
                let retain_on_stop = retain_catalog && candidate_id.is_none()
                    && bytes + br#","retainedOnStop":true"#.len() <= LIMIT;
                if retain_on_stop { reply["retainedOnStop"] = json!(true); }
                ensure!(!*retired.borrow(), "watch_source_retired");
                let mut media = connection.media.lock().unwrap();
                let slot = media
                    .get_mut(&(page, candidate_id))
                    .ok_or_else(|| anyhow!("watch_source_retired"))?;
                ensure!(slot.inspection.as_ref().is_some_and(|(id, _)| *id == read_id), "watch_source_retired");
                // A candidate may become the active slot. Follow this catalog's
                // unique source ID, never a replacement occupying the old slot.
                let source = snapshot.source_id;
                let owner = Arc::downgrade(connection);
                let retirement = tokio::spawn(async move {
                    let _ = retired.wait_for(|value| *value).await;
                    let Some(connection) = owner.upgrade() else { return };
                    connection.media.lock().unwrap().retain(|(id, _), slot| {
                        if *id != page || !slot.mpd.as_ref().is_some_and(|c| c.snapshot.source_id == source) {
                            return true;
                        }
                        slot.mpd = None;
                        slot.active.is_some() || slot.pending.is_some() || slot.inspection.is_some()
                    });
                });
                slot.mpd = Some(Arc::new(MpdCatalog {
                    choice,
                    retain_on_stop,
                    _retirement: tokio_util::task::AbortOnDropHandle::new(retirement),
                    reader,
                    snapshot,
                }));
                Ok(reply)
            };
            let result = Abortable::new(work, cancelled)
                .await
                .map_err(|_| anyhow!("watch_read_cancelled"))
                .and_then(|v| v);
            result
        }
        .boxed())
    }
    pub fn prepare_mpd_media(
        self: &Arc<Self>,
        page: Uuid,
        candidate_id: Option<Uuid>,
        source: Uuid,
        video: Uuid,
        audio: Option<Uuid>,
        automatic: bool,
        host: mpsc::Sender<HostCommand>,
    ) -> Result<BoxFuture<'static, Result<Value>>> {
        let catalog = self
            .media
            .lock()
            .unwrap()
            .get(&(page, candidate_id))
            .and_then(|slot| slot.mpd.clone())
            .ok_or_else(|| anyhow!("watch_source_changed"))?;
        ensure!(catalog.current() && catalog.snapshot.source_id == source, "watch_source_changed");
        let selected = catalog.snapshot.select_tracks(video, audio, automatic)?;
        let anchors = std::iter::once(video).chain(audio).collect();
        self.prepare_selection(page, candidate_id, MediaSelection::Mpd { catalog, selected, anchors }, host)
    }
}
