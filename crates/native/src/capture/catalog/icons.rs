use crate::capture::{Target, TargetKind, windows::creation_time};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::BTreeMap;
use windows::{
    Graphics::Imaging::{BitmapAlphaMode, BitmapEncoder, BitmapPixelFormat},
    Storage::Streams::{DataReader, InMemoryRandomAccessStream},
    Win32::{
        Foundation::HWND,
        Graphics::Gdi::{
            BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
            DeleteDC, DeleteObject, GdiFlush, HGDIOBJ, SelectObject,
        },
        UI::WindowsAndMessaging::{
            DI_NORMAL, DrawIconEx, GCLP_HICON, GCLP_HICONSM, GetClassLongPtrW,
            GetWindowThreadProcessId, HICON,
        },
    },
};

const SIZE: i32 = 24;

pub(super) fn collect(sources: &[Target]) -> BTreeMap<String, String> {
    let mut icons = BTreeMap::new();
    let mut cache = BTreeMap::new();
    let mut remaining = 256 * 1024usize;
    for target in sources.iter().filter(|target| target.kind == TargetKind::Window) {
        let Some(handle) = class_icon(target) else { continue };
        let Some(icon) = cache.entry(handle).or_insert_with(|| png(handle).ok()) else { continue };
        let Some(left) = remaining.checked_sub(icon.len() + target.source_id.len() + 6) else { break };
        remaining = left;
        icons.insert(target.source_id.clone(), icon.clone());
    }
    icons
}

// Borrow the registered icon without sending WM_GETICON to a potentially hung window.
fn class_icon(target: &Target) -> Option<usize> {
    let hwnd = HWND(target.source_id.parse::<usize>().ok()? as _);
    let mut pid = 0;
    let icon = unsafe {
        let icon = [GCLP_HICON, GCLP_HICONSM].into_iter()
            .map(|key| GetClassLongPtrW(hwnd, key)).find(|&icon| icon != 0)?;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        icon
    };
    (pid == target.pid && creation_time(pid).ok()? == target.creation_time.as_ref()?.parse::<u64>().ok()?)
        .then_some(icon)
}

fn png(handle: usize) -> anyhow::Result<String> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: SIZE, biHeight: -SIZE, biPlanes: 1, biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut pixels = [0u8; (SIZE * SIZE * 4) as usize];
    unsafe {
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)?;
        let dc = CreateCompatibleDC(None);
        let selected = SelectObject(dc, HGDIOBJ(bitmap.0));
        let drawn = !selected.0.is_null() && !bits.is_null() && {
            bits.cast::<u8>().write_bytes(0, pixels.len());
            DrawIconEx(dc, 0, 0, HICON(handle as _), SIZE, SIZE, 0, None, DI_NORMAL).is_ok()
                && GdiFlush().as_bool()
        };
        if drawn {
            std::ptr::copy_nonoverlapping(bits.cast::<u8>(), pixels.as_mut_ptr(), pixels.len());
        }
        let _ = DeleteDC(dc);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        anyhow::ensure!(drawn && pixels.chunks_exact(4).any(|p| p[3] != 0));
    }
    let stream = InMemoryRandomAccessStream::new()?;
    let encoder = BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId()?, &stream)?.join()?;
    encoder.SetPixelData(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Premultiplied,
        SIZE as u32, SIZE as u32, 96.0, 96.0, &pixels)?;
    encoder.FlushAsync()?.join()?;
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
    let mut bytes = vec![0; stream.Size()? as usize];
    reader.LoadAsync(bytes.len() as u32)?.join()?;
    reader.ReadBytes(&mut bytes)?;
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
}
