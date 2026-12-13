package tv.piik.android;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

public final class WebViewActivity extends Activity {
  private static final int NOTIFICATIONS = 13;
  private static final int SAVE_DOCUMENT = 18;
  static WebViewActivity current;

  // The picker result outlives the WebView document that requested it.
  private boolean savePending;
  private WebViewDownloads saveOwner;
  private Runnable unregisterBack = () -> {};
  private FrameLayout content;
  private AppWebView browser;
  private NativeRuntime loadedRuntime;
  private RetainedHistory history;

  private record RetainedHistory(NativeRuntime runtime, Bundle state) {}
  private boolean visible;
  private boolean notificationRequest;

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    requestWindowFeature(Window.FEATURE_NO_TITLE);
    if (Build.VERSION.SDK_INT >= 33) {
      var dispatcher = getOnBackInvokedDispatcher();
      android.window.OnBackInvokedCallback back = this::goBack;
      dispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, back);
      unregisterBack = () -> dispatcher.unregisterOnBackInvokedCallback(back);
    }
    if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
    content = new FrameLayout(this);
    content.setOnApplyWindowInsetsListener((view, insets) -> {
      if (Build.VERSION.SDK_INT >= 30) {
        Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
            | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
        return WindowInsets.CONSUMED;
      }
      view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
          insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
      return insets.consumeSystemWindowInsets();
    });
    setContentView(content);
    showStatus(R.string.preparing, 0, null);

    if (state != null) {
      notificationRequest = state.getBoolean("notificationRequest");
      savePending = state.getBoolean("savePending");
      history = (RetainedHistory) getLastNonConfigurationInstance();
    } else if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      notificationRequest = true;
      requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
    }
  }

  @Override
  protected void onStart() {
    super.onStart();
    current = this;
    visible = true;
    if (!notificationRequest) startRuntime();
  }

  @Override
  protected void onStop() {
    visible = false;
    super.onStop();
  }

  @Override
  protected void onResume() {
    super.onResume();
    if (browser != null) browser.resume();
  }

  @Override
  protected void onPause() {
    if (browser != null) browser.pause();
    super.onPause();
  }

  @Override
  protected void onSaveInstanceState(Bundle state) {
    state.putBoolean("notificationRequest", notificationRequest);
    state.putBoolean("savePending", savePending);

    super.onSaveInstanceState(state);
  }

  @Override
  public Object onRetainNonConfigurationInstance() {
    return browser == null ? history : new RetainedHistory(loadedRuntime, browser.saveState());
  }

  private void startRuntime() {
    startForegroundService(new Intent(this, AppRuntimeService.class));
  }

  void runtimeAvailable(AppRuntimeService service) {
    if (!visible || isFinishing() || notificationRequest || AppRuntimeService.instance != service) return;
    if (service.failure != null) {
      closeBrowser();
      View failure = RuntimeFailureView.create(this, service.failure, () -> {
        if (AppRuntimeService.instance == service) stopService(new Intent(this, AppRuntimeService.class));
        showStatus(R.string.preparing, 0, null);
        startRuntime();
      });
      content.removeAllViews();
      content.addView(failure, new FrameLayout.LayoutParams(-1, -1));
      return;
    }
    NativeRuntime runtime = service.runtime;
    if (runtime == null || loadedRuntime == runtime) return;
    closeBrowser();
    try {
      browser = new AppWebView(this, content, runtime, this::webViewFailed);
      browser.open(runtime.entryURL(), history != null && history.runtime() == runtime ? history.state() : null);
      history = null;
      loadedRuntime = runtime;
      runtime.startupHandled();
    } catch (RuntimeException error) {
      android.util.Log.e("PiikWebView", "WebView unavailable", error);
      NativeRuntime.nativeWebViewExited("workspace", "webview_unavailable");
      webViewFailed();
    }
  }

  private void webViewFailed() {
    closeBrowser();
    showStatus(R.string.webview_unavailable, R.string.restart_piik, this::startRuntime);
  }

  private void showStatus(int message, int action, Runnable callback) {
    LinearLayout status = new LinearLayout(this);
    status.setGravity(Gravity.CENTER_HORIZONTAL);
    status.setOrientation(LinearLayout.VERTICAL);
    int padding = Math.round(24 * getResources().getDisplayMetrics().density);
    status.setPadding(padding, padding * 2, padding, padding);
    TextView text = new TextView(this);
    text.setText(message);
    status.addView(text);
    if (callback != null) {
      Button button = new Button(this);
      button.setText(action);
      button.setOnClickListener(view -> callback.run());
      status.addView(button);
    }
    content.removeAllViews();
    content.addView(status, new FrameLayout.LayoutParams(-1, -1));
  }

  @Override
  public void onRequestPermissionsResult(int request, String[] names, int[] grants) {
    super.onRequestPermissionsResult(request, names, grants);
    if (request == NOTIFICATIONS) {
      notificationRequest = false;
      if (visible) startRuntime();
    } else if (browser != null) {
      browser.onRequestPermissionsResult(request);
    }
  }

  boolean chooseSaveDocument(WebViewDownloads owner, Intent intent) {
    if (savePending) return false;
    startActivityForResult(intent, SAVE_DOCUMENT);
    saveOwner = owner;
    savePending = true;
    return true;
  }

  void retireSaveOwner(WebViewDownloads owner) {
    if (saveOwner == owner) saveOwner = null;
  }

  @Override
  protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request == SAVE_DOCUMENT) {
      WebViewDownloads owner = saveOwner;
      saveOwner = null;
      savePending = false;
      Uri target = result == RESULT_OK && data != null ? data.getData() : null;
      if (owner != null) {
        owner.onSaveResult(result, target);
      } else if (target != null && "content".equals(target.getScheme())) {
        WebViewDownloads.discard(getApplicationContext(), target);
        Toast.makeText(this, R.string.webview_download_cancelled, Toast.LENGTH_SHORT).show();
      }
      return;
    }
    if (browser != null) browser.onActivityResult(request, result, data);
  }

  private void goBack() {
    if (browser == null || !browser.goBack()) moveTaskToBack(true);
  }

  @Override
  public void onBackPressed() {
    goBack();
  }

  private void closeBrowser() {
    if (browser != null) browser.close();
    browser = null;
    loadedRuntime = null;
  }

  @Override
  protected void onDestroy() {
    unregisterBack.run();
    if (current == this) current = null;
    closeBrowser();
    super.onDestroy();
  }
}
