package tv.piik.android;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.*;
import java.util.Objects;
import java.util.concurrent.*;

// One user-started Service owns the Rust App until stop and join complete.
public final class AppRuntimeService extends Service {
  static volatile AppRuntimeService instance;
  static final Handler main = new Handler(Looper.getMainLooper());
  // One queue also orders the old Service's join before a replacement's start.
  static final ExecutorService work = Executors.newSingleThreadExecutor();
  private static final long NETWORK_CHANGE_DEBOUNCE_MS = 150L;
  NativeRuntime runtime;
  CompletableFuture<NativeRuntime> startup;
  Throwable failure;
  final ConcurrentLinkedQueue<CaptureRequest> captureRequests = new ConcurrentLinkedQueue<>();
  int projections, microphones;
  private ConnectivityManager.NetworkCallback networkCallback;
  private Network activeNetwork;
  private String activeLinkKey;
  private final Runnable notifyNetworkChange = () -> {
    if (runtime != null) NativeRuntime.nativeNetworkChanged();
  };

  @Override
  public void onCreate() {
    super.onCreate();
    instance = this;
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent != null && "stop".equals(intent.getAction())) {
      stopSelf();
      return START_NOT_STICKY;
    }
    try {
      foreground();
    } catch (RuntimeException error) {
      failure = error;
      notifyActivity();
      stopSelf();
      return START_NOT_STICKY;
    }
    if (runtime != null || failure != null) notifyActivity();
    else if (startup == null) startRuntime();
    return START_NOT_STICKY;
  }

  void foreground() {
    startForeground(
        3,
        notification(),
        (Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0)
            | (projections > 0 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION : 0)
            | (microphones > 0 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0));
  }

  void refreshNotification() {
    getSystemService(NotificationManager.class).notify(3, notification());
  }

  Notification notification() {
    NotificationManager notifications = getSystemService(NotificationManager.class);
    notifications.createNotificationChannel(
        new NotificationChannel(
            "piik-runtime",
            getString(R.string.runtime_channel),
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
        failure != null ? R.string.runtime_failed : runtime != null ? R.string.runtime_title : R.string.preparing;
    int body =
        failure != null ? R.string.runtime_restart : runtime != null ? R.string.runtime_body : R.string.runtime_channel;
    return new Notification.Builder(this, "piik-runtime")
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setContentTitle(getString(title))
            .setContentText(getString(body))
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(
                new Notification.Action.Builder(null, getString(R.string.runtime_open), open)
                    .build())
            .addAction(
                new Notification.Action.Builder(null, getString(R.string.runtime_stop), stop)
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
      if (startup != starting) return;
      startup = null;
      runtime = started;
      failure = error;
      if (error != null) {
        android.util.Log.e("PiikRuntime", "runtime startup failed", error);
      } else {
        String reason = started.stopped.getNow(null);
        if (reason != null) {
          runtimeStopped(started, reason);
          return;
        }
        started.stopped.thenAccept(exit -> main.post(() -> runtimeStopped(started, exit)));
        registerNetworkCallback();
        android.util.Log.i("PiikRuntime", "runtime ready: " + started.entryURL());
      }
      refreshNotification();
      notifyActivity();
    }));
  }

  void runtimeStopped(NativeRuntime started, String reason) {
    if (runtime != started) return;
    unregisterNetworkCallback();
    runtime = null;
    failure = new IllegalStateException(reason.isEmpty() ? "App runtime stopped" : reason);
    android.util.Log.e("PiikRuntime", "runtime stopped", failure);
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

  private static String linkKey(LinkProperties properties) {
    if (properties == null) return null;
    return String.valueOf(properties.getInterfaceName()) + "|" + properties.getLinkAddresses();
  }

  private void scheduleNetworkChange() {
    main.removeCallbacks(notifyNetworkChange);
    main.postDelayed(notifyNetworkChange, NETWORK_CHANGE_DEBOUNCE_MS);
  }

  private void registerNetworkCallback() {
    if (networkCallback != null) return;
    ConnectivityManager manager = getSystemService(ConnectivityManager.class);
    if (manager == null) return;
    activeNetwork = manager.getActiveNetwork();
    activeLinkKey = activeNetwork != null ? linkKey(manager.getLinkProperties(activeNetwork)) : null;
    ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
      @Override
      public void onAvailable(Network network) {
        if (!Objects.equals(network, activeNetwork)) {
          activeNetwork = network;
          activeLinkKey = null;
          scheduleNetworkChange();
        }
      }

      @Override
      public void onLost(Network network) {
        if (Objects.equals(network, activeNetwork)) {
          activeNetwork = null;
          activeLinkKey = null;
          scheduleNetworkChange();
        }
      }

      @Override
      public void onLinkPropertiesChanged(Network network, LinkProperties properties) {
        String key = linkKey(properties);
        if (!Objects.equals(network, activeNetwork) || !Objects.equals(key, activeLinkKey)) {
          activeNetwork = network;
          activeLinkKey = key;
          scheduleNetworkChange();
        }
      }
    };
    try {
      manager.registerDefaultNetworkCallback(callback, main);
      networkCallback = callback;
    } catch (RuntimeException error) {
      android.util.Log.w("PiikRuntime", "network callback registration failed", error);
    }
  }

  private void unregisterNetworkCallback() {
    main.removeCallbacks(notifyNetworkChange);
    ConnectivityManager.NetworkCallback callback = networkCallback;
    networkCallback = null;
    activeNetwork = null;
    activeLinkKey = null;
    if (callback == null) return;
    ConnectivityManager manager = getSystemService(ConnectivityManager.class);
    if (manager != null) {
      try {
        manager.unregisterNetworkCallback(callback);
      } catch (RuntimeException ignored) {
      }
    }
  }

  @Override
  public void onDestroy() {
    unregisterNetworkCallback();
    if (instance == this) {
      instance = null;
    }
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
