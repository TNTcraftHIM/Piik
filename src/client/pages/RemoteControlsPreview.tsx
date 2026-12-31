import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { HostRemoteControl } from "../components/living/HostRemoteControl";
import { useRemoteDecisions } from "./room-workspace/use-remote-decisions";
import type { ChannelRemoteControlState } from "../channel/app-link";
import { RemoteControl } from "../components/living/RemoteControl";
import { RemoteTouchSettings } from "../components/living/PlaybackSettings";
import { StageTv } from "../components/living/Stage";
import { RemoteKeyboard } from "../components/living/RemoteKeyboard";
import { RemoteMouse, placeRemotePointer, remotePointerRoom } from "../components/living/RemoteMouse";
import { Btn } from "../components/living/primitives";
import type { RemoteInputEvent } from "../remote-control/input-session";
import { picturePoint, pictureRect, rotatePicturePoint, videoRotation } from "../media/video-geometry";
import { RemoteTouchpad } from "../remote-control/touchpad";
import { RemoteViewport } from "../remote-control/viewport";
import type { RoomPreferences } from "../lib/room-preferences";
import type { RemoteControlMode, RemoteInputPlatform } from "../remote-control/protocol";
import { useCopy } from "../ui/copy";
import { PreviewInput } from "./preview-input";

function testMedia() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  const paint = canvas.getContext("2d")!;
  const started = performance.now();
  let animation = 0;
  function draw(now: number) {
    const seconds = (now - started) / 1000;
    paint.fillStyle = "#172c3b";
    paint.fillRect(0, 0, 640, 480);
    paint.fillStyle = "#29475b";
    paint.fillRect(0, 340, 640, 140);
    paint.fillStyle = "#9de8bf";
    paint.beginPath();
    paint.arc(320 + Math.sin(seconds) * 190, 240, 26, 0, Math.PI * 2);
    paint.fill();
    paint.fillStyle = "#dfe8f2";
    paint.font = "24px monospace";
    paint.fillText(`${seconds.toFixed(1)} s`, 28, 44);
    paint.font = "18px monospace";
    paint.fillText("TOP LEFT", 28, 76);
    paint.fillText("TOP RIGHT", 510, 44);
    paint.fillText("BOTTOM LEFT", 28, 452);
    paint.fillText("BOTTOM RIGHT", 480, 452);
    animation = requestAnimationFrame(draw);
  }
  draw(started);
  const stream = canvas.captureStream(30);
  return {
    stream,
    stop() {
      cancelAnimationFrame(animation);
      stream.getTracks().forEach((track) => track.stop());
    },
  };
}

export function RemoteControlsPreview() {
  const { lang, t } = useCopy();
  const en = lang === "en";
  const [platform, setPlatform] = useState<RemoteInputPlatform>("windows");
  const [mode, setMode] = useState<RemoteControlMode>("off");
  const [simultaneous, setSimultaneous] = useState(false);
  const [requests, setRequests] = useState<(ChannelRemoteControlState["requests"][number] & { name: string })[]>([]);
  const hostRemoteControls = useMemo(() => new Map<string, ChannelRemoteControlState>([
    ["preview", { mode, platform, canSetStopShortcut: false, requests }],
  ]), [mode, platform, requests]);
  const emptyPending = useMemo(() => new Set<string>(), []);
  const hostDecide = useCallback(async (_publicationId: string, id: string, allow: boolean) => {
    setRequests(current => allow
      ? current.map(request => request.id === id ? { ...request, state: "active" } : request)
      : current.filter(request => request.id !== id));
  }, []);
  const hostDecisions = useRemoteDecisions({
    remoteControls: hostRemoteControls,
    pending: emptyPending,
    inputDecide: hostDecide,
  });
  const [virtualSticksEnabled, setVirtualSticksEnabled] = useState(true);
  const [touchOnlySticks, setTouchOnlySticks] = useState(false);
  const [stickMode, setStickMode] = useState<"keyboard" | "gamepad">("keyboard");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [lastInput, setLastInput] = useState("");
  const stickInput = useCallback((side: "left" | "right", x: number, y: number) => {
    setLastInput(JSON.stringify({ type: "stick", side, x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) }));
  }, []);
  const leftStick = useCallback((x: number, y: number) => stickInput("left", x, y), [stickInput]);
  const rightStick = useCallback((x: number, y: number) => stickInput("right", x, y), [stickInput]);
  const stickMouse = useCallback((x: number, y: number) => setLastInput(JSON.stringify({ type: "relative", dx: x, dy: y })), []);
  const stickPositions = useRef<RoomPreferences["stickPositions"]>({});
  const mouseVideo = useRef<HTMLVideoElement>(null);
  const mouseLayer = useRef<HTMLDivElement>(null);
  const mouseSurface = useRef<HTMLDivElement>(null);
  const [pointer, setPointer] = useState<RemoteTouchpad | null>(null);
  const [touchMode, setTouchMode] = useState<RoomPreferences["remoteTouchMode"]>("direct");
  const [releaseKey, setReleaseKey] = useState(10);
  const [stopKey, setStopKey] = useState(10);
  const [systemShortcut, setSystemShortcut] = useState(false);
  const [stopShortcutLabel, setStopShortcutLabel] = useState<string | null>(null);
  const shortcut = async (key: number) => {
    setStopKey(key);
    if (systemShortcut) setStopShortcutLabel("Super + Escape");
    return { key, available: true };
  };
  const input = useCallback((event: RemoteInputEvent) => setLastInput(JSON.stringify(event)), []);
  const placePointer = useCallback((position: { x: number; y: number }) => {
    const layer = mouseLayer.current, video = mouseVideo.current;
    if (!layer || !video) return;
    const picture = pictureRect(video);
    if (!picture) return;
    const rect = layer.getBoundingClientRect();
    const point = rotatePicturePoint(position, videoRotation(video));
    placeRemotePointer(layer, picture.left - rect.left + point.x * picture.width, picture.top - rect.top + point.y * picture.height);
  }, []);
  useEffect(() => {
    const element = mouseVideo.current!;
    const surface = mouseSurface.current!;
    const view = new RemoteViewport(element, surface, () => placePointer(current.position));
    const current = new RemoteTouchpad(() => {
      const rect = pictureRect(element);
      return rect ? { ...rect, rotation: videoRotation(element) } : null;
    }, input, deltaY => setLastInput(JSON.stringify({ type: "wheel", deltaY })), position => {
      view.follow(position, remotePointerRoom(mouseLayer.current));
      placePointer(position);
    }, view);
    setPointer(current);
    const sample = testMedia();
    element.srcObject = sample.stream;
    void element.play().catch(() => {});
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      current.wheel(event.deltaY);
    };
    surface.addEventListener("wheel", wheel, { passive: false });
    const position = () => { view.refresh(); current.refresh(); };
    const resize = new ResizeObserver(position);
    resize.observe(surface);
    element.addEventListener("resize", position);
    position();
    return () => {
      resize.disconnect();
      element.removeEventListener("resize", position);
      surface.removeEventListener("wheel", wheel);
      current.reset(); view.reset(); setPointer(null);
      element.srcObject = null;
      sample.stop();
    };
  }, [input, placePointer]);
  const closeKeyboard = () => {
    setKeyboardOpen(false);
    document.getElementById("preview-remote-keyboard-toggle")?.focus();
  };

  return <><PermissionRequestPreview /><section id="remote-control-preview" className="cp-section">
    <header className="cp-section-head"><div>
      <h2>{en ? "Input tools" : "输入工具"}</h2>
      <p>{en ? "Expand the mini mouse and drag its lower half to move the pointer. Hold and move L or R to drag, or hold a button with one finger and move the lower half with another. Pinch or pan the picture with two fingers to adjust the local view. Tap the wheel to middle-click, swipe to scroll, or hold to drag. Try direct touch or the compact trackpad below. Tap a joystick handle to open its pad or drag the handle to move it. Input stays in the local log."
        : "展开迷你鼠标，拖动下半部移动光标。按住 L 或 R 后移动即可拖拽，也可用一指按住按钮、另一指拖动下半部。在画面上双指缩放或平移可调整本地视图。滚轮可轻点中击、滑动滚动、长按后拖动。下方可切换直接触摸或光标触控板。轻点摇杆拉手展开杆盘，拖动拉手调整位置。输入仅记录在本地。"}</p>
    </div></header>
    <div className="cp-stage" style={{ maxWidth: 480 }}>
      <StageTv label={en ? "Local mouse example" : "本地鼠标示例"}>
        <video ref={mouseVideo} muted playsInline style={{ objectFit: "cover" }}
          aria-label={en ? "Local sample picture" : "本地示例画面"} />
        <div ref={mouseSurface} className="lr-remote-input-surface" role="application" aria-label={t("remote.surface")} tabIndex={0}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
            pointer?.down(event.pointerId, event.clientX, event.clientY,
              (x, y) => mouseVideo.current && picturePoint(mouseVideo.current, x, y));
          }}
          onPointerMove={event => pointer?.move(event.pointerId, event.clientX, event.clientY)}
          onPointerUp={event => pointer?.up(event.pointerId, event.clientX, event.clientY)}
          onPointerCancel={event => pointer?.cancel(event.pointerId)}
          onLostPointerCapture={event => pointer?.cancel(event.pointerId)}
          onContextMenu={event => event.preventDefault()}>
          {pointer && <RemoteMouse pointer={pointer} positionRef={mouseLayer} touchMode={touchMode}
            virtualSticksEnabled={virtualSticksEnabled} touchOnlySticks={touchOnlySticks} mapping={stickMode}
            onLeftStick={leftStick} onRightStick={rightStick} onStickMouse={stickMouse}
            readStickPositions={() => stickPositions.current} onStickPositionChange={(side, position) => { stickPositions.current[side] = position; }}
            pointAt={(x, y) => mouseVideo.current && picturePoint(mouseVideo.current, x, y)} />}
        </div>
      </StageTv>
    </div>
    <div className="lr-viewer-settings" style={{ maxWidth: 480 }}>
      <RemoteTouchSettings mode={touchMode} onChange={setTouchMode} />
    </div>
    <div className="cp-tools">
      <label className="lr-input"><span>{en ? "Sharing computer’s platform" : "分享电脑的操作系统"}</span>
        <select value={platform} onChange={event => setPlatform(event.target.value as RemoteInputPlatform)}>
          <option value="windows">Windows</option><option value="darwin">macOS</option><option value="linux">Linux</option>
        </select>
      </label>
      <Btn id="preview-remote-keyboard-toggle" icon="keyboard" title="remote.keyboard" cap="remote.keyboard"
        expanded={keyboardOpen} controls="preview-remote-keyboard" onClick={() => setKeyboardOpen(value => !value)} />
    </div>
    <div id="preview-remote-keyboard" className="cp-keyboard" hidden={!keyboardOpen}>
      {keyboardOpen && <RemoteKeyboard key={platform} platform={platform} touch input={input} close={closeKeyboard}
        virtualSticks={{ checked: virtualSticksEnabled, onChange: setVirtualSticksEnabled }}
        stickVisibility={{ checked: touchOnlySticks, onChange: setTouchOnlySticks }}
        stickMode={{ value: stickMode, onChange: setStickMode }}
        allowText={requests.filter(request => request.state !== "pending").length < 2}
        releaseKey={releaseKey} onReleaseKeyChange={setReleaseKey} />}
    </div>
    <p className="cp-input-output"><span>{en ? "Latest input" : "最近一次输入"}</span>
      <output>{lastInput || (en ? "Touch the picture directly, or tap the mini mouse for pointer controls." : "直接触摸画面，或轻点迷你鼠标展开光标控制。")}</output>
    </p>
    <div className="cp-tools">
      <Btn icon="mouse" title="remote.title" cap="remote.title" popoverTarget="preview-input-panel" />
      <HostRemoteControl id="preview-input-panel" mode={mode} platform={platform} askBeforePermission={platform === "windows" || platform === "darwin"} requests={requests}
        decisions={hostDecisions.forPublication("preview")}
        stopShortcut={systemShortcut && !stopShortcutLabel ? null : stopKey}
        stopShortcutLabel={systemShortcut ? stopShortcutLabel : undefined}
        gamepad={platform !== "darwin"}
        simultaneous={simultaneous}
        onSimultaneous={async enabled => { setSimultaneous(enabled); setRequests([]); }}
        onShortcut={platform === "linux" && !systemShortcut ? undefined : shortcut}
        onPolicy={async value => { setMode(value); setRequests([]); }} />
      <label><input type="checkbox" checked={systemShortcut} onChange={event => {
        setSystemShortcut(event.target.checked); setStopShortcutLabel(null); setMode("off");
      }} /> {en ? "System-managed stop shortcut" : "系统管理的停止快捷键"}</label>
      <button type="button" className="lr-btn" onClick={() => {
        setMode("ask");
        setRequests([{ id: "preview-player-one:preview-request", intent: "preview-request", peerId: "preview-player-one", name: "Player 1", state: "pending" }]);
      }}>{en ? "Receive a sample request" : "模拟收到控制请求"}</button>
      <button type="button" className="lr-btn" onClick={() => {
        setMode("ask");
        setSimultaneous(true);
        setRequests([
          { id: "preview-player-one:preview-player-one", intent: "preview-player-one", peerId: "preview-player-one", state: "active", name: "Player 1" },
          { id: "preview-player-two:preview-player-two", intent: "preview-player-two", peerId: "preview-player-two", state: "active", name: "Player 2" },
          { id: "preview-gamepad:preview-gamepad", intent: "preview-gamepad", peerId: "preview-gamepad", state: "pending", name: "Player 3" },
        ]);
      }}>{en ? "Simulate multiple controllers" : "模拟多人控制"}</button>
    </div>
  </section></>;
}

function PermissionRequestPreview() {
  const { lang, t } = useCopy();
  const en = lang === "en";
  const [channel] = useState(() => new PreviewInput());
  const state = useSyncExternalStore(channel.subscribe, channel.getSnapshot);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const sample = testMedia();
    const element = video.current!;
    element.srcObject = sample.stream;
    void element.play().catch(() => {});
    return () => { element.srcObject = null; sample.stop(); };
  }, []);
  const hasRequest = state.state === "pending" || state.state === "active" || state.state === "suspended";
  const permissionRequests = useMemo<(ChannelRemoteControlState["requests"][number] & { name: string })[]>(() => (
    hasRequest ? [{ id: "preview-player-one:preview-request", intent: "preview-request", name: "Player 1", peerId: "preview-player-one", state: state.state as "pending" | "active" | "suspended" }] : []
  ), [hasRequest, state.state]);
  const permissionControls = useMemo(() => new Map<string, ChannelRemoteControlState>([
    ["preview", { mode: state.mode, platform: "windows", canSetStopShortcut: false, requests: permissionRequests }],
  ]), [state.mode, permissionRequests]);
  const permissionPending = useMemo(() => new Set<string>(), []);
  const permissionDecide = useCallback(async (_publicationId: string, _id: string, allow: boolean) => {
    channel.decide(allow);
  }, [channel]);
  const permissionDecisions = useRemoteDecisions({
    remoteControls: permissionControls,
    pending: permissionPending,
    inputDecide: permissionDecide,
  });
  return <section id="remote-permission-preview" className="cp-section">
    <header className="cp-section-head"><div>
      <h2>{en ? "Request remote control" : "权限申请"}</h2>
      <p>{en ? "Use the mouse button below the picture, then handle the request in the sharer’s remote-control window. The local sample picture does not control your computer."
        : "点击画面下方的鼠标按钮，再到分享者的远控浮窗处理请求。这里是本地示例画面，不会操作电脑。"}</p>
    </div></header>
    <div className="cp-permission-flow">
      <div className="cp-permission-viewer">
        <div className="lr-scene">
          <StageTv label={en ? "Viewer picture" : "观众画面"}>
            <video ref={video} muted playsInline aria-label={en ? "Local sample picture" : "本地示例画面"} />
          </StageTv>
          <RemoteControl channel={channel} videoRef={video} available />
        </div>
      </div>
      <aside className="cp-permission-host" aria-label={en ? "Sharer" : "分享者"}>
        <h3>{en ? "Sharer" : "分享者"}</h3>
        <HostRemoteControl id="preview-permission-panel" mode={state.mode} platform="windows" askBeforePermission
          requests={permissionRequests}
          decisions={permissionDecisions.forPublication("preview")}
          onPolicy={async (mode, password) => channel.policy(mode, password)} />
        <p>{hasRequest ? t(state.state === "pending" ? "remote.waiting" : "remote.controlling") : en ? "Waiting for a request." : "等待权限申请。"}</p>
      </aside>
    </div>
    <div className="cp-tools"><button type="button" className="lr-btn is-compact" onClick={() => channel.policy("ask")}>
      {en ? "Reset example" : "重置示例"}</button>
      <button type="button" className="lr-btn is-compact" disabled={state.state !== "active"} onClick={() => channel.failInput()}>
        {en ? "Simulate an input failure" : "模拟单次操作失败"}</button>
    </div>
  </section>;
}
