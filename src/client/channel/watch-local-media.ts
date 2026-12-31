// Check only the container header. The browser still has to decode a video frame.
function webmHeader(bytes: Uint8Array): boolean {
  let at = 4;
  // An EBML ID keeps its length bit. A size omits it.
  const integer = (id: boolean) => {
    const width = Math.clz32(bytes[at] ?? 0) - 23;
    if (width > (id ? 4 : 8) || at + width > bytes.length) return NaN;
    let value = bytes[at++] & (id ? 255 : (1 << (8 - width)) - 1);
    for (let i = 1; i < width; i++) value = value * 256 + bytes[at++];
    return value;
  };
  const size = integer(false), end = at + size;
  if (end > bytes.length) return false;
  let webm = false;
  while (at < end) {
    const id = integer(true), length = integer(false);
    if (!Number.isFinite(id + length) || at + length > end) return false;
    if (id === 0x4282) {
      if (webm || length !== 4 || String.fromCharCode(...bytes.subarray(at, at + length)) !== "webm") return false;
      webm = true;
    }
    at += length;
  }
  return webm;
}

async function readHeader(file: File, signal: AbortSignal, retry = true): Promise<ArrayBuffer> {
  const reader = new FileReader();
  let started = false;
  let abort!: () => void;
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      abort = () => { reader.abort(); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      reader.onloadstart = () => { started = true; };
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file.slice(0, 4096));
    });
  } catch (error) {
    // A provider can fail to reopen the selected file before reading starts.
    // Retry only that first failure, under the original preparation deadline.
    if (!retry || started || signal.aborted || error !== reader.error || reader.error?.name !== "NotReadableError")
      throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
  return readHeader(file, signal, false);
}

export async function watchVideoFile(file: File, signal: AbortSignal): Promise<File> {
  signal.throwIfAborted();
  // QuickTime files with an ISO media header still have to pass the local playback check.
  const declared = file.type === "video/x-m4v" || file.type === "video/quicktime" ? "video/mp4" : file.type;
  if (!file.size || declared && declared !== "video/mp4" && declared !== "video/webm")
    throw new Error("watch_file_unsupported");
  const bytes = new Uint8Array(await readHeader(file, signal));
  signal.throwIfAborted();
  const header = new DataView(bytes.buffer);
  let type: string | undefined;
  if (bytes.length >= 16 && header.getUint32(4) === 0x66747970) {
    const size = header.getUint32(0);
    if (size >= 16 && size <= bytes.length && size % 4 === 0) {
      for (let i = 8; i < size; i += 4) {
        if (i !== 12 && /^(?:isom|iso[2-9]|mp4[12]|avc1|av01|M4V |dash|cmfc|qt  )$/.test(String.fromCharCode(...bytes.subarray(i, i + 4))))
          type = "video/mp4";
      }
    }
  } else if (bytes.length >= 5 && header.getUint32(0) === 0x1a45dfa3 && webmHeader(bytes)) {
    type = "video/webm";
  }
  if (!type || declared && declared !== type) throw new Error("watch_file_unsupported");
  return file.type === type ? file : new File([file], file.name, { type, lastModified: file.lastModified });
}
