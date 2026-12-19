import { webVersion } from "./release-update";
import type { SelfCheckResult } from "./self-check";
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
  server: "Server",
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
  /** Release version string; validated against strict semver or "development". Absent, this build's own. */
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

const RELEASE_VERSION_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,24})?)$/;
const VERSION_WITH_REVISION_RE = /^(development|v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,24})?)\s*\(([0-9a-f]{7,40})\)$/i;
const REVISION_HEX_RE = /^[0-9a-f]{7,40}$/i;
const MAJOR_VERSION_RE = /^\d{1,4}$/;

/** Format validated release version and optional 7-char revision; drops arbitrary freeform text. */
export function formatBuildVersion(version?: string, revision?: string): string | null {
  let rawVersion = typeof version === "string" ? version.trim() : "";
  let rawRevision = typeof revision === "string" ? revision.trim() : "";
  const combined = VERSION_WITH_REVISION_RE.exec(rawVersion);
  if (combined) {
    rawVersion = combined[1]!;
    if (!rawRevision) rawRevision = combined[2]!;
  }
  const cleanVersion = rawVersion === "development"
    ? "development"
    : (() => {
        const match = RELEASE_VERSION_RE.exec(rawVersion);
        return match ? `v${match[1]}` : null;
      })();
  const shortRevision = REVISION_HEX_RE.test(rawRevision) ? rawRevision.slice(0, 7).toLowerCase() : null;
  if (cleanVersion && shortRevision) return `${cleanVersion} (${shortRevision})`;
  if (cleanVersion) return cleanVersion;
  if (shortRevision) return `development (${shortRevision})`;
  return null;
}

function defaultBuildIdentity(): { version: string; revision?: string } {
  const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  return {
    version: webVersion,
    revision: env?.VITE_PIIK_REVISION,
  };
}

function detectOs(nav: FeedbackNavigator): string | null {
  const platform = nav.userAgentData?.platform?.trim() ?? "";
  if (/^windows$/i.test(platform)) return "Windows";
  if (/^macos$/i.test(platform)) return "macOS";
  if (/^android$/i.test(platform)) return "Android";
  if (/^ios$/i.test(platform)) return "iOS";
  if (/^chrome\s*os$/i.test(platform)) return "ChromeOS";
  if (/^linux$/i.test(platform)) return "Linux";

  const ua = nav.userAgent ?? "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
  if (/Android/i.test(ua)) return "Android";
  if (/CrOS/i.test(ua)) return "ChromeOS";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh|macOS/i.test(ua)) return "macOS";
  if (/Linux/i.test(ua)) return "Linux";
  return null;
}

function brandMajor(brands: readonly { brand: string; version: string }[] | undefined, pattern: RegExp): string | null {
  if (!brands) return null;
  for (const item of brands) {
    if (pattern.test(item.brand) && MAJOR_VERSION_RE.test(item.version.trim())) {
      return item.version.trim();
    }
  }
  return null;
}

function detectBrowser(nav: FeedbackNavigator): string | null {
  const ua = nav.userAgent ?? "";
  // Android WebView includes `; wv)` even when Chromium brands are exposed.
  if (/;\s*wv\)|\bWebView\b/i.test(ua)) {
    const chromeMajor = /\bChrome\/(\d{1,4})\b/.exec(ua)?.[1];
    return chromeMajor ? `WebView ${chromeMajor}` : "WebView";
  }

  const brands = nav.userAgentData?.brands;
  const edgeBrand = brandMajor(brands, /^Microsoft Edge$/i);
  if (edgeBrand) return `Edge ${edgeBrand}`;
  const chromeBrand = brandMajor(brands, /^Google Chrome$/i);
  if (chromeBrand) return `Chrome ${chromeBrand}`;
  const firefoxBrand = brandMajor(brands, /^Firefox$/i);
  if (firefoxBrand) return `Firefox ${firefoxBrand}`;

  const edgeUa = /\b(?:Edg|EdgA|EdgiOS)\/(\d{1,4})\b/.exec(ua)?.[1];
  if (edgeUa) return `Edge ${edgeUa}`;
  const firefoxUa = /\b(?:Firefox|FxiOS)\/(\d{1,4})\b/.exec(ua)?.[1];
  if (firefoxUa) return `Firefox ${firefoxUa}`;
  const chromeUa = /\b(?:Chrome|CriOS)\/(\d{1,4})\b/.exec(ua)?.[1];
  if (chromeUa) return `Chrome ${chromeUa}`;
  const safariUa = /\bVersion\/(\d{1,4})\b[^]*\bSafari\//.exec(ua)?.[1];
  if (safariUa) return `Safari ${safariUa}`;

  const chromiumBrand = brandMajor(brands, /^Chromium$/i);
  if (chromiumBrand) return `Chrome ${chromiumBrand}`;
  return null;
}

/**
 * Coarse OS and browser family/major summary constructed strictly from allowlisted tokens.
 * Never copies raw User-Agent strings, device models, URLs, or custom tokens.
 */
export function detectFeedbackEnvironment(nav?: FeedbackNavigator): string | null {
  const source = nav ?? (typeof navigator !== "undefined" ? navigator as FeedbackNavigator : undefined);
  if (!source) return null;
  const os = detectOs(source);
  const browser = detectBrowser(source);
  if (os && browser) return `${os} / ${browser}`;
  return os ?? browser ?? null;
}

const yn = (value: boolean) => (value ? "yes" : "no");

/**
 * Compact, strictly non-private summary of an explicit self-check result.
 * Uses only closed static tokens and separates browser ICE candidate gathering
 * from peer connectivity and media playback.
 */
export function formatSelfCheckSummary(result: SelfCheckResult): string {
  const iceConfig = result.iceGathering.configSource === "unavailable"
    ? "channel-ice=unavailable (local-only check)"
    : `channel-ice=${result.iceGathering.configMode}`;
  const observed = result.iceGathering.observed;
  const lines = [
    `Page: secureContext=${yn(result.page.secureContext)}, webAssembly=${yn(result.page.webAssembly)}, webrtc=${yn(result.page.webrtc)}, online=${yn(result.page.online)}`,
    `Channel: ${result.channel.connection} (site-check=${result.channel.siteStatus})`,
    `App: ${result.app.status}`,
    `ICE gathering (browser candidates only, not peer connectivity or media playback): ${iceConfig}, outcome=${result.iceGathering.outcome}, host=${yn(observed.host)}, srflx=${yn(observed.srflx)}, relay=${yn(observed.relay)}, complete=${yn(result.iceGathering.gatheringComplete)}`,
  ];
  return lines.join("\n");
}

export interface SanitizedFeedbackFields {
  version: string | null;
  client: string | null;
  environment: string | null;
  symptom: string | null;
  checkSummary: string | null;
}

/** Resolve the exact allowlisted non-private fields carried into GitHub and the copyable summary. */
export function resolveFeedbackFields(input: FeedbackIssueInput = {}): SanitizedFeedbackFields {
  const defaults = defaultBuildIdentity();
  const version = input.version !== undefined || input.revision !== undefined
    ? formatBuildVersion(input.version, input.revision)
    : formatBuildVersion(defaults.version, defaults.revision);
  const client = input.client && Object.hasOwn(FEEDBACK_CLIENT_LABELS, input.client)
    ? FEEDBACK_CLIENT_LABELS[input.client]
    : null;
  const environment = input.navigator === null ? null : detectFeedbackEnvironment(input.navigator);
  const symptom = input.topic && Object.hasOwn(TOPIC_SYMPTOMS, input.topic)
    ? FEEDBACK_SYMPTOM_LABELS[TOPIC_SYMPTOMS[input.topic]]
    : null;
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

/**
 * Plain-text copyable summary using the exact same non-private allowlist as `buildBugReportIssueUrl`,
 * so users who are not signed in to GitHub can share troubleshooting context safely.
 */
export function formatFeedbackSummary(input: FeedbackIssueInput = {}): string {
  const fields = resolveFeedbackFields(input);
  const lines: string[] = [];
  if (fields.version) lines.push(`Piik version: ${fields.version}`);
  if (fields.client) lines.push(`Client: ${fields.client}`);
  if (fields.environment) lines.push(`OS and browser: ${fields.environment}`);
  if (fields.symptom) lines.push(`Symptom: ${fields.symptom}`);
  if (fields.checkSummary) {
    lines.push("Local check summary:");
    lines.push(fields.checkSummary);
  }
  return lines.join("\n");
}
