use anyhow::{ensure, Result};
use libaom_sys as aom;
use std::{mem::MaybeUninit, ptr};

pub(super) struct Encoder {
    ctx: Box<aom::aom_codec_ctx_t>,
    cfg: aom::aom_codec_enc_cfg_t,
}

pub(super) struct AccessUnit {
    pub bytes: Vec<u8>,
    pub keyframe: bool,
}

fn content_tuning(preference: super::DegradationPreference) -> i32 {
    match preference {
        super::DegradationPreference::MaintainFramerate => aom::AOM_CONTENT_DEFAULT as i32,
        super::DegradationPreference::MaintainResolution
        | super::DegradationPreference::Balanced => aom::AOM_CONTENT_SCREEN as i32,
    }
}

impl Encoder {
    pub fn new(settings: super::Settings) -> Result<Self> {
        let iface = unsafe { aom::aom_codec_av1_cx() };
        let mut cfg = MaybeUninit::zeroed();
        let rc = unsafe {
            aom::aom_codec_enc_config_default(iface, cfg.as_mut_ptr(), aom::AOM_USAGE_REALTIME)
        };
        ensure!(
            rc == aom::AOM_CODEC_OK,
            "software AV1 defaults failed ({rc})"
        );
        let mut cfg = unsafe { cfg.assume_init() };
        cfg.g_w = settings.width;
        cfg.g_h = settings.height;
        // libaom 3.15.3 validates g_threads against MAX_NUM_THREADS.
        cfg.g_threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(64) as u32);
        cfg.g_timebase.num = 1;
        cfg.g_timebase.den = 10_000_000;
        cfg.g_lag_in_frames = 0;
        cfg.rc_end_usage = aom::AOM_CBR;
        cfg.rc_target_bitrate = settings.bitrate.div_ceil(1000);
        let mut ctx: Box<aom::aom_codec_ctx_t> = Box::new(unsafe { std::mem::zeroed() });
        let rc = unsafe {
            aom::aom_codec_enc_init_ver(
                &mut *ctx,
                iface,
                &cfg,
                0,
                aom::AOM_ENCODER_ABI_VERSION as _,
            )
        };
        ensure!(
            rc == aom::AOM_CODEC_OK,
            "software AV1 initialization failed ({rc})"
        );
        let mut encoder = Self { ctx, cfg };
        let rc =
            unsafe { aom::aom_codec_control(&mut *encoder.ctx, aom::AOME_SET_CPUUSED as _, 8i32) };
        ensure!(
            rc == aom::AOM_CODEC_OK,
            "software AV1 realtime setup failed ({rc})"
        );
        // Use screen-content tuning (palette + IBC) for Detail/Balanced screen sharing, and
        // default natural-video tuning when motion/framerate is prioritized.
        let rc = unsafe {
            aom::aom_codec_control(
                &mut *encoder.ctx,
                aom::AV1E_SET_TUNE_CONTENT as _,
                content_tuning(settings.degradation_preference),
            )
        };
        ensure!(
            rc == aom::AOM_CODEC_OK,
            "software AV1 content-tuning setup failed ({rc})"
        );
        let tile_columns = if settings.width >= 2560 || settings.height >= 1440 {
            2u32
        } else if settings.width >= 1280 || settings.height >= 720 {
            1u32
        } else {
            0u32
        };
        for (control, value) in [
            (aom::AV1E_SET_ROW_MT, 1u32),
            (aom::AV1E_SET_TILE_COLUMNS, tile_columns),
            (aom::AV1E_SET_AQ_MODE, 3u32),
        ] {
            let rc = unsafe { aom::aom_codec_control(&mut *encoder.ctx, control as _, value) };
            ensure!(
                rc == aom::AOM_CODEC_OK,
                "software AV1 tuning setup failed ({rc})"
            );
        }
        // Match the platform NV12 converter: limited-range BT.709 for HD, BT.601 for SD.
        let hd = settings.width >= 1280 || settings.height >= 720;
        let (primaries, matrix) = if hd { (1i32, 1i32) } else { (6i32, 6i32) };
        for (control, value) in [
            (aom::AV1E_SET_COLOR_PRIMARIES, primaries),
            (aom::AV1E_SET_TRANSFER_CHARACTERISTICS, 1i32),
            (aom::AV1E_SET_MATRIX_COEFFICIENTS, matrix),
            (aom::AV1E_SET_COLOR_RANGE, 0i32),
        ] {
            let rc = unsafe { aom::aom_codec_control(&mut *encoder.ctx, control as _, value) };
            ensure!(
                rc == aom::AOM_CODEC_OK,
                "software AV1 color setup failed ({rc})"
            );
        }
        Ok(encoder)
    }
    pub fn set_bitrate(&mut self, bitrate: u32) -> Result<()> {
        let mut cfg = self.cfg;
        cfg.rc_target_bitrate = bitrate.div_ceil(1000);
        let rc = unsafe { aom::aom_codec_enc_config_set(&mut *self.ctx, &cfg) };
        ensure!(
            rc == aom::AOM_CODEC_OK,
            "software AV1 bitrate update failed ({rc})"
        );
        self.cfg = cfg;
        Ok(())
    }
    pub fn encode_nv12(
        &mut self,
        pixels: &[u8],
        pitch: usize,
        pts: i64,
        duration: u32,
        force: bool,
    ) -> Result<Option<AccessUnit>> {
        ensure!(
            pitch >= self.cfg.g_w as usize,
            "invalid software AV1 NV12 pitch"
        );
        let height = self.cfg.g_h as usize;
        let y = pitch
            .checked_mul(height)
            .filter(|&y| y <= pixels.len())
            .ok_or_else(|| anyhow::anyhow!("invalid software AV1 NV12 size"))?;
        ensure!(
            (pixels.len() - y) / pitch >= height / 2,
            "truncated software AV1 NV12 chroma"
        );
        let stride = i32::try_from(pitch)?;
        let mut image = MaybeUninit::zeroed();
        let image_ptr = unsafe {
            aom::aom_img_wrap(
                image.as_mut_ptr(),
                aom::AOM_IMG_FMT_NV12,
                self.cfg.g_w,
                self.cfg.g_h,
                1,
                pixels.as_ptr().cast_mut(),
            )
        };
        ensure!(!image_ptr.is_null(), "software AV1 image wrap failed");
        let mut image = unsafe { image.assume_init() };
        debug_assert_eq!(image.img_data_owner, 0);
        debug_assert_eq!(image.img_data, pixels.as_ptr().cast_mut());
        image.planes = [
            pixels.as_ptr().cast_mut(),
            pixels[y..].as_ptr().cast_mut(),
            ptr::null_mut(),
        ];
        image.stride = [stride, stride, 0];
        self.encode_image(&image, pts, duration, force)
    }

    /// # Safety
    /// The two locked, read-only NV12 planes must each cover their own
    /// visible rows at the supplied byte stride for the duration of this call.
    #[cfg(target_os = "macos")]
    pub unsafe fn encode_planes(
        &mut self, y: *const u8, y_stride: usize, uv: *const u8, uv_stride: usize,
        pts: i64, duration: u32, force: bool,
    ) -> Result<Option<AccessUnit>> {
        // aom_img_wrap calculates a UV pointer from img_data. CoreVideo may
        // allocate the two planes separately, so describe each plane directly.
        let mut image: aom::aom_image_t = unsafe { std::mem::zeroed() };
        image.fmt = aom::AOM_IMG_FMT_NV12;
        image.bit_depth = 8;
        image.bps = 12;
        image.x_chroma_shift = 1;
        image.y_chroma_shift = 1;
        image.w = self.cfg.g_w;
        image.h = self.cfg.g_h;
        image.d_w = image.w;
        image.d_h = image.h;
        image.cp = aom::AOM_CICP_CP_UNSPECIFIED;
        image.tc = aom::AOM_CICP_TC_UNSPECIFIED;
        image.mc = aom::AOM_CICP_MC_UNSPECIFIED;
        image.planes = [y.cast_mut(), uv.cast_mut(), ptr::null_mut()];
        image.stride = [i32::try_from(y_stride)?, i32::try_from(uv_stride)?, 0];
        self.encode_image(&image, pts, duration, force)
    }

    fn encode_image(&mut self, image: &aom::aom_image_t, pts: i64, duration: u32, force: bool) -> Result<Option<AccessUnit>> {
        let flags = if force {
            aom::AOM_EFLAG_FORCE_KF as _
        } else {
            0
        };
        let rc =
            unsafe { aom::aom_codec_encode(&mut *self.ctx, image, pts, duration.into(), flags) };
        ensure!(rc == aom::AOM_CODEC_OK, "software AV1 encode failed ({rc})");
        let mut cursor = ptr::null();
        let mut output = None;
        loop {
            let packet =
                unsafe { aom::aom_codec_get_cx_data(&mut *self.ctx, &mut cursor).as_ref() };
            let Some(packet) = packet else { break };
            if packet.kind != aom::AOM_CODEC_CX_FRAME_PKT {
                continue;
            }
            let frame = unsafe { packet.data.frame };
            ensure!(
                output.is_none()
                    && frame.pts == pts
                    && !frame.buf.is_null()
                    && frame.sz > 0
                    && frame.sz <= isize::MAX as usize,
                "unexpected software AV1 frame packet"
            );
            output = Some(AccessUnit {
                bytes: unsafe { std::slice::from_raw_parts(frame.buf.cast::<u8>(), frame.sz) }
                    .to_vec(),
                keyframe: frame.flags & aom::AOM_FRAME_IS_KEY != 0,
            });
        }
        Ok(output)
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe { aom::aom_codec_destroy(&mut *self.ctx) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::{DegradationPreference, Settings};
    use scuffle_av1::{seq::SequenceHeaderObu, ObuHeader, ObuType};
    use std::io::Cursor;

    fn sequence_header(bytes: &[u8]) -> Result<SequenceHeaderObu> {
        let mut cursor = Cursor::new(bytes);
        while (cursor.position() as usize) < bytes.len() {
            let header = ObuHeader::parse(&mut cursor)?;
            let start = cursor.position() as usize;
            let size = header
                .size
                .map(|s| s as usize)
                .unwrap_or(bytes.len() - start);
            let mut payload = &bytes[start..start + size];
            cursor.set_position((start + size) as u64);
            if header.obu_type == ObuType::SequenceHeader {
                return Ok(SequenceHeaderObu::parse(header, &mut payload)?);
            }
        }
        anyhow::bail!("missing AV1 sequence header");
    }

    #[test]
    fn screen_av1_sets_bt709_for_hd_and_bt601_for_sd() -> Result<()> {
        for (width, height, expected_primaries, expected_matrix) in [
            (1280, 720, 1u8, 1u8),
            (320, 180, 6u8, 6u8),
        ] {
            let settings = Settings {
                width,
                height,
                fps: 30,
                bitrate: 2_000_000,
                degradation_preference: DegradationPreference::Balanced,
            };
            let mut encoder = Encoder::new(settings)?;
            let pixels = vec![128u8; width as usize * height as usize * 3 / 2];
            let unit = encoder
                .encode_nv12(&pixels, width as usize, 0, 333_333, true)?
                .expect("AV1 keyframe");
            assert!(unit.keyframe);
            let seq = sequence_header(&unit.bytes)?;
            let color = seq.color_config;
            assert!(!color.full_color_range);
            assert_eq!(
                (
                    color.color_primaries,
                    color.transfer_characteristics,
                    color.matrix_coefficients
                ),
                (expected_primaries, 1, expected_matrix)
            );
        }
        Ok(())
    }

    #[test]
    fn content_tuning_uses_screen_for_detail_or_balanced_and_default_for_smooth() -> Result<()> {
        assert_eq!(
            content_tuning(DegradationPreference::MaintainResolution),
            aom::AOM_CONTENT_SCREEN as i32
        );
        assert_eq!(
            content_tuning(DegradationPreference::Balanced),
            aom::AOM_CONTENT_SCREEN as i32
        );
        assert_eq!(
            content_tuning(DegradationPreference::MaintainFramerate),
            aom::AOM_CONTENT_DEFAULT as i32
        );
        let settings = Settings {
            width: 320,
            height: 180,
            fps: 60,
            bitrate: 1_000_000,
            degradation_preference: DegradationPreference::MaintainFramerate,
        };
        let mut encoder = Encoder::new(settings)?;
        let pixels = vec![128u8; 320 * 180 * 3 / 2];
        let unit = encoder
            .encode_nv12(&pixels, 320, 0, 166_667, true)?
            .expect("AV1 keyframe");
        assert!(unit.keyframe);
        Ok(())
    }
}
