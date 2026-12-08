package tv.piik.android;

import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;

/** Platform codec metadata; querying it creates neither a codec nor a capture request. */
public final class VideoEncoders {
  private VideoEncoders() {}

  public static String surfaceEncoder(String mime, int width, int height, int fps, int bitrate,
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
    if (execution.equals("auto")) return codecs.findEncoderForFormat(format);
    boolean hardware = execution.equals("hardware");
    for (MediaCodecInfo codec : codecs.getCodecInfos()) {
      if (!codec.isEncoder() || !(hardware ? codec.isHardwareAccelerated() : codec.isSoftwareOnly())) continue;
      for (String type : codec.getSupportedTypes()) {
        if (!type.equalsIgnoreCase(mime)) continue;
        MediaCodecInfo.CodecCapabilities capabilities = codec.getCapabilitiesForType(type);
        boolean surface = false;
        for (int color : capabilities.colorFormats) {
          if (color == MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface) { surface = true; break; }
        }
        if (surface && capabilities.isFormatSupported(format)) return codec.getName();
      }
    }
    return null;
  }
}
