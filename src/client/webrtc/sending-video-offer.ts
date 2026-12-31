// A viewer adding voice may offer its whole decoder list on an existing picture.
// Chromium can rebuild the sender even if the selected format did not change.
// Keep the agreed video formats on a continuing send-only section. Only reduce
// the incoming offer (RFC 9429 §5.4). Answers remain authoritative.

const payloadLine = /^a=(rtpmap|fmtp|rtcp-fb):(\d+|\*)(?:[ \t]|$)/;
const videoLine = /^m=video (\d+) UDP\/TLS\/RTP\/SAVPF ((?:\d{1,3} )*\d{1,3})$/;

function receivingVideo(section: string) {
  const lines = section.split(/\r?\n/);
  const header = videoLine.exec(lines[0]);
  if (!header || (header[1] === "0" && !lines.includes("a=bundle-only"))
    || lines.some(line => /^a=(rid|simulcast|imageattr):/.test(line))
    || lines.filter(line => /^a=(sendonly|recvonly|inactive|sendrecv)$/.test(line)).join() !== "a=recvonly") return;
  const mids = lines.filter(line => line.startsWith("a=mid:"));
  const pts = header[2].split(" ");
  if (mids.length !== 1 || !mids[0].slice(6) || pts.some(pt => +pt > 127) || new Set(pts).size !== pts.length) return;
  return { mid: mids[0].slice(6), pts, lines };
}

type Video = NonNullable<ReturnType<typeof receivingVideo>>;

// RFC 7798 §7.2.2. A new offer can raise the viewer's HEVC level, which
// clears an explicit encoder selection in Chromium. Limit only this simple
// single-layer form, and only to the level the sender is already using.
function hevcLevel(parameters: string) {
  const fields = parameters.split(";").map(value => value.trim());
  if (fields.length !== 4 || !fields.includes("tx-mode=SRST") || !fields.some(field => /^profile-id=[12]$/.test(field))
    || !fields.some(field => /^tier-flag=[01]$/.test(field))) return;
  const level = fields.find(field => /^level-id=(30|60|63|90|93|120|123|150|153|156|180|183|186)$/.test(field));
  if (!level || (fields.includes("tier-flag=1") && Number(level.slice(9)) < 120)) return;
  return { level, value: Number(level.slice(9)), key: fields.filter(field => field !== level).sort().join(";") };
}

function retainHevcLevel(sender: RTCRtpSender, previous: Video, lines: string[], shared: ReadonlySet<string>) {
  let parameters: RTCRtpSendParameters;
  try { parameters = sender.getParameters(); } catch { return; }
  if (parameters.encodings.length !== 1) return;
  const pin = (parameters.encodings[0] as RTCRtpEncodingParameters & { codec?: RTCRtpCodec }).codec;
  if (pin?.mimeType.toLowerCase() !== "video/h265" || pin.clockRate !== 90000) return;
  const old = hevcLevel(pin.sdpFmtpLine ?? "");
  if (!old) return;
  const matched = parameters.codecs.filter(c => c.mimeType.toLowerCase() === "video/h265" && c.clockRate === pin.clockRate
    && c.sdpFmtpLine === pin.sdpFmtpLine);
  if (matched.length !== 1) return;
  const pt = String(matched[0].payloadType);
  if (shared.has(pt) || !lines.includes("a=rtpmap:" + pt + " H265/90000")) return;
  // The other HEVC profiles can rise in the same offer. Preserve each
  // profile's own committed level, never the active pin's level on another PT.
  for (const id of previous.pts) {
    if (shared.has(id) || !lines.includes("a=rtpmap:" + id + " H265/90000")) continue;
    const prefix = "a=fmtp:" + id + " ";
    const prior = previous.lines.filter(line => line.startsWith(prefix));
    const index = lines.findIndex(line => line.startsWith(prefix));
    if (index < 0 || prior.length !== 1) continue;
    const limit = id === pt ? old : hevcLevel(prior[0].slice(prefix.length));
    const next = hevcLevel(lines[index].slice(prefix.length));
    if (limit && next && next.key === limit.key && next.value > limit.value)
      lines[index] = lines[index].replace(next.level, limit.level);
  }
}

function retainFormats(previous: Video, next: Video, sender: RTCRtpSender, shared: ReadonlySet<string>, newline: string): string | undefined {
  const keep = new Set(previous.pts);
  if (next.pts.filter(pt => keep.has(pt)).join(" ") !== previous.pts.join(" ")) return;
  const lines = next.lines.filter(line => {
    const pt = payloadLine.exec(line)?.[2];
    return !pt || pt === "*" || keep.has(pt);
  });
  // PT alone does not identify a codec. Preserve its parameters, feedback and
  // repair bindings, and pass real changes or partial offers to the browser.
  const signature = (rows: string[]) => rows.filter(line => payloadLine.test(line)).sort().join("\n");
  const original = signature(previous.lines);
  if (signature(lines) !== original) {
    if (!lines.some(line => line.endsWith(" H265/90000"))) return;
    retainHevcLevel(sender, previous, lines, shared);
    if (signature(lines) !== original) return;
  } else if (next.pts.length === keep.size) return;
  const codecs = lines.filter(line => /^a=rtpmap:\d+ /.test(line));
  if (codecs.length !== keep.size || !codecs.some(line => / (?:VP8|H264|AV1|H265)\/90000$/i.test(line))) return;
  lines[0] = [...lines[0].split(" ").slice(0, 3), ...previous.pts].join(" ");
  return lines.join(newline);
}

export function keepSendingVideo(offer: RTCSessionDescriptionInit, pc: RTCPeerConnection,
  confirmed: ReadonlySet<{ readonly transceiver: RTCRtpTransceiver }> | null): RTCSessionDescriptionInit {
  if (offer.type !== "offer" || !offer.sdp || !confirmed?.size || !offer.sdp.includes("m=video ")) return offer;
  const current = pc.currentRemoteDescription?.sdp;
  if (!current) return offer;
  const sending = new Map([...confirmed].map(({ transceiver }) => transceiver).filter(({ mid, direction, currentDirection, sender }) =>
    mid !== null && direction === "sendonly" && currentDirection === "sendonly" && sender.track?.kind === "video"
    && sender.track.readyState === "live").map(tr => [tr.mid, tr.sender]));
  if (!sending.size) return offer;
  // Keep the original bytes of other sections, including extensions and ICE.
  const previous = current.split(/(?=^m=)/m);
  const newline = offer.sdp.includes("\r\n") ? "\r\n" : "\n";
  const sections = offer.sdp.split(/(?=^m=)/m);
  // A bundled PT cannot acquire different parameters in two sections (RFC 8843 §9.1.1).
  const used = new Set<string>(), shared = new Set<string>(), mids = new Set<string>();
  for (const part of sections) {
    for (const [, mid] of part.matchAll(/^a=mid:(\S+)\r?$/gm)) {
      if (mids.has(mid)) return offer;
      mids.add(mid);
    }
    if (!part.startsWith("m=video ")) continue;
    for (const pt of part.split(/\r?\n/, 1)[0].split(/\s+/).slice(3)) {
      if (used.has(pt)) shared.add(pt);
      used.add(pt);
    }
  }
  const sdp = sections.map((part, index) => {
    if (!part.startsWith("m=video ") || !previous[index]) return part;
    const before = receivingVideo(previous[index]);
    if (!before) return part;
    const sender = sending.get(before.mid);
    if (!sender) return part;
    const after = receivingVideo(part);
    if (!after || after.mid !== before.mid) return part;
    return retainFormats(before, after, sender, shared, newline) ?? part;
  }).join("");
  return sdp === offer.sdp ? offer : { type: "offer", sdp };
}
