use super::RtpCodec;
use anyhow::{anyhow, ensure, Context, Result};
use cros_codecs::codec::h265::parser::{Nalu, NaluType, Parser};
use std::io::Cursor;

// H.265 7.3.6.1. Read only the picture boundary and active PPS for routing.
// A valid high-resolution IDR can exceed the decoder parser's entry-point table.
pub(super) fn idr_slice(nal: &Nalu<'_>) -> Result<(bool, u8)> {
    use h264_reader::rbsp::{BitRead, BitReader, ByteReader};
    use std::num::NonZeroUsize;

    ensure!(nal.header.type_.is_idr(), "HEVC access unit is not an IDR");
    let mut bits = BitReader::new(ByteReader::skipping_bytes(
        nal.as_ref(),
        NonZeroUsize::new(2).unwrap(),
    ));
    let first = bits
        .read_bit("first_slice_segment_in_pic_flag")
        .ok()
        .context("missing HEVC slice flag")?;
    bits.skip(1, "no_output_of_prior_pics_flag")
        .ok()
        .context("missing HEVC output flag")?;
    let id = bits
        .read_ue("slice_pic_parameter_set_id")
        .ok()
        .filter(|&id| id <= 63)
        .context("invalid HEVC PPS id")?;
    ensure!(
        bits.has_more_rbsp_data("slice header").unwrap_or(false),
        "incomplete HEVC slice"
    );
    Ok((first, id as u8))
}

// Only the parameter sets referenced by the IDR describe the format of this Annex B picture.
pub(super) fn independent_format(bytes: &[u8]) -> Result<RtpCodec> {
    Ok(independent_picture(bytes)?.0)
}

pub(super) fn independent_picture(bytes: &[u8]) -> Result<(RtpCodec, Option<(u32, u32)>)> {
    let mut cursor = Cursor::new(bytes);
    let mut parser = Parser::default();
    let mut picture = None;
    while cursor.position() < bytes.len() as u64 {
        let nal = Nalu::next(&mut cursor).map_err(|e| anyhow!(e))?;
        cursor.set_position(cursor.position() + nal.size as u64);
        ensure!(
            nal.header.nuh_layer_id == 0 && nal.header.nuh_temporal_id_plus1 == 1,
            "unexpected HEVC layer"
        );
        match nal.header.type_ {
            NaluType::VpsNut | NaluType::SpsNut | NaluType::PpsNut => {
                ensure!(picture.is_none(), "HEVC parameter sets follow the IDR");
                match nal.header.type_ {
                    NaluType::VpsNut => {
                        parser.parse_vps(&nal).map_err(|e| anyhow!(e))?;
                    }
                    NaluType::SpsNut => {
                        parser.parse_sps(&nal).map_err(|e| anyhow!(e))?;
                    }
                    _ => {
                        parser.parse_pps(&nal).map_err(|e| anyhow!(e))?;
                    }
                }
            }
            ty if (ty as u8) < 32 => {
                let (first, id) = idr_slice(&nal)?;
                ensure!(first == picture.is_none(), "incomplete or multiple HEVC pictures");
                let pps = parser.get_pps(id).context("missing HEVC PPS")?;
                let sps = parser
                    .get_sps(pps.seq_parameter_set_id)
                    .context("missing HEVC SPS")?;
                let vps = parser
                    .get_vps(sps.video_parameter_set_id)
                    .context("missing HEVC VPS")?;
                ensure!(
                    sps.chroma_format_idc == 1
                        && sps.bit_depth_luma_minus8 == 0
                        && sps.bit_depth_chroma_minus8 == 0,
                    "unsupported HEVC pixel format"
                );
                let identity = |p: &cros_codecs::codec::h265::parser::ProfileTierLevel| {
                    (
                        p.general_profile_space,
                        p.general_profile_idc,
                        p.general_tier_flag as u8,
                        p.general_level_idc as u8,
                    )
                };
                let ptl = identity(&sps.profile_tier_level);
                let vps_ptl = identity(&vps.profile_tier_level);
                // VPS may describe a larger envelope than the SPS active for this picture.
                ensure!(
                    (vps_ptl.0, vps_ptl.1, vps_ptl.2) == (ptl.0, ptl.1, ptl.2),
                    "inconsistent HEVC VPS/SPS profile or tier"
                );
                // The supported 4:2:0 conformance window uses two luma samples per unit.
                let visible = |coded: u16, start: u32, end: u32| {
                    let crop = start.checked_add(end)?.checked_mul(2)?;
                    u32::from(coded).checked_sub(crop).filter(|size| *size > 0)
                };
                let size = visible(sps.width(), sps.conf_win_left_offset, sps.conf_win_right_offset)
                    .zip(visible(sps.height(), sps.conf_win_top_offset, sps.conf_win_bottom_offset));
                ensure!(
                    picture
                        .replace((id, ptl, size))
                        .is_none_or(|old| old == (id, ptl, size)),
                    "inconsistent HEVC IDR slices"
                );
            }
            _ => {}
        }
    }
    let (_, (space, profile, tier, level), size) = picture.context("missing HEVC IDR")?;
    Ok((format(space, profile, tier, level), size))
}

pub(super) fn format(space: u8, profile: u8, tier: u8, level: u8) -> RtpCodec {
    RtpCodec {
        mime_type: "video/H265".into(),
        clock_rate: 90_000,
        sdp_fmtp_line: format!("profile-space={space};profile-id={profile};tier-flag={tier};level-id={level};tx-mode=SRST"),
        ..Default::default()
    }
}

pub(crate) fn main_tier_level(codec: &RtpCodec) -> Option<u8> {
    if !codec.mime_type.eq_ignore_ascii_case("video/H265") {
        return None;
    }
    if codec.clock_rate != 90_000
        || super::fmtp(codec, "profile-space").is_some_and(|v| v != "0")
        || super::fmtp(codec, "tx-mode").is_some_and(|v| !v.eq_ignore_ascii_case("SRST"))
        || super::fmtp(codec, "sprop-max-don-diff").is_some_and(|v| v != "0")
    {
        return None;
    }
    let field = |name: &str, default: u8| {
        let mut values = codec.sdp_fmtp_line.split(';').filter_map(|field| {
            let (key, value) = field.split_once('=').unwrap_or((field, ""));
            key.trim().eq_ignore_ascii_case(name).then_some(value.trim())
        });
        let value = match values.next() {
            Some(value) => value.parse::<u8>().ok()?,
            None => default,
        };
        values.next().is_none().then_some(value)
    };
    let profile = field("profile-id", 1)?;
    let tier = field("tier-flag", 0)?;
    let level = field("level-id", 93)?;
    // str0m falls back to Main 3.1 for an invalid tuple. Check the
    // round-trip so an unsupported level cannot acquire that default.
    if profile != 1 || tier != 0 { return None; }
    let ptl = str0m::format::H265ProfileTierLevel::from((profile, tier, level));
    (ptl.level_id() == level).then_some(level)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idr_prefix_identifies_the_first_slice_and_referenced_pps() -> Result<()> {
        // Both IDR types have a prior-output flag before the unsigned Exp-Golomb PPS id.
        for (bytes, expected) in [
            (&[0x26, 1, 0xac, 0x80][..], (true, 0)),
            (&[0x28, 1, 0x54, 0x80], (false, 1)),
            (&[0x26, 1, 0xc0, 0x81, 0x80], (true, 63)),
        ] {
            let unit = [&[0, 0, 1][..], bytes].concat();
            let nal = Nalu::next(&mut Cursor::new(unit.as_slice())).map_err(|e| anyhow!(e))?;
            assert_eq!(idr_slice(&nal)?, expected);
        }
        Ok(())
    }

    #[test]
    fn idr_prefix_requires_a_slice_and_a_supported_pps_id() -> Result<()> {
        for payload in [&[0xa0][..], &[0xc0, 0x83, 0x80]] {
            let unit = [&[0, 0, 1, 0x26, 1][..], payload].concat();
            let nal = Nalu::next(&mut Cursor::new(unit.as_slice())).map_err(|e| anyhow!(e))?;
            assert!(idr_slice(&nal).is_err());
        }
        Ok(())
    }

    #[test]
    fn optional_hevc_parameters_default_individually() {
        let level = |fmtp: &str| main_tier_level(&RtpCodec {
            sdp_fmtp_line: fmtp.into(),
            ..format(0, 1, 0, 93)
        });
        for fmtp in ["", "profile-id=1", "tier-flag=0", "level-id=93",
            "profile-id=1;tier-flag=0;level-id=93"] {
            assert_eq!(level(fmtp), Some(93), "{fmtp}");
        }
        assert_eq!(level("level-id=120"), Some(120));
        // Match the negotiated format parser for every possible level,
        // including both sides of its 3.1 fallback.
        for id in 0..=u8::MAX {
            let line = format!("profile-id=1;tier-flag=0;level-id={id}");
            let negotiated = str0m::format::FormatParams::parse_line(&line)
                .h265_profile_tier_level.map(|ptl| ptl.level_id());
            assert_eq!(level(&line), negotiated, "{line}");
        }
        for fmtp in ["profile-id=bad", "profile-id", "profile-id=2", "tier-flag=1",
            "tier-flag=bad", "level-id=", "level-id=94", "level-id=93=120",
            "profile-id=1;PROFILE-ID=1", "profile-id=255", "tier-flag=255", "level-id=256"] {
            assert_eq!(level(fmtp), None, "{fmtp}");
        }
    }
}
