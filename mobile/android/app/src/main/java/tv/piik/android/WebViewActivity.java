package tv.piik.android;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.DisplayCutout;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

public final class WebViewActivity extends Activity {
  private static final int NOTIFICATIONS = 13;
  private static final int SAVE_DOCUMENT = 18;
  private static final int FILE_PICKER = 40;
  private static final int FIRST_WEB_MEDIA = 42;
  static WebViewActivity current;

  // The picker result outlives the WebView document that requested it.
  private boolean savePending;
  private boolean filePickerPending;
  private int nextWebMedia = FIRST_WEB_MEDIA;
  private WebViewDownloads saveOwner;
  private Runnable unregisterBack = () -> {};
  private FrameLayout root;
  private FrameLayout content;
  private FrameLayout fullscreenHost;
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
    WindowManager.LayoutParams layout = getWindow().getAttributes();
    layout.layoutInDisplayCutoutMode = Build.VERSION.SDK_INT >= 30
        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
    getWindow().setAttributes(layout);
    if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
    root = new FrameLayout(this);
    content = new FrameLayout(this);
    content.setOnApplyWindowInsetsListener((view, insets) -> {
      if (Build.VERSION.SDK_INT >= 30) {
        Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
            | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
        return WindowInsets.CONSUMED;
      }
      DisplayCutout cutout = insets.getDisplayCutout();
      int left = Math.max(insets.getSystemWindowInsetLeft(), cutout == null ? 0 : cutout.getSafeInsetLeft());
      int top = Math.max(insets.getSystemWindowInsetTop(), cutout == null ? 0 : cutout.getSafeInsetTop());
      int right = Math.max(insets.getSystemWindowInsetRight(), cutout == null ? 0 : cutout.getSafeInsetRight());
      int bottom = Math.max(insets.getSystemWindowInsetBottom(), cutout == null ? 0 : cutout.getSafeInsetBottom());
      view.setPadding(left, top, right, bottom);
      return insets.consumeSystemWindowInsets();
    });
    fullscreenHost = new FrameLayout(this);
    fullscreenHost.setBackgroundColor(Color.BLACK);
    fullscreenHost.setVisibility(View.GONE);
    root.addView(content, new FrameLayout.LayoutParams(-1, -1));
    root.addView(fullscreenHost, new FrameLayout.LayoutParams(-1, -1));
    setContentView(root);
    showStatus(R.string.preparing);

    if (state != null) {
      notificationRequest = state.getBoolean("notificationRequest");
      savePending = state.getBoolean("savePending");
      filePickerPending = state.getBoolean("filePickerPending");
      nextWebMedia = state.getInt("nextWebMedia", FIRST_WEB_MEDIA);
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
    if (isFinishing()) return;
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
  public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    if (hasFocus && browser != null) browser.onWindowFocusChanged(true);
  }

  @SuppressWarnings("deprecation")
  void applyAppearance(boolean dark) {
    int wall = getColor(dark ? R.color.piik_wall_dark : R.color.piik_wall_light);
    root.setBackgroundColor(wall);
    Window window = getWindow();
    window.setStatusBarColor(wall);
    window.setNavigationBarColor(wall);
    if (Build.VERSION.SDK_INT >= 30) {
      WindowInsetsController controller = window.getInsetsController();
      if (controller == null) controller = content.getWindowInsetsController();
      if (controller != null) {
        int lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        controller.setSystemBarsAppearance(dark ? 0 : lightBars, lightBars);
      }
    } else {
      View decor = window.getDecorView();
      int lightBars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
      int flags = decor.getSystemUiVisibility();
      decor.setSystemUiVisibility(dark ? (flags & ~lightBars) : (flags | lightBars));
    }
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
    state.putBoolean("filePickerPending", filePickerPending);
    state.putInt("nextWebMedia", nextWebMedia);

    super.onSaveInstanceState(state);
  }

  @Override
  public Object onRetainNonConfigurationInstance() {
    return browser == null ? history : new RetainedHistory(loadedRuntime, browser.saveState());
  }

  private void startRuntime() {
    if (!isFinishing()) startForegroundService(new Intent(this, AppRuntimeService.class));
  }

  boolean isVisibleFor(NativeRuntime runtime) {
    return loadedRuntime == runtime && canUseRuntime(runtime);
  }

  private boolean canUseRuntime(NativeRuntime runtime) {
    AppRuntimeService service = AppRuntimeService.instance;
    return current == this && visible && !isFinishing() && runtime != null &&
        service != null && service.runtime == runtime && service.failure == null && !runtime.stopped.isDone();
  }

  void stopFromNotification(NativeRuntime runtime) {
    if (loadedRuntime != null && loadedRuntime != runtime) return;
    // A remote page can keep its own voice call alive after the local server stops.
    visible = false;
    closeBrowser();
    finishAndRemoveTask();
  }

  void runtimeAvailable(AppRuntimeService service) {
    if (!visible || isFinishing() || notificationRequest || AppRuntimeService.instance != service) return;
    if (service.failure != null) {
      closeBrowser();
      View failure = RuntimeFailureView.create(this, service.failure, () -> {
        if (AppRuntimeService.instance == service) stopService(new Intent(this, AppRuntimeService.class));
        showStatus(R.string.preparing);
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
      browser = new AppWebView(this, content, fullscreenHost, runtime, () -> webViewFailed(runtime));
      browser.open(runtime.entryURL(), history != null && history.runtime() == runtime ? history.state() : null);
      history = null;
      loadedRuntime = runtime;
      runtime.startupHandled();
    } catch (RuntimeException error) {
      android.util.Log.e("PiikWebView", "WebView unavailable", error);
      NativeRuntime.nativeWebViewExited("workspace", "webview_unavailable");
      webViewFailed(runtime);
    }
  }

  void openBrowser(Uri target) {
    try {
      startActivity(new Intent(Intent.ACTION_VIEW, target)
          .addCategory(Intent.CATEGORY_BROWSABLE));
    } catch (ActivityNotFoundException ignored) {
      new AlertDialog.Builder(this).setMessage(NativeStrings.of(this).getText(R.string.no_browser))
          .setPositiveButton(android.R.string.ok, null).show();
    }
  }

  private void webViewFailed(NativeRuntime runtime) {
    // A dead renderer cannot supply a current page. Retire its history before retrying.
    history = null;
    closeBrowser();
    LinearLayout status = showStatus(R.string.webview_unavailable);
    addAction(status, R.string.webview_retry, this::startRuntime);
    if (!canUseRuntime(runtime)) return;
    String target = runtime.browserPage(runtime.entryURL());
    if (target != null) {
      addAction(status, R.string.webview_open_browser, () -> {
        if (status.isAttachedToWindow() && canUseRuntime(runtime)) {
          openBrowser(Uri.parse(target));
        }
      });
    }
  }

  private void addAction(LinearLayout status, int label, Runnable action) {
    Button button = new Button(this);
    button.setText(NativeStrings.of(this).getText(label));
    button.setOnClickListener(view -> action.run());
    status.addView(button);
  }

  private LinearLayout showStatus(int message) {
    LinearLayout status = new LinearLayout(this);
    status.setGravity(Gravity.CENTER_HORIZONTAL);
    status.setOrientation(LinearLayout.VERTICAL);
    int padding = Math.round(24 * getResources().getDisplayMetrics().density);
    status.setPadding(padding, padding * 2, padding, padding);
    var strings = NativeStrings.of(this);
    TextView text = new TextView(this);
    text.setText(strings.getText(message));
    status.addView(text);
    ScrollView scroll = new ScrollView(this);
    scroll.addView(status);
    content.removeAllViews();
    content.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
    return status;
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

  // Only the next code survives recreation. The request belongs to its WebView.
  int nextWebMediaRequest() {
    int code = nextWebMedia;
    nextWebMedia = code == 0xffff ? FIRST_WEB_MEDIA : code + 1;
    return code;
  }

  // The Android result can outlive the requesting WebView, including Activity recreation.
  boolean chooseFile(Intent intent) {
    if (filePickerPending || isFinishing()) return false;
    startActivityForResult(intent, FILE_PICKER);
    filePickerPending = true;
    return true;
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
    if (request == SAVE_DOCUMENT && savePending) {
      WebViewDownloads owner = saveOwner;
      saveOwner = null;
      savePending = false;
      Uri target = result == RESULT_OK && data != null ? data.getData() : null;
      if (owner != null) {
        owner.onSaveResult(result, target);
      } else if (target != null && "content".equals(target.getScheme())) {
        WebViewDownloads.discard(getApplicationContext(), target);
        Toast.makeText(this, NativeStrings.of(this).getText(R.string.webview_download_cancelled), Toast.LENGTH_SHORT).show();
      }
      return;
    }
    if (request == FILE_PICKER && filePickerPending) {
      filePickerPending = false;
      if (browser != null) browser.onFileResult(result, data);
    }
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
