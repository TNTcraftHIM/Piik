package tv.piik.android;

import android.Manifest;
import android.app.AppOpsManager;
import android.content.pm.PackageManager;
import android.os.Process;
import android.util.Log;
import java.util.IdentityHashMap;
import java.util.function.BooleanSupplier;

/** Main-thread owner of the package recording observation, separate from native capture leases. */
final class WebRecording {
  private final AppRuntimeService service;
  private final IdentityHashMap<Object, BooleanSupplier> grants = new IdentityHashMap<>();
  private Runnable unwatch;
  boolean active;

  WebRecording(AppRuntimeService service) { this.service = service; }

  // Only called after page and Android microphone grants on API 30+.
  void add(Object page, BooleanSupplier visible) {
    grants.put(page, visible);
    if (unwatch == null) {
      try {
        unwatch = Api30.watch(service, this::refresh);
      } catch (RuntimeException unavailable) {
        Log.w("PiikRuntime", "Recording observation unavailable", unavailable);
        return;
      }
    }
    refresh();
  }

  void remove(Object page) {
    grants.remove(page);
    if (grants.isEmpty()) close();
    else refresh();
  }

  void refresh() {
    if (unwatch == null || service != AppRuntimeService.instance) return;
    boolean recording = false;
    try {
      recording = service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
          && Api30.recording(service);
    } catch (RuntimeException unavailable) {
      Log.w("PiikRuntime", "Recording state unavailable", unavailable);
    }
    if (recording && !active && grants.values().stream().noneMatch(BooleanSupplier::getAsBoolean)) return;
    update(recording);
  }

  private void update(boolean next) {
    if (active == next) return;
    active = next;
    if (service != AppRuntimeService.instance || service.microphones > 0) return;
    try {
      service.foreground();
    } catch (RuntimeException denied) {
      active = false;
      Log.w("PiikRuntime", "Could not update the microphone service type", denied);
    }
  }

  void close() {
    grants.clear();
    Runnable stop = unwatch;
    unwatch = null;
    if (stop != null) {
      try { stop.run(); }
      catch (RuntimeException failure) { Log.w("PiikRuntime", "Could not remove recording observer", failure); }
    }
    update(false);
  }

  @android.annotation.TargetApi(30)
  private static final class Api30 {
    static Runnable watch(AppRuntimeService service, Runnable refresh) {
      AppOpsManager ops = service.getSystemService(AppOpsManager.class);
      AppOpsManager.OnOpActiveChangedListener listener = (op, uid, name, active) -> {
        if (uid == Process.myUid() && service.getPackageName().equals(name)
            && AppOpsManager.OPSTR_RECORD_AUDIO.equals(op)) refresh.run();
      };
      ops.startWatchingActive(new String[]{AppOpsManager.OPSTR_RECORD_AUDIO}, service.getMainExecutor(), listener);
      return () -> ops.stopWatchingActive(listener);
    }

    static boolean recording(AppRuntimeService service) {
      return service.getSystemService(AppOpsManager.class).isOpActive(
          AppOpsManager.OPSTR_RECORD_AUDIO, Process.myUid(), service.getPackageName());
    }
  }
}
