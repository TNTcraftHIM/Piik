use super::RtpCodec;
use anyhow::{anyhow, ensure, Context, Result};
use cros_codecs::codec::h265::parser::{Nalu, NaluType, Parser};
use std::io::Cursor;

// Local MFT samples contain Annex B NAL units. Only the parameter sets referenced
// by a complete IDR describe the representation the receiver will actually see.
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
                ensure!(ty.is_idr(), "HEVC access unit is not an IDR");
                let slice = parser.parse_slice_header(nal).map_err(|e| anyhow!(e))?;
                ensure!(
                    slice.header.first_slice_segment_in_pic_flag == picture.is_none(),
                    "incomplete or multiple HEVC pictures"
                );
                let id = slice.header.pic_parameter_set_id;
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
    let ptl = str0m::format::FormatParams::parse_line(&format!(
        "profile-id={profile};tier-flag={tier};level-id={level}"
    )).h265_profile_tier_level?;
    (ptl.profile_id() == 1 && ptl.tier_flag() == 0).then_some(ptl.level_id())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        for fmtp in ["profile-id=bad", "profile-id", "profile-id=2", "tier-flag=1",
            "tier-flag=bad", "level-id=", "level-id=94", "level-id=93=120"] {
            assert_eq!(level(fmtp), None, "{fmtp}");
        }
    }
}
