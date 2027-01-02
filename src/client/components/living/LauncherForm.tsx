import { ChannelInlineConfirm } from "../../channel/components/ChannelInlineConfirm";
import { ChannelSettingsActions } from "../../channel/components/ChannelSettingsDialog";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { NumberControl } from "./NumberControl";
import { DisclosureSummary, Btn, Pill, SegmentedChoice } from "./primitives";
import { Glyph, type GlyphName } from "../../ui/icons";
import { isCopyKey, useCopy, type CopyKey } from "../../ui/copy";
import type { AppMode } from "../../lib/app-launch";
import { completeSiteAddress, publicSiteOrigin } from "../../lib/site-address";
import type { AddressCheck, OwnAddressCheck, TunnelAddress, LauncherTunnelAction, TemporaryAddress } from "../../native/temporary-address";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { useCountdown } from "../../ui/use-countdown";
import { LoadingStatus } from "./WaitingStatus";
import { GuideLink } from "../GuideLink";
import { ReportProblemButton } from "./ReportProblem";
import type { ChannelErrorCopy } from "../../ui/error-presentation";
import defaultTunnel from "../../../shared/default-tunnel.txt?raw";
import { useLongWait } from "../../ui/long-wait";
import "./launcher-form.css";

/** Copies one address. The button says what the last press did, and a screen reader hears the same. */
export function CopyAction({ value, action = "common.copy" }: { value: string; action?: "common.copy" | "common.copyLink" }) {
  const { t } = useCopy();
  const clipboard = useClipboardResult(value);
  const label = clipboard.status === "copied" ? "common.copied" : clipboard.status === "failed" ? "common.copyFailed" : action;
  return <>
    <Btn icon={clipboard.status === "copied" ? "check" : "copy"} size="dense" quiet title={label}
      cap={{ text: t(label), captions: [t(action), t("common.copied"), t("common.copyFailed")] }} onClick={clipboard.copy} />
    <span role="status" aria-atomic="true" className="visually-hidden">{clipboard.status !== "idle" && t(label)}</span>
  </>;
}

type AddressFailure = Omit<Extract<TemporaryAddress, { state: "unavailable" }>, "state">;

const ADDRESS_REASONS: Record<string, CopyKey> = {
  "tunnel-exited": "client.launch.address.reason.exited",
  "tunnel-unavailable": "client.launch.address.reason.unavailable",
};

const PROVIDER_STAGES: Record<string, CopyKey> = {
  "requesting-address": "client.launch.address.stage.allocation",
  "address-request-failed": "client.launch.address.stage.allocation",
  "address-response-invalid": "client.launch.address.stage.allocation",
  "address-rejected": "client.launch.address.stage.allocation",
  "awaiting-edge-registration": "client.launch.address.stage.registration",
  "edge-registered": "client.launch.address.stage.disconnected",
};

/** Show the next action available to the person, then the automatic retry. Without either time there is nothing to
 *  wait for, and the person may ask at once. */
function useRetryCountdown(retryAt?: number, manualAt?: number) {
  const { t } = useCopy();
  const now = performance.now();
  const locked = manualAt !== undefined && manualAt > now;
  const manual = locked && (retryAt === undefined || manualAt < retryAt);
  const deadline = manual ? manualAt : retryAt;
  const seconds = useCountdown(deadline, now);
  const label = !seconds ? "client.launch.address.retryDue" : manual ? "common.retryWait"
    : seconds === 1 ? "client.launch.address.retryInOne" : "client.launch.address.retryIn";
  return {
    text: deadline === undefined ? undefined : t(label, { seconds: String(seconds) }),
    enabled: !locked && (retryAt === undefined || seconds > 0),
  };
}

/** One request about an address at a time. An answer that never came is said, so the person looks before asking again. */
function useAddressRequest<Action extends string>() {
  const { t } = useCopy();
  const [busy, setBusy] = useState<Action>();
  const [unconfirmed, setUnconfirmed] = useState(false);
  const run = (action: Action, task: () => Promise<void>) => {
    setBusy(action);
    setUnconfirmed(false);
    void task().catch(() => setUnconfirmed(true)).finally(() => setBusy(undefined));
  };
  const notice = unconfirmed && <p role="alert"><Glyph name="alert" size={16} /><span>{t("client.launch.address.unconfirmed")}</span></p>;
  return { busy, run, notice };
}

/** An address's controls follow its state, so an answer or a later state can take away the focused one. The block then
 *  takes focus, which would otherwise fall to the page. */
function useAddressBlock() {
  const block = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const node = block.current, last = focused.current;
    if (!node || !last || last.isConnected) return;
    focused.current = null;
    if (node.ownerDocument.activeElement === node.ownerDocument.body) node.focus({ preventScroll: true });
  });
  return {
    ref: block, tabIndex: -1,
    onFocus: (event: FocusEvent) => { focused.current = event.target; },
    onBlur: (event: FocusEvent) => { if (event.relatedTarget && !block.current?.contains(event.relatedTarget)) focused.current = null; },
  };
}

// A line and what can be done about it share a row: the address and its actions, the state and its request, why it
// failed and the guide. A countdown keeps a line of its own below, so it never moves an action.
function addressRequest(status: ReactNode, actions: ReactNode) {
  return <div className="lr-launcher-address-request">
    {status}{actions && <div className="lr-launcher-address-actions">{actions}</div>}
  </div>;
}

/** An address is a link only while it opens. */
function AddressLine({ address, opens = true }: { address: string; opens?: boolean }) {
  const { t } = useCopy();
  return <p className="lr-launcher-public-address"><span>{t("client.connect.siteAddress")}</span>{" "}
    {opens ? <a href={address} target="_blank" rel="noopener noreferrer">{address}</a> : <span dir="ltr">{address}</span>}</p>;
}

/** What this device found wrong with an address. Another Piik answering it means friends are sent elsewhere; no answer
 *  the App could judge is said as what it is, a finding of this device's. */
const ADDRESS_CHECKS: Partial<Record<AddressCheck, CopyKey>> = {
  different_channel: "client.launch.address.check.differentChannel",
  unverified: "client.launch.address.check.unverified",
};
function checkLine(message: string, actions: ReactNode) {
  return addressRequest(<p role="status" data-check><Glyph name="alert" size={16} /><span>{message}</span></p>, actions);
}

/** An address the running channel has without asking anyone for it: this network's, or the person's own site. */
export function LauncherAddress({ address, check, checking, onCheck, children }: {
  address: string; check?: AddressCheck; checking?: boolean; onCheck?(): void; children?: ReactNode;
}) {
  const { t } = useCopy();
  const block = useAddressBlock();
  const found = check && ADDRESS_CHECKS[check];
  return <div {...block} className="lr-launcher-address">
    {addressRequest(<AddressLine address={address} />, <><CopyAction value={address} />{children}</>)}
    {found && checkLine(t(found), <>
      {onCheck && <Btn icon="refresh" size="dense" title="common.retry" cap="common.retry" busy={checking} disabled={checking} onClick={onCheck} />}
      <GuideLink topic="existingAddress" />
    </>)}
  </div>;
}

/** The person's own site. What serves it, a proxy of theirs, is set up outside the App. So the App asks it when the
 *  launcher opens, and again on request or when the person comes back, until it has opened. A finding belongs to the
 *  launch and address it was made for: the launcher keys this by both. */
export function LauncherOwnAddress({ address, onCheck }: { address: string; onCheck(signal: AbortSignal): Promise<OwnAddressCheck> }) {
  const [check, setCheck] = useState<AddressCheck>();
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController>(undefined);
  /** One question at a time: whoever asks meanwhile gets the answer under way. */
  const ask = () => {
    if (request.current) return;
    const asked = request.current = new AbortController();
    const settle = (found?: OwnAddressCheck) => {
      if (request.current !== asked) return;
      request.current = undefined;
      setChecking(false);
      if (found?.origin === address) setCheck(found.check);
    };
    setChecking(true);
    // An App out of reach is the launcher's to say.
    onCheck(asked.signal).then(settle, () => settle());
  };
  const drop = () => { request.current?.abort(); request.current = undefined; };
  const askAgain = useEffectEvent(() => { if (check !== "verified") ask(); });
  useEffect(() => {
    // Back can return to this very page. A question under way then says nothing about now.
    const restored = (event: PageTransitionEvent) => { if (event.persisted) { drop(); askAgain(); } };
    askAgain();
    window.addEventListener("focus", askAgain);
    window.addEventListener("pageshow", restored);
    return () => {
      drop();
      window.removeEventListener("focus", askAgain);
      window.removeEventListener("pageshow", restored);
    };
  }, []);
  return <LauncherAddress address={address} check={check} checking={checking} onCheck={ask} />;
}

/** How a card reads a temporary address that is not served: stopped by its person, or unavailable. The invitation
 *  trigger repeats its line. */
export function readUnavailableAddress(address: { reason: string }) {
  const stopped = address.reason === "tunnel-stopped";
  const line: { key: CopyKey; glyph: GlyphName } = stopped
    ? { key: "client.launch.address.stopped", glyph: "stop" } : { key: "client.launch.address.unavailable", glyph: "alert" };
  return { stopped, line };
}

/** Replacing a working address requires confirmation because its current links will stop working. */
export function LauncherTemporaryAddress({ address, onReplace, onRetry, onCancel }: {
  address: TemporaryAddress;
  onReplace?(): Promise<void>;
  onRetry?(): Promise<void>;
  onCancel?(): Promise<void>;
}) {
  const { t } = useCopy();
  const { busy, run, notice: requestNotice } = useAddressRequest<"replace" | "retry" | "cancel">();
  const block = useAddressBlock();
  const origin = address.state === "published" ? address.origin : "";
  const waiting = address.state === "acquiring" && address.lastFailure ? address : undefined;
  const retry = useRetryCountdown(waiting?.retryAt, onRetry ? waiting?.manualRetryAt : undefined);
  const acquiring = address.state === "acquiring";
  const slowAcquiring = useLongWait(useMemo(() => acquiring ? performance.now() : undefined, [acquiring]));
  const explain = (failure: AddressFailure) => {
    if (failure.provider?.stage === "allocation-http-status" && failure.provider.httpStatus) {
      return t(failure.provider.httpStatus === 429 ? "client.launch.address.rateLimited" : "client.launch.address.httpStatus", { status: String(failure.provider.httpStatus) });
    }
    const stageKey = failure.provider?.stage ? PROVIDER_STAGES[failure.provider.stage] : undefined;
    if (stageKey) return t(stageKey);
    return t(ADDRESS_REASONS[failure.reason] ?? "client.launch.address.reason.other", { status: String(failure.status ?? "") });
  };
  if (address.state === "acquiring") {
    const retryAction = onRetry && waiting?.manualRetryAt !== undefined && <Btn icon="refresh" size="dense" title="common.retry" cap="common.retry"
      disabled={!!busy || !retry.enabled} busy={busy === "retry"} onClick={() => run("retry", onRetry)} />;
    const cancelAction = onCancel && <Btn icon="x" size="dense" quiet title="client.launch.address.cancel" cap="client.launch.address.cancel"
      busy={busy === "cancel"} disabled={!!busy} onClick={() => run("cancel", onCancel)} />;
    return <div {...block} className="lr-launcher-address" data-state="acquiring" data-retrying={!!address.lastFailure || address.attempt > 1 || undefined}>
      {addressRequest(<LoadingStatus label={address.lastFailure ? "client.launch.address.attemptFailed" : "client.launch.address.acquiring"}
        vars={{ attempt: String(address.attempt) }} still={!!address.lastFailure} compact />, (retryAction || cancelAction) && <>{retryAction}{cancelAction}</>)}
      {address.lastFailure ? addressRequest(<p>{explain(address.lastFailure)}</p>, <GuideLink topic="publicAddress" />)
        : slowAcquiring && <GuideLink topic="publicAddress" />}
      {retry.text && <p><span role="timer">{retry.text}</span></p>}
      {requestNotice}
    </div>;
  }
  if (address.state === "unavailable") {
    const { stopped, line } = readUnavailableAddress(address);
    return <div {...block} className="lr-launcher-address" data-state={stopped ? "stopped" : "unavailable"}>
      {addressRequest(<p role="status"><Glyph name={line.glyph} size={16} /><span>{t(line.key)}</span></p>,
        onReplace && <Btn icon="refresh" size="dense" title="client.launch.address.acquire" cap="client.launch.address.acquire"
          busy={busy === "replace"} disabled={!!busy} onClick={() => run("replace", onReplace)} />)}
      {!stopped && addressRequest(<p>{explain(address)}</p>, <GuideLink topic="publicAddress" />)}
      {requestNotice}
    </div>;
  }
  return <div {...block} className="lr-launcher-address" data-state="published">
    {addressRequest(<AddressLine address={address.origin} />, <>
      <CopyAction value={address.origin} />
      {onReplace && <ChannelInlineConfirm key={origin} icon="link" size="dense" quiet label={t("client.launch.address.replace")}
        question={t("client.launch.address.replaceNote")} busy={busy === "replace"} disabled={!!busy} onConfirm={() => run("replace", onReplace)} />}
    </>)}
    {address.reachable === false && <GuideLink topic="publicAddress" />}
    {requestNotice}
  </div>;
}

const TUNNEL_REASONS: Record<string, CopyKey> = {
  join_key: "client.launch.tunnel.reason.joinKey",
  version_retired: "client.launch.tunnel.reason.versionRetired",
  rate_limited: "client.launch.tunnel.reason.rateLimited",
  capacity: "client.launch.tunnel.reason.capacity",
  invalid_origin: "client.launch.tunnel.reason.invalidOrigin",
  transport: "client.launch.tunnel.reason.transport",
  rejected: "client.launch.tunnel.reason.rejected",
  storage: "client.connect.saveFailed",
};

/** How a card reads the App's state of a tunnel node's address. The invitation trigger repeats its status line. */
export function readTunnelAddress(tunnel: TunnelAddress) {
  const working = tunnel.state === "connecting" || tunnel.state === "retiring";
  const kept = !tunnel.retiring && tunnel.state !== "retiring";
  // The node did not take the last request: a kept address it does not serve, or a revoke it has not confirmed.
  const stuck = tunnel.retiring ? !working : tunnel.state === "unavailable";
  // What the node said when it did not take a request decides what can be asked of it.
  const reason = stuck ? tunnel.reason : undefined;
  // Another device serves the kept address now: this one takes it back with the same key, only when asked.
  const elsewhere = kept && reason === "superseded";
  // A kept address revoked here or elsewhere, or one the node no longer knows, is gone; a new one comes only on request.
  const gone: CopyKey | undefined = !kept ? undefined
    : tunnel.state === "offline" && !tunnel.url || reason === "retired" ? "client.launch.tunnel.revoked"
    : reason === "credential" ? "client.launch.tunnel.lapsed" : undefined;
  // The App asks the node again by itself: the kept address is on its way back, not given up.
  const recovering = stuck && kept && !elsewhere && !gone && tunnel.retryAt !== undefined;
  // The status line once the node works on no request; an address the node serves needs none.
  const line: { key: CopyKey; glyph?: GlyphName } | undefined = working ? undefined
    : elsewhere ? { key: "client.launch.tunnel.superseded", glyph: "display" }
    : gone ? { key: gone, glyph: "linkOff" }
    : recovering ? { key: "client.launch.tunnel.reconnecting" }
    : stuck ? { key: kept ? "client.launch.tunnel.unavailable" : tunnel.replacing ? "client.launch.tunnel.replaceFailed"
      : "client.launch.tunnel.retireFailed", glyph: "alert" }
    : tunnel.state === "offline" ? { key: tunnel.reason === "different_channel" ? "client.launch.tunnel.otherChannel" : "client.launch.tunnel.offline" } : undefined;
  return { working, kept, stuck, reason, elsewhere, gone, recovering, line };
}

/** The address a tunnel node keeps for the channel: friends keep it across starts until it is revoked. The App owns the
 *  address and its state; this shows it, copies it, asks the node again, with a join key when the node wants one, takes
 *  it back from another device, and replaces or revokes it. Either one the node has not confirmed is only asked again,
 *  and nothing is asked of a node that no longer serves this App. An address the node no longer holds, revoked here or
 *  elsewhere or forgotten by the node, is followed by a new one only on request.
 *  The node is asked again only while the channel runs through it, as `onRetry`, `onRenew` and `onReplace` are then
 *  given: an address it gave to no running channel would lapse. */
export function LauncherTunnelAddress({ tunnel, onRetry, onRenew, onReplace, onRetire }: {
  tunnel: TunnelAddress;
  onRetry?(joinKey?: string): Promise<void>;
  /** A new address under a new key. */
  onRenew?(): Promise<void>;
  /** Another address in place of the one the running channel has. */
  onReplace?(): Promise<void>;
  /** Where the address is managed: it can be copied and retired there, and a replacement or retire not yet confirmed
   *  retried. */
  onRetire?(): Promise<void>;
}) {
  const { t } = useCopy();
  const { busy, run, notice } = useAddressRequest<LauncherTunnelAction>();
  const block = useAddressBlock();
  // The draft lives only in this node's current join form.
  const joinKey = useRef<HTMLInputElement>(null);
  const node = new URL(tunnel.server).host;
  const { working, kept, stuck, reason, elsewhere, gone, recovering, line } = readTunnelAddress(tunnel);
  // A node that no longer serves this App takes no request from it, a revoke included, until the App is updated.
  const outdated = reason === "version_retired";
  // A pending revoke can also fail at the node or while saving the result locally.
  const why = kept ? stuck && !elsewhere && !gone : outdated || reason === "rejected" || reason === "storage";
  const status = working ? <LoadingStatus label={kept ? "client.launch.tunnel.connecting" : tunnel.replacing ? "client.launch.tunnel.replacing"
      : "client.launch.tunnel.retiring"} vars={{ node }} compact />
    : recovering ? <LoadingStatus label="client.launch.tunnel.reconnecting" vars={{ node }} still compact />
    : line?.glyph ? <p role="status"><Glyph name={line.glyph} size={16} /><span>{t(line.key, { node })}</span></p>
    : line && <p>{t(line.key)}</p>;
  const ask = outdated ? undefined : !kept ? stuck && onRetire && (() => run("retire", onRetire))
    : gone ? onRenew && (() => run("renew", onRenew))
    : stuck && onRetry && (() => run("retry", () => onRetry()));
  // A node that limits requests takes none before its time, from the person either.
  const wait = useRetryCountdown(stuck ? tunnel.retryAt : undefined, ask ? tunnel.manualRetryAt : undefined);
  // A key the node asked for is sent with the retry, so the field and its retry are one form.
  const askKey = kept && reason === "join_key" ? onRetry : undefined;
  const again: CopyKey = gone ? "client.launch.tunnel.renew" : elsewhere ? "client.launch.tunnel.useHere" : "common.retry";
  // Each request is its own control, so one that goes away hands focus to the block, not to the next request.
  // Beside the key's field the request takes the field's height; beside the status it is a row's tool.
  const retry = ask && <Btn key={kept ? again : "retire"} icon={elsewhere ? "switchSource" : "refresh"} size={askKey ? "compact" : "dense"} title={again} cap={again}
    type={askKey ? "submit" : "button"}
    busy={busy === (!kept ? "retire" : gone ? "renew" : "retry")} disabled={!!busy || !wait.enabled} onClick={askKey ? undefined : ask} />;
  // The running channel changes its address in one step. An offline one serves no running channel, or belongs to another,
  // and can only be revoked.
  const end = onReplace && tunnel.state !== "offline"
    ? { action: "replace", ask: onReplace, icon: "link", label: "client.launch.address.replace", question: "client.launch.tunnel.replaceNote" } as const
    : onRetire && { action: "retire", ask: onRetire, icon: "linkOff", label: "client.launch.tunnel.retire", question: "client.launch.tunnel.retireNote" } as const;
  const check = tunnel.check && ADDRESS_CHECKS[tunnel.check];
  // A node that did not take the request leads to the same guide as a temporary address that failed; an App the node
  // no longer serves, to its update. The guide stands beside the line that says why, or below the state without one.
  const guide = check || stuck && kept && !outdated && reason !== "storage" ? <GuideLink topic="publicAddress" /> : outdated && <GuideLink topic="appVersion" />;
  return <div {...block} className="lr-launcher-address" data-state={stuck ? "unavailable" : tunnel.state}>
    {/* Only an address the node serves opens, here until a revoke is confirmed or on the device that took it over; the
        others stay readable and copyable. */}
    {tunnel.url && !gone && addressRequest(<AddressLine address={tunnel.url}
      opens={tunnel.state === "active" || tunnel.state === "retiring" || elsewhere} />,
      kept && end && <>
        <CopyAction value={tunnel.url} />
        <ChannelInlineConfirm key={end.action + tunnel.url} icon={end.icon} size="dense" quiet label={t(end.label)}
          question={t(end.question)} busy={busy === end.action} disabled={!!busy} onConfirm={() => run(end.action, end.ask)} />
      </>)}
    {check && checkLine(t(check), guide)}
    {status && addressRequest(status, !askKey && retry)}
    {why && addressRequest(<p>{t(TUNNEL_REASONS[tunnel.reason ?? ""] ?? "client.launch.tunnel.reason.other")}</p>, !check && guide)}
    {askKey && <form key={JSON.stringify([tunnel.server, tunnel.url])} className="lr-launcher-address-request" onSubmit={event => {
      event.preventDefault();
      const input = joinKey.current!;
      const submitted = input.value;
      run("retry", async () => {
        await askKey(submitted.trim() || undefined);
        if (input.value === submitted) input.value = "";
      });
    }}>
      <span className="lr-input"><Glyph name="key" size={18} /><input ref={joinKey} type="password" defaultValue="" dir="ltr" autoComplete="off" autoCapitalize="none"
        spellCheck={false} placeholder={t("client.launch.tunnel.joinKey")} aria-label={t("client.launch.tunnel.joinKey")} /></span>
      {retry}
    </form>}
    {!check && !why && guide}
    {wait.text && <p><span role="timer">{wait.text}</span></p>}
    {notice}
  </div>;
}

const MODES: Array<{
  mode: AppMode;
  icon: GlyphName;
  label: CopyKey;
  hint: CopyKey;
}> = [
  {
    mode: "link",
    icon: "globe",
    label: "client.launch.link",
    hint: "client.launch.linkHint",
  },
  {
    mode: "local",
    icon: "users",
    label: "client.launch.local",
    hint: "client.launch.localHint",
  },
];

/** Where the channel's public address comes from: Piik gets one, or the person's own site is it. */
export type PublicSource = "automatic" | "existing";
/** Who gives an automatic address: a tunnel node, which keeps it across starts, or Cloudflare, whose address is temporary. */
export type AddressProvider = "tunnel" | "temporary";
/** The start form keeps the address. A requested join key belongs to the retry form. */
export type PublicEntryDraft = { source: PublicSource; provider: AddressProvider; origin: string; tunnelServer: string };
/** The node Piik runs for anyone to publish through. The start form offers it until the channel has used another. */
export const PIIK_TUNNEL_SERVER = defaultTunnel.trim();
/** The node a tunnel address names, or the address as typed while it names none. */
function tunnelHost(address: string): string {
  const origin = publicSiteOrigin(address);
  return origin ? new URL(origin).host : address.trim();
}

/** The address a draft names, to be checked before a start: the person's own site, or the tunnel node the channel is
 *  published through. Cloudflare's address is named by no one. */
export function namedPublicAddress(draft: PublicEntryDraft): string | undefined {
  return draft.source === "existing" ? draft.origin : draft.provider === "tunnel" ? draft.tunnelServer : undefined;
}

const PUBLIC_SOURCES: Array<{ source: PublicSource; icon: GlyphName; label: CopyKey }> = [
  { source: "automatic", icon: "server", label: "client.launch.automaticAddress" },
  { source: "existing", icon: "link", label: "client.launch.existingAddress" },
];

/** A start the App could not finish, as every failure is shown: the reason the App named, the guide for a start
 *  that fails, and the App's own words. */
export function launchFailure(reason?: string, detail?: string): ChannelErrorCopy {
  const named = `client.launch.failure.${reason}`;
  const message = isCopyKey(named) ? named : "client.launch.error";
  return { code: reason ?? "launch", message, diagnosis: { message, topic: "appStartup" }, connectionHelp: false, detail };
}

/** What a restart or stop of the running channel ends. `moves`: the form asks for another address than the channel has. */
export function siteActionNotes(address?: TemporaryAddress, moves = false) {
  return address?.state === "published"
    ? { restart: "client.launch.restartTemporaryNote", stop: "client.launch.stopTemporaryNote" } as const
    : { restart: moves ? "client.launch.restartMovesNote" : "client.launch.restartNote", stop: "client.launch.stopNote" } as const;
}

export interface SiteStartControlsProps {
  restart?: { note: CopyKey; confirming: boolean; cancel(): void; confirm(): void };
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  /** The local page's port as edited, the one the App last used, and whether the last start could not open it. */
  port?: { value: number; saved?: number; failed?: boolean; onChange(value: number): void };
  publicEntry?: PublicEntryDraft & {
    localAddress: string;
    error?: string;
    onChange(next: PublicEntryDraft): void;
  };
  lan?: {
    addresses: readonly { address: string; name: string }[];
    selected: string;
    onChange: (address: string) => void;
  };
  /** The last start failed, so the action retries it. A failure the port does not explain offers a report too. */
  retry?: boolean;
  /** The form the start action submits from a dialog's footer. */
  form?: string;
}

// The caller owns submission; controls work in the launcher and its startup dialog.
export function SiteStartControls({
  mode, onModeChange, port, publicEntry, restart, lan, retry = false, form,
}: SiteStartControlsProps) {
  const { t } = useCopy();
  const submit = retry ? "common.retry" : "client.launcher.start";
  const chooseLAN = mode === "local" && lan && (lan.addresses.length !== 1 || !lan.selected);
  const accessHintId = useId();
  const AddressLabel = chooseLAN ? "label" : "div";
  // A draft changes one field at a time; the rest stays as the person left it.
  const changeEntry = (next: Partial<PublicEntryDraft>) => publicEntry?.onChange({ source: publicEntry.source, provider: publicEntry.provider,
    origin: publicEntry.origin, tunnelServer: publicEntry.tunnelServer, ...next });
  // A setting the start could not use opens where it is typed: a tunnel node's address the form cannot take, or a
  // port the App could not open, which says why under the field and is brought into view.
  const providerOptions = useRef<HTMLDetailsElement>(null);
  const portOptions = useRef<HTMLDetailsElement>(null);
  const tunnelError = Boolean(publicEntry?.error) && publicEntry?.source === "automatic" && publicEntry.provider === "tunnel";
  useEffect(() => { if (tunnelError && providerOptions.current) providerOptions.current.open = true; }, [tunnelError]);
  // The port stays marked until another is typed: the failure belongs to the value the App tried.
  const [portEdited, setPortEdited] = useState(false);
  useEffect(() => setPortEdited(false), [port?.failed]);
  const portFailed = Boolean(port?.failed) && !portEdited;
  useEffect(() => {
    const options = portOptions.current;
    if (!port?.failed || !options) return;
    options.open = true;
    // The dialog places its actions after this first pass; the field is revealed once they take their room.
    const view = options.ownerDocument.defaultView;
    const frame = view?.requestAnimationFrame(() => options.scrollIntoView({ block: "nearest" }));
    return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); };
  }, [port?.failed]);
  // A site named by its HTTPS address: the scheme may be left out, and is written in when the person moves on.
  const siteField = (label: CopyKey, icon: GlyphName, placeholder: string, value: string, change: (value: string) => void) => <>
    <label className="lr-client-public-field"><span className="c3-field-label">{t(label)}</span>
      <span className="lr-input"><Glyph name={icon} size={18} /><input inputMode="url" required dir="ltr"
        autoComplete="url" autoCapitalize="none" spellCheck={false} placeholder={placeholder} value={value}
        aria-invalid={Boolean(publicEntry?.error)} aria-describedby={publicEntry?.error ? `${accessHintId}-public-error` : undefined}
        onBlur={() => { if (completeSiteAddress(value) !== value) change(completeSiteAddress(value)); }}
        onChange={event => change(event.target.value)} /></span>
    </label>
    {publicEntry?.error && <p id={`${accessHintId}-public-error`} className="c3-settings-error" role="alert">{publicEntry.error}</p>}
  </>;
  return <>
      <div className="lr-site-start-fields">
      <div
        className="lr-client-modes"
        role="radiogroup"
        aria-label={t("client.launch.access")}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
          const index = (MODES.findIndex((choice) => choice.mode === mode) + direction + MODES.length) % MODES.length;
          onModeChange(MODES[index]!.mode);
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
        }}
      >
        {MODES.map((choice) => (
          <button
            key={choice.mode}
            type="button"
            role="radio"
            className={`lr-tile lr-client-mode${mode === choice.mode ? " is-selected" : ""}`}
            aria-checked={mode === choice.mode}
            tabIndex={mode === choice.mode ? 0 : -1}
            aria-label={t(choice.label)}
            aria-describedby={`${accessHintId}-${choice.mode}`}
            onClick={() => {
              onModeChange(choice.mode);
            }}
          >
            <Glyph name={choice.icon} size={27} />
            <span>
              <strong>{t(choice.label)}</strong>
              <small id={`${accessHintId}-${choice.mode}`}>{t(choice.hint)}</small>
            </span>
          </button>
        ))}
      </div>

      {mode === "link" && publicEntry && <div className="lr-client-public-entry">
        <fieldset className="lr-toggle lr-client-public-source">
          <legend className="visually-hidden">{t("client.launch.publicAddress")}</legend>
          {PUBLIC_SOURCES.map(({ source, icon, label }) => <label key={source}>
            <input type="radio" name={`${accessHintId}-public-source`} checked={publicEntry.source === source}
              onChange={() => changeEntry({ source })} />
            <span><Glyph name={icon} size={18} /><span>{t(label)}</span></span>
          </label>)}
        </fieldset>
        {publicEntry.source === "existing" ? <>
          {siteField("client.launch.publicAddress", "link", "https://piik.example", publicEntry.origin, origin => changeEntry({ origin }))}
          <div className="lr-client-forward-target"><span>{t("client.launch.forwardTarget")}</span>
            <div><code dir="ltr">{publicEntry.localAddress}</code><CopyAction value={publicEntry.localAddress} /></div>
          </div>
          <p>{t("client.launch.existingAddressHint")}</p>
          <GuideLink topic="existingAddress" />
          <GuideLink topic="frp" />
        </> : <>
          {/* Who gives the address is chosen right under its source. The tunnel's node is a setting of that provider,
              kept with the port's. */}
          <SegmentedChoice label={t("client.launch.provider")} value={publicEntry.provider} onChange={provider => changeEntry({ provider })}
            options={[{ value: "tunnel", label: t("client.launch.tunnel") }, { value: "temporary", label: t("client.launch.temporaryTunnel") }]} />
          {publicEntry.provider === "tunnel" && <details ref={providerOptions} className="lr-client-access-options">
            <DisclosureSummary><span>{t("client.launch.tunnel.server")}</span>
              <span className="c3-settings-value" dir="ltr">{tunnelHost(publicEntry.tunnelServer)}</span></DisclosureSummary>
            <div className="lr-client-provider">
              {siteField("client.launch.tunnel.server", "server", "https://tunnel.example",
                publicEntry.tunnelServer, tunnelServer => changeEntry({ tunnelServer }))}
            </div>
          </details>}
        </>}
      </div>}

      {mode === "local" && lan && <div className="lr-client-room-settings">
          {lan.addresses.length === 0 ? (
            <Pill icon="barsOff" tone="warn" label={t("client.launch.lanUnavailable")} />
          ) : <div className="lr-capture-device lr-client-lan">
            <AddressLabel className="lr-client-lan-label" htmlFor={chooseLAN ? `${accessHintId}-address` : undefined}><Glyph name="users" size={17} />
              <span>{t("client.launch.lanAddress")}</span>
            </AddressLabel>
            {chooseLAN ? <select id={`${accessHintId}-address`} value={lan.selected} aria-label={t("client.launch.lanAddress")}
              aria-describedby={`${accessHintId}-lan`} onChange={event => lan.onChange(event.target.value)}>
              <option value="" disabled>{t("client.launch.chooseAddress")}</option>
              {lan.addresses.map(({ address, name }) => (
                <option key={address} value={address}>{t("client.launch.addressOption", { address, name })}</option>
              ))}
            </select> : <p className="lr-client-lan-value" dir="ltr">{lan.selected}<span>{lan.addresses[0]?.name}</span></p>}
            {chooseLAN && <small id={`${accessHintId}-lan`}>{t("client.launch.lanHint")}</small>}
          </div>}
      </div>}

      {port && <details ref={portOptions} className="lr-client-access-options lr-client-port-options">
        <DisclosureSummary><span>{t("client.launch.sitePort")}</span>
          <span className="c3-settings-value">{port.value}</span></DisclosureSummary>
        <NumberControl value={port.value} min={1} max={65535} step={1} unit="" showUnit={false}
          name="site-port" label={t("client.launch.sitePort")} invalidMessage={t("client.launch.sitePortInvalid")}
          failed={portFailed} describedBy={portFailed ? `${accessHintId}-port-error` : undefined}
          disabled={false} onChange={value => { setPortEdited(true); port.onChange(value); }} className="lr-client-port">
          {input => <label><span>{t("client.launch.sitePort")}</span>{input}</label>}
        </NumberControl>
        {portFailed && <p id={`${accessHintId}-port-error`} className="c3-settings-error" role="alert">
          {t("client.launch.failure.local-port")}</p>}
        {/* What a new port changes is said once the port differs from the one the App last used. */}
        {port.saved !== undefined && port.value !== port.saved && <p className="lr-client-access-hint">
          {t(mode === "link" && publicEntry?.source === "existing" ? "client.launch.forwardPortHint" : "client.launch.sitePortHint")}</p>}
      </details>}
      </div>
      <ChannelSettingsActions lead={retry && !port?.failed && <span hidden={restart?.confirming}>
        <ReportProblemButton topic="appStartup" size="compact" quiet />
      </span>}>
        {restart && form ? <ChannelInlineConfirm icon="refresh" label={t("client.launch.restart")}
          question={t(restart.note)} form={{ id: form, confirming: restart.confirming, cancel: restart.cancel }}
          disabled={mode === "local" && lan !== undefined && !lan.selected} onConfirm={restart.confirm} />
          : <Btn icon={retry ? "refresh" : "arrowRight"} title={submit} cap={submit} tone="primary" type="submit"
            form={form} disabled={mode === "local" && lan !== undefined && !lan.selected} />}
      </ChannelSettingsActions>
  </>;
}
