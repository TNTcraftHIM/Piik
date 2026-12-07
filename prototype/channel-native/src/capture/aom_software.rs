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
        // Match the existing Windows converter's limited-range BT.601 NV12.
        for (control, value) in [
            (aom::AV1E_SET_COLOR_PRIMARIES, 6),
            (aom::AV1E_SET_TRANSFER_CHARACTERISTICS, 1),
            (aom::AV1E_SET_MATRIX_COEFFICIENTS, 6),
            (aom::AV1E_SET_COLOR_RANGE, 0),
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
