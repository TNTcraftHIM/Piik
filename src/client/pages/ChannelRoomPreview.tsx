import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_ROOM_LAYOUT, type RoomLayout } from "../lib/room-preferences";
import { shareGroups, shareTitleKey } from "../channel/presentation";
import { ChannelRoomPage } from "./ChannelPage";
import { appSessionId, queryPreviewProfiles, sampleRoomTopology, useChannelGuideSample } from "./ChannelGuidePreview";
import { Btn, Chip } from "../components/living/primitives";
import { participantColor } from "../components/living/participant-color";
import { Glyph } from "../ui/icons";
import { useCopy } from "../ui/copy";
import { EMPTY_METRICS } from "../types";
import { PREVIEW_METRICS } from "./preview-metrics";
import { screenVideoSettings } from "../media/quality";
import { sourceActionKey, WatchAddInterrupted, type ChannelController, type ReceiveStage, type SourceMicrophoneSettings, type SourceTarget } from "../channel/types";
import { LONG_WAIT_MS } from "../ui/long-wait";
import { MAX_NAME_UNITS, MAX_USER_NAME_UNITS } from "../../shared/core-limits";
import type { WatchIndexedChoice, WatchMediaSources, WatchMpdChoice } from "../channel/watch-page-media";
import { roomCreationPolicySchema, type ChannelRoom, type HostingMode, type RoomCreationPolicy, type WatchActivity } from "../channel/protocol";
import { WatchPlayer, watchPosition } from "../channel/watch-playback";
import { HTMLVideoMedia, AppPageMedia, type WatchMedia, type WatchMediaState, type WatchMediaEvent } from "../channel/watch-media";
import { useAnchoredPopover } from "../components/living/use-anchored-popover";
import { AppConnectionButton } from "../components/living/AppConnectionButton";
import type { TunnelAddress, TemporaryAddress } from "../native/temporary-address";
import type { AppDiscovery } from "../native/discovery";
import type { ChannelRemoteControlState } from "../channel/app-link";
import type { InputTransport } from "../remote-control/input-route";
import windowControls from "../ui/window-controls.json";
import "./channel-room-preview.css";
import "../ui/native-window.css";

const screenCounts = [0, 1, 2, 3, 4, 8];
const pictureSamples = [
  ["playing", "播放中", "Playing"], ["requesting", "请求画面", "Requesting"],
  ["no-route", "等待线路", "Waiting for a route"], ["connecting", "连接中", "Connecting"],
  ["connected", "已连通", "Connected"], ["slow", "耗时较长", "Taking longer"], ["failed", "暂未收到画面", "No video yet"], ["recovering", "重新连接画面", "Reconnecting video"],
  ["ended", "分享已结束", "Share ended"],
] as const;
/** A watched-picture sample shows that picture; a share that ended leaves its tile above a friend's share still offered. */
const offeredPictureSamples = (picture: string) => new Set(picture === "ended" ? ["sample-screen-1"] : []);
const sampleProgramStart = 1_700_000_000;
const mpdTracks: WatchMpdChoice[] = [{ candidate: {"id":"10000000-0000-4000-8000-000000000001","order":0,"name":"Whole film","hostname":"media.example"}, catalog: {
  sourceId: "37d9d97c-6b56-46d1-b337-f6c2aaa5f24f", tracks: [
    {"bandwidth":100000,"codec":"avc1.42c01e","frameRate":null,"height":180,"id":"d59d3660-c3f2-44ac-aa21-8568fa49be8b","kind":"video","label":"same-video","language":"","mimeType":"video/mp4","role":"","width":320},
    {"bandwidth":200000,"codec":"avc1.42c01e","frameRate":null,"height":360,"id":"47ea7137-cded-4e77-8b85-abc102d4291f","kind":"video","label":"unused-video","language":"","mimeType":"video/mp4","role":"","width":640},
    {"bandwidth":64000,"codec":"mp4a.40.2","frameRate":null,"height":null,"id":"865146c1-bd3b-411b-9b6a-104cacd62a6a","kind":"audio","label":"same-audio","language":"en","mimeType":"audio/mp4","role":"","width":null},
  ],
} }];
const watchSamples = [
  ["off", "关闭", "Off"], ["owner", "分享者", "Sharer"], ["viewer", "观看者", "Viewer"],
  ["available", "尚未加入", "Available"], ["blocked", "等待手动播放", "Playback blocked"],
  ["first-load", "首次加载", "First load"], ["peer-wait", "等待成员连接", "Waiting for a peer"], ["buffering", "播放中缓冲", "Buffering after playback"],
  ["local-seek", "本地进度偏移", "Local seek"],
  ["native-owner", "同步网页里的视频", "Sync video on its webpage"], ["native-viewer", "观看网页视频", "Watch webpage video"],
  ["native-owner-thumbnail", "原网页与共享画面", "Original page and shared screen"],
  ["website-failed", "浏览器播放失败", "Browser playback failed"], ["website-timeout", "等待视频数据超时", "Video data timed out"],
  ["live-owner", "直播分享者", "Live sharer"], ["live-viewer", "直播观看者", "Live viewer"],
  ["live-ended", "直播已结束", "Live ended"], ["live-expired", "直播位置已过期", "Live position expired"],
] as const;
function sampleWatch(mode: string): WatchActivity | null {
  if (mode === "off") return null;
  const live = mode.startsWith("live-"), owner = mode.includes("owner") || mode === "live-ended";
  const native = mode.startsWith("native-"), website = native || mode.startsWith("website-");
  return { id: "sample-watch", roomId: "friday", viewers: [],
    userId: owner ? "sample-ada" : "sample-bo", sessionId: owner ? "sample-ada-session" : "sample-bo-session",
    source: website ? { kind: "website", url: "https://video.example/watch/evening?private=not-in-title" }
      : { kind: "media", url: live ? "https://media.example/live.m3u8?private=not-in-title" : "https://media.example/evening.mp4?private=not-in-title" },
    playback: { timeline: live ? "program" : "media", position: live ? sampleProgramStart + (mode === "live-expired" ? -120 : mode === "live-ended" ? 120 : 100) : native ? 42 : 0,
      paused: mode !== "local-seek" && mode !== "peer-wait", rate: 1, anchorTime: 0 } };
}
const previewAppDiscovery: AppDiscovery = {
  health: async () => null, connect: async () => null, compatibilityIssue: () => null,
};
const previewAppApproval: AppDiscovery = {
  ...previewAppDiscovery, connect: async () => new URL("/app", location.origin).href,
};

const previewAppHandshake: AppDiscovery = { ...previewAppApproval, health: async () => ({}) };
async function rejectPreviewAppConnection() { throw new Error("control disconnected"); }

const previewHostMediaTargets: ChannelController["hostMediaTargets"] = async () => ["browser"];

/** The production room view with local samples. No Session, device access or App discovery. */
export function ChannelRoomPreview({ firstUse = false }: { firstUse?: boolean }) {
  const query = new URLSearchParams(location.search);
  const mpdSample: WatchMpdChoice[] = query.has("mpd-unavailable")
    ? mpdTracks.map(({ candidate }) => ({ candidate })) : [...mpdTracks,
      ...(query.has("mpd-multiple") ? [{ candidate: { ...mpdTracks[0].candidate,
        id: "10000000-0000-4000-8000-000000000007", name: "Other film" },
        catalog: { ...mpdTracks[0].catalog!, sourceId: "10000000-0000-4000-8000-000000000008" } }] : [])];
  const openMpdSample = (choiceId: string): WatchMpdChoice[] => {
    if (!mpdSample.find(value => value.candidate.id === choiceId)?.catalog) throw new Error("watch_source_unavailable");
    return mpdSample.map(value => value.candidate.id === choiceId ? value : { candidate: value.candidate });
  };
  const { lang } = useCopy(), zh = lang === "zh";
  const unnamedGuest = query.has("unnamed-guest");
  const nativePauseRejected = query.get("fails") === "pause";
  const sample = useChannelGuideSample({ multiRoom: true, multiVoice: query.get("voice-rooms") === "2",
    showSampleAttachment: query.has("image"), unnamedGuest });
  const rosterSample = firstUse ? null : query.get("room-people");
  const codes = query.get("codes");
  const previewCode = useRef(codes === "password" ? "654321" : "012345");
  const privateMember = query.has("private-member");
  const guestPreview = unnamedGuest || query.has("guest") || privateMember;
  const [roomCreationPolicy, setRoomCreationPolicy] = useState<RoomCreationPolicy>(() => {
    const requested = roomCreationPolicySchema.safeParse(query.get("creation-policy"));
    return requested.success ? requested.data : "ordinary";
  });
  const invitedRoom = query.get("invite-preview") === "studio" ? "studio" : null;
  const [layout, setLayout] = useState<RoomLayout>(() => {
    const requested = query.get("layout");
    return requested === "minimal" || requested === "full" ? requested : DEFAULT_ROOM_LAYOUT;
  });
  const [nativeWindow, setNativeWindow] = useState(() => query.get("native-window") === "integrated" ? "integrated" : "none");
  useLayoutEffect(() => {
    if (nativeWindow === "none") return;
    const root = document.documentElement;
    const prevWindow = root.dataset.piikNativeWindow;
    const prevWidth = root.style.getPropertyValue("--native-caption-width");
    const prevHeight = root.style.getPropertyValue("--native-caption-height");
    root.dataset.piikNativeWindow = "integrated";
    root.style.setProperty("--native-caption-width", `${windowControls.width}px`);
    root.style.setProperty("--native-caption-height", `${windowControls.height}px`);
    return () => {
      if (prevWindow === undefined) delete root.dataset.piikNativeWindow;
      else root.dataset.piikNativeWindow = prevWindow;
      if (prevWidth) root.style.setProperty("--native-caption-width", prevWidth);
      else root.style.removeProperty("--native-caption-width");
      if (prevHeight) root.style.setProperty("--native-caption-height", prevHeight);
      else root.style.removeProperty("--native-caption-height");
    };
  }, [nativeWindow]);
  const [longNames, setLongNames] = useState(() => query.has("long-names"));
  // `long-names=max` fills each long sample name to its limit without a space, the widest a name can be.
  const atLimit = query.get("long-names") === "max";
  const long = (text: string, units: number) => atLimit ? text.replaceAll(" ", "").repeat(units).slice(0, units) : text;
  const [roomCount, setRoomCount] = useState(() => firstUse || query.has("no-rooms") ? 0 : 2);
  const [emptyChat, setEmptyChat] = useState(() => query.has("empty-chat"));
  const unopened = (["unreadable", "unsupported_version", "installation_mismatch"] as const).find(value => value === query.get("unopened"));
  const [hostOffline, setHostOffline] = useState(() => query.has("host-offline") || !!unopened);
  const [fileSample, setFileSample] = useState(() => query.has("file"));
  const [audienceSample, setAudienceSample] = useState(() => query.has("audience"));
  const [createdRooms, setCreatedRooms] = useState<ChannelRoom[]>([]);
  const [removedRooms, setRemovedRooms] = useState(new Set<string>());
  const extraRoomId = query.has("managed-rooms") ? "a20d8954-55fd-4ef9-bc98-f9d50f955ef7" : null;
  // `obs` offers the App's OBS input in the source picker; `obs=waiting|live|error` also starts one in that state,
  // `obs=stopped` is a live OBS share whose OBS stopped streaming, and `obs=replace` a running share whose OBS waits to
  // replace its picture.
  const obsState = (["waiting", "live", "stopped", "error", "replace"] as const).find(state => state === query.get("obs"));
  const obsPublished = obsState === "live" || obsState === "stopped" || obsState === "replace";
  const obsId = "sample-obs";
  const samplePictureId = "sample-screen-0";
  const remoteRequestCount = Number(query.get("remote-request") ?? 0);
  const remoteRequestFailMac = query.get("remote-request-fail") === "mac";
  // `control` grants a request at once, on a computer that takes a gamepad; `keys` on one that does not.
  const remoteViewerMode = (["off", "ask", "route", "control", "keys"] as const).find(mode => mode === query.get("remote-viewer"));
  const previewInputChannels = useMemo(() => {
    const channels = new Map<string, InputTransport>();
    if (!remoteViewerMode) return channels;
    const target = new EventTarget();
    const transport: InputTransport = {
      readyState: "open",
      bufferedAmount: 0,
      close() {},
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      send(data: string) {
        try {
          const sent = JSON.parse(data);
          if (remoteViewerMode === "route" && sent.type === "request")
            queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ state: "suspended", mode: "ask", platform: "windows", intent: sent.intent, reason: "route" }) })));
          const controls = remoteViewerMode === "control" || remoteViewerMode === "keys"
            ? { mode: "ask", platform: "windows", capabilities: ["remoteControl", "text", ...remoteViewerMode === "control" ? ["gamepad"] : []] } : null;
          if (controls && sent.type === "request")
            queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ...controls, state: "active", intent: sent.intent, grant: "0".repeat(64) }) })));
          else if (controls && sent.type !== "sync") window.dispatchEvent(new CustomEvent("piik-preview-input", { detail: sent }));
          if (sent.type !== "sync") return;
          const reply = remoteViewerMode === "off"
            ? { state: "unavailable", mode: "off", platform: "windows", capabilities: ["remoteControl"] }
            : { state: "ready", mode: "ask", platform: "windows", ...controls };
          queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) })));
        } catch { /* ignore invalid preview message */ }
      },
    };
    channels.set(samplePictureId, transport);
    return channels;
  }, [remoteViewerMode]);
  const longShareTitle = long(zh ? "周五和朋友一起看电影的共享画面" : "A shared evening with friends and a very long source name", MAX_NAME_UNITS);
  const [startedScreens, setStartedScreens] = useState<{ id: string; roomId: string; source: { kind: string; name: string | null } }[]>(() =>
    obsPublished ? [{ id: obsId, roomId: "friday", source: { kind: "screen", name: obsState === "replace" ? "A little place to stay" : "OBS" } }]
      : remoteRequestCount >= 1 ? [
        { id: "sample-owned-friday", roomId: "friday", source: { kind: "screen", name: longNames ? longShareTitle : zh ? "游戏窗口" : "Game window" } },
        ...(remoteRequestCount >= 2 && roomCount > 1 ? [{ id: "sample-owned-studio", roomId: "studio", source: { kind: "window", name: longNames ? "Visual Studio Code - piik-main-workspace" : zh ? "画板窗口" : "Drawing window" } }] : []),
      ]
      : query.has("multi-share") ? [
      { id: "sample-share-1", roomId: "friday", source: { kind: "screen", name: longShareTitle } },
      { id: "sample-share-2", roomId: "friday", source: { kind: "window", name: longShareTitle } },
    ] : nativePauseRejected || query.has("own-share") ? [{ id: "sample-screen-2", roomId: "friday", source: { kind: "screen", name: "A little place to stay" } }] : []);
  const [previewRemoteControls, setPreviewRemoteControls] = useState<Map<string, ChannelRemoteControlState>>(() => {
    const controls = new Map<string, ChannelRemoteControlState>();
    if (remoteRequestCount >= 1) {
      controls.set("sample-owned-friday", {
        mode: "ask",
        platform: remoteRequestFailMac ? "darwin" : "windows",
        askBeforePermission: true,
        canSetStopShortcut: false,
        requests: [
          { id: "sample-bo-session:req-bo-1", intent: "req-bo-1", peerId: "sample-bo-session", ...(query.has("remote-route") ? { state: "suspended", reason: "route" } : { state: "pending" }) },
          ...(remoteRequestCount >= 3 ? [{ id: "sample-coco-session:req-coco-1", intent: "req-coco-1", peerId: "sample-coco-session", state: "pending" as const }] : []),
        ],
      });
    }
    if (remoteRequestCount >= 2 && roomCount > 1) {
      controls.set("sample-owned-studio", {
        mode: "ask",
        platform: "windows",
        askBeforePermission: true,
        canSetStopShortcut: false,
        requests: [{ id: "sample-dora-session:req-dora-1", intent: "req-dora-1", peerId: "sample-dora-session", state: "pending" }],
      });
    }
    return controls;
  });
  const nativeEncodingSample = query.has("native-encoding");
  const nativeEncodingLimited = query.get("native-encoding") === "limited";
  const nativeEncodingFormats = nativeEncodingLimited ? ["h264", "av1"] as const : ["h264", "vp8", "h265"] as const;
  const appApproval = query.get("app-link") === "approval";
  const appHandshakeFailed = query.get("app-link") === "handshake-failed";
  const browserOnly = query.has("browser-only") || appApproval || appHandshakeFailed;
  const systemPickerSample = query.has("system-picker");
  // An App answers after the picker has opened.
  const sourceDelayMs = query.has("slow-sources") ? Number(query.get("slow-sources")) || 600 : 0;
  // A desk with many open windows: the list outgrows the picker.
  const manyWindows = Number(query.get("windows")) || 0;
  const sampleSources = sample.channel.nativeSources;
  const lateSources = useMemo<typeof sampleSources>(() => async signal => {
    await new Promise(resolve => setTimeout(resolve, sourceDelayMs));
    const sources = await sampleSources(signal);
    if (systemPickerSample) return { ...sources, sources: [{ kind: "picker", sourceId: "0", title: "Screen or window" }], processAudio: false, captureBorderControl: false };
    return { ...sources, sources: [...sources.sources, ...Array.from({ length: manyWindows }, (_, index) => ({
      kind: "window" as const, sourceId: String(1000 + index), pid: 1000 + index, creationTime: String(1000 + index), title: `Window ${index + 1}` }))] };
  }, [sampleSources, sourceDelayMs, systemPickerSample, manyWindows]);
  const [screenExecutions, setScreenExecutions] = useState<Record<string, typeof sample.channel.encodingExecution>>({});
  const [screenCodecs, setScreenCodecs] = useState<Record<string, typeof sample.channel.videoCodecMode>>({});
  const [watchMode, setWatchMode] = useState(query.get("watch") ?? "off");
  const interruptedWatchId = useRef<string>(undefined);
  const watchOnly = query.has("watch-only");
  const [watchActivity, setWatchActivity] = useState<WatchActivity | null>(() => {
    const activity = sampleWatch(watchMode);
    return activity && query.has("website-source")
      ? { ...activity, source: { kind: "website", url: "https://video.example/watch/evening?private=not-in-title" } } : activity;
  });
  const [watchPlayers, setWatchPlayers] = useState(new Map<string, WatchPlayer>());
  // watch=peer-wait holds a viewer on a peer that has not connected yet: the wait a round can be played in.
  // A first load, a peer wait, a timeout and a browser that cannot play the video have had no picture yet.
  const peerWait = watchMode === "peer-wait", firstLoad = peerWait || ["first-load", "website-timeout", "website-failed"].includes(watchMode);
  const [joinedMode, setReceiveMode] = useState<"direct" | "peer">("direct");
  const receiveMode = peerWait ? "peer" : joinedMode;
  const [forwarding, setForwarding] = useState(query.has("forward"));
  const { samplePreview, releasePreview } = sample;
  const publishedPreview = useRef<{ activityId: string; media: HTMLVideoMedia } | undefined>(undefined);
  /** The one opened webpage: the sharer's own, or the original page a viewer opened for `viewerOf`. */
  type PageSample = (NonNullable<ReturnType<ChannelController["watchPage"]>> & { viewerOf?: string }) | undefined;
  const [pageSample, renderPageSample] = useState<PageSample>();
  /** Read by `watchPage` as the Session reads its selection: a finished action sees it before the next render. */
  const currentPageSample = useRef<PageSample>(undefined);
  const setPageSample = (next: PageSample | ((current: PageSample) => PageSample)) => {
    currentPageSample.current = typeof next === "function" ? next(currentPageSample.current) : next;
    renderPageSample(currentPageSample.current);
  };
  // share-wait=confirm|picker|preparing|committing: a new share, or with own-share the running one, waits at that step.
  const [shareWaitSample, setShareWaitSample] = useState(() => query.get("share-wait"));
  const [browserSourcePending, setBrowserSourcePending] = useState<{ roomId: string; target: SourceTarget } | null>(null);
  const shareWaitTarget: SourceTarget = query.has("own-share") ? { kind: "screen", id: "sample-screen-2" } : { kind: "add", id: "sample-pending-screen" };
  const shareWaits = (roomId: string, target: SourceTarget) => roomId === "friday" && target.id === shareWaitTarget.id ? shareWaitSample : null;
  const optionsId = useId(), optionsTrigger = useRef<HTMLSpanElement>(null), optionsPanel = useRef<HTMLDivElement>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsPanelRef = useAnchoredPopover(optionsTrigger, optionsPanel, { side: "above", align: "end" });
  const users = sample.channel.state!.users.map((user, index) => ({ ...user, name: longNames && index < 2 && !(unnamedGuest && index === 0)
    ? long(["一起看电影的阿达和她的小伙伴们", "Benjamin watching with friends tonight"][index], MAX_USER_NAME_UNITS) : user.name }));
  const screenUsers = [users[1], users[2], users[0], ...users.slice(3)];
  const [selected, setSelected] = useState(() => invitedRoom === "studio" && roomCount > 1 ? invitedRoom : roomCount ? "friday" : ""), [count, setCount] = useState(() => {
    const value = Number(query.get("screens") ?? (watchMode === "native-owner-thumbnail" ? 1 : 0));
    return screenCounts.includes(value) ? value : 0;
  });
  const [picture, setPicture] = useState(query.get("picture") ?? "playing");
  const [picturePeer, setPicturePeer] = useState(query.get("picture-peer") ?? "sharer");
  const hasSamplePeer = picture === "connecting" || picture === "connected" || picture === "slow";
  const siteForwarding = hasSamplePeer && picturePeer === "site";
  const sampleFlowsShown = picture === "candidate" || picture === "handoff";
  const omitSamplePicture = !startedScreens.length && (sampleFlowsShown || picture === "paused" || pictureSamples.some(([mode]) => mode !== "playing" && mode === picture));
  const watchFailure = async (name: string) => {
    if (query.get("fails") !== name) return;
    await new Promise(resolve => setTimeout(resolve, 900));
    throw new Error("request_timeout");
  };
  const actionFails = (name: string) => { if (query.get("fails") === name) throw new Error("request_timeout"); };
  const [hostingMode, setHostingMode] = useState<HostingMode>(() => query.has("hosted") || siteForwarding ? "hosted" : "lightweight");
  const [streams, setStreams] = useState(new Map<string, MediaStream>());
  const [voicePlayback, setVoicePlayback] = useState(new Map<string, { volume: number; muted: boolean }>());
  const [unwatched, setUnwatched] = useState(() => offeredPictureSamples(picture));
  const [stopped, setStopped] = useState(new Set<string>());
  // An OBS input connected from the picker waits until OBS sends a picture, which a preview never does.
  // OBS chosen in the source picker: prepared while its page is shown, started by Start sharing.
  const [pickedObs, setPickedObs] = useState<{ id: string; started: boolean } | null>(null);
  const [mixed, setMixed] = useState(false);
  const [directLimits, setDirectLimits] = useState<Record<string, number | null>>({});
  const [titles, setTitles] = useState<Record<string, string | null>>({});
  const [sourceMicrophones, setSourceMicrophones] = useState<Partial<Record<string, SourceMicrophoneSettings>>>({});
  const [sourceSounds, setSourceSounds] = useState<Partial<Record<string, { level: number; muted: boolean; bitrate?: number }>>>({});
  const canvases = useRef<HTMLCanvasElement[]>([]);
  const rooms = [...sample.channel.state!.channel.rooms.slice(0, roomCount),
    ...createdRooms.map(room => {
      const settings = sample.settingsByRoom[room.id];
      return { ...room, ...settings, serviceRelay: room.serviceRelay && { ...room.serviceRelay, enabled: settings?.allowServiceRelay ?? room.serviceRelay.enabled }, picture: settings?.picture === undefined ? room.picture : settings.picture ?? undefined };
    })].filter(room => !removedRooms.has(room.id));
  const roomIds = new Set(rooms.map(room => room.id));
  // What the site's owner may remove and has no row for: another member's hidden room by name, a room
  // its maker took off the list by identifier, and hosted removals that did not finish.
  const removableRooms = guestPreview ? [] : [
    ...(query.has("unread-room") ? [{ id: "den", name: zh ? "Bo 的小屋" : "Bo’s den", icon: "star" }] : []),
    ...(extraRoomId ? [{ id: extraRoomId }] : []),
  ].filter(room => !removedRooms.has(room.id)).concat(
    query.has("hosted") && query.get("fails") === "room-data-removal" ? [...removedRooms].map(id => ({ id })) : []);
  // A sample this person is not admitted to: the site's owner may still remove it.
  const lockedCan = guestPreview ? [] : ["remove"];
  const samples = Array.from({ length: count }, (_, index) => ({ audience: [], id: `sample-screen-${index}`, roomId: "friday",
    sessionId: `${screenUsers[index].id}-session`, userId: screenUsers[index].id,
    kind: "screen" as const, source: { kind: index === 1 ? "camera" as const : "screen" as const, name: longNames ? longShareTitle : ["A little place to stay", "Studio camera", "Drawing together"][index % 3] }, title: null,
    paused: index === 0 && picture === "paused", videoSettings: screenVideoSettings(sample.channel.quality) }));
  const ended = picture === "ended" && roomIds.has("friday") ? samples[0] : undefined;
  const missingSources = ended && !unwatched.has(ended.id) ? [{
    id: ended.id, kind: ended.kind, roomId: ended.roomId, userId: ended.userId, returning: false,
    seen: shareGroups({ publications: samples, watchActivities: [], users }).get(shareTitleKey(ended.kind, ended.id))!,
  }] : [];
  const publications = [...startedScreens.map(screen => ({ ...screen, audience: [], sessionId: sample.channel.sessionId!,
    userId: users[0].id, kind: "screen" as const, paused: false, title: null, videoSettings: screenVideoSettings(sample.channel.quality) })),
    ...samples.filter(screen => screen !== ended && !startedScreens.some(started => started.id === screen.id))]
    .filter(publication => roomIds.has(publication.roomId) && !stopped.has(publication.id))
    .map(publication => {
      const audience = audienceSample ? users.filter(user => user.id !== publication.userId).slice(0, 5)
        .map((user, index) => ({ sessionId: `${user.id}-session`, state: index < 3 ? "active" as const : index === 3 ? "preparing" as const : "failed" as const })) : [];
      // The room reports a failed picture in this endpoint's own audience entry, also while it connects a new route.
      const failed = publication.id === samplePictureId && omitSamplePicture && (picture === "failed" || picture === "recovering")
        && !unwatched.has(samplePictureId);
      return { ...publication, title: titles[publication.id] ?? null, directLimit: directLimits[publication.id] ?? undefined, audience: failed
        ? [...audience.filter(viewer => viewer.sessionId !== sample.channel.sessionId), { sessionId: sample.channel.sessionId!, state: "failed" as const }] : audience };
    });
  const ownedScreens = new Set(publications.filter(publication => publication.userId === "sample-ada").map(publication => publication.id));
  function startPreviewScreen(roomId: string, target: SourceTarget, kind: string, name: string) {
    actionFails("share");
    if (target.kind === "watch") setWatchActivity(current => current?.id === target.id ? null : current);
    const id = target.kind === "watch" ? crypto.randomUUID() : target.id;
    setStartedScreens(previous => {
      const screen = { id, roomId, source: { kind, name } };
      return previous.some(value => value.id === id)
        ? previous.map(value => value.id === id ? screen : value)
        : [...previous, screen];
    });
  }
  // voice-step=routing|connecting puts a friend's voice on its way, voice-step=live lets it be heard; voice-peer=friend sends it through another person.
  const voiceStep = query.get("voice-step"), sampleVoiceId = "sample-voice-bo";
  const sampleVoice = (voiceStep || (!watchOnly && !hostOffline && picture === "playing")) && roomIds.has("friday")
    ? [{ audience: [], id: sampleVoiceId, kind: "voice" as const, roomId: "friday",
      sessionId: "sample-bo-session", userId: "sample-bo", paused: false }] : [];
  const livePictureMetrics = picture === "playing" && count >= 1 && !hostOffline && roomIds.has("friday") && !unwatched.has(samplePictureId) && !ownedScreens.has(samplePictureId);
  const liveVoiceMetrics = sampleVoice.length > 0 && voiceStep !== "connecting" && voiceStep !== "routing" && !watchOnly && !hostOffline;
  const requesting = picture === "requesting" && omitSamplePicture && !unwatched.has(samplePictureId);
  const subscriptions = [...publications.filter(publication => !unwatched.has(publication.id) && !(requesting && publication.id === samplePictureId)), ...(voiceStep ? sampleVoice : [])].map(publication => publication.id);
  const needsSamples = ownedScreens.size > 0 || subscriptions.length > 0 || !!watchActivity || !!pageSample;
  // Keep the same samples while any player needs them.
  useEffect(() => {
    if (!needsSamples) { setStreams(new Map()); return; }
    const palette = getComputedStyle(document.documentElement);
    const audio = new AudioContext();
    const silentTrack = audio.createMediaStreamDestination().stream.getAudioTracks()[0];
    const captures = screenUsers.map((user, index) => {
      const canvas = document.createElement("canvas");
      canvas.width = mixed && index % 2 === 0 ? 540 : 960; canvas.height = mixed && index % 2 === 0 ? 960 : 540;
      canvases.current[index] = canvas;
      const context = canvas.getContext("2d")!;
      const paint = () => { context.fillStyle = palette.getPropertyValue("--paper").trim(); context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = palette.getPropertyValue("--ink").trim(); context.font = "32px sans-serif"; context.fillText(user.name, 44, 64);
        context.fillStyle = participantColor(user.id); context.beginPath(); context.arc(canvas.width * .7, canvas.height / 2, Math.min(canvas.width, canvas.height) / 4, 0, Math.PI * 2); context.fill(); };
      paint();
      const stream = canvas.captureStream(4);
      stream.addTrack(silentTrack);
      return { stream, timer: setInterval(paint, 250) };
    });
    setStreams(new Map([...captures.map((capture, index) => [`sample-screen-${index}`, capture.stream] as const),
      ...voiceStep === "live" ? [[sampleVoiceId, new MediaStream([silentTrack])] as const] : []]));
    return () => {
      for (const capture of captures) { clearInterval(capture.timer); capture.stream.getTracks().forEach(track => track.stop()); }
      void audio.close();
      canvases.current = [];
    };
  }, [needsSamples]);
  // The sample picture over two flows. picture=candidate holds a live candidate while nothing is selected;
  // picture=handoff walks from the selected flow through that moment to the candidate being selected.
  const [handoffStep, setHandoffStep] = useState(picture === "candidate" ? 1 : 0);
  const sampleStream = streams.get(samplePictureId);
  const sampleFlows = useMemo(() => sampleFlowsShown && sampleStream
    ? [new MediaStream(sampleStream.getVideoTracks()), new MediaStream(sampleStream.getVideoTracks())] : undefined, [sampleStream, sampleFlowsShown]);
  useEffect(() => {
    if (picture !== "handoff" || !sampleFlows) return;
    const [incumbent] = sampleFlows;
    const timers = [1, 2].map(step => window.setTimeout(() => {
      // A withdrawn or closed flow leaves its stream empty, as the transport does.
      if (step === 1) for (const track of incumbent.getTracks()) incumbent.removeTrack(track);
      setHandoffStep(step);
    }, step * 4000));
    return () => timers.forEach(window.clearTimeout);
  }, [picture, sampleFlows]);
  const sampleInputs = sampleFlows && [
    [{ flowId: "sample-flow", stream: sampleFlows[0], selected: true, switchReady: false }, { flowId: "sample-candidate", stream: sampleFlows[1], selected: false, switchReady: false }],
    [{ flowId: "sample-candidate", stream: sampleFlows[1], selected: false, switchReady: false }],
    [{ flowId: "sample-candidate", stream: sampleFlows[1], selected: true, switchReady: false }],
  ][handoffStep];
  const selectedSample = sampleInputs?.find(input => input.selected);
  const sitePeer = rooms.find(room => room.id === "friday")?.delivery?.hostSessionId;
  const samplePeer = siteForwarding ? sitePeer : hasSamplePeer && picturePeer === "friend" ? "sample-dora-session" : `${screenUsers[0].id}-session`;
  const sampleStage = useMemo((): ReceiveStage => {
    const since = performance.now();
    switch (picture) {
      case "requesting": return { step: "requesting" };
      case "connecting": case "recovering": return { step: "connecting", peerId: samplePeer, since };
      case "slow": case "connected": return { step: "connected", peerId: samplePeer, since: picture === "slow" ? since - LONG_WAIT_MS : since };
      default: return selectedSample ? { step: "connected", peerId: samplePeer, since } : { step: "routing", since };
    }
  }, [picture, samplePeer, selectedSample?.flowId]);
  useEffect(() => () => publishedPreview.current?.media.close(), []);
  useEffect(() => {
    if (!watchActivity || watchMode === "available") { setWatchPlayers(new Map()); return; }
    const prepared = publishedPreview.current?.activityId === watchActivity.id ? publishedPreview.current : undefined;
    const recorded = watchMode === "owner" || watchMode === "viewer" || watchMode === "blocked" || watchMode === "buffering";
    const native = watchMode.startsWith("native-");
    const stream = streams.values().next().value;
    if (!stream) return;
    // Use a finite local fixture so the on-demand preview exercises the real seek bar.
    const media = prepared?.media ?? new HTMLVideoMedia(recorded
      ? new URL("../../../tests/fixtures/indexed-av1.mp4", import.meta.url).href
      : "data:video/webm;base64,");
    if (prepared) publishedPreview.current = undefined;
    else media.video.muted = true;
    if (firstLoad) { media.video.removeAttribute("src"); media.video.srcObject = new MediaStream(); }
    if (!recorded && !firstLoad) { media.video.removeAttribute("src"); media.video.srcObject = stream; }
    let pageState = { position: 42, volume: 0.35, muted: true, paused: true, rate: 1, duration: 240, readyState: 4, ended: false, buffered: [[0, 60]] as [number, number][] };
    const listeners = new Set<(event: WatchMediaEvent) => void>();
    const page = new AppPageMedia({ id: "sample-watch-page", selectedCandidateId: "sample-watch-video", read: async () => pageState, patch: async patch => {
      pageState = { ...pageState, ...patch };
      for (const listener of listeners) listener("volume" in patch || "muted" in patch ? "volumechange" : "pause");
    }, listen: changed => { listeners.add(changed); return () => listeners.delete(changed); }, focus: async () => {}, close: () => {} });
    let liveMedia: WatchMedia | undefined;
    if (watchMode.startsWith("live-")) {
      const ended = watchMode === "live-ended", openedAt = performance.now();
      let state: WatchMediaState = { position: sampleProgramStart + (ended ? 120 : 100), paused: true, rate: 1,
        duration: null, readyState: 4, ended, buffered: null };
      let observedAt = openedAt;
      const read = async (): Promise<WatchMediaState> => {
        const now = performance.now(), elapsed = ended ? 0 : (now - openedAt) / 1000;
        state = { ...state, position: watchPosition({ ...state, anchorTime: observedAt }, now) };
        observedAt = now;
        return { ...state, buffered: [[sampleProgramStart + elapsed + 90, sampleProgramStart + elapsed + 120]],
          live: { active: !ended, seekable: [[sampleProgramStart + elapsed, sampleProgramStart + elapsed + 120]],
            syncPosition: ended ? null : sampleProgramStart + elapsed + 117 } };
      };
      // Program timestamps and the available window share one clock, independent of the synthetic picture's currentTime.
      liveMedia = { presentation: media.presentation, read, ready: async () => {}, close: () => media.close(),
        listen: changed => { listeners.add(changed); return () => listeners.delete(changed); },
        patch: async patch => { await read(); state = { ...state, ...patch };
          for (const listener of listeners) listener(patch.position !== undefined ? "seeked" : "pause"); } };
    }
    const player = new WatchPlayer(watchActivity.roomId, watchActivity.sessionId === "sample-ada-session", liveMedia ?? (native ? page : media), () => setWatchPlayers(previous => new Map(previous)));
    player.mode = receiveMode;
    if (watchMode === "buffering") {
      // Let the real composited frame arrive, then simulate data starvation.
      const readyState = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState")!.get!;
      Object.defineProperty(media.video, "readyState", {
        get: () => player.hasPresentedFrame ? 1 : readyState.call(media.video),
      });
    }
    if (liveMedia || native) { player.calibrate(0, performance.now()); player.update(watchActivity.playback); }
    if (!firstLoad) void player.ready(new AbortController().signal).then(() => { if (prepared) return player.play(); }).catch(() => {});
    player.blockedReason = watchMode === "blocked" ? "autoplay" : watchMode === "local-seek" ? "local-seek" : null;
    if (watchMode === "website-failed") player.error = "watch_media_failed";
    if (watchMode === "website-timeout") player.error = "watch_media_timeout";
    if (!recorded && !native && !firstLoad)
      void media.ready(new AbortController().signal).then(() => media.video.play()).catch(() => {});
    setWatchPlayers(new Map([[watchActivity.id, player]]));
    return () => {
      player.close();
    };
  }, [watchActivity?.id, watchMode, streams, receiveMode]);
  const watchViewerSessionIds = watchActivity ? users.filter(user => user.id !== watchActivity.userId
    && (audienceSample ? watchMode !== "available" || user.id !== "sample-ada"
      : watchMode !== "available" && user.id === (watchActivity.userId === "sample-ada" ? "sample-bo" : "sample-ada"))).slice(0, 5)
    .map(user => `${user.id}-session`) : [];
  const watchSessions = watchActivity ? [watchActivity.sessionId, ...watchViewerSessionIds] : [];
  // The invitation of a site whose App can manage its address (`?invitation-address=published`),
  // and of a site with no public address in each state it shows: `preparing` (fallback), `acquiring`,
  // `retrying`, `registration`, `stopped`, `unavailable` (the App can manage the address) or `none` (it cannot).
  const addressSample = query.get("invitation-address");
  const [retryAt] = useState(() => performance.now() + 32_000);
  const [previewAddress, setPreviewAddress] = useState<TemporaryAddress | undefined>(() => {
    switch (addressSample) {
      case "acquiring": return { state: "acquiring", attempt: 1 };
      case "retrying": return { state: "acquiring", attempt: 4, retryAt, manualRetryAt: retryAt - 22_000,
        lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "allocation-http-status", httpStatus: 429 } } };
      case "registration": return { state: "acquiring", attempt: 2, retryAt, manualRetryAt: performance.now(),
        lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } } };
      case "published": return { state: "published", origin: "https://weekend-couch-sample.trycloudflare.com" };
      case "stopped": return { state: "unavailable", reason: "tunnel-stopped" };
      case "unavailable": return { state: "unavailable", reason: "tunnel-exited", status: 3, provider: { stage: "edge-registered" } };
      default: return undefined;
    }
  });
  // A channel published through a tunnel node, with no room link while the node gives none:
  // `tunnel-connecting`, `tunnel-recovering`, `tunnel-offline`, `tunnel-join-key`, `tunnel-superseded` or `tunnel-version-retired`.
  const tunnelSamples: Record<string, TunnelAddress> = {
    "tunnel-connecting": { server: "https://piik.cc", state: "connecting" },
    "tunnel-recovering": { server: "https://piik.cc", state: "unavailable", url: "https://k7qmvxrw3nfpld5s.piik.cc", reason: "transport",
      retryAt, manualRetryAt: retryAt - 32_000 },
    "tunnel-offline": { server: "https://piik.cc", state: "offline", url: "https://k7qmvxrw3nfpld5s.piik.cc" },
    "tunnel-join-key": { server: "https://tunnel.example", state: "unavailable", reason: "join_key" },
    "tunnel-superseded": { server: "https://piik.cc", state: "unavailable", url: "https://k7qmvxrw3nfpld5s.piik.cc", reason: "superseded" },
    "tunnel-version-retired": { server: "https://piik.cc", state: "unavailable", url: "https://k7qmvxrw3nfpld5s.piik.cc", reason: "version_retired" },
  };
  const previewTunnel = tunnelSamples[addressSample ?? ""];
  const effectiveSiteURL = previewAddress
    ? (previewAddress.state === "published" ? `${previewAddress.origin}/` : null)
    : addressSample && addressSample !== "published" ? null : "https://friends.example/";
  const state = { ...sample.channel.state!,
    ...(addressSample === "preparing" || addressSample === "retrying" ? { invitationStatus: addressSample } : {}),
    channel: { ...sample.channel.state!.channel,
    id: unnamedGuest ? "sample-unnamed-guest" : sample.channel.state!.channel.id,
    ownerId: guestPreview ? "sample-bo" : sample.channel.state!.channel.ownerId, roomCreationPolicy,
    hostingMode, hostingModeChange: query.get("hosting-change") ?? undefined,
    can: [...(!guestPreview || roomCreationPolicy !== "owner_only" ? ["create_room"] : []), ...(guestPreview ? [] : ["manage_site"])],
    removableRooms,
    rooms: [...rooms.map(room => ({ ...room, ...(hostOffline && room.id === "friday" ? { available: false, delivery: undefined, serviceRelay: undefined, picture: undefined,
      offlineReason: query.get("offline-reason") ?? undefined, ...(query.has("offline-locked") ? { can: lockedCan } : {}) } : {}),
      ...(query.has("required-forwarding") && room.id === "friday" && !hostOffline ? { serviceRelay: {
        required: query.has("mixed-forwarding") ? ["screen", "files"] : ["screen", "voice", "files"],
        enabled: sample.settingsByRoom[room.id]?.allowServiceRelay ?? query.get("required-forwarding") !== "declined",
        available: query.get("required-forwarding") !== "offline",
      } } : siteForwarding && room.id === "friday" && !hostOffline ? { serviceRelay: { enabled: true, available: true, required: [] } } : {}),
      ...(privateMember && room.id === "friday" ? { creatorId: "sample-bo", access: "private" as const,
        hidden: true, can: hostOffline ? ["read"] : ["read", "leave"] } : {}),
      ...(rosterSample === "unadmitted" && room.id === "studio" ? { can: lockedCan, reading: false } : {}),
      name: longNames && room.id === "friday" ? long(zh ? "周五一起看电影与交流的朋友们" : "Friday with friends: a shared evening together", MAX_NAME_UNITS) : room.name,
      fileActivity: fileSample && room.id === "friday" && !hostOffline ? [
        { sessionId: "sample-ada-session", sending: true, receiving: false },
        { sessionId: "sample-dora-session", sending: false, receiving: true },
      ] : [],
      participantSessionIds: (hostOffline && room.id === "friday") || (room.id === "studio" && (rosterSample === "empty" || rosterSample === "unadmitted")) ? [] : [...new Set([
        ...room.participantSessionIds,
        ...(audienceSample && (publications.some(source => source.roomId === room.id) || watchActivity?.roomId === room.id)
          ? ["sample-gia-session", "sample-hana-session"] : []),
        ...(room.id === "friday" && (rosterSample === "crowded" || rosterSample === "four")
          ? [appSessionId, "sample-eli-session", ...(rosterSample === "crowded" ? ["sample-finn-session", "sample-gia-session"] : [])]
          : []),
        ...publications.filter(publication => publication.roomId === room.id).flatMap(publication => [publication.sessionId, ...publication.audience.map(viewer => viewer.sessionId)]),
        ...(watchActivity?.roomId === room.id ? watchSessions : []),
      ])] }))],
  }, publications: [...sample.channel.state!.publications.filter(publication => roomIds.has(publication.roomId) && (!watchOnly || publication.kind !== "voice")), ...publications, ...sampleVoice],
    voice: sample.channel.state!.voice.filter(voice => !watchOnly && roomIds.has(voice.roomId) && !(hostOffline && voice.roomId === "friday")),
    users,
    subscriptions,
    pairs: omitSamplePicture && sampleStage.peerId ? [{ id: "sample-pair", peerId: sampleStage.peerId, canReceiveVideoLayers: false, rooms: ["friday"],
      outgoing: [], incoming: [{ id: selectedSample?.flowId ?? "sample-flow", publicationId: samplePictureId, selected: true,
        inputFlowId: query.has("udp-preparing") || hasSamplePeer && picturePeer !== "sharer" ? "forwarded-input" : null }] }]
      : livePictureMetrics || liveVoiceMetrics ? [
        { id: "sample-pair-bo", peerId: "sample-bo-session", canReceiveVideoLayers: false, rooms: ["friday"],
          outgoing: liveVoiceMetrics ? [{ id: "sample-voice-out", publicationId: "voice-friday", selected: true, inputFlowId: null }] : [],
          incoming: [
            ...(livePictureMetrics ? [{ id: "sample-screen-in", publicationId: samplePictureId, selected: true, inputFlowId: null }] : []),
            ...(liveVoiceMetrics ? [{ id: "sample-voice-in", publicationId: sampleVoiceId, selected: true, inputFlowId: null }] : []),
          ] },
        ...(livePictureMetrics ? [{ id: "sample-pair-dora", peerId: "sample-dora-session", canReceiveVideoLayers: false, rooms: ["friday"],
          outgoing: [{ id: "sample-screen-fwd", publicationId: samplePictureId, selected: true, inputFlowId: "sample-screen-in" }],
          incoming: [] }] : []),
      ] : sample.channel.state!.pairs,
    watchActivities: watchActivity ? [{ ...watchActivity, viewers: watchViewerSessionIds.map(sessionId => ({ sessionId, state: "joined" as const })), ...(forwarding ? { byteSource: { sessionId: "sample-ada-session", resourceId: "sample-resource", format: "file" as const } } : {}) }] : [],
    watchSubscriptions: watchActivity && watchMode !== "available" ? [{ id: watchActivity.id, mode: receiveMode }] : [],
    watchBytes: peerWait && watchActivity ? [{ roomId: watchActivity.roomId, activityId: watchActivity.id, upstream: null, downstream: [], receiving: true,
      source: { sessionId: "sample-ada-session", resourceId: "sample-resource", format: "file" as const } }] : [],
  };
  let messagesByRoom = emptyChat ? { ...sample.channel.messagesByRoom,
    friday: sample.channel.messagesByRoom.friday.filter(message => message.seq > 2) } : sample.channel.messagesByRoom;
  const fileSampleSeq = fileSample && roomIds.has("friday") ? (messagesByRoom.friday.at(-1)?.seq ?? 0) + 1 : null;
  if (fileSampleSeq !== null) {
    const messages = messagesByRoom.friday;
    messagesByRoom = { ...messagesByRoom, friday: [...messages, { id: "sample-file", seq: fileSampleSeq,
      userId: users[0].id, text: "", time: new Date(2020, 0, 1, 20, 3).getTime(),
      attachments: [{ id: "sample-document", name: longNames ? "AnnualPlanningNotes_".repeat(3) + "final.pdf" : "Notes.pdf",
        mediaType: "application/octet-stream", size: 12 * 1024 * 1024, sha256: "0".repeat(64) }] }] };
  }
  const profiles = new Map(users.map(user => [user.id, { ...sample.channel.profiles.get(user.id)!, ...user }]));
  const browserSourceChoices = [
    { id: "sample-hls", order: 0, name: "Evening playlist", displayURL: "https://video-cdn.media.example/films/evening-with-friends/alternate-audio/master.m3u8?private=not-in-title", format: "hls" as const },
    { id: "sample-file", order: 1, name: "An evening with friends.mp4", displayURL: "https://media.example/films/evening/video.mp4?private=not-in-title", format: "file" as const },
  ];
  const indexedTracks: WatchIndexedChoice[] = ([
    { id: "00000000-0000-4000-8000-000000000001", name: "Video 1080p", hostname: "cdn-one.example", kind: "video", codec: "av01.0.08M.08", duration: 60, width: 1920, height: 1080 },
    { id: "00000000-0000-4000-8000-000000000002", name: "Video 1080p", hostname: "cdn-two.example", kind: "video", codec: "av01.0.08M.08", duration: 60, width: 1920, height: 1080 },
    { id: "00000000-0000-4000-8000-000000000003", name: "Audio", hostname: "audio.example", kind: "audio", codec: "mp4a.40.2", duration: 61, channels: 2 },
  ] as const).map((track, index) => {
    const candidate = { id: track.id, order: index + browserSourceChoices.length, name: track.name, hostname: track.hostname, mimeType: `${track.kind}/mp4`, totalSize: 100 };
    if (query.has("indexed-track-failed") && track.kind === "audio") return { candidate, error: "watch_indexed_unsupported" };
    return { candidate, inspection: { candidate,
      metadata: { ...track, firstPTS: 0, timescale: 1000, language: "und" },
      recipe: { choiceId: candidate.id, totalSize: 100, codec: track.codec, timescale: 1000, mediaOffset: 40, initBase64: "aW5pdA==", segments: [[60, 1000]] },
    } };
  });
  useEffect(() => {
    if (!browserSourcePending) return;
    const timer = window.setTimeout(() => {
      setPageSample(page => page?.watchSources ? { ...page, watchSources: { ...page.watchSources, choices: browserSourceChoices } } : page);
      setBrowserSourcePending(null);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [browserSourcePending]);
  const sampleCandidates = (url: string) => query.has("empty-candidates") ? []
    : [{ id: "sample-video", pageURL: url, title: "An evening with friends", url: null, duration: 6127 },
      ...(query.has("many-videos") ? [{ id: "sample-trailer", pageURL: url, title: "Coming next week", url: null, duration: 32 }] : [])];
  const commitPageSelection = (roomId: string) => {
    setWatchActivity({ id: `sample-watch-${crypto.randomUUID()}`, roomId, viewers: [], source: { kind: "website", url: pageSample!.url },
      userId: "sample-ada", sessionId: "sample-ada-session", playback: { timeline: "media" as const, position: 42, paused: true, rate: 1, anchorTime: 0 } });
    setWatchMode("native-owner"); setPageSample(undefined);
  };
  const preparePageSample = (roomId: string, mediaUrl?: string) => {
    releasePreview();
    const media = new HTMLVideoMedia(new URL("../../../tests/fixtures/indexed-av1.mp4", import.meta.url).href);
    media.video.muted = true;
    samplePreview.current = { roomId, media, mediaUrl };
    setPageSample(current => current && { ...current });
  };
  const pendingSource = shareWaitSample ? { roomId: "friday", target: shareWaitTarget } : browserSourcePending;
  const pending = new Set(sample.channel.pending);
  if (pendingSource) pending.add(sourceActionKey(pendingSource.roomId, pendingSource.target));
  if (requesting) pending.add(`watch:${samplePictureId}`);
  const loadProfiles = async (ids: readonly string[]) => [...profiles.values()].filter(user => ids.includes(user.id));
  const previewStreams = new Map(streams);
  startedScreens.forEach(({ id }, index) => {
    const stream = streams.get(`sample-screen-${index % screenUsers.length}`);
    if (stream && !previewStreams.has(id)) previewStreams.set(id, stream);
  });
  const channel = { ...sample.channel, state, missingSources, self: profiles.get(users[0].id)!, profiles, streams: omitSamplePicture ? new Map([...[...streams].filter(([id]) => id !== samplePictureId),
      ...selectedSample ? [[samplePictureId, selectedSample.stream] as const] : []]) : previewStreams, siteURL: effectiveSiteURL,
    appConnected: !browserOnly && sample.channel.appConnected,
    nativeSources: query.get("fails") === "sources" ? async () => { throw new Error("request_timeout"); } : nativeEncodingSample ? async signal => {
      const sources = await sample.channel.nativeSources(signal);
      return { ...sources, codecs: [...nativeEncodingFormats], softwareEncodingCodecs: nativeEncodingLimited ? ["av1"] : sources.softwareEncodingCodecs };
    } : systemPickerSample || sourceDelayMs || manyWindows ? lateSources : sampleSources,
    captureSystemPicker: systemPickerSample, externalScreenInputAvailable: query.has("obs"),
    ...(addressSample && addressSample !== "none" ? {
      canManageSiteAddress: true, appPort: 8787,
      getRoomInvite: async (roomId: string) => effectiveSiteURL && `${effectiveSiteURL}#room=${encodeURIComponent(roomId)}&invite=sample`,
      cancelTemporaryAddress: async () => setPreviewAddress({ state: "unavailable", reason: "tunnel-stopped" }),
      ...(previewAddress ? {
        temporaryAddress: previewAddress,
        retryTemporaryAddress: async () => setPreviewAddress(current => current?.state === "acquiring" ? { state: "acquiring", attempt: current.attempt + 1 } : current),
        replaceTemporaryAddress: async () => setPreviewAddress({ state: "acquiring", attempt: 1 }),
      } : {}),
      ...(previewTunnel ? { tunnelAddress: previewTunnel, retryTunnelAddress: async () => {}, renewTunnelAddress: async () => {} } : {}),
    } : {}),
    ...(codes !== null && {
      issueRoomCode: async () => {
        if (codes === "ambiguous") throw new Error("room_code_ambiguous");
        return previewCode.current;
      },
      enterRoomCode: async (code: string, password?: string) => {
        if (codes === "ambiguous") throw new Error("room_code_ambiguous");
        if (code !== previewCode.current || !roomCount || hostOffline) throw new Error("room_access_required");
        if (codes === "password" && !password) throw new Error("room_password_required");
        if (codes === "password" && password !== "sample") throw new Error("room_access_required");
        return "friday";
      },
      createRoomInvite: async (roomId: string) => {
        const url = await sample.channel.createRoomInvite(roomId);
        if (roomId === "friday" && codes !== "password") previewCode.current = String(Number(previewCode.current) + 1).padStart(6, "0");
        return effectiveSiteURL ? url : null;
      },
    }),
    pending,
    externalInput: (roomId, target) => roomId !== "friday" ? undefined
      : target.id === pickedObs?.id ? { publicationId: target.id, state: "waiting", endpoint: "https://inert.example/whip/owned-input", token: "EXAMPLE_ONLY.whip.input_permit",
        replacing: publications.some(publication => publication.id === target.id), started: pickedObs.started }
      : obsState && target.id === obsId && !stopped.has(obsId) ? { publicationId: target.id, state: obsState === "stopped" || obsState === "replace" ? "waiting" : obsState,
        endpoint: "https://inert.example/whip/owned-input", token: "EXAMPLE_ONLY.whip.input_permit", replacing: obsState === "replace", started: true }
      : undefined,
    prepareExternalScreen: async (roomId, target) => {
      if (roomId === "friday") setPickedObs(previous => previous?.id === target.id ? previous : { id: target.id, started: false });
    },
    releaseExternalScreen: async (_roomId, target) => { setPickedObs(previous => previous?.id === target.id && !previous.started ? null : previous); },
    startExternalScreen: async (roomId, target) => { if (roomId === "friday") setPickedObs({ id: target.id, started: true }); },
    cancelExternalScreen: async (_roomId, target) => {
      if (target.id === pickedObs?.id) setPickedObs(null);
      else setStopped(previous => new Set(previous).add(obsId));
    },
    shareTargets: roomId => [
      ...publications.filter(screen => screen.roomId === roomId && ownedScreens.has(screen.id)).map(screen => ({ kind: "screen" as const, id: screen.id })),
      ...(watchActivity?.roomId === roomId && watchActivity.sessionId === sample.channel.sessionId ? [{ kind: "watch" as const, id: watchActivity.id }] : []),
      ...(pendingSource?.roomId === roomId && pendingSource.target.kind === "add" ? [pendingSource.target] : []),
      // Before its first picture an OBS share is already its own screen target, as the session keeps it.
      ...(obsState && !obsPublished && roomId === "friday" && !stopped.has(obsId) ? [{ kind: "screen" as const, id: obsId }] : []),
      ...(pickedObs?.started && roomId === "friday" && !publications.some(publication => publication.id === pickedObs.id) ? [{ kind: "screen" as const, id: pickedObs.id }] : []),
    ],
    soundCarrier: (roomId, target, source) => query.has("computer-sound") && source?.kind !== "window" &&
      publications.some(screen => screen.roomId === roomId && screen.id === "sample-share-1") && target.id !== "sample-share-1"
      ? "sample-share-1" : undefined,
    watchPlayers, roomOpenFailures: unopened && hostOffline ? new Map([["friday", unopened]]) : sample.channel.roomOpenFailures,
    watchMediaChoices: async (_id, _signal, onChange) => {
      const sources = query.has("mpd-tracks") ? { choices: [], indexed: [], mpd: mpdSample.map(({ candidate }) => ({ candidate })) }
        : query.has("indexed-tracks") ? { choices: [], indexed: indexedTracks, mpd: [] }
        : { choices: [{ id: "sample-file", order: 0, name: "An evening with friends.mp4", displayURL: "https://media.example/evening.mp4", format: "file" as const },
          ...(query.has("many-choices") ? [{ id: "sample-hls", order: 1, name: "Evening playlist", displayURL: "https://media.example/master.m3u8", format: "hls" as const }] : [])], indexed: [], mpd: [] };
      onChange(sources);
      return { inspectMpd: async choiceId => onChange({ ...sources, mpd: openMpdSample(choiceId) }) };
    },
    setWatchByteSource: async (_id, choiceId) => setForwarding(choiceId !== null),
    pagePlayer: query.has("page-player"),
    watchPage: () => {
      const page = currentPageSample.current;
      return page && !page.viewerOf ? { ...page, sharesVideoLink: !!samplePreview.current?.mediaUrl } : undefined;
    },
    originalPage: id => currentPageSample.current?.viewerOf === id ? currentPageSample.current : undefined,
    openOriginalPage: async id => {
      const url = watchActivity!.source.url!;
      setPageSample({ pageId: crypto.randomUUID(), url, viewerOf: id, candidates: sampleCandidates(url) });
    },
    chooseOriginalPageVideo: async () => { setWatchMode("native-viewer"); setPageSample(undefined); },
    focusOriginalPage: async () => sample.received(),
    confirmWatchPreview: async (roomId, target, media) => {
      const pending = samplePreview.current;
      if (!pending || sample.channel.watchPreview(roomId, target) !== media || (!media.localFile && !pageSample)) throw new Error("watch_source_unavailable");
      await media.patch({ paused: true });
      if (samplePreview.current !== pending) throw new DOMException("Cancelled", "AbortError");
      const id = target.kind === "add" ? target.id : `sample-watch-${crypto.randomUUID()}`;
      publishedPreview.current = { activityId: id, media: pending.media };
      samplePreview.current = undefined;
      if (media.localFile) setForwarding(true);
      if (target.kind === "screen") setStopped(previous => new Set(previous).add(target.id));
      setWatchMode("owner");
      setWatchActivity({ id, roomId, viewers: [], predecessor: target.kind === "watch" ? { kind: "watch", id: target.id } : undefined,
        source: media.localFile ? { kind: "website" } : { kind: "website", url: pageSample!.url, mediaUrl: pending.mediaUrl },
        userId: "sample-ada", sessionId: "sample-ada-session", playback: { timeline: "media", position: media.presentation?.kind === "video" ? media.presentation.element.currentTime : 0, paused: true, rate: 1, anchorTime: 0 } });
      setPageSample(undefined);
    },
    prepareWatchPage: async (_roomId, _target, url) => setPageSample({ pageId: crypto.randomUUID(), url, candidates: sampleCandidates(url) }),
    chooseCurrentWatchPage: async (_roomId, id) => {
      const url = watchActivity?.source.url;
      if (url) setPageSample({ pageId: watchPlayers.get(id)?.media.page?.id ?? crypto.randomUUID(), url, candidates: sampleCandidates(url) });
    },
    watchTogether: async (roomId, target, url) => {
      if (query.has("page-player") && !/\.(?:mp4|webm|ogv|m3u8|mpd)$/i.test(new URL(url).pathname)) {
        setPageSample({ pageId: crypto.randomUUID(), url, candidates: sampleCandidates(url) });
        return "choosing";
      }
      if (query.get("fails") === "watch-add-interrupted" && target.kind === "add") {
        const path = new URL(url).pathname;
        if (target.id === interruptedWatchId.current || path === "/refused.mp4") throw new Error("watch_source_unavailable");
        if (path === "/interrupted.mp4") {
          interruptedWatchId.current = target.id;
          throw new WatchAddInterrupted(target, new Error("request_timeout"));
        }
      }
      if (target.kind === "screen") setStopped(previous => new Set(previous).add(target.id));
      const id = target.kind === "add" ? target.id : `sample-watch-${crypto.randomUUID()}`;
      setWatchMode("owner"); setWatchActivity({ id, roomId, viewers: [], source: { kind: "media", url },
        userId: "sample-ada", sessionId: "sample-ada-session", playback: { timeline: "media" as const, position: 0, paused: true, rate: 1, anchorTime: 0 } });
      return "started";
    },
    startPageWatch: async (roomId, _target, candidateId) => {
      setPageSample({ ...pageSample!, watchSources: { candidateId, choices: browserSourceChoices, indexed: [], mpd: [] } });
      if (query.has("browser-source-failed")) {
        throw new Error("watch_media_unplayable");
      }
      setForwarding(true); preparePageSample(roomId, browserSourceChoices[0].displayURL);
    },
    focusWatchPage: async () => sample.received(), focusWatch: async () => { actionFails("watch-focus"); sample.received(); },
    cancelScreenSelection: async () => { releasePreview(); setShareWaitSample(null); setBrowserSourcePending(null); setPageSample(undefined); },
    selectWatchPage: async (roomId, target, candidateId) => {
      releasePreview();
      const offer = (sources: WatchMediaSources) => setPageSample({ ...pageSample!, watchSources: { candidateId, ...sources } });
      if (query.has("mpd-tracks")) offer({ choices: [], indexed: [], mpd: mpdSample.map(({ candidate }) => ({ candidate })) });
      else if (query.has("indexed-tracks")) offer({ choices: [], indexed: indexedTracks, mpd: [] });
      else if (query.has("browser-source-pending")) {
        offer({ choices: [], indexed: [], mpd: [] });
        setBrowserSourcePending({ roomId, target });
      }
      else if (query.has("browser-source-failed")) offer({ choices: [], indexed: [], mpd: [], error: "watch_source_unavailable" });
      else offer({ choices: query.has("empty-browser-sources") ? [] : browserSourceChoices, indexed: [], mpd: [] });
    },
    inspectWatchMpdSource: async (_roomId, _target, choiceId) => {
      const mpd = openMpdSample(choiceId);
      setPageSample(page => page?.watchSources ? { ...page, watchSources: { ...page.watchSources, mpd } } : page);
    },
    selectWatchSource: async (roomId, _target, offer) => {
      const choice = offer.kind === "direct" || offer.kind === "forward"
        ? browserSourceChoices.find(choice => choice.id === offer.id) : undefined;
      switch (offer.kind) {
        case "current": return preparePageSample(roomId, offer.url);
        case "website": return commitPageSelection(roomId);
        case "direct": return choice ? preparePageSample(roomId, choice.displayURL) : commitPageSelection(roomId);
        case "forward":
          if (!choice) throw new Error("watch_source_unavailable");
          setForwarding(true);
          return preparePageSample(roomId, choice.displayURL);
        default:
          setForwarding(true);
          return preparePageSample(roomId);
      }
    },
    joinWatch: async (_id, mode = "direct") => { await watchFailure("watch-join"); setReceiveMode(mode); setWatchMode(watchActivity?.playback.timeline === "program" ? "live-viewer" : "viewer"); },
    watchEmbedPreparation: () => undefined, watchSwitching: () => false, cancelWatchPage: () => setPageSample(undefined),
    leaveWatch: async () => { setWatchPlayers(new Map()); await watchFailure("watch-leave"); setWatchMode("available"); setPageSample(undefined); },
    stopWatch: async () => { setWatchPlayers(new Map()); await watchFailure("watch-stop"); setWatchActivity(null); },
    resumeWatch: async id => {
      const player = watchPlayers.get(id);
      if (!player) return;
      try {
        actionFails("watch-resume");
        player.blockedReason = null; await player.play();
      } catch (error) {
        player.error = error instanceof Error ? error.message : "watch_media_failed";
        throw error;
      } finally { setWatchPlayers(new Map(watchPlayers)); }
    },
    setWatchPlayback: async (_id, patch) => {
      actionFails("watch-playback");
      setWatchActivity(previous => previous && ({ ...previous, playback: { ...previous.playback, ...patch } }));
      await watchPlayers.values().next().value?.patch(patch);
    },
    profileNames: loadProfiles, loadProfiles,
    queryProfiles: query => queryPreviewProfiles([...profiles.values()].filter(user => !users.find(summary => summary.id === user.id)?.unlisted), query),
    messagesByRoom,
    interactionsByRoom: sample.channel.interactionsByRoom,
    // As in the App, your screens include an OBS input before its first picture.
    ownedScreens: new Set([...ownedScreens, ...(obsState && !obsPublished && !stopped.has(obsId) ? [obsId] : []), ...(pickedObs?.started ? [pickedObs.id] : [])]),
    localScreens: nativePauseRejected ? new Set<string>() : ownedScreens,
    hostMediaTargets: query.has("host-media") ? previewHostMediaTargets : sample.channel.hostMediaTargets,
    screenInputs: new Map(sampleInputs ? [[samplePictureId, sampleInputs]] : []), inputChannels: previewInputChannels, remoteControls: previewRemoteControls, voicePlaybackByUser: voicePlayback,
    receiveStage: id => id === samplePictureId && omitSamplePicture && !unwatched.has(id) ? sampleStage
      : id === samplePictureId && livePictureMetrics ? { step: "ready", peerId: "sample-bo-session" }
      : id === sampleVoiceId && voiceStep && voiceStep !== "live" ? { step: voiceStep === "routing" ? "routing" : "connecting",
        peerId: query.get("voice-peer") === "friend" ? "sample-dora-session" : "sample-bo-session" } : undefined,
    browse: () => {}, reopenRoom: async () => {}, restoreHostedRooms: async () => {}, sendMessage: async (...sent) => { actionFails("send"); return sample.onSend(...sent); },
    loadHistory: async () => sample.received(), loadLatestHistory: async () => sample.received(),
    historyByRoom: Object.fromEntries(state.channel.rooms.map(room => [room.id, { hasMore: false, atLatest: true }])),
    appConnectionMetrics: sample.channel.appConnectionMetrics,
    nativePreparation: query.has("udp-preparing") ? [{
      roomId: "friday", bindingId: "sample-binding-friday",
      publicationId: samplePictureId, pairId: "sample-udp-pair",
      connectionId: "sample-udp", flowId: "forwarded-input", peerId: "sample-bo-session",
      direction: "receive", state: query.get("udp-preparing") === "prepared" ? "prepared"
        : query.get("udp-preparing") === "selected" ? "selected"
        : query.get("udp-preparing") === "unsuccessful" ? "unsuccessful" : "running",
    }] : [],
    roomTopology: async (roomId, publicationId) => {
      const base = sampleRoomTopology(state, roomId, publicationId);
      if (roomId !== "friday" || (!livePictureMetrics && !liveVoiceMetrics)) return base;
      return {
        ...base,
        pairs: [
          { first: "sample-ada-session", second: "sample-bo-session", confirmed: true },
          { first: "sample-ada-session", second: "sample-dora-session", confirmed: true },
        ],
        ...(publicationId === samplePictureId && livePictureMetrics ? {
          screen: {
            publicationId: samplePictureId,
            sourceSessionId: "sample-bo-session",
            edges: [
              { sender: "sample-bo-session", receiver: "sample-ada-session", selected: true, proof: "decoded", presentation: false },
              { sender: "sample-ada-session", receiver: "sample-dora-session", selected: true, proof: "decoded", presentation: false },
            ],
          },
        } : {}),
      };
    },
    connectionMetrics: async (roomId, publicationId) => {
      if (roomId !== "friday") return { samples: [], unavailable: false };
      const samples = [];
      if (publicationId === samplePictureId && livePictureMetrics) {
        samples.push({
          pairId: "sample-pair-bo", peerId: "sample-bo-session", flowId: "sample-screen-in",
          publicationId: samplePictureId, direction: "receive" as const, media: "video" as const,
          metrics: { ...PREVIEW_METRICS, rtpStatsId: samplePictureId },
        });
        samples.push({
          pairId: "sample-pair-dora", peerId: "sample-dora-session", flowId: "sample-screen-fwd",
          publicationId: samplePictureId, direction: "send" as const, media: "video" as const,
          metrics: { ...PREVIEW_METRICS, rtpStatsId: `${samplePictureId}-fwd`, availableOutgoingKbps: 10_000 },
        });
      }
      if (!publicationId && liveVoiceMetrics) {
        samples.push({
          pairId: "sample-pair-bo", peerId: "sample-bo-session", flowId: "sample-voice-in",
          publicationId: sampleVoiceId, direction: "receive" as const, media: "audio" as const,
          metrics: { ...EMPTY_METRICS, rtpStatsId: sampleVoiceId, bitrateKbps: 48, audioBitrateKbps: 48, rttMs: 24, jitterMs: 1.2, packetLossPercent: 0.2, audioCodec: "audio/opus" },
        }, {
          pairId: "sample-pair-bo", peerId: "sample-bo-session", flowId: "sample-voice-out",
          publicationId: "voice-friday", direction: "send" as const, media: "audio" as const,
          metrics: { ...EMPTY_METRICS, rtpStatsId: "voice-friday", bitrateKbps: 48, audioBitrateKbps: 48, rttMs: 24, jitterMs: 1.0, packetLossPercent: 0.1, audioCodec: "audio/opus" },
        });
      }
      return { samples: samples.map(sample => ({ ...sample, sampleAgeMs: 25 })), unavailable: false };
    },
    screenQuality: () => ({ requested: sample.channel.quality, applied: sample.channel.quality }),
    screenCodec: id => ({
      mode: screenCodecs[id] ?? sample.channel.videoCodecMode,
      editable: ownedScreens.has(id) && !nativePauseRejected,
      ...(nativeEncodingSample && ownedScreens.has(id) ? { primary: "h264" as const, formats: nativeEncodingFormats } : {}),
    }),
    screenEncodingExecution: id => screenExecutions[id] ?? sample.channel.encodingExecution,
    screenEncodingExecutionEditable: id => nativeEncodingSample && ownedScreens.has(id),
    nativeCaptureSelection: (roomId, target) => nativeEncodingSample && target.kind === "screen" && ownedScreens.has(target.id)
      ? { current: true, target: { kind: "display", sourceId: "sample-display", title: "Display" }, audio: false, showCaptureBorder: false }
      : sample.channel.nativeCaptureSelection(roomId, target),
    setScreenEncodingExecution: async (id, execution) => setScreenExecutions(previous => ({ ...previous, [id]: execution })),
    setScreenCodec: async (id, mode) => setScreenCodecs(previous => ({ ...previous, [id]: mode })),
    sourceAudio: id => {
      const sound = { level: 1, muted: false, bitrate: sample.channel.quality.maxAudioBitrate ?? 128_000, ...sourceSounds[id] };
      return ownedScreens.has(id) ? { ...sound, sourceAudioAvailable: true, hasAudio: true, audible: !sound.muted && sound.level > 0,
        available: true, canMute: true, busy: query.has("quality-pending") } : undefined;
    },
    sourceMicrophone: id => {
      const microphone = { enabled: false, deviceId: "", volume: 1, voiceProcessing: true, ...sourceMicrophones[id] };
      return ownedScreens.has(id) ? { ...microphone, browser: true, canDisable: true, available: true, requested: microphone } : undefined;
    },
    sourceMicrophones: async () => [{ id: "headset", label: "USB Headset" }, { id: "desk", label: "Desk Microphone" }],
    setSourceMicrophone: async (id, settings) => {
      actionFails("share-microphone");
      setSourceMicrophones(previous => ({ ...previous, [id]: { ...previous[id], ...settings } }));
    },
    setSourceAudio: async (id, settings) => {
      actionFails("share-sound");
      setSourceSounds(previous => ({ ...previous, [id]: { level: 1, muted: false, ...previous[id], ...settings } }));
      sample.received();
    },
    setScreenQuality: async (_id, profile) => { actionFails("quality"); sample.channel.setQuality(profile); },
    retryPicture: async () => { sample.received(); actionFails("picture"); },
    watch: async id => { actionFails("picture"); setUnwatched(previous => { const next = new Set(previous); next.delete(id); return next; }); },
    unwatch: async id => setUnwatched(previous => new Set(previous).add(id)),
    stopScreen: async id => {
      setPickedObs(previous => previous?.id === id ? null : previous);
      setStopped(previous => new Set(previous).add(id));
      setTitles(previous => { const next = { ...previous }; delete next[id]; return next; });
      sample.received();
    },
    startScreen: async (roomId, target, source) => startPreviewScreen(roomId, target, source ?? "screen", longNames ? longShareTitle : "A little place to stay"),
    startNativeScreen: async (roomId, target, selection) => startPreviewScreen(roomId, target, selection.target.kind, selection.target.title),
    setScreenPaused: async () => {
      if (nativePauseRejected) throw new Error("capture_unavailable");
      sample.received();
    },
    setScreenDirectLimit: async (id, limit) => {
      if (ownedScreens.has(id)) setDirectLimits(previous => ({ ...previous, [id]: limit }));
    },
    setScreenTitle: async (id, title) => { if (ownedScreens.has(id)) setTitles(previous => ({ ...previous, [id]: title })); },
    inputPolicy: async () => sample.received(),
    inputDecide: async (publicationId, requestId, allow) => {
      if (remoteRequestFailMac && allow) throw new Error("input_permission_required");
      setPreviewRemoteControls(previous => {
        const entry = previous.get(publicationId);
        if (!entry) return previous;
        const next = new Map(previous);
        next.set(publicationId, {
          ...entry,
          requests: allow
            ? entry.requests.map(request => request.id === requestId ? { ...request, state: "active" as const } : request)
            : entry.requests.filter(request => request.id !== requestId),
        });
        return next;
      });
    },
    inputSimultaneous: async () => sample.received(),
    inputShortcut: async () => { throw new Error("No input device in this preview"); },
    screenPresentation: () => {}, screenPlaybackError: () => undefined, sourceSound: () => undefined, setSourceSound: () => {}, voicePlaybackObservation: () => {},
    screenPreviewFailure: () => undefined, clearScreenPreviewFailure: () => {}, reconnect: sample.received, canReplaceAttempt: () => true, runtimeRetry: () => undefined,
    ...(query.get("connection") === "reconnecting" ? { connection: "reconnecting" as const } : {}),
    joinVoice: async (roomId, listenOnly) => {
      if (!listenOnly && query.get("fails") === "voice") throw new Error("microphone_unavailable");
      await sample.channel.joinVoice(roomId, listenOnly);
    },
    setMuted: async (roomId, muted) => { actionFails("voice"); await sample.channel.setMuted(roomId, muted); },
    setDeafened: async (roomId, deafened) => { actionFails("voice"); await sample.channel.setDeafened(roomId, deafened); },
    setVoiceMuted: (id, muted) => setVoicePlayback(previous => new Map(previous).set(id, { volume: previous.get(id)?.volume ?? 1, muted })),
    setVoiceVolume: (id, volume) => setVoicePlayback(previous => new Map(previous).set(id, { muted: previous.get(id)?.muted ?? false, volume })),
    updateProfile: sample.channel.updateProfile, updateDomain: sample.channel.updateDomain,
    setRoomCreationPolicy: async policy => setRoomCreationPolicy(policy),
    setHostingMode: async mode => {
      if (query.get("fails") === "hosting") throw new Error("hosting_mode_unavailable");
      setHostingMode(mode);
    },
    deleteRoom: async (roomId, deleteData) => {
      actionFails("room-delete");
      setRemovedRooms(previous => new Set(previous).add(roomId));
      setSelected(previous => previous === roomId ? "" : previous);
      if (deleteData && query.get("fails") === "room-data-removal") throw new Error("room_data_removal_unconfirmed");
    },
    deleteMessage: async (roomId, seq, messageId) => {
      if (roomId === "friday" && seq === fileSampleSeq && fileSample) {
        if (!channel.messagesByRoom[roomId]?.some(message => message.seq === seq && message.id === messageId)) throw new Error("message_unavailable");
        setFileSample(false);
        return;
      }
      await sample.channel.deleteMessage(roomId, seq, messageId);
    },
    purgeRoomHistory: async roomId => {
      if (roomId === "friday") setFileSample(false);
      await sample.channel.purgeRoomHistory(roomId);
    },
    createRoom: async settings => {
      const id = `sample-room-${crypto.randomUUID()}`;
      setCreatedRooms(previous => [...previous, { ...sample.channel.state!.channel.rooms[0], ...settings,
        serviceRelay: { enabled: settings.allowServiceRelay ?? true, available: false, required: [] },
        id, name: settings.name, picture: settings.picture ?? undefined, participantSessionIds: [sample.channel.sessionId!],
        delivery: { hostSessionId: sample.channel.sessionId!, bindingId: `sample-binding-${id}` } }]);
      return id;
    }, enterRoom: async () => sample.received(), revokeRoomAccess: async (roomId, userId) => {
      if (!privateMember || userId !== users[0].id) return sample.received();
      actionFails("leave");
      setRemovedRooms(previous => new Set(previous).add(roomId));
    },
    restoreDomainBackup: async () => { sample.received(); throw new Error("preview_storage_unavailable"); },
    restoreRoomBackup: async () => { sample.received(); throw new Error("preview_storage_unavailable"); },
    browserCapturePreparation: (roomId, target) => {
      const wait = shareWaits(roomId, target);
      return wait === "picker" || wait === "preparing" ? wait : undefined;
    },
    nativeCaptureRequest: (roomId, target) => shareWaits(roomId, target) === "confirm"
      ? { kind: "screen", publicationId: target.id, activationURL: "#sample-app" } : undefined,
    sourceSelectionCommitting: (roomId, target) => shareWaits(roomId, target) === "committing",
  } satisfies Partial<ChannelController> as unknown as ChannelController;
  const optionsLabel = { text: zh ? "预览选项" : "Preview options" };
  const previewOptions = <>
    <span ref={optionsTrigger}><Btn icon="sliders" title={optionsLabel} cap={optionsLabel}
      quiet size="dense" expanded={optionsOpen} controls={optionsId} popoverTarget={optionsId} /></span>
    <div ref={optionsPanelRef} id={optionsId} popover="auto" role="dialog" aria-label={zh ? "预览选项" : "Preview options"}
          className="lr-anchored-card c3-room-preview-options" onToggle={event => {
            if (event.target === event.currentTarget) setOptionsOpen(event.newState === "open");
          }}>
          <header><h2>{zh ? "预览选项" : "Preview options"}</h2><Btn icon="x" title="common.close" textTooltip quiet size="compact"
            onClick={() => optionsPanel.current?.hidePopover()} /></header>
          <p>{zh ? "画面为本地合成样本，没有实际网络连接。" : "Pictures are local synthetic samples, without network connections."}</p>
          <fieldset><legend>{zh ? "界面入口" : "Interface entry"}</legend><div className="c3-room-preview-tools">
            <Btn icon="sidebar" quiet size="compact" cap={{ text: zh ? "首次使用提示" : "First-use suggestion" }}
              title={{ text: zh ? "首次使用提示" : "First-use suggestion" }} onClick={() => { optionsPanel.current?.hidePopover(); setRoomCount(0); setCreatedRooms([]); setCount(0); setStartedScreens([]); setSelected(""); setLayout(DEFAULT_ROOM_LAYOUT); }} />
            {rooms.some(room => room.id === "studio") && <Btn icon="link" quiet size="compact" cap={{ text: zh ? "模拟邀请到创作小屋" : "Preview studio invitation" }}
              title={{ text: zh ? "模拟邀请到创作小屋" : "Preview studio invitation" }} onClick={() => { optionsPanel.current?.hidePopover(); setSelected("studio"); }} />}
          </div></fieldset>
          <fieldset><legend>{zh ? "窗口外观" : "Window chrome"}</legend><div className="c3-room-preview-tools">
            {([["none", "浏览器", "Browser"], ["integrated", "Windows 整合标题栏", "Windows integrated"]] as const).map(([mode, chinese, english]) =>
              <Chip key={mode} title={zh ? chinese : english} selected={nativeWindow === mode} onClick={() => setNativeWindow(mode)}>{zh ? chinese : english}</Chip>)}
          </div></fieldset>
          <fieldset><legend>{zh ? "画面数量" : "Screens"}</legend><div className="c3-room-preview-tools">
            {screenCounts.map(value => <Chip key={value} title={zh ? `${value} 个画面` : `${value} screen${value === 1 ? "" : "s"}`} selected={count === value}
              onClick={() => { setCount(value); setStartedScreens([]); setStopped(new Set()); setUnwatched(new Set()); }}>{value}</Chip>)}
          </div></fieldset>
          <fieldset><legend>{zh ? "观看的画面" : "Watched screen"}</legend><div className="c3-room-preview-tools">
            {pictureSamples.map(([mode, chinese, english]) => <Chip key={mode} title={zh ? chinese : english} selected={picture === mode}
              onClick={() => {
                setPicture(mode); setSelected("friday"); setRoomCount(Math.max(1, roomCount)); setHostOffline(false);
                setRemovedRooms(previous => { const next = new Set(previous); next.delete("friday"); return next; });
                const offered = offeredPictureSamples(mode);
                setCount(1 + offered.size); setStartedScreens([]); setStopped(new Set()); setUnwatched(offered);
              }}>{zh ? chinese : english}</Chip>)}
            {hasSamplePeer && <label>{zh ? "直接相连的端点" : "Immediate peer"} <select className="lr-select" value={picturePeer} onChange={event => setPicturePeer(event.target.value)}>
              <option value="sharer">{zh ? "分享者" : "Sharer"}</option>
              <option value="friend">{zh ? "转发的朋友" : "Forwarding friend"}</option>
              <option value="site">{zh ? "服务器" : "Server"}</option>
            </select></label>}
          </div></fieldset>
          <fieldset><legend>{zh ? "同步观看" : "Watch together"}</legend><div className="c3-room-preview-tools">
            {watchSamples.map(([mode, chinese, english]) => <Chip key={mode}
              title={zh ? chinese : english}
              selected={watchMode === mode} onClick={() => {
                setWatchMode(mode); setWatchActivity(sampleWatch(mode));
                if (mode === "native-owner-thumbnail") {
                  setCount(1); setStartedScreens([]); setStopped(new Set()); setUnwatched(new Set());
                }
              }}>{zh ? chinese : english}</Chip>)}
          </div></fieldset>
          <div className="c3-room-preview-tools">
            <Chip title={zh ? "横竖混合" : "Mixed orientation"} selected={mixed} onClick={() => {
              const next = !mixed; setMixed(next);
              canvases.current.forEach((canvas, index) => { canvas.width = next && index % 2 === 0 ? 540 : 960; canvas.height = next && index % 2 === 0 ? 960 : 540; });
            }}>{zh ? "横竖混合" : "Mixed orientation"}</Chip>
            <Chip title={zh ? "长名字" : "Long names"} selected={longNames} onClick={() => setLongNames(!longNames)}>{zh ? "长名字" : "Long names"}</Chip>
            <Chip title={zh ? "没有房间" : "No rooms"} selected={!rooms.length} onClick={() => { setRoomCount(rooms.length ? 0 : 2); setSelected(rooms.length ? "" : "friday"); setCreatedRooms([]); setCount(0); setStartedScreens([]); }}>{zh ? "没有房间" : "No rooms"}</Chip>
            <Chip title={zh ? "托管端离线" : "Host offline"} selected={hostOffline} onClick={() => setHostOffline(!hostOffline)}>{zh ? "托管端离线" : "Host offline"}</Chip>
            <Chip title={zh ? "空聊天" : "Empty chat"} selected={emptyChat} onClick={() => setEmptyChat(!emptyChat)}>{zh ? "空聊天" : "Empty chat"}</Chip>
            <Chip title={zh ? "附件样本" : "File sample"} selected={fileSample} onClick={() => setFileSample(!fileSample)}>{zh ? "附件样本" : "File sample"}</Chip>
            <Chip title={zh ? "观看者样本" : "Viewer sample"} selected={audienceSample} onClick={() => setAudienceSample(!audienceSample)}>{zh ? "观看者样本" : "Viewer sample"}</Chip>
          </div>
          <fieldset><legend>{zh ? "合成语音电平（不采集设备）" : "Synthetic voice level (no device capture)"}</legend><div className="c3-room-preview-tools">
            {([undefined, .05, .2] as const).map((level, index) => <Chip key={index}
              title={zh ? ["无采样", "低电平", "高电平"][index] : ["No sample", "Low level", "High level"][index]}
              selected={sample.voiceLevel === level} onClick={() => sample.setVoiceLevel(level)}>
              {zh ? ["无采样", "低", "高"][index] : ["No sample", "Low", "High"][index]}
            </Chip>)}
          </div></fieldset>
          <a className="lr-btn is-compact is-quiet" href="/__tooltip-preview#channel-guide-preview"><Glyph name="book" size={18} />{zh ? "返回控件目录" : "Back to UI catalogue"}</a>
    </div>
  </>;
  return <div className="c3-room-preview">
    <ChannelRoomPage channel={channel} layout={layout} onLayoutChange={setLayout} selected={selected} onSelect={setSelected}
      appControl={<AppConnectionButton discovery={appHandshakeFailed ? previewAppHandshake : appApproval ? previewAppApproval : previewAppDiscovery}
        connected={channel.appConnected} onConnected={appHandshakeFailed ? rejectPreviewAppConnection : undefined} wakeURL={null} />} />
    {nativeWindow === "integrated" && <div className="c3-preview-win-caption" aria-hidden="true"><span>—</span><span>□</span><span>×</span></div>}
    <div className="c3-room-preview-corner">{previewOptions}</div>
    <span className="visually-hidden" role="status">{sample.notice}</span>
  </div>;
}
