package tv.piik.android;

import android.app.Activity;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.SurfaceTexture;
import android.hardware.display.*;
import android.media.*;
import android.media.projection.*;
import android.os.*;
import android.util.DisplayMetrics;
import android.view.*;

/** OS permission and callback facts for one Rust-owned Capture. No codec or media queue. */
public final class CapturePlatform implements CaptureRequest {
  private final Context context;
  private final SurfaceTexture texture = new SurfaceTexture(false);
  private final Surface surface = new Surface(texture);
  private MediaProjection projection;
  private VirtualDisplay display;
  private boolean closed, frame, audioRequested, audioDenied, foreground;
  private int width, height, density;
  private boolean sizeChanged, rateChanged;
  private String error;
  private AudioRecord audio;
  private AppRuntimeService service;
  private java.lang.ref.WeakReference<MainActivity> permissionActivity;
  private final DisplayManager.DisplayListener resize = new DisplayManager.DisplayListener() {
    public void onDisplayAdded(int id) {}
    public void onDisplayRemoved(int id) {}
    public void onDisplayChanged(int id) { screenSize(); }
  };

  private final String captureId;
  public String pickerId() { return captureId; }
  static native void nativeProjectionEvent(String capture, String event);
  private void projectionEvent(String event) { nativeProjectionEvent(captureId, event); }

  public CapturePlatform(Context context, String captureId, boolean audioRequested) {
    this.captureId = captureId;
    this.context = context.getApplicationContext();
    this.audioRequested = audioRequested;
    if (Build.VERSION.SDK_INT >= 34) screenSize();
    texture.setOnFrameAvailableListener(ignored -> {
      synchronized (this) { if (!closed) { frame = true; notifyAll(); } }
    }, AppRuntimeService.main);
    // JNI returns the lease only after this exact picker is available to claim.
    service = AppRuntimeService.instance;
    if (service == null) { dispose(); throw new IllegalStateException("App runtime stopped"); }
    service.captureRequests.add(this);
    projectionEvent("queued");
  }
  public SurfaceTexture texture() { return texture; }
  public synchronized boolean isClosed() { return closed; }
  public synchronized boolean needsAudioPermission() {
    return audioRequested && !audioDenied && context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED;
  }
  public synchronized void audioPermission(boolean granted) { if (!granted) audioDenied = true; notifyAll(); }
  public synchronized void presented(MainActivity activity) { permissionActivity = new java.lang.ref.WeakReference<>(activity); }
  void grant(int result, Intent data) {
    synchronized (this) { permissionActivity = null; }
    if (result != Activity.RESULT_OK || data == null) {
      projectionEvent("consent not granted");
      close();
      return;
    }
    synchronized (this) {
      if (closed) return;
      try {
        if (service == null || AppRuntimeService.instance != service) throw new IllegalStateException("App runtime stopped");
        service.projections++;
        foreground = true;
        service.foreground();
        projectionEvent("foreground service promoted");
        projection = context.getSystemService(MediaProjectionManager.class).getMediaProjection(result, data);
        projection.registerCallback(new MediaProjection.Callback() {
          @Override public void onStop() {
            synchronized (CapturePlatform.this) {
              if (!closed) projectionEvent("stopped by platform");
              close();
            }
          }
          @Override public void onCapturedContentResize(int w, int h) { size(w, h); }
        }, AppRuntimeService.main);
        projectionEvent("consent granted");
        notifyAll();
      } catch (RuntimeException failure) { fail(failure.toString()); }
    }
  }
  private void screenSize() {
    DisplayMetrics metrics = new DisplayMetrics();
    context.getSystemService(WindowManager.class).getDefaultDisplay().getRealMetrics(metrics);
    synchronized (this) { density = metrics.densityDpi; }
    size(metrics.widthPixels, metrics.heightPixels);
  }
  private synchronized void size(int w, int h) {
    if (closed || w <= 0 || h <= 0 || (width == w && height == h)) return;
    android.util.Log.i("PiikCapture", "size=" + w + "x" + h);
    sizeChanged = true;
    notifyAll();
    width = w; height = h;
    texture.setDefaultBufferSize(w, h);
    if (display != null) display.resize(w, h, density);
  }
  /** Called once on the source worker; the native stop handle wakes this wait. */
  public synchronized void start() throws InterruptedException {
    while (!closed && projection == null) wait();
    check();
    if (closed) return;
    if (Build.VERSION.SDK_INT < 34) {
      context.getSystemService(DisplayManager.class).registerDisplayListener(resize, AppRuntimeService.main);
      screenSize();
    }
    display = projection.createVirtualDisplay("Piik", width, height, density,
        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, AppRuntimeService.main);
    if (display == null) throw new IllegalStateException("VirtualDisplay unavailable");
    projectionEvent("virtual display started");
  }
  public synchronized void rateChanged() {
    rateChanged = true;
    notifyAll();
  }
  /** Positive: latch one coalesced update. Zero: stopped. -1: recheck the
   * current texture. -2: invalidate it before consuming any new frame. */
  public synchronized long nextFrame(long waitNanos) throws InterruptedException {
    // Rust owns the absolute deadline. A spurious or audio wake only
    // asks it to recheck the remaining time, never to latch another image.
    if (!closed && !frame && !sizeChanged && !rateChanged && waitNanos != 0) {
      if (waitNanos < 0) wait();
      else wait(waitNanos / 1_000_000L, (int) (waitNanos % 1_000_000L));
    }
    check();
    if (closed) return 0;
    rateChanged = false;
    if (sizeChanged) {
      sizeChanged = false;
      return -2;
    }
    if (!frame) return -1;
    frame = false;
    return ((long) width << 32) | (height & 0xffffffffL);
  }
  /** AudioRecord is constructed here because PlaybackCaptureConfiguration is Java-only.
   * Rust owns reads, timestamps, PCM framing and the audio worker lifetime. */
  public synchronized AudioRecord audio() throws InterruptedException {
    // MainActivity settles the audio prompt before opening the projection chooser.
    // Permission lost during the chooser has no further callback to wake this worker.
    while (!closed && !audioDenied && projection == null) wait();
    check();
    if (closed) throw new IllegalStateException("capture stopped");
    if (audioDenied || needsAudioPermission()) throw new IllegalStateException("audio_authorization_cancelled");
    AudioFormat format = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
        .setSampleRate(48000).setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build();
    AudioPlaybackCaptureConfiguration capture = new AudioPlaybackCaptureConfiguration.Builder(projection)
        .addMatchingUsage(AudioAttributes.USAGE_MEDIA).addMatchingUsage(AudioAttributes.USAGE_GAME)
        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
        .excludeUid(android.os.Process.myUid()).build();
    int buffer = Math.max(960 * 2 * 4 * 2, AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_FLOAT));
    audio = new AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(buffer)
        .setAudioPlaybackCaptureConfig(capture).build();
    audio.startRecording();
    if (audio.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
      throw new IllegalStateException("Playback capture did not start");
    }
    return audio;
  }
  public synchronized void stopAudio() {
    audioDenied = true; notifyAll();
    if (audio != null && audio.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) audio.stop();
  }
  public synchronized void releaseAudio() {
    AudioRecord released = audio;
    try {
      retire(this::stopAudio, () -> { if (released != null) released.release(); });
    } finally { audio = null; }
  }
  private synchronized void check() { if (error != null) throw new IllegalStateException(error); }
  private synchronized void fail(String message) { error = message; close(); }
  @Override public synchronized void close() {
    if (closed) return;
    closed = true; notifyAll();
    VirtualDisplay oldDisplay = display;
    MediaProjection oldProjection = projection;
    display = null;
    projection = null;
    retire(this::stopAudio,
        () -> context.getSystemService(DisplayManager.class).unregisterDisplayListener(resize),
        () -> { if (oldDisplay != null) oldDisplay.release(); },
        () -> { if (oldProjection != null) oldProjection.stop(); },
        () -> AppRuntimeService.main.post(this::captureClosed));
  }
  private void captureClosed() {
    if (service != null) {
      service.captureRequests.remove(this);
      if (foreground) {
        service.projections--; foreground = false;
        if (AppRuntimeService.instance == service) service.foreground();
      }
      service = null;
    }
    MainActivity activity = permissionActivity == null ? null : permissionActivity.get();
    permissionActivity = null;
    if (activity != null) activity.captureClosed(this);
  }
  private static void retire(Runnable... steps) {
    RuntimeException first = null;
    for (Runnable step : steps) {
      try { step.run(); }
      catch (RuntimeException failure) { if (first == null) first = failure; }
    }
    if (first != null) throw first;
  }
  /** Only after the native SurfaceTexture reader has detached and joined. */
  public synchronized void dispose() { retire(this::close, surface::release, texture::release); }
}
