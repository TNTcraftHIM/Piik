//! One page lease's anonymous, static HLS segment ranges. The playlist, keys,
//! initialization data, ordinary files and live timeline never use this path.
use super::{OriginReader, ReadResult, Resource};
use anyhow::{anyhow, Result};
use futures_util::{
    future::{BoxFuture, WeakShared},
    FutureExt,
};
use reqwest::header::{HeaderMap, AGE, CACHE_CONTROL, DATE, EXPIRES, SET_COOKIE, VARY};
use std::{
    collections::{BTreeMap, VecDeque},
    time::{Duration, Instant, SystemTime},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type Range = (Uuid, u64, usize);
type Flight = BoxFuture<'static, Result<(ReadResult, Reuse), String>>;
type Pending = (WeakShared<Flight>, CancellationToken);
const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) enum Reuse {
    Never,
    Concurrent,
    Fresh(Instant),
}

// RFC 9111 sections 4 and 4.2. Only explicit freshness and a strong validator
// can retain a partial response. Count the whole fetch against its lifetime.
// Unknown cache directives and varying representations take the ordinary path.
pub(super) fn policy(headers: &HeaderMap, started: Instant, strong: bool) -> Reuse {
    if headers.contains_key(VARY) || headers.contains_key(SET_COOKIE) {
        return Reuse::Never;
    }
    let seconds = |n: &str| {
        n.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| n.parse::<u64>().ok())
            .flatten()
    };
    let mut max_age = None;
    for value in headers.get_all(CACHE_CONTROL) {
        let Ok(value) = value.to_str() else {
            return Reuse::Never;
        };
        for part in value.split(',') {
            let part = part.trim().to_ascii_lowercase();
            match part.as_str() {
                "public" | "immutable" | "must-revalidate" => continue,
                _ => {
                    let Some(value) = part.strip_prefix("max-age=").and_then(seconds) else {
                        return Reuse::Never;
                    };
                    if max_age.replace(Duration::from_secs(value)).is_some() {
                        return Reuse::Never;
                    }
                }
            }
        }
    }
    let now = SystemTime::now();
    let mut age = Duration::ZERO;
    for name in [AGE, DATE, EXPIRES] {
        if headers.get_all(name).iter().count() > 1 {
            return Reuse::Never;
        }
    }
    if let Some(value) = headers.get(AGE) {
        let Some(seconds) = value.to_str().ok().and_then(seconds) else {
            return Reuse::Never;
        };
        age = Duration::from_secs(seconds);
    }
    let date =
        |value: &reqwest::header::HeaderValue| httpdate::parse_http_date(value.to_str().ok()?).ok();
    let sent = if let Some(value) = headers.get(DATE) {
        let Some(sent) = date(value) else {
            return Reuse::Never;
        };
        age = age.max(now.duration_since(sent).unwrap_or_default());
        sent
    } else {
        now
    };
    let lifetime = if let Some(seconds) = max_age {
        seconds
    } else if let Some(value) = headers.get(EXPIRES) {
        let Some(expires) = date(value) else {
            return Reuse::Never;
        };
        expires.duration_since(sent).unwrap_or_default()
    } else {
        return Reuse::Concurrent;
    };
    match started.checked_add(lifetime.saturating_sub(age)) {
        Some(until) if until > Instant::now() && strong => Reuse::Fresh(until),
        Some(until) if until > Instant::now() => Reuse::Concurrent,
        _ => Reuse::Never,
    }
}

#[derive(Default)]
pub(super) struct Reads {
    // Only the callers own the future. Dropping the last one drops the HTTP read.
    active: BTreeMap<Range, Pending>,
    recent: VecDeque<(Range, Instant, ReadResult)>,
}

impl Reads {
    fn lookup(&mut self, key: Range) -> Option<ReadResult> {
        let now = Instant::now();
        self.recent.retain(|(_, until, _)| *until > now);
        let index = self.recent.iter().position(|(range, ..)| *range == key)?;
        let entry = self.recent.remove(index)?;
        let result = entry.2.clone();
        self.recent.push_front(entry);
        Some(result)
    }

    fn keep(&mut self, key: Range, until: Instant, result: &ReadResult) {
        if until <= Instant::now()
            || result.total_size.is_none_or(|size| size > MAX_BYTES as u64)
            || result.bytes.is_empty()
            || result.bytes.len() > piik_core::byte_delivery::RANGE_BYTES
        {
            return;
        }
        // At most two recently used segments. Charge even tiny reads a full
        // range slot, so a sequence of one-byte requests cannot grow metadata.
        let other = self
            .recent
            .iter()
            .find(|(k, ..)| k.0 != key.0)
            .map(|(k, ..)| k.0);
        self.recent
            .retain(|(k, ..)| k.0 == key.0 || Some(k.0) == other);
        self.recent
            .truncate(MAX_BYTES / piik_core::byte_delivery::RANGE_BYTES - 1);
        self.recent.push_front((key, until, result.clone()));
    }
}

impl OriginReader {
    // A changed representation or private response retires reuse for this resource.
    // An earlier response still in transit must not repopulate its old ranges.
    pub(super) async fn retire_segment(&self, id: Uuid) {
        let mut reads = self.segments.lock().await;
        if let Some(Resource::File { vod_segment, .. }) = self.resources.lock().await.get_mut(&id) {
            *vod_segment = false;
        }
        reads.recent.retain(|(key, ..)| key.0 != id);
        for (key, (_, split)) in &reads.active {
            if key.0 == id {
                split.cancel();
            }
        }
    }

    pub(super) async fn segment(
        &self,
        id: Uuid,
        resource: Resource,
        offset: u64,
        length: usize,
    ) -> Result<ReadResult> {
        let key = (id, offset, length);
        let (flight, joined) =
            {
                let mut reads = self.segments.lock().await;
                // The page cookie lookup may have yielded while a different
                // range retired this resource or the manifest changed its role.
                if !matches!(
                    self.resources.lock().await.get(&id),
                    Some(Resource::File {
                        vod_segment: true,
                        ..
                    })
                ) {
                    drop(reads);
                    return self
                        .fetch(id, resource, offset, Some(length), None, None)
                        .await;
                }
                if let Some(result) = reads.lookup(key) {
                    return Ok(result);
                }
                reads
                    .active
                    .retain(|_, (entry, _)| entry.upgrade().is_some());
                if let Some(pair) = reads.active.get(&key).and_then(|(entry, split)| {
                    entry.upgrade().map(|work| (work, Some(split.clone())))
                }) {
                    pair
                } else {
                    let reader = self.clone();
                    let file = resource.clone();
                    let split = CancellationToken::new();
                    let signal = split.clone();
                    let work: Flight = async move {
                        let mut reuse = Reuse::Never;
                        let result = reader
                            .fetch(id, file, offset, Some(length), Some(None), Some(&mut reuse))
                            .await;
                        let mut reads = reader.segments.lock().await;
                        reads.active.remove(&key);
                        if signal.is_cancelled()
                            || !matches!(
                                reader.resources.lock().await.get(&id),
                                Some(Resource::File {
                                    vod_segment: true,
                                    ..
                                })
                            )
                        {
                            reuse = Reuse::Never;
                        }
                        if let (Ok(reply), Reuse::Fresh(until)) = (&result, reuse) {
                            reads.keep(key, until, reply);
                        } else if result.is_err() || matches!(reuse, Reuse::Never) {
                            reads.recent.retain(|(k, ..)| k.0 != id);
                        }
                        result
                            .map(|reply| (reply, reuse))
                            .map_err(|error| error.to_string())
                    }
                    .boxed();
                    let active = work.shared();
                    reads
                        .active
                        .insert(key, (active.downgrade().expect("new segment read"), split));
                    (active, None)
                }
            };
        if let Some(split) = joined {
            // Once the response headers rule out reuse, other readers can
            // start their own request without waiting for this one's body.
            tokio::select! {
                biased;
                _ = split.cancelled() => {}
                result = flight => match result {
                    Ok((reply, Reuse::Concurrent)) => return Ok(reply),
                    Ok((reply, Reuse::Fresh(until))) if until > Instant::now() => return Ok(reply),
                    _ => {}
                }
            }
            return self
                .fetch(id, resource, offset, Some(length), None, None)
                .await;
        }
        flight
            .await
            .map(|(reply, _)| reply)
            .map_err(|error| anyhow!(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use piik_core::byte_delivery::RANGE_BYTES;

    #[test]
    fn only_fresh_validated_ranges_survive_a_completed_read() {
        let start = Instant::now();
        let mut h = HeaderMap::new();
        assert!(matches!(policy(&h, start, true), Reuse::Concurrent));
        for value in [
            "no-cache",
            "no-store, max-age=60",
            "private",
            "max-age=0",
            "max-age=3, max-age=30",
            "max-age=invalid",
        ] {
            h.insert(CACHE_CONTROL, value.parse().unwrap());
            assert!(matches!(policy(&h, start, true), Reuse::Never));
        }
        h.insert(CACHE_CONTROL, "public, max-age=60".parse().unwrap());
        assert!(matches!(policy(&h, start, false), Reuse::Concurrent));
        h.insert(AGE, "60".parse().unwrap());
        assert!(matches!(policy(&h, start, true), Reuse::Never));
        h.insert(AGE, "10".parse().unwrap());
        assert!(
            matches!(policy(&h, start, true), Reuse::Fresh(until) if until == start + Duration::from_secs(50))
        );
        h.insert(VARY, "Cookie".parse().unwrap());
        assert!(matches!(policy(&h, start, true), Reuse::Never));
        h.clear();
        h.insert(EXPIRES, "Sun, 06 Nov 1994 08:49:37 GMT".parse().unwrap());
        assert!(matches!(policy(&h, start, true), Reuse::Never));
    }

    #[test]
    fn range_retention_is_bounded_by_segment_count_size_and_freshness() {
        let mut reads = Reads::default();
        let until = Instant::now() + Duration::from_secs(60);
        let mut result = ReadResult {
            bytes: vec![0; RANGE_BYTES],
            total_size: Some(u64::MAX),
            ..Default::default()
        };
        let key = |n| (Uuid::from_u128(n), 0, RANGE_BYTES);
        reads.keep(key(1), until, &result);
        assert!(reads.recent.is_empty());
        result.total_size = Some(MAX_BYTES as u64);
        reads.keep(key(1), until, &result);
        reads.keep(key(2), until, &result);
        assert!(reads.lookup(key(1)).is_some());
        reads.keep(key(3), until, &result);
        assert!(reads.lookup(key(2)).is_none());
        assert!(reads.lookup(key(1)).is_some());
        reads.recent.front_mut().unwrap().1 = Instant::now();
        assert!(reads.lookup(key(1)).is_none());
        for i in 0..MAX_BYTES / RANGE_BYTES {
            reads.keep(
                (key(1).0, (i * RANGE_BYTES) as u64, RANGE_BYTES),
                until,
                &result,
            );
        }
        assert_eq!(
            reads
                .recent
                .iter()
                .map(|(_, _, r)| r.bytes.len())
                .sum::<usize>(),
            MAX_BYTES
        );
        assert!(reads.lookup(key(3)).is_none());
    }
}
