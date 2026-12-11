//! Same-adapter GPU handoff via one persistent shared texture (the IPC protocol
//! carries at most one frame in flight). Only the worker owns its private pool.
use super::frames::RawFrame;
use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Arc,
};
use windows::{
    core::{Interface, HRESULT},
    Win32::{
        Foundation::{
            DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE, HMODULE, LUID, WAIT_ABANDONED,
            WAIT_TIMEOUT,
        },
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
            Direct3D11::*,
            Dxgi::{Common::*, *},
        },
        System::Threading::GetCurrentProcess,
    },
};

const PRIVATE_POOL_SLOTS: usize = 2;

pub(super) fn device_lost(error: &anyhow::Error) -> Option<HRESULT> {
    error.chain().find_map(|cause| {
        let code = cause.downcast_ref::<windows::core::Error>()?.code();
        matches!(
            code,
            DXGI_ERROR_DEVICE_REMOVED
                | DXGI_ERROR_DEVICE_RESET
                | DXGI_ERROR_DEVICE_HUNG
                | DXGI_ERROR_DRIVER_INTERNAL_ERROR
        )
        .then_some(code)
    })
}

/// Retain the device's causal HRESULT before releasing its resources.
pub(super) fn failure(error: anyhow::Error, device: &ID3D11Device) -> anyhow::Error {
    match unsafe { device.GetDeviceRemovedReason() } {
        Ok(()) => error,
        Err(reason) => anyhow::Error::from(reason).context(format!("{error:#}")),
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct SurfaceRegistration {
    pub surface_id: u64,
    pub low: u32,
    pub high: i32,
    pub handle: usize,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Frame {
    pub surface_id: u64,
    pub qpc: i64,
    pub color_space: i32,
}

fn device(luid: LUID) -> Result<(ID3D11Device, ID3D11DeviceContext)> {
    unsafe {
        let factory: IDXGIFactory4 = CreateDXGIFactory1()?;
        let adapter: IDXGIAdapter = factory.EnumAdapterByLuid(luid)?;
        let mut device = None;
        let mut context = None;
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device = device.unwrap();
        let context = context.unwrap();
        let _ = context
            .cast::<ID3D11Multithread>()?
            .SetMultithreadProtected(true);
        Ok((device, context))
    }
}

fn texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    shared: bool,
) -> Result<ID3D11Texture2D> {
    unsafe {
        let mut texture = None;
        device.CreateTexture2D(
            &D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: format,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                MiscFlags: if shared {
                    (D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0
                        | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0) as u32
                } else {
                    0
                },
                ..Default::default()
            },
            None,
            Some(&mut texture),
        )?;
        Ok(texture.unwrap())
    }
}

fn acquire(mutex: &IDXGIKeyedMutex, key: u64) -> Result<()> {
    // windows-rs AcquireSync().ok() treats the positive WAIT_* codes as success.
    // DXGI explicitly requires testing these raw HRESULT values instead.
    let hr = unsafe { (mutex.vtable().AcquireSync)(mutex.as_raw(), key, 2000) };
    match hr.0 {
        0 => Ok(()),
        value if value == WAIT_TIMEOUT.0 as i32 => bail!("AcquireSync WAIT_TIMEOUT (no ownership)"),
        value if value == WAIT_ABANDONED.0 as i32 => {
            bail!("AcquireSync WAIT_ABANDONED (resource invalid)")
        }
        _ => Err(windows::core::Error::from_hresult(hr).into()),
    }
}

struct SenderSurface {
    id: u64,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    texture: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
}

pub(super) struct Sender {
    process: usize,
    next_id: u64,
    surface: Option<SenderSurface>,
    #[cfg(test)]
    registrations: usize,
}
impl Sender {
    pub fn new(process: usize) -> Self {
        Self {
            process,
            next_id: 1,
            surface: None,
            #[cfg(test)]
            registrations: 0,
        }
    }

    pub fn send(&mut self, frame: RawFrame) -> Result<(Option<SurfaceRegistration>, Frame)> {
        unsafe {
            let device: ID3D11Device = frame.texture.GetDevice()?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            frame.texture.GetDesc(&mut desc);
            let needs_surface = self.surface.as_ref().is_none_or(|surface| {
                surface.device != device
                    || surface.width != desc.Width
                    || surface.height != desc.Height
                    || surface.format != desc.Format
            });
            let registration = if needs_surface {
                let context = device.GetImmediateContext()?;
                let adapter = device
                    .cast::<IDXGIDevice>()?
                    .GetAdapter()?
                    .GetDesc()?
                    .AdapterLuid;
                let shared = texture(&device, desc.Width, desc.Height, desc.Format, true)?;
                let mutex: IDXGIKeyedMutex = shared.cast()?;
                let handle = shared.cast::<IDXGIResource1>()?.CreateSharedHandle(
                    None,
                    DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                    None,
                )?;
                let handle = OwnedHandle::from_raw_handle(handle.0);
                let mut duplicate = HANDLE::default();
                DuplicateHandle(
                    GetCurrentProcess(),
                    HANDLE(handle.as_raw_handle()),
                    HANDLE(self.process as _),
                    &mut duplicate,
                    0,
                    false,
                    DUPLICATE_SAME_ACCESS,
                )?;
                let surface_id = self.next_id;
                self.next_id += 1;
                self.surface = Some(SenderSurface {
                    id: surface_id,
                    device,
                    context,
                    width: desc.Width,
                    height: desc.Height,
                    format: desc.Format,
                    texture: shared,
                    mutex,
                });
                #[cfg(test)]
                {
                    self.registrations += 1;
                }
                Some(SurfaceRegistration {
                    surface_id,
                    low: adapter.LowPart,
                    high: adapter.HighPart,
                    handle: duplicate.0 as usize,
                })
            } else {
                None
            };

            let surface = self.surface.as_ref().unwrap();
            acquire(&surface.mutex, 0)?;
            surface.context.CopyResource(&surface.texture, &*frame.texture);
            surface.context.Flush();
            surface.mutex.ReleaseSync(1)?;
            Ok((
                registration,
                Frame {
                    surface_id: surface.id,
                    qpc: frame.qpc,
                    color_space: frame.color_space.0,
                },
            ))
        }
    }
}

struct ReceiverSurface {
    id: u64,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    texture: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
}

pub(super) struct Receiver {
    pub device: ID3D11Device,
    context: ID3D11DeviceContext,
    luid: LUID,
    surface: Option<ReceiverSurface>,
    private_pool: Vec<Arc<ID3D11Texture2D>>,
    private_spec: Option<(u32, u32, DXGI_FORMAT)>,
    #[cfg(test)]
    private_allocations: usize,
}
impl Receiver {
    pub fn new(reg: &SurfaceRegistration) -> Result<Self> {
        let luid = LUID {
            LowPart: reg.low,
            HighPart: reg.high,
        };
        let (device, context) = device(luid)?;
        Ok(Self {
            device,
            context,
            luid,
            surface: None,
            private_pool: Vec::with_capacity(PRIVATE_POOL_SLOTS),
            private_spec: None,
            #[cfg(test)]
            private_allocations: 0,
        })
    }

    pub fn register(&mut self, reg: SurfaceRegistration) -> Result<()> {
        unsafe {
            let handle = OwnedHandle::from_raw_handle(reg.handle as _);
            ensure!(
                reg.low == self.luid.LowPart && reg.high == self.luid.HighPart,
                "capture adapter changed"
            );
            let shared: ID3D11Texture2D = self
                .device
                .cast::<ID3D11Device1>()?
                .OpenSharedResource1(HANDLE(handle.as_raw_handle()))?;
            drop(handle);
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            shared.GetDesc(&mut desc);
            let mutex: IDXGIKeyedMutex = shared.cast()?;
            let spec = (desc.Width, desc.Height, desc.Format);
            if self.private_spec != Some(spec) {
                self.private_pool.clear();
                self.private_spec = Some(spec);
            }
            self.surface = Some(ReceiverSurface {
                id: reg.surface_id,
                width: desc.Width,
                height: desc.Height,
                format: desc.Format,
                texture: shared,
                mutex,
            });
            Ok(())
        }
    }

    fn acquire_private(&mut self, width: u32, height: u32, format: DXGI_FORMAT) -> Result<Arc<ID3D11Texture2D>> {
        if let Some(index) = self
            .private_pool
            .iter_mut()
            .position(|slot| Arc::get_mut(slot).is_some())
        {
            return Ok(Arc::clone(&self.private_pool[index]));
        }
        let tex = Arc::new(texture(&self.device, width, height, format, false)?);
        #[cfg(test)]
        {
            self.private_allocations += 1;
        }
        if self.private_pool.len() < PRIVATE_POOL_SLOTS {
            self.private_pool.push(Arc::clone(&tex));
        }
        Ok(tex)
    }

    pub fn receive(&mut self, frame: Frame) -> Result<RawFrame> {
        let (width, height, format) = {
            let surface = self
                .surface
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("GPU frame arrived before surface registration"))?;
            ensure!(frame.surface_id == surface.id, "unexpected GPU surface generation");
            (surface.width, surface.height, surface.format)
        };
        // Acquire private destination texture before taking the keyed mutex so an
        // allocation failure cannot leave the shared surface locked.
        let private = self.acquire_private(width, height, format)?;
        let surface = self.surface.as_ref().unwrap();
        unsafe {
            acquire(&surface.mutex, 1)?;
            self.context.CopyResource(&*private, &surface.texture);
            self.context.Flush();
            surface.mutex.ReleaseSync(0)?;
        }
        Ok(RawFrame {
            texture: private,
            qpc: frame.qpc,
            color_space: DXGI_COLOR_SPACE_TYPE(frame.color_space),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upload_solid(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        pixel: [u8; 4],
    ) -> Result<Arc<ID3D11Texture2D>> {
        let data: Vec<u8> = (0..width * height).flat_map(|_| pixel).collect();
        let init = D3D11_SUBRESOURCE_DATA {
            pSysMem: data.as_ptr().cast(),
            SysMemPitch: width * 4,
            ..Default::default()
        };
        let mut tex = None;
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
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                    ..Default::default()
                },
                Some(&init),
                Some(&mut tex),
            )?;
        }
        Ok(Arc::new(tex.unwrap()))
    }

    fn read_first_pixel(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<[u8; 4]> {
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
            let pixel = *(mapped.pData.cast::<[u8; 4]>());
            context.Unmap(&staging, 0);
            Ok(pixel)
        }
    }

    #[test]
    fn only_device_loss_hresult_families_are_recoverable() {
        for code in [
            DXGI_ERROR_DEVICE_REMOVED,
            DXGI_ERROR_DEVICE_RESET,
            DXGI_ERROR_DEVICE_HUNG,
            DXGI_ERROR_DRIVER_INTERNAL_ERROR,
        ] {
            let error = anyhow::Error::from(windows::core::Error::from_hresult(code))
                .context("encoding ended");
            assert_eq!(device_lost(&error), Some(code));
        }
        for code in [DXGI_ERROR_INVALID_CALL, windows::Win32::Foundation::E_FAIL] {
            assert!(device_lost(&windows::core::Error::from_hresult(code).into()).is_none());
        }
        assert!(device_lost(&anyhow::anyhow!("unknown capture failure")).is_none());
    }

    #[test]
    fn persistent_surface_reuses_handle_handles_resize_and_bounds_private_pool() -> Result<()> {
        let _runtime = super::super::Runtime::new()?;
        let source_device = super::super::decoder::device()?;
        let mut sender = Sender::new(unsafe { GetCurrentProcess().0 as usize });
        let mut receiver: Option<Receiver> = None;

        // 1. Steady-state 30 frames at 128x64: 1 surface registration, 1 private texture, exact pixels.
        for i in 0..30u8 {
            let pixel = [i, i.wrapping_mul(3), i.wrapping_add(7), 255];
            let raw = RawFrame {
                texture: upload_solid(&source_device, 128, 64, pixel)?,
                color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                qpc: i as i64,
            };
            let (reg, frame) = sender.send(raw)?;
            assert_eq!(reg.is_some(), i == 0);
            assert_eq!(frame.surface_id, 1);
            if let Some(reg) = reg {
                let mut rx = Receiver::new(&reg)?;
                rx.register(reg)?;
                receiver = Some(rx);
            }
            let rx = receiver.as_mut().unwrap();
            let received = rx.receive(frame)?;
            assert_eq!(received.qpc, i as i64);
            assert_eq!(read_first_pixel(&rx.device, &received.texture)?, pixel);
        }
        assert_eq!(sender.registrations, 1);
        assert_eq!(receiver.as_ref().unwrap().private_allocations, 1);

        // 2. Holding > PRIVATE_POOL_SLOTS frames forces transient allocation without growing the pool.
        let mut held = Vec::new();
        for i in 0..(PRIVATE_POOL_SLOTS + 2) {
            let pixel = [200 + i as u8, 50, 90, 255];
            let raw = RawFrame {
                texture: upload_solid(&source_device, 128, 64, pixel)?,
                color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                qpc: 100 + i as i64,
            };
            let (reg, frame) = sender.send(raw)?;
            assert!(reg.is_none());
            let rx = receiver.as_mut().unwrap();
            held.push((pixel, rx.receive(frame)?));
        }
        let rx = receiver.as_ref().unwrap();
        assert_eq!(rx.private_pool.len(), PRIVATE_POOL_SLOTS);
        for (expected, received) in &held {
            assert_eq!(read_first_pixel(&rx.device, &received.texture)?, *expected);
        }
        drop(held);

        // 3. Resize re-registers a new surface generation cleanly.
        for (expected_surface, (w, h, pixel)) in [
            (2u64, (256u32, 128u32, [10u8, 20, 30, 255])),
            (3u64, (128u32, 64u32, [40u8, 50, 60, 255])),
        ] {
            let raw = RawFrame {
                texture: upload_solid(&source_device, w, h, pixel)?,
                color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                qpc: expected_surface as i64 * 1000,
            };
            let (reg, frame) = sender.send(raw)?;
            let reg = reg.expect("resize must register new surface");
            assert_eq!(reg.surface_id, expected_surface);
            assert_eq!(frame.surface_id, expected_surface);
            let rx = receiver.as_mut().unwrap();
            rx.register(reg)?;
            let received = rx.receive(frame)?;
            assert_eq!(read_first_pixel(&rx.device, &received.texture)?, pixel);
        }
        assert_eq!(sender.registrations, 3);
        unsafe {
            source_device.GetDeviceRemovedReason()?;
            receiver.as_ref().unwrap().device.GetDeviceRemovedReason()?;
        }
        Ok(())
    }
}
