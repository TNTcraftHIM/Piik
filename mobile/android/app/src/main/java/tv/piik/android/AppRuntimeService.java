package tv.piik.android;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;
import java.util.concurrent.*;

// One user-started Service owns the Rust App until stop and join complete.
public final class AppRuntimeService extends Service {
  static volatile AppRuntimeService instance;
  static final Handler main = new Handler(Looper.getMainLooper());
  // One queue also orders the old Service's join before a replacement's start.
  static final ExecutorService work = Executors.newSingleThreadExecutor();
  NativeRuntime runtime;
  CompletableFuture<NativeRuntime> startup;
  record Failure(int title, Throwable cause) {}
  Failure failure;
  final ConcurrentLinkedQueue<CaptureRequest> captureRequests = new ConcurrentLinkedQueue<>();
  int projections, microphones;
  final WebRecording webRecording = new WebRecording(this);

  @Override
  public void onCreate() {
    super.onCreate();
    instance = this;
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent != null && "stop".equals(intent.getAction())) {
      try {
        if (instance == this) {
          // Reject late capture grants before onDestroy joins the native runtime.
          instance = null;
          WebViewActivity window = WebViewActivity.current;
          if (window != null) window.stopFromNotification(runtime);
        }
      } finally {
        stopSelf();
      }
      return START_NOT_STICKY;
    }
    try {
      foreground();
    } catch (RuntimeException error) {
      failure = new Failure(runtime == null ? R.string.runtime_start_failed : R.string.runtime_failed, error);
      notifyActivity();
      stopSelf();
      return START_NOT_STICKY;
    }
    if (runtime != null || failure != null) notifyActivity();
    else if (startup == null) startRuntime();
    return START_NOT_STICKY;
  }

  boolean microphoneEnabled() {
    return microphones > 0 || webRecording.active;
  }

  void foreground() {
    startForeground(
        3,
        notification(),
        (Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0)
            | (projections > 0 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION : 0)
            | (microphoneEnabled() ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0));
  }

  void refreshNotification() {
    getSystemService(NotificationManager.class).notify(3, notification());
  }

  Notification notification() {
    var strings = NativeStrings.of(this);
    NotificationManager notifications = getSystemService(NotificationManager.class);
    notifications.createNotificationChannel(
        new NotificationChannel(
            "piik-runtime",
            strings.getString(R.string.runtime_channel),
            NotificationManager.IMPORTANCE_LOW));
    PendingIntent open =
        PendingIntent.getActivity(
            this,
            20,
            new Intent(this, WebViewActivity.class),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    PendingIntent stop =
        PendingIntent.getService(
            this,
            21,
            new Intent(this, AppRuntimeService.class).setAction("stop"),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    int title =
        failure != null ? failure.title() : runtime != null ? R.string.runtime_title : R.string.preparing;
    int body = failure != null ? R.string.runtime_open_details
        : runtime == null ? R.string.runtime_channel
        : microphoneEnabled() ? R.string.runtime_microphone : R.string.runtime_body;
    return new Notification.Builder(this, "piik-runtime")
            .setSmallIcon(R.drawable.ic_stat_piik)
            .setContentTitle(strings.getString(title))
            .setContentText(strings.getString(body))
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(
                new Notification.Action.Builder(null, strings.getString(R.string.runtime_open), open)
                    .build())
            .addAction(
                new Notification.Action.Builder(null, strings.getString(R.string.runtime_stop), stop)
                    .build())
            .build();
  }

  void startRuntime() {
    CompletableFuture<NativeRuntime> starting = CompletableFuture.supplyAsync(() -> {
      try { return NativeRuntime.start(getApplicationContext()); }
      catch (Exception error) { throw new CompletionException(error); }
    }, work);
    startup = starting;
    starting.whenComplete((started, error) -> main.post(() -> {
      if (instance != this || startup != starting) return;
      startup = null;
      runtime = started;
      failure = error == null ? null : new Failure(R.string.runtime_start_failed, error);
      if (error != null) {
        android.util.Log.e("PiikRuntime", "runtime startup failed", error);
      } else {
        String reason = started.stopped.getNow(null);
        if (reason != null) {
          runtimeStopped(started, reason, R.string.runtime_start_failed);
          return;
        }
        started.stopped.thenAccept(exit -> main.post(() -> runtimeStopped(started, exit, R.string.runtime_failed)));
        android.util.Log.i("PiikRuntime", "runtime ready: " + started.entryURL());
      }
      foreground();
      notifyActivity();
    }));
  }

  void runtimeStopped(NativeRuntime started, String reason, int title) {
    if (instance != this || runtime != started) return;
    runtime = null;
    Throwable cause = new IllegalStateException(reason.isEmpty() ? "App runtime stopped" : reason);
    failure = new Failure(title, cause);
    webRecording.close();
    android.util.Log.e("PiikRuntime", "runtime stopped", cause);
    work.execute(() -> closeRuntime(started));
    refreshNotification();
    notifyActivity();
  }

  static void closeRuntime(NativeRuntime runtime) {
    try {
      runtime.close();
      android.util.Log.i("PiikRuntime", "runtime stopped and joined");
    }
    catch (RuntimeException error) { android.util.Log.w("PiikRuntime", "runtime shutdown failed", error); }
  }

  void notifyActivity() {
    MainActivity activity = MainActivity.current;
    if (activity != null && activity.visible) activity.runtimeAvailable(this);
    WebViewActivity window = WebViewActivity.current;
    if (window != null) window.runtimeAvailable(this);
  }

  @Override
  public void onDestroy() {
    if (instance == this) {
      instance = null;
    }
    webRecording.close();
    CompletableFuture<NativeRuntime> pending = startup;
    startup = null;
    NativeRuntime retired = runtime;
    runtime = null;
    work.execute(
        () -> {
          NativeRuntime closing = retired;
          if (pending != null) {
            try {
              closing = pending.join();
            } catch (CompletionException ignored) {
            }
          }
          if (closing != null) closeRuntime(closing);
        });
    stopForeground(STOP_FOREGROUND_REMOVE);
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
