use super::*;
use crate::capture::cadence::Cadence;

fn settings() -> Settings {
    Settings {
        width: 640,
        height: 360,
        fps: 30,
        bitrate: 1_500_000,
        degradation_preference: Mode::Balanced,
    }
}

fn samples(policy: &mut QualityPolicy, qp: i32, at_ms: u64) {
    for offset in 0..60 {
        policy.report_encoded(Some(qp), (at_ms + offset * 10) * 1_000);
    }
}

#[test]
fn balanced_restrictions_and_recovery_match_the_pinned_cpp_trace() {
    // Expected decisions from the actual upstream C++ fixture at the pin in
    // native/third_party/webrtc-adaptation, including FPS before pixel recovery.
    for codec in [Codec::Vp8, Codec::H264] {
        let high = if codec == Codec::Vp8 { 110 } else { 45 };
        let mut policy = QualityPolicy::new(codec, Mode::Balanced, 0);
        let mut now = 0;
        for (pixels, fps, qp, max_pixels, target_pixels, max_fps, resolutions, rates) in [
            (230_400, 30, high, None, None, Some(15), 0, 1),
            (230_400, 30, high, Some(138_240), None, Some(15), 1, 1),
            (230_400, 30, high, Some(138_240), None, Some(15), 1, 1),
            (138_240, 15, high, Some(138_240), None, Some(10), 1, 2),
            (138_240, 10, high, Some(82_944), None, Some(10), 2, 2),
            (82_944, 10, high, Some(82_944), None, Some(10), 2, 2),
            (82_944, 10, 10, Some(82_944), None, Some(15), 2, 1),
            (82_944, 15, 10, Some(331_776), Some(138_240), Some(15), 1, 1),
            (138_240, 15, 10, None, None, Some(15), 0, 1),
            (230_400, 15, 10, None, None, None, 0, 0),
        ] {
            samples(&mut policy, qp, now + 1);
            now += if now == 0 { 2_000 } else { 5_000 };
            policy.tick(now, Input { pixels, fps });
            assert_eq!(
                policy.restrictions(),
                Restrictions {
                    max_pixels,
                    target_pixels,
                    max_fps
                }
            );
            assert_eq!(
                (
                    policy.adaptation.resolution_adaptations,
                    policy.adaptation.fps_adaptations
                ),
                (resolutions, rates)
            );
        }
    }
}

#[test]
fn motion_waits_for_applied_size_and_codec_qp_scales_remain_distinct() {
    for (codec, high_threshold) in [(Codec::Vp8, 95), (Codec::H264, 37)] {
        let mut policy = QualityPolicy::new(codec, Mode::MaintainFramerate, 0);
        let input = Input {
            pixels: 230_400,
            fps: 30,
        };
        samples(&mut policy, high_threshold, 0);
        policy.tick(2_000, input);
        assert_eq!(policy.restrictions(), Restrictions::default());
        // A fresh constant-QP generation isolates the strict threshold boundary.
        let mut policy = QualityPolicy::new(codec, Mode::MaintainFramerate, 0);
        samples(&mut policy, high_threshold + 1, 0);
        policy.tick(2_000, input);
        assert_eq!(policy.restrictions().max_pixels, Some(138_240));
        samples(&mut policy, high_threshold + 1, 2_001);
        policy.tick(7_000, input);
        assert_eq!(policy.adaptation.resolution_adaptations, 1);
        samples(&mut policy, 10, 7_001);
        policy.tick(
            12_000,
            Input {
                pixels: 138_240,
                ..input
            },
        );
        assert_eq!(policy.restrictions(), Restrictions::default());
    }
}

#[test]
fn missing_qp_does_not_invent_samples_but_real_drops_still_count() {
    let input = Input {
        pixels: 230_400,
        fps: 30,
    };
    let mut policy = QualityPolicy::new(Codec::H264, Mode::MaintainFramerate, 0);
    for at in 0..150 {
        policy.report_encoded(None, at * 10_000);
    }
    policy.tick(2_000, input);
    assert_eq!(policy.drops.count, 0);
    assert_eq!(policy.restrictions(), Restrictions::default());
    for _ in 0..60 {
        policy.report_drop();
    }
    policy.tick(4_000, input);
    assert_eq!(policy.restrictions().max_pixels, Some(138_240));

    let mut detail = QualityPolicy::new(Codec::H264, Mode::MaintainResolution, 0);
    samples(&mut detail, 51, 0);
    for _ in 0..150 {
        detail.report_drop();
    }
    detail.tick(2_000, input);
    assert_eq!(detail.restrictions(), Restrictions::default());
}

#[cfg(feature = "capture")]
#[test]
fn codecs_without_qp_report_transient_drops_without_restricting_the_source() {
    let input = Input {
        pixels: 230_400,
        fps: 30,
    };
    for codec in [Codec::Av1, Codec::Hevc { main_tier_ceiling: 120 }] {
        let mut policy = QualityPolicy::new(codec, Mode::MaintainFramerate, 0);
        // Drop one in three frames for six seconds, then encode every frame.
        for frame in 0..360 {
            let now_ms = frame * 1_000 / 30;
            policy.tick(now_ms, input);
            if frame < 180 && frame % 3 == 0 {
                policy.report_drop();
            } else {
                policy.report_encoded(None, now_ms * 1_000);
            }
        }
        policy.tick(12_000, input);
        assert_eq!(policy.restrictions(), Restrictions::default(), "{codec:?}");
        let durations = policy.limitation().durations;
        assert!(durations.bandwidth > 0);
        assert_eq!(durations.cpu, 0);
        policy.tick(13_000, input);
        assert_eq!(policy.limitation().durations.bandwidth, durations.bandwidth);
    }
}

#[test]
fn source_fps_hint_does_not_cap_an_explicit_higher_cadence() {
    let requested = settings();
    let restriction = Restrictions {
        max_fps: Some(40),
        ..Default::default()
    };
    assert_eq!(restriction.frame_rate_limit(Some(requested.fps)), Some(30));
    assert_eq!(restriction.frame_rate_limit(None), Some(40));
    // Codec nominal FPS may remain 30 while source timestamps are admitted at 40.
    let applied = restriction.apply(requested, None);
    assert_eq!(applied.fps, 30);
    let mut cadence = Cadence::new(restriction.frame_rate_limit(None).unwrap());
    let kept = (0..600)
        .filter(|i| cadence.accept(i * 10_000_000 / 60))
        .count();
    assert!((400..=401).contains(&kept), "kept {kept} source frames");
    assert_eq!(Restrictions::default().frame_rate_limit(None), None);
    assert_eq!(Restrictions::default().apply(requested, None), requested);

    let upstream_restore = Restrictions {
        max_fps: Some(UNLIMITED - 2),
        ..Default::default()
    };
    assert_eq!(upstream_restore.frame_rate_limit(None), Some(UNLIMITED - 2));
    assert_eq!(upstream_restore.apply(requested, None).fps, 30);
    let limited = Restrictions {
        max_pixels: Some(138_240),
        max_fps: Some(15),
        ..Default::default()
    }
    .apply(requested, Some(requested.fps));
    assert_eq!(limited.fps, 15);
    assert!(limited.width * limited.height <= 138_240);
    assert_eq!(
        (requested.width, requested.height, requested.fps),
        (640, 360, 30)
    );
}

#[test]
fn balanced_rejects_the_whole_proposal_when_its_second_step_hits_the_floor() {
    let mut policy = QualityPolicy::new(Codec::Vp8, Mode::Balanced, 0);
    samples(&mut policy, 110, 0);
    policy.tick(
        2_000,
        Input {
            pixels: 80_000,
            fps: 10,
        },
    );
    assert_eq!(policy.restrictions(), Restrictions::default());
    assert_eq!(
        (
            policy.adaptation.resolution_adaptations,
            policy.adaptation.fps_adaptations
        ),
        (0, 0)
    );
}

#[test]
fn processing_recovery_cannot_release_quality_restrictions_and_vice_versa() {
    let mut policy = QualityPolicy::new(Codec::H264, Mode::MaintainFramerate, 0);
    samples(&mut policy, 45, 0);
    policy.tick(
        2_000,
        Input {
            pixels: 230_400,
            fps: 30,
        },
    );
    assert_eq!(policy.restrictions().max_pixels, Some(138_240));
    policy.report_processing(
        UsageSignal::Overuse,
        Input {
            pixels: 138_240,
            fps: 30,
        },
    );
    assert_eq!(policy.restrictions().max_pixels, Some(82_944));
    samples(&mut policy, 10, 6_000);
    policy.tick(
        7_000,
        Input {
            pixels: 82_944,
            fps: 30,
        },
    );
    assert_eq!(
        policy.restrictions().max_pixels,
        Some(82_944),
        "QP recovery released processing constraint"
    );
    policy.report_processing(
        UsageSignal::Underuse,
        Input {
            pixels: 82_944,
            fps: 30,
        },
    );
    assert_eq!(policy.restrictions(), Restrictions::default());

    samples(&mut policy, 45, 11_000);
    policy.tick(
        12_000,
        Input {
            pixels: 230_400,
            fps: 30,
        },
    );
    policy.report_processing(
        UsageSignal::Overuse,
        Input {
            pixels: 138_240,
            fps: 30,
        },
    );
    policy.report_processing(
        UsageSignal::Underuse,
        Input {
            pixels: 82_944,
            fps: 30,
        },
    );
    assert_eq!(
        policy.restrictions().max_pixels,
        Some(138_240),
        "processing recovery released QP constraint"
    );
}

#[test]
fn retiring_processing_preserves_quality_restriction_and_duration_history() {
    let mut policy = QualityPolicy::new(Codec::H264, Mode::MaintainFramerate, 0);
    let input = |pixels| Input { pixels, fps: 30 };
    policy.report_processing(UsageSignal::Overuse, input(921_600));
    policy.tick(1_000, input(552_960));
    samples(&mut policy, 45, 1_000);
    policy.tick(2_000, input(552_960));
    let quality = policy.adaptation.restrictions;
    assert_eq!(quality.max_pixels, Some(331_776));

    policy.report_processing(UsageSignal::Overuse, input(331_776));
    assert_eq!(policy.restrictions().max_pixels, Some(199_065));
    policy.clear_processing(2_500);
    assert_eq!(policy.restrictions(), quality);
    assert_eq!(policy.limitation().durations.cpu, 1_500);
    policy.tick(3_000, input(331_776));
    assert_eq!(policy.limitation().durations.cpu, 1_500);
    assert_eq!(policy.limitation().durations.bandwidth, 500);
}

#[test]
fn processing_uses_the_requested_degradation_preference() {
    for (mode, pixels, fps) in [
        (Mode::MaintainFramerate, Some(138_240), None),
        (Mode::MaintainResolution, None, Some(20)),
        (Mode::Balanced, None, Some(15)),
    ] {
        let mut policy = QualityPolicy::new(Codec::H264, mode, 0);
        policy.report_processing(
            UsageSignal::Overuse,
            Input {
                pixels: 230_400,
                fps: 30,
            },
        );
        assert_eq!(
            (
                policy.restrictions().max_pixels,
                policy.restrictions().max_fps
            ),
            (pixels, fps)
        );
        policy.report_processing(
            UsageSignal::Underuse,
            Input {
                pixels: pixels.unwrap_or(230_400),
                fps: fps.unwrap_or(30),
            },
        );
        assert_eq!(policy.restrictions(), Restrictions::default());
    }
    let mut detail = QualityPolicy::new(Codec::H264, Mode::MaintainResolution, 0);
    detail.report_processing(
        UsageSignal::Overuse,
        Input {
            pixels: 230_400,
            fps: 0,
        },
    );
    assert_eq!(detail.restrictions(), Restrictions::default());
    for (input, maximum) in [(30, 20), (20, 13)] {
        detail.report_processing(
            UsageSignal::Overuse,
            Input {
                pixels: 230_400,
                fps: input,
            },
        );
        assert_eq!(detail.restrictions().max_fps, Some(maximum));
    }
    detail.report_processing(
        UsageSignal::Underuse,
        Input {
            pixels: 230_400,
            fps: 13,
        },
    );
    assert_eq!(detail.restrictions().max_fps, Some(19));
    detail.report_processing(
        UsageSignal::Underuse,
        Input {
            pixels: 230_400,
            fps: 19,
        },
    );
    assert_eq!(detail.restrictions(), Restrictions::default());
}

#[cfg(feature = "capture")]
#[test]
fn limitation_durations_count_a_fifth_of_a_seconds_frames_dropped_as_bandwidth() {
    // AV1 supplies no QP, so only the dropper can claim bandwidth.
    // One frame each 100 ms: `dropped` names the turns whose frame the dropper refused.
    let run = |dropped: &[u64], processing_reduced| {
        let mut policy = QualityPolicy::new(Codec::Av1, Mode::MaintainFramerate, 0);
        let input = Input { pixels: 230_400, fps: 10 };
        if processing_reduced {
            policy.report_processing(UsageSignal::Overuse, input);
        }
        for turn in 1..=30 {
            policy.tick(turn * 100, input);
            if dropped.contains(&turn) {
                policy.report_drop();
            } else {
                policy.report_encoded(None, turn * 100_000);
            }
        }
        policy.limitation()
    };
    assert_eq!(run(&[11], false).durations, LimitationDurations { none: 3_000, bandwidth: 0, cpu: 0 });
    // Two of a second's ten frames are found at the 13th tick and leave it at the 22nd.
    assert_eq!(run(&[11, 12], false).durations, LimitationDurations { none: 2_100, bandwidth: 900, cpu: 0 });
    let mixed = run(&[11, 12], true);
    assert_eq!(mixed.durations, LimitationDurations { none: 100, bandwidth: 900, cpu: 2_000 });
    assert_eq!(mixed.processing_since, Some(100));
}

#[test]
fn limitation_durations_follow_adaptations_with_bandwidth_before_processing() {
    let full = Input { pixels: 230_400, fps: 30 };
    let reduced = Input { pixels: 138_240, fps: 30 };
    let mut policy = QualityPolicy::new(Codec::H264, Mode::MaintainFramerate, 0);
    samples(&mut policy, 45, 0);
    // The check at 2 s reduces the picture for quality, and the next tick finds it reduced.
    for now in [2_000, 3_000, 5_000] {
        policy.tick(now, full);
    }
    assert_eq!(policy.limitation().durations, LimitationDurations { none: 3_000, bandwidth: 2_000, cpu: 0 });
    // A reduced picture that drops nothing is still held for bandwidth, until its check restores it.
    samples(&mut policy, 10, 6_000);
    policy.tick(7_000, reduced);
    assert_eq!(policy.restrictions(), Restrictions::default());
    policy.report_processing(UsageSignal::Overuse, full);
    for now in [8_000, 9_000] {
        policy.tick(now, reduced);
    }
    assert_eq!(policy.limitation().durations, LimitationDurations { none: 3_000, bandwidth: 5_000, cpu: 1_000 });
    // Both hold from the check at 12 s.
    samples(&mut policy, 45, 9_000);
    for now in [12_000, 13_000, 14_000] {
        policy.tick(now, full);
    }
    assert_eq!(policy.limitation().durations, LimitationDurations { none: 3_000, bandwidth: 6_000, cpu: 5_000 });
    // Every millisecond through the last tick is under one reason.
    assert_eq!(policy.limitation().durations.counted(), 14_000);
    assert_eq!(policy.limitation().processing_since, Some(8_000));
    policy.clear_processing(14_000);
    assert_eq!(policy.limitation().processing_since, None);
}

#[test]
fn unconfirmed_drops_feed_the_scaler_without_claiming_bandwidth() {
    let run = |confirmed| {
        let mut policy = QualityPolicy::new(Codec::H264, Mode::MaintainFramerate, 0);
        for turn in 1..=10 {
            policy.tick(turn * 100, Input { pixels: 230_400, fps: 10 });
            if confirmed {
                policy.report_drop();
            } else {
                policy.report_unconfirmed_drop();
            }
        }
        (policy.drops.count, policy.drops.sum, policy.limitation().durations.bandwidth)
    };
    let (count, sum, bandwidth) = run(false);
    assert_eq!((count, sum, bandwidth), (10, 1_000, 0));
    let (confirmed_count, confirmed_sum, confirmed_bandwidth) = run(true);
    assert_eq!((confirmed_count, confirmed_sum), (count, sum));
    assert!(confirmed_bandwidth > 0);
}
