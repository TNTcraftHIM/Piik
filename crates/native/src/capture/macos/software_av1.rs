use super::checked;
use crate::capture::{aom_software, Settings};
use anyhow::{ensure, Context, Result};
use cidre::{arc, cf, cv, vt};

pub(super) struct SoftwareAv1 {
    transfer: arc::R<vt::PixelTransferSession>,
    pixels: arc::R<cv::PixelBuf>,
    encoder: aom_software::Encoder,
}

struct ReadLock<'a>(&'a mut cv::PixelBuf);

impl Drop for ReadLock<'_> {
    fn drop(&mut self) {
        let status = unsafe {
            self.0
                .unlock_lock_base_addr(cv::pixel_buffer::LockFlags::READ_ONLY)
        };
        debug_assert!(status.is_ok());
    }
}

impl ReadLock<'_> {
    fn plane(&self, i: usize, rows: usize, row_bytes: usize) -> Result<(*const u8, usize)> {
        let stride = self.0.plane_bytes_per_row(i);
        ensure!(
            rows == self.0.plane_height(i) && stride >= row_bytes,
            "invalid plane geometry"
        );
        let base = self.0.plane_base_address(i);
        ensure!(!base.is_null(), "missing plane address");

        Ok((base, stride))
    }
}

impl SoftwareAv1 {
    pub(super) fn new(settings: Settings) -> Result<Self> {
        use cv::image_buf_attach::{color_primaries, transfer_fn, ycbcr_matrix};
        use vt::pixel_transfer_properties::keys;
        let attrs = cf::Dictionary::with_keys_values(
            &[cv::pixel_buffer_keys::io_surf_props()],
            &[&*cf::Dictionary::new()],
        )
        .context("allocate pixel attributes")?;
        let pixels = checked(cv::PixelBuf::new(
            settings.width as usize,
            settings.height as usize,
            cv::PixelFormat::_420V,
            Some(&attrs),
        ))?;
        let mut codec = Self {
            pixels,
            encoder: aom_software::Encoder::new(settings)?,
            transfer: checked(vt::PixelTransferSession::new())?,
        };
        checked(codec.transfer.set_scaling_normal())?;
        // Match aom_software::Encoder: limited-range BT.709 for HD, BT.601 for SD.
        let hd = settings.width >= 1280 || settings.height >= 720;
        checked(codec.transfer.set_prop(
            keys::dst_color_primaries(),
            Some(if hd {
                color_primaries::itu_r_709_2()
            } else {
                color_primaries::smpte_c()
            }),
        ))?;
        checked(codec.transfer.set_prop(
            keys::dst_transfer_function(),
            Some(transfer_fn::itu_r_709_2()),
        ))?;
        checked(codec.transfer.set_prop(
            keys::dst_ycbcr_matrix(),
            Some(if hd {
                ycbcr_matrix::itu_r_709_2()
            } else {
                ycbcr_matrix::itu_r_601_4()
            }),
        ))?;
        Ok(codec)
    }
    pub(super) fn set_bitrate(&mut self, bps: u32) -> Result<()> {
        self.encoder.set_bitrate(bps)
    }
    pub(super) fn with_planes<T>(&mut self, source: &cv::PixelBuf,
        encode: impl FnOnce(&mut aom_software::Encoder, *const u8, usize, *const u8, usize) -> Result<T>,
    ) -> Result<T> {
        checked(self.transfer.transfer(source, &self.pixels))?;
        let width = self.pixels.width();
        let height = self.pixels.height();
        ensure!(
            self.pixels.plane_count() == 2
                && self.pixels.plane_width(0) == width
                && self.pixels.plane_width(1) == width.div_ceil(2),
            "invalid NV12 output"
        );
        let pixels = &mut *self.pixels;
        checked(unsafe { pixels.lock_base_addr(cv::pixel_buffer::LockFlags::READ_ONLY) }.result())?;
        let lock = ReadLock(pixels);
        let (y, ys) = lock.plane(0, height, width)?;
        let (uv, uvs) = lock.plane(1, height.div_ceil(2), width.div_ceil(2) * 2)?;
        encode(&mut self.encoder, y, ys, uv, uvs)
    }
}

impl Drop for SoftwareAv1 {
    fn drop(&mut self) {
        self.transfer.invalidate();
    }
}
