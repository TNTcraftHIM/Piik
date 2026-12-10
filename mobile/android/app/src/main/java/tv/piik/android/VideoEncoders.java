package tv.piik.android;

import android.media.MediaCodecInfo;
import android.media.MediaCodecInfo.CodecCapabilities;
import android.media.MediaCodecInfo.CodecProfileLevel;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;

/** Platform codec metadata; querying it creates neither a codec nor a capture request. */
public final class VideoEncoders {
  private VideoEncoders() {}

  public static final class Selection {
    public final String name;
    public final int profile;
    public final int level;

    Selection(String name, int profile, int level) {
      this.name = name;
      this.profile = profile;
      this.level = level;
    }
  }

  public static Selection surfaceEncoder(String mime, int width, int height, int fps, int bitrate,
      String execution) {
    MediaFormat format = new MediaFormat();
    format.setString(MediaFormat.KEY_MIME, mime);
    format.setInteger(MediaFormat.KEY_COLOR_FORMAT,
        MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
    if (width > 0) {
      format.setInteger(MediaFormat.KEY_WIDTH, width);
      format.setInteger(MediaFormat.KEY_HEIGHT, height);
      format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
      format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
    }
    MediaCodecList codecs = new MediaCodecList(MediaCodecList.REGULAR_CODECS);
    boolean auto = execution.equals("auto");
    boolean avc = mime.equals(MediaFormat.MIMETYPE_VIDEO_AVC);
    boolean vp8 = mime.equals(MediaFormat.MIMETYPE_VIDEO_VP8);
    if (auto && vp8) {
      String name = codecs.findEncoderForFormat(format);
      return name == null ? null : new Selection(name, 0, 0);
    }
    boolean requireHardware = execution.equals("hardware") || (auto && !avc);
    for (MediaCodecInfo codec : codecs.getCodecInfos()) {
      if (!codec.isEncoder()) continue;
      if (requireHardware) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
            || !codec.isHardwareAccelerated() || codec.isSoftwareOnly()) continue;
      } else if (!auto && !codec.isSoftwareOnly()) {
        continue;
      }
      for (String type : codec.getSupportedTypes()) {
        if (!type.equalsIgnoreCase(mime)) continue;
        MediaCodecInfo.CodecCapabilities capabilities = codec.getCapabilitiesForType(type);
        boolean surface = false;
        for (int color : capabilities.colorFormats) {
          if (color == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface) { surface = true; break; }
        }
        if (!surface || !capabilities.isFormatSupported(format)) continue;
        if (!avc) return new Selection(codec.getName(), 0, 0);
        for (int profile : new int[] {CodecProfileLevel.AVCProfileConstrainedBaseline,
            CodecProfileLevel.AVCProfileBaseline}) {
          int level = avcLevel(capabilities, profile, format);
          if (level != 0) return new Selection(codec.getName(), profile, level);
        }
      }
    }
    return null;
  }

  private static int avcLevel(CodecCapabilities capabilities, int profile, MediaFormat format) {
    int maxLevel = 0;
    for (CodecProfileLevel supported : capabilities.profileLevels) {
      if (supported.profile == profile) maxLevel = Math.max(maxLevel, supported.level);
    }
    // AVC level constants are successive bits. Check each level's own limits because
    // isFormatSupported on the codec checks the profile's highest supported level.
    for (int level = CodecProfileLevel.AVCLevel1; level > 0 && level <= maxLevel; level <<= 1) {
      CodecCapabilities limits = CodecCapabilities.createFromProfileLevel(
          MediaFormat.MIMETYPE_VIDEO_AVC, profile, level);
      if (limits != null && limits.isFormatSupported(format)) return level;
    }
    return 0;
  }
}
