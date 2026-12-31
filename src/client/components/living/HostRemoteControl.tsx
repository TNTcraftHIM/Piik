import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { diagnosisGuide } from "../../ui/diagnosis";
import type { RemoteControlRequest, RemoteStopShortcut } from "../../native/wire";
import { controlPasswordFits, type RemoteControlMode } from "../../remote-control/protocol";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import { useCopy, type CopyKey } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import { Glyph } from "../../ui/icons";
import { Btn, SwitchItem } from "./primitives";
import { RemoteControlRequestCard } from "./RemoteControlRequestCard";
import { FloatingPanel } from "./FloatingPanel";
import { RemoteShortcutSelect } from "./RemoteShortcutSelect";
import "./remote-control.css";

export interface HostRemoteRequestDecisions {
  decide(id: string, allow: boolean): Promise<void>;
  errorFor(id: string): CopyKey | undefined;
  isPending(id: string): boolean;
}

export function remoteDecisionErrorKey(error: unknown, platform?: string, fallback: CopyKey = "remote.decisionFailed"): CopyKey {
  const code = error instanceof Error ? error.message : error;
  if (platform === "darwin" && code === "input_permission_required") return "remote.macPermission";
  if (typeof code === "string" && /^input_shortcut_unavailable(:|$)/.test(code)) return "remote.shortcutFailed";
  return fallback;
}

export const remoteControlId = (publicationId: string) => `remote-control-${publicationId}`;

/** Goes to a share's remote control where it is: its panel in the page, or the window it was taken to. */
export function showRemoteControl(publicationId: string) {
  const id = remoteControlId(publicationId), panel = document.getElementById(id);
  if (!panel) document.getElementById(`${id}-trigger`)?.click();
  else if (panel.matches(":popover-open")) panel.focus({ preventScroll: true });
  else panel.showPopover();
}

// Form drafts stay here; the App snapshot owns applied authorization.
export function HostRemoteControl({ id, triggerHome, mode, platform, askBeforePermission, requests, decisions, onPolicy, onShortcut, stopShortcut, stopShortcutLabel, gamepad, simultaneous, onSimultaneous }: {
  id: string;
  /** Where the button that comes with a request stands when that is not here; null until the place is there. */
  triggerHome?: HTMLElement | null;
  mode: RemoteControlMode;
  platform: string;
  askBeforePermission?: boolean;
  requests: (RemoteControlRequest & { name: string })[];
  decisions: HostRemoteRequestDecisions;
  onPolicy: (mode: RemoteControlMode, password?: string) => Promise<void>;
  onShortcut?: (key: number) => Promise<RemoteStopShortcut>;
  stopShortcut?: number | null;
  stopShortcutLabel?: string | null;
  gamepad?: boolean;
  simultaneous?: boolean;
  onSimultaneous?: (enabled: boolean) => Promise<void>;
}) {
  const { t, lang } = useCopy();
  const [open, setOpen] = useState(false);
  const gamepadGuide = diagnosisGuide("gamepad", lang);
  const [surfaceDocument, setSurfaceDocument] = useState<Document | null>(null);
  const detached = Boolean(surfaceDocument && surfaceDocument !== document);
  // Turning control on always starts at Ask; the wider modes are chosen and applied while it is on.
  const applied = mode === "off" ? "ask" : mode;
  const [draft, setDraft] = useState(applied);
  const [password, setPassword] = useState("");
  const [failure, setFailure] = useState<{ id: string; error: unknown } | null>(null);
  const failedId = failure?.id;
  const [pendingActions, setPendingActions] = useState<Map<string, symbol>>(() => new Map());
  const latestOperation = useRef<symbol | null>(null);
  const busy = pendingActions.size > 0;
  const pending = requests.filter(request => request.state === "pending").length;
  const controller = requests.find(request => request.state !== "pending");
  const stopKey = stopShortcut ?? readRoomPreferences("remoteStopKey");
  const knownShortcutPlatform = platform === "windows" || platform === "darwin" || platform === "linux";
  useEffect(() => { setDraft(applied); setPassword(""); }, [mode, applied]);
  const perform = async (id: string, operation: (identity: symbol) => Promise<void>) => {
    const identity = Symbol();
    latestOperation.current = identity;
    setPendingActions(current => new Map(current).set(id, identity)); setFailure(null);
    try { await operation(identity); if (latestOperation.current === identity) setPassword(""); }
    catch (error) {
      if (latestOperation.current === identity) setFailure({ id: id === "enable" ? "policy" : id, error });
    }
    finally {
      setPendingActions(current => {
        if (current.get(id) !== identity) return current;
        const next = new Map(current); next.delete(id); return next;
      });
    }
  };
  const applyPolicy = (nextMode: RemoteControlMode, password?: string) => {
    // Cancel the local enable submission without asserting an applied grant.
    if (nextMode === "off") setPendingActions(current => {
      const next = new Map(current); next.delete("enable"); return next;
    });
    return perform(nextMode !== "off" && mode === "off" ? "enable" : "policy", async identity => {
      if (nextMode !== "off" && !(askBeforePermission && nextMode === "ask") && onShortcut && stopShortcut == null) {
        const { available } = await onShortcut(stopKey);
        if (latestOperation.current !== identity) return;
        if (!available) throw new Error("input_shortcut_unavailable");
      }
      await onPolicy(nextMode, password);
    });
  };
  // The row speaks of remote control only while someone asks for it or has it, or its panel is open.
  const trigger = (open || requests.length > 0) && <span className="lr-remote-trigger">
    <Btn id={`${id}-trigger`} icon="mouse" size="dense"
      title={detached ? "floating.focus" : pending ? "remote.requests" : controller?.state === "suspended" ? controller.reason === "route" ? "remote.hostRoute" : "remote.hostFocus" : controller ? "remote.controlling" : "remote.title"} textTooltip
      tone="on"
      popoverTarget={detached ? undefined : id} expanded={open} controls={detached ? undefined : id} />
    {pending > 0 && <span className="lr-remote-count" role="status" aria-label={`${t("remote.requests")}: ${pending}`}>{pending}</span>}
  </span>;
  return <>
    {triggerHome ? createPortal(trigger, triggerHome) : triggerHome === undefined && trigger}
    {createPortal(<FloatingPanel id={id} trigger={`${id}-trigger`} title={t("remote.title")} anchorOnOpen detachable
      className="lr-remote-panel" onOpenChange={(opened, owner) => {
        setOpen(opened);
        setSurfaceDocument(owner);
        if (!opened) { setPassword(""); setDraft(applied); }
      }}>
      <div className="lr-floating-scroll lr-remote-panel-body">
        <SwitchItem checked={mode !== "off"} label={t("remote.title")}
          disabled={mode === "off" && busy}
          onChange={enabled => void applyPolicy(enabled ? "ask" : "off")} />
        {mode !== "off" && onSimultaneous && simultaneous !== undefined && <>
          <SwitchItem checked={simultaneous} label={t("remote.simultaneous")}
            description={t("remote.simultaneousHelp")} disabled={busy}
            onChange={enabled => void perform("simultaneous", () => onSimultaneous(enabled))} />
          {failedId === "simultaneous" && <p className="c3-settings-error" role="alert">{t(remoteDecisionErrorKey(failure?.error, platform))}</p>}
        </>}
        {mode !== "off" && gamepad !== undefined && <p className="lr-remote-note">
            <Glyph name="gamepad" size={14} />{" "}
            {gamepad && <span>{t("remote.gamepadHostHelp")} </span>}
            <a href={gamepadGuide} target="_blank" rel="noopener noreferrer" aria-label={t("remote.gamepadSetup")}>
              {t("remote.gamepadSetup")}
            </a>
        </p>}
        {pendingActions.has("enable") && mode === "off" && <div className="lr-remote-enable-pending" role="status">
          <Glyph name="loader" size={18} className="lr-spin" />
          <Btn icon="x" cap="remote.cancel" title="remote.cancel"
            onClick={() => void applyPolicy("off")} />
        </div>}
        {requests.length > 0 && <div className="lr-remote-requests">
          {[...requests].sort((a, b) => Number(a.state === "pending") - Number(b.state === "pending")).map(request => {
            const decisionPending = decisions.isPending(request.id);
            return <RemoteControlRequestCard key={request.id} name={request.name} peerId={request.peerId}
              state={request.state} reason={request.reason} failed={decisions.errorFor(request.id)}
              decisionDisabled={busy || decisionPending} stopDisabled={decisionPending}
              onAllow={() => void decisions.decide(request.id, true)}
              onDecline={() => void decisions.decide(request.id, false)}
              onStop={() => void decisions.decide(request.id, false)} />;
          })}
          {requests.some(request => request.state === "pending") && <p className="lr-remote-note">{t("remote.consent")}</p>}
        </div>}
        {mode !== "off" && <form className="lr-remote-settings" onKeyDownCapture={protectFormComposition} onSubmit={event => {
            event.preventDefault();
            void applyPolicy(draft, draft === "password" ? password : undefined);
          }}>
          <span className="lr-remote-field-label">{t("remote.authorization")}</span>
          <div className="lr-toggle lr-remote-modes" role="group" aria-label={t("remote.authorization")}
            style={{ "--lr-segments": 3, "--lr-selected-index": ["ask", "room", "password"].indexOf(draft) } as CSSProperties}>
            {(["ask", "room", "password"] as const).map(value => (
              <button key={value} type="button" className={draft === value ? "is-selected" : undefined} aria-pressed={draft === value}
                aria-label={t(`remote.mode.${value}`)} disabled={busy}
                onClick={() => { setDraft(value); setPassword(""); }}>
                {t(`remote.mode.${value}`)}
              </button>
            ))}
          </div>
          <p className="lr-remote-note">{t(`remote.help.${draft}`)}</p>
          {draft === "password" && <label className="lr-input">
            <Glyph name="key" size={18} />
            <input type="password" autoComplete="new-password" required value={password}
              ref={input => input?.setCustomValidity(controlPasswordFits(password) ? "" : t("remote.passwordTooLong"))}
              aria-label={t("remote.password")} placeholder={t("remote.password")}
              disabled={busy} onChange={event => setPassword(event.target.value)} />
          </label>}
          {(draft !== mode || draft === "password") && <>
            {requests.length > 0 && <p className="lr-remote-note">{t("remote.applyEnds")}</p>}
            <div className="lr-remote-policy-actions">
              <Btn icon="check" title="remote.apply" cap="remote.apply"
                type="submit" tone="primary" size="compact" busy={pendingActions.has("policy")}
                disabled={busy || (draft === "password" && !password)} />
            </div>
          </>}
        </form>}
        {failedId === "policy" && <p className="c3-settings-error" role="alert">{t(remoteDecisionErrorKey(failure?.error, platform))}</p>}
        <p className="lr-remote-note">{t(platform === "linux" && mode === "off" ? "remote.linuxEnable" : askBeforePermission ? "remote.policyLifetime" : "remote.manualPolicyLifetime")}</p>
        {onShortcut && <>
          <RemoteShortcutSelect host mac={platform === "darwin"} value={stopKey} disabled={busy}
            actualLabel={stopShortcutLabel}
            modifierLabel={platform === "linux" ? "Super + Alt" : knownShortcutPlatform ? undefined : null}
            onChange={key => void perform("shortcut", async () => {
              await onShortcut(key);
              saveRoomPreferences({ remoteStopKey: key });
            })} />
          {!knownShortcutPlatform && !stopShortcutLabel && <p className="lr-remote-note">
            <Glyph name="mouse" size={14} /> <span>{t("remote.panelStop")}</span>
          </p>}
          {(failedId === "shortcut" || (stopShortcut == null && stopShortcutLabel === undefined
            && (mode === "room" || mode === "password" || Boolean(controller) || (mode === "ask" && !askBeforePermission)))) && <p className="c3-settings-error" role="alert">
            {t(failedId === "shortcut" ? remoteDecisionErrorKey(failure?.error, platform, "remote.shortcutFailed") : "remote.shortcutFailed")}</p>}
        </>}
        {!onShortcut && (mode === "room" || mode === "password" || requests.some(request => request.state !== "pending")) && <p className="lr-remote-note">
          {platform === "linux" ? <><Glyph name="mouse" size={14} /> <span>{t("remote.linuxStop")}</span></>
            : platform === "windows" || platform === "darwin"
              ? <>{t("remote.shortcut")} <kbd>{platform === "darwin" ? "Ctrl + Option + F10" : "Ctrl + Alt + F10"}</kbd></>
              : <><Glyph name="mouse" size={14} /> <span>{t("remote.panelStop")}</span></>}
        </p>}
      </div>
    </FloatingPanel>, document.body)}
  </>;
}
