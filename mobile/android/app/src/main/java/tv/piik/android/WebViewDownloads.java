package tv.piik.android;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.util.Base64;
import android.webkit.URLUtil;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Downloads owned by one WebView and, for Blob data, its current main-frame document. */
final class WebViewDownloads implements AutoCloseable {
    private static final String BINARY = "application/octet-stream";
    private static final int CHUNK_SIZE = 24 * 1024;

    private static final String INSTALL = """
            (key => {
              const connect = event => {
                if (event.data !== key || event.ports.length !== 1) return;
                window.removeEventListener('message', connect);
                const port = event.ports[0];
                const send = (type, fields = {}) => port.postMessage(JSON.stringify({ type, ...fields }));
                let active;
                const feedback = (anchor, status, fields = {}) => anchor.dispatchEvent(
                  new CustomEvent('piik-native-download', { detail: { status, ...fields } }));
                const finish = (job, status) => {
                  if (active !== job) return;
                  active = undefined;
                  job.observer?.disconnect();
                  if (status === 'saved') job.reader.releaseLock();
                  else if (job.reader) job.reader.cancel().catch(() => {});
                  else job.controller.abort();
                  if (status) feedback(job.anchor, status);
                };
                const next = async job => {
                  while (active === job) {
                    if (job.offset < job.bytes.length) {
                      const end = Math.min(job.offset + %d, job.bytes.length);
                      const chunk = job.bytes.subarray(job.offset, end);
                      job.offset = end;
                      job.received += chunk.length;
                      send('chunk', { data: btoa(String.fromCharCode(...chunk)) });
                      return;
                    }
                    const { value, done } = await job.reader.read();
                    if (active !== job) return;
                    if (done) {
                      send('end');
                      return;
                    }
                    job.bytes = value;
                    job.offset = 0;
                  }
                };
                port.onmessage = event => {
                  const job = active;
                  if (!job) return;
                  if (event.data === 'saved' || event.data === 'cancelled' || event.data === 'failed') {
                    finish(job, event.data);
                    return;
                  }
                  if (event.data === 'started') feedback(job.anchor, 'started');
                  else if (event.data === 'next') feedback(job.anchor, 'progress',
                    { received: job.received, total: job.total });
                  else return;
                  next(job).catch(() => { if (active === job) send('failed'); });
                };
                const capture = event => {
                  const anchor = event.target instanceof Element && event.target.closest('a[download]');
                  if (!anchor || !anchor.href.startsWith('blob:')) return;
                  event.preventDefault();
                  if (active) {
                    feedback(anchor, 'failed');
                    return;
                  }
                  const controller = new AbortController();
                  const job = active = { anchor, controller, bytes: new Uint8Array(), offset: 0, received: 0 };
                  if ('piikDownload' in anchor.dataset && anchor.isConnected) {
                    job.observer = new MutationObserver(() => {
                      if (active !== job || anchor.isConnected) return;
                      if (job.offered) send('cancelled');
                      else finish(job, 'cancelled');
                    });
                    job.observer.observe(anchor.parentNode, { childList: true });
                  }
                  // Start the request inside the click. The page can revoke the Blob URL next task.
                  fetch(anchor.href, { signal: controller.signal }).then(response => {
                    if (active !== job) return;
                    if (!response.ok || !response.body) throw new Error('blob unavailable');
                    const length = response.headers.get('content-length');
                    job.total = length === null ? null : Number(length);
                    job.reader = response.body.getReader();
                    job.offered = true;
                    send('offer', { name: anchor.download, mime: response.headers.get('content-type'), total: job.total });
                  }).catch(() => { if (active === job) finish(job, 'failed'); });
                };
                document.addEventListener('click', capture, true);
                window.addEventListener('pagehide', () => {
                  document.removeEventListener('click', capture, true);
                  if (active) {
                    if (active.offered) send('cancelled');
                    finish(active);
                  }
                  port.close();
                  delete window.piikNativeDownloads;
                }, { once: true });
                window.piikNativeDownloads = true;
              };
              window.addEventListener('message', connect);
              return true;
            })(%s)
            """;

    private final WebViewActivity activity;
    private final WebView view;
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private WebMessagePort port;
    private Transfer transfer;
    private boolean closed;

    private static final class Transfer {
        final long total;
        Uri destination;
        boolean waiting;
        // The writer thread owns the stream and byte count.
        OutputStream stream;
        long written;
        boolean saved;

        Transfer(long total) {
            this.total = total;
        }
    }

    WebViewDownloads(WebViewActivity activity, WebView view) {
        this.activity = activity;
        this.view = view;
        view.setDownloadListener(this::download);
    }

    void onPageStarted() {
        if (port != null) {
            port.close();
            port = null;
        }
        if (transfer != null) finish(transfer, "cancelled");
    }

    void onPageFinished(String url) {
        Uri origin = origin(url);
        if (closed || port != null || origin == null || !origin.equals(origin(view.getUrl()))) return;
        String key = UUID.randomUUID().toString();
        WebMessagePort[] channel = view.createWebMessageChannel();
        port = channel[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort source, WebMessage message) {
                if (source != port) return;
                try {
                    String data = message.getData();
                    if (data == null || data.length() > CHUNK_SIZE * 4 / 3 + 4096) {
                        throw new IllegalArgumentException("Invalid download message");
                    }
                    receive(new JSONObject(data));
                } catch (JSONException | IllegalArgumentException error) {
                    if (transfer != null) finish(transfer, "failed");
                }
            }
        });
        view.evaluateJavascript(String.format(Locale.ROOT, INSTALL, CHUNK_SIZE, JSONObject.quote(key)), installed -> {
            if (port != channel[0] || !"true".equals(installed)) {
                channel[1].close();
                if (port == channel[0]) onPageStarted();
                return;
            }
            view.postWebMessage(new WebMessage(key, new WebMessagePort[]{ channel[1] }), origin);
        });
    }

    private static Uri origin(String url) {
        if (url == null) return null;
        Uri uri = Uri.parse(url);
        if (!http(uri) || uri.getHost() == null || uri.getUserInfo() != null) return null;
        return Uri.parse(uri.getScheme() + "://" + uri.getEncodedAuthority());
    }

    private static boolean http(Uri uri) {
        return "http".equals(uri.getScheme()) || "https".equals(uri.getScheme());
    }

    private void download(String url, String userAgent, String disposition, String mime, long length) {
        Uri source = Uri.parse(url);
        if (closed) return;
        if (!http(source)) {
            Toast.makeText(activity, NativeStrings.of(activity).getText(R.string.webview_download_failed), Toast.LENGTH_SHORT).show();
            return;
        }
        String name = filename(URLUtil.guessFileName(url, disposition, mime));
        try {
            DownloadManager.Request request = new DownloadManager.Request(source)
                    .setTitle(name)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            if (userAgent != null && !userAgent.trim().isEmpty()) request.addRequestHeader("User-Agent", userAgent);
            DownloadManager manager = activity.getSystemService(DownloadManager.class);
            if (manager == null) throw new IllegalStateException("Download manager unavailable");
            manager.enqueue(request);
        } catch (RuntimeException error) {
            Toast.makeText(activity, NativeStrings.of(activity).getText(R.string.webview_download_failed), Toast.LENGTH_SHORT).show();
        }
    }

    private void receive(JSONObject message) throws JSONException {
        String type = message.getString("type");
        if ("offer".equals(type)) {
            if (transfer != null || !view.isShown() || !view.hasWindowFocus()) {
                send("failed");
                return;
            }
            String name = filename(message.getString("name"));
            String mime = message.optString("mime", BINARY);
            String mediaType = mime.split(";", 2)[0].trim();
            if (!mediaType.matches("[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+")) mediaType = BINARY;
            transfer = new Transfer(message.optLong("total", -1));
            try {
                boolean choosing = activity.chooseSaveDocument(this, new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(mediaType)
                        .putExtra(Intent.EXTRA_TITLE, name));
                if (!choosing) finish(transfer, "failed");
            } catch (RuntimeException error) {
                finish(transfer, "failed");
            }
            return;
        }

        Transfer job = transfer;
        if (job == null) return;
        if ("cancelled".equals(type) || "failed".equals(type)) {
            finish(job, type);
            return;
        }
        if (job.destination == null || job.waiting) { finish(job, "failed"); return; }
        if ("end".equals(type)) {
            write(job, () -> {
                if (job.total >= 0 && job.total != job.written) throw new IOException("Incomplete file");
                job.stream.close();
                job.stream = null;
                job.saved = true;
            }, "saved");
        } else if ("chunk".equals(type)) {
            String encoded = message.getString("data");
            if (encoded.isEmpty() || encoded.length() > CHUNK_SIZE * 4 / 3) {
                finish(job, "failed");
                return;
            }
            write(job, () -> {
                byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
                job.stream.write(bytes);
                job.written += bytes.length;
            }, "next");
        } else {
            finish(job, "failed");
        }
    }

    void onSaveResult(int result, Uri target) {
        Transfer job = transfer;
        if (target == null || !"content".equals(target.getScheme())) {
            finish(job, result == Activity.RESULT_CANCELED ? "cancelled" : "failed");
            return;
        }
        job.destination = target;
        write(job, () -> {
            job.stream = activity.getContentResolver().openOutputStream(target, "w");
            if (job.stream == null) throw new IOException("Document unavailable");
        }, "started");
    }

    @FunctionalInterface
    private interface Write {
        void run() throws IOException;
    }

    private void write(Transfer job, Write work, String success) {
        job.waiting = true;
        writer.execute(() -> {
            String reply;
            try { work.run(); reply = success; }
            catch (IOException | RuntimeException error) { reply = "failed"; }
            String outcome = reply;
            activity.runOnUiThread(() -> {
                if (job != transfer) return;
                job.waiting = false;
                if ("saved".equals(outcome) || "failed".equals(outcome)) finish(job, outcome);
                else send(outcome);
            });
        });
    }

    private void finish(Transfer job, String status) {
        transfer = null;
        activity.retireSaveOwner(this);
        if (!"saved".equals(status) && job.destination != null) {
            writer.execute(() -> {
                // The writer may have closed a complete file before its UI reply ran.
                if (job.saved) return;
                try {
                    if (job.stream != null) job.stream.close();
                } catch (IOException | RuntimeException ignored) {
                    // The incomplete document still needs removal.
                }
                delete(activity, job.destination);
            });
        }
        send(status);
    }

    static void discard(Context context, Uri target) {
        CompletableFuture.runAsync(() -> delete(context, target));
    }

    private static void delete(Context context, Uri target) {
        try {
            DocumentsContract.deleteDocument(context.getContentResolver(), target);
        } catch (IOException | RuntimeException ignored) {
            // Providers can revoke or deny deletion. Never report an incomplete write as saved.
        }
    }

    private void send(String status) {
        if (port != null) port.postMessage(new WebMessage(status));
    }

    private static String filename(String name) {
        String safe = name.replaceAll("[/\\\\\\p{Cntrl}]", "_").trim();
        return safe.isEmpty() || safe.equals(".") || safe.equals("..") ? "download" : safe;
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        view.setDownloadListener(null);
        onPageStarted();
        writer.shutdown();
    }
}
