# WebRTC quality adaptation

The [Rust capture policy](../../../crates/native/src/capture/adaptation.rs)
is a semantic port at WebRTC commit
[`3710345e71ad3a7c1f4ed4efef152fd4fc24869a`](https://webrtc.googlesource.com/src/+/3710345e71ad3a7c1f4ed4efef152fd4fc24869a/):

- `modules/video_coding/utility/quality_scaler.{h,cc}` and
  `rtc_base/numerics/{exp_filter,moving_average}.{h,cc}` own QP smoothing,
  drop samples and check timing.
- `call/adaptation/video_stream_adapter.{h,cc}` and
  `rtc_base/experiments/balanced_degradation_settings.{h,cc}` own pixel/FPS
  restrictions, both counters and default balanced behavior.
- `rtc_base/experiments/quality_scaling_experiment.{h,cc}` supplies the non-iOS
  VP8 29/95 and H264 24/37 defaults. The resource manager enables QP adaptation
  for balanced/motion and disables it for maintain-resolution.
- `video/adaptation/quality_scaler_resource.cc` owns optional-QP reporting:
  missing QP supplies no sample, while actual encoder/media-optimization drops
  can still trigger adaptation.
- `video/adaptation/overuse_frame_detector.{h,cc}` and
  `video/adaptation/encode_usage_resource.{h,cc}` own the default software
  processing-usage window, 42/85 thresholds and overuse/recovery hysteresis.
  The Rust port selects SendProcessingUsage1, without field-trial estimator2.
- `video/adaptation/video_stream_encoder_resource_manager.cc` selects 150/200
  thresholds for hardware acceleration. Both modes seed the filter and
  warm-up estimate from their threshold midpoint.

The quality limitation reason and its accumulated durations are a semantic port
at WebRTC commit
[`8991c9a3c51f4dff78f3d5dfb1946e2c22691a01`](https://webrtc.googlesource.com/src/+/8991c9a3c51f4dff78f3d5dfb1946e2c22691a01/),
whose rule counts dropped frames where the commit above does not:

- `video/send_statistics_proxy.cc` (`UpdateAdaptationStats`, `OnFrameDropped`)
  owns the reason: bandwidth while a quality adaptation is in force or a fifth
  of a second's frames are dropped by the encoder or the rate limiter, else
  processing while a processing adaptation is in force, else none.
- `rtc_base/rate_tracker.cc` owns the second of 100 ms buckets, and
  `video/quality_limitation_reason_tracker.cc` the time under each reason.

That port is for one stream. It omits layers the allocator holds back and an
encoder's internal scaler, finds the reason at the worker's tick where upstream
finds it at each frame, and counts whole buckets where upstream weighs the
oldest.

Each Windows/Android encoding worker owns one policy, its applied size/cadence
and real encoder feedback. Windows software encoders and macOS software AV1 also
measure admitted encode work through successful completion, before output waits;
conversion/readback and downstream waiting are outside that interval. One policy
combines QP and processing restrictions. Windows hardware pairs MFT input and
output by their full presentation timestamp. An actual downstream queue wait
discards only unfinished timing pairs, whose completion could not be observed
while the worker was blocked. Android uses matching complete
MediaCodec output and selects thresholds from the actual provider's reported
execution. Timing state is dropped when the encoder retires. Maintain-framerate
adjusts pixels, maintain-resolution adjusts FPS, and balanced uses the same
upstream restriction rules. macOS VideoToolbox uses the selected session's
hardware/software property and measures submission to the output callback,
before access-unit copying. Its implementation is published after a valid
picture, and session replacement retires it. The existing FrameDropper remains
the byte-budget owner. User settings, transport allocations and capture/source
timestamps retain their existing owners; QP and automatic restrictions do not
make a new IPC loop.

The port selects those defaults explicitly and uses a monotonic caller tick in
place of TaskQueue scheduling. It omits field-trial parsing, unused QP arithmetic
averages/media-only drop windows, encoder-specific bitrate-limit tables and the
general ResourceAdaptationProcessor. Processing usage checks are due after 100 ms,
then every 5 s, on the existing worker's admission/completion callbacks; blocked
workers do not synthesize catch-up checks. Upstream balanced defaults and recovery
hysteresis are retained. This is not the complete WebRTC sender pipeline.

For synchronous software workers, the idle reset uses the later of the last
admission and its matching completion, rather than only the last admission in
the pinned implementation. A long successful encode is busy time, so it does
not clear the sample history. Genuine idle still resets it. The upstream
120-sample bootstrap remains unchanged. The absence of a processing restriction
does not by itself mean that the encoder has spare CPU capacity.

The pinned C++ implementation and Rust candidate matched across VP8/H264,
balanced/motion, disabled detail, threshold/drop boundaries, delayed size changes,
both counters, initial cadence and full restoration. The maintained Rust tests
retain representative upstream result vectors and the source-FPS hint boundary;
runtime/platform evidence remains with the existing verification owner.

Original copyright notices, [LICENSE](LICENSE), [PATENTS](PATENTS) and
[AUTHORS](AUTHORS) are retained. App/Android packaging includes these texts through
the existing [license collector](../../../scripts/package-licenses.mjs).
