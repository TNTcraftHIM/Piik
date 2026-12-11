//! An admitted native endpoint. Room authority is the shared Rust RoomHost;
//! WebRTC peers implement only the domain's current transport leases.
pub mod backup;
pub mod byte_delivery;
pub mod capture;
pub mod child_output;
mod data;
mod deadline;
pub mod diagnostics;
pub mod hosted_room;
pub mod input;
#[cfg(target_os = "windows")]
pub mod windows_hotkeys;
#[cfg(target_os = "windows")]
pub mod windows_job;
mod media;
pub mod peer;
#[cfg(unix)]
mod process;
#[cfg(all(feature = "capture", target_os = "linux"))]
mod portal;
pub mod proxy;
pub mod session;
mod shutdown;

pub use peer::notify_network_change;
pub use shutdown::shutdown_signal;
#[cfg(unix)]
pub use process::raise_open_file_limit;

pub use media::{
    vp8::Vp8FrameMetadata,
    EncodedFrame,
};
