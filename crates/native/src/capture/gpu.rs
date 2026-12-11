//! Same-adapter GPU handoff over a persistent 3-slot shared texture ring.
//! Only the worker owns the encoder's private textures.
use super::frames::RawFrame;
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Arc,
};
use windows::{
    core::{IUnknown, Interface, HRESULT},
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

pub(super) const RING_SLOTS: usize = 3;
const ACQUIRE_TIMEOUT_MS: u32 = 2_000;
const MAX_CONSECUTIVE_TIMEOUTS: u32 = 5;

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
pub(super) struct Ring {
    pub generation: u64,
    pub handles: [usize; RING_SLOTS],
    pub low: u32,
    pub high: i32,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Frame {
    pub generation: u64,
    pub slot: u8,
    pub qpc: i64,
    pub color_space: i32,
}

pub(super) enum SendResult {
    Sent { ring: Option<Ring>, frame: Frame },
    TimedOut { ring: Option<Ring> },
}

pub(super) enum ReceiveResult {
    Frame(RawFrame),
    TimedOut,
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
        if let Ok(dxgi) = device.cast::<IDXGIDevice>() {
            let _ = dxgi.SetGPUThreadPriority(7);
        }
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

enum Acquire {
    Acquired,
    TimedOut,
}

fn acquire(mutex: &IDXGIKeyedMutex, key: u64, timeout_ms: u32) -> Result<Acquire> {
    // windows-rs AcquireSync().ok() treats the positive WAIT_* codes as success.
    // DXGI explicitly requires testing these raw HRESULT values instead.
    let hr = unsafe { (mutex.vtable().AcquireSync)(mutex.as_raw(), key, timeout_ms) };
    match hr.0 {
        0 => Ok(Acquire::Acquired),
        value if value == WAIT_TIMEOUT.0 as i32 => Ok(Acquire::TimedOut),
        value if value == WAIT_ABANDONED.0 as i32 => {
            bail!("AcquireSync WAIT_ABANDONED (resource invalid)")
        }
        _ => Err(windows::core::Error::from_hresult(hr).into()),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct RingKey {
    device: usize,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
}

struct SenderSlot {
    shared: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
}

struct SenderRing {
    generation: u64,
    key: RingKey,
    _device: ID3D11Device,
    context: ID3D11DeviceContext,
    slots: [SenderSlot; RING_SLOTS],
    next_slot: usize,
}

pub(super) struct Sender {
    process: usize,
    next_generation: u64,
    ring: Option<SenderRing>,
    consecutive_timeouts: u32,
    timeout_ms: u32,
}

impl Sender {
    pub fn new(process: usize) -> Self {
        Self::with_timeout(process, ACQUIRE_TIMEOUT_MS)
    }

    fn with_timeout(process: usize, timeout_ms: u32) -> Self {
        Self {
            process,
            next_generation: 0,
            ring: None,
            consecutive_timeouts: 0,
            timeout_ms,
        }
    }

    pub fn send(&mut self, frame: RawFrame) -> Result<SendResult> {
        unsafe {
            let source_device: ID3D11Device = frame.texture.GetDevice()?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            frame.texture.GetDesc(&mut desc);
            let key = RingKey {
                device: source_device.cast::<IUnknown>()?.as_raw() as usize,
                width: desc.Width,
                height: desc.Height,
                format: desc.Format,
            };
            let new_ring = if self.ring.as_ref().is_none_or(|ring| ring.key != key) {
                let adapter = source_device
                    .cast::<IDXGIDevice>()?
                    .GetAdapter()?
                    .GetDesc()?
                    .AdapterLuid;
                let context = source_device.GetImmediateContext()?;
                let mut slots = Vec::with_capacity(RING_SLOTS);
                let mut handles = [0usize; RING_SLOTS];
                for handle_out in &mut handles {
                    let shared = texture(&source_device, desc.Width, desc.Height, desc.Format, true)?;
                    let mutex: IDXGIKeyedMutex = shared.cast()?;
                    let local = shared.cast::<IDXGIResource1>()?.CreateSharedHandle(
                        None,
                        DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                        None,
                    )?;
                    let local = OwnedHandle::from_raw_handle(local.0);
                    let mut duplicate = HANDLE::default();
                    DuplicateHandle(
                        GetCurrentProcess(),
                        HANDLE(local.as_raw_handle()),
                        HANDLE(self.process as _),
                        &mut duplicate,
                        0,
                        false,
                        DUPLICATE_SAME_ACCESS,
                    )?;
                    *handle_out = duplicate.0 as usize;
                    slots.push(SenderSlot { shared, mutex });
                }
                let slots: [SenderSlot; RING_SLOTS] =
                    slots.try_into().ok().expect("fixed ring slot count");
                self.next_generation += 1;
                let generation = self.next_generation;
                self.ring = Some(SenderRing {
                    generation,
                    key,
                    _device: source_device,
                    context,
                    slots,
                    next_slot: 0,
                });
                self.consecutive_timeouts = 0;
                Some(Ring {
                    generation,
                    handles,
                    low: adapter.LowPart,
                    high: adapter.HighPart,
                })
            } else {
                None
            };
            let ring = self.ring.as_mut().unwrap();
            let mut acquired = None;
            for offset in 0..RING_SLOTS {
                let index = (ring.next_slot + offset) % RING_SLOTS;
                if matches!(acquire(&ring.slots[index].mutex, 0, 0)?, Acquire::Acquired) {
                    acquired = Some(index);
                    break;
                }
            }
            let slot = match acquired {
                Some(index) => index,
                None => match acquire(&ring.slots[ring.next_slot].mutex, 0, self.timeout_ms)? {
                    Acquire::Acquired => ring.next_slot,
                    Acquire::TimedOut => {
                        self.consecutive_timeouts += 1;
                        if self.consecutive_timeouts >= MAX_CONSECUTIVE_TIMEOUTS {
                            bail!(
                                "AcquireSync WAIT_TIMEOUT ({} consecutive parent handoff timeouts)",
                                self.consecutive_timeouts
                            );
                        }
                        ring.next_slot = (ring.next_slot + 1) % RING_SLOTS;
                        return Ok(SendResult::TimedOut { ring: new_ring });
                    }
                },
            };
            self.consecutive_timeouts = 0;
            ring.next_slot = (slot + 1) % RING_SLOTS;
            ring.context.CopyResource(&ring.slots[slot].shared, &*frame.texture);
            ring.context.Flush();
            ring.slots[slot].mutex.ReleaseSync(1)?;
            Ok(SendResult::Sent {
                ring: new_ring,
                frame: Frame {
                    generation: ring.generation,
                    slot: slot as u8,
                    qpc: frame.qpc,
                    color_space: frame.color_space.0,
                },
            })
        }
    }
}

struct ReceiverSlot {
    shared: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    private: Arc<ID3D11Texture2D>,
    needs_drain: bool,
}

struct ReceiverRing {
    generation: u64,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
    slots: [ReceiverSlot; RING_SLOTS],
}

pub(super) struct Receiver {
    pub device: ID3D11Device,
    context: ID3D11DeviceContext,
    luid: LUID,
    ring: Option<ReceiverRing>,
    consecutive_timeouts: u32,
    timeout_ms: u32,
}

impl Receiver {
    pub fn from_ring(ring: Ring) -> Result<Self> {
        Self::from_ring_with_timeout(ring, ACQUIRE_TIMEOUT_MS)
    }

    fn from_ring_with_timeout(ring: Ring, timeout_ms: u32) -> Result<Self> {
        // Adopt all duplicated NT handles immediately so early device errors never leak them.
        let handles = ring
            .handles
            .map(|raw| unsafe { OwnedHandle::from_raw_handle(raw as _) });
        let luid = LUID {
            LowPart: ring.low,
            HighPart: ring.high,
        };
        let (device, context) = device(luid)?;
        let mut receiver = Self {
            device,
            context,
            luid,
            ring: None,
            consecutive_timeouts: 0,
            timeout_ms,
        };
        receiver.install_ring(ring.generation, ring.low, ring.high, handles)?;
        Ok(receiver)
    }

    pub fn register_ring(&mut self, ring: Ring) -> Result<()> {
        let handles = ring
            .handles
            .map(|raw| unsafe { OwnedHandle::from_raw_handle(raw as _) });
        self.install_ring(ring.generation, ring.low, ring.high, handles)
    }

    fn install_ring(
        &mut self,
        generation: u64,
        low: u32,
        high: i32,
        handles: [OwnedHandle; RING_SLOTS],
    ) -> Result<()> {
        ensure!(
            low == self.luid.LowPart && high == self.luid.HighPart,
            "capture adapter changed"
        );
        unsafe {
            let device1: ID3D11Device1 = self.device.cast()?;
            let mut slots = Vec::with_capacity(RING_SLOTS);
            let mut geometry = None;
            for handle in handles {
                let shared: ID3D11Texture2D =
                    device1.OpenSharedResource1(HANDLE(handle.as_raw_handle()))?;
                drop(handle);
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                shared.GetDesc(&mut desc);
                let slot_geo = (desc.Width, desc.Height, desc.Format);
                if let Some(expected) = geometry {
                    ensure!(slot_geo == expected, "inconsistent shared texture ring geometry");
                } else {
                    geometry = Some(slot_geo);
                }
                let private = Arc::new(texture(
                    &self.device,
                    desc.Width,
                    desc.Height,
                    desc.Format,
                    false,
                )?);
                let mutex: IDXGIKeyedMutex = shared.cast()?;
                slots.push(ReceiverSlot {
                    shared,
                    mutex,
                    private,
                    needs_drain: false,
                });
            }
            let (width, height, format) = geometry.expect("non-empty ring");
            let slots: [ReceiverSlot; RING_SLOTS] =
                slots.try_into().ok().expect("fixed ring slot count");
            self.ring = Some(ReceiverRing {
                generation,
                width,
                height,
                format,
                slots,
            });
            self.consecutive_timeouts = 0;
            Ok(())
        }
    }

    pub fn receive(&mut self, frame: Frame) -> Result<ReceiveResult> {
        let ring = self.ring.as_mut().context("missing shared texture ring")?;
        ensure!(
            ring.generation == frame.generation,
            "shared texture ring generation mismatch"
        );
        let index = usize::from(frame.slot);
        ensure!(index < RING_SLOTS, "shared texture ring slot out of range");
        for (i, slot) in ring.slots.iter_mut().enumerate() {
            if i != index && slot.needs_drain {
                if matches!(acquire(&slot.mutex, 1, 0)?, Acquire::Acquired) {
                    unsafe { slot.mutex.ReleaseSync(0)? };
                    slot.needs_drain = false;
                }
            }
        }
        let slot = &mut ring.slots[index];
        if Arc::strong_count(&slot.private) != 1 {
            slot.private = Arc::new(texture(
                &self.device,
                ring.width,
                ring.height,
                ring.format,
                false,
            )?);
        }
        match acquire(&slot.mutex, 1, self.timeout_ms)? {
            Acquire::TimedOut => {
                slot.needs_drain = true;
                self.consecutive_timeouts += 1;
                if self.consecutive_timeouts >= MAX_CONSECUTIVE_TIMEOUTS {
                    bail!(
                        "AcquireSync WAIT_TIMEOUT ({} consecutive child handoff timeouts)",
                        self.consecutive_timeouts
                    );
                }
                Ok(ReceiveResult::TimedOut)
            }
            Acquire::Acquired => {
                self.consecutive_timeouts = 0;
                slot.needs_drain = false;
                unsafe {
                    self.context.CopyResource(&*slot.private, &slot.shared);
                    self.context.Flush();
                    slot.mutex.ReleaseSync(0)?;
                }
                Ok(ReceiveResult::Frame(RawFrame {
                    texture: slot.private.clone(),
                    qpc: frame.qpc,
                    color_space: DXGI_COLOR_SPACE_TYPE(frame.color_space),
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn solid_bgra(device: &ID3D11Device, width: u32, height: u32, pixel: [u8; 4]) -> Result<ID3D11Texture2D> {
        let bytes: Vec<u8> = (0..(width * height) as usize)
            .flat_map(|_| pixel)
            .collect();
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: bytes.as_ptr().cast(),
            SysMemPitch: width * 4,
            ..Default::default()
        };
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

    fn first_pixel(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<(u32, u32, [u8; 4])> {
        unsafe {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            let mut staging_desc = desc;
            staging_desc.Usage = D3D11_USAGE_STAGING;
            staging_desc.BindFlags = 0;
            staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            staging_desc.MiscFlags = 0;
            let mut staging = None;
            device.CreateTexture2D(&staging_desc, None, Some(&mut staging))?;
            let staging = staging.unwrap();
            let context = device.GetImmediateContext()?;
            context.CopyResource(&staging, texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let px = std::slice::from_raw_parts(mapped.pData.cast::<u8>(), 4);
            let out = [px[0], px[1], px[2], px[3]];
            context.Unmap(&staging, 0);
            Ok((desc.Width, desc.Height, out))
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
    fn persistent_ring_reuses_handles_across_frames_and_rebuilds_on_resize() -> Result<()> {
        let device = super::super::decoder::device()?;
        let process = unsafe { GetCurrentProcess().0 as usize };
        let mut sender = Sender::new(process);
        let mut receiver: Option<Receiver> = None;
        let mut private_ptrs = HashSet::new();
        let mut seen_slots = Vec::new();

        for i in 0..6u8 {
            let pixel = [10 + i, 40 + i, 80 + i, 255];
            let src = Arc::new(solid_bgra(&device, 64, 32, pixel)?);
            let raw = RawFrame {
                texture: src,
                color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                qpc: i64::from(i) + 1,
            };
            let SendResult::Sent { ring, frame } = sender.send(raw)? else {
                bail!("expected normal frame send");
            };
            if i == 0 {
                let ring = ring.expect("initial frame must register shared ring");
                assert_eq!(ring.generation, 1);
                receiver = Some(Receiver::from_ring(ring)?);
            } else {
                assert!(ring.is_none(), "frame {i} must reuse persistent ring without duplicating handles");
            }
            assert_eq!(frame.generation, 1);
            seen_slots.push(frame.slot);
            let recv = receiver.as_mut().unwrap();
            let ReceiveResult::Frame(out) = recv.receive(frame)? else {
                bail!("expected normal frame receive");
            };
            assert_eq!(first_pixel(&recv.device, &out.texture)?, (64, 32, pixel));
            if i < RING_SLOTS as u8 {
                private_ptrs.insert(out.texture.as_raw());
            } else {
                assert!(
                    private_ptrs.contains(&out.texture.as_raw()),
                    "expected cached private texture reuse on frame {i}"
                );
            }
            drop(out);
        }
        assert_eq!(seen_slots, vec![0, 1, 2, 0, 1, 2]);
        assert_eq!(private_ptrs.len(), RING_SLOTS);

        // Resizing geometry rebuilds the ring once with a new generation and reuses it thereafter.
        let resized_pixel = [200, 150, 50, 255];
        let resized_src = Arc::new(solid_bgra(&device, 128, 64, resized_pixel)?);
        let SendResult::Sent { ring, frame } = sender.send(RawFrame {
            texture: resized_src.clone(),
            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            qpc: 100,
        })? else {
            bail!("expected resized frame send");
        };
        let ring = ring.expect("geometry resize must rebuild shared ring");
        assert_eq!(ring.generation, 2);
        assert_eq!(frame.generation, 2);
        assert_eq!(frame.slot, 0);
        let recv = receiver.as_mut().unwrap();
        recv.register_ring(ring)?;
        let ReceiveResult::Frame(out) = recv.receive(frame)? else {
            bail!("expected resized frame receive");
        };
        assert_eq!(first_pixel(&recv.device, &out.texture)?, (128, 64, resized_pixel));
        drop(out);

        let SendResult::Sent { ring, frame } = sender.send(RawFrame {
            texture: resized_src,
            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            qpc: 101,
        })? else {
            bail!("expected second resized frame send");
        };
        assert!(ring.is_none());
        assert_eq!(frame.generation, 2);
        assert_eq!(frame.slot, 1);
        let ReceiveResult::Frame(out) = recv.receive(frame)? else {
            bail!("expected second resized frame receive");
        };
        assert_eq!(first_pixel(&recv.device, &out.texture)?, (128, 64, resized_pixel));
        drop(out);

        unsafe {
            device.GetDeviceRemovedReason()?;
            recv.device.GetDeviceRemovedReason()?;
        }
        Ok(())
    }

    #[test]
    fn transient_acquire_timeout_drops_frame_and_fails_after_five_consecutive() -> Result<()> {
        let device = super::super::decoder::device()?;
        let process = unsafe { GetCurrentProcess().0 as usize };
        let src = Arc::new(solid_bgra(&device, 64, 32, [12, 34, 56, 255])?);
        let raw = |qpc| RawFrame {
            texture: src.clone(),
            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            qpc,
        };

        // Parent timeout resilience: fill all 3 slots without receiver releasing them.
        let mut sender = Sender::with_timeout(process, 20);
        let mut first_ring = None;
        let mut first_frame = None;
        for qpc in 1..=RING_SLOTS as i64 {
            let SendResult::Sent { ring, frame } = sender.send(raw(qpc))? else {
                bail!("expected initial fill slot {qpc} to succeed");
            };
            if ring.is_some() {
                first_ring = ring;
            }
            if first_frame.is_none() {
                first_frame = Some(frame);
            }
        }
        let mut receiver = Receiver::from_ring_with_timeout(first_ring.unwrap(), 20)?;
        for attempt in 1..MAX_CONSECUTIVE_TIMEOUTS {
            assert!(
                matches!(sender.send(raw(10 + i64::from(attempt)))?, SendResult::TimedOut { ring: None }),
                "transient parent timeout {attempt} must drop frame without failing"
            );
        }
        // Releasing one slot before the 5th timeout recovers cleanly and resets the counter.
        let ReceiveResult::Frame(_) = receiver.receive(first_frame.unwrap())? else {
            bail!("expected receiver to consume slot 0");
        };
        assert!(matches!(sender.send(raw(20))?, SendResult::Sent { ring: None, .. }));
        // Now 5 consecutive parent timeouts fail fatally.
        for attempt in 1..MAX_CONSECUTIVE_TIMEOUTS {
            assert!(matches!(sender.send(raw(30 + i64::from(attempt)))?, SendResult::TimedOut { ring: None }));
        }
        assert!(sender.send(raw(40)).is_err(), "5th consecutive parent timeout must fail");

        // Child timeout resilience: requesting an unreleased slot times out transiently,
        // recovers when a real frame arrives, and fails after 5 consecutive timeouts.
        let mut sender2 = Sender::with_timeout(process, 20);
        let SendResult::Sent { ring, frame } = sender2.send(raw(100))? else {
            bail!("expected initial frame");
        };
        let mut receiver2 = Receiver::from_ring_with_timeout(ring.unwrap(), 20)?;
        assert!(matches!(receiver2.receive(frame)?, ReceiveResult::Frame(_)));
        // Slot 0 is back at key 0 (parent owns it), so child AcquireSync(1) times out.
        let unready = || Frame {
            generation: 1,
            slot: 0,
            qpc: 101,
            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709.0,
        };
        for attempt in 1..MAX_CONSECUTIVE_TIMEOUTS {
            assert!(
                matches!(receiver2.receive(unready())?, ReceiveResult::TimedOut),
                "transient child timeout {attempt} must drop frame without failing"
            );
        }
        // Delivering a real frame resets the child timeout counter.
        let SendResult::Sent { frame, .. } = sender2.send(raw(102))? else {
            bail!("expected recovery frame");
        };
        assert!(matches!(receiver2.receive(frame)?, ReceiveResult::Frame(_)));
        for _attempt in 1..MAX_CONSECUTIVE_TIMEOUTS {
            assert!(matches!(receiver2.receive(unready())?, ReceiveResult::TimedOut));
        }
        assert!(receiver2.receive(unready()).is_err(), "5th consecutive child timeout must fail");
        Ok(())
    }
}
