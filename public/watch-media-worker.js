// Only media fetches use this worker. Business state and resources stay in the requesting page.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/__watch-media/")) return;
  event.respondWith(serve(event, url));
});

async function serve(event, url) {
  if (!["GET", "HEAD"].includes(event.request.method) || !["", "video", "audio", "track"].includes(event.request.destination) || !event.clientId) return new Response(null, { status: 403 });
  const parts = url.pathname.slice("/__watch-media/".length).split("/");
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (parts.length !== 2 || !parts.every(part => uuid.test(part))) return new Response(null, { status: 404 });
  const client = await self.clients.get(event.clientId);
  if (!client || new URL(client.url).origin !== self.location.origin) return new Response(null, { status: 403 });
  if (event.request.signal.aborted) return new Response(null, { status: 410 });
  const { port1: port, port2 } = new MessageChannel();
  const pending = new Map();
  let sequence = 0, closed = false;
  const close = () => {
    if (closed) return;
    closed = true; port.postMessage({ type: "cancel" }); port.close();
    for (const current of pending.values()) current.reject(new Error("watch_media_failed"));
    pending.clear();
    event.request.signal.removeEventListener("abort", close);
  };
  const rpc = data => new Promise((resolve, reject) => {
    if (closed) { reject(new Error("watch_media_failed")); return; }
    const id = ++sequence;
    // The page's reader owns route readiness and response timing. Fetch/port cancellation owns this wait.
    pending.set(id, { resolve, reject });
    port.postMessage({ ...data, id });
  });
  port.onmessage = ({ data }) => {
    if (data.error) { close(); return; }
    const current = pending.get(data.id);
    if (!current) return;
    pending.delete(data.id);
    current.resolve(data);
  };
  event.request.signal.addEventListener("abort", close, { once: true });
  client.postMessage({ type: "watch_resource_open", leaseId: parts[0], resourceId: parts[1] }, [port2]);
  try {
    const range = event.request.method === "GET" ? event.request.headers.get("range") : null;
    const match = range && /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = match && match[1] ? Number(match[1]) : 0;
    const requestedEnd = match && match[2] ? Number(match[2]) : Infinity;
    const maxLength = Math.min(requestedEnd - start + 1, Number.MAX_SAFE_INTEGER - start);
    const prefix = event.request.method === "GET" && (!range || match?.[1]) && Number.isSafeInteger(start) && maxLength > 0;
    const requestedLength = Number.isSafeInteger(maxLength) ? maxLength : undefined;
    const first = await rpc(prefix
      ? (requestedLength !== undefined ? { type: "read", offset: start, length: requestedLength } : { type: "read", offset: start })
      : { type: "stat" });
    const { size, mimeType, window, chunkSize } = first;
    if (!Number.isSafeInteger(size) || size < 0 || typeof mimeType !== "string"
      || !Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new Error("watch_media_failed");
    let end = size - 1;
    const headers = { "Content-Type": mimeType, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    if (range) {
      if (!match || (!match[1] && !match[2])) { close(); return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } }); }
      if (match[1]) end = Math.min(requestedEnd, end);
      else { const suffix = Number(match[2]); start = suffix > 0 ? Math.max(0, size - suffix) : size; }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) { close(); return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } }); }
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = String(end - start + 1);
    if (event.request.method === "HEAD" || size === 0) { close(); return new Response(null, { status: 200, headers }); }
    let position = start;
    const windows = [];
    if (prefix) {
      if (!(first.bytes instanceof ArrayBuffer) || first.bytes.byteLength !== Math.min(chunkSize, maxLength, end - start + 1)) throw new Error("watch_media_failed");
      windows.push(Promise.resolve(new Uint8Array(first.bytes)));
      position += first.bytes.byteLength;
    }
    const fill = () => {
      while (!closed && windows.length < window && position <= end) {
        const length = Math.min(chunkSize, end - position + 1);
        const reading = rpc({ type: "read", offset: position, length }).then(({ bytes }) => {
          if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== length) throw new Error("watch_media_failed");
          return new Uint8Array(bytes);
        });
        // A later window may fail before the consumer reaches it.
        void reading.catch(() => {});
        windows.push(reading); position += length;
      }
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          fill();
          const bytes = await windows[0]; windows.shift();
          // Closing a lease rejects pending reads, but its prefix may already have resolved.
          if (closed) throw new Error("watch_media_failed");
          controller.enqueue(bytes);
          if (!windows.length && position > end) { controller.close(); close(); }
        } catch (error) { controller.error(error); close(); }
      },
      cancel() { close(); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: range ? 206 : 200, headers });
  } catch { close(); return new Response(null, { status: 410 }); }
}
