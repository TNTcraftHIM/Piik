import type { ReceiverObservation } from "./media";
import type { DiagnosticTarget } from "../lib/linked-diagnostic";
import type {} from "../ui/native-window";
import { abortable, anySignal } from "../lib/abort-signal";
import type { NativeCaptureSelection } from "../native/capture-selection";
import { confirmAddressAction, tunnelAddressSchema, temporaryAddressSchema, type TunnelAddress,
  type TunnelAddressAction, type TemporaryAddress, type TemporaryAddressAction } from "../native/temporary-address";
import { roomSummarySchema, watchByteSourceSchema, type WatchByteSource, type RoomSettings, type RoomSummary } from "./protocol";
import { PRODUCT_VERSION, productVersionSchema } from "./product-version";
import { unsupportedVideoFormatSchema, type UnsupportedVideoFormat, nativePageEventSchema, nativePageStateSchema, nativePageMediaChoiceSchema, nativePageIndexedCandidateSchema,
  nativePageMetadataReadSchema, nativePageMetadataResultSchema, nativePageIndexedSelectionSchema,
  nativePageResourceReadSchema, nativePageResourceResultSchema,
  nativePageMpdCandidateSchema, nativePageMpdCatalogSchema, nativePageMpdSelectionSchema,
  type NativePageMpdCatalog, type NativePageMpdSelection,
  type NativePageCandidate, type NativePageIndexedSelection } from "../native/wire";
import type { AppPagePort, WatchListening, WatchMediaEvent, WatchMediaPatch, WatchMediaState } from "./watch-media";
import type { WatchByteResult } from "./watch-resource";
import { z } from "zod";
import { discoverLocalApp, type AppCompatibilityIssue, type AppDiscovery, type AppDiscoveryOptions } from "../native/discovery";
import { captureCodec, nativeCaptureTargetSchema, nativeVideoCodecSchema, remoteControlStateSchema, remoteStopShortcutSchema, type NativeCaptureTarget, type EncodingExecution, type RemoteStopShortcut } from "../native/wire";
import { remoteShortcutKeySchema, type RemoteControlMode } from "../remote-control/protocol";
import type { QualityProfile } from "../media/quality";
import { activateNativePicker, androidAppIntent, hasAndroidPickerHandoff } from "../native/activation";
import { NativeRoomHosting, noRestoreSpace } from "./hosting-api";
import type { CaptureDevice } from "../media/capture-devices";
import { isBetterVideoCodec, type BrowserVideoCodecMode, type SenderVideoCodec } from "../webrtc/video-codec";
import { boundedDiagnosticSample, debugError, debugEvent, debugOperation } from "../lib/debug";
import { nativeVoiceShortcutEventSchema, nativeVoiceShortcutsReportSchema, type NativeVoiceShortcutsReport } from "../native/wire";
import type { VoiceToggleAction, VoiceToggleShortcuts } from "./voice-shortcut-binding";

export class RoomSettingsRejected extends Error {}
const openRoomResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("opened"), room: roomSummarySchema }),
  z.object({ type: z.literal("settings_rejected"), reason: z.string().min(1) }),
]);

const APP_REQUEST_BYTES = 256 * 1024;
const SHORTCUT_ACTION_MAX_AGE_MS = 1_000;
/** The App's `MAX_PREVIEW_BYTES`. */
const APP_PREVIEW_BYTES = 64 * 1024;
const endpointSchema = z.object({ service: z.enum(["piik-app", "piik-client"]), port: z.number().int().min(1).max(65535) });
const identitySchema = endpointSchema.extend({ service: z.literal("piik-app"), ...productVersionSchema.shape });
const legacyIdentitySchema = z.object({ protocol: z.number().int().positive() });
const healthSchema = identitySchema.extend({ token: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/),
  version: z.string().optional(), revision: z.string().optional(), packageTarget: z.string().optional(), pagePlayer: z.boolean().optional(),
  canManageSiteAddress: z.boolean().optional(), windowNavigation: z.boolean().optional(),
  externalScreenInputAvailable: z.boolean().optional(), backgroundVoiceShortcuts: z.boolean().optional(),
  captureSystemPicker: z.boolean().optional() });
/** An App this page found and checked: its identity, its version, its token and what it offers. */
export type AppHealth = z.infer<typeof healthSchema> & { managementURL?: string };
const measured = z.number().finite().nonnegative();
const nativeStreamMetricSchema = z.object({
  flowId: z.uuid(), publicationId: z.uuid(), selected: z.boolean(),
  direction: z.enum(["send", "receive"]), media: z.enum(["audio", "video"]),
  outputId: z.uuid().nullable(), mid: z.string(), rid: z.string().nullable(), codec: z.string().nullable(),
  sampleTimestampMs: measured, ageMs: measured, bytes: measured, packets: measured,
  videoOutput: z.object({
    frames: measured.int(),
    dimensions: z.tuple([z.number().int().positive(), z.number().int().positive()]).nullable(),
    encoder: z.object({ provider: z.string().min(1).nullable(), execution: z.string().min(1) }).optional(),
  }).optional(),
  rttMs: measured.nullable(), lossFraction: measured.max(1).nullable(), jitterMs: measured.nullable(),
});
const nativeMetricStreamsSchema = z.array(z.union([
  nativeStreamMetricSchema,
  z.object({ direction: z.string(), media: z.string() }).refine(({ direction, media }) =>
    !Object.hasOwn(nativeStreamMetricSchema.shape.direction.enum, direction)
    || !Object.hasOwn(nativeStreamMetricSchema.shape.media.enum, media)).transform(() => null),
])).transform(streams => streams.filter(stream => stream !== null));
export const nativeConnectionMetricsSchema = z.object({
  sessionId: z.uuid(), bindingId: z.uuid(), connections: z.array(z.object({
    pairId: z.uuid(), connectionId: z.uuid(), peerId: z.uuid(),
    sampleTimestampMs: measured.nullable(), ageMs: measured.nullable(),
    rttMs: measured.nullable(), bweBps: measured.nullable(), streams: nativeMetricStreamsSchema,
    // Absent while the App has no selected path to judge, and from an App that does not report it.
    relayed: z.boolean().optional(),
  })),
});
/** SDK sample clocks belong to each Native connectionId, never Browser performance time. */
export type NativeConnectionMetrics = z.infer<typeof nativeConnectionMetricsSchema>;
const forwardingSenderSlotSchema = z.tuple([z.uuid(), z.enum(["file", "voice", "screen"]), z.uuid()]);
const nativeRelayCapacitySchema = z.object({
  sessionId: z.uuid(),
  relayOverride: z.uint32().nullable(),
  seq: z.number().int().nonnegative(),
  minValidSeq: z.number().int().nonnegative(),
  retained: z.array(forwardingSenderSlotSchema).nullable(),
});
export type NativeRelayCapacity = z.infer<typeof nativeRelayCapacitySchema>;
const relayCapacityEventSchema = nativeRelayCapacitySchema.extend({
  type: z.literal("relay_capacity"),
});
// Capture lists expose only choices this Browser can select.
const captureDescriptions = nativeCaptureTargetSchema.options.map(target => target.strip());
// The App names HEVC as its encoder does; the page names it by its RTP format.
const advertisedCodecs = z.array(z.string()).transform(codecs => codecs.flatMap(codec => {
  const known = nativeVideoCodecSchema.safeParse(codec);
  return known.success ? [known.data] : codec === "av1" ? ["av1" as const] : codec === "hevc" ? ["h265" as const] : [];
}));
/** A strict request must never be interpreted as a preference by an earlier App. */
function captureEncoding(mode: BrowserVideoCodecMode, execution: EncodingExecution, strict: boolean) {
  if (!strict && (isBetterVideoCodec(mode) || mode !== "auto" && execution === "hardware")) {
    throw new Error("strict_encoding_unsupported");
  }
  const codecMode = mode === "h265" ? "strictHevc" : mode === "av1" ? "strictAv1" : mode;
  const encodingExecution = mode === "auto" ? "auto" : execution === "hardware" ? "hardwareOnly" : execution;
  return { codecMode, encodingExecution };
}

export function appliedCaptureCodec(name: string, requested: BrowserVideoCodecMode): SenderVideoCodec {
  const codec = name === "hevc" ? "h265" : name === "av1" ? "av1" : captureCodec(name);
  if (requested !== "auto" && requested !== codec) throw new Error("capture_codec_not_negotiated");
  return codec;
}
const captureSourcesSchema = z.object({ sources: z.array(z.looseObject({ kind: z.string() })).transform((sources, ctx) => {
    const selectable: NativeCaptureTarget[] = [];
    let invalid = false;
    for (const source of sources) {
      const schema = captureDescriptions.find(target => target.shape.kind.value === source.kind);
      if (!schema) continue;
      const result = schema.safeParse(source);
      if (result.success) selectable.push(result.data);
      else invalid = true;
    }
    if (invalid && !selectable.length) ctx.addIssue({ code: "custom", message: "invalid capture sources" });
    return selectable;
  }),
  windowsCaptureUnavailable: z.boolean().optional(),
  windowIcons: z.record(z.string(), z.unknown()).optional().catch(undefined),
  cloakedWindows: z.array(z.string()).transform(ids => new Set(ids)).optional().catch(undefined),
  codecs: advertisedCodecs,
  previewConcurrency: z.number().int().positive().optional(),
  softwareEncodingCodecs: advertisedCodecs,
  hardwareEncodingCodecs: advertisedCodecs.optional(),
  strictEncoding: z.boolean().optional(),
  liveEncoding: z.boolean().optional(),
  videoAdaptation: z.boolean(),
  renderEndpoints: z.array(z.object({ id: z.string(), label: z.string() })).nullish(),
  processAudio: z.boolean(), processAudioExclusion: z.boolean(), systemAudio: z.boolean(), captureBorderControl: z.boolean(), captureCursorControl: z.boolean().optional(), activationURL: z.string().url().max(512).optional() });
export type NativeCaptureSources = z.infer<typeof captureSourcesSchema>;

/** Earlier Apps need a compatible encoder before attempting their advanced preference. */
export function supportsSoftwareCaptureEncoding(codecs: readonly SenderVideoCodec[], mode: BrowserVideoCodecMode, strictEncoding = false): boolean {
  const compatible = codecs.includes("h264") || codecs.includes("vp8");
  if (mode === "auto") return compatible;
  return codecs.includes(mode) && (strictEncoding || !isBetterVideoCodec(mode) || compatible);
}
export type NativeCaptureRequest = { kind: "screen" | "microphone"; publicationId: string; activationURL: string };
const preparedCaptureSchema = z.object({ captureId: z.uuid(), sessionId: z.uuid(), codec: z.string().min(1) });
export type PreparedNativeCapture = z.infer<typeof preparedCaptureSchema>;
const externalInputSchema = z.object({ endpoint: z.string().url(), token: z.string().min(1).max(256) });
const knownExternalInputStateSchema = z.discriminatedUnion("state", [
  z.object({ type: z.literal("external_input_state"), publicationId: z.uuid(), state: z.enum(["prepared", "live"]), ...preparedCaptureSchema.shape, error: z.string().optional(), unsupportedVideoFormat: unsupportedVideoFormatSchema.optional() }),
  z.object({ type: z.literal("external_input_state"), publicationId: z.uuid(), state: z.enum(["waiting", "closed", "error"]), error: z.string().optional(), unsupportedVideoFormat: unsupportedVideoFormatSchema.optional() }),
]);
export type NativeExternalInputState = z.infer<typeof knownExternalInputStateSchema>;
const externalInputStateSchema = knownExternalInputStateSchema.or(z.object({
  type: z.literal("external_input_state"), publicationId: z.uuid(),
  state: z.string().refine(state => !knownExternalInputStateSchema.options.some(option => option.shape.state.safeParse(state).success)),
}).transform(({ type, publicationId }) => ({ type, publicationId, state: "error" as const, error: "unknown_outcome" })));

export type NativeExternalInput = z.infer<typeof externalInputSchema> & { state: NativeExternalInputState["state"]; captureId?: string; error?: string; unsupportedVideoFormat?: UnsupportedVideoFormat };
/** The code of what went wrong with an OBS input, or null while nothing has. */
export function externalInputError(input: Pick<NativeExternalInput, "state" | "error">): string | null {
  return input.error ?? (input.state === "error" ? "external_input_failed" : null);
}
const previewSchema = z.string().max(23 + 4 * Math.ceil(APP_PREVIEW_BYTES / 3))
  .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/).nullable();
const captureAudioFailureSchema = z.object({ type: z.literal("capture_audio_failed"), publicationId: z.uuid() });
const pickerReadySchema = z.object({ type: z.literal("picker_ready"), requestId: z.uuid(), captureId: z.uuid() });
const captureEndedSchema = z.object({ type: z.literal("capture_ended"), publicationId: z.uuid(), captureId: z.uuid(), failed: z.boolean() });
const microphoneSchema = z.object({ enabled: z.boolean(), deviceId: z.string(), volume: z.number().min(0).max(2) });
export type NativeSourceMicrophone = z.infer<typeof microphoneSchema>;
const audioStateSchema = z.object({ sourceAudio: z.boolean(), microphone: microphoneSchema });
const captureAudioStateSchema = z.object({ type: z.literal("capture_audio_state"), publicationId: z.uuid(), state: audioStateSchema });
const inputControlStateSchema = remoteControlStateSchema.extend({
  // The controller chooses its own intent. Neither wire identifier can contain a colon.
  requests: remoteControlStateSchema.shape.requests.transform(requests => requests.map(request => ({
    ...request, intent: request.id, id: `${request.peerId}:${request.id}`,
  }))),
  askBeforePermission: z.boolean().optional(),
  canSetStopShortcut: z.boolean(), stopShortcut: remoteShortcutKeySchema.nullable().optional(),
  // Omitted: fixed chord. Null: system-managed, unbound. Text: actual OS chord.
  stopShortcutLabel: z.string().min(1).max(512).nullable().optional(),
});
export type ChannelRemoteControlState = z.infer<typeof inputControlStateSchema>;
// A newer policy is descriptive. An invalid update for a known policy
// cannot leave controls attached to stale authority.
const inputStateSchema = z.object({
  type: z.literal("input_state"), publicationId: z.uuid(),
  state: inputControlStateSchema.or(z.object({
    mode: z.string().min(1).refine(mode => !Object.hasOwn(inputControlStateSchema.shape.mode.enum, mode)),
  }).transform(() => null)),
});
function compatibilityIssue(error: unknown): AppCompatibilityIssue | null {
  const code = error instanceof Error ? error.message : null;
  return code === "app-update" || code === "site-update" || code === "domain_update_required" ? code : null;
}

function checkAppVersion(major: number): void {
  if (major !== PRODUCT_VERSION.major) throw new Error(major < PRODUCT_VERSION.major ? "app-update" : "site-update");
}
type AppCommand = { type: string; publicationId?: string; roomId?: string; [key: string]: unknown };

const nullResultCommands = new Set([
  "receiver_observation", "page_share_usage", "page_patch_candidate", "page_focus", "page_hide", "page_media_stop", "page_close", "cancel_preview",
  "capture_audio_settings", "capture_video_settings", "capture_paused", "capture_direct_limit", "capture_title",
  "commit_prepared_capture", "transfer_source", "cancel_external_input", "cancel_capture", "stop_capture", "stop_selected_capture", "input_policy", "input_decide",
]);

export type AppPageMediaSelection = string | NativePageMpdSelection | NativePageIndexedSelection;
type SourceListener = (event?: "stopped" | { staleCatalog: string }) => void;

const pageMediaChoicesSchema = z.array(z.union([
  nativePageMediaChoiceSchema,
  z.object({
    format: z.string().refine(format => !Object.hasOwn(nativePageMediaChoiceSchema.shape.format.enum, format)),
  }).transform(() => null),
])).transform(choices => choices.filter(choice => choice !== null));

// A notification consumer must not retire unrelated captures. Keep authority,
// capture ownership and correlated replies on the control link's strict path.
function notifyLocal(kind: string, deliver: () => void): void {
  try { deliver(); }
  catch (error) { debugError("native", "notification-consumer-failed", error, { kind }); }
}

/** A message of the App that this page cannot read is dropped. The report says which kind it was. */
function recordUnreadable(kind: string | undefined): void {
  debugEvent("native", "notification-invalid", { kind });
}

export class AppPage implements AppPagePort {
  candidates: readonly NativePageCandidate[] = [];
  private lifetime = new AbortController();
  private listeners = new Map<(event: WatchMediaEvent) => void, string | undefined>();
  private sourceListeners = new Set<SourceListener>();
  constructor(readonly id: string, public url: string, private request: (command: AppCommand, signal: AbortSignal) => Promise<unknown>,
    private dispose: () => void, private changed: () => void) {}
  private command(type: string, values: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    return this.request({ type, pageId: this.id, ...values }, signal ? anySignal([this.lifetime.signal, signal]) : this.lifetime.signal);
  }
  async prepare(): Promise<void> { z.object({ pageId: z.literal(this.id) }).parse(await this.command("page_prepare", { url: this.url })); }
  private owners = 1;
  private ownerReleased = false;
  hold(): () => void {
    this.lifetime.signal.throwIfAborted();
    this.owners++;
    let released = false;
    return () => { if (!released) { released = true; this.releaseOwner(); } };
  }
  onSharePicker?: () => void;
  setShareUsage(active: boolean): void {
    void this.command("page_share_usage", { active }).catch(() => {});
  }
  enableSharePicker(): void {
    if (typeof window !== "undefined" && window.piikMountWatchPage)
      window.ipc?.postMessage(JSON.stringify({ kind: "watchSharePicker", pageId: this.id, open: true }));
  }
  selectedCandidateId?: string;
  candidatePageURL(candidateId = this.selectedCandidateId): string | null {
    const candidate = this.candidates.find(value => value.id === candidateId);
    if (!candidate) throw new Error("watch_page_unavailable");
    return candidate.pageURL;
  }
  async select(candidateId: string, originalPage = false, resourceId?: string): Promise<void> {
    nativePageStateSchema.parse(await this.command("page_select", { candidateId, ...(resourceId && { resourceId }), ...(originalPage && { originalPage }) }));
    if (!this.candidates.some(candidate => candidate.id === candidateId)) throw new Error("watch_source_unavailable");
    this.selectedCandidateId = candidateId;
    this.changed();
  }
  async read(candidateId?: string, originalPage = false): Promise<WatchMediaState> {
    if (originalPage && !candidateId) throw new Error("page_candidate_unavailable");
    return nativePageStateSchema.parse(await this.command(originalPage ? "page_read_element" : "page_read", { candidateId }));
  }
  async patch(patch: WatchMediaPatch | Partial<WatchListening>, candidateId?: string, originalPage = false): Promise<void> {
    if (!candidateId) throw new Error("page_candidate_unavailable");
    await this.command("page_patch_candidate", { candidateId, originalPage, patch });
  }
  separateWindow = false;
  async focus(): Promise<void> { await this.command("page_focus"); }
  async showInWindow(): Promise<void> {
    await this.focus();
    if (!this.separateWindow) {
      this.separateWindow = true;
      this.changed();
    }
  }
  showInRoom(): void {
    this.separateWindow = false;
    this.changed();
  }
  async hide(): Promise<void> { await this.command("page_hide"); }
  async mediaSources(candidateId?: string, signal?: AbortSignal) {
    return z.object({ currentChoiceId: z.uuid().nullish(), currentURL: nativePageMediaChoiceSchema.shape.displayURL.nullish(), choices: pageMediaChoicesSchema, indexedCandidates: z.array(nativePageIndexedCandidateSchema),
      mpdCandidates: z.array(nativePageMpdCandidateSchema), reader: watchByteSourceSchema.omit({ sessionId: true }).nullable(),
      byteSource: watchByteSourceSchema.nullable() }).parse(await this.command("page_media_sources", { candidateId }, signal));
  }
  async readMediaMetadata(choiceId: string, offset: number, length: number, signal: AbortSignal, candidateId?: string): Promise<{ mimeType: string; totalSize: number; bytes: Uint8Array }> {
    const range = nativePageMetadataReadSchema.parse({ choiceId, offset, length });
    const value = await this.mediaRead("read_metadata", { ...range, candidateId }, signal);
    const result = nativePageMetadataResultSchema.parse(value);
    const bytes = Uint8Array.from(atob(result.bytesBase64), value => value.charCodeAt(0));
    if (bytes.length !== Math.min(length, Math.max(0, result.totalSize - offset))) throw new Error("invalid_app_response");
    return { mimeType: result.mimeType, totalSize: result.totalSize, bytes };
  }
  async prepareMedia(selection: AppPageMediaSelection, signal: AbortSignal, candidateId?: string): Promise<WatchByteSource> {
    const preparing = anySignal([this.lifetime.signal, signal]);
    preparing.throwIfAborted();
    const page = { pageId: this.id, candidateId };
    let command: AppCommand;
    let result: z.ZodType<WatchByteSource> = watchByteSourceSchema;
    if (typeof selection === "string") {
      command = { type: "page_media_prepare", ...page, choiceId: selection };
    } else if ("sourceId" in selection) {
      command = { type: "page_media_prepare_mpd", ...page, ...nativePageMpdSelectionSchema.parse(selection) };
      result = watchByteSourceSchema.extend({ format: z.literal("dash") });
    } else {
      command = { type: "page_media_prepare_indexed", ...page, ...nativePageIndexedSelectionSchema.parse(selection) };
      // AppLink appends a UUID request id; measure that complete envelope before sending.
      const bytes = new TextEncoder().encode(JSON.stringify({ ...command, id: "00000000-0000-4000-8000-000000000000" })).byteLength;
      if (bytes > APP_REQUEST_BYTES) throw new Error("watch_resource_limit");
      result = watchByteSourceSchema.extend({ format: z.literal("hls") });
    }
    const value = await this.request(command, preparing).catch(error => {
      if (typeof selection !== "string" && "sourceId" in selection && error instanceof Error &&
        ["watch_source_changed", "watch_resource_unavailable", "watch_source_retired"].includes(error.message)) {
        this.notifySources({ staleCatalog: selection.sourceId });
      }
      throw error;
    });
    preparing.throwIfAborted();
    return result.parse(value);
  }
  async inspectMpd(choiceId: string, signal: AbortSignal, candidateId?: string): Promise<NativePageMpdCatalog> {
    const choice = z.object({ choiceId: z.uuid() }).strict().parse({ choiceId });
    return nativePageMpdCatalogSchema.parse(await this.mediaRead("inspect_mpd",
      { ...choice, candidateId, ...(!candidateId && { retainCatalog: true }) }, signal));
  }
  async readMediaResource(sourceId: string, resourceId: string, offset: number, length: number | null, signal: AbortSignal): Promise<WatchByteResult> {
    const range = nativePageResourceReadSchema.parse({ sourceId, resourceId, offset, length });
    const result = nativePageResourceResultSchema.parse(await this.mediaRead("read", range, signal));
    const bytes = Uint8Array.from(atob(result.bytesBase64), value => value.charCodeAt(0));
    if (length === null) {
      if (!result.eof || result.totalSize !== bytes.length || result.mimeType !== "application/vnd.apple.mpegurl")
        throw new Error("invalid_app_response");
    } else if (bytes.length > length || !result.eof && bytes.length !== length
      || result.totalSize !== null && (offset > result.totalSize || bytes.length !== Math.min(length, result.totalSize - offset)))
      throw new Error("invalid_app_response");
    return { bytes, mimeType: result.mimeType, totalSize: result.totalSize, eof: result.eof };
  }
  private async mediaRead(action: "read" | "read_metadata" | "inspect_mpd", range: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const reading = anySignal([this.lifetime.signal, signal]);
    reading.throwIfAborted();
    const readId = crypto.randomUUID();
    const cancel = () => {
      if (!this.lifetime.signal.aborted)
        void this.command("page_media_resource", { action: "cancel", readId }).catch(() => {});
    };
    reading.addEventListener("abort", cancel, { once: true });
    try {
      const value = await this.request({ type: "page_media_resource", action, pageId: this.id, readId, ...range }, reading);
      reading.throwIfAborted();
      return value;
    } finally { reading.removeEventListener("abort", cancel); }
  }
  async stopMedia(candidateId?: string): Promise<void> {
    await this.command("page_media_stop", { candidateId });
    // Earlier Apps retire the active catalog along with the reader.
    if (!candidateId) this.notifySources("stopped");
  }
  listen(changed: (event: WatchMediaEvent) => void, candidateId?: string): () => void { this.listeners.set(changed, candidateId); return () => this.listeners.delete(changed); }
  private emitMedia(event: WatchMediaEvent, candidateId?: string, selected = this.selectedCandidateId): void {
    for (const [listener, candidate] of this.listeners)
      if (event === "closed" || candidateId === (candidate ?? selected)) notifyLocal("page_media", () => listener(event));
  }
  listenMediaSources(changed: SourceListener): () => void { this.sourceListeners.add(changed); return () => this.sourceListeners.delete(changed); }
  private notifySources(event?: Parameters<SourceListener>[0]): void {
    for (const listener of this.sourceListeners) notifyLocal("page_media_changed", () => listener(event));
  }
  receive(event: z.infer<typeof nativePageEventSchema>): void {
    if (event.type === "page_share_requested") { this.onSharePicker?.(); return; }
    if (event.type === "page_closed") { this.retire(); return; }
    if (event.type === "page_media_changed") { this.notifySources(); return; }
    if (event.type === "page_selection_lost") {
      this.candidates = this.candidates.filter(candidate => candidate.id !== event.candidateId);
      const selected = this.selectedCandidateId;
      if (selected === event.candidateId) this.selectedCandidateId = undefined;
      this.emitMedia("source-unavailable", event.candidateId, selected);
      if (selected === event.candidateId) {
        this.notifySources();
      }
      this.changed(); return;
    }
    if (event.type === "page_candidates") {
      const removed = this.candidates.filter(candidate => !event.candidates.some(next => next.id === candidate.id));
      this.url = event.url; this.candidates = event.candidates;
      for (const candidate of removed) {
        const selected = this.selectedCandidateId;
        if (selected === candidate.id) this.selectedCandidateId = undefined;
        this.emitMedia("source-unavailable", candidate.id, selected);
      }
      this.changed(); return;
    }
    if (event.type === "page_blocked") this.emitMedia("blocked", event.candidateId);
    else if (event.event !== undefined) this.emitMedia(event.event, event.candidateId);
  }
  close(): void {
    if (!this.ownerReleased) { this.ownerReleased = true; this.releaseOwner(); }
  }
  private releaseOwner(): void {
    if (--this.owners === 0) this.retire();
  }
  retire(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(new Error("watch_page_closed"));
    this.dispose();
    this.emitMedia("closed");
    this.listeners.clear();
    this.sourceListeners.clear();
    notifyLocal("page_closed", () => this.changed());
  }
}

function identity(body: unknown, port: number): void {
  const endpoint = endpointSchema.parse(body);
  if (endpoint.port !== port) throw new Error("invalid_app_response");
  if (endpoint.service === "piik-client") {
    legacyIdentitySchema.parse(body);
    throw new Error("app-update");
  }
  checkAppVersion(productVersionSchema.parse(body).major);
}

export const appDefaultProfileSchema = z.object({
  name: z.string(),
  avatar: z.string().nullable(),
});
export type AppDefaultProfile = z.infer<typeof appDefaultProfileSchema>;

export async function readAppDefaultProfile(
  health: Pick<AppHealth, "port" | "token">,
  signal?: AbortSignal,
): Promise<AppDefaultProfile | null> {
  if (signal?.aborted) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${health.port}/profile`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${health.token}` },
      signal,
    });
    if (!response.ok) return null;
    return appDefaultProfileSchema.parse(await response.json());
  } catch {
    return null;
  }
}

export async function discoverChannelAppHealth(options: AppDiscoveryOptions = {}): Promise<AppHealth | null> {
  const health = await discoverLocalApp("health", (body, port) => {
    identity(body, port);
    return { ...healthSchema.parse(body), managementURL: `http://127.0.0.1:${port}/app` };
  }, options, compatibilityIssue);
  if (health?.version && health.revision) {
    const { version, revision, packageTarget } = health;
    debugEvent("native", "app-build", { version, revision, ...(packageTarget && { packageTarget }) });
  }
  return health;
}

const launcherAddressSchema = z.object({ connectURL: z.string().max(256) });
const windowNavigationSchema = z.object({ windowNavigation: z.boolean() });

function readLauncherAddress(body: unknown, port: number): URL {
  identity(body, port);
  const url = new URL(launcherAddressSchema.parse(body).connectURL);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || Number(url.port) !== port ||
      url.username || url.password || url.pathname !== "/app" || url.search || url.hash) {
    throw new Error("invalid_app_response");
  }
  return url;
}

export const channelAppDiscovery: AppDiscovery<AppHealth> = {
  health: discoverChannelAppHealth,
  navigation: (signal, selectedPort) => discoverLocalApp("connect-discovery", (body, port) => {
    const url = readLauncherAddress(body, port);
    const { windowNavigation } = windowNavigationSchema.parse(body);
    return { url: url.href, windowNavigation };
  }, { signal, port: selectedPort }, compatibilityIssue),
  connect: (options = {}) => discoverLocalApp("connect-discovery", (body, port) => {
    const url = readLauncherAddress(body, port);
    url.searchParams.set("site", window.location.origin);
    return url.href;
  }, options, compatibilityIssue),
  compatibilityIssue,
};

export interface BackgroundVoiceShortcuts {
  configure(bindings: VoiceToggleShortcuts | null): Promise<NativeVoiceShortcutsReport>;
  subscribe(listener: (action: VoiceToggleAction) => void): () => void;
}

const preparationAttemptSchema = z.object({
  roomId: z.string(), bindingId: z.uuid(), publicationId: z.uuid(), pairId: z.uuid(), flowId: z.uuid(),
  connectionId: z.uuid(), peerId: z.uuid(), direction: z.enum(["send", "receive"]),
  state: z.enum(["running", "prepared", "selected", "unsuccessful"]),
});
export type NativePreparation = z.infer<typeof preparationAttemptSchema>;

const reboundSchema = z.object({ type: z.literal("capture_rebound"), previousPublicationId: z.uuid(), publicationId: z.uuid(), captureId: z.uuid(), sessionId: z.uuid(), roomId: z.string() });
export type NativeCaptureRebound = z.infer<typeof reboundSchema>;

const helloResultSchema = z.object({ sessionId: z.uuid(), diagnosticInstance: z.uuid().optional() });
const nativeEndpointEventSchema = z.object({ type: z.literal("native_endpoint"), sessionId: z.uuid().nullable() });

type ChannelAppHandlers = {
  onEndpointChanged?: () => void;
  onPublicAddressChanged?: () => void;
  onCaptureRebound?: (event: NativeCaptureRebound) => void;
  onClose: () => void;
  onCaptureState: (publicationId: string, error?: "capture_audio_failed" | "capture_failed") => void;
  onInputState?: (publicationId: string, state: ChannelRemoteControlState) => void;
  onCaptureControlsChanged?: (publicationId: string) => void;
  onExternalInput?: (event: NativeExternalInputState) => void;
  canReceiveVoiceShortcut?: () => boolean;
  onPreparationChanged?: () => void;
  onRelayCapacity?: (capacity: NativeRelayCapacity) => void;
};

/** One capture the App runs. A rebound keeps the entry under its new publication; a replacement makes another. */
export interface AppCapture { readonly id: string; readonly kind: "capture" | "external" }

/** Hosting survives this link; captures selected through it belong to this page. */
export class ChannelApp {
  readonly diagnosticTarget: DiagnosticTarget;
  private address?: TemporaryAddress;
  get temporaryAddress(): TemporaryAddress | undefined {
    return this.connected && this.canManageSiteAddress ? this.address : undefined;
  }

  async temporaryAddressAction(action: TemporaryAddressAction): Promise<void> {
    if (!this.temporaryAddress) throw new Error("temporary_address_unavailable");
    confirmAddressAction(await this.request({ type: "temporary_address", action }));
  }

  private tunnel?: TunnelAddress;
  /** The tunnel node's address of the channel this App hosts, as the launcher shows it. */
  get tunnelAddress(): TunnelAddress | undefined {
    return this.connected && this.canManageSiteAddress ? this.tunnel : undefined;
  }

  /** A request names the node and the address it was made for, so the App refuses it once they have changed. */
  async tunnelAddressAction(tunnel: TunnelAddress, action: TunnelAddressAction, tunnelJoinKey?: string): Promise<void> {
    if (!this.tunnelAddress) throw new Error("tunnel_address_unavailable");
    confirmAddressAction(await this.request({ type: "tunnel_address", action, tunnelServer: tunnel.server,
      ...(tunnel.url ? { url: tunnel.url } : {}), ...(tunnelJoinKey ? { tunnelJoinKey } : {}) }));
  }

  private preparation: NativePreparation[] = [];
  private receiverStats = new Set<Promise<void>>();
  get nativePreparation(): readonly NativePreparation[] {
    return this.connected ? this.preparation : [];
  }
  private socket: WebSocket;
  private requests = new Map<string, { command: AppCommand; pickerURL?: string | null; resolve(value: unknown): void; reject(error: Error): void }>();
  readonly ready: Promise<void>;
  private rejectReady!: (error: Error) => void;
  private readyWaiters = 0;
  private authenticated = false;
  private endpoint: string | null = null;
  private readonly lifetime = new AbortController();
  private readonly captures = new Map<string, AppCapture>();
  private externalInputs = new Map<string, NativeExternalInput & { started: boolean }>();
  private audioStates = new Map<string, z.infer<typeof audioStateSchema>>();
  private prepared = new Map<string, { kind: "capture"; requestId: string; committing?: boolean } | {
    kind: "external"; requestId?: string; event?: Extract<NativeExternalInputState, { state: "prepared" | "live" }>;
  }>();
  private cancelling = new Map<string, Promise<void>>();
  private activationURL?: string;
  private renderEndpoints?: { id: string }[];
  private processAudioExclusion = false;
  private captureCursorControl = false;
  private captureCodecs?: NativeCaptureSources["codecs"];
  private liveEncoding = false;
  private strictEncoding = false;
  private previewLimit = 1;
  private previewsInFlight = 0;
  private readonly previewQueue = new Set<() => void>();
  private previewBatch = { stopped: false };
  private pendingSources?: { reading: AbortController; result: Promise<NativeCaptureSources>; readers: number };
  private readonly roomHosting: NativeRoomHosting;
  private pages = new Map<string, AppPage>();
  readonly port: number;
  readonly pagePlayer: boolean;
  readonly canManageSiteAddress: boolean;
  readonly externalScreenInputAvailable: boolean;
  /** The system chooses the screen or window, so the App lists its one picker and no source of its own. */
  readonly captureSystemPicker: boolean;
  readonly backgroundVoiceShortcuts?: BackgroundVoiceShortcuts;

  get connected(): boolean { return !this.lifetime.signal.aborted && this.authenticated && this.socket.readyState === WebSocket.OPEN; }
  get admittedEndpoint(): string | null { return this.connected ? this.endpoint : null; }
  get screens(): ReadonlySet<string> {
    const ids = new Set(this.captures.keys());
    for (const [id, input] of this.externalInputs) if (input.started) ids.add(id);
    return ids;
  }
  hasCapture(publicationId: string): boolean { return this.captures.has(publicationId); }
  captureId(publicationId: string): string | undefined { return this.captures.get(publicationId)?.id; }
  /** The captures the App runs for this page, by publication. */
  get appCaptures(): ReadonlyMap<string, AppCapture> { return this.captures; }
  externalInput(publicationId: string) { return this.externalInputs.get(publicationId); }
  get supportsStrictEncoding(): boolean { return this.strictEncoding; }
  get captureFormats(): readonly SenderVideoCodec[] | undefined { return this.captureCodecs; }
  requireCaptureCodec(mode: BrowserVideoCodecMode, execution: EncodingExecution): void {
    if (mode === "auto" || !isBetterVideoCodec(mode) && execution !== "hardware") return;
    if (!this.captureCodecs) throw new Error("capture_unavailable");
    if (!this.captureCodecs.includes(mode)) throw new Error("capture_codec_unsupported");
    if (!this.strictEncoding) throw new Error("strict_encoding_unsupported");
  }
  supportsLiveCaptureEncoding(publicationId: string): boolean {
    return this.connected && this.liveEncoding && this.captures.get(publicationId)?.kind === "capture";
  }

  private screenPreparation(publicationId: string) {
    const pending = this.prepared.get(publicationId);
    return pending?.kind === "capture" ? pending : undefined;
  }

  captureRequest(publicationId: string): NativeCaptureRequest | undefined {
    if (!this.activationURL) return;
    let microphone: NativeCaptureRequest | undefined;
    for (const [requestId, { command, pickerURL }] of this.requests) {
      if (command.publicationId !== publicationId) continue;
      if (command.type === "prepare_capture" && pickerURL && this.screenPreparation(publicationId)?.requestId === requestId) {
        return { kind: "screen", publicationId, activationURL: pickerURL };
      }
      if (command.type === "capture_microphone" && this.captures.get(publicationId)?.id === command.captureId) {
        // An off command can supersede a device change before its reply arrives.
        microphone = pickerURL ? { kind: "microphone", publicationId, activationURL: pickerURL } : undefined;
      }
    }
    return microphone;
  }

  constructor(health: AppHealth, channelId: string, userId: string, credential: string, name: string,
    private readonly handlers: ChannelAppHandlers) {
    this.port = health.port;
    this.diagnosticTarget = { port: this.port, signal: this.lifetime.signal };
    this.pagePlayer = health.pagePlayer === true;
    this.canManageSiteAddress = health.canManageSiteAddress === true;
    this.externalScreenInputAvailable = health.externalScreenInputAvailable === true;
    this.captureSystemPicker = health.captureSystemPicker === true;
    const voiceShortcutListeners = new Set<(action: VoiceToggleAction) => void>();
    if (health.backgroundVoiceShortcuts === true) this.backgroundVoiceShortcuts = {
      configure: async bindings => {
        if (!this.connected) throw new Error("app_disconnected");
        // The App rejects unknown fields; a held talk binding never reaches it.
        const fields = { microphone: bindings?.microphone ?? null, listening: bindings?.listening ?? null };
        return nativeVoiceShortcutsReportSchema.parse(await this.request({ type: "voice_shortcuts", enabled: bindings !== null, ...fields }));
      },
      subscribe: listener => {
        voiceShortcutListeners.add(listener);
        return () => { voiceShortcutListeners.delete(listener); };
      },
    };
    this.roomHosting = new NativeRoomHosting(`http://127.0.0.1:${health.port}/rooms/${channelId}/${userId}`,
      { Authorization: `Bearer ${health.token}`, "X-Piik-Credential": credential });
    const socket = this.socket = new WebSocket(`ws://127.0.0.1:${health.port}/rooms`, `piik-channel-rooms.${health.token}`);
    const lost = (reason: "socketclose" | "hello" | "schema" | "consumer", close?: CloseEvent) => {
      if (this.lifetime.signal.aborted) return;
      debugEvent("native", "control-closed", {
        reason, ...(close && { code: close.code, wasClean: close.wasClean }),
      });
      this.close(new Error("app_disconnected")); handlers.onClose();
    };
    this.ready = new Promise((resolve, reject) => {
      this.rejectReady = reject;
      socket.onopen = () => {
        void this.request({ type: "hello", channelId, userId, credential, name }).then(result => {
          if (this.lifetime.signal.aborted) return;
          const endpoint = helloResultSchema.safeParse(result);
          if (!endpoint.success) throw new Error("invalid_app_response");
          this.endpoint = endpoint.data.sessionId;
          // Keep the authenticated instance on this link and out of serialized views.
          if (endpoint.data.diagnosticInstance !== undefined) {
            Object.defineProperty(this.diagnosticTarget, "diagnosticInstance", { value: endpoint.data.diagnosticInstance });
          }
          this.authenticated = true;
          resolve();
        }).catch(error => {
          // The App answered: it is this channel that the App cannot reach.
          reject(error instanceof Error && error.message === "hosting_unavailable"
            ? new Error("app_channel_unreachable", { cause: error }) : error);
          lost("hello");
        });
      };
    });
    socket.onmessage = ({ data }) => {
      let failure: "schema" | "consumer" = "schema", kind: unknown;
      try {
        const reply = JSON.parse(String(data)) as { type?: unknown; id: string; result?: unknown; error?: string };
        kind = reply.type;
        if (this.lifetime.signal.aborted && reply.type !== undefined) return;
        if (reply.type !== undefined && typeof reply.type !== "string") throw new TypeError("invalid_app_notification_type");
        if (nativePageEventSchema.options.some(schema => schema.shape.type.value === reply.type)) {
          const event = nativePageEventSchema.safeParse(reply);
          if (!event.success) {
            recordUnreadable(reply.type);
            // A broken candidate list or lost selection must not leave a stale selection usable.
            const pageId = (reply as { pageId?: unknown }).pageId;
            if (typeof pageId === "string" && (reply.type === "page_candidates" || reply.type === "page_selection_lost"))
              this.pages.get(pageId)?.retire();
            return;
          }
          notifyLocal(event.data.type, () => this.pages.get(event.data.pageId)?.receive(event.data));
          return;
        }
        if (reply.type === "native_endpoint") {
          if (!this.connected) return;
          this.endpoint = nativeEndpointEventSchema.parse(reply).sessionId;
          failure = "consumer";
          handlers.onEndpointChanged?.();
          return;
        }
        if (reply.type === "temporary_address") {
          if (!this.connected || !this.canManageSiteAddress) return;
          const address = temporaryAddressSchema.safeParse((reply as { address?: unknown }).address);
          if (!address.success) { recordUnreadable(reply.type); return; }
          this.address = address.data;
          notifyLocal(reply.type, () => handlers.onPublicAddressChanged?.());
          return;
        }
        if (reply.type === "tunnel_address") {
          if (!this.connected || !this.canManageSiteAddress) return;
          const address = tunnelAddressSchema.nullable().safeParse((reply as { address?: unknown }).address);
          if (!address.success) { recordUnreadable(reply.type); return; }
          this.tunnel = address.data ?? undefined;
          notifyLocal(reply.type, () => handlers.onPublicAddressChanged?.());
          return;
        }
        if (reply.type === "native_preparation") {
          if (this.lifetime.signal.aborted) return;
          const attempts = z.object({ attempts: z.array(z.unknown()) }).safeParse(reply);
          if (!attempts.success) recordUnreadable(reply.type);
          this.preparation = (attempts.data?.attempts ?? []).flatMap(attempt => {
            const result = preparationAttemptSchema.safeParse(attempt);
            return result.success ? [result.data] : [];
          });
          notifyLocal(reply.type, () => handlers.onPreparationChanged?.());
          return;
        }
        if (reply.type === "relay_capacity") {
          if (this.lifetime.signal.aborted) return;
          const event = relayCapacityEventSchema.safeParse(reply);
          if (!event.success) { recordUnreadable(reply.type); return; }
          const { type, ...capacity } = event.data;
          notifyLocal(type, () => handlers.onRelayCapacity?.(capacity));
          return;
        }
        if (reply.type === "picker_ready") {
          const { requestId, captureId } = pickerReadySchema.parse(reply);
          const request = this.requests.get(requestId);
          const publication = request?.command.publicationId;
          if (!request || !publication || request.pickerURL !== undefined) return;
          const microphone = request.command.type === "capture_microphone"
            && this.captures.get(publication)?.id === request.command.captureId;
          if (microphone || request.command.type === "prepare_capture" && this.screenPreparation(publication)?.requestId === requestId) {
            const intent = androidAppIntent(this.activationURL);
            if (intent?.startsWith("intent://media#Intent")) {
              request.pickerURL = intent.replace("media#Intent", `media/${captureId}#Intent`);
              this.handlers.onCaptureControlsChanged?.(publication);
              if (microphone || hasAndroidPickerHandoff() || (typeof navigator !== "undefined" && navigator.userActivation?.isActive)) {
                activateNativePicker(request.pickerURL);
              }
            }
          }
          return;
        }
        if (reply.type === "input_state") {
          // A retired source has no authority here. A live source must not keep stale grants.
          const publicationId = inputStateSchema.shape.publicationId.parse((reply as { publicationId?: unknown }).publicationId);
          if (this.captures.get(publicationId)?.kind !== "capture" && !this.screenPreparation(publicationId)?.committing) return;
          const { state } = inputStateSchema.parse(reply);
          if (!state) return;
          failure = "consumer";
          handlers.onInputState?.(publicationId, state);
          return;
        }
        if (reply.type === "voice_shortcut") {
          if (!this.backgroundVoiceShortcuts || !this.connected || !handlers.canReceiveVoiceShortcut?.()) return;
          const event = nativeVoiceShortcutEventSchema.safeParse(reply);
          if (!event.success) { recordUnreadable(reply.type); return; }
          const timeDifference = Math.abs(Date.now() - event.data.activatedAtMs);
          if (timeDifference > SHORTCUT_ACTION_MAX_AGE_MS) return;
          const action = event.data.action === "toggle_microphone" ? "microphone" : "listening";
          notifyLocal(reply.type, () => voiceShortcutListeners.forEach(listener => listener(action)));
          return;
        }
        if (reply.type === "capture_audio_failed") {
          const { publicationId } = captureAudioFailureSchema.parse(reply);
          failure = "consumer";
          if (this.captures.has(publicationId) || this.prepared.has(publicationId)) handlers.onCaptureState(publicationId, "capture_audio_failed");
          return;
        }
        if (reply.type === "capture_rebound") {
          const event = reboundSchema.parse(reply);
          failure = "consumer";
          const capture = this.captures.get(event.previousPublicationId);
          if (capture?.id !== event.captureId) return;
          this.captures.delete(event.previousPublicationId);
          this.captures.set(event.publicationId, capture);
          const audio = this.audioStates.get(event.previousPublicationId);
          this.audioStates.delete(event.previousPublicationId);
          if (audio) this.audioStates.set(event.publicationId, audio);
          handlers.onCaptureRebound?.(event);
          handlers.onCaptureControlsChanged?.(event.publicationId);
          return;
        }
        if (reply.type === "capture_ended") {
          const { publicationId, captureId, failed } = captureEndedSchema.parse(reply);
          failure = "consumer";
          if (this.captures.get(publicationId)?.id === captureId) {
            this.captures.delete(publicationId);
            this.audioStates.delete(publicationId);
            handlers.onCaptureState(publicationId, failed ? "capture_failed" : undefined);
          }
          return;
        }
        if (reply.type === "capture_audio_state") {
          const { publicationId, state } = captureAudioStateSchema.parse(reply);
          failure = "consumer";
          if (this.captures.has(publicationId) || this.prepared.has(publicationId)) {
            this.audioStates.set(publicationId, state);
            this.handlers.onCaptureControlsChanged?.(publicationId);
          }
          return;
        }
        if (reply.type === "external_input_state") {
          const event: NativeExternalInputState = externalInputStateSchema.parse(reply);
          failure = "consumer";
          const input = this.externalInputs.get(event.publicationId);
          if (!input) return;
          if ((event.state === "waiting" || event.state === "closed" || event.state === "error")
              && this.prepared.get(event.publicationId)?.kind === "external") this.prepared.delete(event.publicationId);
          if (event.state === "closed") {
            this.externalInputs.delete(event.publicationId);
            if (this.captures.get(event.publicationId)?.id === input.captureId) this.captures.delete(event.publicationId);
          }
          else {
            this.externalInputs.set(event.publicationId, { ...input, state: event.state,
              captureId: "captureId" in event ? event.captureId : undefined, error: "error" in event ? event.error : undefined,
              unsupportedVideoFormat: event.error === "external_video_format_unsupported" ? event.unsupportedVideoFormat : undefined });
            if (event.state === "live") this.captures.set(event.publicationId, { id: event.captureId, kind: "external" });
            else if (event.state === "prepared") this.prepared.set(event.publicationId, { kind: "external", event });
            else if (this.captures.get(event.publicationId)?.id === input.captureId) this.captures.delete(event.publicationId);
          }
          handlers.onExternalInput?.(event);
          return;
        }
        // Only untyped results and errors can settle a control request.
        if (reply.type !== undefined) return;
        const request = this.requests.get(reply.id);
        if (!request) return;
        this.requests.delete(reply.id);
        failure = "consumer";
        const success = "result" in reply;
        const failed = "error" in reply;
        if (success === failed
          || (failed && (typeof reply.error !== "string" || !reply.error))
          || (success && nullResultCommands.has(request.command.type) && reply.result !== null)) {
          request.reject(new Error("invalid_app_response"));
          return;
        }
        if (reply.error) request.reject(reply.error === "input_authorization_cancelled" || reply.error === "capture_cancelled"
          ? new DOMException(reply.error, "AbortError") : new Error(reply.error));
        else request.resolve(reply.result);
      } catch (error) {
        debugError("native", "message-failed", error, { kind, phase: failure });
        lost(failure);
      }
    };
    socket.onclose = event => lost("socketclose", event);
    socket.onerror = () => { /* Close retires the connection and its requests. */ };
  }

  private request<T>(command: AppCommand, id: string = crypto.randomUUID(), signal?: AbortSignal): Promise<T> {
    const abort = () => { this.requests.get(id)?.reject(signal!.reason); this.requests.delete(id); };
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      if (this.lifetime.signal.aborted && command.type !== "receiver_observation") { reject(this.lifetime.signal.reason); return; }
      if (this.socket.readyState !== WebSocket.OPEN) { reject(new Error("app_disconnected")); return; }
      this.requests.set(id, { command, resolve: value => resolve(value as T), reject });
      signal?.addEventListener("abort", abort, { once: true });
      this.socket.send(JSON.stringify({ ...command, id }));
    }).catch((error: unknown) => {
      const details = { requestId: id, commandKind: command.type };
      const cancelled = error instanceof DOMException && error.name === "AbortError"
        || signal?.aborted && signal.reason === error && !(error instanceof DOMException && error.name === "TimeoutError");
      if (cancelled) debugEvent("native", "request-cancelled", details);
      else debugError("native", "request-failed", error, details);
      throw error;
    }).finally(() => { this.requests.delete(id); signal?.removeEventListener("abort", abort); });
  }

  async preparePage(url: string, changed: () => void, signal: AbortSignal): Promise<AppPage> {
    signal.throwIfAborted();
    if (!this.pagePlayer) throw new Error("watch_page_unavailable");
    const pageId = crypto.randomUUID();
    const page = new AppPage(pageId, url, (command, lifetime) => this.request(command, undefined, lifetime), () => {
      this.pages.delete(pageId);
      void this.request({ type: "page_close", pageId }).catch(() => {});
    }, changed);
    this.pages.set(pageId, page);
    const cancel = () => page.close();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await page.prepare();
      signal.throwIfAborted();
      return page;
    } catch (error) { page.close(); throw error; }
    finally { signal.removeEventListener("abort", cancel); }
  }

  retainReceiverStats(reading: Promise<void>): void {
    this.receiverStats.add(reading);
    void reading.catch(() => {}).finally(() => this.receiverStats.delete(reading));
  }

  recordReceiver(pairId: string, flowId: string, observation: ReceiverObservation): Promise<void> | undefined {
    if (!this.authenticated || this.socket.readyState !== WebSocket.OPEN) return;
    const recorded = this.request<void>({ type: "receiver_observation", pairId, flowId, observation }).catch(() => {});
    this.retainReceiverStats(recorded);
    return recorded;
  }

  async connectionMetrics(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<NativeConnectionMetrics> {
    signal?.throwIfAborted();
    if (!this.connected) throw new Error("app_disconnected");
    return nativeConnectionMetricsSchema.parse(await this.request({ type: "connection_metrics", roomId, publicationId }, crypto.randomUUID(), signal));
  }

  async relayCapacity(signal?: AbortSignal): Promise<NativeRelayCapacity> {
    signal?.throwIfAborted();
    if (!this.connected) throw new Error("app_disconnected");
    return nativeRelayCapacitySchema.parse(await this.request({ type: "relay_capacity", action: "read" }, crypto.randomUUID(), signal));
  }

  async setRelayCapacity(current: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity> {
    if (!this.connected) throw new Error("app_disconnected");
    const { sessionId } = current;
    return nativeRelayCapacitySchema.parse(await this.request({ type: "relay_capacity", action: "set", sessionId, capacity }));
  }

  async waitReady(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.readyWaiters++;
    try {
      await (signal ? abortable(this.ready, signal) : this.ready);
      signal?.throwIfAborted();
    } finally {
      this.readyWaiters--;
      // An in-flight admission remains useful while another caller is waiting.
      if (signal?.aborted && this.readyWaiters === 0 && !this.connected && !this.lifetime.signal.aborted) {
        this.close(new DOMException("App connection cancelled", "AbortError"));
        this.handlers.onClose();
      }
    }
  }

  async open(room: RoomSettings & { id: string }): Promise<RoomSummary> {
    await this.ready;
    const result = openRoomResultSchema.safeParse(await this.request({ type: "open", room }));
    if (!result.success) throw new Error("invalid_app_response");
    if (result.data.type === "settings_rejected") throw new RoomSettingsRejected(result.data.reason);
    if (result.data.room.id !== room.id) throw new Error("invalid_app_response");
    return result.data.room;
  }

  async localEndpoint(signal?: AbortSignal): Promise<string | null> {
    if (!this.connected) throw new Error("app_disconnected");
    return z.object({ sessionId: z.uuid().nullable() }).parse(
      await this.request({ type: "local_endpoint" }, undefined, signal)).sessionId;
  }

  async describeHosting(signal?: AbortSignal) {
    await this.ready;
    return this.roomHosting.describe(signal ? anySignal([signal, this.lifetime.signal]) : this.lifetime.signal);
  }
  async clearHostMedia() { await this.ready; return this.roomHosting.clearMedia(); }
  async snapshotRoom(roomId: string, signal?: AbortSignal): Promise<Blob> { await this.ready; return this.roomHosting.snapshot(roomId, signal); }
  async restoreRoom(archive: Blob): Promise<RoomSummary> {
    await this.ready;
    return this.roomHosting.restore(archive).catch(noRestoreSpace("app_storage_full"));
  }

  async sources(signal?: AbortSignal): Promise<NativeCaptureSources> {
    signal?.throwIfAborted();
    // Share the socket read while at least one caller still needs its result.
    if (!this.pendingSources) {
      const reading = new AbortController();
      const result = this.readSources(reading.signal).finally(() => {
        if (this.pendingSources?.reading === reading) this.pendingSources = undefined;
      });
      this.pendingSources = { reading, result, readers: 0 };
    }
    const pending = this.pendingSources;
    pending.readers++;
    if (!signal) return pending.result;
    return new Promise<NativeCaptureSources>((resolve, reject) => {
      const abort = () => {
        if (--pending.readers === 0 && this.pendingSources === pending) {
          this.pendingSources = undefined;
          pending.reading.abort(new Error("request_cancelled"));
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      pending.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  private async readSources(signal: AbortSignal): Promise<NativeCaptureSources> {
    await this.ready;
    const complete = debugOperation("native", "capture-targets");
    try {
      const result = await this.request({ type: "targets" }, undefined, signal);
      signal.throwIfAborted();
      const { windowIcons, ...sources } = captureSourcesSchema.parse(result);
      if (windowIcons) for (const target of sources.sources) {
        if (target.kind !== "window") continue;
        const icon = windowIcons[target.sourceId];
        // Keep picker artwork out of serialized preview and capture requests.
        if (typeof icon === "string" && icon.startsWith("data:image/png;base64,")) {
          Object.defineProperty(target, "appIcon", { value: icon });
        }
      }
      // Respect the App’s slots, with one for older Apps and at most two outstanding requests from this page.
      this.previewLimit = Math.min(2, sources.previewConcurrency ?? 1);
      this.previewBatch.stopped = true;
      this.previewBatch = { stopped: sources.windowsCaptureUnavailable === true };
      this.activationURL = sources.activationURL;
      this.renderEndpoints = sources.renderEndpoints ?? undefined;
      this.processAudioExclusion = sources.processAudioExclusion;
      this.captureCursorControl = sources.captureCursorControl === true;
      this.captureCodecs = sources.codecs;
      this.strictEncoding = sources.strictEncoding === true;
      this.liveEncoding = sources.liveEncoding === true;
      complete("ready");
      return sources;
    } catch (error) {
      // OS errors and schema exceptions can contain local source descriptions.
      const code = error instanceof z.ZodError ? "invalid_response" : error instanceof Error ? error.message : "";
      const known = ["invalid_response", "app_disconnected", "request_cancelled", "capture_targets_failed", "capture_worker_executable_missing", "permission_denied"];
      complete(known.includes(code) ? code : "native_error");
      throw error;
    }
  }

  async preview(target: NativeCaptureTarget, signal?: AbortSignal): Promise<string | null> {
    const batch = this.previewBatch;
    if (target.kind === "picker" || signal?.aborted || batch.stopped) return null;
    if (this.previewsInFlight >= this.previewLimit) {
      const acquired = await new Promise<boolean>(resolve => {
        const cancel = () => {
          this.previewQueue.delete(resume);
          resolve(false);
        };
        const resume = () => {
          this.previewQueue.delete(resume);
          signal?.removeEventListener("abort", cancel);
          resolve(true);
        };
        this.previewQueue.add(resume);
        signal?.addEventListener("abort", cancel, { once: true });
      });
      if (!acquired) return null;
    } else this.previewsInFlight++;
    try {
      if (!this.connected || signal?.aborted || batch.stopped) return null;
      const id = crypto.randomUUID();
      const pending = this.request({ type: "preview", target }, id);
      const cancel = () => { void this.request({ type: "cancel_preview", requestId: id }).catch(() => {}); };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const result = previewSchema.parse(await pending);
        // A sibling crash stops new work. Only a refreshed catalog retires this image.
        return signal?.aborted || batch !== this.previewBatch ? null : result;
      } catch (error) {
        // A driver crash can repeat for every visible source. A new catalog
        // starts a fresh batch. A single closed window only loses its own image.
        if (error instanceof Error && error.message === "capture_picker_unavailable") batch.stopped = true;
        return null;
      } finally { signal?.removeEventListener("abort", cancel); }
    } finally {
      // Hand the slot on only once the App has acknowledged stop/join.
      const next = this.previewQueue.values().next().value;
      if (next && this.previewsInFlight <= this.previewLimit) next();
      else this.previewsInFlight--;
    }
  }

  private cancelPreparationOnAbort(publicationId: string, requestId: string, signal?: AbortSignal): () => void {
    const cancel = () => { void this.cancelCapture(publicationId, requestId).catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    return () => signal?.removeEventListener("abort", cancel);
  }

  async prepareCapture(publicationId: string, roomId: string, {
    target, audio, showCaptureBorder, showCursor, excludeAudio, renderEndpointId, profile, codecMode, encodingExecution, gain = 1,
  }: NativeCaptureSelection & { profile: QualityProfile; codecMode: BrowserVideoCodecMode; encodingExecution: EncodingExecution; gain?: number }, signal?: AbortSignal): Promise<PreparedNativeCapture> {
    signal?.throwIfAborted();
    const settings = { width: profile.resolution.width, height: profile.resolution.height,
      fps: profile.maxFramerate, bitrate: profile.maxBitrate, degradationPreference: profile.degradationPreference };
    if (!this.connected) throw new Error("app_disconnected");
    if (renderEndpointId !== undefined && (!audio || target.kind !== "display" || excludeAudio || !this.renderEndpoints?.some(device => device.id === renderEndpointId))) throw new Error("render endpoint unavailable");
    if (excludeAudio && (!audio || target.kind !== "display" || excludeAudio.kind !== "window" || !this.processAudioExclusion)) throw new Error("audio exclusion unavailable");
    const preparation = { kind: "capture", requestId: crypto.randomUUID() } as const;
    this.prepared.set(publicationId, preparation);
    const unlisten = this.cancelPreparationOnAbort(publicationId, preparation.requestId, signal);
    let reply: unknown;
    try {
      reply = await this.request({ type: "prepare_capture", publicationId, roomId, target, audio, settings, ...captureEncoding(codecMode, encodingExecution, this.strictEncoding), showCaptureBorder,
        showCursor: this.captureCursorControl && (target.kind === "window" || target.kind === "display") ? showCursor : undefined,
        audioSettings: { bitrate: profile.maxAudioBitrate ?? 128_000, gain }, ...(excludeAudio ? { excludeAudio } : {}), renderEndpointId }, preparation.requestId);
    } catch (error) {
      // A rejected prepare owns no lease. Another source may still be preparing.
      if (this.prepared.get(publicationId) === preparation) this.prepared.delete(publicationId);
      throw error;
    } finally { unlisten(); }
    if (this.prepared.get(publicationId) !== preparation) throw new DOMException("Capture cancelled", "AbortError");
    const capture = preparedCaptureSchema.safeParse(reply);
    if (capture.success) return capture.data;
    await this.cancelCapture(publicationId).catch(() => {});
    throw capture.error;
  }

  async prepareExternalInput(publicationId: string, roomId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const preparation = { kind: "external", requestId: crypto.randomUUID() } as const;
    this.prepared.set(publicationId, preparation);
    const unlisten = this.cancelPreparationOnAbort(publicationId, preparation.requestId, signal);
    let reply: unknown;
    try {
      reply = await this.request({ type: "prepare_external_input", publicationId, roomId }, preparation.requestId);
    } catch (error) {
      if (this.prepared.get(publicationId) === preparation) this.prepared.delete(publicationId);
      throw error;
    } finally { unlisten(); }
    if (this.prepared.get(publicationId) !== preparation) throw new DOMException("Input cancelled", "AbortError");
    const input = externalInputSchema.safeParse(reply);
    if (!input.success) {
      await this.cancelCapture(publicationId).catch(() => {});
      throw input.error;
    }
    this.prepared.delete(publicationId);
    this.externalInputs.set(publicationId, { ...input.data, state: "waiting", started: false });
  }

  startExternalInput(publicationId: string) {
    const input = this.externalInputs.get(publicationId);
    if (!input) throw new DOMException("Input cancelled", "AbortError");
    if (input.started) return;
    input.started = true;
    const prepared = this.prepared.get(publicationId);
    return prepared?.kind === "external" ? prepared.event : undefined;
  }

  async releaseExternalInput(publicationId: string): Promise<void> {
    const input = this.externalInputs.get(publicationId);
    if (!input) return this.cancelling.get(publicationId);
    if (input.started) return;
    // Detach before another picker can reuse this ID. The App orders cancellation before its next prepare.
    this.externalInputs.delete(publicationId);
    if (this.prepared.get(publicationId)?.kind === "external") this.prepared.delete(publicationId);
    if (this.connected) await this.request({ type: "cancel_external_input", publicationId });
  }

  async setSourceAudio(publicationId: string, bitrate: number, gain: number): Promise<void> {
    if (!this.hasSourceAudioControl(publicationId)) throw new Error("capture_unavailable");
    await this.request({ type: "capture_audio_settings", publicationId, settings: { bitrate, gain } });
    if (!this.hasSourceAudioControl(publicationId)) throw new DOMException("Capture cancelled", "AbortError");
  }

  hasSourceAudioControl(publicationId: string): boolean {
    return this.connected && this.captures.get(publicationId)?.kind !== "external"
      && (this.captures.has(publicationId) || !!this.screenPreparation(publicationId));
  }

  sourceMicrophone(publicationId: string): NativeSourceMicrophone | undefined {
    return this.captures.has(publicationId) ? this.audioStates.get(publicationId)?.microphone : undefined;
  }

  hasSourceAudio(publicationId: string): boolean {
    return this.captures.has(publicationId) && !!this.audioStates.get(publicationId)?.sourceAudio;
  }

  async sourceMicrophones(signal?: AbortSignal): Promise<CaptureDevice[]> {
    await this.ready;
    return z.array(z.object({ id: z.string(), label: z.string() })).parse(await this.request({ type: "microphones" }, undefined, signal));
  }

  async setSourceMicrophone(publicationId: string, roomId: string, settings: NativeSourceMicrophone): Promise<void> {
    for (const request of this.requests.values()) {
      if (request.command.type === "capture_microphone" && request.command.publicationId === publicationId)
        request.pickerURL = null;
    }
    const applied = microphoneSchema.parse(await this.editCapture(publicationId, { type: "capture_microphone", roomId, settings }));
    this.audioStates.set(publicationId, { sourceAudio: this.audioStates.get(publicationId)?.sourceAudio ?? false, microphone: applied });
    this.handlers.onCaptureControlsChanged?.(publicationId);
  }

  private async editCapture(publicationId: string, command: AppCommand, signal?: AbortSignal): Promise<unknown> {
    const captureId = this.captureId(publicationId);
    if (!captureId) throw new Error("capture_unavailable");
    let result: unknown;
    try {
      result = await this.request({ ...command, publicationId, captureId }, undefined, signal);
    } catch (error) {
      if (!this.connected || this.captureId(publicationId) === captureId) throw error;
      throw new DOMException("Capture replaced", "AbortError");
    }
    if (this.captureId(publicationId) !== captureId) throw new DOMException("Capture replaced", "AbortError");
    signal?.throwIfAborted();
    return result;
  }

  async setCapturePaused(publicationId: string, paused: boolean): Promise<void> {
    await this.editCapture(publicationId, { type: "capture_paused", paused });
  }

  async setCaptureDirectLimit(publicationId: string, limit: number | null): Promise<void> {
    if (!this.screens.has(publicationId)) throw new Error("capture_unavailable");
    await this.request({ type: "capture_direct_limit", publicationId, limit });
  }

  async setCaptureTitle(publicationId: string, title: string | null): Promise<void> {
    await this.editCapture(publicationId, { type: "capture_title", title });
  }

  async setCaptureQuality(publicationId: string, profile: QualityProfile): Promise<void> {
    await this.editCapture(publicationId, { type: "capture_video_settings", settings: {
      width: profile.resolution.width, height: profile.resolution.height, fps: profile.maxFramerate, bitrate: profile.maxBitrate,
      degradationPreference: profile.degradationPreference,
    } });
  }

  async setCaptureEncoding(publicationId: string, codecMode: BrowserVideoCodecMode, encodingExecution: EncodingExecution, signal: AbortSignal) {
    if (!this.supportsLiveCaptureEncoding(publicationId)) throw new Error("capture_unavailable");
    this.requireCaptureCodec(codecMode, encodingExecution);
    const result = await this.editCapture(publicationId, { type: "capture_encoding",
      ...captureEncoding(codecMode, encodingExecution, this.strictEncoding) }, signal);
    return appliedCaptureCodec(z.object({ codec: z.string().min(1) }).parse(result).codec, codecMode);
  }

  async commitCapture(publicationId: string, captureId: string, controlOff = false): Promise<AppCapture> {
    const prepared = this.prepared.get(publicationId);
    if (!prepared) throw new DOMException("Capture cancelled", "AbortError");
    if (prepared.kind === "capture") prepared.committing = true;
    await this.request({ type: "commit_prepared_capture", publicationId, captureId, ...(controlOff && { controlOff }) });
    if (this.prepared.get(publicationId) !== prepared) throw new DOMException("Capture cancelled", "AbortError");
    this.prepared.delete(publicationId);
    const capture: AppCapture = { id: captureId, kind: prepared.kind };
    this.captures.set(publicationId, capture);
    if (capture.kind === "external") this.audioStates.delete(publicationId);
    return capture;
  }

  async transferSource(publicationId: string, toSessionId: string): Promise<void> {
    const captureId = this.captures.get(publicationId)?.id;
    if (!captureId) throw new Error("capture_unavailable");
    await this.request({ type: "transfer_source", publicationId, captureId, toSessionId });
  }

  async cancelExternalInput(publicationId: string): Promise<void> {
    const input = this.externalInputs.get(publicationId);
    if (!input || input.state === "live") return;
    if (this.connected) await this.request({ type: "cancel_external_input", publicationId });
    const candidate = this.externalInputs.get(publicationId);
    if (!candidate || candidate.token !== input.token || candidate.state === "live") return;
    if (this.prepared.get(publicationId)?.kind === "external") this.prepared.delete(publicationId);
    if (this.captures.get(publicationId)?.kind === "external")
      this.externalInputs.set(publicationId, { ...candidate, captureId: undefined });
    else this.externalInputs.delete(publicationId);
  }

  async cancelCapture(publicationId: string, preparationId?: string): Promise<void> {
    const prepared = this.prepared.get(publicationId);
    if (preparationId !== undefined && prepared?.requestId !== preparationId) return;
    this.prepared.delete(publicationId);
    const external = prepared?.kind === "external";
    const pending = [...this.requests].filter(([id, { command }]) => preparationId ? id === preparationId
      : command.publicationId === publicationId && (external ? command.type === "prepare_external_input"
        : command.type === "prepare_capture" || command.type === "capture_microphone"));
    if (!prepared && !pending.length) return this.cancelling.get(publicationId);
    const cancelling = this.connected
      ? this.request<void>({ type: external ? "cancel_external_input" : "cancel_capture", publicationId })
      : undefined;
    // Stop and picker Cancel can join the wire cancellation after local rejection.
    if (cancelling) this.cancelling.set(publicationId, cancelling);
    for (const [id, request] of pending) {
      this.requests.delete(id);
      request.reject(new DOMException("Capture cancelled", "AbortError"));
    }
    try { await cancelling; }
    finally {
      if (this.cancelling.get(publicationId) === cancelling) this.cancelling.delete(publicationId);
    }
  }

  async stopCapture(publicationId: string, successorWatchId?: string): Promise<string | void> {
    if (successorWatchId) {
      const captureId = this.captures.get(publicationId)?.id;
      if (!captureId) throw new Error("capture_unavailable");
      await this.request({ type: "stop_capture", publicationId, captureId, successorWatchId });
      if (this.captures.get(publicationId)?.id !== captureId) throw new DOMException("Capture replaced", "AbortError");
      this.captures.delete(publicationId);
      if (!this.prepared.has(publicationId)) this.externalInputs.delete(publicationId);
      this.audioStates.delete(publicationId);
      return;
    }
    const capture = this.captures.get(publicationId);
    const external = this.externalInputs.get(publicationId);
    const prepared = this.prepared.get(publicationId);
    const cancelling = this.cancelling.get(publicationId);
    if (!this.connected || (!capture && !prepared && !external)) {
      await cancelling;
      return;
    }

    let stopped = publicationId;
    if (capture?.kind === "capture") {
      await Promise.all([this.request({ type: "stop_selected_capture", captureId: capture.id }), cancelling?.catch(() => {})]);
      const current = [...this.captures].find(([, value]) => value === capture)?.[0];
      if (!current) return;
      stopped = current;
    } else {
      await Promise.all([this.request({ type: "stop_capture", publicationId }), cancelling?.catch(() => {})]);
      if (this.captures.get(publicationId) !== capture) return;
    }

    this.captures.delete(stopped);
    this.audioStates.delete(stopped);
    if (this.externalInputs.get(publicationId) === external) this.externalInputs.delete(publicationId);
    if (this.prepared.get(publicationId) === prepared) this.prepared.delete(publicationId);
    return stopped;
  }

  async inputPolicy(publicationId: string, policy: { mode: RemoteControlMode; password?: string; simultaneous?: boolean }): Promise<void> {
    await this.editCapture(publicationId, { type: "input_policy", ...policy });
  }

  async inputDecide(publicationId: string, controllerSessionId: string, intent: string, allow: boolean, stopShortcut?: number): Promise<void> {
    await this.request({ type: "input_decide", publicationId, controllerSessionId, intent, allow, stopShortcut });
  }

  async inputShortcut(publicationId: string, key: number): Promise<RemoteStopShortcut> {
    return remoteStopShortcutSchema.parse(await this.editCapture(publicationId, { type: "input_shortcut", key }));
  }

  stopCaptures(retained?: { has(publicationId: string): boolean }): void {
    for (const id of new Set([...this.screens, ...this.prepared.keys()])) {
      if (!retained?.has(id)) void this.stopCapture(id).catch(() => {});
      else void this.cancelCapture(id).catch(() => {});
    }
  }

  close(error?: Error): void {
    if (this.lifetime.signal.aborted) return;
    const reason = error ?? new Error("app_disconnected");
    const drain = !error && this.connected && this.receiverStats.size > 0;
    this.preparation = [];
    this.lifetime.abort(reason);
    this.captures.clear();
    this.externalInputs.clear();
    this.audioStates.clear();
    this.prepared.clear();
    this.socket.onclose = null;
    for (const page of this.pages.values()) page.retire();
    this.rejectReady(reason);
    const finish = () => {
      this.authenticated = false;
      this.socket.close();
      for (const request of this.requests.values()) request.reject(reason);
      this.requests.clear();
    };
    if (!drain) return finish();
    // Only terminal receiver observations may outlive control, until the App acknowledges them.
    for (const [id, request] of this.requests) {
      if (request.command.type === "receiver_observation") continue;
      this.requests.delete(id);
      request.reject(reason);
    }
    void boundedDiagnosticSample(Promise.allSettled(this.receiverStats)).catch(() => {}).finally(finish);
  }
}
