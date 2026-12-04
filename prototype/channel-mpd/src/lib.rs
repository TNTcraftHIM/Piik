use anyhow::{anyhow, ensure, Result};
use rquickjs::{convert::List, Context, Ctx, Function, Runtime};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use url::Url;
use uuid::Uuid;

pub type Cancelled = Arc<dyn Fn() -> bool + Send + Sync>;
#[derive(Clone, Copy)]
pub struct Limits {
    pub manifest_bytes: usize,
    // Engine engineering budgets; not MPD syntax or a wire contract.
    pub heap_bytes: usize,
    pub stack_bytes: usize,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceInfo {
    #[serde(skip_serializing)]
    indices: Vec<usize>,
    #[serde(skip_serializing)]
    groups: Vec<usize>,
    #[serde(skip_serializing)]
    dimensions: Vec<(Option<u64>, Option<u64>)>,
    pub label: String,
    pub kind: String,
    pub role: String,
    pub mime_type: String,
    pub language: String,
    pub codec: String,
    pub frame_rate: Option<f64>,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub bandwidth: Option<u64>,
}
#[derive(Clone)]
pub struct Choice {
    pub id: Uuid,
    pub info: ChoiceInfo,
}
#[derive(Clone, Deserialize, Serialize)]
pub struct ByteRange {
    pub offset: u64,
    pub length: u64,
}
#[derive(Clone, Deserialize, Serialize)]
pub struct ResourceRecipe {
    pub url: String,
    pub range: Option<ByteRange>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRecipe {
    pub resource: ResourceRecipe,
    pub initialization: Option<ResourceRecipe>,
    pub duration: f64,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTrack {
    pub index_resource: Option<ResourceRecipe>,
    pub index_init: Option<ResourceRecipe>,
    pub segments: Vec<SegmentRecipe>,
}
impl ResolvedTrack {
    pub fn resources(&self) -> impl Iterator<Item = &ResourceRecipe> {
        self.index_resource
            .iter()
            .chain(self.index_init.iter())
            .chain(
                self.segments
                    .iter()
                    .flat_map(|s| std::iter::once(&s.resource).chain(s.initialization.iter())),
            )
    }
}
pub struct MpdSnapshot {
    pub source_id: Uuid,
    xml: String,
    base: Url,
    choices: Vec<Choice>,
    limits: Limits,
}
impl MpdSnapshot {
    pub fn inspect(
        source_id: Uuid,
        xml: String,
        base: Url,
        limits: Limits,
        cancelled: Cancelled,
    ) -> Result<Self> {
        let result: String = invoke("inspectMpd", limits, &cancelled, |inspect| {
            Ok(inspect.call((xml.as_str(), base.as_str()))?)
        })?;
        let infos: Vec<ChoiceInfo> =
            serde_json::from_str(&result).map_err(|_| anyhow!("watch_mpd_invalid"))?;
        ensure!(!infos.is_empty(), "watch_mpd_unsupported");
        let choices = infos
            .into_iter()
            .map(|info| Choice {
                id: Uuid::new_v4(),
                info,
            })
            .collect();
        Ok(Self {
            source_id,
            xml,
            base,
            choices,
            limits,
        })
    }
    pub fn choices(&self) -> &[Choice] {
        &self.choices
    }
    /// Resolve the selected logical tracks against the same source snapshot in every Period.
    pub fn select_tracks(&self, video: Uuid, audio: Option<Uuid>, automatic: bool) -> Result<Vec<Uuid>> {
        let mut selected = Vec::new();
        for (id, kind) in std::iter::once((video, "video")).chain(audio.map(|id| (id, "audio"))) {
            let anchor = self.choices.iter().find(|c| c.id == id && c.info.kind == kind)
                .ok_or_else(|| anyhow!("watch_source_changed"))?;
            selected.push(anchor.id);
            if automatic {
                selected.extend(self.choices.iter().filter(|c| {
                    c.id != id && c.info.kind == kind && c.info.groups == anchor.info.groups
                        && c.info.language == anchor.info.language && c.info.role == anchor.info.role
                        && (kind != "video" || c.info.dimensions.iter().zip(&anchor.info.dimensions)
                            .all(|(size, limit)| matches!((size, limit),
                                ((Some(w), Some(h)), (Some(max_w), Some(max_h))) if w <= max_w && h <= max_h)))
                }).map(|c| c.id));
            }
        }
        Ok(selected)
    }
    /// A failed projection drops its private resource bindings before another can be admitted.
    pub fn project_for_playback<T>(
        &self,
        selected: &[Uuid],
        anchors: &[Uuid],
        cancelled: Cancelled,
        bind: impl Fn(&[ResolvedTrack]) -> Result<(BTreeMap<String, Uuid>, T)>,
    ) -> Result<(T, String)> {
        let project = |ids: &[Uuid]| self.project_selected(ids, cancelled.clone(), &bind);
        match project(selected) {
            Err(error) if selected != anchors && matches!(error.to_string().as_str(),
                "watch_manifest_limit" | "watch_resource_limit") => {
                ensure!(!cancelled(), "watch_source_retired");
                project(anchors)
            }
            result => result,
        }
    }

    fn project_selected<T>(
        &self,
        ids: &[Uuid],
        cancelled: Cancelled,
        bind: impl FnOnce(&[ResolvedTrack]) -> Result<(BTreeMap<String, Uuid>, T)>,
    ) -> Result<(T, String)> {
        let mut indices = Vec::new();
        for id in ids {
            let choice = self
                .choices
                .iter()
                .find(|choice| choice.id == *id)
                .ok_or_else(|| anyhow!("watch_source_changed"))?;
            indices.extend_from_slice(&choice.info.indices);
        }
        let selected = serde_json::to_string(&indices)?;
        let (resources, output): (T, String) = invoke("prepareMpd", self.limits, &cancelled, |prepare| {
            let List((recipes, project)): List<(String, Function)> =
                prepare.call((self.xml.as_str(), self.base.as_str(), selected))?;
            let (bindings, resources) = {
                let tracks: Vec<ResolvedTrack> =
                    serde_json::from_str(&recipes).map_err(|_| anyhow!("watch_mpd_invalid"))?;
                drop(recipes);
                validate_tracks(&tracks)?;
                ensure!(!cancelled(), "watch_source_retired");
                let (ids, resources) = bind(&tracks)?;
                drop(tracks);
                ensure!(!cancelled(), "watch_source_retired");
                (serde_json::to_string(&ids)?, resources)
            };
            Ok((resources, project.call((bindings,))?))
        })?;
        ensure!(
            output.len() <= self.limits.manifest_bytes,
            "watch_manifest_limit"
        );
        Ok((resources, output))
    }
}
fn validate_tracks(tracks: &[ResolvedTrack]) -> Result<()> {
    for track in tracks {
        for segment in &track.segments {
            ensure!(
                segment.duration.is_finite() && segment.duration > 0.0,
                "watch_mpd_invalid"
            );
        }
        for resource in track.resources() {
            let url = Url::parse(&resource.url).map_err(|_| anyhow!("watch_mpd_invalid"))?;
            ensure!(
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none(),
                "watch_resource_unavailable"
            );
            if let Some(range) = &resource.range {
                ensure!(
                    range.length > 0 && range.offset.checked_add(range.length).is_some(),
                    "invalid_watch_range"
                );
            }
        }
    }
    Ok(())
}
fn invoke<T>(
    name: &str,
    limits: Limits,
    cancelled: &Cancelled,
    run: impl FnOnce(Function<'_>) -> Result<T>,
) -> Result<T> {
    ensure!(!cancelled(), "watch_source_retired");
    let runtime = Runtime::new().map_err(|_| anyhow!("watch_mpd_engine_unavailable"))?;
    runtime.set_memory_limit(limits.heap_bytes);
    runtime.set_max_stack_size(limits.stack_bytes);
    let stop = cancelled.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || stop())));
    let context = Context::full(&runtime).map_err(|_| anyhow!("watch_mpd_engine_unavailable"))?;
    #[cfg(test)]
    let weak = runtime.weak();
    let result = context.with(|ctx| {
        let result = load_resolver(&ctx, name)
            .map_err(anyhow::Error::from)
            .and_then(run);
        result.map_err(|error| {
            if !error.is::<rquickjs::Error>() {
                return error;
            }
            // JS exceptions may contain source URLs. Only fixed codes cross this boundary.
            let exception = ctx.catch();
            let message = exception
                .as_object()
                .and_then(|o| o.get::<_, String>("message").ok());
            if message.as_deref() == Some("unsupported_mpd") {
                anyhow!("watch_mpd_unsupported")
            } else {
                anyhow!("watch_mpd_invalid")
            }
        })
    });
    drop(context);
    drop(runtime);
    #[cfg(test)]
    assert!(
        weak.try_ref().is_none(),
        "operation retained its JS runtime"
    );
    ensure!(!cancelled(), "watch_source_retired");
    result
}
fn load_resolver<'js>(ctx: &Ctx<'js>, name: &str) -> rquickjs::Result<Function<'js>> {
    let join = Function::new(ctx.clone(), |value: String, base: String| -> String {
        let base = Url::parse(&base).ok();
        match Url::options().base_url(base.as_ref()).parse(&value) {
            Ok(url) => {
                serde_json::json!({"href":url.as_str(),"protocol":format!("{}:",url.scheme())})
                    .to_string()
            }
            Err(_) => "null".into(),
        }
    })?;
    ctx.globals().set("__joinURL", join)?;
    ctx.eval::<(), _>(
        r#"
            globalThis.window = globalThis;
            globalThis.URL = class {
                constructor(value, base) {
                    const url = JSON.parse(__joinURL(
                        String(value), base ? String(base) : ''
                    ));
                    if (!url) throw Error('invalid_url');
                    Object.assign(this, url);
                }
                toString() {
                    return this.href;
                }
            };
        "#,
    )?;
    ctx.eval::<(), _>(include_str!("resolver.js"))?;
    ctx.globals().get(name)
}
#[cfg(test)]
mod tests;
