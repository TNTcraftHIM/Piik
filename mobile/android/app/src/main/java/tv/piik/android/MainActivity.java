package tv.piik.android;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.widget.*;

// Both requests use the existing visible-App permission queue; each retains
// its own capture resource and cancellation lifetime.
interface CaptureRequest extends AutoCloseable {
  String pickerId();
  boolean isClosed();
  boolean needsAudioPermission();
  void audioPermission(boolean granted);
  void presented(MainActivity activity);
  void close();
}

public final class MainActivity extends Activity {
  static MainActivity current;
  boolean visible;
  static final int PROJECTION = 14, SOURCE_AUDIO = 15;
  private static final class PendingCapture {
    final AppRuntimeService service = AppRuntimeService.instance;
    CaptureRequest capture;
    boolean projectionRequest, audioRequest;
  }
  private PendingCapture pending;
  boolean mediaEntry() {
    Uri uri = getIntent().getData();
    return uri != null && "piik".equals(uri.getScheme()) && "media".equals(uri.getAuthority())
        && uri.getQuery() == null && uri.getFragment() == null && uri.getPathSegments().size() == 1;
  }
  boolean wakeEntry() {
    return getIntent().getData() != null && "piik://app".equals(getIntent().getData().toString());
  }

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    if (!wakeEntry() && !mediaEntry()) {
      finish();
      return;
    }
    if (mediaEntry()) {
      pending = (PendingCapture) getLastNonConfigurationInstance();
      if (pending == null) {
        // A restored page without its live binding must not consume another request.
        if (state != null) { finish(); return; }
        pending = new PendingCapture();
      }
      if (pending.capture != null) {
        pending.capture.presented(this);
        if (pending.capture.isClosed()) { captureClosed(pending.capture); return; }
      }
    }
    TextView waiting = new TextView(this);
    waiting.setPadding(24, 48, 24, 24);
    waiting.setText(R.string.preparing);
    setContentView(WindowContent.wrap(waiting));
  }

  @Override
  public Object onRetainNonConfigurationInstance() {
    PendingCapture retained = pending;
    pending = null;
    return retained;
  }

  @Override
  protected void onStart() {
    super.onStart();
    if (isFinishing()) return;
    current = this;
    visible = true;
    // Both media pickers belong to the Service that received the Browser request.
    if (mediaEntry()) {
      captureAvailable();
      return;
    }
    // Only the wake entry may start the service.
    startForegroundService(new Intent(this, AppRuntimeService.class));
  }

  @Override
  protected void onStop() {
    visible = false;
    super.onStop();
  }

  void runtimeAvailable(AppRuntimeService service) {
    if (current != this || !visible || isFinishing()) return;
    if (mediaEntry() && (pending == null || pending.service != service)) { finish(); return; }
    if (service.failure != null) {
      showRuntimeFailure(service);
      return;
    }
    if (service.runtime == null) return;
    if (mediaEntry()) { captureAvailable(); return; }
    // The wake helper returns to its caller once the existing runtime is ready.
    finish();
  }

  @Override
  public void onRequestPermissionsResult(int request, String[] names, int[] results) {
    super.onRequestPermissionsResult(request, names, results);
    if (request == SOURCE_AUDIO && pending != null && pending.audioRequest) {
      pending.audioRequest = false;
      if (pending.capture != null) {
        captureStage("audio_permission_result code=" + (results.length == 0 ? "none" : results[0]));
        pending.capture.audioPermission(results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED);
        captureAvailable();
      }
    }
  }

  private void captureStage(String stage) {
    CapturePlatform.nativeProjectionEvent(pending.capture.pickerId(), stage);
  }

  void captureAvailable() {
    if (!visible || !mediaEntry() || isFinishing() || pending == null) return;
    AppRuntimeService service = AppRuntimeService.instance;
    if (service == null || service != pending.service) { finish(); return; }
    if (pending.capture == null) {
      String captureId = getIntent().getData().getLastPathSegment();
      for (CaptureRequest candidate : service.captureRequests) {
        if (captureId.equals(candidate.pickerId()) && service.captureRequests.remove(candidate)) { pending.capture = candidate; break; }
      }
      if (pending.capture == null) { finish(); return; }
      captureStage("activity_claimed");
      pending.capture.presented(this);
    }
    CaptureRequest capture = pending.capture;
    if (capture.isClosed()) { captureClosed(capture); return; }
    if (pending.projectionRequest || pending.audioRequest) return;
    if (capture.needsAudioPermission()) {
      pending.audioRequest = true;
      requestPermissions(new String[] {android.Manifest.permission.RECORD_AUDIO}, SOURCE_AUDIO);
      captureStage("audio_permission_requested");
      return;
    }
    if (capture instanceof MicrophonePlatform microphone) {
      pending.capture = null;
      microphone.grant();
      finish();
      return;
    }
    try {
      startActivityForResult(getSystemService(android.media.projection.MediaProjectionManager.class).createScreenCaptureIntent(), PROJECTION);
      pending.projectionRequest = true;
      captureStage("chooser_launched");
    } catch (ActivityNotFoundException ignored) {
      captureStage("chooser_unavailable");
      pending.capture = null;
      capture.close();
      finish();
    }
  }
  void captureClosed(CaptureRequest owner) {
    if (pending == null || pending.capture != owner) return;
    if (pending.projectionRequest) finishActivity(PROJECTION);
    pending.capture = null;
    finish();
  }
  @Override protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request != PROJECTION || pending == null || !pending.projectionRequest) return;
    pending.projectionRequest = false;
    CapturePlatform owner = (CapturePlatform) pending.capture;
    if (owner != null) CapturePlatform.nativeProjectionEvent(owner.pickerId(), "chooser_result code=" + result);
    pending.capture = null;
    if (owner != null) owner.grant(result, data);
    finish();
  }

  @Override
  protected void onDestroy() {
    if (current == this) current = null;
    if (pending != null && pending.capture != null) pending.capture.close();
    super.onDestroy();
  }

  void showRuntimeFailure(AppRuntimeService service) {
    LinearLayout failure = new LinearLayout(this);
    failure.setOrientation(LinearLayout.VERTICAL);
    failure.setPadding(24, 48, 24, 24);
    TextView message = new TextView(this);
    message.setText(R.string.runtime_failed);
    failure.addView(message);
    Button restart = new Button(this);
    restart.setText(R.string.restart_piik);
    restart.setOnClickListener(
        ignored -> {
          if (AppRuntimeService.instance == service) service.stopSelf();
          finish();
          startActivity(new Intent(this, WebViewActivity.class));
        });
    failure.addView(restart);
    setContentView(WindowContent.wrap(failure));
  }
}
