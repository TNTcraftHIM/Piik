import { useEffect, useId, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { diagnosisGuide } from "../../ui/diagnosis";
import type { RemoteControlRequest, RemoteStopShortcut } from "../../native/wire";
import { controlPasswordFits, type RemoteControlMode } from "../../remote-control/protocol";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import { Glyph } from "../../ui/icons";
import { Btn, SwitchItem } from "./primitives";
import { RemoteControlRequestCard } from "./RemoteControlRequestCard";
import { FloatingPanel } from "./FloatingPanel";
import { Tooltip } from "./Tooltip";
import { RemoteShortcutSelect } from "./RemoteShortcutSelect";
import "./remote-control.css";

type HostStopShortcut = RemoteStopShortcut & { stopShortcutLabel?: string | null };

// Form drafts stay here; the App snapshot owns applied authorization.
export function HostRemoteControl({ mode, platform, requests, disabled, iconOnly = false, size, onPolicy, onDecide, onShortcut, stopShortcut, stopShortcutLabel, gamepad, simultaneous, onSimultaneous }: {
  mode: RemoteControlMode;
  platform: string;
  requests: (RemoteControlRequest & { name: string })[];
  disabled?: boolean;
  iconOnly?: boolean;
  size?: ComponentProps<typeof Btn>["size"];
  onPolicy: (mode: RemoteControlMode, password?: string) => Promise<void>;
  onDecide: (id: string, allow: boolean) => Promise<void>;
  onShortcut?: (key?: number) => Promise<HostStopShortcut>;
  stopShortcut?: number | null;
  stopShortcutLabel?: string | null;
  gamepad?: boolean;
  simultaneous?: boolean;
  onSimultaneous?: (enabled: boolean) => Promise<void>;
}) {
  const { t, lang } = useCopy();
  const id = useId();
  const [open, setOpen] = useState(false);
  const gamepadGuide = diagnosisGuide("gamepad", lang);
  const [surfaceDocument, setSurfaceDocument] = useState<Document | null>(null);
  const detached = Boolean(surfaceDocument && surfaceDocument !== document);
  const [draft, setDraft] = useState(() => mode === "off" ? readRoomPreferences("remoteControlMode") : mode);
  const [preparing, setPreparing] = useState(false);
  const [password, setPassword] = useState("");
  const [failure, setFailure] = useState<{ id: string; error: unknown } | null>(null);
  const failedId = failure?.id;
  const [pendingActions, setPendingActions] = useState<Map<string, symbol>>(() => new Map());
  const latestOperation = useRef<symbol | null>(null);
  const busy = pendingActions.size > 0;
  const pending = requests.filter(request => request.state === "pending").length;
  const controller = requests.find(request => request.state !== "pending");
  const policyAction = mode !== "off" ? "remote.apply" : draft === "room" ? "remote.enableRoom" : "remote.enable";
  const [shortcut, setShortcut] = useState<HostStopShortcut | null>(null);
  const shortcutUnavailable = mode === "off" && Boolean(onShortcut) && !shortcut;
  const knownShortcutPlatform = platform === "windows" || platform === "darwin" || platform === "linux";
  useEffect(() => {
    if (!open || !onShortcut) return;
    let current = true;
    setShortcut(null);
    void onShortcut().then(value => { if (current) setShortcut(value); }, () => { if (current) setShortcut(null); });
    return () => { current = false; };
  }, [open, mode, onShortcut, stopShortcut, stopShortcutLabel]);
  useEffect(() => {
    setDraft(mode === "off" ? readRoomPreferences("remoteControlMode") : mode);
    setPassword(""); setPreparing(false);
    if (mode !== "off") saveRoomPreferences({ remoteControlMode: mode });
  }, [mode]);
  const perform = async (id: string, operation: (identity: symbol) => Promise<void>) => {
    const identity = Symbol();
    latestOperation.current = identity;
    setPendingActions(current => new Map(current).set(id, identity)); setFailure(null);
    try { await operation(identity); if (latestOperation.current === identity) setPassword(""); }
    catch (error) {
      if (latestOperation.current === identity) setFailure({ id: id === "enable" ? "policy" : id.replace(/^stop:/, ""), error });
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
      try {
        if (nextMode !== "off" && onShortcut && shortcut && !shortcut.available) {
          const registered = await onShortcut(shortcut.key);
          if (latestOperation.current !== identity) return;
          setShortcut(registered);
          if (!registered.available) throw new Error("input_shortcut_unavailable");
        }
        await onPolicy(nextMode, password);
      }
      finally {
        if (onShortcut && latestOperation.current === identity) {
          const current = await onShortcut().catch(() => null);
          if (latestOperation.current === identity) setShortcut(current);
        }
      }
    });
  };
  return <>
    <span className="lr-remote-trigger">
      <Btn id={`${id}-trigger`} icon="mouse" cap={iconOnly ? undefined : "remote.title"} size={size}
        title={detached ? "floating.focus" : pending ? "remote.requests" : controller?.state === "suspended" ? "remote.hostFocus" : controller ? "remote.controlling" : "remote.title"} hint={detached ? "hint-window-detach" : "hint-remote-control"}
        tone={mode !== "off" || open ? "on" : undefined}
        popoverTarget={detached ? undefined : id} expanded={open} controls={detached ? undefined : id} />
      {pending > 0 && <span className="lr-remote-count" role="status" aria-label={`${t("remote.requests")}: ${pending}`}>{pending}</span>}
    </span>
    {createPortal(<FloatingPanel id={id} trigger={`${id}-trigger`} title={t("remote.title")} compact anchorOnOpen detachable
      className="lr-remote-panel" onOpenChange={(opened, owner) => {
        setOpen(opened);
        setSurfaceDocument(owner);
        if (!opened) {
          setShortcut(null);
          setPassword(""); setPreparing(false);
          setDraft(mode === "off" ? readRoomPreferences("remoteControlMode") : mode);
        }
      }}>
      <div className="lr-floating-scroll lr-remote-panel-body">
        <SwitchItem checked={mode !== "off"} label={t("remote.title")} hint="hint-remote-control"
          disabled={mode === "off" && (busy || disabled || shortcutUnavailable)}
          onChange={enabled => {
            // A remembered automatic grant is not consent for this audience.
            if (enabled && (draft === "room" || draft === "password" && (!password || !controlPasswordFits(password)))) setPreparing(true);
            else void applyPolicy(enabled ? draft : "off", enabled && draft === "password" ? password : undefined);
          }} />
        {mode !== "off" && onSimultaneous && simultaneous !== undefined && <>
          <SwitchItem checked={simultaneous} label={t("remote.simultaneous")} hint="hint-remote-control"
            note={t("remote.simultaneousHelp")} disabled={busy || disabled}
            onChange={enabled => void perform("simultaneous", () => onSimultaneous(enabled))} />
          {failedId === "simultaneous" && <p role="alert"><Glyph name="alert" size={14} />
            <span>{t("remote.decisionFailed")}</span></p>}
        </>}
        {mode !== "off" && gamepad !== undefined && <p className="lr-remote-note">
            <Glyph name="gamepad" size={14} />{" "}
            {gamepad && <span>{t("remote.gamepadHostHelp")} </span>}
            <Tooltip kind="hint-remote-control" text={t("remote.gamepadSetup")}>
              <a href={gamepadGuide} target="_blank" rel="noopener noreferrer" aria-label={t("remote.gamepadSetup")}>
                {t("remote.gamepadSetup")}
              </a>
            </Tooltip>
        </p>}
        {pendingActions.has("enable") && mode === "off" && <div className="lr-remote-enable-pending" role="status">
          <Glyph name="loader" size={18} className="lr-spin" />
          <Btn icon="x" cap="remote.cancel" title="remote.cancel" hint="hint-remote-stop"
            onClick={() => void applyPolicy("off")} />
        </div>}
        {requests.length > 0 && <div className="lr-remote-requests">
          {[...requests].sort((a, b) => Number(a.state === "pending") - Number(b.state === "pending")).map(request =>
            <RemoteControlRequestCard key={request.id} name={request.name} peerId={request.peerId}
              state={request.state} failed={failedId === request.id}
              decisionDisabled={busy || disabled} stopDisabled={pendingActions.has(`stop:${request.id}`)}
              onAllow={() => void perform(request.id, () => onDecide(request.id, true))}
              onDecline={() => void perform(`stop:${request.id}`, () => onDecide(request.id, false))}
              onStop={() => void perform(`stop:${request.id}`, () => onDecide(request.id, false))} />)}
          {requests.some(request => request.state === "pending") && <p className="lr-remote-note">{t("remote.consent")}</p>}
        </div>}
        {(mode !== "off" || preparing) && <form className="lr-remote-settings" onKeyDownCapture={protectFormComposition} onSubmit={event => {
            event.preventDefault();
            void applyPolicy(draft, draft === "password" ? password : undefined);
          }}>
          <span className="lr-remote-field-label">{t("remote.authorization")}</span>
          <div className="lr-toggle lr-remote-modes" role="group" aria-label={t("remote.authorization")}
            style={{ "--lr-segments": 3, "--lr-selected-index": ["ask", "room", "password"].indexOf(draft) } as CSSProperties}>
            {(["ask", "room", "password"] as const).map(value => <Tooltip key={value}
              kind="hint-remote-control" text={t(`remote.help.${value}`)}>
              <button type="button" className={draft === value ? "is-selected" : undefined} aria-pressed={draft === value}
                aria-label={t(`remote.mode.${value}`)} disabled={busy || disabled}
                onClick={() => { setDraft(value); setPassword(""); }}>
                {t(`remote.mode.${value}`)}
              </button>
            </Tooltip>)}
          </div>
          <p className="lr-remote-note">{t(`remote.help.${draft}`)}</p>
          {draft === "password" && <label className="lr-input">
            <Glyph name="key" size={18} />
            <input type="password" autoComplete="new-password" required value={password} autoFocus={preparing}
              ref={input => input?.setCustomValidity(controlPasswordFits(password) ? "" : t("remote.passwordTooLong"))}
              aria-label={t("remote.password")} placeholder={t("remote.password")}
              disabled={busy || disabled} onChange={event => setPassword(event.target.value)} />
          </label>}
          {(draft !== mode || draft === "password") && <div className="lr-remote-policy-actions">
            {preparing && !busy && <Btn icon="x" quiet title="common.cancel" cap="common.cancel" size="compact" hint="hint-close" onClick={() => {
              setPreparing(false); setPassword(""); setDraft(readRoomPreferences("remoteControlMode"));
              (surfaceDocument ?? document).getElementById(id)?.querySelector<HTMLButtonElement>('[role="switch"]')?.focus();
            }} />}
            <Btn icon="check" title={policyAction} cap={policyAction}
              type="submit" tone="primary" size="compact" hint="hint-remote-control" hintText={`remote.help.${draft}`}
              disabled={busy || disabled || shortcutUnavailable || (draft === "password" && !password)} />
          </div>}
        </form>}
        {failedId === "policy" && <p role="alert"><Glyph name="alert" size={14} />
          <span>{t(platform === "darwin" && failure?.error instanceof Error && failure.error.message === "input_permission_required"
            ? "remote.macPermission" : "remote.decisionFailed")}</span></p>}
        <p className="lr-remote-note">{t(platform === "linux" && mode === "off" ? "remote.linuxEnable" : "remote.policyLifetime")}</p>
        {onShortcut && shortcut && <>
          <RemoteShortcutSelect host mac={platform === "darwin"} value={shortcut.key} disabled={busy || disabled}
            actualLabel={shortcut.stopShortcutLabel}
            modifierLabel={platform === "linux" ? "Super + Alt" : knownShortcutPlatform ? undefined : null}
            onChange={key => void perform("shortcut", async () => {
              setShortcut(await onShortcut(key));
              saveRoomPreferences({ remoteStopKey: key });
            })} />
          {!knownShortcutPlatform && !shortcut.stopShortcutLabel && <p className="lr-remote-note">
            <Glyph name="mouse" size={14} /> <span>{t("remote.panelStop")}</span>
          </p>}
          {((!shortcut.available && shortcut.stopShortcutLabel === undefined) || failedId === "shortcut") && <p role="alert"><Glyph name="alert" size={14} />
            <span>{t("remote.shortcutFailed")}</span></p>}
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
