use super::{checked, Decoder, Frames, Image};
use crate::capture::{qp, DegradationPreference, FrameTiming, Settings, VideoCodec};
use crate::EncodedFrame;
use anyhow::{ensure, Context as _, Result};
use cidre::{cf, cv};
use std::time::{Duration, Instant};

fn image(index: usize) -> Result<Image> {
    let (width, height) = if (20..40).contains(&index) {
        (160, 90)
    } else {
        (320, 180)
    };
    let attrs = cf::Dictionary::with_keys_values(
        &[cv::pixel_buffer_keys::io_surf_props()],
        &[&*cf::Dictionary::new()],
    )
    .context("synthetic image attributes")?;
    let mut pixels = checked(cv::PixelBuf::new(
        width,
        height,
        cv::PixelFormat::_32_BGRA,
        Some(&attrs),
    ))?;
    unsafe {
        checked(
            pixels
                .lock_base_addr(cv::pixel_buffer::LockFlags::DEFAULT)
                .result(),
        )?
    };
    let filled = (|| -> Result<()> {
        let stride = pixels.bytes_per_row();
        let address = unsafe { pixels.base_address_mut() }.cast::<u8>();
        ensure!(
            !address.is_null() && stride >= width * 4,
            "invalid BGRA buffer"
        );
        // Only this new, locked image is mutable; unlock before publishing it.
        let bytes = unsafe { std::slice::from_raw_parts_mut(address, stride * height) };
        let left = index * 7 % (width - 40);
        for y in 0..height {
            for x in 0..width {
                let moving = (left..left + 40).contains(&x);
                let pixel = [
                    x as u8,
                    if moving { 255 } else { y as u8 },
                    (x ^ y) as u8,
                    255,
                ];
                bytes[y * stride + x * 4..y * stride + x * 4 + 4].copy_from_slice(&pixel);
            }
        }
        Ok(())
    })();
    let unlocked = unsafe { pixels.unlock_lock_base_addr(cv::pixel_buffer::LockFlags::DEFAULT) };
    filled?;
    checked(unlocked.result())?;
    Ok(Image::copied(pixels, (width as f64, height as f64)))
}

// Actual production VT encode/decode with synthetic CoreVideo images, no SC/TCC.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn synthetic_h264_roundtrip_preserves_source_time_and_stops() -> Result<()> {
    let frames = Frames::new(FrameTiming::Source)?;
    let mut encoding = frames.encode(
        Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 320,
            height: 180,
            fps: 30,
            bitrate: 500_000,
        },
        VideoCodec::H264,
    )?;
    let control = encoding.control();
    let mut sibling = frames.encode(
        Settings {
            degradation_preference: DegradationPreference::MaintainResolution,
            width: 160,
            height: 90,
            fps: 30,
            bitrate: 500_000,
        },
        VideoCodec::H264,
    )?;
    let sibling_control = sibling.control();
    let mut decoder = Decoder::new(frames.clock())?;
    let mut sibling_decoder = Decoder::new(frames.clock())?;
    // Historical source time makes replacing it with encode/arrival time visible.
    let epoch = Instant::now() - Duration::from_secs(5);
    let forced_time = epoch + Duration::from_nanos(30 * 33_333_333);
    let restored_time = epoch + Duration::from_nanos(40 * 33_333_333);
    let mut published = Vec::new();
    let (mut aus, mut decoded) = (0, 0);
    let (mut last_au, mut last_decoded) = (None, None);
    let (mut forced_idr, mut decoded_after_force) = (false, false);
    let mut decoded_after_restore = false;
    let mut feedback = qp::H264::default();
    let mut qp_samples = 0;
    let mut sizes = Vec::new();
    let mut observe = |frame: EncodedFrame, published: &[Instant]| -> Result<bool> {
        ensure!(
            published.contains(&frame.presentation_time),
            "AU lost source time"
        );
        ensure!(
            last_au.is_none_or(|last| frame.presentation_time > last),
            "AU PTS reversed"
        );
        last_au = Some(frame.presentation_time);
        let index = published
            .iter()
            .position(|time| *time == frame.presentation_time)
            .unwrap();
        let size = if (20..40).contains(&index) {
            (160, 90)
        } else {
            (320, 180)
        };
        let types: Vec<_> = crate::media::h264::nals(&frame.bytes)?
            .map(|nal| nal[0] & 31)
            .collect();
        if sizes.last() != Some(&size) {
            ensure!(
                frame.keyframe && [7, 8, 5].iter().all(|kind| types.contains(kind)),
                "new geometry lacks independent SPS/PPS/IDR"
            );
            sizes.push(size);
        }
        qp_samples += usize::from(feedback.parse(&frame.bytes).is_some());
        forced_idr |= frame.presentation_time >= forced_time
            && frame.presentation_time < restored_time
            && frame.keyframe
            && types.contains(&5);
        aus += 1;
        decoder.decode(&frame, &mut |_, time, format| {
            ensure!(
                (format.width, format.height) == size,
                "decoded size does not follow the source"
            );
            ensure!(published.contains(&time), "decoder lost source time");
            ensure!(
                last_decoded.is_none_or(|last| time > last),
                "decoded PTS reversed"
            );
            last_decoded = Some(time);
            decoded += 1;
            decoded_after_force |= time >= forced_time && time < restored_time;
            decoded_after_restore |= time >= restored_time;
            Ok(())
        })?;
        Ok(forced_idr && decoded_after_force && decoded_after_restore)
    };
    let mut sibling_frames = 0;
    let mut sibling_last = None;
    let mut observe_sibling = |frame: EncodedFrame, published: &[Instant]| -> Result<bool> {
        ensure!(
            published.contains(&frame.presentation_time),
            "sibling lost source time"
        );
        sibling_decoder.decode(&frame, &mut |_, time, format| {
            ensure!(
                (format.width, format.height) == (160, 90),
                "sibling geometry changed"
            );
            ensure!(
                sibling_last.is_none_or(|last| time > last),
                "sibling PTS reversed"
            );
            sibling_last = Some(time);
            sibling_frames += 1;
            Ok(())
        })?;
        Ok(sibling_frames > 1 && sibling_last.is_some_and(|time| time >= restored_time))
    };
    let mut ticks = tokio::time::interval(Duration::from_nanos(33_333_333));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut roundtrip = false;
        let mut sibling_ready = false;
        while published.len() < 60 || !roundtrip || !sibling_ready {
            tokio::select! {
                _ = ticks.tick(), if published.len() < 60 => {
                    let index = published.len();
                    let time = epoch + Duration::from_nanos(index as u64 * 33_333_333);
                    if index == 20 { control.set_bitrate(150_000)?; }
                    if index == 30 { control.force_keyframe()?; }
                    if index == 40 { control.set_bitrate(800_000)?; }
                    published.push(time);
                    frames.publish(image(index)?, time);
                }
                frame = encoding.recv() => {
                    roundtrip = observe(frame.context("encoding ended before roundtrip")??, &published)?;
                }
                frame = sibling.recv() => {
                    sibling_ready = observe_sibling(frame.context("sibling ended before roundtrip")??, &published)?;
                }
            }
        }
        Ok::<_, anyhow::Error>(())
    }).await.context("synthetic VT roundtrip timed out")??;
    frames.finish(None);
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(frame) = encoding.recv().await {
            observe(frame?, &published)?;
        }
        while let Some(frame) = sibling.recv().await {
            observe_sibling(frame?, &published)?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("source finish did not end encoding")??;
    drop(observe);
    drop(observe_sibling);
    ensure!(
        aus > 1 && decoded > 1 && forced_idr && decoded_after_force,
        "no decoded progress through forced IDR"
    );
    ensure!(
        sizes == [(320, 180), (160, 90), (320, 180)],
        "size replacement and restoration were not observed: {sizes:?}"
    );
    ensure!(qp_samples > 0, "VT supplied no readable H264 QP feedback");
    ensure!(
        sibling_frames > 1,
        "healthy sibling did not decode pictures"
    );
    ensure!(
        control.is_stopped() && sibling_control.is_stopped(),
        "encoding control remained active"
    );
    tokio::time::timeout(
        Duration::from_secs(3),
        tokio::task::spawn_blocking(move || {
            let primary = encoding.stop();
            let sibling = sibling.stop();
            primary.and(sibling)
        }),
    )
    .await
    .context("encoding join timed out")???;
    eprintln!("synthetic VT roundtrip: aus={aus} decoded={decoded} qpSamples={qp_samples} sizes={sizes:?} siblingDecoded={sibling_frames} sourcePTS=preserved forcedIDR=true joined=true");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn static_refresh_preserves_the_next_due_capture() -> Result<()> {
    async fn next(encoding: &mut super::Encoding) -> Result<EncodedFrame> {
        tokio::time::timeout(Duration::from_secs(3), encoding.recv())
            .await
            .context("timed out waiting for VT output")?
            .context("encoding ended early")?
    }

    for offset_us in [-20_000_i64, 1] {
        let frames = Frames::new(FrameTiming::Capture)?;
        let mut encoding = frames.encode(
            Settings {
                degradation_preference: DegradationPreference::Balanced,
                width: 320,
                height: 180,
                fps: 10,
                bitrate: 1_000_000,
            },
            VideoCodec::H264,
        )?;
        let control = encoding.control();
        let implementation = control.implementation_reader();
        assert_eq!(implementation(), None);
        let first = Instant::now() - Duration::from_secs(1);
        frames.publish(image(0)?, first);
        ensure!(next(&mut encoding).await?.presentation_time == first);
        let first_identity = implementation().context("missing H264 execution after first AU")?;
        encoding.control().force_keyframe()?;
        let refresh = next(&mut encoding).await?;
        ensure!(refresh.keyframe && refresh.presentation_time > first);
        let offset = Duration::from_micros(offset_us.unsigned_abs());
        let raw = if offset_us < 0 {
            refresh.presentation_time - offset
        } else {
            refresh.presentation_time + offset
        };
        // One case also rebuilds the session at the next capture.
        let resize = offset_us > 0;
        frames.publish(image(if resize { 20 } else { 1 })?, raw);
        let fresh = next(&mut encoding).await?;
        if resize {
            ensure!(fresh.keyframe);
            let next_identity = implementation().context("missing H264 execution after resize")?;
            eprintln!("VT H264 before and after resize: {first_identity:?}, {next_identity:?}");
        }
        ensure!(
            fresh.presentation_time == refresh.presentation_time + Duration::from_nanos(11_112),
            "first changed image after static refresh, source offset {offset_us} us"
        );
        frames.finish(None);
        tokio::task::spawn_blocking(move || encoding.stop()).await??;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a Mac with a VideoToolbox HEVC Main encoder"]
async fn hevc_capture_emits_independent_main_picture() -> Result<()> {
    let codec = VideoCodec::Hevc { main_tier_ceiling: 153 };
    ensure!(super::encoding::available(codec, crate::capture::EncodingExecution::Auto));
    let frames = Frames::new(FrameTiming::Capture)?;
    let mut encoding = frames.encode(Settings {
        degradation_preference: DegradationPreference::Balanced,
        width: 320, height: 180, fps: 10, bitrate: 1_000_000,
    }, codec)?;
    let control = encoding.control();
    let implementation = control.implementation_reader();
    assert_eq!(implementation(), None);
    frames.publish(image(0)?, Instant::now());
    let first = tokio::time::timeout(Duration::from_secs(3), encoding.recv()).await?
        .context("HEVC encoding ended before first picture")??;
    let actual = crate::media::encodings::first_codec(codec, &first)?;
    ensure!(actual.mime_type.eq_ignore_ascii_case("video/H265"));
    let identity = implementation().context("missing HEVC execution after first AU")?;
    eprintln!("VT HEVC selected {identity:?}");
    frames.finish(None);
    tokio::task::spawn_blocking(move || encoding.stop()).await??;
    Ok(())
}

fn decode_first_rgb(frame: &EncodedFrame) -> Result<Vec<u8>> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-c:v", "libdav1d", "-f", "obu", "-i", "pipe:0",
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    child.stdin.take().unwrap().write_all(&frame.bytes)?;
    let output = child.wait_with_output()?;
    ensure!(output.status.success(), "AV1 decode: {}", String::from_utf8_lossy(&output.stderr));
    Ok(output.stdout)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn software_av1_converts_color_and_rebuilds_after_resize() -> Result<()> {
    use crate::capture::{ActualEncoderExecution, EncoderImplementation};

    let frames = Frames::new(FrameTiming::Capture)?;
    let mut encoding = super::Encoding::start(frames.clone(), Settings {
        degradation_preference: DegradationPreference::Balanced,
        width: 320, height: 180, fps: 10, bitrate: 1_000_000,
    }, VideoCodec::Av1, crate::capture::EncodingExecution::Software)?;
    let control = encoding.control();
    let implementation = control.implementation_reader();
    assert_eq!(implementation(), None);
    let expected = EncoderImplementation {
        provider: Some("libaom".into()),
        execution: ActualEncoderExecution::Software,
    };

    let start = Instant::now();
    for (n, index, width, height) in [(0, 0, 320, 180), (1, 1, 320, 180), (2, 20, 160, 90)] {
        tokio::time::sleep_until(tokio::time::Instant::from_std(start + Duration::from_millis(n * 200))).await;
        let time = Instant::now();
        if n == 1 { encoding.control().set_bitrate(800_000)?; }

        frames.publish(image(index)?, time);
        let frame = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let frame = encoding.recv().await.context("encoder ended")??;
                if frame.presentation_time >= time { return Ok::<_, anyhow::Error>(frame); }
            }
        }).await??;
        ensure!(frame.presentation_time == time);
        let frame = if n == 1 {
            encoding.control().force_keyframe()?;
            let refresh = tokio::time::timeout(Duration::from_secs(3), encoding.recv()).await?.context("missing forced refresh")??;
            ensure!(refresh.presentation_time > time); refresh
        } else { frame };
        ensure!(frame.keyframe);
        assert_eq!(implementation().as_ref(), Some(&expected));
        crate::media::encodings::first_codec(VideoCodec::Av1, &frame)?;
        let rgb = decode_first_rgb(&frame)?;
        ensure!(rgb.len() == width * height * 3);
        let x = index * 7 % (width - 40) + 12;
        let pixel = &rgb[(4 * width + x) * 3..][..3];
        ensure!(pixel[1] > 195 && pixel[0] < 185 && pixel[2] < 185, "unexpected decoded green patch {pixel:?}");
    }
    frames.finish(None);
    tokio::task::spawn_blocking(move || encoding.stop()).await??;
    assert_eq!(implementation(), None);
    assert!(control.is_stopped());
    Ok(())
}

#[test]
fn software_av1_accepts_independent_padded_nv12_planes() -> Result<()> {
    const W: usize = 128;
    const H: usize = 64;
    let (ys, uvs) = (W + 32, W + 64);
    let mut y = vec![0; ys * H];
    let mut uv = vec![0; uvs * H / 2];
    for row in y.chunks_mut(ys) { row[..W].fill(81); }
    for row in uv.chunks_mut(uvs) {
        for pixel in row[..W].chunks_exact_mut(2) { pixel.copy_from_slice(&[90, 240]); }
    }
    let mut encoder = crate::capture::aom_software::Encoder::new(Settings {
        width: W as u32, height: H as u32, fps: 30, bitrate: 500_000,
        degradation_preference: DegradationPreference::Balanced,
    })?;
    // SAFETY: each independent allocation contains all visible rows at its own stride.
    let unit = unsafe { encoder.encode_planes(y.as_ptr(), ys, uv.as_ptr(), uvs, 0, 333_333, true) }?
        .context("missing NV12 frame")?;
    ensure!(unit.keyframe);
    let rgb = decode_first_rgb(&EncodedFrame { bytes: unit.bytes, keyframe: true, vp8: None,
        presentation_time: Instant::now() })?;
    ensure!(rgb.len() == W * H * 3);
    for row in [1, H / 2, H - 2] {
        let pixel = &rgb[(row * W + W / 2) * 3..][..3];
        ensure!(pixel[0] > 210 && pixel[1] < 45 && pixel[2] < 45, "bad independent-stride row {row}: {pixel:?}");
    }
    Ok(())
}
