package tv.piik.android;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.Process;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;

final class AppWebView implements AutoCloseable {
  private static final int WEB_MEDIA = 41;
  @SuppressWarnings("deprecation")
  private static final int LEGACY_FULLSCREEN_UI_FLAGS = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
      | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
      | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
      | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
      | View.SYSTEM_UI_FLAG_FULLSCREEN
      | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY;

  private final WebViewActivity activity;
  private final NativeRuntime runtime;
  private final FrameLayout content;
  private final FrameLayout fullscreenHost;
  private final Runnable rendererFailed;
  private final List<Page> pages = new ArrayList<>();
  private View fullscreen;
  private WebMessagePort orientationPort;
  private Integer previousOrientation;
  private boolean paused;
  private WebChromeClient.CustomViewCallback fullscreenCallback;
  private Page chooserOwner;
  private ValueCallback<Uri[]> chooser;
  private Page permissionOwner;
  private PermissionRequest permission;
  private AlertDialog mediaPrompt;
  private boolean androidPermissionPending;
  private AlertDialog tlsError;
  private boolean closed;

  private final class Page {
    final WebView view = new WebView(activity);
    final WebViewDownloads downloads;
    String loadingUrl;
    Boolean darkTheme;
    WebRecording recording;
    Uri microphoneOrigin;

    void retireMicrophone() {
      if (recording != null) recording.remove(this);
      recording = null;
      microphoneOrigin = null;
    }
    boolean visibleGrant() {
      String url = view.getUrl();
      return !closed && !paused && activity.isVisibleFor(runtime) && this == active()
          && url != null && microphoneOrigin != null && microphoneOrigin.equals(origin(Uri.parse(url)));
    }

    Page() {
      WebSettings settings = view.getSettings();
      settings.setJavaScriptEnabled(true);
      settings.setDomStorageEnabled(true);
      settings.setAllowFileAccess(false);
      settings.setAllowContentAccess(false);
      settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
      settings.setSupportMultipleWindows(true);
      settings.setUseWideViewPort(true);
      settings.setMediaPlaybackRequiresUserGesture(false);
      // Capability markers only. The navigation client validates each request.
      view.addJavascriptInterface(new Object(), "piikAndroidPickerHandoff");
      view.addJavascriptInterface(new Object(), "piikAndroidLauncher");
      view.addJavascriptInterface(new Object(), "piikAndroidLauncherSettings");
      // The page exposes the browser escape hatch only when the shell can open
      // the current main-frame URL after a real user gesture.
      view.addJavascriptInterface(new Object(), "piikOpenInBrowser");
      // Appearance sync only: validates "light" / "dark" and updates the active window chrome.
      view.addJavascriptInterface(new AppearanceBridge(this), "piikAndroidAppearance");
      view.setWebViewClient(new Navigation(this));
      view.setWebChromeClient(new Chrome(this));
      downloads = new WebViewDownloads(activity, view);
    }

    void close() {
      retireMicrophone();
      abandonRequests(this);
      downloads.close();
      content.removeView(view);
      view.destroy();
    }
  }

  AppWebView(WebViewActivity activity, FrameLayout content, FrameLayout fullscreenHost,
      NativeRuntime runtime, Runnable rendererFailed) {
    this.activity = activity;
    this.runtime = runtime;
    this.content = content;
    this.fullscreenHost = fullscreenHost;
    this.rendererFailed = rendererFailed;
  }

  void open(String entry, Bundle history) {
    content.removeAllViews();
    Page initial = addPage();
    if (history == null) initial.view.clearSslPreferences();
    if (history == null || initial.view.restoreState(history) == null) initial.view.loadUrl(entry);
  }

  Bundle saveState() {
    Bundle history = new Bundle();
    pages.get(0).view.saveState(history);
    return history;
  }

  void pause() {
    paused = true;
    closeOrientation();
    for (Page page : pages) page.view.onPause();
  }

  void resume() {
    paused = false;
    for (Page page : pages) page.view.onResume();
    if (active() != null && active().recording != null) active().recording.refresh();
    if (fullscreen != null) {
      setSystemBars(false);
      openOrientation(active());
    }
  }

  void onWindowFocusChanged(boolean hasFocus) {
    if (hasFocus && fullscreen != null) setSystemBars(false);
  }

  private Page active() {
    return pages.isEmpty() ? null : pages.get(pages.size() - 1);
  }

  private Page addPage() {
    Page previous = active();
    Page added = new Page();
    hideFullscreen();
    if (previous != null) previous.view.setVisibility(View.INVISIBLE);
    pages.add(added);
    content.addView(added.view, new FrameLayout.LayoutParams(-1, -1));
    added.view.requestFocus();
    return added;
  }

  private void removePage(Page page) {
    if (pages.indexOf(page) <= 0) return;
    boolean wasActive = page == active();
    if (wasActive) hideFullscreen();
    pages.remove(page);
    page.close();
    if (!wasActive) return;
    Page foreground = active();
    foreground.view.setVisibility(View.VISIBLE);
    foreground.view.requestFocus();
    // An already recording page may have been covered when AppOps changed.
    if (foreground.recording != null) foreground.recording.refresh();
    if (foreground.darkTheme != null) activity.applyAppearance(foreground.darkTheme);
  }

  boolean goBack() {
    if (fullscreen != null) {
      hideFullscreen();
      return true;
    }
    Page page = active();
    if (page.view.canGoBack()) {
      page.view.goBack();
      return true;
    }
    if (pages.size() == 1) return false;
    removePage(page);
    return true;
  }

  private void showFullscreen(Page owner, View view, WebChromeClient.CustomViewCallback callback) {
    if (owner != active() || fullscreen != null) {
      callback.onCustomViewHidden();
      return;
    }
    fullscreen = view;
    fullscreenCallback = callback;
    owner.view.setVisibility(View.INVISIBLE);
    fullscreenHost.removeAllViews();
    fullscreenHost.addView(view, new FrameLayout.LayoutParams(-1, -1));
    fullscreenHost.setVisibility(View.VISIBLE);
    fullscreenHost.requestFocus();
    setSystemBars(false);
    openOrientation(owner);
  }

  private void openOrientation(Page owner) {
    if (closed || paused || orientationPort != null || owner != pages.get(0)) return;
    String url = owner.view.getUrl();
    if (url == null) return;
    Uri page = Uri.parse(url);
    if (!webAddress(page) || page.getHost().isEmpty() || page.getUserInfo() != null) return;
    Uri target = origin(page);

    // Only the top document receives this port. Its lifetime is one visible fullscreen session.
    WebMessagePort[] channel = owner.view.createWebMessageChannel();
    orientationPort = channel[0];
    orientationPort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
      @Override public void onMessage(WebMessagePort source, WebMessage message) {
        if (source != orientationPort || fullscreen == null || owner != active()) return;
        String current = owner.view.getUrl();
        if (current == null || !target.equals(origin(Uri.parse(current)))) return;
        int requested;
        if ("landscape".equals(message.getData())) requested = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        else if ("portrait".equals(message.getData())) requested = ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
        else return;
        int previous = activity.getRequestedOrientation();
        if (previous == requested) return;
        if (previousOrientation == null) previousOrientation = previous;
        activity.setRequestedOrientation(requested);
      }
    });
    owner.view.postWebMessage(new WebMessage("piik-fullscreen-orientation",
        new WebMessagePort[] {channel[1]}), target);
  }

  private void closeOrientation() {
    if (orientationPort == null) return;
    WebMessagePort retired = orientationPort;
    orientationPort = null;
    retired.close();
    if (previousOrientation != null) {
      int previous = previousOrientation;
      previousOrientation = null;
      activity.setRequestedOrientation(previous);
    }
  }

  private void hideFullscreen() {
    if (fullscreen == null) return;
    closeOrientation();
    fullscreenHost.removeView(fullscreen);
    fullscreenHost.setVisibility(View.GONE);
    fullscreen = null;
    Page page = active();
    if (page != null) {
      page.view.setVisibility(View.VISIBLE);
      page.view.requestFocus();
    }
    setSystemBars(true);
    content.requestApplyInsets();
    WebChromeClient.CustomViewCallback callback = fullscreenCallback;
    fullscreenCallback = null;
    if (callback != null) callback.onCustomViewHidden();
  }

  private void setSystemBars(boolean visible) {
    if (Build.VERSION.SDK_INT >= 30) {
      WindowInsetsController controller = activity.getWindow().getInsetsController();
      if (controller == null) controller = content.getWindowInsetsController();
      if (controller == null) return;
      if (visible) controller.show(WindowInsets.Type.systemBars());
      else {
        controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsets.Type.systemBars());
      }
    } else {
      setLegacySystemBars(visible);
    }
  }

  @SuppressWarnings("deprecation")
  private void setLegacySystemBars(boolean visible) {
    View decor = activity.getWindow().getDecorView();
    int flags = decor.getSystemUiVisibility();
    decor.setSystemUiVisibility(visible
        ? (flags & ~LEGACY_FULLSCREEN_UI_FLAGS)
        : (flags | LEGACY_FULLSCREEN_UI_FLAGS));
  }

  private static boolean webAddress(Uri uri) {
    return uri != null && ("http".equalsIgnoreCase(uri.getScheme())
        || "https".equalsIgnoreCase(uri.getScheme())) && uri.getHost() != null;
  }

  private static Uri origin(Uri uri) {
    if (!webAddress(uri)) return null;
    int port = uri.getPort();
    String scheme = uri.getScheme().toLowerCase(java.util.Locale.ROOT);
    String host = uri.getHost().toLowerCase(java.util.Locale.ROOT);
    if (port == ("https".equals(scheme) ? 443 : 80)) port = -1;
    return new Uri.Builder().scheme(scheme).encodedAuthority(host + (port < 0 ? "" : ":" + port)).build();
  }

  private void openBrowser(Uri target) {
    try {
      activity.startActivity(new Intent(Intent.ACTION_VIEW, target)
          .addCategory(Intent.CATEGORY_BROWSABLE));
    } catch (ActivityNotFoundException ignored) {
      new AlertDialog.Builder(activity).setMessage(NativeStrings.of(activity).getText(R.string.no_browser))
          .setPositiveButton(android.R.string.ok, null).show();
    }
  }

  private void openLauncherInBrowser(String current) {
    AppRuntimeService service = AppRuntimeService.instance;
    if (current == null || service == null || service.runtime == null) return;
    // Only the live local launcher may leave the WebView. Never forward page parameters.
    String launcher = service.runtime.entryURL();
    String page = Uri.parse(current).buildUpon().clearQuery().fragment(null).build().toString();
    if (page.equals(launcher) || page.equals(launcher + "/")) openBrowser(Uri.parse(launcher));
  }

  private void dispatchPiikIntent(Uri uri, boolean gesture) {
    String value = uri.toString();
    if ("intent".equals(uri.getScheme())) {
      String suffix = "#Intent;scheme=piik;package=" + activity.getPackageName() + ";end";
      if (!value.startsWith("intent://") || !value.endsWith(suffix)
          || value.length() < "intent://".length() + suffix.length()) return;
      value = "piik://" + value.substring("intent://".length(), value.length() - suffix.length());
    }
    if (value.equals("piik://app")) {
      if (!gesture) return;
    } else {
      String prefix = "piik://media/";
      if (!value.matches(prefix + "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) return;
      String picker = value.substring(prefix.length());
      AppRuntimeService service = AppRuntimeService.instance;
      // The async Web request can lose its gesture before this already authorized picker opens.
      if (service == null || service.captureRequests.stream()
          .noneMatch(request -> picker.equals(request.pickerId()) && !request.isClosed())) return;
    }
    activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(value), activity, MainActivity.class)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
  }

  private final class AppearanceBridge {
    private final Page page;

    AppearanceBridge(Page page) { this.page = page; }

    @JavascriptInterface
    public void setTheme(String theme) {
      if (!"dark".equals(theme) && !"light".equals(theme)) return;
      boolean dark = "dark".equals(theme);
      activity.runOnUiThread(() -> {
        if (closed || !pages.contains(page)) return;
        page.darkTheme = dark;
        if (page == active()) activity.applyAppearance(dark);
      });
    }
  }

  private final class Navigation extends WebViewClient {
    private final Page page;

    Navigation(Page page) { this.page = page; }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      Uri uri = request.getUrl();
      if (request.isForMainFrame() && webAddress(uri)) page.loadingUrl = uri.toString();
      if (webAddress(uri) || uri.toString().equals("about:blank")) return false;
      if (page != active() || !request.isForMainFrame()) return true;
      boolean settings = uri.toString().equals("piik://launcher/settings");
      if (settings || uri.toString().equals("piik://launcher")) {
        if (request.hasGesture() && !request.isRedirect()) {
          String launcher = runtime.entryURL();
          String target = launcher + (settings ? "?settings=1" : "");
          String current = view.getUrl();
          Uri site = current == null ? null : origin(Uri.parse(current));
          if (site != null && !site.getHost().isEmpty() && !site.equals(origin(Uri.parse(launcher)))) {
            target += "#recent=" + Uri.encode(site.toString());
          }
          view.loadUrl(target);
        }
      } else if (uri.toString().equals("piik://open-browser")) {
        if (request.hasGesture()) {
          String current = view.getUrl();
          if (webAddress(current == null ? null : Uri.parse(current))) {
            openBrowser(Uri.parse(current));
          }
        }
      } else if ("intent".equals(uri.getScheme()) || "piik".equals(uri.getScheme())) {
        dispatchPiikIntent(uri, request.hasGesture());
      }
      return true;
    }

    @Override
    public void onPageStarted(WebView view, String url, Bitmap icon) {
      if (page == active()) hideFullscreen();
      page.retireMicrophone();
      page.loadingUrl = url;
      abandonRequests(page);
      page.downloads.onPageStarted();
    }

    @Override
    public void onPageFinished(WebView view, String url) {
      if (!closed && pages.contains(page)) page.downloads.onPageFinished(url);
    }

    @Override
    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
      String url = error.getUrl();
      Uri target = page.loadingUrl == null ? null : Uri.parse(page.loadingUrl);
      // Network errors can omit the invitation fragment. Never give an iframe the top-level prompt.
      boolean mainFrame = url != null && target != null && target.buildUpon().fragment(null).build()
          .equals(Uri.parse(url).buildUpon().fragment(null).build());
      if (!closed && pages.contains(page) && url != null && matchesVerifiedSite(url, error)) {
        handler.proceed();
        return;
      }
      handler.cancel();
      if (!closed) NativeRuntime.nativeWebViewSslError(error.getPrimaryError(), mainFrame);
      if (page != active() || !webAddress(target) || !mainFrame || tlsError != null) return;
      tlsError = new AlertDialog.Builder(activity)
          .setMessage(NativeStrings.of(activity).getText(R.string.webview_certificate_error))
          .setNegativeButton(android.R.string.cancel, null)
          .setPositiveButton(NativeStrings.of(activity).getText(R.string.webview_open_browser), (dialog, button) -> {
            if (page != active()) return;
            openBrowser(target);
          })
          .create();
      tlsError.setOnDismissListener(dialog -> tlsError = null);
      tlsError.show();
    }

    private boolean matchesVerifiedSite(String url, SslError error) {
      if (error.getPrimaryError() != SslError.SSL_UNTRUSTED || error.hasError(SslError.SSL_IDMISMATCH)
          || error.hasError(SslError.SSL_EXPIRED) || error.hasError(SslError.SSL_NOTYETVALID)
          || error.getCertificate() == null) return false;
      var leaf = error.getCertificate().getX509Certificate();
      if (leaf == null) return false;
      try {
        leaf.checkValidity();
        return runtime.matchesSiteCertificate(url, leaf.getEncoded());
      } catch (java.security.cert.CertificateException invalid) {
        return false;
      }
    }

    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
      if (!closed) {
        NativeRuntime.nativeWebViewExited("workspace",
            detail != null && detail.didCrash() ? "render_process_crashed" : "render_process_killed");
        rendererFailed.run();
      }
      return true;
    }
  }

  private final class Chrome extends WebChromeClient {
    private final Page page;

    Chrome(Page page) { this.page = page; }

    @Override
    public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, Message result) {
      if (page != active() || !gesture) return false;
      Page popup = addPage();
      ((WebView.WebViewTransport) result.obj).setWebView(popup.view);
      result.sendToTarget();
      return true;
    }

    @Override
    public void onCloseWindow(WebView window) { removePage(page); }

    @Override
    public void onShowCustomView(View view, CustomViewCallback callback) {
      showFullscreen(page, view, callback);
    }

    @Override
    public void onHideCustomView() {
      if (page == active()) hideFullscreen();
    }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
        FileChooserParams parameters) {
      if (closed || page != active() || chooser != null || !activity.hasWindowFocus()) {
        callback.onReceiveValue(null);
        return true;
      }
      chooser = callback;
      chooserOwner = page;
      try {
        if (!chooseFile(parameters)) finishChooser(null);
      } catch (ActivityNotFoundException | SecurityException error) {
        finishChooser(null);
      }
      return true;
    }

    private boolean chooseFile(FileChooserParams parameters) {
      Intent pick = parameters.createIntent();
      // A photo picker URI can fail WebView's first read and every subsequent seek.
      // Keep the MIME types and selection mode supplied by WebView.
      if (Intent.ACTION_GET_CONTENT.equals(pick.getAction()) && !parameters.isCaptureEnabled()
          && requestsOnlyVideo(pick)) {
        try {
          return activity.chooseFile(new Intent(pick).setAction(Intent.ACTION_OPEN_DOCUMENT)
              .addCategory(Intent.CATEGORY_OPENABLE));
        } catch (ActivityNotFoundException ignored) {
          // Devices without a document picker can still use WebView's original intent.
        }
      }
      return activity.chooseFile(pick);
    }

    private boolean requestsOnlyVideo(Intent pick) {
      String type = pick.getType();
      String[] types = pick.getStringArrayExtra(Intent.EXTRA_MIME_TYPES);
      boolean video = type != null && type.startsWith("video/");
      if (types == null || types.length == 0) return video;
      return (video || "*/*".equals(type))
          && Arrays.stream(types).allMatch(value -> value != null && value.startsWith("video/"));
    }

    @Override
    public void onPermissionRequest(PermissionRequest request) {
      if (page != active() || permission != null || androidPermissionPending
          || !activity.hasWindowFocus() || !sameOrigin(page, request)) {
        request.deny();
        return;
      }
      String[] androidPermissions = androidPermissions(request);
      if (androidPermissions == null) {
        request.deny();
        return;
      }
      permission = request;
      permissionOwner = page;
      mediaPrompt = new AlertDialog.Builder(activity)
          .setMessage(NativeStrings.of(activity).getString(mediaPromptText(androidPermissions),
              origin(request.getOrigin()).toString()))
          .setNegativeButton(android.R.string.cancel, (dialog, button) -> finishPermission(false))
          .setPositiveButton(NativeStrings.of(activity).getText(R.string.webview_allow), (dialog, button) -> grantAndroidPermissions(androidPermissions))
          .setOnCancelListener(dialog -> finishPermission(false))
          .create();
      mediaPrompt.show();
    }

    @Override
    public void onPermissionRequestCanceled(PermissionRequest request) {
      if (permission != request) return;
      clearPermission();
    }
  }

  private static boolean sameOrigin(Page page, PermissionRequest request) {
    String url = page.view.getUrl();
    Uri requested = origin(request.getOrigin());
    return url != null && requested != null && requested.equals(origin(Uri.parse(url)));
  }

  private static String[] androidPermissions(PermissionRequest request) {
    var result = new LinkedHashSet<String>();
    for (String resource : request.getResources()) {
      if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) result.add(Manifest.permission.RECORD_AUDIO);
      else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) result.add(Manifest.permission.CAMERA);
      else return null;
    }
    return result.isEmpty() ? null : result.toArray(new String[0]);
  }

  private static int mediaPromptText(String[] permissions) {
    if (permissions.length > 1) return R.string.webview_media_permission;
    return Manifest.permission.CAMERA.equals(permissions[0])
        ? R.string.webview_camera_permission : R.string.webview_microphone_permission;
  }

  private void grantAndroidPermissions(String[] required) {
    if (permission == null) return;
    String[] missing = Arrays.stream(required)
        .filter(name -> activity.checkSelfPermission(name) != PackageManager.PERMISSION_GRANTED)
        .toArray(String[]::new);
    if (missing.length == 0) {
      finishPermission(true);
    } else {
      androidPermissionPending = true;
      activity.requestPermissions(missing, WEB_MEDIA);
    }
  }

  void onRequestPermissionsResult(int request) {
    if (request != WEB_MEDIA) return;
    androidPermissionPending = false;
    if (permission == null) return;
    String[] required = androidPermissions(permission);
    finishPermission(required != null && Arrays.stream(required)
        .allMatch(name -> activity.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED));
  }

  private void finishPermission(boolean granted) {
    PermissionRequest request = permission;
    Page owner = permissionOwner;
    clearPermission();
    if (request == null) return;
    if (!granted || owner != active() || !sameOrigin(owner, request)) {
      request.deny();
      return;
    }
    String[] resources = request.getResources();
    Uri target = origin(request.getOrigin());
    boolean microphone = Arrays.asList(resources).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
    if (microphone && !activity.isVisibleFor(runtime)) {
      request.deny();
      return;
    }
    request.grant(resources);
    if (Build.VERSION.SDK_INT >= 30 && microphone) {
      AppRuntimeService service = AppRuntimeService.instance;
      if (service == null || service.runtime != runtime || !pages.contains(owner)) return;
      owner.microphoneOrigin = target;
      owner.recording = service.webRecording;
      owner.recording.add(owner, owner::visibleGrant);
    }
  }

  private void clearPermission() {
    permission = null;
    permissionOwner = null;
    AlertDialog dialog = mediaPrompt;
    mediaPrompt = null;
    if (dialog != null) dialog.dismiss();
  }

  private void finishChooser(Uri[] urls) {
    ValueCallback<Uri[]> callback = chooser;
    chooser = null;
    chooserOwner = null;
    if (callback != null) callback.onReceiveValue(urls);
  }

  private void abandonRequests(Page page) {
    if (permissionOwner == page) finishPermission(false);
    if (chooserOwner == page) finishChooser(null);
  }

  void onFileResult(int result, Intent data) {
    if (chooser == null) return;
    Uri[] urls = pickedFiles(result, data);
    boolean valid = urls != null && urls.length > 0 && Arrays.stream(urls).allMatch(this::canReadPickedFile);
    finishChooser(valid && chooserOwner == active() ? urls : null);
  }

  private static Uri[] pickedFiles(int result, Intent data) {
    if (result != Activity.RESULT_OK || data == null) return null;
    var clip = data.getClipData();
    if (clip == null) return WebChromeClient.FileChooserParams.parseResult(result, data);
    Uri[] files = new Uri[clip.getItemCount()];
    for (int i = 0; i < files.length; i++) files[i] = clip.getItemAt(i).getUri();
    return files;
  }

  private boolean canReadPickedFile(Uri uri) {
    return uri != null && "content".equals(uri.getScheme())
        && activity.checkUriPermission(uri, Process.myPid(), Process.myUid(),
            Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED;
  }

  @Override
  public void close() {
    if (closed) return;
    closed = true;
    if (tlsError != null) tlsError.dismiss();
    hideFullscreen();
    for (Page page : pages) page.close();
    pages.clear();
  }
}
