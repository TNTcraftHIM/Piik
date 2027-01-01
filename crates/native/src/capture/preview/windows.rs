use super::{encode_preview, FRAME_TIMEOUT, MAX_PREVIEW_BYTES};
use crate::capture::{
    sdr::{DisplayColor, Sdr},
    Target,
};
use anyhow::{anyhow, ensure, Result};
use std::sync::mpsc::{self, SyncSender};
use windows::{
    core::h,
    Foundation::{PropertyType, PropertyValue},
    Graphics::Imaging::{
        BitmapAlphaMode, BitmapEncoder, BitmapInterpolationMode, BitmapPixelFormat,
        BitmapPropertySet, BitmapTypedValue,
    },
    Storage::Streams::{DataReader, InMemoryRandomAccessStream},
    Win32::Graphics::Direct3D11::*,
};
use windows_capture::{
    capture::{CaptureControlError, Context, GraphicsCaptureApiError, GraphicsCaptureApiHandler},
    frame::Frame,
    graphics_capture_api::{Error as WgcError, InternalCaptureControl},
    settings::{
        CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    },
};

type Pixels = (Vec<u8>, u32, u32);
struct Still {
    sender: Option<SyncSender<Result<Pixels>>>,
    display: DisplayColor,
    sdr: Sdr,
    device: ID3D11Device,
}
impl GraphicsCaptureApiHandler for Still {
    type Flags = (SyncSender<Result<Pixels>>, DisplayColor);
    type Error = anyhow::Error;
    fn new(context: Context<Self::Flags>) -> Result<Self> {
        Ok(Self {
            sender: Some(context.flags.0),
            display: context.flags.1,
            sdr: Sdr::new(&context.device)?,
            device: context.device,
        })
    }
    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        _control: InternalCaptureControl,
    ) -> Result<()> {
        if let Some(sender) = self.sender.take() {
            let pixels = (|| {
                let (width, height) = (frame.width(), frame.height());
                let color = self.display.resolve();
                ensure!(
                    color.format() == frame.color_format(),
                    "preview color format changed"
                );
                if color.hdr {
                    let texture = self.sdr.convert(frame.as_raw_texture(), color)?;
                    return Ok((read_pixels(&self.device, &texture)?, width, height));
                }
                let buffer = frame.buffer()?;
                Ok((
                    buffer.as_nopadding_buffer(&mut Vec::new()).to_vec(),
                    width,
                    height,
                ))
            })();
            let _ = sender.send(pixels);
        }
        Ok(())
    }
}

fn read_pixels(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<Vec<u8>> {
    unsafe {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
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
        let mut bytes = Vec::with_capacity(desc.Width as usize * desc.Height as usize * 4);
        for row in 0..desc.Height as usize {
            bytes.extend_from_slice(std::slice::from_raw_parts(
                mapped
                    .pData
                    .cast::<u8>()
                    .add(row * mapped.RowPitch as usize),
                desc.Width as usize * 4,
            ));
        }
        context.Unmap(&staging, 0);
        Ok(bytes)
    }
}

// The WGC wrapper does not expose its inner API error through Error::source.
// ItemConvertFailed has no underlying cause; never infer a code from its text.
pub(in crate::capture) fn failure_hresult(error: &anyhow::Error) -> Option<i32> {
    use windows_capture::d3d11;
    error.chain().find_map(|cause| {
        if let Some(win) = cause.downcast_ref::<windows::core::Error>() {
            return Some(win.code().0);
        }
        match cause.downcast_ref::<GraphicsCaptureApiError<anyhow::Error>>()? {
            GraphicsCaptureApiError::GraphicsCaptureApiError(WgcError::WindowsError(win)
                | WgcError::DirectXError(d3d11::Error::WindowsError(win))
                | WgcError::WindowError(windows_capture::window::Error::WindowsError(win))) => Some(win.code().0),
            GraphicsCaptureApiError::NewHandlerError(inner) | GraphicsCaptureApiError::FrameHandlerError(inner) =>
                inner.chain().find_map(|e| e.downcast_ref::<windows::core::Error>().map(|e| e.code().0)),
            _ => None,
        }
    }).filter(|&code| code < 0)
}

fn preview_cursor(supported: bool) -> CursorCaptureSettings {
    if supported { CursorCaptureSettings::WithoutCursor } else { CursorCaptureSettings::Default }
}

fn capture_failure(error: &GraphicsCaptureApiError<anyhow::Error>, fallback: &'static str) -> &'static str {
    use GraphicsCaptureApiError as Api;
    match error {
        Api::FailedToJoinThread => "worker_thread_join_error",
        Api::ItemConvertFailed => "item_conversion_failed",
        Api::DirectXError(_) | Api::GraphicsCaptureApiError(WgcError::DirectXError(_)) => "device_failed",
        Api::NewHandlerError(_) => "handler_init_failed",
        Api::GraphicsCaptureApiError(WgcError::WindowsError(e))
            if e.code() == windows::Win32::Foundation::E_ACCESSDENIED => "wgc_access_denied",
        Api::GraphicsCaptureApiError(WgcError::Unsupported) => "wgc_unsupported",
        Api::GraphicsCaptureApiError(WgcError::CursorConfigUnsupported | WgcError::BorderConfigUnsupported
            | WgcError::SecondaryWindowsUnsupported | WgcError::MinimumUpdateIntervalUnsupported
            | WgcError::DirtyRegionUnsupported) => "wgc_config_failed",
        _ => fallback,
    }
}

fn stop_failure(error: &CaptureControlError<anyhow::Error>) -> &'static str {
    match error {
        CaptureControlError::FailedToJoinThread => "worker_thread_join_error",
        CaptureControlError::GraphicsCaptureApiError(inner) => capture_failure(inner, "stop_failed"),
        _ => "stop_failed",
    }
}

pub(in crate::capture) fn capture(target: Target, mut progress: impl FnMut(&'static str)) -> Result<Vec<u8>> {
    progress("starting");
    let (first, image) = mpsc::sync_channel(1);
    let mut display = DisplayColor::new(&target).inspect_err(|_| progress("start_failed"))?;
    let color = display.resolve();
    let capture = Still::start_free_threaded(Settings::new(
        target,
        preview_cursor(crate::capture::capture_cursor_control()),
        // Let Windows enforce existing consent without prompting for a thumbnail.
        if crate::capture::capture_border_control() {
            DrawBorderSettings::WithoutBorder
        } else {
            DrawBorderSettings::Default
        },
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        color.format(),
        (first, display),
    ))
    .inspect_err(|error| progress(capture_failure(error, "start_failed")))?;
    progress("waiting_for_frame");
    let result = image.recv_timeout(FRAME_TIMEOUT);
    // Only the waiting owner requests shutdown. A second WM_QUIT from the
    // frame callback could interrupt windows-capture's dispatcher cleanup.
    progress("stopping");
    capture
        .stop()
        .inspect_err(|error| progress(stop_failure(error)))
        .map_err(|error| anyhow!(error).context("stop preview"))?;
    let (bytes, width, height) = result.inspect_err(|error| {
        progress(if matches!(error, mpsc::RecvTimeoutError::Timeout) {
            "frame_timeout"
        } else {
            "frame_failed"
        });
    })?.inspect_err(|_| progress("frame_failed"))?;
    progress("encoding");
    encode(&bytes, width, height).inspect_err(|_| progress("encode_failed"))
}

fn encode(bytes: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    encode_preview(width, height, |w, h, quality| {
        let stream = InMemoryRandomAccessStream::new()?;
        let options = BitmapPropertySet::new()?;
        options.Insert(
            h!("ImageQuality"),
            &BitmapTypedValue::Create(
                &PropertyValue::CreateSingle(quality as f32)?,
                PropertyType::Single,
            )?,
        )?;
        let encoder = BitmapEncoder::CreateWithEncodingOptionsAsync(
            BitmapEncoder::JpegEncoderId()?,
            &stream,
            &options,
        )?
        .join()?;
        encoder.SetPixelData(
            BitmapPixelFormat::Bgra8,
            BitmapAlphaMode::Ignore,
            width,
            height,
            96.0,
            96.0,
            bytes,
        )?;
        let transform = encoder.BitmapTransform()?;
        transform.SetScaledWidth(w)?;
        transform.SetScaledHeight(h)?;
        transform.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
        encoder.FlushAsync()?.join()?;
        let size = stream.Size()?;
        if size > MAX_PREVIEW_BYTES as u64 {
            return Ok(None);
        }
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        reader.LoadAsync(size as u32)?.join()?;
        let mut result = vec![0; size as usize];
        reader.ReadBytes(&mut result)?;
        Ok(Some(result))
    })
}

#[test]
fn preview_cursor_only_requests_a_supported_override() {
    assert_eq!(preview_cursor(false), CursorCaptureSettings::Default);
    assert_eq!(preview_cursor(true), CursorCaptureSettings::WithoutCursor);
}

#[test]
fn preview_errors_keep_source_failures_distinct_from_thread_panics() {
    use windows::{core::Error, Win32::Foundation::{E_ACCESSDENIED, E_FAIL}};
    use windows_capture::{capture::GraphicsCaptureApiError as Api, d3d11};
    let start = |error| capture_failure(&error, "start_failed");
    let wgc = |error| start(Api::GraphicsCaptureApiError(error));
    assert_eq!(start(Api::FailedToJoinThread), "worker_thread_join_error");
    assert_eq!(stop_failure(&CaptureControlError::FailedToJoinThread), "worker_thread_join_error");
    assert_eq!(stop_failure(&CaptureControlError::FailedToPostThreadMessage), "stop_failed");
    assert_eq!(start(Api::ItemConvertFailed), "item_conversion_failed");
    assert_eq!(start(Api::DirectXError(d3d11::Error::FeatureLevelNotSatisfied)), "device_failed");
    assert_eq!(wgc(WgcError::DirectXError(d3d11::Error::FeatureLevelNotSatisfied)), "device_failed");
    assert_eq!(wgc(WgcError::Unsupported), "wgc_unsupported");
    assert_eq!(wgc(WgcError::CursorConfigUnsupported), "wgc_config_failed");
    assert_eq!(wgc(WgcError::WindowsError(Error::from_hresult(E_ACCESSDENIED))), "wgc_access_denied");
    assert_eq!(wgc(WgcError::WindowsError(Error::from_hresult(E_FAIL))), "start_failed");
    assert_eq!(start(Api::NewHandlerError(anyhow!("private fixture: access denied"))), "handler_init_failed");
}

#[test]
fn preview_hresult_uses_typed_causes_only() {
    use windows::{core::Error, Win32::Foundation::{E_ACCESSDENIED, E_FAIL, E_OUTOFMEMORY}};
    use windows_capture::{capture::GraphicsCaptureApiError as Api, d3d11};
    let code = |e: Api<anyhow::Error>| failure_hresult(&e.into());
    assert_eq!(code(Api::ItemConvertFailed), None);
    assert_eq!(code(Api::DirectXError(d3d11::Error::FeatureLevelNotSatisfied)), None);
    assert_eq!(code(Api::DirectXError(d3d11::Error::WindowsError(Error::from_hresult(E_FAIL)))), Some(E_FAIL.0));
    let denied = Api::GraphicsCaptureApiError(WgcError::WindowsError(Error::from_hresult(E_ACCESSDENIED)));
    assert_eq!(code(denied), Some(E_ACCESSDENIED.0));
    assert_eq!(code(Api::NewHandlerError(anyhow!(Error::from_hresult(E_FAIL)))), Some(E_FAIL.0));
    let session = Api::<anyhow::Error>::GraphicsCaptureApiError(WgcError::WindowsError(Error::from_hresult(E_OUTOFMEMORY)));
    let stop = anyhow!(CaptureControlError::GraphicsCaptureApiError(session)).context("stop preview");
    assert_eq!(failure_hresult(&stop), Some(E_OUTOFMEMORY.0));
    let text = anyhow!("private source text 0x80070005");
    assert_eq!(code(Api::NewHandlerError(text)), None);
    assert_eq!(failure_hresult(&anyhow!(Error::from_hresult(E_FAIL)).context("fixture")), Some(E_FAIL.0));
}
