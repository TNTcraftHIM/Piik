import { expect, it, vi } from "vitest";
import { locales, type CopyKey } from "../src/client/locales";
import { buildBugReportIssueUrl, detectFeedbackEnvironment, formatFeedbackSummary, formatSelfCheckSummary, resolveLocalizedFeedbackFields,
  type FeedbackIssueInput } from "../src/client/lib/feedback-issue";

vi.mock("../src/client/lib/release-update", () => ({ webVersion: "v3.2.1-rc.2-hotfix.4" }));

const en = (key: CopyKey) => locales.en.copy[key]!;

it("keeps a prerelease build label and filters the launcher's runtime input", () => {
  const version = new URL(buildBugReportIssueUrl()).searchParams.get("version");
  expect(version).toMatch(/^v3\.2\.1-rc\.2-hotfix\.4(?: \([0-9a-f]{7}\))?$/);
  expect(formatFeedbackSummary({ navigator: null }, en)).toBe(version);
  const app = { version: "v3.2.1-rc.2-hotfix.4", revision: "AB1234567", navigator: null };
  expect(formatFeedbackSummary(app, en)).toBe("v3.2.1-rc.2-hotfix.4 (ab12345)");
  expect(formatFeedbackSummary({ version: "https://private.invalid (1234567)", navigator: null }, en)).toBe("");
});

it.each(["privateMarker1234567890123456789", "private-identifier"])(
  "does not publish an untrusted App prerelease suffix (%s)", suffix => {
    const input = { version: `v3.2.1-${suffix}`, revision: "AB1234567", navigator: null };
    const fields = new URL(buildBugReportIssueUrl(input)).searchParams;
    expect(fields.get("version")).toBe("development (ab12345)");
    expect(formatFeedbackSummary(input, en)).toBe("development (ab12345)");
    expect(formatFeedbackSummary({ version: input.version, navigator: null }, en)).toBe("");
  },
);

it.each([
  ["Windows", "HeadlessChrome/160.0.0.0 Safari/537.36", "Google Chrome", "160", "Windows / Chrome 160"],
  ["Windows", "Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0", "Microsoft Edge", "159", "Windows / Edge 159"],
  ["Android", "Chrome/136.0.0.0", "Android WebView", "136", "Android / WebView 136"],
] as const)("uses the same family and major for %s %s and client hints", (platform, ua, brand, version, expected) => {
  const userAgent = `Mozilla/5.0 (${platform}${brand === "Android WebView" ? "; wv" : ""}) ${ua}`;
  const userAgentData = { platform, brands: [{ brand: "Chromium", version }, { brand, version }] };
  expect(detectFeedbackEnvironment({ userAgent })).toBe(expected);
  expect(detectFeedbackEnvironment({ userAgentData })).toBe(expected);
  expect(detectFeedbackEnvironment({ userAgent, userAgentData })).toBe(expected);
});

it("ignores unknown hints and never copies arbitrary brand, platform or version strings", () => {
  const navigator = { userAgent: "Mozilla/5.0 (iPhone; like Mac OS X) FxiOS/145.0 Mobile/15E148 Safari/605.1",
    userAgentData: { platform: "private Windows PC", brands: [{ brand: "Google Chrome", version: "160-private" }] } };
  expect(detectFeedbackEnvironment(navigator)).toBe("iOS / Firefox 145");
  expect(new URL(buildBugReportIssueUrl({ navigator })).searchParams.get("environment")).toBe("iOS / Firefox 145");
  expect(detectFeedbackEnvironment({ userAgentData: { platform: "private", brands: [{ brand: "Chromium", version: "12345" }] } })).toBeNull();
});

const issue: FeedbackIssueInput = {
  version: "3.2.1", client: "browser-app", topic: "pictureQuality",
  navigator: { userAgent: "Windows Chrome/123.0 private-agent-details" },
  selfCheck: {
    page: { secureContext: true, webAssembly: true, webrtc: true, online: true },
    channel: { connection: "connected", siteStatus: "reused-connected" },
    app: { status: "not-connected" },
    iceGathering: { configMode: "stun", outcome: "host-only-with-ice",
      observed: { host: true, srflx: false, prflx: false, relay: false, udp: true, tcp: false }, gatheringComplete: true },
    suggestedTopics: ["strictNat"],
  },
};

it.each(Object.entries(locales))("copies just the visible feedback facts and check findings in %s", (_, locale) => {
  const t = (key: CopyKey) => locale.copy[key]!;
  const fields = resolveLocalizedFeedbackFields(issue, t);
  expect(fields.symptom).toBe(t("report.symptom.picture-quality"));
  expect(formatFeedbackSummary(issue, t)).toBe([
    "v3.2.1", t("host.sourcePicker.tab.browser") + " + Piik App", "Windows / Chrome 123", fields.symptom,
    t("report.check.title"), t("report.check.site") + " · " + t("report.check.connected"),
    t("report.check.app") + " · " + t("report.check.appNotConnected"),
    t("report.check.addresses") + " · " + t("report.check.addressesLocalOnly"),
  ].join("\n"));
  expect(formatFeedbackSummary({ version: "3.2.1", navigator: null }, t)).toBe("v3.2.1");
});

it("keeps the GitHub form options and technical check independent of the clipboard", () => {
  const params = new URL(buildBugReportIssueUrl(issue)).searchParams;
  expect(params.get("client")).toBe("Browser + Piik App");
  expect(params.get("symptom")).toBe("Picture blurs, stutters, or stops");
  expect(params.get("check-summary")).toBe(formatSelfCheckSummary(issue.selfCheck!));
});
