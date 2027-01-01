//! Response facts are intersected with the selected frame's observed resources.
use crate::app::page::{self, Format};
use crate::app::ControlEvent;
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    rc::Rc,
};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;
use webview2_com::{
    GetCookiesCompletedHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_2,
    WebResourceResponseReceivedEventHandler,
};
use windows_core::{Interface, PCWSTR, PWSTR};
use wry::{WebView, WebViewExtWindows};

#[derive(Clone)]
pub struct Choice {
    pub request: Option<std::sync::Arc<page::ObservedRequestContext>>,
    pub file: Option<page::IndexedFile>,
    pub id: Uuid,
    pub url: String,
    pub format: Format,
    pub size: Option<u64>,
    mime_type: String,
    direct: bool,
    indexed: bool,
    /// Its place in the page's own order: the player's address, then the order of loading.
    order: usize,
}
type ResponseFact = (
    Format,
    Option<u64>,
    String,
    Option<std::sync::Arc<page::ObservedRequestContext>>,
);
#[derive(Default)]
struct Frame {
    ancestors: Vec<Uuid>,
    resources: VecDeque<FrameResource>,
    pending: VecDeque<String>,
}
// Once frame timing and a response match, the frame owns the evidence for this URL.
struct FrameResource {
    // The frame reported the first URL. Later entries are observed redirect targets.
    path: Vec<String>,
    fact: Option<ResponseFact>,
}
impl FrameResource {
    fn url(&self) -> &str { &self.path[0] }
}
impl Choice {
    pub fn source_url(&self) -> &str {
        self.request
            .as_ref()
            .map(|request| request.url.as_str())
            .unwrap_or(&self.url)
    }
}
pub struct Media {
    observed: VecDeque<(String, ResponseFact)>,
    redirects: VecDeque<(String, String)>,
    frames: BTreeMap<Uuid, Frame>,
    pending: Option<(Uuid, Projection)>,
    active: Projection,
}
pub struct Projection {
    choices: BTreeMap<Uuid, Choice>,
    // Last requested projection; Page remains the authority for the selected frame.
    observation: Option<(Uuid, String, Value)>,
    pub retired: watch::Sender<bool>,
}
impl Default for Media {
    fn default() -> Self {
        Self {
            observed: VecDeque::new(),
            redirects: VecDeque::new(),
            frames: BTreeMap::new(),
            pending: None,
            active: Projection::default(),
        }
    }
}
impl Default for Projection {
    fn default() -> Self {
        Self {
            choices: BTreeMap::new(),
            observation: None,
            retired: watch::channel(false).0,
        }
    }
}
impl Drop for Projection {
    fn drop(&mut self) {
        self.retired.send_replace(true);
    }
}
impl std::ops::Deref for Media {
    type Target = Projection;
    fn deref(&self) -> &Projection { &self.active }
}
impl std::ops::DerefMut for Media {
    fn deref_mut(&mut self) -> &mut Projection { &mut self.active }
}
impl Media {
    pub fn candidate_sources(&mut self, id: Uuid, frame: Uuid, current: &str) -> Value {
        let fact = self.response(current);
        if self.pending_candidate() != Some(id) {
            self.pending = Some((id, Projection::default()));
        }
        self.pending.as_mut().unwrap().1.sources(frame, current, self.frames.get(&frame), fact)
    }
    pub fn cancel_candidate(&mut self, id: Uuid) {
        if self.pending.as_ref().is_some_and(|(key, _)| *key == id) { self.pending = None; }
    }
    pub fn pending_candidate(&self) -> Option<Uuid> {
        self.pending.as_ref().map(|(id, _)| *id)
    }
    pub fn candidate_lifetime(&self, id: Uuid) -> Option<watch::Receiver<bool>> {
        self.pending.as_ref().filter(|(key, _)| *key == id)
            .map(|(_, projection)| projection.retired.subscribe())
    }
    pub fn commit_candidate(&mut self, id: Uuid) {
        if self.pending.as_ref().is_some_and(|(key, _)| *key == id) {
            self.active = self.pending.take().unwrap().1;
        }
    }
    pub fn candidate_choice(&mut self, id: Uuid, choice: Uuid, indexed: bool) -> Option<(Choice, watch::Receiver<bool>)> {
        let (_, projection) = self.pending.as_mut().filter(|(key, _)| *key == id)?;
        Some((projection.choice(choice, indexed)?, projection.retired.subscribe()))
    }
    pub fn reset(&mut self) {
        *self = Self::default();
    }
    pub fn clear_selection(&mut self) {
        self.active = Projection::default();
    }
    pub fn frame(&mut self, id: Uuid, ancestors: Vec<Uuid>, urls: Vec<String>) -> bool {
        let frame = self.frames.entry(id).or_default();
        frame.ancestors = ancestors;
        for url in urls.into_iter().filter(|v| page::valid_url(v)).take(128) {
            if !frame.resources.iter().any(|resource| resource.url() == url) {
                frame.pending.retain(|old| old != &url);
                frame.pending.push_back(url);
                if frame.pending.len() > 128 {
                    frame.pending.pop_front();
                }
            }
        }
        self.match_frames(None)
    }
    pub fn remove_frame(&mut self, id: Uuid) {
        if self.pending.as_ref().and_then(|(_, p)| p.observation.as_ref()).is_some_and(|(frame, _, _)| {
            *frame == id || self.frames.get(frame).is_some_and(|state| state.ancestors.contains(&id))
        }) { self.pending = None; }
        if self.observation.as_ref().is_some_and(|(frame, _, _)| {
            *frame == id
                || self
                    .frames
                    .get(frame)
                    .is_some_and(|state| state.ancestors.contains(&id))
        }) {
            self.observation = None;
            self.choices.clear();
        }
        self.frames
            .retain(|frame, state| *frame != id && !state.ancestors.contains(&id));
    }
    fn observe_response(&mut self, url: String, fact: ResponseFact) -> bool {
        self.redirects.retain(|(old, _)| old != &url);
        self.observed.retain(|(old, _)| old != &url);
        self.observed.push_back((url.clone(), fact));
        let changed = self.match_frames(Some(&url));
        if self.observed.len() > 128 {
            // Keep manifests for late frame observations when media segments arrive.
            let index = self.observed.iter().position(|(_, fact)| fact.0 == Format::File)
                .unwrap_or(self.observed.len() - 1);
            self.observed.remove(index);
        }
        changed
    }
    fn observe_redirect(&mut self, url: String, target: String) -> bool {
        self.observed.retain(|(old, _)| old != &url);
        self.redirects.retain(|(old, _)| old != &url);
        self.redirects.push_back((url.clone(), target));
        let changed = self.match_frames(Some(&url));
        if self.redirects.len() > 128 {
            let index = self.redirects.iter().position(|(key, _)| !self.is_playlist(key))
                .unwrap_or(self.redirects.len() - 1);
            self.redirects.remove(index);
        }
        changed
    }
    fn is_playlist(&self, url: &str) -> bool {
        self.response(url)
            .is_some_and(|fact| fact.0 != Format::File)
    }
    fn match_frames(&mut self, changed_url: Option<&str>) -> bool {
        let mut frames = std::mem::take(&mut self.frames);
        for (frame_id, frame) in &mut frames {
            let current = |url: &str| self.active.observation.iter()
                .chain(self.pending.iter().filter_map(|(_, projection)| projection.observation.as_ref()))
                .any(|(id, source, _)| id == frame_id && source == url);
            if let Some(changed) = changed_url {
                for resource in &mut frame.resources {
                    if let Some(index) = resource.path.iter().position(|key| key == changed) {
                        if resource.path.get(index + 1).is_some_and(|next|
                            self.redirects.iter().any(|(from, to)| from == changed && to == next)) {
                            continue;
                        }
                        resource.path.truncate(index + 1);
                        let mut redirects = Vec::new();
                        resource.fact = self.resolve(changed, index, |target| redirects.push(target.to_owned()));
                        resource.path.extend(redirects);
                    }
                }
            }
            let mut unmatched = VecDeque::new();
            for url in frame.pending.drain(..) {
                let mut redirects = Vec::new();
                let Some(fact) = self.resolve(&url, 0, |target| redirects.push(target.to_owned())) else {
                    unmatched.push_back(url);
                    continue;
                };
                let mut path = vec![url];
                path.extend(redirects);
                if frame.resources.len() >= 128 {
                    let Some(index) = frame
                        .resources
                        .iter()
                        .position(|resource| !current(resource.url()) && resource.fact.as_ref().is_none_or(|fact| fact.0 == Format::File))
                        .or_else(|| {
                            if current(&path[0]) {
                                frame.resources.iter().position(|resource| !current(resource.url()))
                            } else { None }
                        })
                    else {
                        continue;
                    };
                    frame.resources.remove(index);
                }
                frame.resources.push_back(FrameResource { path, fact: Some(fact) });
            }
            frame.pending = unmatched;
        }
        self.frames = frames;
        let pending = self.pending.as_mut().and_then(|(id, projection)| {
            projection.observation.take().map(|observation| (*id, observation))
        });
        let changed = pending.is_some_and(|(id, (frame, current, previous))| {
            self.candidate_sources(id, frame, &current) != previous
        });
        let Some((frame, current, previous)) = self.observation.take() else {
            return changed;
        };
        self.sources(frame, &current) != previous || changed
    }
    fn response(&self, url: &str) -> Option<ResponseFact> {
        self.resolve(url, 0, |_| {})
    }
    fn resolve<'a>(&'a self, mut url: &'a str, followed: usize, mut redirect: impl FnMut(&str)) -> Option<ResponseFact> {
        // Match the HTTP reader's existing redirect limit.
        for hops in followed..=10 {
            if let Some((_, fact)) = self.observed.iter().find(|(key, _)| key == url) {
                return Some(fact.clone());
            }
            if hops == 10 { break; }
            url = &self.redirects.iter().find(|(key, _)| key == url)?.1;
            redirect(url);
        }
        None
    }
    pub fn sources(&mut self, frame: Uuid, current: &str) -> Value {
        let fact = self.response(current);
        self.active.sources(frame, current, self.frames.get(&frame), fact)
    }
}
impl Projection {
    fn sources(&mut self, frame_id: Uuid, current: &str, frame: Option<&Frame>, current_fact: Option<ResponseFact>) -> Value {
        // Keep frame resources available for explicit preview in observation order.
        let mut found: Vec<(String, ResponseFact, bool, bool)> = Vec::new();
        let frame_fact = |url: &str| frame.and_then(|frame| frame.resources.iter()
            .find(|resource| resource.url() == url)).and_then(|resource| resource.fact.clone());
        if let Some(fact) = frame_fact(current).or(current_fact) {
            if fact.0 != Format::File || fact.1.is_some() {
                found.push((current.to_owned(), fact, true, false));
            }
        }
        if let Some(frame) = frame {
            for resource in &frame.resources {
                let url = &resource.path[0];
                if let Some(fact) = &resource.fact {
                    let (format, size) = (fact.0, fact.1);
                    let direct = format == Format::Hls || format == Format::Dash;
                    let indexed = format == Format::File
                        && size.is_some_and(|size| size > 0 && size <= 9_007_199_254_740_991);
                    if direct || indexed {
                        let index = match found.iter().position(|(known, ..)| known == url) {
                            Some(index) => index,
                            None => {
                                found.push((url.clone(), fact.clone(), false, false));
                                found.len() - 1
                            }
                        };
                        found[index].2 |= direct;
                        found[index].3 |= indexed;
                    }
                }
            }
        }
        self.choices
            .retain(|_, choice| found.iter().any(|(url, ..)| *url == choice.url));
        for choice in self.choices.values_mut() {
            choice.direct = false;
            choice.indexed = false;
        }
        for (order, (url, (format, size, mime_type, request), direct, indexed)) in found.into_iter().enumerate() {
            let previous = self.choices.values().find(|choice| {
                choice.url == url && (choice.file.is_none() || (choice.format == format
                    && choice.size == size && choice.request == request))
            });
            let (id, file) = previous
                .map(|choice| (choice.id, choice.file.clone()))
                .unwrap_or_else(|| (Uuid::new_v4(), None));
            self.choices.insert(
                id,
                Choice {
                    file,
                    id,
                    url,
                    format,
                    size,
                    mime_type,
                    request,
                    direct,
                    indexed,
                    order,
                },
            );
        }
        self.choices
            .retain(|_, choice| choice.direct || choice.indexed);
        let mut ordered: Vec<&Choice> = self.choices.values().collect();
        ordered.sort_by_key(|choice| choice.order);
        let name = |choice: &Choice| {
            url::Url::parse(&choice.url)
                .ok()
                .map(|url| {
                    url.path()
                        .rsplit('/')
                        .next()
                        .unwrap_or("Video")
                        .chars()
                        .take(256)
                        .collect::<String>()
                })
                .unwrap_or_else(|| "Video".into())
        };
        let hostname = |choice: &Choice| {
            url::Url::parse(choice.source_url())
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .unwrap_or_default()
        };
        let current_choice = ordered.iter().find(|choice| choice.url == current);
        let value = json!({
            "currentChoiceId": current_choice.map(|choice| choice.id),
            "currentURL": (current_choice.is_none() && page::valid_url(current)).then_some(current),
            "choices": ordered.iter().filter(|choice| choice.direct && choice.format != Format::Dash).map(|c|json!({"id":c.id,"order":c.order,"displayURL":c.url,"name":name(c),"format":c.format})).collect::<Vec<_>>(),
            "mpdCandidates": ordered.iter().filter(|c| c.format == Format::Dash).map(|c|json!({"id":c.id,"order":c.order,"name":name(c),"hostname":hostname(c)})).collect::<Vec<_>>(),
            "indexedCandidates": ordered.iter().filter(|choice| choice.indexed).map(|c|json!({"id":c.id,"order":c.order,"name":name(c),"hostname":hostname(c),"mimeType":c.mime_type,"totalSize":c.size})).collect::<Vec<_>>()
        });
        self.observation = Some((frame_id, current.to_owned(), value.clone()));
        value
    }
    pub fn choice(&mut self, id: Uuid, indexed: bool) -> Option<Choice> {
        let choice = self.choices
            .get_mut(&id)
            .filter(|choice| {
                if indexed {
                    choice.indexed
                } else {
                    choice.direct
                }
            })?;
        if indexed {
            choice.file.get_or_insert_with(Default::default);
        }
        Some(choice.clone())
    }
}

fn response_format(mime: &str, uri: &str) -> Option<Format> {
    if mime == "application/dash+xml" {
        return Some(Format::Dash);
    }
    // RFC 8216 also identifies playlists by their URL path.
    if matches!(mime, "" | "application/octet-stream")
        && url::Url::parse(uri).is_ok_and(|url| url.path().ends_with(".m3u8"))
    {
        return Some(Format::Hls);
    }
    if matches!(
        mime,
        "application/vnd.apple.mpegurl"
            | "application/x-mpegurl"
            | "audio/mpegurl"
            | "audio/x-mpegurl"
    ) {
        Some(Format::Hls)
    } else if mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime == "application/octet-stream"
    {
        // Generic binary responses are candidates; the metadata reader proves their media format.
        Some(Format::File)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_direct_choices_survive_unrelated_response_and_redirect_observations() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let preview_frame = Uuid::new_v4();
        let preview = Uuid::new_v4();
        let current = "https://page.test/movie.mp4";
        let next = "https://page.test/next.mp4";
        let final_url = "https://cdn.test/next.mp4";
        let fact = (Format::File, Some(1000), "video/mp4".into(), None);
        media.observe_response(current.into(), fact.clone());
        media.observe_redirect(next.into(), final_url.into());
        media.observe_response(final_url.into(), fact.clone());
        media.frame(frame, vec![], vec![current.into()]);
        media.frame(preview_frame, vec![], vec![next.into()]);
        let selected = media.sources(frame, current)["currentChoiceId"].clone();
        let pending = media.candidate_sources(preview, preview_frame, next)["currentChoiceId"].clone();
        assert!(selected.is_string() && pending.is_string());
        for i in 0..129 {
            let asset = format!("https://unrelated.test/{i}.mp4");
            let alias = format!("https://unrelated.test/{i}");
            media.observe_redirect(alias.clone(), asset.clone());
            media.observe_response(asset, fact.clone());
            media.frame(frame, vec![], vec![alias.clone()]);
            media.frame(preview_frame, vec![], vec![alias]);
        }
        for (catalog, id) in [
            (media.sources(frame, current), selected),
            (media.candidate_sources(preview, preview_frame, next), pending),
        ] {
            assert_eq!(catalog["currentChoiceId"], id);
            assert!(catalog["indexedCandidates"].as_array().unwrap().iter().any(|c| c["id"] == id));
        }
        media.cancel_candidate(preview);
        media.clear_selection();
        media.observe_redirect("https://unrelated.test/end".into(), "https://unrelated.test/new".into());
        for i in 0..129 {
            media.observe_response(format!("https://unrelated.test/after/{i}"), fact.clone());
        }
        assert!(media.response(current).is_none() && media.response(next).is_none());
    }

    #[test]
    fn frame_owned_blob_choice_survives_history_churn_between_metadata_requests() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let candidate = Uuid::new_v4();
        let blob = "blob:https://page.test/selected";
        let url = "https://page.test/selected.mp4";
        let fact = (Format::File, Some(1000), "video/mp4".into(), None);
        media.observe_response(url.into(), fact.clone());
        media.frame(frame, vec![], vec![url.into()]);
        let projection = media.candidate_sources(candidate, frame, blob);
        let id: Uuid = serde_json::from_value(projection["indexedCandidates"][0]["id"].clone()).unwrap();
        let (first, retired) = media.candidate_choice(candidate, id, true).unwrap();
        for i in 0..129 {
            media.observe_response(format!("https://page.test/{i}.mp4"), fact.clone());
        }
        assert!(!*retired.borrow() && first.file.is_some());
        assert!(media.candidate_choice(candidate, id, true).is_some());
        media.remove_frame(frame);
        assert!(*retired.borrow());
        assert!(media.candidate_choice(candidate, id, true).is_none());
    }
    #[test]
    fn all_observed_choices_belong_to_their_frame() {
        let mut media = Media::default();
        let mut frames = Vec::new();
        for _ in 0..65 {
            let frame = Uuid::new_v4();
            media.frame(frame, vec![], vec![]);
            frames.push(frame);
        }
        let frame = *frames.last().unwrap();
        let mut urls = Vec::new();
        for i in 0..33 {
            for (format, ext, size, mime) in [
                (Format::Hls, "m3u8", None, "application/vnd.apple.mpegurl"),
                (Format::File, "mp4", Some(1024), "video/mp4"),
            ] {
                let url = format!("https://media.test/{i}.{ext}");
                media.observe_response(url.clone(), (format, size, mime.into(), None));
                urls.push(url);
            }
        }
        media.frame(frame, vec![], urls);
        let choices = media.sources(frame, "blob:current");
        assert_eq!(choices["choices"].as_array().unwrap().len(), 33);
        assert_eq!(choices["indexedCandidates"].as_array().unwrap().len(), 33);
        media.remove_frame(frame);
        assert!(media.sources(frame, "blob:current")["choices"].as_array().unwrap().is_empty());
        assert!(media.frames.contains_key(&frames[0]));
    }

    #[test]
    fn selection_preserves_preloaded_candidates_in_the_same_view() {
        let mut media = Media::default();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let first_url = "https://media.test/first.mpd";
        let second_url = "https://media.test/second.mpd";
        for (frame, url) in [(first, first_url), (second, second_url)] {
            media.observe_response(
                url.into(),
                (Format::Dash, None, "application/dash+xml".into(), None),
            );
            media.frame(frame, vec![], vec![url.into()]);
        }
        let before = media.sources(first, "blob:first");
        let old_id = Uuid::parse_str(before["mpdCandidates"][0]["id"].as_str().unwrap()).unwrap();
        let old_reader = media.retired.subscribe();

        let candidate = Uuid::new_v4();
        let preview = media.candidate_sources(candidate, second, "blob:second");
        let id = Uuid::parse_str(preview["mpdCandidates"][0]["id"].as_str().unwrap()).unwrap();
        let (_, cancelled) = media.candidate_choice(candidate, id, false).unwrap();
        media.cancel_candidate(candidate);
        assert!(*cancelled.borrow());
        assert!(!*old_reader.borrow());
        assert_eq!(media.choice(old_id, false).unwrap().url, first_url);
        let preview = media.candidate_sources(candidate, second, "blob:second");
        let id = Uuid::parse_str(preview["mpdCandidates"][0]["id"].as_str().unwrap()).unwrap();
        let (_, next_reader) = media.candidate_choice(candidate, id, false).unwrap();
        media.commit_candidate(candidate);
        assert!(!*next_reader.borrow());
        assert!(*old_reader.borrow());
        assert!(!*media.retired.borrow());
        assert!(media.choice(old_id, false).is_none());
        let after = media.sources(second, "blob:second");
        let new_id = Uuid::parse_str(after["mpdCandidates"][0]["id"].as_str().unwrap()).unwrap();
        assert_eq!(media.choice(new_id, false).unwrap().url, second_url);
    }

    #[test]
    fn mpd_choices_are_observed_opaque_candidates_not_direct_urls() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let other = Uuid::new_v4();
        let url = "https://media.test/master.mpd?grant=private";
        media.observe_response(
            url.into(),
            (Format::Dash, None, "application/dash+xml".into(), None),
        );
        media.frame(frame, vec![], vec![url.into()]);
        media.frame(other, vec![], vec![]);
        let value = media.sources(frame, "blob:owned");
        assert_eq!(value["mpdCandidates"].as_array().unwrap().len(), 1);
        assert!(value["choices"].as_array().unwrap().is_empty());
        assert!(value["indexedCandidates"].as_array().unwrap().is_empty());
        assert!(!value.to_string().contains("grant="));
        assert!(!value.to_string().contains("https://"));
        let id = Uuid::parse_str(value["mpdCandidates"][0]["id"].as_str().unwrap()).unwrap();
        assert_eq!(media.choice(id, false).unwrap().format, Format::Dash);
        assert!(media.sources(other, "blob:other")["mpdCandidates"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn redirected_choice_uses_the_observed_final_request_context_privately() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let alias = "https://page.test/media";
        let final_url = "https://cdn.test/movie.mp4?grant=private";
        let request = std::sync::Arc::new(page::ObservedRequestContext {
            url: url::Url::parse(final_url).unwrap(),
            referer: Some("https://page.test/".parse().unwrap()),
            user_agent: Some("Owned browser".parse().unwrap()),
        });
        let direct = (Format::File, Some(500), "video/mp4".to_owned(), None);
        media.observe_response(alias.into(), direct.clone());
        media.frame(frame, vec![], vec![alias.into()]);
        media.observe_redirect(alias.into(), final_url.into());
        assert!(media.response(alias).is_none());
        media.observe_response(
            final_url.into(),
            (
                Format::File,
                Some(1000),
                "video/mp4".into(),
                Some(request.clone()),
            ),
        );

        let value = media.sources(frame, alias);
        let id = Uuid::parse_str(value["choices"][0]["id"].as_str().unwrap()).unwrap();
        let choice = media.choice(id, false).unwrap();
        assert_eq!(choice.source_url(), final_url);
        assert!(std::sync::Arc::ptr_eq(
            choice.request.as_ref().unwrap(),
            &request
        ));
        assert_eq!(value["choices"][0]["displayURL"], alias);
        assert_eq!(value["indexedCandidates"][0]["hostname"], "cdn.test");
        assert!(!value.to_string().contains("grant=private"));
        assert!(!value.to_string().contains("Owned browser"));
        assert_eq!(choice.size, Some(1000));
        media.sources(frame, alias);
        assert!(media.choice(id, true).is_some());
        let mut changed = (*request).clone();
        changed.user_agent = Some("Updated browser".parse().unwrap());
        media.observe_response(final_url.into(), (
            Format::File, Some(1000), "video/mp4".into(), Some(std::sync::Arc::new(changed)),
        ));
        assert!(media.choice(id, true).is_none());
        media.observe_response(alias.into(), direct);
        let restored = media.sources(frame, alias);
        let id = Uuid::parse_str(restored["choices"][0]["id"].as_str().unwrap()).unwrap();
        let choice = media.choice(id, false).unwrap();
        assert_eq!(choice.size, Some(500));
        assert_eq!(choice.source_url(), alias);
        assert!(choice.request.is_none());
        assert!(!media.redirects.iter().any(|(old, _)| old == alias));
    }

    #[test]
    fn generic_binary_candidates_keep_exact_source_identity_and_private_urls() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let first = "https://first.test/same.m4s?grant=first-private";
        let second = "https://second.test/same.m4s?grant=second-private";
        let unrelated = "https://other.test/same.m4s?grant=other-private";
        media.frame(frame, vec![], vec![first.into(), second.into()]);
        media.frame(sibling, vec![], vec![unrelated.into()]);
        media.sources(frame, "blob:owned");
        for (url, mime) in [
            (first, "video/mp4"),
            (second, "application/octet-stream"),
            (unrelated, "application/octet-stream"),
        ] {
            media.observe_response(
                url.into(),
                (
                    response_format(mime, url).unwrap(),
                    Some(28295780),
                    mime.into(),
                    None,
                ),
            );
        }
        let value = media.sources(frame, "blob:owned");
        assert!(value["choices"].as_array().unwrap().is_empty());
        let candidates = value["indexedCandidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 2);
        let binary = candidates
            .iter()
            .find(|c| c["hostname"] == "second.test")
            .unwrap();
        assert_eq!(binary["mimeType"], "application/octet-stream");
        assert_eq!(candidates[0]["name"], candidates[1]["name"]);
        assert_ne!(candidates[0]["id"], candidates[1]["id"]);
        let id = Uuid::parse_str(binary["id"].as_str().unwrap()).unwrap();
        assert_eq!(media.choice(id, true).unwrap().source_url(), second);
        assert!(!value.to_string().contains("grant"));
        assert!(!value.to_string().contains("https://"));
        // A generic binary response still needs a known, positive, Browser-safe size.
        for size in [None, Some(0), Some(9_007_199_254_740_992)] {
            media.observe_response(
                second.into(),
                (Format::File, size, "application/octet-stream".into(), None),
            );
            assert_eq!(
                media.sources(frame, "blob:owned")["indexedCandidates"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
        }
        for mime in [
            "application/json",
            "text/html",
            "",
            "application/octet-streamish",
        ] {
            assert!(response_format(mime, first).is_none());
        }
        assert_eq!(
            response_format("application/vnd.apple.mpegurl", first),
            Some(Format::Hls)
        );
    }

    #[test]
    fn generic_or_untyped_playlist_path_is_an_hls_choice_for_a_blob_player() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let uri = "https://media.test/movie.m3u8?v=1";
        media.frame(frame, vec![], vec![uri.into()]);
        for mime in ["application/octet-stream", ""] {
            let format = response_format(mime, uri).unwrap();
            media.observe_response(uri.into(), (format, Some(116), mime.into(), None));
            let sources = media.sources(frame, "blob:owned");
            assert_eq!(sources["choices"][0]["format"], "hls");
            assert!(sources["indexedCandidates"].as_array().unwrap().is_empty());
        }
        let mp4 = "https://media.test/movie.mp4?next=.m3u8";
        assert_eq!(
            response_format("application/octet-stream", mp4),
            Some(Format::File)
        );
        assert_eq!(response_format("", "https://media.test/MOVIE.M3U8"), None);
        assert_eq!(response_format("video/mp4", uri), Some(Format::File));
        assert_eq!(
            response_format("application/dash+xml", uri),
            Some(Format::Dash)
        );
        assert_eq!(response_format("text/html", uri), None);
    }

    #[test]
    fn choices_keep_the_order_the_page_loaded_them_after_its_own_address() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        // Named so that neither the alphabet nor a random id gives this order.
        let urls = [
            "https://media.test/z-master.m3u8",
            "https://media.test/m-video-720.m3u8",
            "https://media.test/a-audio.m3u8",
        ];
        media.frame(frame, vec![], urls.iter().map(|url| (*url).into()).collect());
        for url in urls {
            media.observe_response(url.into(), (Format::Hls, Some(116), "application/vnd.apple.mpegurl".into(), None));
        }
        let listed = |sources: &Value| -> Vec<String> {
            sources["choices"].as_array().unwrap().iter().map(|choice| choice["displayURL"].as_str().unwrap().to_owned()).collect()
        };
        for _ in 0..3 {
            let observed = media.sources(frame, "blob:owned");
            assert_eq!(listed(&observed), urls);
            assert!(observed["currentChoiceId"].is_null());
            let selected = media.sources(frame, urls[1]);
            assert_eq!(selected["currentChoiceId"], selected["choices"][0]["id"]);
            assert_eq!(selected["choices"][0]["displayURL"], urls[1]);
        }
        let own = "https://media.test/film.mp4";
        let unobserved = media.sources(frame, own);
        assert_eq!(unobserved["currentURL"], own);
        assert!(unobserved["currentChoiceId"].is_null());
        media.observe_response(own.into(), (Format::File, Some(4096), "video/mp4".into(), None));
        assert_eq!(listed(&media.sources(frame, own)), [own, urls[0], urls[1], urls[2]]);
        let mpd = "https://media.test/film.mpd";
        media.observe_response(mpd.into(), (Format::Dash, Some(512), "application/dash+xml".into(), None));
        let sources = media.sources(frame, mpd);
        assert_eq!(sources["currentChoiceId"], sources["mpdCandidates"][0]["id"]);
        assert_eq!(sources["mpdCandidates"][0]["order"], 0);
        assert_eq!(sources["choices"][0]["order"], 1);
    }

    #[test]
    fn indexed_sources_are_selected_frame_files_without_expanding_direct_choices() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let video = "https://media.test/video.m4s?grant=private";
        let audio = "https://audio.test/audio.m4s?grant=private";
        let other = "https://media.test/sibling.m4s";
        for url in [video, audio, other] {
            media.observe_response(
                url.into(),
                (Format::File, Some(1000), "video/mp4".into(), None),
            );
        }
        media.frame(frame, vec![], vec![video.into(), audio.into()]);
        media.frame(sibling, vec![], vec![other.into()]);
        let value = media.sources(frame, "blob:owned");
        assert!(value["choices"].as_array().unwrap().is_empty());
        let indexed = value["indexedCandidates"].as_array().unwrap();
        assert_eq!(indexed.len(), 2);
        assert!(!serde_json::to_string(indexed).unwrap().contains("grant"));
        let id = Uuid::parse_str(indexed[0]["id"].as_str().unwrap()).unwrap();
        assert!(media.choice(id, true).is_some());
        assert!(media.choice(id, false).is_none());
        media.sources(sibling, "blob:other");
        assert!(media.choice(id, true).is_none());
        media.reset();
        assert!(media.choices.is_empty());
    }

    #[test]
    fn direct_file_keeps_its_choice_identity_when_also_indexed() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let url = "https://media.test/movie.mp4";
        media.observe_response(
            url.into(),
            (Format::File, Some(1000), "video/mp4".into(), None),
        );
        media.frame(frame, vec![], vec![url.into()]);
        let value = media.sources(frame, url);
        assert_eq!(
            value["choices"][0]["id"],
            value["indexedCandidates"][0]["id"]
        );
        assert_eq!(media.choices.len(), 1);
    }

    #[test]
    fn late_media_joins_either_event_order_after_static_resources() {
        for response_first in [true, false] {
            let mut media = Media::default();
            let frame = Uuid::new_v4();
            for batch in (0..140).collect::<Vec<_>>().chunks(128) {
                media.frame(
                    frame,
                    vec![],
                    batch
                        .iter()
                        .map(|i| format!("https://page.test/{i}.js"))
                        .collect(),
                );
            }
            let video = "https://media.test/later-video.m4s";
            let fact = (Format::File, Some(1000), "video/mp4".into(), None);
            if response_first {
                media.observe_response(video.into(), fact.clone());
            }
            media.frame(frame, vec![], vec![video.into()]);
            if !response_first {
                media.observe_response(video.into(), fact);
            }
            let value = media.sources(frame, "blob:owned");
            assert_eq!(value["indexedCandidates"].as_array().unwrap().len(), 1);
            let id =
                Uuid::parse_str(value["indexedCandidates"][0]["id"].as_str().unwrap()).unwrap();
            assert_eq!(media.choice(id, true).unwrap().url, video);
            assert!(media.frames[&frame].pending.len() <= 128);
        }
    }

    #[test]
    fn discovered_manifest_survives_later_segments_and_static_batches() {
        for (format, mime, choices) in [
            (Format::Hls, "application/vnd.apple.mpegurl", "choices"),
            (Format::Dash, "application/dash+xml", "mpdCandidates"),
        ] {
            let mut media = Media::default();
            let frame = Uuid::new_v4();
            let root = "https://page.test/manifest";
            let target = "https://cdn.test/manifest";
            media.frame(frame, vec![], vec![root.into()]);
            media.observe_response(target.into(), (format, None, mime.into(), None));
            // The redirect can be the final fact needed to join a frame with its response.
            media.observe_redirect(root.into(), target.into());
            let initial = media.sources(frame, "blob:owned")[choices][0]["id"].clone();
            assert!(initial.is_string());
            for i in 0..140 {
                let segment = format!("https://cdn.test/{i}.ts");
                media.observe_response(
                    segment.clone(),
                    (Format::File, Some(1000), "video/mp2t".into(), None),
                );
                media.frame(
                    frame,
                    vec![],
                    vec![segment, format!("https://page.test/{i}.js")],
                );
            }
            let value = media.sources(frame, "blob:owned");
            assert_eq!(value[choices][0]["id"], initial);
            assert_eq!(media.observed.len(), 128);
            assert!(media.frames[&frame].resources.len() <= 128);
            assert!(media.frames[&frame].pending.len() <= 128);
            assert!(media.frames[&frame]
                .resources
                .iter().any(|resource| resource.url() == "https://cdn.test/139.ts"));
        }
    }

    #[test]
    fn removed_frame_retires_descendant_associations_without_touching_siblings() {
        let mut media = Media::default();
        let parent = Uuid::new_v4();
        let child = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let video = "https://media.test/video.mp4";
        for (frame, ancestors) in [(parent, vec![]), (child, vec![parent]), (sibling, vec![])] {
            media.frame(frame, ancestors, vec![video.into()]);
        }
        media.remove_frame(parent);
        // A response arriving after retirement cannot restore those associations.
        media.observe_response(
            video.into(),
            (Format::File, Some(1000), "video/mp4".into(), None),
        );
        assert!(media.sources(parent, "blob:owned")["indexedCandidates"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(media.sources(child, "blob:owned")["indexedCandidates"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(
            media.sources(sibling, "blob:owned")["indexedCandidates"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        media.reset();
        assert!(media.frames.is_empty() && media.observed.is_empty() && media.redirects.is_empty());
    }

    #[test]
    fn late_candidates_invalidate_the_queried_projection_in_either_arrival_order() {
        let mut media = Media::default();
        let frame = Uuid::new_v4();
        let early = "https://media.test/early.m4s";
        let video = "https://media.test/video.m4s";
        let audio = "https://media.test/audio.m4s";
        let fact = (Format::File, Some(1000), "video/mp4".into(), None);
        assert!(!media.frame(frame, vec![], vec![early.into()]));
        assert!(!media.observe_response(early.into(), fact.clone()));
        assert_eq!(
            media.sources(frame, "blob:owned")["indexedCandidates"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        assert!(!media.observe_response(video.into(), fact.clone()));
        assert!(media.frame(frame, vec![], vec![video.into()]));
        assert!(!media.frame(frame, vec![], vec![audio.into()]));
        assert!(media.observe_response(audio.into(), fact.clone()));
        let snapshot = media.sources(frame, "blob:owned");
        assert_eq!(snapshot["indexedCandidates"].as_array().unwrap().len(), 3);

        assert!(!media.frame(
            frame,
            vec![],
            vec![video.into(), "https://page.test/script.js".into()]
        ));
        let request = std::sync::Arc::new(page::ObservedRequestContext {
            url: url::Url::parse(video).unwrap(),
            referer: Some("https://page.test/".parse().unwrap()),
            user_agent: Some("Updated browser".parse().unwrap()),
        });
        // Private request context is refreshed without another public invalidation.
        assert!(!media.observe_response(
            video.into(),
            (fact.0, fact.1, fact.2.clone(), Some(request))
        ));
        assert_eq!(media.sources(frame, "blob:owned"), snapshot);
        assert!(media.observe_response(
            video.into(),
            (Format::File, Some(2000), "video/mp4".into(), None)
        ));
    }

    #[test]
    fn observation_follows_current_queries_and_retires_with_the_selected_frame() {
        let mut media = Media::default();
        let parent = Uuid::new_v4();
        let selected = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let first = "https://media.test/first.m4s";
        let alias = "https://page.test/master.m3u8";
        let target = "https://media.test/master.m3u8";
        let fact = (Format::File, Some(1000), "video/mp4".into(), None);
        media.frame(selected, vec![parent], vec![first.into()]);
        media.frame(sibling, vec![], vec![alias.into()]);
        media.sources(selected, "blob:first");
        media.sources(sibling, "blob:second");
        assert!(!media.observe_response(first.into(), fact.clone()));
        assert!(!media.observe_response(
            target.into(),
            (
                Format::Hls,
                None,
                "application/vnd.apple.mpegurl".into(),
                None
            )
        ));
        assert!(media.observe_redirect(alias.into(), target.into()));

        media.sources(selected, "blob:first");
        media.remove_frame(parent);
        assert!(media.observation.is_none() && media.choices.is_empty());
        assert!(!media.observe_response(first.into(), fact.clone()));
        media.sources(sibling, "blob:second");
        media.reset();
        assert!(media.observation.is_none());
        assert!(!media.observe_response(first.into(), fact));
    }
}
pub fn observe(
    view: &WebView,
    media: Rc<RefCell<Media>>,
    page_id: Uuid,
    events: page::Events,
) -> Result<()> {
    unsafe {
        view.webview()
            .cast::<ICoreWebView2_2>()?
            .add_WebResourceResponseReceived(
                &WebResourceResponseReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut uri = PWSTR::null();
                    let request = args.Request()?;
                    request.Uri(&mut uri)?;
                    let uri = webview2_com::take_pwstr(uri);
                    if !page::valid_url(&uri) {
                        return Ok(());
                    }
                    let response = args.Response()?;
                    let mut status = 0;
                    response.StatusCode(&mut status)?;
                    let headers = response.Headers()?;
                    let header = |name: &str| -> Option<String> {
                        let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
                        let mut value = PWSTR::null();
                        headers.GetHeader(PCWSTR(name.as_ptr()), &mut value).ok()?;
                        Some(webview2_com::take_pwstr(value))
                    };
                    if matches!(status, 301 | 302 | 303 | 307 | 308) {
                        if let Some(target) = header("Location")
                            .and_then(|location| url::Url::parse(&uri).ok()?.join(&location).ok())
                            .filter(|url| page::valid_url(url.as_str()))
                        {
                            let mut media = media.borrow_mut();
                            if media.observe_redirect(uri, target.to_string()) {
                                events.send(ControlEvent::PageMediaChanged { page_id });
                            }
                        }
                        return Ok(());
                    }
                    if !(200..300).contains(&status) {
                        return Ok(());
                    }
                    let mime = header("Content-Type")
                        .unwrap_or_default()
                        .split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if mime.len() > 256 {
                        return Ok(());
                    }
                    let Some(format) = response_format(&mime, &uri) else {
                        return Ok(());
                    };
                    let size = if status == 206 {
                        header("Content-Range")
                            .and_then(|v| v.rsplit('/').next()?.parse::<u64>().ok())
                    } else {
                        header("Content-Length").and_then(|v| v.parse().ok())
                    };
                    let request_context =
                        (|| -> Option<std::sync::Arc<page::ObservedRequestContext>> {
                            let headers = request.Headers().ok()?;
                            let read = |name: &str| -> Option<reqwest::header::HeaderValue> {
                                let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
                                let mut value = PWSTR::null();
                                headers.GetHeader(PCWSTR(name.as_ptr()), &mut value).ok()?;
                                let value = webview2_com::take_pwstr(value);
                                if value.is_empty() || value.len() > 4096 {
                                    return None;
                                }
                                value.parse().ok()
                            };
                            Some(std::sync::Arc::new(page::ObservedRequestContext {
                                url: url::Url::parse(&uri).ok()?,
                                referer: read("Referer"),
                                user_agent: read("User-Agent"),
                            }))
                        })();
                    let mut media = media.borrow_mut();
                    if media.observe_response(uri, (format, size, mime, request_context)) {
                        events.send(ControlEvent::PageMediaChanged { page_id });
                    }
                    Ok(())
                })),
                &mut Default::default(),
            )?;
    }
    Ok(())
}
pub fn cookies(
    view: &WebView,
    url: String,
    retired: watch::Receiver<bool>,
    reply: oneshot::Sender<Result<Option<String>, String>>,
) -> Result<()> {
    let uri: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
    unsafe {
        view.webview()
            .cast::<ICoreWebView2_2>()?
            .CookieManager()?
            .GetCookies(
                PCWSTR(uri.as_ptr()),
                &GetCookiesCompletedHandler::create(Box::new(move |status, list| {
                    if reply.is_closed() {
                        return Ok(());
                    }
                    let result = (|| -> Result<Option<String>> {
                        status?;
                        if *retired.borrow() {
                            return Err(anyhow!("watch_source_retired"));
                        }
                        let mut pairs = vec![];
                        if let Some(list) = list {
                            let mut count = 0;
                            list.Count(&mut count)?;
                            if count > 128 {
                                return Err(anyhow!("watch_media_credentials_unavailable"));
                            }
                            for i in 0..count {
                                let cookie = list.GetValueAtIndex(i)?;
                                let mut name = PWSTR::null();
                                let mut value = PWSTR::null();
                                cookie.Name(&mut name)?;
                                cookie.Value(&mut value)?;
                                pairs.push(format!(
                                    "{}={}",
                                    webview2_com::take_pwstr(name),
                                    webview2_com::take_pwstr(value)
                                ));
                            }
                        }
                        let value = pairs.join("; ");
                        if value.len() > 16384 {
                            return Err(anyhow!("watch_media_credentials_unavailable"));
                        }
                        Ok((!value.is_empty()).then_some(value))
                    })();
                    let _ = reply.send(result.map_err(|e| e.to_string()));
                    Ok(())
                })),
            )?;
    }
    Ok(())
}
