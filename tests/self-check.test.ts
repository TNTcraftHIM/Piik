import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUG_REPORT_FIELD_IDS,
  BUG_REPORT_TEMPLATE,
  GITHUB_BUG_REPORT_URL,
  buildBugReportIssueUrl,
  detectFeedbackEnvironment,
  formatBuildVersion,
  formatFeedbackSummary,
  formatSelfCheckSummary,
  type FeedbackClient,
} from "../src/client/lib/feedback-issue";
import type { ChannelHelpTopic } from "../src/client/ui/diagnosis";
import { currentSiteHealth } from "../src/client/channel/site-health";
import { runSelfCheck } from "../src/client/lib/self-check";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { en } from "../src/client/locales/en";

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static behavior: ((pc: FakePeerConnection) => void) | null = null;
  static constructError: Error | null = null;
  static offerError: Error | null = null;

  readonly config: RTCConfiguration | undefined;
  iceGatheringState: RTCIceGatheringState = "new";
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onicegatheringstatechange: ((event: Event) => void) | null = null;
  closed = false;
  createdChannels: string[] = [];

  constructor(config?: RTCConfiguration) {
    if (FakePeerConnection.constructError) {
      throw FakePeerConnection.constructError;
    }
    this.config = config;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label: string) {
    this.createdChannels.push(label);
    return {} as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (FakePeerConnection.offerError) throw FakePeerConnection.offerError;
    return { type: "offer", sdp: "v=0\r\n" };
  }

  async setLocalDescription(_desc?: RTCSessionDescriptionInit): Promise<void> {
    this.iceGatheringState = "gathering";
    FakePeerConnection.behavior?.(this);
  }

  emitCandidate(candidate: Partial<RTCIceCandidate> | null) {
    this.onicecandidate?.({ candidate } as RTCPeerConnectionIceEvent);
  }

  completeGathering() {
    this.iceGatheringState = "complete";
    this.onicegatheringstatechange?.(new Event("icegatheringstatechange"));
    this.emitCandidate(null);
  }

  close() {
    this.closed = true;
  }
}

describe("GitHub Issue Form templates", () => {
  it("replaces bug_report.md with bug_report.yml using prefillable text fields and keeps blank fallback", () => {
    const templateDir = new URL("../.github/ISSUE_TEMPLATE/", import.meta.url);
    expect(existsSync(new URL("bug_report.md", templateDir))).toBe(false);

    const form = readFileSync(new URL("bug_report.yml", templateDir), "utf8");
    const fields = new Map<string, string>();
    for (const match of form.matchAll(/-\s+type:\s*(\w+)\r?\n\s+id:\s*([A-Za-z0-9_-]+)/g)) {
      fields.set(match[2]!, match[1]!);
    }
    for (const id of Object.values(BUG_REPORT_FIELD_IDS)) {
      expect(fields.get(id), `field ${id}`).toMatch(/^(?:input|textarea)$/);
    }
    expect(form).not.toMatch(/type:\s*dropdown/);
    expect(form).toContain("https://piik.tv/docs/troubleshooting.html");

    const config = readFileSync(new URL("config.yml", templateDir), "utf8");
    expect(config).toContain("blank_issues_enabled: true");
    expect(config).toContain("https://piik.tv/docs/troubleshooting.html");
  });
});

beforeEach(() => {
  FakePeerConnection.instances = [];
  FakePeerConnection.behavior = pc => { pc.completeGathering(); };
  FakePeerConnection.constructError = FakePeerConnection.offerError = null;
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("location", new URL("https://site.invalid"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("piik-channel")));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const open = new AbortController().signal;

describe("runSelfCheck", () => {
  it("classifies the channel's ICE servers without exposing them", async () => {
    const mode = async (iceServers?: RTCIceServer[]) =>
      (await runSelfCheck({ channelConnection: "connected", iceServers }, open)).iceGathering.configMode;
    expect(await mode()).toBe("none");
    expect(await mode([])).toBe("local-only");
    expect(await mode([{ urls: "stun:lan-stun.local:3478" }])).toBe("stun");
    expect(await mode([{ urls: "turn:lan-turn.local:3478" }])).toBe("turn");

    const both = await runSelfCheck({ channelConnection: "connected", iceServers: [
      { urls: "stun:stun.example.invalid:3478" },
      { urls: ["turns:turn.example.invalid:5349?transport=tcp"], username: "secret-user", credential: "secret-pass" },
    ] }, open);
    expect(both.iceGathering.configMode).toBe("stun-and-turn");
    expect(JSON.stringify(both)).not.toMatch(/example\.invalid|secret-user|secret-pass|3478|5349/);
  });

  it("keeps the last App port for export without reporting a pending connection after exit", async () => {
    const scope = { channelConnection: "connected" as const, appPort: 39001, appConnected: false, appControlConnected: false };
    expect((await runSelfCheck(scope, open)).app.status).toBe("not-connected");
    const pending = await runSelfCheck({ ...scope, appControlConnected: true }, open);
    expect(pending.app.status).toBe("reused-pending");
    expect(pending.suggestedTopics).toContain("appConnection");
    // A lost App is the channel's own error and brings its own guide.
    expect((await runSelfCheck({ ...scope, channelError: "app_disconnected" }, open)).suggestedTopics).toContain("appConnection");
  });

  it("does not start queued requests or an offer after the caller has already closed the check", async () => {
    const controller = new AbortController();
    const request = vi.fn();
    vi.stubGlobal("location", new URL("https://site.invalid"));
    vi.stubGlobal("fetch", request);
    const pending = runSelfCheck({ channelConnection: "closed" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances.every(pc => pc.closed && !pc.createdChannels.length)).toBe(true);
  });

  it.each([
    ["busy", "busy", "channel.siteEntry.tunnelBusy"],
    [null, "unavailable", "client.bookmarks.serviceUnavailable"],
  ] as const)("reports a 503 with marker %s consistently in feedback", async (marker, status, copy) => {
    vi.stubGlobal("location", new URL("https://site.invalid/"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {
      status: 503, headers: marker ? { "Piik-Tunnel-Status": marker } : undefined,
    })));
    const selfCheck = await runSelfCheck({ channelConnection: "reconnecting" }, open);
    expect(selfCheck.channel.siteStatus).toBe(status);
    expect(formatSelfCheckSummary(selfCheck)).toContain("site-check=" + status);
    const summary = formatFeedbackSummary({ selfCheck }, key => en[key]!);
    expect(summary).toContain(en[copy]);
    expect(summary).not.toContain(en["report.check.siteUnreachable"]);
  });

  it.each([
    [503, "busy", "busy", "channel.siteEntry.tunnelBusy"],
    [503, null, "unavailable", "client.bookmarks.serviceUnavailable"],
    [404, "offline", "offline", "client.bookmarks.channelOffline"],
  ] as const)("keeps HTTP %i (%s) separate from the open socket", async (code, marker, status, copy) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {
      status: code, headers: marker ? { "Piik-Tunnel-Status": marker } : undefined,
    })));
    const selfCheck = await runSelfCheck({ channelConnection: "connected" }, open);
    expect(selfCheck.channel).toEqual({ connection: "connected", siteStatus: status });
    expect(selfCheck.suggestedTopics).toContain("site");
    expect(formatFeedbackSummary({ selfCheck }, key => en[key]!)).toContain(en["connection.siteService"] + " · " + en[copy]);
  });

  it("shares an in-flight connection help probe and keeps checking if help closes", async () => {
    const help = new AbortController();
    let reply!: (response: Response) => void;
    const fetch = vi.fn((_url: URL, { signal }: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
      reply = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const first = currentSiteHealth(help.signal);
    const check = runSelfCheck({ channelConnection: "connected" }, open);
    await Promise.resolve();
    help.abort();
    reply(new Response("piik-channel"));
    await first;
    expect((await check).channel.siteStatus).toBe("reused-connected");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reuses live channel connection, live App state, and channel ICE servers without adding public servers", async () => {
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", type: "host", protocol: "udp" });
      pc.emitCandidate({ candidate: "candidate:2 1 udp 1686052607 203.0.113.9 62000 typ srflx raddr 192.168.1.42 rport 54321", type: "srflx", protocol: "udp" });
      pc.completeGathering();
    };
    const channelIce: RTCIceServer[] = [{ urls: "stun:selfhosted.invalid:3478" }];

    const result = await runSelfCheck({
      channelConnection: "connected",
      appConnected: true,
      iceServers: channelIce,
    }, open);

    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]!.config?.iceServers).toEqual(channelIce);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
    expect(result.channel.siteStatus).toBe("reused-connected");
    expect(result.app.status).toBe("reused-connected");
    expect(result.iceGathering).toEqual({
      configMode: "stun",
      outcome: "external-candidates",
      observed: { host: true, srflx: true, prflx: false, relay: false, udp: true, tcp: false },
      gatheringComplete: true,
    });
    expect(result.suggestedTopics).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/192\.168\.1\.42|203\.0\.113\.9|54321|62000|selfhosted\.invalid/);

    // The clock's own digits can happen to spell a port.
    const exported = (await exportBrowserDebug()).replace(/"elapsedMs": [\d.e-]+/g, "");
    expect(exported).toContain('"event": "self-check-completed"');
    expect(exported).not.toMatch(/192\.168\.1\.42|203\.0\.113\.9|54321|62000|selfhosted\.invalid/);
  });

  it("respects local-only empty iceServers and never injects external STUN servers", async () => {
    FakePeerConnection.behavior = (pc) => {
      // Older engines expose only the SDP candidate text.
      pc.emitCandidate({ candidate: "candidate:1 1 tcp 1518280447 10.0.0.5 9 typ host tcptype active" });
      pc.completeGathering();
    };

    const result = await runSelfCheck({ channelConnection: "connected", iceServers: [] }, open);

    expect(FakePeerConnection.instances[0]!.config?.iceServers).toEqual([]);
    expect(result.iceGathering.configMode).toBe("local-only");
    expect(result.iceGathering.outcome).toBe("local-candidates-only");
    expect(result.iceGathering.observed).toMatchObject({ host: true, srflx: false, relay: false, tcp: true });
    expect(result.suggestedTopics).toEqual([]);
  });

  it("does not call a channel connected that stopped answering before its socket noticed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const result = await runSelfCheck({ channelConnection: "connected" }, open);
    expect(result.channel).toEqual({ connection: "connected", siteStatus: "unreachable" });
    expect(result.suggestedTopics).toContain("site");
  });

  it("checks same-origin /healthz and gives neutral gathering-incomplete on timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let external = false;
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.0.2 50000 typ host" });
      if (external) pc.emitCandidate({ candidate: "candidate:2 1 udp 1686052607 203.0.113.9 62000 typ srflx raddr 192.168.0.2 rport 50000" });
      // Do not complete gathering; let the limit answer.
    };
    vi.stubGlobal("location", new URL("https://site.invalid"));
    const request = vi.fn().mockResolvedValueOnce(new Response("piik-channel")).mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", request);
    const answered = vi.fn();
    const check = () => runSelfCheck({ channelConnection: "closed", iceServers: [{ urls: "stun:configured.invalid:3478" }] }, open);

    const pending = check();
    void pending.then(answered);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(new URL("https://site.invalid/healthz"), expect.objectContaining({ credentials: "omit" }));
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
    expect(result.channel.siteStatus).toBe("responded");
    expect(result.iceGathering.outcome).toBe("gathering-incomplete");
    expect(result.iceGathering.gatheringComplete).toBe(false);
    expect(result.suggestedTopics).toEqual(["site"]);

    // An address found in time counts although gathering never ended.
    external = true;
    const found = check();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await found).channel.siteStatus).toBe("unreachable");
    expect((await found).suggestedTopics).toEqual(["site"]);
    expect((await found).iceGathering).toMatchObject({ outcome: "external-candidates", gatheringComplete: false });
  });

  it("closes RTCPeerConnection immediately and rejects when aborted", async () => {
    FakePeerConnection.behavior = () => {};
    const controller = new AbortController();

    const pending = runSelfCheck({ channelConnection: "connected" }, controller.signal);

    await Promise.resolve();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(pending).rejects.toThrow("Cancelled");
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
  });

  it.each(["close", "timeout"])("keeps the site check's cancellation and deadline after ICE completes (%s)", async action => {
    vi.stubGlobal("location", new URL("https://site.invalid"));
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const request = vi.fn((_url: URL, { signal }: { signal: AbortSignal }) => new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", request);
    try {
      FakePeerConnection.behavior = pc => {
        pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.0.2 50000 typ host" });
        pc.completeGathering();
      };
      const pending = runSelfCheck({ channelConnection: "closed", iceServers: [] }, caller.signal);
      await vi.waitFor(() => expect(FakePeerConnection.instances[0]?.closed).toBe(true));
      expect(request).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
      if (action === "close") {
        caller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      } else {
        deadline.abort();
        const result = await pending;
        expect(result.channel.siteStatus).toBe("unreachable");
        expect(result.app.status).toBe("not-connected");
        expect(result.iceGathering.outcome).toBe("local-candidates-only");
      }
    } finally { timeout.mockRestore(); }
  });

  it.each(["constructError", "offerError"] as const)("distinguishes ICE setup failure (%s) from missing RTCPeerConnection", async failure => {
    FakePeerConnection[failure] = new SyntaxError("Invalid ICE server URL");
    const setupFailed = await runSelfCheck({ channelConnection: "connected", iceServers: [{ urls: "invalid:url" }] }, open);
    expect(setupFailed.page.webrtc).toBe(true);
    expect(setupFailed.iceGathering.outcome).toBe("gathering-start-failed");
    expect(setupFailed.suggestedTopics).toEqual([]);

    vi.stubGlobal("RTCPeerConnection", undefined);
    const missingWebrtc = await runSelfCheck({ channelConnection: "connected" }, open);
    expect(missingWebrtc.page.webrtc).toBe(false);
    expect(missingWebrtc.iceGathering.outcome).toBe("webrtc-unavailable");
    expect(missingWebrtc.suggestedTopics).toEqual(["webrtcBlocked"]);
  });
});

describe("feedback issue URL and copyable summary", () => {
  it("prefills only allowlisted non-private fields and strips raw UA, URLs, IPs, ports, and tokens", () => {
    const adversarialNav = {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; https://secret.piik.local:8443/room/abc#invite=tok_123; 192.168.1.9:51731) AppleWebKit/537.36 Chrome/136.0.7103.60 Safari/537.36",
    };
    const url = new URL(buildBugReportIssueUrl({
      version: "3.2.0",
      revision: "85fc887c7540e1df464bc84e391db111bf1532e4",
      client: "browser-app",
      topic: "picture",
      navigator: adversarialNav,
    }));

    expect(`${url.origin}${url.pathname}`).toBe(GITHUB_BUG_REPORT_URL);
    expect(url.searchParams.get("template")).toBe(BUG_REPORT_TEMPLATE);
    expect(url.searchParams.get("version")).toBe("v3.2.0 (85fc887)");
    expect(url.searchParams.get("client")).toBe("Browser + Piik App");
    expect(url.searchParams.get("environment")).toBe("Windows / Chrome 136");
    expect(url.searchParams.get("symptom")).toBe("Video or screen share will not connect");
    expect(url.searchParams.has("check-summary")).toBe(false);
    expect(url.href).not.toMatch(/secret\.piik\.local|8443|tok_123|192\.168\.1\.9|51731|Win64|7103/);
  });

  it("rejects freeform/secret strings injected into version, revision, client, or topic", () => {
    expect(formatBuildVersion("https://room.example/#secret", "not-a-sha-192.168.1.1")).toBeNull();
    expect(formatBuildVersion("development (85fc887)")).toBe("development (85fc887)");
    expect(formatBuildVersion("v3.2.0 (85fc887c7540)")).toBe("v3.2.0 (85fc887)");
    const url = new URL(buildBugReportIssueUrl({
      version: "https://room.example/#secret",
      revision: "invite=abc1234",
      client: "https://evil.invalid" as FeedbackClient,
      topic: "token=xyz" as ChannelHelpTopic,
      navigator: null,
    }));
    expect([...url.searchParams.keys()]).toEqual(["template"]);
  });

  it("detects coarse OS and browser across desktop, mobile Safari, Edge, Firefox, and Android WebView", () => {
    expect(detectFeedbackEnvironment({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
    })).toBe("iOS / Safari 18");
    expect(detectFeedbackEnvironment({
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/136.0.7103.60 Mobile Safari/537.36",
      userAgentData: { platform: "Android", brands: [{ brand: "Chromium", version: "136" }] },
    })).toBe("Android / WebView 136");
    expect(detectFeedbackEnvironment({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0 Edg/136.0.0.0",
      userAgentData: { platform: "Windows", brands: [{ brand: "Not(A:Brand", version: "99" }, { brand: "Microsoft Edge", version: "136" }, { brand: "Chromium", version: "136" }] },
    })).toBe("Windows / Edge 136");
    expect(detectFeedbackEnvironment({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:137.0) Gecko/20100101 Firefox/137.0",
    })).toBe("Linux / Firefox 137");
  });

  it("formats self-check summary and copyable feedback text cleanly without conflating ICE gathering with playback", async () => {
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.1.9 50000 typ host", type: "host", protocol: "udp" });
      pc.completeGathering();
    };
    const selfCheck = await runSelfCheck({
      channelConnection: "connected",
      iceServers: [{ urls: "stun:stun.example.invalid:3478" }],
    }, open);

    const summary = formatSelfCheckSummary(selfCheck);
    expect(summary).toContain("browser candidates only, not peer connectivity or media playback");
    expect(summary).toContain("outcome=host-only-with-ice");
    expect(summary).not.toMatch(/proxy|vpn|firewall|192\.168\.1\.9|stun\.example\.invalid/i);

    const issue = {
      version: "v3.2.0",
      client: "browser",
      topic: "picture",
      selfCheck,
      navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.2 Safari/605.1.15" },
    } as const;
    const copyText = formatFeedbackSummary(issue, key => en[key]!);
    expect(copyText).toContain("v3.2.0");
    expect(copyText).toContain("macOS / Safari 18");
    expect(copyText).toContain(en["report.check.addressesLocalOnly"]);

    const url = new URL(buildBugReportIssueUrl(issue));
    expect(url.searchParams.get("check-summary")).toBe(summary);
    expect(url.href.length).toBeLessThan(1200);
  });
});
