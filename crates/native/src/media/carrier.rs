//! Optional encoded pictures from the upstream of one received video Source.
//! The transport owns its declarations, including those without active readers.
use super::video::Video;
use crate::EncodedFrame;
use piik_core::wire::CarrierFamily;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::Notify;
use uuid::Uuid;

struct Reader {
    id: Uuid,
    family: CarrierFamily,
    video: Option<Video>,
}

#[derive(Clone)]
pub(crate) struct CarrierPictures {
    readers: Arc<Mutex<HashMap<String, Reader>>>,
    changed: Arc<Notify>,
}

impl CarrierPictures {
    pub fn new(changed: Arc<Notify>) -> Self {
        Self {
            readers: Default::default(),
            changed,
        }
    }

    pub fn begin(&self, stream: &str, family: CarrierFamily, reader: Uuid) {
        let mut readers = self.readers.lock().unwrap();
        if readers.get(stream).is_some_and(|live| live.id == reader) {
            return;
        }
        let previous = readers.insert(
            stream.to_owned(),
            Reader {
                id: reader,
                family,
                video: None,
            },
        );
        if previous.is_some_and(|old| old.video.is_some()) {
            self.changed.notify_one();
        }
    }

    /// Incoming has assembled the AU and established the actual feed format.
    /// A resumed or changed feed becomes selectable on its own independent AU.
    pub fn admit(&self, stream: &str, reader: Uuid, video: &Video, frame: &EncodedFrame) -> bool {
        if !frame.keyframe || frame.bytes.is_empty() {
            return false;
        }
        let mut readers = self.readers.lock().unwrap();
        let Some(live) = readers.get_mut(stream) else {
            return false;
        };
        if live.id != reader {
            return false;
        }
        if video.codec().and_then(|codec| codec.carrier_family()) != Some(live.family) {
            if live.video.take().is_some() {
                self.changed.notify_one();
            }
            return false;
        }
        if live.video.as_ref().is_some_and(|old| old.same(video)) {
            return false;
        }
        live.video = Some(video.clone());
        self.changed.notify_one();
        true
    }

    pub fn end(&self, stream: &str, reader: Uuid) {
        let mut readers = self.readers.lock().unwrap();
        if readers.get(stream).is_some_and(|live| live.id == reader) {
            if readers.remove(stream).and_then(|live| live.video).is_some() {
                self.changed.notify_one();
            }
        }
    }

    pub fn video(&self, stream: &str) -> Option<Video> {
        self.readers.lock().unwrap().get(stream)?.video.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::{clock::SourceTime, MediaKind, RtpCodec, Source, SourceFeed, SourceOrigin};
    use rtc_shared::time::SystemInstant;
    use std::time::Instant;

    #[test]
    fn inactive_and_replaced_readers_leave_only_their_own_verified_picture() {
        let epoch = Instant::now();
        let changed = Arc::new(Notify::new());
        let pictures = CarrierPictures::new(changed.clone());
        let make_feed = |mime: &str| {
            let feed = Video::new(
                SourceTime::local(epoch, SystemInstant::now(epoch)),
                changed.clone(),
            );
            feed.set_codec(RtpCodec {
                mime_type: mime.into(),
                clock_rate: 90_000,
                ..Default::default()
            })
            .unwrap();
            feed
        };
        let floor = make_feed("video/H264");
        let av1 = make_feed("video/AV1");
        let hevc = make_feed("video/H265");
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: Uuid::new_v4(),
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(),
                flow_id: Uuid::new_v4(),
                stream: "floor".into(),
                reader: Uuid::new_v4(),
            },
            kind: MediaKind::Video,
            feed: SourceFeed::Carrier {
                floor: floor.clone(),
                pictures,
            },
            layers: None,
        };
        let copy = source.clone();
        let pictures = source.carrier_pictures().unwrap();
        let readers = copy.carrier_pictures().unwrap();
        let first = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let resumed = Uuid::new_v4();
        pictures.begin("av1", CarrierFamily::Av1, first);
        pictures.begin("hevc", CarrierFamily::H265, sibling);
        let mut frame = EncodedFrame {
            keyframe: false,
            bytes: vec![1],
            presentation_time: epoch,
            vp8: None,
        };
        assert!(!pictures.admit("av1", first, &av1, &frame));
        frame.keyframe = true;
        assert!(!pictures.admit("av1", first, &hevc, &frame));
        assert!(pictures.admit("av1", first, &av1, &frame));
        assert!(pictures.admit("hevc", sibling, &hevc, &frame));
        assert!(readers.video("av1").unwrap().same(&av1));
        assert!(source.video_supply(|_| true).0[0]
            .1
            .as_ref()
            .unwrap()
            .same(&floor));
        assert_eq!(source.video_supply(|_| true).0.len(), 1);

        pictures.end("av1", first);
        assert!(readers.video("av1").is_none());
        pictures.begin("av1", CarrierFamily::Av1, resumed);
        assert!(!pictures.admit("av1", first, &av1, &frame));
        assert!(readers.video("av1").is_none());
        assert!(pictures.admit("av1", resumed, &av1, &frame));
        pictures.end("av1", first);
        assert!(readers.video("av1").unwrap().same(&av1));
        assert!(!pictures.admit("av1", resumed, &hevc, &frame));
        assert!(readers.video("av1").is_none());
        assert!(readers.video("hevc").unwrap().same(&hevc));
        assert!(copy.video().unwrap().same(&floor));
    }
}
