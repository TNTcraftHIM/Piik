//! A local monotonic coordinate for one source, paired with its own NTP clock.
use super::SourceReport;
use rtc_shared::time::SystemInstant;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// One video RTP tick, rounded up to nanosecond precision.
pub(crate) const VIDEO_RTP_TICK_NS: u64 =
    1_000_000_000_u64.div_ceil(str0m::media::Frequency::NINETY_KHZ.get() as u64);

#[derive(Clone)]
pub(crate) struct SourceTime {
    pub epoch: Instant,
    clock: Arc<Clock>,
}
enum Clock {
    Local(SystemInstant),
    Incoming {
        anchor: Mutex<(u32, Instant)>,
        report: SourceReport,
    },
    Layer {
        anchor: Mutex<(u32, Instant)>,
        source: SourceTime,
    },
}
impl SourceTime {
    pub fn local(epoch: Instant, clock: SystemInstant) -> Self {
        Self {
            epoch,
            clock: Arc::new(Clock::Local(clock)),
        }
    }
    pub fn incoming(epoch: Instant, timestamp: u32, report: SourceReport) -> Self {
        Self {
            epoch,
            clock: Arc::new(Clock::Incoming {
                anchor: Mutex::new((timestamp, epoch)),
                report,
            }),
        }
    }
    /// Correlate another SSRC of the same source through its sender report.
    /// Until the reference SSRC has a report, its arrival-based origin cannot
    /// establish a relationship with another independently randomized RTP clock.
    pub fn incoming_layer(&self, timestamp: u32, reports: &SourceReport) -> Option<Self> {
        if matches!(&*self.clock, Clock::Incoming { report, .. } if Arc::ptr_eq(report, reports)) {
            // Rebuilding the input on the same SSRC must keep advancing its RTP anchor.
            return Some(self.clone());
        }
        let report = reports.lock().unwrap().as_ref()?.0.clone();
        let origin = self.ntp(self.epoch)?;
        let delta = report.ntp_time.wrapping_sub(origin) as i64;
        let reported = advance(self.epoch, delta, 1u64 << 32)?;
        let at = advance(
            reported,
            timestamp.wrapping_sub(report.rtp_time) as i32 as i64,
            90_000,
        )?;
        Some(Self {
            epoch: self.epoch,
            clock: Arc::new(Clock::Layer {
                anchor: Mutex::new((timestamp, at)),
                source: self.clone(),
            }),
        })
    }
    /// Arrival only chooses an arbitrary local origin. All subsequent PTS comes
    /// from the source's RTP intervals, including wrap, never packet arrival.
    pub fn presentation(&self, timestamp: u32) -> anyhow::Result<Instant> {
        let anchor = match &*self.clock {
            Clock::Incoming { anchor, .. } | Clock::Layer { anchor, .. } => anchor,
            Clock::Local(_) => unreachable!(),
        };
        let mut anchor = anchor.lock().unwrap();
        let delta = timestamp.wrapping_sub(anchor.0) as i32 as i64;
        let at = advance(anchor.1, delta, 90_000)
            .ok_or_else(|| anyhow::anyhow!("video timestamp outside the source clock"))?;
        if delta >= 0 {
            *anchor = (timestamp, at);
        }
        Ok(at)
    }
    /// Compare positions on the shared source clock at the nearest RTP tick.
    /// Layers can round the same interval differently as they advance per frame.
    pub(super) fn received_no_later_than(&self, last: Instant) -> bool {
        let anchor = match &*self.clock {
            Clock::Incoming { anchor, .. } | Clock::Layer { anchor, .. } => anchor,
            Clock::Local(_) => return false,
        };
        let ahead = anchor.lock().unwrap().1.saturating_duration_since(last);
        ahead < Duration::from_nanos(VIDEO_RTP_TICK_NS.div_ceil(2))
    }

    pub fn ntp(&self, at: Instant) -> Option<u64> {
        self.projected(at).map(|(_, ntp)| ntp)
    }
    /// Keep encoded PTS fixed while applying the source's latest shared SR
    /// correlation at transport admission, just as the raw audio path does.
    pub fn projected(&self, at: Instant) -> Option<(Instant, u64)> {
        match &*self.clock {
            Clock::Local(clock) => Some((at, clock.ntp(at))),
            Clock::Layer { source, .. } => source.projected(at),
            Clock::Incoming { anchor, report } => {
                let (timestamp, anchored) = *anchor.lock().unwrap();
                let (sr, projected) = report.lock().unwrap().clone()?;
                let ticks = signed_nanos(at, anchored) * 90_000 / 1_000_000_000;
                // Unwrap only the nearby RTP anchor and sender report. The requested
                // source Instant can be hours away (e.g. the epoch for a new RID).
                let delta = i128::from(timestamp.wrapping_sub(sr.rtp_time) as i32) + ticks;
                Some((
                    advance(projected, i64::try_from(delta).ok()?, 90_000)?,
                    sr.ntp_time.wrapping_add(((delta << 32) / 90_000) as u64),
                ))
            }
        }
    }
}
pub(super) fn signed_nanos(at: Instant, anchor: Instant) -> i128 {
    if at >= anchor {
        at.duration_since(anchor).as_nanos() as i128
    } else {
        -(anchor.duration_since(at).as_nanos() as i128)
    }
}
/// Signed RTP ticks or a 32.32 NTP delta. The platform sets the bounds of Instant.
pub(crate) fn advance(at: Instant, ticks: i64, rate: u64) -> Option<Instant> {
    let magnitude = ticks.unsigned_abs();
    let seconds = magnitude.checked_div(rate)?;
    let nanos = (u128::from(magnitude % rate) * 1_000_000_000 / u128::from(rate)) as u32;
    let elapsed = Duration::new(seconds, nanos);
    if ticks >= 0 { at.checked_add(elapsed) } else { at.checked_sub(elapsed) }
}

/// A WHIP input has one sender-report origin. A sample can arrive late, but
/// its mapped presentation time cannot be later than its arrival. Move the
/// shared origin earlier when needed, keeping both tracks' RTP intervals.
#[cfg(any(feature = "capture", test))]
#[derive(Default)]
pub(crate) struct InputClock {
    video: SourceReport,
    audio: SourceReport,
    shift: Mutex<Duration>,
}

#[cfg(any(feature = "capture", test))]
pub(crate) struct InputTrack<'a> {
    pub report: &'a SourceReport,
    other: &'a SourceReport,
    shift: &'a Mutex<Duration>,
    rate: u64,
    latest: Option<(u32, Instant)>,
}

#[cfg(any(feature = "capture", test))]
impl InputClock {
    pub fn track(&self, kind: super::MediaKind, rate: u32) -> InputTrack<'_> {
        let (report, other) = match kind {
            super::MediaKind::Video => (&self.video, &self.audio),
            super::MediaKind::Audio => (&self.audio, &self.video),
        };
        InputTrack {
            report,
            other,
            shift: &self.shift,
            rate: rate.into(),
            latest: None,
        }
    }
}

#[cfg(any(feature = "capture", test))]
impl InputTrack<'_> {
    pub fn update(&self, (sr, at): (super::SourceClockReport, Instant)) {
        let mut shift = self.shift.lock().unwrap();
        let Some(base) = at.checked_sub(*shift) else { return };
        let mut report = self.report.lock().unwrap();
        let mut next = (sr, base);
        // A writer may already have the last picture queued when the SR arrives.
        if let Some((timestamp, received)) = self.latest {
            if self.align(&mut shift, &mut next, timestamp, received).is_none() { return; }
        }
        *report = Some(next);
    }

    pub fn observe(&mut self, timestamp: u32, received: Instant) -> Option<Instant> {
        if self
            .latest
            .is_some_and(|(last, _)| timestamp.wrapping_sub(last) as i32 <= 0)
        {
            return Some(received);
        }
        let mut shift = self.shift.lock().unwrap();
        let mut report = self.report.lock().unwrap();
        // The first useful report may arrive seconds after the first complete IDR.
        let at = match report.as_mut() {
            Some(report) => self.align(&mut shift, report, timestamp, received)?,
            None => received,
        };
        self.latest = Some((timestamp, received));
        Some(at)
    }

    fn align(
        &self,
        shift: &mut Duration,
        (sr, base): &mut (super::SourceClockReport, Instant),
        timestamp: u32,
        received: Instant,
    ) -> Option<Instant> {
        let ticks = i64::from(timestamp.wrapping_sub(sr.rtp_time) as i32);
        let at = advance(*base, ticks, self.rate)?;
        if at <= received {
            return Some(at);
        }
        // Both reports share this correction. Check every bound before changing either track.
        let lead = at.duration_since(received);
        let next_shift = shift.checked_add(lead)?;
        let next_base = base.checked_sub(lead)?;
        let mut sibling = self.other.lock().unwrap();
        if let Some((_, other)) = sibling.as_mut() {
            *other = other.checked_sub(lead)?;
        }
        *base = next_base;
        *shift = next_shift;
        Some(received)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{MediaKind, SourceClockReport};
    use super::*;

    // Find an Instant with less than one second of room in the requested direction.
    // Some platforms reject a single duration spanning more than i64::MAX seconds.
    fn instant_edge(forward: bool) -> Instant {
        let step = |at: Instant, seconds| {
            let delta = Duration::from_secs(seconds);
            if forward { at.checked_add(delta) } else { at.checked_sub(delta) }
        };
        let mut edge = Instant::now();
        for _ in 0..2 {
            for bit in (0..64).rev() {
                if let Some(next) = step(edge, 1u64 << bit) { edge = next; }
            }
        }
        assert!(step(edge, 1).is_none());
        edge
    }

    #[test]
    fn projection_out_of_range_leaves_the_report_usable() {
        let now = Instant::now();
        for forward in [false, true] {
            let edge = instant_edge(forward);
            let sr = SourceClockReport { ssrc: 1, rtp_time: 90_000, ntp_time: 123 << 32 };
            let report = Arc::new(Mutex::new(Some((sr.clone(), edge))));
            let timestamp = if forward { 180_000 } else { 0 };
            let source = SourceTime::incoming(now, timestamp, report.clone());
            assert_eq!(source.projected(now), None);
            *report.lock().unwrap() = Some((SourceClockReport { rtp_time: timestamp, ..sr }, now));
            assert_eq!(source.projected(now), Some((now, 123 << 32)));
        }
    }

    #[test]
    fn layer_origin_out_of_range_is_not_admitted() {
        for forward in [false, true] {
            let edge = instant_edge(forward);
            let reference = SourceClockReport { ssrc: 1, rtp_time: 0, ntp_time: 123 << 32 };
            let source = SourceTime::incoming(edge, 0, Arc::new(Mutex::new(Some((reference, edge)))));
            let ntp_time = if forward { 124u64 << 32 } else { 122u64 << 32 };
            let other = SourceClockReport { ssrc: 2, rtp_time: 42, ntp_time };
            let reports = Arc::new(Mutex::new(Some((other, edge))));
            assert!(source.incoming_layer(42, &reports).is_none());
            assert_eq!(source.ntp(edge), Some(123 << 32));
        }
    }

    #[test]
    fn input_shift_out_of_range_cannot_partially_move_the_two_tracks() {
        let clock = InputClock::default();
        let video = clock.track(MediaKind::Video, 90_000);
        let mut audio = clock.track(MediaKind::Audio, 48_000);
        let now = Instant::now();
        let edge = instant_edge(false);
        let sr = SourceClockReport { ssrc: 1, rtp_time: 0, ntp_time: 123 << 32 };
        video.update((sr.clone(), edge));
        audio.observe(0, now).unwrap();
        let audio_sr = SourceClockReport { ssrc: 2, ..sr };
        audio.update((audio_sr.clone(), now));
        // The second SR calls for a one-second correction which video cannot represent.
        audio.update((audio_sr, now + Duration::from_secs(1)));
        assert_eq!(*clock.shift.lock().unwrap(), Duration::ZERO);
        assert_eq!(video.report.lock().unwrap().as_ref().unwrap().1, edge);
        assert_eq!(audio.report.lock().unwrap().as_ref().unwrap().1, now);
    }

    #[test]
    fn presentation_out_of_range_preserves_the_last_rtp_anchor() {
        for forward in [false, true] {
            let edge = instant_edge(forward);
            let source = SourceTime::incoming(edge, 90_000, Default::default());
            let invalid = if forward { 180_000 } else { 0 };
            assert!(source.presentation(invalid).is_err());
            assert_eq!(source.presentation(90_000).unwrap(), edge);
            let Clock::Incoming { anchor, .. } = &*source.clock else { unreachable!() };
            assert_eq!(*anchor.lock().unwrap(), (90_000, edge));
        }
    }

    #[test]
    fn input_corrects_a_late_report_before_exposing_it_to_an_idle_reader() {
        let clock = InputClock::default();
        let mut video = clock.track(MediaKind::Video, 90_000);
        let now = Instant::now();
        let base = u32::MAX - 89_999;
        let first = video.observe(base, now).unwrap();
        assert_eq!(first, now);
        let source = SourceTime::incoming(first, base, video.report.clone());
        let pts = source.presentation(0).unwrap();
        let second = now + Duration::from_secs(1);
        assert_eq!(pts, second);
        assert!(source.ntp(pts).is_none());
        video.observe(0, second).unwrap();
        video.observe(base, second + Duration::from_millis(25)).unwrap();
        let sr = SourceClockReport {
            ssrc: 1,
            ntp_time: 123 << 32,
            rtp_time: base,
        };
        video.update((sr.clone(), second));
        // No further packet is needed to release the last frame.
        assert_eq!(source.projected(pts), Some((second, 124 << 32)));
        video.update((sr, second));
        assert_eq!(source.projected(pts), Some((second, 124 << 32)));
    }

    #[test]
    fn earlier_audio_corrects_both_tracks_without_changing_source_time() {
        let clock = InputClock::default();
        let mut video = clock.track(MediaKind::Video, 90_000);
        let mut audio = clock.track(MediaKind::Audio, 48_000);
        let now = Instant::now();
        let late = now + Duration::from_secs(1);
        let sr = SourceClockReport {
            ssrc: 1,
            ntp_time: 123 << 32,
            rtp_time: 0,
        };
        video.update((sr.clone(), late));
        audio.update((
            SourceClockReport {
                ssrc: 2,
                ..sr.clone()
            },
            late,
        ));
        assert_eq!(audio.observe(0, now).unwrap(), now);
        let first = video.observe(0, now + Duration::from_millis(25)).unwrap();
        assert_eq!(first, now);
        let source = SourceTime::incoming(first, 0, video.report.clone());
        video.update((sr, late));
        assert_eq!(source.projected(first), Some((now, 123 << 32)));
        assert_eq!(
            audio.observe(48_000, late + Duration::from_millis(25)).unwrap(),
            late
        );
    }

    #[test]
    fn remote_clock_keeps_source_ntp_across_wrap_and_static_idr_without_wall_sync() {
        let epoch = Instant::now();
        let report: SourceReport = Default::default();
        let rtp = u32::MAX - 8_999;
        let source = SourceTime::incoming(epoch, rtp, report.clone());
        let rebuilt = source.incoming_layer(rtp, &report).unwrap();
        assert!(Arc::ptr_eq(&source.clock, &rebuilt.clock));
        let second = rebuilt.presentation(rtp.wrapping_add(9_000)).unwrap();
        assert_eq!(second - epoch, Duration::from_millis(100));
        assert_eq!(source.ntp(second), None);
        // Deliberately unrelated to this machine's wall clock; arriving late
        // does not move the source's frame coordinate.
        let ntp = 1_000_000u64 << 32;
        *report.lock().unwrap() = Some((
            SourceClockReport {
                ssrc: 0,
                ntp_time: ntp,
                rtp_time: rtp,
            },
            epoch + Duration::from_secs(12),
        ));
        assert_eq!(source.ntp(second), Some(ntp + (1u64 << 32) / 10));
        assert_eq!(
            source.ntp(epoch + Duration::from_secs(2)),
            Some(ntp + (2u64 << 32))
        );
    }

    #[test]
    fn joining_layer_keeps_source_time_after_long_running_reference() {
        let epoch = Instant::now();
        let ntp = 100_000u64 << 32;
        let first_rtp = 0xffff_0000u32;
        let report: SourceReport = Default::default();
        let source = SourceTime::incoming(epoch, first_rtp, report.clone());
        let mut input = source.clone();
        // Advance in unambiguous steps across several 32-bit wraps.
        for hour in 1u64..=72 {
            let seconds = hour * 3600;
            let at = epoch + Duration::from_secs(seconds);
            let rtp = first_rtp.wrapping_add((seconds * 90_000) as u32);
            assert_eq!(input.presentation(rtp).unwrap(), at);
            let current_ntp = ntp.wrapping_add(seconds << 32);
            *report.lock().unwrap() = Some((
                SourceClockReport { ssrc: 1, ntp_time: current_ntp, rtp_time: rtp },
                at,
            ));
            let other = SourceClockReport { ssrc: 2, ntp_time: current_ntp, rtp_time: 78_000 };
            let other = Arc::new(Mutex::new(Some((other, at))));
            let layer = source.incoming_layer(87_000, &other).unwrap();
            if hour == 7 {
                input = source.incoming_layer(rtp, &report).unwrap();
            }
            assert_eq!(layer.presentation(87_000).unwrap(), at + Duration::from_millis(100));
        }
    }

    #[test]
    fn simulcast_layers_share_source_time_despite_independent_rtp_origins() {
        let epoch = Instant::now();
        let report: SourceReport = Default::default();
        let source = SourceTime::incoming(epoch, 900_000, report.clone());
        let ntp = 1_000_000u64 << 32;
        let layer_rtp = u32::MAX - 8_999;
        let layer_report = SourceClockReport {
            ssrc: 0,
            ntp_time: ntp + (1u64 << 31),
            rtp_time: layer_rtp,
        };
        let layer_report = Arc::new(Mutex::new(Some((layer_report, epoch))));
        assert!(source.incoming_layer(layer_rtp, &layer_report).is_none());
        *report.lock().unwrap() = Some((
            SourceClockReport {
                ssrc: 0,
                ntp_time: ntp,
                rtp_time: 900_000,
            },
            epoch + Duration::from_secs(12),
        ));
        let layer = source.incoming_layer(layer_rtp, &layer_report).unwrap();
        assert_eq!(layer.epoch, source.epoch);
        let at = layer.presentation(layer_rtp.wrapping_add(18_000)).unwrap();
        assert_eq!(at, source.presentation(963_000).unwrap());
        assert_eq!(at, epoch + Duration::from_millis(700));
        assert_eq!(layer.ntp(at), source.ntp(at));
        // A late packet keeps its source position without moving the live anchor.
        assert_eq!(
            layer.presentation(layer_rtp.wrapping_add(9_000)).unwrap(),
            epoch + Duration::from_millis(600)
        );
        assert_eq!(
            layer.presentation(layer_rtp.wrapping_add(27_000)).unwrap(),
            epoch + Duration::from_millis(800)
        );
        // Both outputs retain the same source NTP projection after an SR update.
        report.lock().unwrap().as_mut().unwrap().0.ntp_time += 1u64 << 30;
        assert_eq!(layer.ntp(at), source.ntp(at));
    }
}
