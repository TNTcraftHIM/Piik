//! Each encoding owns its GPU scaling and BGRA-to-NV12 conversion.
use super::Settings;
use anyhow::Result;
use std::{collections::VecDeque, mem::ManuallyDrop};
use windows::{
    core::{IUnknown, Interface},
    Win32::{
        Foundation::RECT,
        Graphics::{Direct3D11::*, Dxgi::Common::*},
    },
};

// Default studio-range BT.601 colorimetry (used for SD and decoders without VUI).
pub(super) const SDR_VIDEO_COLOR: DXGI_COLOR_SPACE_TYPE =
    DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601;
const HD_VIDEO_COLOR: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709;
const DESKTOP_COLOR: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;

// Rotate across a small ring of NV12 surfaces so async hardware MFTs never race
// with the next VideoProcessorBlt, while capping pooled VRAM.
const NV12_POOL_RING: usize = 4;
const RGB_POOL_RING: usize = 1;
const MAX_POOLED_SURFACES: usize = 8;

fn target_video_color(settings: Settings) -> DXGI_COLOR_SPACE_TYPE {
    if settings.width >= 1280 || settings.height >= 720 {
        HD_VIDEO_COLOR
    } else {
        SDR_VIDEO_COLOR
    }
}

unsafe fn com_ref_count(texture: &ID3D11Texture2D) -> u32 {
    let raw = texture.as_raw();
    let vtable = texture.assume_vtable::<IUnknown>();
    (vtable.AddRef)(raw);
    (vtable.Release)(raw)
}

pub(super) struct Converter {
    device: ID3D11Device,
    video: ID3D11VideoDevice,
    context: ID3D11VideoContext1,
    settings: Settings,
    output_format: DXGI_FORMAT,
    processor: Option<Processor>,
    rgb: Option<Box<Self>>,
}
struct OutputSurface {
    texture: ID3D11Texture2D,
    view: ID3D11VideoProcessorOutputView,
    idle_refs: u32,
}
struct Processor {
    input_width: u32,
    input_height: u32,
    input_format: DXGI_FORMAT,
    input_color_space: DXGI_COLOR_SPACE_TYPE,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    outputs: VecDeque<OutputSurface>,
}
impl Converter {
    pub fn new(device: &ID3D11Device, settings: Settings) -> Result<Self> {
        Self::with_format(device, settings, DXGI_FORMAT_NV12)
    }
    fn with_format(
        device: &ID3D11Device,
        settings: Settings,
        output_format: DXGI_FORMAT,
    ) -> Result<Self> {
        Ok(Self {
            device: device.clone(),
            video: device.cast()?,
            context: unsafe { device.GetImmediateContext()? }.cast()?,
            settings,
            output_format,
            processor: None,
            rgb: None,
        })
    }
    pub fn convert(
        &mut self,
        source_texture: &ID3D11Texture2D,
        color_space: DXGI_COLOR_SPACE_TYPE,
    ) -> Result<ID3D11Texture2D> {
        unsafe {
            let mut source_desc = D3D11_TEXTURE2D_DESC::default();
            source_texture.GetDesc(&mut source_desc);
            let target_color = target_video_color(self.settings);
            if self.output_format == DXGI_FORMAT_NV12
                && source_desc.Format == DXGI_FORMAT_NV12
                && color_space != target_color
            {
                // Some NVIDIA/AMD drivers leave matrix/range unchanged in a
                // direct YUV-to-YUV blit. Normalize through RGB on the GPU.
                if self.rgb.is_none() {
                    self.rgb = Some(Box::new(Self::with_format(
                        &self.device,
                        self.settings,
                        DXGI_FORMAT_B8G8R8A8_UNORM,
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
                self.processor = Some(Processor {
                    input_width,
                    input_height,
                    input_format: source_desc.Format,
                    input_color_space: color_space,
                    enumerator,
                    processor,
                    outputs: VecDeque::new(),
                });
            }
            let converter = self.processor.as_mut().unwrap();
            let min_ring = if self.output_format == DXGI_FORMAT_NV12 {
                NV12_POOL_RING
            } else {
                RGB_POOL_RING
            };
            // Only reuse a pooled surface once no external owner (such as an async
            // MFT IMFSample) holds a COM reference to it.
            let recycled = if converter.outputs.len() >= min_ring {
                converter
                    .outputs
                    .iter()
                    .position(|slot| com_ref_count(&slot.texture) == slot.idle_refs)
                    .and_then(|index| converter.outputs.remove(index))
            } else {
                None
            };
            let slot = match recycled {
                Some(slot) => slot,
                None => {
                    let mut texture = None;
                    self.device.CreateTexture2D(
                        &D3D11_TEXTURE2D_DESC {
                            Width: width,
                            Height: height,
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
                        &converter.enumerator,
                        &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                            ..Default::default()
                        },
                        Some(&mut output),
                    )?;
                    let view = output.unwrap();
                    let idle_refs = com_ref_count(&texture);
                    OutputSurface {
                        texture,
                        view,
                        idle_refs,
                    }
                }
            };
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
                &slot.view,
                0,
                std::slice::from_ref(&stream),
            );
            drop(ManuallyDrop::take(&mut stream.pInputSurface));
            result?;
            let texture = slot.texture.clone();
            if converter.outputs.len() < MAX_POOLED_SURFACES {
                converter.outputs.push_back(slot);
            }
            Ok(texture)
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
    fn converter_reuses_idle_surfaces_without_overwriting_in_flight_textures() -> Result<()> {
        let device = decoder::device()?;
        let source = bgra_texture(&device, 1280, 720)?;
        let mut converter = Converter::new(
            &device,
            Settings {
                width: 1280,
                height: 720,
                fps: 30,
                bitrate: 4_000_000,
                degradation_preference: DegradationPreference::Balanced,
            },
        )?;

        // While the caller (or async MFT) holds returned textures, every frame gets a distinct surface.
        let held: Vec<_> = (0..NV12_POOL_RING + 2)
            .map(|_| converter.convert(&source, DESKTOP_COLOR))
            .collect::<Result<_>>()?;
        let held_ptrs: HashSet<_> = held.iter().map(|t| t.as_raw()).collect();
        assert_eq!(held_ptrs.len(), held.len());

        // Once released, subsequent frames recycle from the existing pool without allocating new textures.
        drop(held);
        let reused: Vec<_> = (0..NV12_POOL_RING)
            .map(|_| converter.convert(&source, DESKTOP_COLOR).map(|t| t.as_raw()))
            .collect::<Result<_>>()?;
        for ptr in reused {
            assert!(held_ptrs.contains(&ptr), "expected pooled NV12 surface reuse");
        }
        assert!(converter.processor.as_ref().unwrap().outputs.len() <= MAX_POOLED_SURFACES);
        Ok(())
    }

    #[test]
    fn target_color_selects_bt709_for_hd_and_bt601_for_sd() {
        let make = |width, height| Settings {
            width,
            height,
            fps: 30,
            bitrate: 2_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        assert_eq!(target_video_color(make(1280, 720)), HD_VIDEO_COLOR);
        assert_eq!(target_video_color(make(1920, 1080)), HD_VIDEO_COLOR);
        assert_eq!(target_video_color(make(720, 1280)), HD_VIDEO_COLOR);
        assert_eq!(target_video_color(make(960, 540)), SDR_VIDEO_COLOR);
        assert_eq!(target_video_color(make(640, 360)), SDR_VIDEO_COLOR);
    }
}
