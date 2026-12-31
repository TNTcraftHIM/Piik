import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { cleanupRun, launchChrome } from "../scripts/browser-gate-harness";
import { parseVideoGateSize } from "../scripts/media-gate-geometry";

it("accepts numeric gate sizes and rejects malformed sources", () => {
  expect(parseVideoGateSize("3840x2160")).toEqual({ width: 3840, height: 2160 });
  expect(parseVideoGateSize("2160x3840")).toEqual({ width: 2160, height: 3840 });
  expect(parseVideoGateSize("960x600")).toEqual({ width: 960, height: 600 });
  expect(parseVideoGateSize("8192x8192")).toEqual({ width: 8192, height: 8192 });
  for (const value of ["", "1920", "1920x1080x2", "4.5x4", "0x1080", "1921x1080"]) {
    expect(() => parseVideoGateSize(value)).toThrow("WIDTHxHEIGHT");
  }
});

it.each(["Chrome", "shaper"])("cleans local pool startup after %s fails", async phase => {
  const { createServer } = await import("node:http");
  const { createSocket } = await import("node:dgram");
  const sockets: ReturnType<typeof createSocket>[] = [];
  const closed = new Set<ReturnType<typeof createSocket>>();
  const servers: ReturnType<typeof createServer>[] = [];
  const cleanup = vi.fn(async (resources: { server: { close(): Promise<void> } }) => {
    await resources.server.close();
    return { browserExited: true, serverClosed: true, portsClosed: true, profileRemoved: true };
  });
  vi.doMock("node:http", () => ({ createServer: (...args: Parameters<typeof createServer>) => {
    const server = createServer(...args); servers.push(server); return server;
  } }));
  vi.doMock("node:fs/promises", () => ({ mkdir: vi.fn(), writeFile: vi.fn(), mkdtemp: async () => "fixture-profile" }));
  vi.doMock("esbuild", () => ({ build: async () => ({ outputFiles: [{ contents: Buffer.from("fixture") }] }) }));
  vi.doMock("node:dgram", () => ({ createSocket: () => {
    const socket = createSocket("udp4");
    if (sockets.length) vi.spyOn(socket, "bind").mockImplementation(() => {
      queueMicrotask(() => socket.emit("error", new Error("shaper bind failed")));
      return socket;
    });
    sockets.push(socket);
    socket.once("close", () => closed.add(socket));
    return socket;
  } }));
  vi.doMock("../scripts/browser-gate-harness", async () => ({
    ...await vi.importActual<typeof import("../scripts/browser-gate-harness")>("../scripts/browser-gate-harness"),
    cleanupRun: cleanup,
    launchChrome: async () => { throw Object.assign(new Error("missing Chrome"), { code: "ENOENT" }); },
  }));
  const argv = process.argv, exitCode = process.exitCode;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    process.argv = [process.execPath, "browser-local-pool-probe.ts", "carrier", ...(phase === "shaper" ? ["--network"] : [])];
    vi.resetModules();
    await import("../scripts/browser-local-pool-probe");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(servers.every(server => !server.listening)).toBe(true);
    expect(process.exitCode).toBe(1);
    if (phase === "shaper") {
      expect(JSON.parse(output.mock.calls[0][0]).error).toBe("Error: shaper bind failed");
      expect(closed).toEqual(new Set(sockets));
    }
  } finally {
    for (const socket of sockets) if (!closed.has(socket)) socket.close();
    for (const server of servers) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    process.argv = argv; process.exitCode = exitCode; output.mockRestore();
    for (const module of ["node:http", "node:dgram", "node:fs/promises", "esbuild", "../scripts/browser-gate-harness"]) vi.doUnmock(module);
    vi.resetModules();
  }
});

it("reports a missing browser executable through awaited startup", async () => {
  await expect(launchChrome(join(import.meta.dirname, "missing-browser.exe"), 9222,
    join(import.meta.dirname, "unused-profile"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("accepts repeated retirement of an absent gate profile", async () => {
  const resources = { cdp: null, chrome: null, server: null,
    profile: join(import.meta.dirname, "absent-gate-profile"), ports: [] };
  expect((await cleanupRun(resources)).profileRemoved).toBe(true);
  expect((await cleanupRun(resources)).profileRemoved).toBe(true);
});

async function poolWindows(snapshots: object[], monitors: object[] = []) {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "piik-pool-summary-"));
  try {
    const input = join(dir, "probe.json");
    writeFileSync(input, JSON.stringify({ snapshots, monitors, cleanup: { browserExited: true } }));
    const output = execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/browser-local-pool-summary.mjs"), input],
      { encoding: "utf8", windowsHide: true });
    return JSON.parse(output).phases;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("measures pool counters only across continuous video samples", async () => {
  const video = { type: "outbound-rtp", kind: "video", id: "sender", codecId: "h264", ssrc: 1, frameWidth: 1920, frameHeight: 1080 };
  const first = { ...video, timestamp: 100, framesEncoded: 5, bytesSent: 800, qpSum: 50 };
  const second = { ...video, timestamp: 600, framesEncoded: 7, bytesSent: 1800, qpSum: 110 };
  const edge = (...send: object[]) => ({ send, receive: [] });
  const reports = (id: string, reportsSent: number, framesDecoded: number) => [
    { ...first, type: "inbound-rtp", timestamp: 100 * framesDecoded, framesDecoded },
    { type: "remote-outbound-rtp", id, reportsSent },
  ];
  const baseline = edge(first);
  const carrier = { ...edge({ ...second, frameWidth: 16, frameHeight: 16 }), carrier: true,
    details: { frameWidth: 1280, frameHeight: 720 }, receive: reports("a", 7, 12) };
  const snapshots = [
    { at: 0, stats: {
      cachedReceiver: { send: [], receive: reports("a", 5, 10) }, quiet: { send: [], receive: reports("a", 5, 10) },
      received: { send: [], receive: reports("a", 5, 10) }, replaced: { send: [], receive: reports("a", 7, 20) },
      old: edge({ ...first, timestamp: undefined }), source: edge({ ...first, mediaSourceId: "window" }),
      stable: baseline, idle: baseline, cached: baseline, other: baseline, reset: baseline,
      resized: baseline, noDimensions: baseline, encoder: baseline, missingChanges: baseline,
      roundTrip: edge({ ...first, qualityLimitationResolutionChanges: 0 }),
      missing: edge({ ...first, qpSum: undefined }), multiple: baseline, changed: baseline, swapped: baseline } },
    { at: 1000, stats: {
      cachedReceiver: { send: [], receive: reports("a", 5, 10) }, quiet: { send: [], receive: reports("a", 5, 12) },
      received: { send: [], receive: reports("a", 7, 12) }, replaced: { send: [], receive: reports("b", 9, 2) },
      old: edge({ ...second, timestamp: undefined }), source: edge({ ...second, mediaSourceId: "display" }),
      stable: edge(second), idle: edge({ ...first, timestamp: 600 }), carrier,
      resized: edge({ ...second, frameWidth: 1280, frameHeight: 720 }),
      noDimensions: edge({ ...second, frameHeight: undefined }),
      encoder: edge({ ...second, encoderImplementation: "other" }),
      missingChanges: edge({ ...second, qualityLimitationResolutionChanges: 0 }),
      roundTrip: edge({ ...second, qualityLimitationResolutionChanges: 2 }),
      cached: baseline, other: edge({ ...second, id: "other" }), reset: edge({ ...second, qpSum: 10, bytesSent: 0 }),
      missing: edge(second), multiple: edge(second, { ...second, id: "extra" }),
      changed: edge({ ...second, codecId: "av1" }), swapped: edge({ ...second, ssrc: 2 }), joined: edge(second) } },
  ];
  const [{ edges }] = await poolWindows(snapshots);
  expect(edges.stable).toMatchObject({ encoded: 2, meanQp: 30, kbps: 16, decoded: null, rawEncoderSize: [1920, 1080] });
  expect(edges.carrier).toMatchObject({
    carrier: true, rawEncoderSize: [16, 16], details: carrier.details, receive: [1920, 1080],
  });
  for (const role of ["resized", "noDimensions", "encoder", "missingChanges", "roundTrip"]) {
    expect(edges[role], role).toMatchObject({ encoded: 2, meanQp: null, kbps: 16 });
  }
  expect(edges.idle).toMatchObject({ encoded: 0, meanQp: null, kbps: 0 });
  expect(edges.reset).toMatchObject({ encoded: 2, meanQp: null, kbps: null });
  expect(edges.missing).toMatchObject({ encoded: 2, meanQp: null });
  expect(edges.cachedReceiver).toMatchObject({ decoded: null, senderReports: null });
  expect(edges.quiet).toMatchObject({ decoded: 2, senderReports: 0 });
  expect(edges.received).toMatchObject({ decoded: 2, senderReports: 2 });
  expect(edges.replaced).toMatchObject({ decoded: null, senderReports: null });
  for (const role of ["source", "old", "cached", "other", "multiple", "changed", "swapped", "joined"]) {
    expect(edges[role], role).toMatchObject({ encoded: null, meanQp: null, kbps: null });
  }
});

it("keeps a complete presentation gap across pool windows only for consecutive visible frames", async () => {
  const frame = (at: number, presentedFrames: number, segment: number | null = 1) =>
    ({ at, presentationTime: at, presentedFrames, segment });
  const a = frame(43851.3, 10), b = frame(44430.2, 11);
  const snapshots = [43700, 44056, 44600, 45000, 45200].map(at => ({ at, stats: {} }));
  const windows = await poolWindows(snapshots, [
    { role: "visible", samples: [a, b] },
    { role: "multi", samples: [a, frame(45000, 11)] },
    { role: "edge", samples: [frame(44056, 1), frame(44600, 2)] },
    { role: "lateClock", samples: [a, frame(44900, 11), { ...frame(44100, 12), at: 45010 }, { ...frame(44200, 13), at: 45020 }] },
    { role: "outside", samples: [frame(43699, 1), frame(44055, 2)] },
    { role: "incomplete", samples: [a, { at: 44100 }, b] },
    { role: "unsafe", samples: [frame(43800, Number.MAX_SAFE_INTEGER), frame(44200, Number.MAX_SAFE_INTEGER + 1)] },
    { role: "longer", samples: [frame(44040, 1), frame(44080, 2), frame(44580, 3)] },
    { role: "delayed", samples: [a, { ...b, at: 44610 }] },
    { role: "changed", samples: [a, { ...b, segment: 2 }] },
    { role: "hidden", samples: [a, frame(44100, 11, null), frame(44430.2, 12)] },
    { role: "skipped", samples: [a, frame(44430.2, 12)] },
    { role: "legacy", samples: [{ at: a.at }, { at: b.at }] },
    { role: "empty", samples: [] },
    { role: "zero", samples: [frame(44000, 0), frame(44100, 1)] },
  ]);
  const [before, after, third, fourth] = windows.map((phase: { viewers: object }) => phase.viewers);
  expect(before.visible.maxGapMs).toBeCloseTo(204.7);
  expect(after.visible.maxGapMs).toBeCloseTo(374.2);
  expect(before.visible.maxPresentationGap).toBeNull();
  expect(after.visible.maxPresentationGap).toMatchObject({ startMs: a.at, endMs: b.at, crossedAtMs: [44056] });
  expect(after.visible.maxPresentationGap.durationMs).toBeCloseTo(578.9);
  expect(after.visible.crossingPresentationGap).toEqual(after.visible.maxPresentationGap);
  expect(after.longer.crossingPresentationGap).toEqual({ startMs: 44040, endMs: 44080, durationMs: 40, crossedAtMs: [44056] });
  expect(after.longer.maxPresentationGap).toEqual({ startMs: 44080, endMs: 44580, durationMs: 500, crossedAtMs: [] });
  expect(after.delayed.maxPresentationGap).toEqual(after.visible.maxPresentationGap);
  expect(after.delayed.rendered).toBe(0);
  expect(third.delayed.rendered).toBe(1);
  expect(after.multi.maxPresentationGap).toBeNull();
  expect(third.multi.crossingPresentationGap).toMatchObject({ endMs: 45000, crossedAtMs: [44056, 44600] });
  expect(fourth.multi.maxPresentationGap).toBeNull();
  expect(after.edge.maxPresentationGap).toEqual({ startMs: 44056, endMs: 44600, durationMs: 544, crossedAtMs: [] });
  expect(after.edge.crossingPresentationGap).toBeNull();
  expect(after.lateClock.maxPresentationGap.durationMs).toBe(100);
  expect(fourth.lateClock.rendered).toBe(2);
  expect(before.outside.maxPresentationGap).toBeNull();
  for (const role of ["changed", "hidden", "skipped", "legacy", "empty", "incomplete", "unsafe", "zero"]) {
    expect(after[role].maxPresentationGap, role).toBeNull();
  }
});
