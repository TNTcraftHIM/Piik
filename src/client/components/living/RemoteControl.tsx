import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useCopy, type CopyKey } from "../../ui/copy";
import { onDocumentInactive } from "../../ui/document-active";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useLayer } from "../../ui/layer-history";
import { isDismissKey } from "../../ui/shortcut-key";
import type { InputTransport } from "../../remote-control/input-route";
import { RemoteInputSession, type RemoteInputState, type RemoteInputEvent } from "../../remote-control/input-session";
import { RemoteTouchpad } from "../../remote-control/touchpad";
import { RemoteViewport } from "../../remote-control/viewport";
import { RemoteGamepad } from "../../remote-control/gamepad";
import { StickMouse } from "../../remote-control/stick-mouse";
import { controlPasswordFits, matchesRemoteShortcut, remoteControlSupported, remoteTextAvailable, remoteGamepadAvailable } from "../../remote-control/protocol";
import { readRoomPreferences, saveRoomPreferences, type RoomPreferences } from "../../lib/room-preferences";
import { RemoteKeyboard } from "./RemoteKeyboard";
import { RemoteMouse, placeRemotePointer, remotePointerRoom } from "./RemoteMouse";
import { Btn, Pill } from "./primitives";
import { isPictureInPicture } from "./use-picture-in-picture";
import { videoFullscreenState } from "./video-fullscreen";
import { picturePoint, pictureRect, rotatePicturePoint, rotatePictureDelta, videoRotation, type VideoFit, type VideoRotation } from "../../media/video-geometry";
import { PlaybackControlsAttention } from "./use-playback-controls-visibility";
import type { ComicTone } from "./comic-presentation";
import "./remote-control.css";

type Said = { icon: GlyphName; copy: CopyKey; tone?: ComicTone };
/** What came of a request or of control. One is shown at a time, until it is closed, replaced or no longer true. */
const NOTICES = {
  "control-ended": { icon: "mouse", copy: "remote.ended" },
  "request-not-approved": { icon: "mouse", copy: "remote.notApproved" },
  "request-ended": { icon: "mouse", copy: "remote.requestEnded" },
  busy: { icon: "users", copy: "remote.reason.busy" },
  retry: { icon: "clock", copy: "common.retryLater" },
  password: { icon: "alert", copy: "remote.reason.password", tone: "bad" },
  gamepad: { icon: "alert", copy: "remote.reason.gamepad" },
  failed: { icon: "alert", copy: "remote.failed", tone: "bad" },
  "input-failed": { icon: "alert", copy: "remote.inputFailed", tone: "bad" },
  "lock-failed": { icon: "alert", copy: "remote.lockFailed" },
  "gamepad-connected": { icon: "gamepad", copy: "remote.gamepadConnected", tone: "live" },
} satisfies Record<string, Said>;
type RemoteNotice = keyof typeof NOTICES;

function problemOf(state: RemoteInputState | null): RemoteNotice | null {
  if (state?.reason && state.reason !== "route") return state.reason;
  return state?.state === "failed" ? "failed" : state?.inputFailed ? "input-failed" : null;
}

/** What control waits for, for as long as it waits. */
function waitOf(state: RemoteInputState | null): Said | null {
  if (state?.state === "pending") return { icon: "clock", tone: "busy", copy: state.mode === "ask" ? "remote.pending" : "remote.connecting" };
  if (state?.state !== "suspended") return null;
  return state.reason === "route" ? { icon: "clock", copy: "remote.restoring" } : { icon: "pause", copy: "remote.suspended" };
}

/** The player owns the viewer's choice. Only an explicitly retired route can carry it to another transport. */
function useRemoteSession(channel: InputTransport | null) {
  const session = useRef<RemoteInputSession | null>(null);
  const [state, setState] = useState<RemoteInputState | null>(null);
  const [notice, setNotice] = useState<RemoteNotice | null>(null);
  useLayoutEffect(() => {
    const current = session.current;
    if (current?.waitingForRoute && (!channel || current.attachRoute(channel))) return;
    current?.dispose();
    setState(null);
    session.current = channel ? new RemoteInputSession(channel, setState, setNotice) : null;
  }, [channel]);
  useLayoutEffect(() => () => {
    session.current?.dispose();
    session.current = null;
  }, []);
  const retireNotice = useCallback((past: RemoteNotice) => setNotice(current => current === past ? null : current), []);
  const problem = problemOf(state);
  useEffect(() => {
    if (!problem) return;
    setNotice(problem);
    return () => retireNotice(problem);
  }, [problem, retireNotice]);
  return { session, state, notice, setNotice, retireNotice };
}

// The video keeps its existing media owner. This temporary surface handles
// input only while its current routed endpoint holds a local App grant.
export function RemoteControl({ channel, videoRef, available, pictureFit, pictureRotation = 0, touchMode = "direct", readStickPositions, onStickPositionChange, onAvailableChange }: {
  channel: InputTransport | null; videoRef: RefObject<HTMLVideoElement | null>;
  available: boolean;
  pictureFit?: VideoFit;
  pictureRotation?: VideoRotation;
  touchMode?: RoomPreferences["remoteTouchMode"];
  readStickPositions?(): RoomPreferences["stickPositions"];
  onStickPositionChange?(side: "left" | "right", position: { x: number; y: number }): void;
  onAvailableChange?(enabled: boolean): void;
}) {
  const { t } = useCopy();
  const { session, state, notice, setNotice, retireNotice } = useRemoteSession(channel);
  const [locked, setLocked] = useState(false);
  const [presentation, setPresentation] = useState<"playing" | "paused" | "external">("paused");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [password, setPassword] = useState("");
  const passwordForm = useRef<HTMLFormElement>(null);
  const requestButton = useRef<HTMLButtonElement>(null);
  const gamepad = useRef<RemoteGamepad | null>(null);
  const leftStick = useCallback((x: number, y: number) => gamepad.current?.setLeftStick(x, y), []);
  const rightStick = useCallback((x: number, y: number) => gamepad.current?.setRightStick(x, y), []);
  const stickMouse = useRef<StickMouse | null>(null);
  const moveStickMouse = useCallback((x: number, y: number) => stickMouse.current?.set(x, y), []);
  const [virtualSticksEnabled, setVirtualSticksEnabled] = useState(() => readRoomPreferences("virtualSticksEnabled"));
  const [touchOnlySticks, setTouchOnlySticks] = useState(() => readRoomPreferences("touchOnlySticks"));
  const [stickMode, setStickMode] = useState<"keyboard" | "gamepad">("keyboard");
  const [gamepadConnected, setGamepadConnected] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [keyboardDocument, setKeyboardDocument] = useState<Document | null>(null);
  const keyboardDetached = Boolean(keyboardDocument && keyboardDocument !== document);
  const [touchSeen, setTouchSeen] = useState(false);
  const [pointer, setPointer] = useState<RemoteTouchpad | null>(null);
  // A touchscreen laptop is mainly used with its mouse, so there the tools wait for a finger.
  const touchControls = touchSeen || globalThis.matchMedia?.("(pointer: coarse)").matches;
  const touchPointer = touchControls ? pointer : null;
  const [releaseKey, setReleaseKey] = useState(() => readRoomPreferences("remoteReleaseKey"));
  const surface = useRef<HTMLDivElement | null>(null);
  const cursor = useRef<HTMLDivElement | null>(null);
  const touchpad = useRef<RemoteTouchpad | null>(null);
  const mouseButtons = useRef(new Set<number>());
  const viewport = useRef<RemoteViewport | null>(null);
  const canControl = available && presentation === "playing";
  const active = state?.state === "active" && canControl && channel?.readyState === "open";
  // The picture is changing its route. Control waits without a grant, and can still be ended.
  const restoring = state?.state === "suspended" && state.reason === "route";
  const controlled = !restoring && (state?.state === "active" || state?.state === "suspended") && canControl && channel?.readyState === "open";
  const gamepadAvailable = state !== null && remoteGamepadAvailable(state);
  const input = useCallback((event: RemoteInputEvent) => session.current?.input(event), [session]);
  const reset = useCallback(() => {
    gamepad.current?.clearVirtualSticks();
    stickMouse.current?.stop();
    mouseButtons.current.clear(); touchpad.current?.reset(); session.current?.input({ type: "reset" });
  }, [session]);
  useEffect(() => {
    if (!active || !touchPointer || !virtualSticksEnabled) return;
    const current = new StickMouse((dx, dy) => {
      const delta = rotatePictureDelta({ x: dx, y: dy }, pictureRotation, true);
      input({ type: "relative", dx: delta.x, dy: delta.y });
    });
    stickMouse.current = current;
    return () => { stickMouse.current = null; current.stop(); };
  }, [active, touchPointer, virtualSticksEnabled, channel, state?.grant, pictureRotation, input]);
  const closeKeyboard = () => {
    reset(); setKeyboardOpen(false); setKeyboardDocument(null); surface.current?.focus({ preventScroll: true });
  };
  const keyboardSurfaceChanged = useCallback((owner: Document) => {
    reset(); setKeyboardDocument(owner);
  }, [reset]);
  const release = useCallback(() => {
    reset();
    if (document.pointerLockElement === surface.current && surface.current) document.exitPointerLock();
    session.current?.release();
  }, [reset, session]);
  const closePassword = () => {
    const form = passwordForm.current;
    if (form?.contains(form.ownerDocument.activeElement)) requestButton.current?.focus({ preventScroll: true });
    setPasswordOpen(false); setPassword(""); release();
  };
  const parent = videoRef.current?.parentElement;
  useLayer(passwordOpen && !!parent && channel?.readyState === "open" && state?.mode === "password", closePassword);

  useEffect(() => { setPasswordOpen(false); setPassword(""); }, [channel]);
  useLayoutEffect(() => {
    const current = session.current;
    if (current?.waitingForRoute) {
      const video = videoRef.current;
      current.setRouteReady(canControl && !document.hidden && !!video && !video.paused && !video.ended);
    } else if (!available) release();
  }, [session, channel, available, canControl, release, videoRef, restoring]);
  useEffect(() => {
    if (controlled || state?.mode !== "password" || !canControl) {
      setPasswordOpen(false); setPassword("");
    }
  }, [controlled, state?.mode, canControl]);
  useEffect(() => {
    if (!active) {
      if (surface.current && document.pointerLockElement === surface.current) document.exitPointerLock();
      touchpad.current?.reset(); setKeyboardOpen(false); setKeyboardDocument(null);
    }
  }, [active]);
  useEffect(() => {
    setGamepadConnected(false);
    if (!controlled || !gamepadAvailable) return;
    // Leaving the page or opening the keyboard disconnects it for a while, which is no news when it returns.
    let announced = false;
    const current = new RemoteGamepad(input, connected => {
      setGamepadConnected(connected);
      if (!connected) retireNotice("gamepad-connected");
      else if (!announced) { announced = true; setNotice("gamepad-connected"); }
    });
    gamepad.current = current;
    return () => { gamepad.current = null; current.dispose(); };
  }, [controlled, gamepadAvailable, state?.grant, channel, input, setNotice, retireNotice]);
  useEffect(() => {
    gamepad.current?.setCapture(active, !keyboardOpen);
  }, [active, keyboardOpen, controlled, gamepadAvailable, state?.grant, channel, input]);
  useLayoutEffect(() => {
    const video = videoRef.current;
    const element = surface.current;
    setPointer(null);
    if (!controlled || !video || !element) return;
    const updateCursor = () => {
      const picture = pictureRect(video);
      const rect = surface.current?.getBoundingClientRect();
      if (!picture || !rect || !cursor.current) return;
      const position = rotatePicturePoint(current.position, videoRotation(video));
      placeRemotePointer(cursor.current,
        picture.left - rect.left + position.x * picture.width,
        picture.top - rect.top + position.y * picture.height);
    };
    const view = new RemoteViewport(video, element, updateCursor);
    viewport.current = view;
    // A touch drag and a physical mouse press can hold the same remote button.
    const touchButtons = Symbol("touch buttons");
    const current = new RemoteTouchpad(
      () => {
        const picture = pictureRect(video);
        return picture && { ...picture, rotation: videoRotation(video) };
      },
      event => session.current?.input(event.type === "button" ? { ...event, source: touchButtons } : event),
      delta => session.current?.scroll(delta, 0),
      () => {
        view.follow(current.position, remotePointerRoom(cursor.current));
        updateCursor();
      },
      view,
    );
    touchpad.current = current;
    setPointer(current);
    // Layout changes and decoded aspect-ratio changes share the input geometry.
    const refresh = () => { view.refresh(); current.refresh(); };
    const observer = new ResizeObserver(refresh);
    observer.observe(video);
    video.addEventListener("resize", refresh);
    return () => {
      observer.disconnect(); video.removeEventListener("resize", refresh);
      mouseButtons.current.clear();
      current.reset(); view.reset(); touchpad.current = null; viewport.current = null;
    };
  }, [controlled, state?.grant, channel, videoRef]);
  useLayoutEffect(() => { if (touchPointer) { viewport.current?.refresh(); touchPointer.refresh(); } }, [touchPointer]);
  useEffect(() => { viewport.current?.refresh(); touchpad.current?.refresh(); }, [pictureFit]);
  useEffect(() => {
    reset(); viewport.current?.reset(); viewport.current?.refresh(); touchpad.current?.refresh();
  }, [pictureRotation, reset]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    // Native PiP/fullscreen moves the picture away from the page's input surface.
    // DOM fullscreen retains that surface and can continue controlling normally.
    const syncPresentation = () => {
      const external = isPictureInPicture(video) || videoFullscreenState(video).nativeActive;
      const current = external ? "external" : video.paused || video.ended ? "paused" : "playing";
      setPresentation(current);
      return current;
    };
    const changed = (event: Event) => {
      // Invalidate the request as well as its grant before a late approval arrives.
      // A picture emptied for its next route has not been stopped by its viewer.
      if (syncPresentation() !== "playing" && event.type !== "emptied") release();
    };
    const events = ["play", "pause", "ended", "emptied", "enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged", "webkitbeginfullscreen", "webkitendfullscreen"];
    syncPresentation();
    events.forEach(event => video.addEventListener(event, changed));
    return () => {
      events.forEach(event => video.removeEventListener(event, changed));
    };
  }, [release, videoRef]);
  useEffect(() => {
    if (!controlled) return;
    const element = surface.current;
    element?.focus({ preventScroll: true });
    const wheel = (event: WheelEvent) => { event.preventDefault(); session.current?.scroll(event.deltaY, event.deltaMode); };
    element?.addEventListener("wheel", wheel, { passive: false });
    // Release a physical press even outside the picture. Virtual tools own
    // their presses; clicking one must not release another finger's button.
    const mouseUp = (event: MouseEvent) => {
      if (mouseButtons.current.delete(event.button)) session.current?.input({ type: "button", button: event.button, down: false });
    };
    window.addEventListener("mouseup", mouseUp, true);
    const lockChanged = () => {
      if (document.pointerLockElement === element && session.current?.state?.state !== "active") {
        document.exitPointerLock();
        return;
      }
      reset(); setLocked(document.pointerLockElement === element);
      if (document.pointerLockElement === element) { retireNotice("lock-failed"); element?.focus({ preventScroll: true }); }
    };
    document.addEventListener("pointerlockchange", lockChanged);
    return () => {
      mouseButtons.current.clear();
      element?.removeEventListener("wheel", wheel);
      window.removeEventListener("mouseup", mouseUp, true);
      document.removeEventListener("pointerlockchange", lockChanged);
      if (document.pointerLockElement === element) document.exitPointerLock();
      setLocked(false); retireNotice("lock-failed");
    };
  }, [controlled, channel, release, reset, retireNotice]);
  useEffect(() => {
    if (!controlled && !restoring) return;
    const owners = [...new Set([document, ...(keyboardDocument ? [keyboardDocument] : [])])];
    const inactive = () => {
      // A visible detached keyboard is still an attended input surface.
      if (owners.every(owner => owner.hidden || owner.defaultView?.closed)) release();
      else reset();
    };
    const stops = owners.map(owner => onDocumentInactive(owner, inactive));
    inactive();
    return () => stops.forEach(stop => stop());
  }, [controlled, restoring, keyboardDocument, release, reset]);
  useEffect(() => {
    if (!controlled && !restoring) return;
    const owners = [...new Set([document, ...(keyboardDocument ? [keyboardDocument] : [])])];
    const stop = (event: KeyboardEvent) => {
      if (!matchesRemoteShortcut(event, releaseKey)) return;
      event.preventDefault(); event.stopImmediatePropagation(); release();
    };
    owners.forEach(owner => owner.addEventListener("keydown", stop, true));
    return () => owners.forEach(owner => owner.removeEventListener("keydown", stop, true));
  }, [controlled, restoring, keyboardDocument, release, releaseKey]);

  const setAttention = useContext(PlaybackControlsAttention);
  const wait = waitOf(state), result: Said | null = notice && NOTICES[notice], said = wait ?? result;
  const hold = passwordOpen || state?.state === "pending", news = passwordOpen ? "password" : said?.copy;
  useEffect(() => {
    if (!news) return;
    setAttention?.({ hold });
    return () => setAttention?.(null);
  }, [hold, news, setAttention]);

  const remoteOpen = Boolean(state && (restoring || channel?.readyState === "open"));
  const remoteEnabled = Boolean(remoteOpen && state && state.mode !== "off");
  const remoteDisabledBySharer = Boolean(remoteOpen && state && state.mode === "off" && remoteControlSupported(state));
  useEffect(() => {
    onAvailableChange?.(remoteEnabled);
    return () => onAvailableChange?.(false);
  }, [remoteEnabled, onAvailableChange]);

  // The password form says it in its own place.
  const message = said && !passwordOpen && <Pill icon={said.icon} tone={said.tone} label={t(said.copy)}
    onDismiss={wait ? undefined : () => setNotice(null)} />;
  if (remoteDisabledBySharer) {
    return <span className="lr-remote-controls" role="group" aria-label={t("remote.title")}>
      {message}
      <Btn icon="mouse" title="remote.disabledBySharer" textTooltip disabled />
    </span>;
  }
  if (!remoteEnabled || !state) return message;
  const point = (clientX: number, clientY: number) => {
    const video = videoRef.current;
    return video ? picturePoint(video, clientX, clientY) : null;
  };
  const requesting = state.state === "pending";
  const holding = controlled || restoring || requesting;
  const buttonTitle = holding ? requesting ? "remote.cancel" : "remote.stop" : "remote.request";
  const requestControl = () => {
    setNotice(null);
    if (holding) { release(); return; }
    if (state.mode === "password") {
      release(); setPasswordOpen(true);
    } else session.current?.request();
  };
  return <>
    <span className="lr-remote-controls" role="group" aria-label={t("remote.title")}>
      {message}
      <Btn icon="mouse" title={restoring ? buttonTitle : presentation === "external" ? "remote.inlineRequired" : presentation === "paused" ? "remote.playbackRequired" : state.state === "unavailable" ? "remote.unavailable" : buttonTitle}
        textTooltip busy={requesting} pressed={controlled || restoring} disabled={!restoring && (!canControl || state.state === "unavailable")}
        onClick={event => { requestButton.current = event?.currentTarget ?? null; requestControl(); }} />
      <Btn icon="keyboard" title={keyboardDetached ? "floating.focus" : "remote.keyboard"} textTooltip
        hintText={!active ? "remote.keyboardRequiresControl" : touchControls ? "remote.touchHelp" : undefined} expanded={keyboardOpen} disabled={!active}
        onClick={() => {
          if (keyboardDetached) keyboardDocument?.defaultView?.focus();
          else if (keyboardOpen) closeKeyboard();
          else { reset(); setKeyboardOpen(true); }
        }} />
      {globalThis.matchMedia?.("(any-pointer: fine)").matches && "requestPointerLock" in HTMLElement.prototype && <Btn icon="mouseLock"
        title={locked ? "remote.releaseMouse" : "remote.gameMouse"} pressed={locked} disabled={!active}
        textTooltip hintText={locked ? "remote.unlockMouse" : "remote.gameMouseHelp"}
        onClick={() => void (async () => {
          if (locked) document.exitPointerLock();
          else try { await surface.current?.requestPointerLock(); closeKeyboard(); } catch { setNotice("lock-failed"); }
        })()} />}
    </span>
    {parent && (controlled || state.state === "pending" || state.state === "failed" || state.reason || passwordOpen) && createPortal(<>
      {passwordOpen && <form ref={passwordForm} className="lr-remote-password" onSubmit={event => {
        event.preventDefault(); if (session.current?.request(password)) setPassword("");
      }} onKeyDown={event => {
        event.stopPropagation();
        if (isDismissKey(event.nativeEvent)) {
          event.preventDefault(); closePassword();
        }
      }}>
        <div className="lr-remote-panel-header">
          <strong><Glyph name="key" size={18} />{t("remote.password")}</strong>
          <Btn icon="x" size="compact" quiet textTooltip className="lr-popover-close" title="common.cancel" onClick={closePassword} />
        </div>
        <div className="lr-remote-policy-actions">
          <label className="lr-input">
            <input type="password" required autoFocus autoComplete="off"
              ref={input => input?.setCustomValidity(controlPasswordFits(password) ? "" : t("remote.passwordTooLong"))}
              value={password} aria-label={t("remote.password")} disabled={state.state === "pending"}
              onChange={event => setPassword(event.target.value)} />
          </label>
          <Btn icon="check" title="remote.request" size="compact" textTooltip type="submit" disabled={!password || state.state === "pending"} />
        </div>
        {result && <p role="status" className={result.tone === "bad" ? "c3-settings-error" : undefined}><Glyph name={result.icon} size={16} />
          <span>{t(result.copy)}</span></p>}
      </form>}
      {controlled && <div ref={surface} className={`lr-remote-input-surface${active ? "" : " is-suspended"}${locked ? " is-locked" : ""}`} tabIndex={0}
        aria-label={t("remote.surface")} role="application"
        onContextMenu={event => event.preventDefault()}
        onAuxClick={event => event.preventDefault()}
        onPointerMove={event => {
          if (event.pointerType === "touch") {
            event.preventDefault(); event.stopPropagation();
            touchpad.current?.move(event.pointerId, event.clientX, event.clientY); return;
          }

          if (document.pointerLockElement === surface.current) {
            const delta = rotatePictureDelta({ x: event.movementX, y: event.movementY }, pictureRotation, true);
            input({ type: "relative", dx: delta.x, dy: delta.y });
          } else {
            const position = point(event.clientX, event.clientY);
            if (position) {
              input({ type: "move", ...position });
              if (touchpad.current) touchpad.current.position = position;
            }
          }
        }}
        onPointerDown={event => {
          if (document.pointerLockElement !== surface.current) event.currentTarget.setPointerCapture(event.pointerId);
          if (event.pointerType === "touch") {
            event.preventDefault(); event.stopPropagation();
            surface.current?.focus({ preventScroll: true });
            // The tools this touch shows set the same mode; changing it then would end the gesture.
            if (!touchControls) touchpad.current?.setMode(touchMode);
            setTouchSeen(true);
            touchpad.current?.down(event.pointerId, event.clientX, event.clientY, point);
          }
        }}
        onPointerUp={event => {
          if (event.pointerType === "touch") {
            event.preventDefault(); event.stopPropagation(); touchpad.current?.up(event.pointerId, event.clientX, event.clientY);
          }
        }}
        onClick={event => { event.preventDefault(); event.stopPropagation(); }}
        onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); }}
        // Pointer down/up report the first/last mouse button only. Mouse events
        // preserve chords such as holding right to aim while left clicks fire.
        onMouseDown={event => {
          if (event.button > 4) return;
          event.preventDefault(); surface.current?.focus({ preventScroll: true });
          if (document.pointerLockElement === surface.current) { mouseButtons.current.add(event.button); input({ type: "button", button: event.button, down: true }); return; }
          const position = point(event.clientX, event.clientY);
          if (position) { mouseButtons.current.add(event.button); input({ type: "move", ...position }); input({ type: "button", button: event.button, down: true }); }
        }}
        onPointerCancel={event => {
          if (event.pointerType === "touch") touchpad.current?.cancel(event.pointerId);
          else reset();
        }}
        onLostPointerCapture={event => {
          if (event.pointerType === "touch") touchpad.current?.cancel(event.pointerId);
          // Normal mouse-up also releases capture. It must not release a key
          // still held for movement or a keyboard/mouse chord.
          else if (event.buttons !== 0) reset();
        }}
        onBlur={reset}
        onKeyDown={event => {
          if (event.defaultPrevented || event.target !== event.currentTarget) return;
          event.preventDefault(); event.stopPropagation();
          if (!event.nativeEvent.isComposing) input({ type: "key", code: event.code, down: true, repeat: event.repeat });
        }}
        onKeyUp={event => { event.preventDefault(); event.stopPropagation(); input({ type: "key", code: event.code, down: false }); }}>
        {active && touchPointer && <RemoteMouse key={state.grant} pointer={touchPointer} positionRef={cursor}
          readStickPositions={readStickPositions} onStickPositionChange={onStickPositionChange}
          pointAt={point} touchMode={touchMode} virtualSticksEnabled={virtualSticksEnabled}
          touchOnlySticks={touchOnlySticks} mapping={gamepadAvailable && !gamepadConnected ? stickMode : "keyboard"} onLeftStick={gamepadAvailable && !gamepadConnected ? leftStick : undefined}
          onRightStick={gamepadAvailable && !gamepadConnected ? rightStick : undefined} onStickMouse={moveStickMouse} />}
      </div>}
      {active && keyboardOpen && <RemoteKeyboard input={input} inputSurface={surface} touch={touchControls} platform={state.platform}
        virtualSticks={touchControls ? { checked: virtualSticksEnabled, onChange: checked => {
          setVirtualSticksEnabled(checked); saveRoomPreferences({ virtualSticksEnabled: checked });
        } } : undefined}
        stickVisibility={touchControls ? { checked: touchOnlySticks, onChange: checked => {
          setTouchOnlySticks(checked); saveRoomPreferences({ touchOnlySticks: checked });
        } } : undefined}
        stickMode={touchControls && gamepadAvailable && !gamepadConnected ? { value: stickMode, onChange: setStickMode } : undefined}
        allowText={remoteTextAvailable(state)}
        releaseKey={releaseKey} onReleaseKeyChange={key => { setReleaseKey(key); saveRoomPreferences({ remoteReleaseKey: key }); }}
        onSurfaceChange={keyboardSurfaceChanged}
        close={closeKeyboard} />}
    </>, parent)}
  </>;
}
