use crate::capture::AudioFrame;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const FRAME: Duration = Duration::from_millis(20);
// A frame can straddle the cursor. Keep it, the rest of the window and
// at most two frames of lookahead while the other device catches up.
const QUEUED_FRAMES: usize = 4;

struct AlignedFrame {
    frame: AudioFrame,
    at: Instant,
}
struct InputAnchor {
    segment: u64,
    sample_position: u64,
    at: Instant,
    through: Instant,
}
struct MixCursor {
    alignment_end: Instant,
    capture_end: Instant,
    sample_position: u64,
}

/// Sample positions keep continuous PCM in order despite capture timestamp jitter.
#[derive(Default)]
pub(super) struct Mix {
    inputs: [VecDeque<AlignedFrame>; 2],
    anchors: [Option<InputAnchor>; 2],
    cursor: Option<MixCursor>,
}
impl Mix {
    pub(super) fn clear(&mut self, index: usize) {
        self.inputs[index].clear();
        self.anchors[index] = None;
    }
    // A mixed frame carries only one input's timestamp. Check both inputs
    // before sample alignment can move old PCM into a new publication.
    pub(super) fn push_after(&mut self, index: usize, frame: AudioFrame, start: Option<Instant>) {
        if start.is_none_or(|at| frame.presentation_time >= at) {
            self.push(index, frame);
        }
    }

    pub(super) fn push(&mut self, index: usize, frame: AudioFrame) {
        let aligned = self.anchors[index]
            .as_ref()
            .filter(|anchor| anchor.segment == frame.segment)
            .map(|anchor| {
                if frame.sample_position >= anchor.sample_position {
                    anchor.at + sample_duration(frame.sample_position - anchor.sample_position)
                } else {
                    anchor.at - sample_duration(anchor.sample_position - frame.sample_position)
                }
            });
        let at = match aligned {
            Some(at)
                if !self.cursor.as_ref().is_some_and(|cursor| {
                    // A device can drift behind by a fraction of a frame.
                    // Re-anchor current audio before it gets cut on every turn.
                    at < cursor.alignment_end
                        && frame.presentation_time + FRAME > cursor.capture_end
                }) =>
            {
                at
            }
            _ => {
                let at = self
                    .cursor
                    .as_ref()
                    .map_or(frame.presentation_time, |cursor| {
                        if aligned.is_some() || frame.presentation_time >= cursor.capture_end {
                            cursor.alignment_end
                                + frame
                                    .presentation_time
                                    .saturating_duration_since(cursor.capture_end)
                        } else {
                            cursor.alignment_end
                                - cursor.capture_end.duration_since(frame.presentation_time)
                        }
                    });
                self.anchors[index] = Some(InputAnchor {
                    segment: frame.segment,
                    sample_position: frame.sample_position,
                    at,
                    through: at + FRAME,
                });
                at
            }
        };
        let frames = &mut self.inputs[index];
        if frames.len() == QUEUED_FRAMES {
            frames.pop_front();
        }
        let anchor = self.anchors[index].as_mut().unwrap();
        anchor.through = anchor.through.max(at + FRAME);
        frames.push_back(AlignedFrame { frame, at });
    }
    pub(super) fn pop(&mut self, two: bool, gain: f32) -> Option<AudioFrame> {
        if let Some(cursor) = &self.cursor {
            for queue in &mut self.inputs {
                while queue
                    .front()
                    .is_some_and(|frame| frame.at + FRAME <= cursor.alignment_end)
                {
                    queue.pop_front();
                }
            }
        }
        let earliest = self
            .inputs
            .iter()
            .filter_map(|q| q.front().map(|f| f.at))
            .min()?;
        let start = self
            .cursor
            .as_ref()
            .map_or(earliest, |cursor| cursor.alignment_end.max(earliest));
        let end = start + FRAME;
        let latest = self
            .inputs
            .iter()
            .filter_map(|q| q.back().map(|f| f.at))
            .max()?;
        // While both devices are delivering, wait for the slower input to
        // cover the whole window. A stopped input cannot stall the other one.
        let covered = |until| {
            self.anchors
                .iter()
                .all(|input| input.as_ref().is_some_and(|a| a.through >= until))
        };
        let ready = if !two {
            latest + FRAME >= end
        } else if covered(start) {
            covered(end) || latest >= end + FRAME
        } else {
            latest >= end
        };
        if !ready {
            return None;
        }
        if !two && self.inputs.iter().filter(|queue| !queue.is_empty()).count() == 1 {
            let index = usize::from(self.inputs[0].is_empty());
            if self.inputs[index].front().unwrap().at == start {
                let mut frame = self.inputs[index].pop_front().unwrap().frame;
                if index == 1 {
                    for sample in &mut frame.samples {
                        *sample *= gain;
                    }
                }
                return Some(self.finish(frame, start));
            }
        }
        let presentation_time = self
            .inputs
            .iter()
            .flatten()
            .find(|frame| frame.at <= start && frame.at + FRAME > start)
            .map(|frame| {
                frame.frame.presentation_time
                    + sample_duration(duration_samples(start.duration_since(frame.at)))
            })?;
        let mut samples = vec![0.0; 1920];
        for (index, queue) in self.inputs.iter_mut().enumerate() {
            for frame in queue.iter() {
                let offset = if frame.at >= start {
                    duration_samples(frame.at.duration_since(start)) as i64
                } else {
                    -(duration_samples(start.duration_since(frame.at)) as i64)
                };
                for (at, pair) in frame.frame.samples.chunks_exact(2).enumerate() {
                    let at = at as i64 + offset;
                    if (0..960).contains(&at) {
                        for channel in 0..2 {
                            samples[at as usize * 2 + channel] +=
                                pair[channel] * if index == 1 { gain } else { 1.0 };
                        }
                    }
                }
            }
            while queue.front().is_some_and(|frame| frame.at + FRAME <= end) {
                queue.pop_front();
            }
        }
        Some(self.finish(
            AudioFrame {
                samples,
                presentation_time,
                segment: 0,
                sample_position: 0,
            },
            start,
        ))
    }
    fn finish(&mut self, mut frame: AudioFrame, start: Instant) -> AudioFrame {
        frame.segment = 0;
        frame.sample_position = self.cursor.as_ref().map_or(0, |cursor| {
            cursor.sample_position + duration_samples(start.duration_since(cursor.alignment_end))
        });
        self.cursor = Some(MixCursor {
            alignment_end: start + FRAME,
            capture_end: frame.presentation_time + FRAME,
            sample_position: frame.sample_position + 960,
        });
        frame
    }
}

fn sample_duration(samples: u64) -> Duration {
    Duration::from_secs(samples / 48_000)
        + Duration::from_nanos(samples % 48_000 * 1_000_000_000 / 48_000)
}
fn duration_samples(duration: Duration) -> u64 {
    ((duration.as_nanos() * 48_000 + 500_000_000) / 1_000_000_000) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(epoch: Instant, millis: u64, values: [f32; 2]) -> AudioFrame {
        AudioFrame {
            samples: values.repeat(960),
            presentation_time: epoch + Duration::from_millis(millis),
            segment: 0,
            sample_position: millis * 48,
        }
    }

    #[test]
    fn captured_pcm_alignment_preserves_stereo_gain_gaps_and_input_retirement() {
        let at = Instant::now();
        let mut mix = Mix::default();
        mix.push(0, frame(at, 0, [0.2, 0.4]));
        mix.push(1, frame(at, 10, [0.6, 0.8]));
        let first = mix.pop(true, 0.5).unwrap();
        mix.push(0, frame(at, 20, [0.2, 0.4]));
        assert_eq!(first.presentation_time, at);
        assert_eq!(first.sample_position, 0);
        assert_eq!(&first.samples[..2], &[0.2, 0.4]);
        assert_eq!(&first.samples[960..962], &[0.5, 0.8]);
        // Retire only the system sound: the microphone's remaining half frame
        // retains its position on the same output clock.
        mix.clear(0);
        assert!(mix.pop(false, 0.5).is_none());
        mix.push(1, frame(at, 30, [0.6, 0.8]));
        let next = mix.pop(false, 0.5).unwrap();
        assert_eq!(next.presentation_time, at + Duration::from_millis(20));
        assert_eq!(next.sample_position, 960);
        assert!(next.samples.chunks_exact(2).all(|pair| pair == [0.3, 0.4]));
        mix.clear(1);
        mix.push(1, frame(at, 100, [0.6, 0.8]));
        let gap = mix.pop(false, 0.0).unwrap();
        assert_eq!(gap.presentation_time, at + Duration::from_millis(100));
        assert_eq!(gap.sample_position, 4800);
        assert!(gap.samples.iter().all(|sample| *sample == 0.0));
        assert!(mix.pop(false, 1.0).is_none());
        mix.push(0, frame(at, 20, [0.2, 0.4]));
        assert!(mix.pop(false, 1.0).is_none());
    }

    #[test]
    fn reattachment_checks_each_input_before_alignment() {
        let epoch = Instant::now();
        let start = Some(epoch + Duration::from_millis(100));
        let mut mix = Mix::default();
        let mut early = frame(epoch, 101, [0.0, 0.25]);
        early.presentation_time -= Duration::from_millis(2);
        // Adjacent mic blocks can straddle approval even though their
        // positions on the sample clock put the second one at 101 ms.
        mix.push_after(1, frame(epoch, 81, [0.0, 0.1]), start);
        mix.push_after(0, frame(epoch, 101, [0.5, 0.0]), start);
        mix.push_after(1, early, start);
        mix.push_after(0, frame(epoch, 121, [0.5, 0.0]), start);
        mix.push_after(1, frame(epoch, 121, [0.0, 0.75]), start);
        let first = mix.pop(true, 1.0).unwrap();
        assert_eq!(first.presentation_time, epoch + Duration::from_millis(101));
        assert!(first.samples.chunks_exact(2).all(|pair| pair == [0.5, 0.0]));
        let second = mix.pop(true, 1.0).unwrap();
        assert_eq!(second.sample_position, 960);
        assert!(second.samples.chunks_exact(2).all(|pair| pair == [0.5, 0.75]));
    }

    #[test]
    fn a_stalled_input_only_holds_two_frames_and_cannot_replay_stale_pcm() {
        let mut mix = Mix::default();
        let epoch = Instant::now();
        let system = [0.25, 0.0];
        let voice = [0.0, 0.5];
        mix.push(0, frame(epoch, 0, system));
        mix.push(1, frame(epoch, 0, voice));
        assert_eq!(mix.pop(true, 1.0).unwrap().samples[..2], [0.25, 0.5]);
        for at in [20, 40] {
            mix.push(0, frame(epoch, at, system));
            assert!(mix.pop(true, 1.0).is_none());
        }
        mix.push(0, frame(epoch, 60, system));
        for at in [20, 40] {
            let output = mix.pop(true, 1.0).unwrap();
            assert_eq!(output.sample_position, at * 48);
            assert!(output.samples.chunks_exact(2).all(|pair| pair == system));
        }
        mix.push(1, frame(epoch, 20, voice));
        assert!(mix.pop(true, 1.0).is_none());
        mix.push(1, frame(epoch, 60, voice));
        let output = mix.pop(true, 1.0).unwrap();
        assert_eq!(output.sample_position, 60 * 48);
        assert!(output
            .samples
            .chunks_exact(2)
            .all(|pair| pair == [0.25, 0.5]));
    }

    #[test]
    fn continuous_inputs_keep_their_samples_when_their_device_clocks_differ() {
        // Each device numbers its own channel. Count holes in the entire
        // stream, including partial frames, even if the last second is fine.
        const FRAME_NS: u64 = 20_000_000;
        // A 300 s run fits within the 24-bit precision of each f32 sample.
        const SCALE: f32 = (1 << 24) as f32;
        for (system_period, mic_period, offset, delivery) in [
            (FRAME_NS, FRAME_NS + 2_000, 0, 0),
            (FRAME_NS + 2_000, FRAME_NS, 0, 0),
            (FRAME_NS, FRAME_NS, 17_000_000, 5_000_000),
            (FRAME_NS, FRAME_NS + 2_000, 7_000_000, 0), // 100 ppm slower
            (FRAME_NS, FRAME_NS - 2_000, 7_000_000, 3_000_000), // 100 ppm faster
        ] {
            let epoch = Instant::now();
            let mut mix = Mix::default();
            let mut captured = [0_u64; 2];
            let mut previous = [0_u32; 2];
            let mut cuts = [0; 2];
            let mut written = 0;
            loop {
                let arrivals = [
                    (captured[0] + 1) * system_period,
                    offset + (captured[1] + 1) * mic_period + delivery,
                ];
                let input = usize::from(arrivals[1] < arrivals[0]);
                if arrivals[input] > 300_000_000_000 {
                    break;
                }
                let index = captured[input];
                captured[input] += 1;
                let start = if input == 0 {
                    index * system_period
                } else {
                    offset + index * mic_period
                };
                let mut samples = vec![0.0; 1920];
                for (i, pair) in samples.chunks_exact_mut(2).enumerate() {
                    pair[input] = (index * 960 + i as u64 + 1) as f32 / SCALE;
                }
                mix.push(
                    input,
                    AudioFrame {
                        segment: 0,
                        sample_position: index * 960,
                        samples,
                        presentation_time: epoch + Duration::from_nanos(start),
                    },
                );
                while let Some(frame) = mix.pop(true, 1.0) {
                    assert_eq!(frame.sample_position, written);
                    written += 960;
                    for pair in frame.samples.chunks_exact(2) {
                        for i in 0..2 {
                            let sample = (pair[i] * SCALE) as u32;
                            if previous[i] != 0 && sample != previous[i] + 1 {
                                cuts[i] += 1;
                            }
                            previous[i] = sample;
                        }
                    }
                }
            }
            assert!(written >= 299 * 48_000);
            assert!(
                cuts.iter().all(|&n| n <= 3),
                "cuts {cuts:?}, mic period {mic_period} ns"
            );
            assert!(
                previous.iter().all(|&n| n > 299 * 48_000),
                "last samples {previous:?}"
            );
        }
    }
}
