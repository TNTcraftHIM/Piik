import valid from "semver/functions/valid";
import { webVersion } from "./release-update";
import type { CopyKey } from "../locales";
import { serviceMessages } from "../channel/site-health";
import type { AppCheckStatus, IceGatheringOutcome, SiteCheckStatus, SelfCheckResult } from "./self-check";
import type { ChannelHelpTopic } from "../ui/diagnosis";

export const GITHUB_BUG_REPORT_URL = "https://github.com/TNTcraftHIM/Piik/issues/new";
export const BUG_REPORT_TEMPLATE = "bug_report.yml";

/** Canonical field IDs matching `.github/ISSUE_TEMPLATE/bug_report.yml`. */
export const BUG_REPORT_FIELD_IDS = {
  version: "version",
  client: "client",
  environment: "environment",
  symptom: "symptom",
  checkSummary: "check-summary",
  steps: "steps",
  actual: "actual",
  diagnostic: "diagnostic",
} as const;

export const FEEDBACK_CLIENT_LABELS = {
  browser: "Browser",
  app: "Piik App",
  "browser-app": "Browser + Piik App",
} as const;

export type FeedbackClient = keyof typeof FEEDBACK_CLIENT_LABELS;

export const FEEDBACK_SYMPTOM_LABELS = {
  "site-connect": "Cannot open or connect to site",
  "media-connect": "Video or screen share will not connect",
  "picture-quality": "Picture blurs, stutters, or stops",
  "audio-voice": "No sound or microphone issue",
  "app-connect": "Piik App connection or startup",
  "room-access": "Room access, chat, or files",
  other: "Other",
} as const;

type FeedbackSymptom = keyof typeof FEEDBACK_SYMPTOM_LABELS;

/** The form's category for each help topic: what a failure's help is about is what its report is about. */
const TOPIC_SYMPTOMS: Record<ChannelHelpTopic, FeedbackSymptom> = {
  troubleshooting: "other",
  localAccess: "site-connect",
  site: "site-connect",
  publicAddress: "site-connect",
  frp: "site-connect",
  existingAddress: "site-connect",
  app: "app-connect",
  appConnection: "app-connect",
  appVersion: "app-connect",
  appStartup: "app-connect",
  storage: "app-connect",
  room: "room-access",
  manageRoom: "room-access",
  offline: "room-access",
  attachment: "room-access",
  picture: "media-connect",
  capture: "media-connect",
  shareStart: "media-connect",
  obs: "media-connect",
  webpage: "media-connect",
  strictNat: "media-connect",
  webrtcBlocked: "media-connect",
  pictureQuality: "picture-quality",
  noSound: "audio-voice",
  voiceAudio: "audio-voice",
  permissions: "audio-voice",
  gamepad: "other",
};

export interface FeedbackNavigator {
  userAgent?: string;
  userAgentData?: {
    platform?: string;
    brands?: readonly { brand: string; version: string }[];
  };
}

export interface FeedbackIssueInput {
  /** Runtime App version. Omit both fields to use the web build. */
  version?: string;
  /** Git revision SHA (7..40 hex chars); shortened to 7 lowercase hex chars. */
  revision?: string;
  /** Client surface from closed allowlist. */
  client?: FeedbackClient;
  /** Help topic of the problem; the form receives its category. */
  topic?: ChannelHelpTopic;
  /** Optional explicit self-check result (formatted strictly from closed enum tokens). */
  selfCheck?: SelfCheckResult | null;
  /**
   * Optional navigator source for coarse OS/browser detection; pass `null` to omit environment.
   * Raw user-agent strings are never copied into URLs or summaries.
   */
  navigator?: FeedbackNavigator | null;
}

function buildLabel(version: string, revision?: string): string {
  return revision && revision !== "development" ? `${version} (${revision.slice(0, 7).toLowerCase()})` : version;
}

const webBuild = buildLabel(webVersion, import.meta.env?.VITE_PIIK_REVISION);
const appRelease = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,24})?$/;

/** Only explicit runtime inputs need filtering before they enter the public form. */
export function formatBuildVersion(version?: string, revision?: string): string | null {
  const raw = typeof version === "string" ? version.trim() : "";
  const embedded = /\(([0-9a-f]{7,40})\)$/i.exec(raw);
  const base = embedded ? raw.slice(0, embedded.index).trimEnd() : raw;
  // SemVer allows arbitrary identifiers. Only the web build's own public
  // label may bypass the feedback form's bounded prerelease syntax.
  const release = base === webVersion || appRelease.test(base) ? valid(base) : null;
  const label = release ? `v${release}` : base === "development" ? base : null;
  const sha = typeof revision === "string" ? revision.trim() : "";
  if (sha) return /^[0-9a-f]{7,40}$/i.test(sha) ? buildLabel(label ?? "development", sha) : label;
  return label && buildLabel(label, embedded?.[1]);
}

// Prefer an exact platform hint. In UA strings, match the specific OS before
// its compatibility tokens (iPhone includes Mac OS X, Android includes Linux).
const platforms = [
  ["iOS", /\b(?:iOS|iPhone|iPad|iPod)\b/i],
  ["Android", /\bAndroid\b/i],
  ["ChromeOS", /\b(?:CrOS|Chrome\s*OS)\b/i],
  ["Windows", /\bWindows\b/i],
  ["macOS", /\b(?:Mac OS X|Macintosh|macOS)\b/i],
  ["Linux", /\bLinux\b/i],
] as const;

const browsers = [
  ["Edge", "Microsoft Edge", /\b(?:Edg|EdgA|EdgiOS)\/(\d{1,4})\b/],
  ["Firefox", "Firefox", /\b(?:Firefox|FxiOS)\/(\d{1,4})\b/],
  ["Chrome", "Google Chrome", /\b(?:HeadlessChrome|Chrome|CriOS)\/(\d{1,4})\b/],
  ["Safari", "Safari", /\bVersion\/(\d{1,4})\b.*\bSafari\//],
] as const;

function detectBrowser(ua: string, data: FeedbackNavigator["userAgentData"]): string | undefined {
  const brands = Array.isArray(data?.brands) ? data.brands : [];
  const major = (name: string) => brands.find(item =>
    typeof item?.brand === "string" && item.brand.toLowerCase() === name.toLowerCase()
    && typeof item.version === "string" && /^\d{1,4}$/.test(item.version.trim()))?.version.trim();
  // WebView can also advertise Chromium or carry Chrome's compatibility token.
  const webView = major("Android WebView");
  if (webView || /;\s*wv\)|\bWebView\b/i.test(ua)) {
    const version = webView ?? /\bChrome\/(\d{1,4})\b/.exec(ua)?.[1] ?? major("Chromium");
    return version ? `WebView ${version}` : "WebView";
  }
  for (const [name, brand, token] of browsers) {
    const version = major(brand) ?? token.exec(ua)?.[1];
    if (version) return `${name} ${version}`;
  }
  const chromium = major("Chromium");
  return chromium ? `Chrome ${chromium}` : undefined;
}

/** Only recognized family names and major versions leave the page. */
export function detectFeedbackEnvironment(nav?: FeedbackNavigator): string | null {
  const source = nav ?? (typeof navigator !== "undefined" ? navigator as FeedbackNavigator : undefined);
  if (!source) return null;
  const data = source.userAgentData;
  const platform = typeof data?.platform === "string" ? data.platform.trim() : "";
  const ua = typeof source.userAgent === "string" ? source.userAgent : "";
  const os = platforms.find(([, token]) => token.exec(platform)?.[0] === platform)?.[0]
    ?? platforms.find(([, token]) => token.test(ua))?.[0];
  return [os, detectBrowser(ua, data)].filter(Boolean).join(" / ") || null;
}

const yn = (value: boolean) => (value ? "yes" : "no");

/**
 * Compact, strictly non-private summary of an explicit self-check result.
 * Uses only closed static tokens and separates browser ICE candidate gathering
 * from peer connectivity and media playback.
 */
export function formatSelfCheckSummary({ page, channel, app, iceGathering }: SelfCheckResult): string {
  const { configMode, outcome, observed, gatheringComplete } = iceGathering;
  const servers = configMode === "none" ? "unavailable (local-only check)" : configMode;
  return [
    `Page: secureContext=${yn(page.secureContext)}, webAssembly=${yn(page.webAssembly)}, webrtc=${yn(page.webrtc)}, online=${yn(page.online)}`,
    `Channel: ${channel.connection} (site-check=${channel.siteStatus})`,
    `App: ${app.status}`,
    `ICE gathering (browser candidates only, not peer connectivity or media playback): channel-ice=${servers}, outcome=${outcome}, host=${yn(observed.host)}, srflx=${yn(observed.srflx)}, relay=${yn(observed.relay)}, complete=${yn(gatheringComplete)}`,
  ].join("\n");
}

export interface SanitizedFeedbackFields {
  version: string | null;
  client: string | null;
  environment: string | null;
  symptom: string | null;
  checkSummary: string | null;
}

/** Resolve the exact allowlisted non-private fields carried into GitHub and the copyable summary. */
function resolveFeedbackFields(input: FeedbackIssueInput): SanitizedFeedbackFields {
  const version = input.version !== undefined || input.revision !== undefined
    ? formatBuildVersion(input.version, input.revision)
    : webBuild;
  const client = input.client ? FEEDBACK_CLIENT_LABELS[input.client] : null;
  const environment = input.navigator === null ? null : detectFeedbackEnvironment(input.navigator);
  const symptom = input.topic ? FEEDBACK_SYMPTOM_LABELS[TOPIC_SYMPTOMS[input.topic]] : null;
  const checkSummary = input.selfCheck ? formatSelfCheckSummary(input.selfCheck) : null;
  return { version, client, environment, symptom, checkSummary };
}

/**
 * Build a prefilled GitHub Issue Form URL targeting `.github/ISSUE_TEMPLATE/bug_report.yml`.
 * Only allowlisted non-private fields are ever included; never includes URLs, paths,
 * room IDs, IPs, ports, invite tokens, raw User-Agent strings, or full logs.
 */
export function buildBugReportIssueUrl(input: FeedbackIssueInput = {}): string {
  const fields = resolveFeedbackFields(input);
  const url = new URL(GITHUB_BUG_REPORT_URL);
  url.searchParams.set("template", BUG_REPORT_TEMPLATE);
  if (fields.version) url.searchParams.set(BUG_REPORT_FIELD_IDS.version, fields.version);
  if (fields.client) url.searchParams.set(BUG_REPORT_FIELD_IDS.client, fields.client);
  if (fields.environment) url.searchParams.set(BUG_REPORT_FIELD_IDS.environment, fields.environment);
  if (fields.symptom) url.searchParams.set(BUG_REPORT_FIELD_IDS.symptom, fields.symptom);
  if (fields.checkSummary) url.searchParams.set(BUG_REPORT_FIELD_IDS.checkSummary, fields.checkSummary);
  return url.href;
}

export type Finding = { copy: CopyKey; tone?: "live" | "warn" };
// A failed HTTP check says nothing about the existing socket.
export function siteCheckLabel({ connection, siteStatus }: SelfCheckResult["channel"]): CopyKey {
  return connection === "connected" && siteStatus !== "reused-connected" ? "connection.siteService" : "report.check.site";
}
export const siteFindings: Record<SiteCheckStatus, Finding> = {
  "reused-connected": { copy: "report.check.connected", tone: "live" },
  responded: { copy: "report.check.siteResponds" },
  unreachable: { copy: "report.check.siteUnreachable", tone: "warn" },
  busy: { copy: serviceMessages.busy, tone: "warn" },
  unavailable: { copy: serviceMessages.unavailable, tone: "warn" },
  offline: { copy: serviceMessages.offline, tone: "warn" },
};
export const appFindings: Record<AppCheckStatus, Finding> = {
  "reused-connected": { copy: "report.check.connected", tone: "live" },
  "reused-pending": { copy: "report.check.appPending" },
  "not-connected": { copy: "report.check.appNotConnected" },
};
// Finding addresses is the browser's part alone: it says nothing yet of a connection to anyone or of playback.
export const addressFindings: Record<IceGatheringOutcome, Finding> = {
  "external-candidates": { copy: "report.check.addressesPublic", tone: "live" },
  "local-candidates-only": { copy: "report.check.addressesLocal", tone: "live" },
  "host-only-with-ice": { copy: "report.check.addressesLocalOnly", tone: "warn" },
  "no-candidates": { copy: "report.check.addressesNone", tone: "warn" },
  "gathering-incomplete": { copy: "report.check.addressesUnfinished" },
  "gathering-start-failed": { copy: "report.check.addressesNotStarted" },
  "webrtc-unavailable": { copy: "report.check.webrtcUnavailable", tone: "warn" },
};

type Translate = (key: CopyKey) => string;

function localizedCheck(result: SelfCheckResult, t: Translate): string {
  const row = (label: CopyKey, finding: Finding) => `${t(label)} · ${t(finding.copy)}`;
  return [
    t("report.check.title"),
    row(siteCheckLabel(result.channel), siteFindings[result.channel.siteStatus]),
    row("report.check.app", appFindings[result.app.status]),
    row("report.check.addresses", addressFindings[result.iceGathering.outcome]),
  ].join("\n");
}

/** The dialog and clipboard use the same facts. GitHub requires its own fixed form options. */
export function resolveLocalizedFeedbackFields(input: FeedbackIssueInput, t: Translate): SanitizedFeedbackFields {
  const fields = resolveFeedbackFields(input);
  if (fields.client) {
    if (input.client === "browser") fields.client = t("host.sourcePicker.tab.browser");
    if (input.client === "browser-app") fields.client = `${t("host.sourcePicker.tab.browser")} + Piik App`;
  }
  if (fields.symptom && input.topic) fields.symptom = t(`report.symptom.${TOPIC_SYMPTOMS[input.topic]}`);
  if (input.selfCheck) fields.checkSummary = localizedCheck(input.selfCheck, t);
  return fields;
}

/**
 * Plain-text copyable summary using the exact same non-private allowlist as `buildBugReportIssueUrl`,
 * so users who are not signed in to GitHub can share troubleshooting context safely.
 */
export function formatFeedbackSummary(input: FeedbackIssueInput, t: Translate): string {
  const fields = resolveLocalizedFeedbackFields(input, t);
  return [fields.version, fields.client, fields.environment, fields.symptom, fields.checkSummary].filter(Boolean).join("\n");
}
