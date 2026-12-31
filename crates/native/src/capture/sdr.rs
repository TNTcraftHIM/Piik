//! Display-referred capture becomes owned SDR once, before preview or fanout.
use super::{Target, TargetKind};
use anyhow::Result;
use std::sync::Arc;
use windows::{
    core::Interface,
    Win32::{
        Devices::Display::*,
        Foundation::{ERROR_SUCCESS, HWND},
        Graphics::{
            Direct2D::{Common::*, *},
            Direct3D11::*,
            Dxgi::{Common::*, *},
            Gdi::{MonitorFromWindow, HMONITOR, MONITOR_DEFAULTTONEAREST},
        },
    },
};
use windows_capture::settings::ColorFormat;

#[derive(Clone, Copy, Debug)]
pub(super) struct Color {
    pub hdr: bool,
    pub white_nits: f32,
    pub peak_nits: f32,
}
impl Default for Color {
    fn default() -> Self {
        Self {
            hdr: false,
            white_nits: 80.0,
            peak_nits: 80.0,
        }
    }
}
impl Color {
    pub fn format(self) -> ColorFormat {
        if self.hdr {
            ColorFormat::Rgba16F
        } else {
            ColorFormat::Bgra8
        }
    }
}

pub(super) struct DisplayColor {
    kind: TargetKind,
    source: usize,
    monitor: usize,
    factory: Option<IDXGIFactory1>,
    color: Color,
}
impl DisplayColor {
    pub fn new(target: &Target) -> Result<Self> {
        Ok(Self {
            kind: target.kind,
            source: target.source_id.parse()?,
            monitor: 0,
            factory: None,
            color: Color::default(),
        })
    }
    pub fn resolve(&mut self) -> Color {
        unsafe {
            let monitor = if self.kind == TargetKind::Window {
                MonitorFromWindow(HWND(self.source as _), MONITOR_DEFAULTTONEAREST)
            } else {
                HMONITOR(self.source as _)
            };
            if self.monitor == monitor.0 as usize
                && self
                    .factory
                    .as_ref()
                    .is_some_and(|f| f.IsCurrent().as_bool())
            {
                return self.color;
            }
            let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
                return if self.monitor == monitor.0 as usize {
                    self.color
                } else {
                    Color::default()
                };
            };
            let mut adapter_index = 0;
            while let Ok(adapter) = factory.EnumAdapters1(adapter_index) {
                adapter_index += 1;
                let mut output_index = 0;
                while let Ok(output) = adapter.EnumOutputs(output_index) {
                    output_index += 1;
                    let Ok(output) = output.cast::<IDXGIOutput6>() else {
                        continue;
                    };
                    let Ok(desc) = output.GetDesc1() else {
                        continue;
                    };
                    if desc.Monitor != monitor {
                        continue;
                    }
                    let mut color = Color::default();
                    color.hdr = desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
                    if color.hdr {
                        color.white_nits = white_level(&desc.DeviceName);
                        // WGC supplies no MaxCLL. Preserve the display's stable
                        // peak, or the HDR10 range when that metadata is absent.
                        let peak = if desc.MaxLuminance.is_finite() && desc.MaxLuminance > 0.0 {
                            desc.MaxLuminance
                        } else {
                            10_000.0
                        };
                        color.peak_nits = peak.max(color.white_nits);
                    }
                    self.monitor = monitor.0 as usize;
                    self.factory = Some(factory);
                    self.color = color;
                    return color;
                }
            }
            Color::default()
        }
    }
}

unsafe fn white_level(device: &[u16; 32]) -> f32 {
    let (mut path_count, mut mode_count) = (0, 0);
    if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
        != ERROR_SUCCESS
    {
        return 80.0;
    }
    let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
    let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
    if QueryDisplayConfig(
        QDC_ONLY_ACTIVE_PATHS,
        &mut path_count,
        paths.as_mut_ptr(),
        &mut mode_count,
        modes.as_mut_ptr(),
        None,
    ) != ERROR_SUCCESS
    {
        return 80.0;
    }
    for path in &paths[..path_count as usize] {
        let mut name = DISPLAYCONFIG_SOURCE_DEVICE_NAME::default();
        name.header = DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
            size: std::mem::size_of_val(&name) as u32,
            adapterId: path.sourceInfo.adapterId,
            id: path.sourceInfo.id,
        };
        if DisplayConfigGetDeviceInfo(&mut name.header) != 0
            || name.viewGdiDeviceName.split(|c| *c == 0).next() != device.split(|c| *c == 0).next()
        {
            continue;
        }
        let mut white = DISPLAYCONFIG_SDR_WHITE_LEVEL::default();
        white.header = DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL,
            size: std::mem::size_of_val(&white) as u32,
            adapterId: path.targetInfo.adapterId,
            id: path.targetInfo.id,
        };
        if DisplayConfigGetDeviceInfo(&mut white.header) == 0 && white.SDRWhiteLevel > 0 {
            return white.SDRWhiteLevel as f32 * 80.0 / 1000.0;
        }
    }
    80.0
}

const POOL_SLOTS: usize = 3;

struct HdrInput {
    texture: ID3D11Texture2D,
    bitmap: ID2D1Bitmap1,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
}

struct OutputSlot {
    texture: Arc<ID3D11Texture2D>,
    target: Option<ID2D1Bitmap1>,
}

pub(super) struct Sdr {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    effects: Option<Effects>,
    hdr_input: Option<HdrInput>,
    pool: Vec<OutputSlot>,
    pool_spec: Option<(u32, u32, DXGI_FORMAT)>,
    #[cfg(test)]
    allocations: usize,
}
struct Effects {
    drawing: ID2D1DeviceContext,
    tone: ID2D1Effect,
    white: ID2D1Effect,
    srgb: ID2D1Effect,
}
enum AcquiredOutput {
    Pooled(usize),
    Transient(Arc<ID3D11Texture2D>),
}

impl Sdr {
    pub fn new(device: &ID3D11Device) -> Result<Self> {
        Ok(Self {
            device: device.clone(),
            context: unsafe { device.GetImmediateContext()? },
            effects: None,
            hdr_input: None,
            pool: Vec::with_capacity(POOL_SLOTS),
            pool_spec: None,
            #[cfg(test)]
            allocations: 0,
        })
    }

    unsafe fn allocate_texture(&mut self, desc: &D3D11_TEXTURE2D_DESC) -> Result<ID3D11Texture2D> {
        let mut owned = None;
        self.device.CreateTexture2D(desc, None, Some(&mut owned))?;
        #[cfg(test)]
        {
            self.allocations += 1;
        }
        Ok(owned.unwrap())
    }

    unsafe fn acquire_output(&mut self, desc: &D3D11_TEXTURE2D_DESC) -> Result<AcquiredOutput> {
        let spec = (desc.Width, desc.Height, desc.Format);
        if self.pool_spec != Some(spec) {
            self.pool.clear();
            self.pool_spec = Some(spec);
        }
        if let Some(index) = self
            .pool
            .iter_mut()
            .position(|slot| Arc::get_mut(&mut slot.texture).is_some())
        {
            return Ok(AcquiredOutput::Pooled(index));
        }
        let texture = Arc::new(self.allocate_texture(desc)?);
        if self.pool.len() < POOL_SLOTS {
            let index = self.pool.len();
            self.pool.push(OutputSlot {
                texture,
                target: None,
            });
            Ok(AcquiredOutput::Pooled(index))
        } else {
            // All pooled slots are currently held by downstream consumers; return a
            // transient texture so retained pool VRAM stays strictly bounded.
            Ok(AcquiredOutput::Transient(texture))
        }
    }

    pub fn convert(&mut self, source: &ID3D11Texture2D, color: Color) -> Result<Arc<ID3D11Texture2D>> {
        self.convert_source(source, color, None)
    }

    /// WGC may keep a larger surface than its valid top-left content after a shrink.
    pub fn convert_region(
        &mut self,
        source: &ID3D11Texture2D,
        color: Color,
        width: u32,
        height: u32,
    ) -> Result<Arc<ID3D11Texture2D>> {
        self.convert_source(source, color, Some((width, height)))
    }

    fn convert_source(
        &mut self,
        source: &ID3D11Texture2D,
        color: Color,
        region: Option<(u32, u32)>,
    ) -> Result<Arc<ID3D11Texture2D>> {
        unsafe {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            source.GetDesc(&mut desc);
            let (width, height) = region.unwrap_or((desc.Width, desc.Height));
            anyhow::ensure!(
                width > 0 && height > 0 && width <= desc.Width && height <= desc.Height,
                "capture content outside source texture"
            );
            let cropped = (width, height) != (desc.Width, desc.Height);
            let copy = |context: &ID3D11DeviceContext, target: &ID3D11Texture2D| {
                if cropped {
                    let area = D3D11_BOX { right: width, bottom: height, back: 1, ..Default::default() };
                    context.CopySubresourceRegion(target, 0, 0, 0, 0, source, 0, Some(&area));
                } else {
                    context.CopyResource(target, source);
                }
            };
            desc.Width = width;
            desc.Height = height;
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.CPUAccessFlags = 0;
            desc.MiscFlags = 0;
            desc.BindFlags = (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32;
            if !color.hdr {
                self.hdr_input = None;
                let output = match self.acquire_output(&desc)? {
                    AcquiredOutput::Pooled(index) => Arc::clone(&self.pool[index].texture),
                    AcquiredOutput::Transient(texture) => texture,
                };
                copy(&self.context, &output);
                return Ok(output);
            }
            if self.effects.is_none() {
                self.effects = Some(Effects::new(&self.device)?);
            }
            let properties = |format, bitmap_options| D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format,
                    alphaMode: D2D1_ALPHA_MODE_IGNORE,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: bitmap_options,
                ..Default::default()
            };
            let input_matches = self.hdr_input.as_ref().is_some_and(|cached| {
                cached.width == desc.Width
                    && cached.height == desc.Height
                    && cached.format == desc.Format
            });
            if !input_matches {
                let owned = self.allocate_texture(&desc)?;
                let drawing = &self.effects.as_ref().unwrap().drawing;
                let bitmap = drawing.CreateBitmapFromDxgiSurface(
                    &owned.cast::<IDXGISurface>()?,
                    Some(&properties(desc.Format, D2D1_BITMAP_OPTIONS_NONE)),
                )?;
                self.hdr_input = Some(HdrInput {
                    texture: owned,
                    bitmap,
                    width: desc.Width,
                    height: desc.Height,
                    format: desc.Format,
                });
            }
            let hdr_input = self.hdr_input.as_ref().unwrap();
            copy(&self.context, &hdr_input.texture);

            let mut out_desc = desc;
            out_desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            let acquired = self.acquire_output(&out_desc)?;
            let e = self.effects.as_ref().unwrap();
            let target_props = properties(
                out_desc.Format,
                D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            );
            let make_target = |tex: &ID3D11Texture2D| {
                e.drawing
                    .CreateBitmapFromDxgiSurface(&tex.cast::<IDXGISurface>()?, Some(&target_props))
            };
            let (output, target) = match acquired {
                AcquiredOutput::Transient(texture) => {
                    let target = make_target(&texture)?;
                    (texture, target)
                }
                AcquiredOutput::Pooled(index) => {
                    let slot = &mut self.pool[index];
                    if slot.target.is_none() {
                        slot.target = Some(make_target(&slot.texture)?);
                    }
                    (Arc::clone(&slot.texture), slot.target.clone().unwrap())
                }
            };
            e.tone.SetValue(
                D2D1_HDRTONEMAP_PROP_INPUT_MAX_LUMINANCE.0 as u32,
                D2D1_PROPERTY_TYPE_FLOAT,
                &color.peak_nits.to_ne_bytes(),
            )?;
            e.tone.SetValue(
                D2D1_HDRTONEMAP_PROP_OUTPUT_MAX_LUMINANCE.0 as u32,
                D2D1_PROPERTY_TYPE_FLOAT,
                &color.white_nits.to_ne_bytes(),
            )?;
            e.white.SetValue(
                D2D1_WHITELEVELADJUSTMENT_PROP_OUTPUT_WHITE_LEVEL.0 as u32,
                D2D1_PROPERTY_TYPE_FLOAT,
                &color.white_nits.to_ne_bytes(),
            )?;
            let image = e.srgb.GetOutput()?;
            e.tone.SetInput(0, &self.hdr_input.as_ref().unwrap().bitmap, true);
            e.drawing.SetTarget(&target);
            e.drawing.BeginDraw();
            e.drawing.DrawImage(
                &image,
                None,
                None,
                D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR,
                D2D1_COMPOSITE_MODE_SOURCE_COPY,
            );
            let result = e.drawing.EndDraw(None, None);
            e.drawing.SetTarget(None::<&ID2D1Image>);
            e.tone.SetInput(0, None::<&ID2D1Image>, true);
            result?;
            Ok(output)
        }
    }
}
impl Effects {
    unsafe fn new(device: &ID3D11Device) -> Result<Self> {
        let factory: ID2D1Factory1 = D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, None)?;
        let drawing = factory
            .CreateDevice(&device.cast::<IDXGIDevice>()?)?
            .CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)?;
        drawing.SetRenderingControls(&D2D1_RENDERING_CONTROLS {
            bufferPrecision: D2D1_BUFFER_PRECISION_16BPC_FLOAT,
            ..Default::default()
        });
        let tone = drawing.CreateEffect(&CLSID_D2D1HdrToneMap)?;
        tone.SetValue(
            D2D1_HDRTONEMAP_PROP_DISPLAY_MODE.0 as u32,
            D2D1_PROPERTY_TYPE_ENUM,
            &(D2D1_HDRTONEMAP_DISPLAY_MODE_SDR.0 as u32).to_ne_bytes(),
        )?;
        let white = drawing.CreateEffect(&CLSID_D2D1WhiteLevelAdjustment)?;
        white.SetValue(
            D2D1_WHITELEVELADJUSTMENT_PROP_INPUT_WHITE_LEVEL.0 as u32,
            D2D1_PROPERTY_TYPE_FLOAT,
            &80.0f32.to_ne_bytes(),
        )?;
        white.SetInput(0, &tone.GetOutput()?, true);
        let srgb = drawing.CreateEffect(&CLSID_D2D1ColorManagement)?;
        let linear = drawing.CreateColorContext(D2D1_COLOR_SPACE_SCRGB, None)?;
        let rgb = drawing.CreateColorContext(D2D1_COLOR_SPACE_SRGB, None)?;
        srgb.SetValue(
            D2D1_COLORMANAGEMENT_PROP_SOURCE_COLOR_CONTEXT.0 as u32,
            D2D1_PROPERTY_TYPE_COLOR_CONTEXT,
            &(linear.as_raw() as usize).to_ne_bytes(),
        )?;
        srgb.SetValue(
            D2D1_COLORMANAGEMENT_PROP_DESTINATION_COLOR_CONTEXT.0 as u32,
            D2D1_PROPERTY_TYPE_COLOR_CONTEXT,
            &(rgb.as_raw() as usize).to_ne_bytes(),
        )?;
        srgb.SetValue(
            D2D1_COLORMANAGEMENT_PROP_QUALITY.0 as u32,
            D2D1_PROPERTY_TYPE_ENUM,
            &(D2D1_COLORMANAGEMENT_QUALITY_BEST.0 as u32).to_ne_bytes(),
        )?;
        srgb.SetInput(0, &white.GetOutput()?, true);
        Ok(Self {
            drawing,
            tone,
            white,
            srgb,
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    fn upload(device: &ID3D11Device, width: u32, hdr: bool) -> Result<ID3D11Texture2D> {
        // scRGB half-floats for 0, 5, 20, 80, 200, 400, 700 and 1000 nits.
        let levels = [0u16, 0x2c00, 0x3400, 0x3c00, 0x4100, 0x4500, 0x4860, 0x4a40];
        let half: Vec<_> = (0..width * 32)
            .flat_map(|pixel| {
                let value = levels[(pixel % width * 8 / width) as usize];
                [value, value, value, 0x3c00]
            })
            .collect();
        let bgra: Vec<_> = (0..width * 32).flat_map(|_| [5u8, 11, 24, 255]).collect();
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: if hdr {
                half.as_ptr().cast()
            } else {
                bgra.as_ptr().cast()
            },
            SysMemPitch: width * if hdr { 8 } else { 4 },
            ..Default::default()
        };
        let mut texture = None;
        unsafe {
            device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: 32,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: if hdr {
                        DXGI_FORMAT_R16G16B16A16_FLOAT
                    } else {
                        DXGI_FORMAT_B8G8R8A8_UNORM
                    },
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
                    ..Default::default()
                },
                Some(&data),
                Some(&mut texture),
            )?;
        }
        Ok(texture.unwrap())
    }

    pub(in crate::capture) fn pixels(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<Vec<u8>> {
        unsafe {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            assert_eq!(desc.Format, DXGI_FORMAT_B8G8R8A8_UNORM);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.MiscFlags = 0;
            let mut staging = None;
            device.CreateTexture2D(&desc, None, Some(&mut staging))?;
            let staging = staging.unwrap();
            let context = device.GetImmediateContext()?;
            context.CopyResource(&staging, texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let mut pixels = Vec::new();
            for row in 0..desc.Height as usize {
                pixels.extend_from_slice(std::slice::from_raw_parts(
                    mapped
                        .pData
                        .cast::<u8>()
                        .add(row * mapped.RowPitch as usize),
                    desc.Width as usize * 4,
                ));
            }
            context.Unmap(&staging, 0);
            Ok(pixels)
        }
    }

    #[test]
    fn content_region_copies_only_top_left_pixels_and_reuses_the_pool() -> Result<()> {
        let _runtime = super::super::Runtime::new()?;
        let device = super::super::decoder::device()?;
        for hdr in [false, true] {
            let mut converter = Sdr::new(&device)?;
            let source = upload(&device, 64, hdr)?;
            if !hdr {
                let rows: Vec<_> = (0..32u8)
                    .flat_map(|y| (0..64u8).flat_map(move |x| [x, y, 24, 255]))
                    .collect();
                unsafe {
                    device.GetImmediateContext()?.UpdateSubresource(
                        &source, 0, None, rows.as_ptr().cast(), 64 * 4, 0,
                    );
                }
            }
            let color = Color { hdr, white_nits: 80.0, peak_nits: 1000.0 };
            let full = converter.convert(&source, color)?;
            let original = pixels(&device, &full)?;
            let expected: Vec<_> = original.chunks_exact(64 * 4).take(17)
                .flat_map(|row| row[..37 * 4].iter().copied()).collect();
            let before = converter.allocations;
            for _ in 0..2 {
                let cropped = converter.convert_region(&source, color, 37, 17)?;
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                unsafe { cropped.GetDesc(&mut desc) };
                assert_eq!((desc.Width, desc.Height), (37, 17));
                assert_eq!(pixels(&device, &cropped)?, expected);
            }
            assert_eq!(converter.allocations, before + if hdr { 2 } else { 1 });
            assert_eq!(pixels(&device, &full)?, original);
        }
        unsafe { device.GetDeviceRemovedReason()? };
        Ok(())
    }

    #[test]
    fn invalid_content_region_never_allocates_a_copy() -> Result<()> {
        let _runtime = super::super::Runtime::new()?;
        let device = super::super::decoder::device()?;
        let mut converter = Sdr::new(&device)?;
        let source = upload(&device, 64, false)?;
        for (width, height) in [(0, 32), (64, 0), (65, 32), (64, 33), (u32::MAX, 1)] {
            assert!(converter.convert_region(&source, Color::default(), width, height).is_err());
        }
        assert_eq!(converter.allocations, 0);
        Ok(())
    }

    #[test]
    fn gpu_hdr_tone_mapping_preserves_detail_and_owned_sdr_pixels() -> Result<()> {
        let _runtime = super::super::Runtime::new()?;
        let device = super::super::decoder::device()?;
        let mut converter = Sdr::new(&device)?;
        for width in [64, 128, 64] {
            let source = upload(&device, width, false)?;
            let original = pixels(&device, &source)?;
            let copied = converter.convert(&source, Color::default())?;
            assert_eq!(pixels(&device, &copied)?, original);
            let hdr = upload(&device, width, true)?;
            for white_nits in [80.0, 240.0, 80.0] {
                let mapped = converter.convert(
                    &hdr,
                    Color {
                        hdr: true,
                        white_nits,
                        peak_nits: 1000.0,
                    },
                )?;
                let before = pixels(&device, &mapped)?;
                let mut levels = Vec::new();
                for bar in 0..8 {
                    let index = (width * (2 * bar + 1) / 16) as usize * 4;
                    assert!(before[index].abs_diff(before[index + 1]) <= 1);
                    assert!(before[index].abs_diff(before[index + 2]) <= 1);
                    levels.push(before[index]);
                }
                println!("HDR width={width} white={white_nits} levels={levels:?}");
                assert!(levels[0] <= 1 && levels[7] >= 245);
                assert!(levels.windows(2).all(|pair| pair[0] < pair[1]));
                let next = converter.convert(&source, Color::default())?;
                assert_eq!(pixels(&device, &next)?, original);
                assert_eq!(pixels(&device, &mapped)?, before);
            }
        }
        drop(converter);
        unsafe {
            device.GetDeviceRemovedReason()?;
        }
        Ok(())
    }

    #[test]
    fn sdr_pool_reuses_textures_and_caps_retained_slots() -> Result<()> {
        let _runtime = super::super::Runtime::new()?;
        let device = super::super::decoder::device()?;
        let mut converter = Sdr::new(&device)?;
        let sdr = upload(&device, 64, false)?;
        let hdr = upload(&device, 64, true)?;
        let hdr_color = Color {
            hdr: true,
            white_nits: 120.0,
            peak_nits: 1000.0,
        };
        // Steady-state sequential SDR conversions reuse 1 output slot.
        for _ in 0..20 {
            let out = converter.convert(&sdr, Color::default())?;
            drop(out);
        }
        assert_eq!(converter.allocations, 1);

        // Steady-state sequential HDR conversions reuse the same output slot + 1 HDR scratch input.
        for _ in 0..20 {
            let out = converter.convert(&hdr, hdr_color)?;
            drop(out);
        }
        assert_eq!(converter.allocations, 2);
        assert!(converter.pool.len() <= POOL_SLOTS);

        // Returning to SDR releases the FP16 HDR scratch texture.
        let out = converter.convert(&sdr, Color::default())?;
        drop(out);
        assert!(converter.hdr_input.is_none());

        // Holding > POOL_SLOTS frames simultaneously must allocate transient textures
        // without growing the retained pool past POOL_SLOTS.
        let mut held = Vec::new();
        for _ in 0..POOL_SLOTS + 3 {
            held.push(converter.convert(&sdr, Color::default())?);
        }
        assert_eq!(converter.pool.len(), POOL_SLOTS);
        drop(held);
        Ok(())
    }
}
