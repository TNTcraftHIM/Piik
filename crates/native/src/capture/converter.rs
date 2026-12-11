//! Each encoding owns its GPU scaling and BGRA-to-NV12 conversion.
use super::{Settings, VideoCodec};
use anyhow::Result;
use std::mem::ManuallyDrop;
use windows::{
    core::Interface,
    Win32::{
        Foundation::RECT,
        Graphics::{Direct3D11::*, Dxgi::Common::*},
    },
};

// Default studio-range BT.601 colorimetry (required for VP8 per RFC 6386 §9.2 and SD video).
pub(super) const SDR_VIDEO_COLOR: DXGI_COLOR_SPACE_TYPE =
    DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601;
const HD_VIDEO_COLOR: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709;
const DESKTOP_COLOR: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;

fn target_video_color(settings: Settings, codec: VideoCodec) -> DXGI_COLOR_SPACE_TYPE {
    // VP8 carries no colorimetry VUI and Piik decodes VP8 as studio BT.601.
    if codec == VideoCodec::Vp8 {
        return SDR_VIDEO_COLOR;
    }
    if settings.width >= 1280 || settings.height >= 720 {
        HD_VIDEO_COLOR
    } else {
        SDR_VIDEO_COLOR
    }
}

pub(super) struct Converter {
    device: ID3D11Device,
    video: ID3D11VideoDevice,
    context: ID3D11VideoContext1,
    settings: Settings,
    codec: VideoCodec,
    output_format: DXGI_FORMAT,
    reuse_surface: bool,
    processor: Option<Processor>,
    rgb: Option<Box<Self>>,
}
struct OutputSurface {
    texture: ID3D11Texture2D,
    view: ID3D11VideoProcessorOutputView,
}
struct Processor {
    input_width: u32,
    input_height: u32,
    input_format: DXGI_FORMAT,
    input_color_space: DXGI_COLOR_SPACE_TYPE,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    cached_output: Option<OutputSurface>,
}
impl Converter {
    /// Async hardware MFTs read output NV12 textures on an independent GPU video engine;
    /// allocate a fresh surface per frame so VideoProcessorBlt never races with encoding.
    pub fn new_async(device: &ID3D11Device, settings: Settings, codec: VideoCodec) -> Result<Self> {
        Self::with_format(device, settings, codec, DXGI_FORMAT_NV12, false)
    }

    /// Synchronous CPU readback copies and maps the NV12 surface on the same immediate
    /// D3D11 context before the next convert(), so one cached surface is race-free.
    pub fn new_synchronous(
        device: &ID3D11Device,
        settings: Settings,
        codec: VideoCodec,
    ) -> Result<Self> {
        Self::with_format(device, settings, codec, DXGI_FORMAT_NV12, true)
    }

    fn with_format(
        device: &ID3D11Device,
        settings: Settings,
        codec: VideoCodec,
        output_format: DXGI_FORMAT,
        reuse_surface: bool,
    ) -> Result<Self> {
        Ok(Self {
            device: device.clone(),
            video: device.cast()?,
            context: unsafe { device.GetImmediateContext()? }.cast()?,
            settings,
            codec,
            output_format,
            reuse_surface,
            processor: None,
            rgb: None,
        })
    }

    fn create_output_surface(
        &self,
        enumerator: &ID3D11VideoProcessorEnumerator,
    ) -> Result<OutputSurface> {
        unsafe {
            let mut texture = None;
            self.device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: self.settings.width,
                    Height: self.settings.height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: self.output_format,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                    ..Default::default()
                },
                None,
                Some(&mut texture),
            )?;
            let texture = texture.unwrap();
            let mut output = None;
            self.video.CreateVideoProcessorOutputView(
                &texture,
                enumerator,
                &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                },
                Some(&mut output),
            )?;
            Ok(OutputSurface {
                texture,
                view: output.unwrap(),
            })
        }
    }

    pub fn convert(
        &mut self,
        source_texture: &ID3D11Texture2D,
        color_space: DXGI_COLOR_SPACE_TYPE,
    ) -> Result<ID3D11Texture2D> {
        unsafe {
            let mut source_desc = D3D11_TEXTURE2D_DESC::default();
            source_texture.GetDesc(&mut source_desc);
            let target_color = target_video_color(self.settings, self.codec);
            if self.output_format == DXGI_FORMAT_NV12
                && source_desc.Format == DXGI_FORMAT_NV12
                && color_space != target_color
            {
                // Some NVIDIA/AMD drivers leave matrix/range unchanged in a
                // direct YUV-to-YUV blit. Normalize through RGB on the same immediate context.
                if self.rgb.is_none() {
                    self.rgb = Some(Box::new(Self::with_format(
                        &self.device,
                        self.settings,
                        self.codec,
                        DXGI_FORMAT_B8G8R8A8_UNORM,
                        true,
                    )?));
                }
                let rgb = self
                    .rgb
                    .as_mut()
                    .unwrap()
                    .convert(source_texture, color_space)?;
                return self.convert(&rgb, DESKTOP_COLOR);
            }
            let (input_width, input_height) = (source_desc.Width, source_desc.Height);
            let (width, height) = (self.settings.width, self.settings.height);
            if self.processor.as_ref().is_none_or(|p| {
                p.input_width != input_width
                    || p.input_height != input_height
                    || p.input_format != source_desc.Format
                    || p.input_color_space != color_space
            }) {
                let enumerator = self.video.CreateVideoProcessorEnumerator(
                    &D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                        InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                        InputFrameRate: DXGI_RATIONAL {
                            Numerator: self.settings.fps,
                            Denominator: 1,
                        },
                        InputWidth: input_width,
                        InputHeight: input_height,
                        OutputFrameRate: DXGI_RATIONAL {
                            Numerator: self.settings.fps,
                            Denominator: 1,
                        },
                        OutputWidth: width,
                        OutputHeight: height,
                        Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                    },
                )?;
                let processor = self.video.CreateVideoProcessor(&enumerator, 0)?;
                self.context
                    .VideoProcessorSetStreamColorSpace1(&processor, 0, color_space);
                self.context.VideoProcessorSetOutputColorSpace1(
                    &processor,
                    if self.output_format == DXGI_FORMAT_NV12 {
                        target_color
                    } else {
                        DESKTOP_COLOR
                    },
                );
                let source = RECT {
                    left: 0,
                    top: 0,
                    right: input_width as i32,
                    bottom: input_height as i32,
                };
                let output = RECT {
                    left: 0,
                    top: 0,
                    right: width as i32,
                    bottom: height as i32,
                };
                self.context
                    .VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&source));
                self.context
                    .VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&output));
                self.context
                    .VideoProcessorSetOutputTargetRect(&processor, true, Some(&output));
                self.context.VideoProcessorSetStreamFrameFormat(
                    &processor,
                    0,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                );
                self.context
                    .VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
                let cached_output = if self.reuse_surface {
                    Some(self.create_output_surface(&enumerator)?)
                } else {
                    None
                };
                self.processor = Some(Processor {
                    input_width,
                    input_height,
                    input_format: source_desc.Format,
                    input_color_space: color_space,
                    enumerator,
                    processor,
                    cached_output,
                });
            }
            let enumerator = self.processor.as_ref().unwrap().enumerator.clone();
            let owned_surface = if self.reuse_surface {
                None
            } else {
                Some(self.create_output_surface(&enumerator)?)
            };
            let converter = self.processor.as_ref().unwrap();
            let surface = owned_surface
                .as_ref()
                .or(converter.cached_output.as_ref())
                .unwrap();
            let mut input = None;
            self.video.CreateVideoProcessorInputView(
                source_texture,
                &converter.enumerator,
                &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    ..Default::default()
                },
                Some(&mut input),
            )?;
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: ManuallyDrop::new(input),
                ..Default::default()
            };
            let result = self.context.VideoProcessorBlt(
                &converter.processor,
                &surface.view,
                0,
                std::slice::from_ref(&stream),
            );
            drop(ManuallyDrop::take(&mut stream.pInputSurface));
            result?;
            Ok(surface.texture.clone())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::{decoder, DegradationPreference};
    use std::collections::HashSet;

    fn bgra_texture(device: &ID3D11Device, width: u32, height: u32) -> Result<ID3D11Texture2D> {
        let mut texture = None;
        unsafe {
            device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
                    ..Default::default()
                },
                None,
                Some(&mut texture),
            )?;
        }
        Ok(texture.unwrap())
    }

    #[test]
    fn synchronous_converter_reuses_single_surface_and_async_allocates_distinct_surfaces() -> Result<()> {
        let device = decoder::device()?;
        let source = bgra_texture(&device, 1280, 720)?;
        let settings = Settings {
            width: 1280,
            height: 720,
            fps: 30,
            bitrate: 4_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };

        // Synchronous CPU readback reuses one cached NV12 texture on the same immediate context.
        let mut sync = Converter::new_synchronous(&device, settings, VideoCodec::Vp8)?;
        let first = sync.convert(&source, DESKTOP_COLOR)?;
        let second = sync.convert(&source, DESKTOP_COLOR)?;
        assert_eq!(first.as_raw(), second.as_raw());

        // Async hardware MFT allocates a distinct NV12 surface per frame to avoid GPU-engine races.
        let mut async_conv = Converter::new_async(&device, settings, VideoCodec::H264)?;
        let held: Vec<_> = (0..4)
            .map(|_| async_conv.convert(&source, DESKTOP_COLOR))
            .collect::<Result<_>>()?;
        let ptrs: HashSet<_> = held.iter().map(|t| t.as_raw()).collect();
        assert_eq!(ptrs.len(), held.len());
        Ok(())
    }

    #[test]
    fn target_color_selects_bt601_for_vp8_and_bt709_for_hd_non_vp8() {
        let make = |width, height| Settings {
            width,
            height,
            fps: 30,
            bitrate: 2_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        // VP8 always outputs studio BT.601 regardless of resolution (RFC 6386 §9.2).
        for (w, h) in [(640, 360), (1280, 720), (1920, 1080), (3840, 2160)] {
            assert_eq!(target_video_color(make(w, h), VideoCodec::Vp8), SDR_VIDEO_COLOR);
        }
        // H.264 / HEVC / AV1 output BT.709 for HD and BT.601 for SD.
        for codec in [
            VideoCodec::H264,
            VideoCodec::Av1,
            VideoCodec::Hevc { main_tier_ceiling: 120 },
        ] {
            assert_eq!(target_video_color(make(1280, 720), codec), HD_VIDEO_COLOR);
            assert_eq!(target_video_color(make(1920, 1080), codec), HD_VIDEO_COLOR);
            assert_eq!(target_video_color(make(720, 1280), codec), HD_VIDEO_COLOR);
            assert_eq!(target_video_color(make(960, 540), codec), SDR_VIDEO_COLOR);
            assert_eq!(target_video_color(make(640, 360), codec), SDR_VIDEO_COLOR);
        }
    }
}
