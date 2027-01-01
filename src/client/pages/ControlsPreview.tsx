import { useMemo, useState } from "react";
import { BackButton, Btn, Chip, NameTag, Pill, SwitchItem } from "../components/living/primitives";
import { CaptureSourcePicker } from "../components/living/CaptureSourcePicker";
import type { NativeSourceList } from "../components/living/NativeSourceList";
import { StageTv } from "../components/living/Stage";
import { AudioExclusionSelect } from "../components/living/AudioExclusionSelect";
import type { NativeCaptureTarget } from "../native/wire";
import { BrandMark } from "../components/living/BrandMark";
import { SharingSettings, type SharingSection } from "../components/living/SharingSettings";
import { ShareMicrophoneSettings } from "../components/living/ShareMicrophoneSettings";
import { HostRemoteControl } from "../components/living/HostRemoteControl";
import { useRemoteDecisions } from "./room-workspace/use-remote-decisions";
import type { ChannelRemoteControlState } from "../channel/app-link";
import type { RemoteControlMode } from "../remote-control/protocol";
import { SiteStartControls } from "../components/living/LauncherForm";
import { SiteManagement } from "../components/living/SiteManagement";
import { BookmarkPreview } from "./BookmarkPreview";
import type { AppMode } from "../lib/app-launch";
import { AppReleaseNotice } from "../components/living/AppReleaseNotice";
import previewRelease from "./preview-release.json";
import { AudioBitrateControl, PicturePreferenceControl, PictureSettingsSummary, QualityPresets, QualitySummary, ResolutionControl, VideoRateControls, VideoCodecControl } from "../components/living/QualityPresets";
import { QUALITY_PROFILES, matchingQualityProfileId, type QualityProfile } from "../media/quality";
import { POSTER, SOURCES, previewCameras, previewSource } from "./preview-sources";
import { Glyph } from "../ui/icons";
import { useCopy } from "../ui/copy";
import { ObsSteps } from "../channel/components/ChannelExternalInput";
import { PeoplePreview } from "./PeoplePreview";
import { ChannelConnectionsPreview } from "./ChannelConnectionsPreview";
import { RemoteControlsPreview } from "./RemoteControlsPreview";
import "./controls-preview.css";

export function ControlsPreview() {
  const { t, lang } = useCopy();
  const en = lang === "en";
  const sourceDemo = new URLSearchParams(window.location.search).get("source");
  const displayPreview = sourceDemo === "display";
  const [sound, setSound] = useState(true);
  const [copiedNotice, setCopiedNotice] = useState(true);
  const [copyFailure, setCopyFailure] = useState(true);
  const [operationNotice, setOperationNotice] = useState(true);
  const [commentaryInput, setCommentaryInput] = useState({ deviceId: "", volume: 1, voiceProcessing: true });
  const [excludedAudio, setExcludedAudio] = useState<NativeCaptureTarget | undefined>(SOURCES.sources[2]);
  const [sharingSettings, setSharingSettings] = useState(false);
  const [sharingTab, setSharingTab] = useState<SharingSection>("picture");
  const [remoteMode, setRemoteMode] = useState<RemoteControlMode>("off");
  const previewRemoteControls = useMemo(() => new Map<string, ChannelRemoteControlState>(), []);
  const previewPending = useMemo(() => new Set<string>(), []);
  const remoteDecisions = useRemoteDecisions({
    remoteControls: previewRemoteControls,
    pending: previewPending,
    inputDecide: async () => {},
  });
  const [quality, setQuality] = useState<QualityProfile>(QUALITY_PROFILES["1080p30"]);
  const [launchMode, setLaunchMode] = useState<AppMode>("link");
  const [majorUpdate, setMajorUpdate] = useState(false);
  const [releaseHeadline, setReleaseHeadline] = useState(false);
  const [releaseNotes, setReleaseNotes] = useState(true);
  const releaseVersion = majorUpdate ? "v3.0.0" : previewRelease.tag_name;
  const releaseURL = `https://github.com/TNTcraftHIM/Piik/releases/tag/${releaseVersion}`;
  const [launchSites, setLaunchSites] = useState(["https://demo.piik.tv"]);
  const [launchLan, setLaunchLan] = useState("192.0.2.10");
  const [paused, setPaused] = useState(false);
  const [name, setName] = useState("Piik friend");
  const [invalid, setInvalid] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(displayPreview || sourceDemo === "android");
  const [sourceRevision, setSourceRevision] = useState(0);
  const [systemSourcePicker, setSystemSourcePicker] = useState(sourceDemo === "android");
  const [browserCaptureSupported, setBrowserCaptureSupported] = useState(true);
  const [nativePermissionPreview, setNativePermissionPreview] = useState(false);
  const sourceTargets: NativeCaptureTarget[] = systemSourcePicker
    ? [{ kind: "picker", sourceId: "1", title: "System chooser" }] : SOURCES.sources;
  const [sourceState, setSourceState] = useState<NativeSourceList["kind"] | "empty">("ready");
  const [captureBorderAvailable, setCaptureBorderAvailable] = useState(true);
  const [captureOptions, setCaptureOptions] = useState<{ audio: boolean; showCaptureBorder: boolean; showCursor?: boolean }>(
    { audio: true, showCaptureBorder: false });
  const [feedback, setFeedback] = useState("");
  const notify = () => setFeedback(en ? "Got it. This is a preview." : "收到，只在预览里演示。" );
  const shareSettings = {
    presets: <QualityPresets selected={matchingQualityProfileId(quality)}
      onSelect={id => setQuality(current => ({ ...QUALITY_PROFILES[id], maxAudioBitrate: current.maxAudioBitrate }))} />,
    pictureSummary: <PictureSettingsSummary value={quality} />,
    picture: <><ResolutionControl value={quality.resolution} disabled={false}
      onChange={resolution => setQuality(current => ({ ...current, resolution }))} />
      <VideoRateControls value={quality} disabled={false}
        onChange={change => setQuality(current => ({ ...current, ...change }))} />
      <PicturePreferenceControl value={quality.degradationPreference} disabled={false}
        onChange={degradationPreference => setQuality(current => ({ ...current, degradationPreference }))} />
      <VideoCodecControl value="auto" disabled onChange={() => {}} />
    </>,
    audioQualitySummary: <span className="lr-sharing-picture-summary">{(quality.maxAudioBitrate ?? QUALITY_PROFILES["1080p30"].maxAudioBitrate) / 1000} kbps</span>,
    audioQuality: <AudioBitrateControl value={quality.maxAudioBitrate ?? QUALITY_PROFILES["1080p30"].maxAudioBitrate}
      disabled={false} onChange={maxAudioBitrate => setQuality(current => ({ ...current, maxAudioBitrate }))} />,
  };
  return <>
    <div className="cp-grid" id="control-preview">
      <a className="lr-btn" href="/__tooltip-preview?launcher-design">{en ? "3.0 launcher design" : "3.0 启动页设计原型"}</a>
      <section id="button-preview" className="cp-card">
        <header><span className="cp-number">01</span><h2>{en ? "Buttons, with a little give" : "按钮，按下去有回应。"}</h2></header>
        <p>{en ? "Hover, press, or use Tab and Enter. The disabled one keeps its explanation." : "悬停、按下，或用 Tab 和回车试试。禁用时也能查看原因。"}</p>
        <div className="cp-tools">
          <BackButton onClick={notify} />
          <Btn icon="cast" tone="primary" title="host.start" cap="host.start" onClick={notify} />
          <Btn icon="stop" tone="danger" title="host.stop" cap="host.stop" onClick={notify} />
          <Btn icon="pause" title="host.pause" cap="host.pause" pressed={paused} onClick={() => setPaused(!paused)} />
          <Btn icon="bars" tone="on" title="host.details" cap="host.details" textTooltip pressed onClick={notify} />
          <Btn icon="refresh" title="channel.siteEntry.reconnect" cap="channel.siteEntry.reconnect" hintText="connection.status.reconnecting" disabled />
          <Btn icon="cast" title="host.start" cap="host.start" busy disabled />
        </div>
        <div className="cp-tools">
          <Btn icon="switchSource" title="host.switchSource" textTooltip onClick={notify} />
          <Btn icon="link" title="invite.room.copyInvitation" textTooltip onClick={notify} />
          <Btn icon="linkOff" title="client.launch.tunnel.retire" textTooltip onClick={notify} />
          <Btn icon="network" title="host.topology" textTooltip onClick={notify} />
          <Btn icon="settings" title="host.advanced" textTooltip onClick={notify} />
        </div>
        <p>{en ? "The same button family has regular, compact and dense sizes. Quiet actions keep a usable target without a visible frame."
          : "同一按钮族提供常规、紧凑和小尺寸；弱化操作保留点击范围，不强调边框。"}</p>
        <div className="cp-tools">
          {([undefined, "compact", "dense"] as const).map((size, index) => <figure className="cp-control-sample" key={size ?? "regular"}>
            <Btn icon="link" title="invite.room.copyInvitation" textTooltip size={size} onClick={notify} />
            <figcaption>{en ? ["Regular", "Compact", "Dense"][index] : ["常规", "紧凑", "小尺寸"][index]}</figcaption>
          </figure>)}
          <figure className="cp-control-sample">
            <Btn icon="help" title="help.title" textTooltip size="compact" quiet onClick={notify} />
            <figcaption>{en ? "Quiet" : "弱化"}</figcaption>
          </figure>
        </div>
        <div className="cp-tools cp-surface-samples">
          <figure className="cp-control-sample cp-surface-frame">
            <Btn icon="help" title="help.title" textTooltip size="compact" className="is-tonal" onClick={notify} />
            <figcaption>{en ? "Channel and personal controls" : "频道与个人控件"}</figcaption>
          </figure>
          <figure className="cp-control-sample cp-surface-room">
            <figcaption>{en ? "Room" : "房间"}</figcaption>
          </figure>
          <figure className="cp-control-sample cp-surface-aside">
            <figcaption>{en ? "Room aside" : "房间侧栏"}</figcaption>
          </figure>
        </div>
      </section>
      <section id="sharing-preview" className="cp-card cp-sharing-preview">
        <header><h2>{t("host.advanced")}</h2></header>
        <div className="cp-tools">
          <Btn icon="settings" cap="host.advanced" title="host.advanced"
            textTooltip tone={sharingSettings ? "on" : undefined}
            expanded={sharingSettings} controls="preview-sharing-settings" onClick={() => setSharingSettings(value => !value)} />
          <Btn icon="mouse" title="remote.title" cap="remote.title" popoverTarget="preview-remote-panel" />
          <HostRemoteControl id="preview-remote-panel" mode={remoteMode} platform="windows" requests={[]}
            decisions={remoteDecisions.forPublication("preview")} onPolicy={async mode => setRemoteMode(mode)} />
        </div>
        {sharingSettings && <SharingSettings id="preview-sharing-settings" tab={{ selected: sharingTab, onSelect: setSharingTab }}
          {...shareSettings}
          audio={<>
          <div className="lr-door-group lr-source-audio-settings">
            <SwitchItem checked={sound} onChange={setSound} label={t("host.sourcePicker.shareComputerSound")} />
            <AudioExclusionSelect sources={SOURCES.sources} value={excludedAudio} onChange={setExcludedAudio} onRefresh={() => {}} disabled={!sound || paused} />
          </div>
          <ShareMicrophoneSettings available enabled
            {...commentaryInput} loadDevices={async () => [{ id: "headset", label: "USB Headset" }, { id: "desk", label: "Desk Microphone" }]}
            onVolume={volume => setCommentaryInput(current => ({ ...current, volume }))}
            onDevice={deviceId => setCommentaryInput(current => ({ ...current, deviceId }))}
            onVoiceProcessing={voiceProcessing => setCommentaryInput(current => ({ ...current, voiceProcessing }))} />
          </>}
        />}
      </section>
      <section id="option-preview" className="cp-card">
        <header><span className="cp-number">02</span><h2>{en ? "Pick, toggle, adjust" : "选一个，再拨一下。"}</h2></header>
        <div className="cp-tools">
          <SwitchItem checked={sound} onChange={setSound} label={t("host.sourcePicker.shareComputerSound")} />
          <SwitchItem checked disabled onChange={notify} label={t("remote.simultaneous")} note={t("remote.simultaneousHelp")} />
        </div>
        <p>{en ? "The website's architecture picker uses the same sliding style with native radio buttons. Arrow keys change the choice."
          : "官网的架构选择也复用滑动样式，使用原生单选项；聚焦后可用方向键切换。"}</p>
        <fieldset className="lr-toggle">
          <legend className="visually-hidden">{en ? "Download architecture" : "下载架构"}</legend>
          <label><input type="radio" name="preview-architecture" value="amd64" defaultChecked /><span>x64</span></label>
          <label><input type="radio" name="preview-architecture" value="arm64" /><span>ARM64</span></label>
        </fieldset>
      </section>
      <section id="input-preview" className="cp-card">
        <header><span className="cp-number">03</span><h2>{en ? "Names and passwords" : "名字与密码"}</h2></header>
        <div className="cp-tools"><NameTag name={name || "Piik friend"} identity="preview-name" />
          <label className="lr-input"><Glyph name="pencil" size={17} /><input value={name} aria-label={t("channel.profileEditor.nickname")}
            autoComplete="off" onChange={event => setName(event.target.value)} /></label>
        </div>
        <div className="cp-tools">
          <label className="lr-input"><Glyph name="key" size={17} /><input type="password"
            placeholder={t("room.entry.password")} aria-label={t("room.entry.password")} aria-invalid={invalid} aria-describedby={invalid ? "preview-input-error" : undefined} autoComplete="off" />
          </label>
          <SwitchItem checked={invalid} onChange={setInvalid} label={en ? "Show error" : "看看错误态"} />
        </div>
        {invalid ? <p id="preview-input-error" className="cp-input-error" role="alert">{en ? "That password did not match. Try again." : "密码没对上，再试一次。"}</p> : null}
      </section>
      <section id="feedback-preview" className="cp-card">
        <header><span className="cp-number">04</span><h2>{en ? "Clear feedback" : "每种反馈，都说清楚。"}</h2></header>
        <div className="cp-tools">{copiedNotice && <Pill icon="check" tone="live" label={t("common.copied")} onDismiss={() => setCopiedNotice(false)} />}
          <Pill icon="alert" label={t("playback.bufferUnsupported")} />
          {copyFailure && <Pill icon="alert" tone="bad" label={t("common.copyFailed")} onDismiss={() => setCopyFailure(false)} />}</div>
        <div className="cp-tools">{operationNotice
          ? <Pill icon="check" tone="live" label={t("common.saved")} onDismiss={() => setOperationNotice(false)} />
          : <button type="button" className="lr-btn is-compact" onClick={() => setOperationNotice(true)}>{en ? "Show operation result" : "显示操作结果"}</button>}</div>
        <p className="cp-feedback" aria-live="polite">{feedback || (en ? "Button feedback appears here." : "点一下上面的按钮，回应会出现在这里。")}</p>
      </section>
    </div>
    <PeoplePreview />
    <ChannelConnectionsPreview />
    <section id="source-preview" className="cp-section">
      <header className="cp-section-head"><span className="cp-number">06</span><div><h2>{en ? "Choose a picture" : "挑一块画面。"}</h2>
        <p>{en ? "The actual source selector, with sample windows and cameras. Selection only updates this preview." : "正式的画面选择器，放入了示例窗口和摄像头；选择只影响这张预览。"}</p></div></header>
      <div className="cp-tools">{(["ready", "loading", "unavailable", "unsupported", "failed", "empty"] as const).map((value, index) => <Chip key={value}
        title={value} selected={sourceState === value} onClick={() => { setSourceState(value); setSourceOpen(true); }}>
        {en ? ["Available", "Loading", "App unavailable", "Capture unavailable", "Read failed", "Empty list"][index] : ["正常", "读取中", "App 未连接", "无法采集", "读取失败", "空列表"][index]}</Chip>)}
        <SwitchItem checked={captureBorderAvailable} onChange={setCaptureBorderAvailable}
          label={en ? "Windows border control" : "Windows 边框控制"} />
        <SwitchItem checked={systemSourcePicker} onChange={value => { setSystemSourcePicker(value); setSourceOpen(true); setSourceRevision(value => value + 1); }}
          label={t("host.sourcePicker.tab.picker")} />
        <SwitchItem checked={browserCaptureSupported} onChange={setBrowserCaptureSupported}
          label={en ? "Browser screen capture" : "浏览器录屏"} />
        <a className="lr-btn" href="/__tooltip-preview?source=display#source-preview" onClick={() => {
          // The same URL does not remount the picker or reset its selected tab.
          setSourceState("ready"); setSourceOpen(true); setSourceRevision(value => value + 1);
        }}>
          <Glyph name="speakerOff" size={18} />{t("host.sourcePicker.excludeAudio")}
        </a>
      </div>
      <div className="cp-stage"><StageTv label={t("host.sourcePicker.title")}>
        <img className="cp-poster" src={POSTER} alt="" />
        {sourceOpen ? <CaptureSourcePicker key={sourceRevision} nativeSources={sourceState === "empty" ? { ...SOURCES, sources: [], captureBorderControl: captureBorderAvailable }
          : sourceState === "ready" ? systemSourcePicker
            ? { ...SOURCES, sources: sourceTargets, processAudio: false, processAudioExclusion: false, captureBorderControl: false, captureCursorControl: undefined }
            : { ...SOURCES, captureBorderControl: captureBorderAvailable }
          : { kind: sourceState }}
          systemPicker={systemSourcePicker}
          settings={source => <SharingSettings id="preview-source-settings" source={source} {...shareSettings} />}
          settingsSummary={<QualitySummary value={quality} />}
          soundCarrier={() => undefined}
          initialAudio={captureOptions.audio} initialShowCaptureBorder={captureOptions.showCaptureBorder} initialShowCursor={captureOptions.showCursor}
          onOptions={change => setCaptureOptions(current => ({ ...current, ...change }))}
          browserSupported={browserCaptureSupported}
          initialTab={displayPreview ? "display" : "window"}
          onBrowser={() => { setSourceOpen(false); notify(); }}
          onWatch={() => { setSourceOpen(false); notify(); }}
          onCamera={() => { setSourceOpen(false); notify(); }}
          external={sourceState === "ready" || sourceState === "loading" || sourceState === "empty" ? {
            steps: <ObsSteps />, status: t("host.sourcePicker.externalHint"), ready: true, onOpen() {}, onLeave() {},
            onStart: () => { setSourceOpen(false); notify(); },
          } : undefined}
          loadCameras={previewCameras}
          onNative={({ target }) => {
            setSourceOpen(false);
            setNativePermissionPreview(target.kind === "picker");
            if (target.kind !== "picker") notify();
          }}
          onPreview={previewSource} onRefresh={() => setSourceState("loading")} onCancel={() => setSourceOpen(false)} />
          : nativePermissionPreview ? <div className="cp-stage-action">
            <Btn tone="primary" title="native.confirmInApp" cap="native.confirmInApp"
              onClick={() => { setNativePermissionPreview(false); notify(); }} />
            <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={() => setNativePermissionPreview(false)} />
          </div> : <div className="cp-stage-action"><Btn icon="cast" tone="primary" title="host.start" cap="host.start" onClick={() => setSourceOpen(true)} /></div>}
      </StageTv></div>
    </section>
    <section id="launcher-preview" className="cp-section">
      <header className="cp-section-head"><span className="cp-number">08</span><h2>{t("client.startup.launcher")}</h2></header>
      <div className="cp-tools">
        <button className="lr-btn" type="button" aria-pressed={majorUpdate} onClick={() => setMajorUpdate(value => !value)}>
          {en ? "Preview major update" : "预览跨大版本更新"}
        </button>
        <SwitchItem checked={launchSites.length > 1} label={en ? "Multiple approved addresses" : "多个已授权网址"}
          onChange={many => { setLaunchSites(many ? ["https://demo.piik.tv", "https://friends.example.org", "https://screen-sharing-with-friends.preview.example.org:8443", "https://movie-night.example.net", "https://192.0.2.10:8787", "https://weekend-games.example.org"] : ["https://demo.piik.tv"]); }} />
        <SwitchItem checked={launchSites.length === 0} label={en ? "No approved addresses" : "尚未授权网址"}
          onChange={empty => { setLaunchSites(empty ? [] : ["https://demo.piik.tv"]); }} />
        <SwitchItem checked={releaseHeadline} label={en ? "Sample release headline" : "示例版本主题"} onChange={setReleaseHeadline} />
        <SwitchItem checked={releaseNotes} label={en ? "Release notes" : "更新内容"} onChange={setReleaseNotes} />
      </div>
      <div className="lr-client-launch">
        <div className="cp-card"><SiteManagement bookmarks={[]} sites={launchSites} startup="" ownedSites={[]} busy={false}
          onSave={async () => notify()} onRemove={async () => notify()} onOpen={notify}
          onApprove={async site => setLaunchSites(sites => [...sites, site])}
          onRevoke={async site => { setLaunchSites(sites => sites.filter(value => value !== site)); }} /></div>
        <form className="lr-client-launch-panel" onSubmit={event => event.preventDefault()}>
          <SiteStartControls mode={launchMode} onModeChange={setLaunchMode}
          lan={{ selected: launchLan, onChange: setLaunchLan, addresses: [
            { address: "192.0.2.10", name: "Wi-Fi" },
            { address: "192.0.2.20", name: "vEthernet (Example Virtual Network Adapter with a Long Name)" },
          ] }}
          />
          <AppReleaseNotice update={{ kind: majorUpdate ? "major-update" : "update-available",
            version: releaseVersion, revision: null,
            body: releaseNotes ? previewRelease.body : undefined,
            headline: releaseHeadline ? {
              en: { title: "Piik, now in your pocket.", description: "Piik App supports Android screen sharing, with touch controls for a friend's computer." },
              "zh-CN": { title: "手机，也能开播。", description: "Piik App 支持 Android 屏幕分享，也能用手机控制朋友的电脑。" },
            } : undefined,
            url: `https://github.com/TNTcraftHIM/Piik/releases/download/${releaseVersion}/piik-app-windows-amd64.zip`,
            releaseURL }} />
        </form>
      </div>
    </section>
    <BookmarkPreview />
    <RemoteControlsPreview />
    <section id="brand-preview" className="cp-section">
      <header className="cp-section-head"><span className="cp-number">09</span><h2>{en ? "Brand motion" : "Mascot 动画"}</h2></header>
      <div className="cp-tools">
        {(["static", "once", "loop"] as const).map(motion => <figure className="cp-control-sample" key={motion}>
          <BrandMark size={88} motion={motion} />
          <figcaption>{motion === "static" ? en ? "Static" : "静态"
            : motion === "once" ? en ? "Hover to replay" : "悬停重播" : en ? "Loop" : "循环"}</figcaption>
        </figure>)}
      </div>
    </section>
  </>;
}
