import { useState } from "react";
import { AppHeader, LedStrip } from "../components/living/Header";
import { Tooltip } from "../components/living/Tooltip";
import { ControlsPreview } from "./ControlsPreview";
import { WelcomeLine } from "../components/living/WelcomeLine";
import { locales } from "../locales";
import { HINT_KINDS, HintComic, isHintKind, type HintKind } from "../components/living/hints";
import { Comic, type ComicKind } from "../components/living/Comic";
import { COMIC_KINDS, getComicPresentation, type ComicTone, type ComicMotion } from "../components/living/comic-presentation";
import { useCopy, type CopyKey } from "../ui/copy";
import { replaySvgAnimations } from "../ui/animation";
import { MetricCells } from "../components/living/Metrics";
import { PREVIEW_METRICS } from "./preview-metrics";
import { usePreviewAnchor } from "./use-preview-anchor";
import { usePreviewReducedMotion } from "./use-preview-reduced-motion";
import { ChannelGuidePreview } from "./ChannelGuidePreview";
import { ChannelRoomPreview } from "./ChannelRoomPreview";
import { ChannelIntegrationPreview } from "./ChannelIntegrationPreview";
import { GlyphMotionPreview } from "./GlyphMotionPreview";
import { LauncherDesignPreview } from "./LauncherDesignPreview";
import "./tooltip-preview.css";

const EXAMPLES: { label: string; kind: HintKind | ComicKind; tone: ComicTone; motion: ComicMotion; text: CopyKey }[] = [
  { label: "说明 / Neutral", kind: "hint-route-p2p", tone: "off", motion: "demo", text: "host.advanced.route.peerOnly" },
  { label: "成功 / Success", kind: "hint-app-ready", tone: "live", motion: "still", text: "client.connect.ready" },
  { label: "受限 / Limited", kind: "bandwidth-limited", tone: "warn", motion: "still", text: "stats.quality.bandwidth" },
  { label: "App incompatible", kind: "warning", tone: "warn", motion: "still", text: "native.incompatible" },
  { label: "Encoder limited", kind: "encoder-limited", tone: "warn", motion: "still", text: "stats.quality.cpu" },
  { label: "Export failed", kind: "debug-export-failed", tone: "bad", motion: "still", text: "debug.exportFailed" },
  { label: "失败 / Failed", kind: "warning", tone: "bad", motion: "still", text: "common.copyFailed" },
  { label: "连接中 / Connecting", kind: "signal-connecting", tone: "busy", motion: "progress", text: "state.signal.connecting" },
  { label: "恢复中 / Recovering", kind: "recovering", tone: "warn", motion: "progress", text: "state.peer.reconnecting" },
];

const PREVIEW_CAPTIONS: Record<HintKind | ComicKind, { zh: string; en: string }> = {
  "hint-codec": { zh: "画面打包压缩格式", en: "How video gets packed" },
  "hint-debug-export": { zh: "打包下载诊断小报告", en: "Save a quick diagnostic report" },
  "hint-no-sources": { zh: "还没找到可分享的窗口", en: "No windows found to share yet" },
  "hint-route-p2p": { zh: "好友直连，不经服务器", en: "Direct between friends" },
  "hint-route-sfu": { zh: "经由服务器中转送达", en: "Relayed through server" },
  "hint-app-ready": { zh: "桌面 App 已就绪", en: "Piik App is ready" },
  "hint-client-site": { zh: "发个链接，打开浏览器就能进", en: "Send a link, join in any browser" },
  "connecting-p2p": { zh: "正在直连好友…", en: "Connecting directly…" },
  "connecting-sfu": { zh: "正在经服务器连线…", en: "Connecting via server…" },
  "signal-connecting": { zh: "正在敲门进频道…", en: "Connecting to channel…" },
  "signal-recovering": { zh: "断了一下，正在重连…", en: "Reconnecting to channel…" },
  "signal-offline": { zh: "频道小憩中，暂未连线", en: "Offline for now" },
  "signal-connected": { zh: "频道已连好", en: "Connected" },
  "signal-failed": { zh: "连不上频道了", en: "Couldn’t reach channel" },
  "media-ready": { zh: "画面来啦", en: "Picture is live" },
  "share-ended": { zh: "分享结束，收摊啦", en: "Share ended" },
  "page-refresh": { zh: "刷新一下页面", en: "Refresh the page" },
  "update-available": { zh: "有新版本可以升级啦", en: "New version ready" },
  "debug-export-failed": { zh: "报告没保存成功，再试一次", en: "Couldn’t save report" },
  "copy-failed": { zh: "没复制成功，再点一下", en: "Couldn’t copy — try again" },
  "source-failed": { zh: "这个画面暂时打不开", en: "Couldn’t open that screen" },
  "settings-failed": { zh: "设置没存上，再试一次", en: "Couldn’t save settings" },
  "host-paused": { zh: "房主去倒杯水，稍等一下", en: "Paused — back in a moment" },
  recovering: { zh: "信号晃了一下，正在接回来…", en: "Catching back up…" },
  "route-failed": { zh: "画面路没通，换条线试试", en: "Couldn’t connect picture" },
  "playback-failed": { zh: "画面卡住了，点一下重试", en: "Playback stalled — tap to retry" },
  "no-audio": { zh: "有画面，但没听到声音", en: "Picture is on, no sound" },
  "bandwidth-limited": { zh: "网速有点挤，自动省流中", en: "Tight network — adapting smoothly" },
  "encoder-limited": { zh: "电脑有点忙，自动降载中", en: "Busy device — easing quality" },
  warning: { zh: "这里有条小提醒", en: "Heads up" },
};

function PreviewCard({ kind, tone, motion, label, text }: {
  kind: ComicKind | HintKind; tone?: ComicTone; motion?: ComicMotion; label?: string; text?: string;
}) {
  const { lang } = useCopy();
  const defaults = getComicPresentation(kind);
  const sample = PREVIEW_CAPTIONS[kind];
  const caption = text ?? (lang === "en" ? sample.en : sample.zh);
  const replay = (card: HTMLElement) => {
    const scene = card.querySelector(".lr-tooltip-preview-art > svg");
    if (scene) replaySvgAnimations(scene);
  };
  return <section id={label ? undefined : kind} className="lr-tooltip-preview-card"
    onPointerEnter={(event) => { if (event.pointerType !== "touch") replay(event.currentTarget); }}
    onPointerDown={(event) => { if (event.pointerType === "touch") replay(event.currentTarget); }}
    onFocusCapture={(event) => replay(event.currentTarget)}>
    <header>
      <code>{label ?? kind}</code>
      <span className="lr-tooltip-preview-actions">
        <Tooltip toggleOnClick kind={kind} tone={tone} motion={motion} text={caption} place="below">
          <button type="button" aria-label={`Preview ${label ?? kind}`} className="lr-tooltip-preview-trigger">Aa</button>
        </Tooltip>
      </span>
    </header>
    <div className="lr-tooltip-preview-art">
      {isHintKind(kind) ? <HintComic kind={kind} size={200} tone={tone} motion={motion} />
        : <Comic kind={kind} size={200} theme="paper" tone={tone} motion={motion} />}
    </div>
    <small>{tone ?? defaults.tone} / {motion ?? defaults.motion}</small>
  </section>;
}

export function TooltipPreviewPage() {
  const query = new URLSearchParams(location.search);
  if (query.has("launcher-design")) return <LauncherDesignPreview />;
  if (query.has("glyph-motion")) return <GlyphMotionPreview />;
  if (query.has("channel-entry")) return <ChannelRoomPreview firstUse />;
  if (query.has("channel-integrations")) return <ChannelIntegrationPreview />;
  if (query.has("channel-room")) return <ChannelRoomPreview />;
  return <TooltipCatalogue />;
}

function TooltipCatalogue() {
  usePreviewAnchor();
  const { t, lang } = useCopy();
  const en = lang === "en";
  const splitShare = new URLSearchParams(location.search).get("share") === "split";
  const [reducedMotion, setReducedMotion] = useState(false);
  usePreviewReducedMotion(reducedMotion);
  return (
    <div className="lr-app" data-comic-reduced-motion={reducedMotion || undefined}>
      <AppHeader appControl={null} diagnosticControl={null} led={<LedStrip state="live" label={t("state.signal.connected")} comic="signal-connected" />} />
      <main className="lr-room lr-tooltip-preview">
        <header className="lr-tooltip-preview-head">
          <h1>{en ? "Piik UI catalogue" : "Piik UI 控件大全"}</h1>
          <p>{en ? "Actual components, sample data. Comics loop while displayed. Use the corner buttons to open the same tooltip on hover, focus or tap." : "正式组件，示例数据。漫画在展示期间循环；悬停、聚焦或点击角上的按钮，可查看实际提示。"}</p>
          <label><input type="checkbox" checked={reducedMotion} onChange={event => setReducedMotion(event.target.checked)} />
            {en ? "Reduced motion" : "减少动态效果"}</label>
        </header>
        <nav className="cp-nav" aria-label={en ? "Preview sections" : "预览目录"}>
          <a href="/__tooltip-preview?channel-integrations">{en ? "Bot & OBS proposals" : "Bot 与 OBS 设计稿"}</a>
          <a href="/__tooltip-preview?channel-entry">{en ? "First-use interface" : "首次进入界面"}</a>
          <a href="/__tooltip-preview?glyph-motion">{en ? "Icon stroke order" : "图标笔顺"}</a>
          <a href="#button-preview">{en ? "Buttons" : "按钮"}</a><a href="#option-preview">{en ? "Options" : "选择与开关"}</a>
          <a href="#sharing-preview">{t("host.advanced")}</a>
          <a href="#input-preview">{en ? "Inputs" : "输入"}</a><a href="#feedback-preview">{en ? "Feedback" : "反馈"}</a>
          <a href="#people-preview">{en ? "People" : "人物"}</a>
          <a href="#channel-connections-preview">{t("host.details")}</a>
          <a href="#source-preview">{en ? "Source picker" : "画面选择"}</a>
          <a href="#pawn-appearance-preview">{en ? "Participant states" : "人物状态"}</a>
          <a href="#comic-preview">{en ? "Tooltips & comics" : "提示与漫画"}</a>
          <a href="#launcher-preview">{en ? "App launcher" : "模式选择"}</a>
          <a href="/__tooltip-preview?channel-room">{en ? "Chat & reactions" : "聊天与互动"}</a>
          <a href="#remote-control-preview">{t("remote.inputTools")}</a>
          <a href="#remote-permission-preview">{en ? "Input access requests" : "权限申请"}</a>
          <a href="#brand-preview">{en ? "Brand motion" : "Mascot 动画"}</a>

          <a href="#admission-preview">{en ? "Room entry" : "房间准入"}</a>
          <a href="#metrics-preview">{en ? "Metrics" : "连接数据"}</a>
          <a href="#welcome-preview">{en ? "Opening lines" : "开场白"}</a>
          <a href="/__status-preview">{en ? "Loading and waiting" : "加载与等待"}</a>
          <a href="/__status-preview?channel-entry">{en ? "Channel connection" : "频道连接"}</a>
          <a href="/__tooltip-preview#channel-guide-preview">{en ? "3.0 rooms" : "3.0 房间"}</a>
          <a href="/__tooltip-preview?share=split#channel-guide-preview">{en ? "Split share control" : "分享组合按钮"}</a>
          <a href="/__tooltip-preview?channel-room">{en ? "3.0 sharing view" : "3.0 分享视图"}</a>
        </nav>
        <details className="cp-catalog-scope">
          <summary>{en ? "Shared controls and surfaces" : "控件与容器的复用范围"}</summary>
          <p>{en ? "These examples render production components with sample data. Page layouts combine them; a different caption or arrangement does not create a new control type."
            : "这里用示例数据渲染正式组件。业务页面组合这些组件；文案或排列不同，不代表另造一种控件。"}</p>
          <ul>
            <li><a href="#button-preview">{en ? "Buttons" : "按钮"}</a> · <code>Btn / button.css</code></li>
            <li><a href="#option-preview">{en ? "Choices and toggles" : "选择与开关"}</a> · <code>Chip / SwitchItem / segmented-control.css</code></li>
            <li><a href="#sharing-preview">{en ? "Numeric settings and inline tabs" : "数值设置与页内选项卡"}</a> · <code>QualityPresets / SharingSettings</code></li>
            <li><a href="/__tooltip-preview?channel-room">{en ? "Persistent and detachable tools" : "常驻与可独立的工具窗"}</a> · <code>FloatingPanel / usePanelWindow</code></li>
          </ul>
          <p>{en ? "Source selection stays inside the television. Browser capture permissions, native select menus and operating-system window frames are platform UI, verified in their actual environment. Website and documentation navigation retain their page-specific layouts."
            : "选源界面留在电视内。浏览器采集授权、原生下拉菜单和操作系统窗框属于平台界面，在实际环境验收；官网与文档导航保留各自的页面布局。"}</p>
        </details>
        <ChannelGuidePreview shareVariant={splitShare ? "split" : undefined} />
        <ControlsPreview />
        <MetricPreview />
        <WelcomeLine still={reducedMotion} />
        <details id="welcome-preview" className="lr-welcome-catalog" open>
          <summary>{locales[lang].playful.welcome.length} {en ? "opening lines" : "句开场白"}</summary>
          <p>{en ? "One random line per entry, with no automatic rotation. Each language has its own pool." : "每次进入随机一句，停留时不轮播。各语言独立维护词库。"}</p>
          <ol>{locales[lang].playful.welcome.map(({ text }) => <li key={text}><span>{text}</span></li>)}</ol>
        </details>
        <h2 id="comic-preview">语义规则 / Semantic grammar</h2>
        <p>{en ? "Open the tooltip to see the scene and its caption." : "打开提示，查看图示与文字说明。"}</p>
        <div className="lr-tooltip-preview-grid">
          {EXAMPLES.map((example) => <PreviewCard key={example.label} {...example} text={t(example.text)} />)}
        </div>
        <h2>操作说明 / Controls</h2>
        <div className="lr-tooltip-preview-grid">
          {HINT_KINDS.map((kind) => <PreviewCard key={kind} kind={kind} />)}
        </div>
        <h2>状态说明 / States</h2>
        <div className="lr-tooltip-preview-grid">
          {COMIC_KINDS.map((kind) => <PreviewCard key={kind} kind={kind} />)}
        </div>
      </main>
    </div>
  );
}

function MetricPreview() {
  const { t, lang } = useCopy();
  const en = lang === "en";
  const [reason, setReason] = useState("other");
  const [sendExpanded, setSendExpanded] = useState(true);
  const [receiveExpanded, setReceiveExpanded] = useState(true);
  const metrics = { ...PREVIEW_METRICS, qualityLimitationReason: reason };
  return <section id="metrics-preview" className="cp-section">
    <h2>{en ? "Connection metrics" : "连接数据"}</h2>
    <p>{en ? "Sample observations in the actual detail cells. Sender limits do not describe the receiver's playback."
      : "用正式详情控件展示示例观测。发送端的限制不代表观众的播放状态。"}</p>
    <label>{t("stats.qualityState")} <select value={reason} onChange={event => setReason(event.target.value)}>
      {(["none", "bandwidth", "cpu", "other", "unclassified"] as const).map(value => <option key={value} value={value}>
        {t(value === "none" ? "stats.quality.normal" : `stats.quality.${value}`)}
      </option>)}
    </select></label>
    <h3>{en ? "Sending" : "发送"}</h3>
    <MetricCells metrics={metrics} direction="send" expanded={sendExpanded} onToggle={setSendExpanded} />
    <h3>{en ? "Receiving" : "接收"}</h3>
    <MetricCells metrics={metrics} direction="receive" expanded={receiveExpanded} onToggle={setReceiveExpanded} />
  </section>;
}
