import { expect, test } from "vitest";
import { keepSendingVideo } from "../src/client/webrtc/sending-video-offer";

// Chrome 160, synthetic screen: the viewer answers with 17 payloads and later offers 42.
type Format = [pt: number, name: string, parameters?: string];
const hevc = (profile: number) => `level-id=180;profile-id=${profile};tier-flag=0;tx-mode=SRST`;
const avc = (profile: string, mode = 1) => `level-asymmetry-allowed=1;packetization-mode=${mode};profile-level-id=${profile}`;
const pair = (pt: number, codec: string, parameters?: string, rtx = pt + 1): Format[] =>
  [[pt, codec, parameters], [rtx, "rtx", `apt=${pt}`]];
const agreed: Format[] = [
  ...pair(49, "H265", hevc(1)), ...pair(51, "H265", hevc(2)),
  ...pair(102, "H264", avc("42001f")), ...pair(108, "H264", avc("42e01f")),
  ...pair(116, "H264", avc("4d001f")), ...pair(118, "H264", avc("64001f")),
  ...pair(96, "VP8"), ...pair(122, "red"), [124, "ulpfec"],
];
const expanded: Format[] = [
  ...agreed, ...pair(98, "VP9", "profile-id=0"), ...pair(100, "VP9", "profile-id=2"),
  ...pair(35, "VP9", "profile-id=1"), ...pair(37, "VP9", "profile-id=3"),
  ...pair(104, "H264", avc("42001f", 0), 107), ...pair(114, "H264", avc("42e01f", 0)),
  ...pair(39, "H264", avc("4d001f", 0)), ...pair(41, "H264", avc("f4001f")),
  ...pair(43, "H264", avc("f4001f", 0)), ...pair(45, "AV1", "level-idx=5;profile=0;tier=0"),
  ...pair(47, "AV1", "level-idx=5;profile=1;tier=0"), ...pair(120, "H264", avc("64001f", 0)),
  [53, "flexfec-03", "repair-window=10000000"],
];
const audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:voice\r\na=rtpmap:111 opus/48000/2\r\na=sendonly\r\n";
function video(formats: Format[], mid = "screen") {
  return [`m=video 9 UDP/TLS/RTP/SAVPF ${formats.map(([pt]) => pt).join(" ")}`, "a=mid:" + mid, "a=recvonly",
    "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid", "a=rtcp-fb:* transport-cc", "a=ssrc:1234 cname:fixture",
    ...formats.flatMap(([pt, codec, parameters]) => {
      const feedback = ["rtx", "red", "ulpfec"].includes(codec) ? [] : codec === "flexfec-03"
        ? ["goog-remb", "transport-cc"] : ["goog-remb", "transport-cc", "ccm fir", "nack", "nack pli"];
      return [`a=rtpmap:${pt} ${codec}/90000`, ...feedback.map(value => `a=rtcp-fb:${pt} ${value}`),
        ...(parameters ? [`a=fmtp:${pt} ${parameters}`] : [])];
    }), ""].join("\r\n");
}
function fixture(sdp = video(agreed)) {
  const track = { kind: "video", readyState: "live" } as MediaStreamTrack;
  const sender = { track } as RTCRtpSender;
  const section = { mid: "screen", direction: "sendonly", currentDirection: "sendonly", sender };
  const pc = { currentRemoteDescription: { type: "answer", sdp } } as unknown as RTCPeerConnection;
  const confirmed = new Set([{ transceiver: section as RTCRtpTransceiver }]);
  return { section, confirmed, pc, apply: (next: string) => keepSendingVideo({ type: "offer", sdp: next }, pc, confirmed) };
}

test("a new sender reusing a retired MID has no confirmation", () => {
  const { section, confirmed, apply } = fixture();
  confirmed.clear();
  section.sender = { track: section.sender.track } as RTCRtpSender;
  expect(apply(video(expanded)).sdp).toBe(video(expanded));
});

test("replacing a live track keeps its confirmed transceiver", () => {
  const { section, apply } = fixture();
  Object.assign(section.sender, { track: { kind: "video", readyState: "live" } });
  expect(apply(video(expanded)).sdp).toBe(video(agreed));
});

function lowLevelSender() {
  const current = video(agreed).replace("level-id=180", "level-id=123");
  const previous = fixture(current);
  const codec = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: hevc(1).replace("180", "123") };
  const parameters = { encodings: [{ codec }], codecs: [{ ...codec, payloadType: 49 }] };
  Object.assign(previous.section.sender, { getParameters: () => parameters });
  return { ...previous, current, parameters };
}

test("keep the lower pinned HEVC level across consecutive offers without changing another profile", () => {
  const { current, apply } = lowLevelSender();
  for (const formats of [agreed, expanded, expanded]) {
    expect(apply(video(formats)).sdp).toBe(current);
  }
  const lower = video(expanded).replace("level-id=180", "level-id=120");
  expect(apply(lower).sdp).toBe(lower);
});

test("a second HEVC profile rising alongside the pin keeps its own negotiated level", () => {
  const { current, parameters } = lowLevelSender();
  const both = current.replace(hevc(2), hevc(2).replace("180", "150"));
  const { section, apply } = fixture(both);
  Object.assign(section.sender, { getParameters: () => parameters });
  expect(apply(video(expanded)).sdp).toBe(both);
  const lower = video(expanded).replace(hevc(2), hevc(2).replace("180", "120"));
  expect(apply(lower).sdp).toBe(lower);
  const ambiguous = video(expanded).replace(hevc(2), hevc(2) + "\r\na=fmtp:51 " + hevc(2));
  expect(apply(ambiguous).sdp).toBe(ambiguous);
});

test("a change of profile, an ambiguous level or a shared HEVC PT uses normal negotiation", () => {
  const { apply, parameters } = lowLevelSender();
  const original = video(expanded);
  for (const next of [
    original.replace("profile-id=1", "profile-id=2"),
    original.replace("tier-flag=0", "tier-flag=1"),
    original.replace("level-id=180", "level-id=180;max-recv-level-id=186"),
    original.replace("level-id=180", "level-id=180;level-id=150"),
    original.replace("level-id=180", "level-id=999"),
    original + video(agreed, "other"),
    original + video(agreed, "screen"),
    original + "a=rid:high recv pt=49\r\n",
  ]) expect(apply(next).sdp).toBe(next);
  parameters.encodings.length = 0;
  expect(apply(original).sdp).toBe(original);
});

test("a voice renegotiation keeps all negotiated screen formats and the new offer's other lines", () => {
  expect([agreed.length, expanded.length]).toEqual([17, 42]);
  const head = "v=0\r\na=group:BUNDLE voice screen\r\n" + audio;
  const { apply } = fixture(head + video(agreed));
  const next = (formats: Format[]) => head + video(formats).replace("1234", "5678") + "a=x-extension:98\r\na=ice-ufrag:next\r\n";
  expect(apply(next(expanded)).sdp).toBe(next(agreed));
});

test("Firefox bundle-only port zero is active and a separately unconfirmed section stays untouched", () => {
  const bundle = (formats: Format[]) => video(formats).replace("video 9", "video 0").replace("a=recvonly", "a=bundle-only\r\na=recvonly");
  const head = "v=0\r\na=group:BUNDLE voice screen other\r\n" + audio;
  const { apply } = fixture(head + video(agreed) + video(agreed, "other"));
  const next = (formats: Format[]) => (head + bundle(formats) + video(expanded, "other")).replaceAll("\r\n", "\n");
  expect(apply(next(expanded)).sdp).toBe(next(agreed));
});

test.each(["feedback", "parameters", "apt", "codec", "missing MID", "different MID", "reordered", "rejected",
  "sendrecv", "rid", "simulcast", "imageattr", "partial", "moved section", "wildcard"])("passes through a real change or unsupported section: %s", change => {
  const { pc, confirmed } = fixture();
  const original = video(expanded);
  const changes: Record<string, string> = {
    feedback: original.replace("a=rtcp-fb:96 nack pli\r\n", ""),
    parameters: original.replace("42001f", "42002a"),
    apt: original.replace("apt=102", "apt=108"),
    codec: original.replace("96 VP8", "96 VP9"),
    "missing MID": original.replace("a=mid:screen\r\n", ""),
    "different MID": original.replace("mid:screen", "mid:new"),
    reordered: original.replace("49 50 51 52", "51 52 49 50"),
    rejected: original.replace("video 9", "video 0"),
    sendrecv: original.replace("a=recvonly", "a=sendrecv"),
    rid: original + "a=rid:h recv pt=98\r\n",
    simulcast: original + "a=simulcast:recv h;q\r\n",
    imageattr: original + "a=imageattr:98 recv *\r\n",
    partial: video(expanded.slice(2)),
    "moved section": audio + original,
    wildcard: original.replace("a=rtcp-fb:* transport-cc\r\n", ""),
  };
  const offer = { type: "offer" as const, sdp: changes[change] };
  expect(keepSendingVideo(offer, pc, confirmed)).toBe(offer);
});

test.each(["ended", "muted section", "retiring", "unassociated", "audio"])(
  "a confirmed section that no longer sends a live picture takes the whole offer: %s", change => {
    const { section, confirmed, pc } = fixture();
    if (change === "ended") Object.assign(section.sender.track!, { readyState: "ended" });
    if (change === "muted section") section.currentDirection = "inactive";
    if (change === "retiring") section.direction = "stopped";
    if (change === "unassociated") Object.assign(section, { mid: null });
    if (change === "audio") Object.assign(section.sender.track!, { kind: "audio" });
    const offer = { type: "offer" as const, sdp: video(expanded) };
    expect(keepSendingVideo(offer, pc, confirmed)).toBe(offer);
  },
);

test("only the committed remote description can authorize narrowing, never a pending offer or answer", () => {
  const { pc, confirmed } = fixture();
  const sdp = video(expanded), answer = { type: "answer" as const, sdp }, offer = { type: "offer" as const, sdp };
  expect(keepSendingVideo(answer, pc, confirmed)).toBe(answer);
  expect(keepSendingVideo(offer, pc, null)).toBe(offer);
  Object.assign(pc, { pendingRemoteDescription: pc.currentRemoteDescription, currentRemoteDescription: null });
  expect(keepSendingVideo(offer, pc, confirmed)).toBe(offer);
});

test("unrecognized negotiated media alone cannot justify removing the viewer's other formats", () => {
  const unknown = pair(100, "future-video");
  const { apply } = fixture(video(unknown));
  const next = video([...unknown, ...agreed]);
  expect(apply(next).sdp).toBe(next);
});

test("independent sending sections each keep their own payload set across an audio change", () => {
  const low = pair(96, "VP8"), high = pair(102, "H264", avc("42001f"));
  const { apply, section, confirmed } = fixture(video(low) + audio + video(high, "other"));
  confirmed.add({ transceiver: { ...section, mid: "other" } as RTCRtpTransceiver });
  const updated = audio.replace("sendonly", "inactive");
  expect(apply(video(expanded) + updated + video(expanded, "other")).sdp)
    .toBe(video(low) + updated + video(high, "other"));
});

test("a Chrome voice offer cannot introduce Firefox 155's dangling video feedback on two VP8 senders", () => {
  const vp8: Format[] = [...pair(120, "VP8", undefined, 124), [123, "ulpfec"], ...pair(122, "red", undefined, 119)];
  const more = [...vp8, ...pair(98, "VP9"), ...pair(102, "H264", avc("42001f")),
    ...pair(108, "H264", avc("42e01f")), ...pair(45, "AV1")];
  const two = (formats: Format[]) => video(formats) + video(formats, "other");
  const { apply, section, confirmed } = fixture(two(vp8));
  const other = { transceiver: { ...section, mid: "other" } as RTCRtpTransceiver };
  confirmed.add(other);

  // Firefox can answer with only the negotiated VP8 and repair payloads
  // while emitting five feedback attributes for each extra primary in the offer.
  const extraFeedback = (sdp: string) => sdp.split(/(?=^m=video )/m).map(part =>
    (part.match(/^a=rtcp-fb:(?:98|102|108|45) /gm) ?? []).length);
  const offer = two(more) + audio;
  expect(extraFeedback(offer)).toEqual([20, 20]);
  const answerInput = apply(offer).sdp!;
  expect(extraFeedback(answerInput)).toEqual([0, 0]);
  expect(answerInput).toBe(two(vp8) + audio);

  // An unconfirmed sender keeps the full offer without disabling its sibling's protection.
  confirmed.delete(other);
  expect(extraFeedback(apply(offer).sdp!)).toEqual([0, 20]);
});
