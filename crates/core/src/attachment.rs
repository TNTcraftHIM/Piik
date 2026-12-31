//! Confirmed message descriptions; file bytes belong to participants.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentDescriptor {
    pub id: Uuid,
    pub name: String,
    pub size: u64,
    pub media_type: String,
    pub sha256: String,
}

/// Message thumbnail. Original file bytes belong to their attachment source.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRendition {
    /// Left out where a page of history only names the thumbnail.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub data: String,
    pub media_type: String,
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentLimits {
    pub max_inline_image_bytes: usize,
    pub max_inline_image_edge: u32,
    pub max_file_bytes: u64,
    pub max_retained_bytes: u64,
    pub max_retained_files: usize,
}
pub const ATTACHMENT_NAME_CHARS: usize = 240;
pub const ATTACHMENT_LIMITS: AttachmentLimits = AttachmentLimits {
    max_inline_image_bytes: 512 * 1024,
    max_inline_image_edge: 1280,
    // Browser file sizes and JSON offsets must remain exact JavaScript integers.
    max_file_bytes: (1_u64 << 53) - 1,
    max_retained_bytes: 256 * 1024 * 1024,
    max_retained_files: 256,
};
// RFC 6838 section 4.2 defines each type/subtype name as 1–127 ASCII bytes.
fn valid_media_type(value: &str) -> bool {
    let valid_name = |name: &str| {
        let bytes = name.as_bytes();
        (1..=127).contains(&bytes.len())
            && bytes[0].is_ascii_alphanumeric()
            && bytes.iter().all(|byte| byte.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(byte))
    };
    value.split_once('/').is_some_and(|(kind, subtype)| valid_name(kind) && valid_name(subtype))
}

impl AttachmentDescriptor {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.name.trim().is_empty()
            || self.name.chars().count() > ATTACHMENT_NAME_CHARS
            || self.name.chars().any(char::is_control)
        {
            return Err("invalid_attachments");
        }
        self.validate_byte_descriptor()
    }

    pub(crate) fn validate_byte_descriptor(&self) -> Result<(), &'static str> {
        if self.id.is_nil()
            || self.name.is_empty()
            || self.size > ATTACHMENT_LIMITS.max_file_bytes
            || !valid_media_type(&self.media_type)
            || self.sha256.len() != 64
            || !self.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("invalid_attachments");
        }
        Ok(())
    }
}
pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Default)]
pub struct AttachmentHash(Sha256);
impl AttachmentHash {
    pub fn update(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }
    pub fn finish(self) -> String {
        format!("{:x}", self.0.finalize())
    }
}

/// Recognize raster signatures for image previews.
pub fn sniff_media_type(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn byte_preparation_keeps_digest_complete_and_only_sniffs_raster_signatures() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(sniff_media_type(b"<svg>"), "application/octet-stream");
        assert_eq!(sniff_media_type(b"RIFFabcdWEBPcontent"), "image/webp");
        let file = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "file.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: sha256_hex(b"abc"),
        };
        assert!(file.validate().is_ok());
        for mime in ["image/x-piik-test", "application/Vnd.Example+json"] {
            assert!(AttachmentDescriptor { media_type: mime.into(), ..file.clone() }.validate().is_ok());
        }
        for mime in ["image", "/png", "image/", "image/*", "image/png\n", &format!("text/{}", "x".repeat(128))] {
            assert_eq!(AttachmentDescriptor { media_type: mime.into(), ..file.clone() }.validate(), Err("invalid_attachments"));
        }
        assert_eq!(
            AttachmentDescriptor {
                sha256: "abc".into(),
                ..file.clone()
            }
            .validate(),
            Err("invalid_attachments")
        );
        assert_eq!(
            AttachmentDescriptor {
                size: ATTACHMENT_LIMITS.max_file_bytes + 1,
                ..file
            }
            .validate(),
            Err("invalid_attachments")
        );
    }
}
