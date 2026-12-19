import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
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
import {
  classifyIceServers,
  readPassiveSelfCheck,
  runSelfCheck,
} from "../src/client/lib/self-check";
import { exportBrowserDebug } from "../src/client/lib/debug";

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static behavior: ((pc: FakePeerConnection) => void) | null = null;
  static constructError: Error | null = null;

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

describe("readPassiveSelfCheck and classifyIceServers", () => {
  it("performs zero network calls and classifies channel ICE servers without exposing addresses", () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    const checkSite = vi.fn(async () => true);
    const checkApp = vi.fn(async () => "reachable" as const);

    const passive = readPassiveSelfCheck({
      channelConnection: "connected",
      channelError: "app_disconnected",
      appConnected: true,
      iceServers: [
        { urls: "stun:stun.example.invalid:3478" },
        { urls: ["turns:turn.example.invalid:5349?transport=tcp"], username: "secret-user", credential: "secret-pass" },
      ],
      checkSite,
      checkApp,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });

    expect(checkSite).not.toHaveBeenCalled();
    expect(checkApp).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toHaveLength(0);
    expect(passive.channel).toEqual({ connection: "connected", guideTopic: "appConnection" });
    expect(passive.app).toEqual({ state: "connected" });
    expect(passive.iceConfig).toEqual({ source: "channel", mode: "stun-and-turn" });
    expect(JSON.stringify(passive)).not.toMatch(/example\.invalid|secret-user|secret-pass|3478|5349/);

    expect(classifyIceServers(undefined)).toEqual({ source: "unavailable", mode: "none" });
    expect(classifyIceServers([])).toEqual({ source: "channel", mode: "local-only" });
    expect(classifyIceServers([{ urls: "stun:lan-stun.local:3478" }])).toEqual({ source: "channel", mode: "stun" });
    expect(classifyIceServers([{ urls: "turn:lan-turn.local:3478" }])).toEqual({ source: "channel", mode: "turn" });
  });
});

describe("runSelfCheck", () => {
  it("keeps the last App port for export without reporting a pending connection after exit", async () => {
    const scope = { channelConnection: "connected" as const, appPort: 39001, appConnected: false,
      appControlConnected: false, PeerConnection: null };
    expect(readPassiveSelfCheck(scope).app.state).toBe("not_connected");
    expect((await runSelfCheck(scope)).app).toEqual({ status: "not-connected", guideTopic: null });
    expect((await runSelfCheck({ ...scope, appControlConnected: true })).app.status).toBe("reused-pending");
  });

  it("does not start queued requests or an offer after the caller has already closed the check", async () => {
    const controller = new AbortController();
    const checkSite = vi.fn(async () => true);
    const checkApp = vi.fn(async () => "reachable" as const);
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    const pending = runSelfCheck({
      channelConnection: "closed", checkSite, checkApp,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(checkSite).not.toHaveBeenCalled();
    expect(checkApp).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances.every(pc => pc.closed && !pc.createdChannels.length)).toBe(true);
  });

  it("reuses live channel connection, live App state, and channel ICE servers without adding public servers", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", type: "host", protocol: "udp" });
      pc.emitCandidate({ candidate: "candidate:2 1 udp 1686052607 203.0.113.9 62000 typ srflx raddr 192.168.1.42 rport 54321", type: "srflx", protocol: "udp" });
      pc.completeGathering();
    };
    const checkSite = vi.fn(async () => true);
    const checkApp = vi.fn(async () => "reachable" as const);
    const channelIce: RTCIceServer[] = [{ urls: "stun:selfhosted.invalid:3478" }];

    const result = await runSelfCheck({
      channelConnection: "connected",
      appConnected: true,
      iceServers: channelIce,
      checkSite,
      checkApp,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });

    expect(checkSite).not.toHaveBeenCalled();
    expect(checkApp).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]!.config?.iceServers).toEqual(channelIce);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
    expect(result.channel.siteStatus).toBe("reused-connected");
    expect(result.app.status).toBe("reused-connected");
    expect(result.iceGathering).toEqual({
      stage: "browser-ice-gathering",
      configSource: "channel",
      configMode: "stun",
      outcome: "external-candidates",
      observed: { host: true, srflx: true, prflx: false, relay: false, udp: true, tcp: false },
      gatheringComplete: true,
      guideTopic: null,
    });
    expect(JSON.stringify(result)).not.toMatch(/192\.168\.1\.42|203\.0\.113\.9|54321|62000|selfhosted\.invalid/);

    const exported = await exportBrowserDebug();
    expect(exported).toContain('"event": "self-check-completed"');
    expect(exported).not.toMatch(/192\.168\.1\.42|203\.0\.113\.9|54321|62000|selfhosted\.invalid/);
  });

  it("respects local-only empty iceServers and never injects external STUN servers", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = (pc) => {
      // Older engines may omit candidate.type/protocol fields and expose only SDP candidate text.
      pc.emitCandidate({ candidate: "candidate:1 1 tcp 1518280447 10.0.0.5 9 typ host tcptype active" });
      pc.completeGathering();
    };

    const result = await runSelfCheck({
      channelConnection: "connected",
      iceServers: [],
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });

    expect(FakePeerConnection.instances[0]!.config?.iceServers).toEqual([]);
    expect(result.iceGathering.configSource).toBe("channel");
    expect(result.iceGathering.configMode).toBe("local-only");
    expect(result.iceGathering.outcome).toBe("local-candidates-only");
    expect(result.iceGathering.observed).toMatchObject({ host: true, srflx: false, relay: false, tcp: true });
    expect(result.iceGathering.guideTopic).toBeNull();
  });

  it("checks same-origin /healthz only when channel is disconnected and gives neutral gathering-incomplete on timeout", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.0.2 50000 typ host", type: "host", protocol: "udp" });
      // Do not complete gathering; let bounded timeout settle cleanly.
    };
    const checkSite = vi.fn(async () => true);

    const result = await runSelfCheck({
      channelConnection: "closed",
      iceServers: [{ urls: "stun:configured.invalid:3478" }],
      checkSite,
      iceTimeoutMs: 100,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });

    expect(checkSite).toHaveBeenCalledTimes(1);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
    expect(result.channel.siteStatus).toBe("responded");
    expect(result.channel.guideTopic).toBe("site");
    expect(result.iceGathering.outcome).toBe("gathering-incomplete");
    expect(result.iceGathering.gatheringComplete).toBe(false);
    expect(result.iceGathering.guideTopic).toBeNull();
    expect(result.suggestedTopics).toContain("site");
    expect(result.suggestedTopics).not.toContain("strictNat");
    expect(result.suggestedTopics).not.toContain("webrtcBlocked");

    FakePeerConnection.behavior = (pc) => { pc.completeGathering(); };
    const unreachable = await runSelfCheck({
      channelConnection: "closed",
      iceServers: [],
      checkSite: async () => false,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });
    expect(unreachable.channel.siteStatus).toBe("unreachable");
    expect(unreachable.channel.guideTopic).toBe("site");
  });

  it("closes RTCPeerConnection immediately and rejects when aborted", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = () => {};
    const controller = new AbortController();

    const pending = runSelfCheck({
      launcher: true,
      iceTimeoutMs: 5_000,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    }, controller.signal);

    await Promise.resolve();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(pending).rejects.toThrow("Cancelled");
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);
  });

  it("cancels immediately when an injected checkApp hangs after ICE completes, and bounds it with timeout preserving other results", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.0.5 50000 typ host", type: "host", protocol: "udp" });
      pc.completeGathering();
    };
    const neverSettlingProbe = () => new Promise<"reachable">(() => {});

    // 1) Outer abort must reject immediately even when checkApp ignores AbortSignal and hangs.
    const abortController = new AbortController();
    const abortedRun = runSelfCheck({
      channelConnection: "connected",
      iceServers: [],
      checkApp: neverSettlingProbe,
      probeTimeoutMs: 5_000,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    }, abortController.signal);
    await new Promise(resolve => setTimeout(resolve, 10));
    abortController.abort(new DOMException("Caller aborted", "AbortError"));
    await expect(abortedRun).rejects.toThrow("Caller aborted");

    // 2) Without abort, bounded probe timeout resolves app as unavailable while preserving channel and ICE results.
    const timedOutRun = await runSelfCheck({
      channelConnection: "connected",
      iceServers: [],
      checkApp: neverSettlingProbe,
      probeTimeoutMs: 50,
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });
    expect(timedOutRun.channel.siteStatus).toBe("reused-connected");
    expect(timedOutRun.iceGathering.outcome).toBe("local-candidates-only");
    expect(timedOutRun.app).toEqual({ status: "unavailable", guideTopic: "appConnection" });
  });

  it("distinguishes ICE setup failure (SyntaxError) from missing RTCPeerConnection", async () => {
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = new SyntaxError("Invalid ICE server URL");
    const setupFailed = await runSelfCheck({
      launcher: true,
      iceServers: [{ urls: "invalid:url" }],
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });
    expect(setupFailed.page.webrtc).toBe(true);
    expect(setupFailed.channel.siteStatus).toBe("not-applicable");
    expect(setupFailed.app.status).toBe("reused-launcher");
    expect(setupFailed.iceGathering.outcome).toBe("gathering-start-failed");
    expect(setupFailed.iceGathering.guideTopic).toBeNull();
    expect(setupFailed.suggestedTopics).not.toContain("webrtcBlocked");
    expect(setupFailed.suggestedTopics).not.toContain("strictNat");

    FakePeerConnection.constructError = null;
    const missingWebrtc = await runSelfCheck({
      launcher: true,
      PeerConnection: null,
    });
    expect(missingWebrtc.page.webrtc).toBe(false);
    expect(missingWebrtc.iceGathering.outcome).toBe("webrtc-unavailable");
    expect(missingWebrtc.iceGathering.guideTopic).toBe("webrtcBlocked");
    expect(missingWebrtc.suggestedTopics).toContain("webrtcBlocked");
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
    FakePeerConnection.instances = [];
    FakePeerConnection.constructError = null;
    FakePeerConnection.behavior = (pc) => {
      pc.emitCandidate({ candidate: "candidate:1 1 udp 2122260223 192.168.1.9 50000 typ host", type: "host", protocol: "udp" });
      pc.completeGathering();
    };
    const selfCheck = await runSelfCheck({
      channelConnection: "connected",
      iceServers: [{ urls: "stun:stun.example.invalid:3478" }],
      PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection,
    });

    const summary = formatSelfCheckSummary(selfCheck);
    expect(summary).toContain("browser candidates only, not peer connectivity or media playback");
    expect(summary).toContain("outcome=host-only-with-ice");
    expect(summary).not.toMatch(/proxy|vpn|firewall|192\.168\.1\.9|stun\.example\.invalid/i);

    const copyText = formatFeedbackSummary({
      version: "v3.2.0",
      client: "browser",
      topic: "picture",
      selfCheck,
      navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.2 Safari/605.1.15" },
    });
    expect(copyText).toContain("Piik version: v3.2.0");
    expect(copyText).toContain("OS and browser: macOS / Safari 18");
    expect(copyText).toContain("Local check summary:");
    expect(copyText).toContain("outcome=host-only-with-ice");

    const url = new URL(buildBugReportIssueUrl({
      version: "v3.2.0",
      client: "browser",
      topic: "picture",
      selfCheck,
      navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.2 Safari/605.1.15" },
    }));
    expect(url.searchParams.get("check-summary")).toBe(summary);
    expect(url.href.length).toBeLessThan(1200);
  });
});
