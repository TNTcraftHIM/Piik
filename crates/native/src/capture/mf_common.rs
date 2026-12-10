use super::{Settings, VideoCodec};
use anyhow::Result;
use windows::Win32::{
    Media::MediaFoundation::*,
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED},
};
pub(super) struct Com;
impl Com {
    pub(super) fn start() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            if let Err(error) = MFStartup(MF_VERSION, MFSTARTUP_FULL) {
                CoUninitialize();
                return Err(error.into());
            }
        }
        Ok(Self)
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            CoUninitialize();
        }
    }
}

pub(super) fn encoder_name(activation: &IMFActivate) -> Option<String> {
    unsafe {
        let length = activation
            .GetStringLength(&MFT_FRIENDLY_NAME_Attribute)
            .ok()?;
        let mut name = vec![0; length as usize + 1];
        activation
            .GetString(&MFT_FRIENDLY_NAME_Attribute, &mut name, None)
            .ok()?;
        let name = String::from_utf16_lossy(&name[..length as usize]);
        (!name.trim().is_empty()).then_some(name)
    }
}

pub(super) fn media_type(
    subtype: &windows::core::GUID,
    settings: Settings,
) -> Result<IMFMediaType> {
    unsafe {
        let media = MFCreateMediaType()?;
        media.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media.SetGUID(&MF_MT_SUBTYPE, subtype)?;
        media.SetUINT64(
            &MF_MT_FRAME_SIZE,
            ((settings.width as u64) << 32) | settings.height as u64,
        )?;
        media.SetUINT64(&MF_MT_FRAME_RATE, ((settings.fps as u64) << 32) | 1)?;
        media.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1)?;
        media.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        let hd = settings.width >= 1280 || settings.height >= 720;
        media.SetUINT32(
            &MF_MT_VIDEO_PRIMARIES,
            if hd {
                MFVideoPrimaries_BT709.0
            } else {
                MFVideoPrimaries_SMPTE170M.0
            } as u32,
        )?;
        media.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
        media.SetUINT32(
            &MF_MT_YUV_MATRIX,
            if hd {
                MFVideoTransferMatrix_BT709.0
            } else {
                MFVideoTransferMatrix_BT601.0
            } as u32,
        )?;
        media.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
        Ok(media)
    }
}

pub(super) fn h264_output(settings: Settings) -> Result<IMFMediaType> {
    unsafe {
        let output = media_type(&MFVideoFormat_H264, settings)?;
        output.SetUINT32(&MF_MT_AVG_BITRATE, settings.bitrate)?;
        output.SetUINT32(
            &MF_MT_MPEG2_PROFILE,
            eAVEncH264VProfile_ConstrainedBase.0 as u32,
        )?;
        Ok(output)
    }
}

pub(super) fn encoder_output(settings:Settings, codec:VideoCodec)->Result<IMFMediaType> {
    if let VideoCodec::Hevc { main_tier_ceiling } = codec {
        super::hevc_level(settings, main_tier_ceiling)
            .ok_or_else(|| anyhow::anyhow!("HEVC encoder settings exceed the negotiated Main tier"))?;
        unsafe {
            let output = media_type(&MFVideoFormat_HEVC, settings)?;
            output.SetUINT32(&MF_MT_AVG_BITRATE, settings.bitrate)?;
            output.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH265VProfile_Main_420_8.0 as u32)?;
            output.SetUINT32(&MF_MT_MPEG2_LEVEL, u32::from(main_tier_ceiling))?;
            return Ok(output);
        }
    }
    if codec != VideoCodec::Av1 { return h264_output(settings); }
    unsafe {
        let output = media_type(&MFVideoFormat_AV1, settings)?;
        output.SetUINT32(&MF_MT_AVG_BITRATE, settings.bitrate)?;
        output.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncAV1VProfile_Main_420_8.0 as u32)?;
        Ok(output)
    }
}
pub(super) fn verify_h264_bitrate(api: &ICodecAPI, target: u32) -> Result<()> {
    let value = unsafe { api.GetValue(&CODECAPI_AVEncCommonMeanBitRate)? };
    let actual = u32::try_from(&value)?;
    anyhow::ensure!(
        actual == target,
        "H264 codec bitrate {actual} differs from target {target}"
    );
    Ok(())
}

fn validate_output(required: IMFMediaType, actual: &IMFMediaType) -> Result<()> {
    unsafe {
        // The media type describes an approximate average. CodecAPI owns the live target.
        anyhow::ensure!(
            actual.GetUINT32(&MF_MT_AVG_BITRATE)? > 0,
            "zero encoder average bitrate"
        );
        required.DeleteItem(&MF_MT_AVG_BITRATE)?;
        anyhow::ensure!(
            required
                .Compare(actual, MF_ATTRIBUTES_MATCH_OUR_ITEMS)?
                .as_bool(),
            "encoder output type differs from configured format"
        );
    }
    Ok(())
}

pub(super) fn renegotiate_output(
    transform: &IMFTransform,
    settings: Settings,
    codec: VideoCodec,
) -> Result<MFT_OUTPUT_STREAM_INFO> {
    let required = encoder_output(settings, codec)?;
    unsafe {
        let mut index = 0;
        loop {
            let offered = transform.GetOutputAvailableType(0, index)?;
            index += 1;
            if offered.GetGUID(&MF_MT_SUBTYPE)? != required.GetGUID(&MF_MT_SUBTYPE)? {
                continue;
            }
            required.CopyAllItems(&offered)?;
            match transform.SetOutputType(0, &offered, 0) {
                Err(e) if e.code() == MF_E_INVALIDMEDIATYPE => continue,
                result => result?,
            }
            let actual = transform.GetOutputCurrentType(0)?;
            validate_output(required, &actual)?;
            return Ok(transform.GetOutputStreamInfo(0)?);
        }
    }
}

pub(super) fn normalize_level_1b(bytes: &mut [u8]) {
    // Some MFTs use level_idc 9 for Baseline Level 1b. RFC 6184 requires
    // constraint_set3_flag and level_idc 11; MF decoding otherwise yields no frames.
    for index in 0..bytes.len().saturating_sub(6) {
        let prefix = &mut bytes[index..index + 7];
        if prefix[..3] == [0, 0, 1] && prefix[3] & 0x1f == 7 && prefix[4] == 0x42 && prefix[6] == 9
        {
            prefix[5] |= 0x10;
            prefix[6] = 11;
        }
    }
}

/// A hardware initialization failure or an unexpected MFT encode-operation failure.
/// The process owner handles device removal before considering software retry.
#[derive(Debug)]
pub(super) struct HardwareEncoderFailed;
impl std::fmt::Display for HardwareEncoderFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("hardware video encode operation failed")
    }
}
impl std::error::Error for HardwareEncoderFailed {}
pub(super) fn encode_failure(error: windows::core::Error) -> anyhow::Error {
    if error.code() == windows::Win32::Foundation::E_FAIL {
        anyhow::Error::from(error).context(HardwareEncoderFailed)
    } else {
        error.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::{E_FAIL, E_INVALIDARG},
        Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED,
    };

    #[test]
    fn negotiated_h264_average_may_differ_from_target() -> Result<()> {
        let _com = Com::start()?;
        let settings = Settings {
            width: 960,
            height: 540,
            fps: 60,
            bitrate: 5_000_000,
            degradation_preference: super::super::DegradationPreference::Balanced,
        };
        let actual = h264_output(Settings {
            bitrate: 6_000_000,
            ..settings
        })?;
        validate_output(h264_output(settings)?, &actual)?;
        assert!(validate_output(
            h264_output(Settings {
                width: 480,
                ..settings
            })?,
            &actual
        )
        .is_err());
        unsafe {
            actual.SetUINT32(&MF_MT_AVG_BITRATE, 0)?;
            assert!(validate_output(h264_output(settings)?, &actual).is_err());
            actual.DeleteItem(&MF_MT_AVG_BITRATE)?;
            assert!(validate_output(h264_output(settings)?, &actual).is_err());
        }
        assert_eq!(
            unsafe { actual.GetUINT32(&MF_MT_VIDEO_PRIMARIES)? },
            MFVideoPrimaries_SMPTE170M.0 as u32
        );
        assert_eq!(
            unsafe { actual.GetUINT32(&MF_MT_YUV_MATRIX)? },
            MFVideoTransferMatrix_BT601.0 as u32
        );
        let hd = h264_output(Settings {
            width: 1280,
            height: 720,
            ..settings
        })?;
        assert_eq!(
            unsafe { hd.GetUINT32(&MF_MT_VIDEO_PRIMARIES)? },
            MFVideoPrimaries_BT709.0 as u32
        );
        assert_eq!(
            unsafe { hd.GetUINT32(&MF_MT_TRANSFER_FUNCTION)? },
            MFVideoTransFunc_709.0 as u32
        );
        assert_eq!(
            unsafe { hd.GetUINT32(&MF_MT_YUV_MATRIX)? },
            MFVideoTransferMatrix_BT709.0 as u32
        );
        Ok(())
    }

    #[test]
    fn only_unexpected_encode_failure_gets_the_replacement_marker() {
        let error = encode_failure(windows::core::Error::from_hresult(E_FAIL));
        assert!(error.is::<HardwareEncoderFailed>());
        assert_eq!(
            error.downcast_ref::<windows::core::Error>().unwrap().code(),
            E_FAIL
        );
        for code in [
            E_INVALIDARG,
            DXGI_ERROR_DEVICE_REMOVED,
            MF_E_NOTACCEPTING,
            MF_E_TRANSFORM_NEED_MORE_INPUT,
            MF_E_TRANSFORM_STREAM_CHANGE,
        ] {
            let error = encode_failure(windows::core::Error::from_hresult(code));
            assert!(!error.is::<HardwareEncoderFailed>());
            assert_eq!(
                error.downcast_ref::<windows::core::Error>().unwrap().code(),
                code
            );
        }
    }
}
