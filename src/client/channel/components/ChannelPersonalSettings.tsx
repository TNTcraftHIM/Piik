import { elementVisible } from "../../ui/element-visible";
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppearanceSettings } from "../../components/living/AppearanceSettings";
import { launcherReturn } from "../../native/activation";
import { clientLaunchURL } from "../../lib/app-launch";
import { ChannelHostMediaCleanup } from "./ChannelHostMediaCleanup";
import { Btn, SegmentedChoice } from "../../components/living/primitives";
import { PlaybackSettings } from "../../components/living/PlaybackSettings";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { currentThemePreference, subscribeTheme } from "../../ui/theme";
import { joinItems, useCopy } from "../../ui/copy";
import { Glyph, type GlyphName } from "../../ui/icons";
import { localeMeta } from "../../locales/meta";
import { GuideLink } from "../../components/GuideLink";
import { useSurfaceDocument } from "../../ui/panel-window";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { ChannelConfirmDialog, ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { ChannelFeedbackSounds } from "./ChannelFeedbackSounds";
import { PlaybackDeviceSelect, usePlaybackDeviceName } from "./PlaybackDeviceSelect";
import { ChannelVoiceSettingsForm } from "./ChannelVoiceSettings";
import { ChannelForwardingSettingsForm } from "./ChannelForwardingSettings";
import "./channel-personal-settings.css";

export type PersonalSettingsSection = "interface" | "audio" | "playback" | "storage";
/** Without a section the settings open on their list; a section opens its page, and Back still leads to the list. */
export type PersonalSettingsEntry = { section?: PersonalSettingsSection; microphone?: boolean; trigger: HTMLButtonElement };

/**
 * One presentation of the existing setting owners; opening it starts no activity. Its first page lists the parts by
 * name and current state, and each row slides to its part's page, which keeps its state once visited.
 */
export function ChannelPersonalSettings({ channel, layout, onLayout, shortcuts, entry, onClose }: {
  channel: ChannelController; layout: RoomLayout; onLayout(value: RoomLayout): void;
  shortcuts: ReturnType<typeof useVoiceShortcuts>; entry: PersonalSettingsEntry; onClose(): void;
}) {
  const { lang, t } = useCopy();
  const id = useId();
  const [section, setSection] = useState<PersonalSettingsSection | null>(entry.section ?? null);
  const [visited, setVisited] = useState(() => new Set<PersonalSettingsSection>(entry.section ? [entry.section] : []));
  const microphone = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const left = useRef<PersonalSettingsSection | null>(null);
  const owner = useSurfaceDocument();
  const theme = useSyncExternalStore(subscribeTheme, currentThemePreference) ?? "system";
  const playbackDevice = usePlaybackDeviceName();
  useLayoutEffect(() => {
    setSection(entry.section ?? null);
    if (entry.section) setVisited(previous => previous.has(entry.section!) ? previous : new Set(previous).add(entry.section!));
    if (!entry.microphone) return;
    const frame = owner?.defaultView?.requestAnimationFrame(() => {
      const heading = microphone.current?.querySelector("h3");
      heading?.setAttribute("tabindex", "-1");
      heading?.scrollIntoView({ block: "start" });
      heading?.focus({ preventScroll: true });
    });
    return () => { if (frame !== undefined) owner?.defaultView?.cancelAnimationFrame(frame); };
  }, [entry, owner]);
  // Back returns to the row it left from.
  useLayoutEffect(() => {
    if (section || !left.current) return;
    pages.current?.querySelector<HTMLButtonElement>(`[data-section="${left.current}"]`)?.focus();
    left.current = null;
  }, [section]);
  const close = () => {
    onClose();
    owner?.defaultView?.requestAnimationFrame(() => {
      const trigger = entry.trigger.isConnected ? entry.trigger : entry.trigger.ownerDocument.getElementById(entry.trigger.id);
      const returnToInvoker = owner.defaultView?.piikNativeWindow !== "integrated" || trigger?.ownerDocument === owner;
      const target = returnToInvoker && elementVisible(trigger, { visibilityProperty: true }) && !trigger.closest("[inert]")
        ? trigger : owner.querySelector<HTMLButtonElement>(".lr-header-more button");
      target?.ownerDocument.defaultView?.focus();
      target?.focus({ preventScroll: true });
    });
  };
  const select = (next: PersonalSettingsSection | null) => {
    shortcuts.setRecording(null);
    if (next) setVisited(previous => previous.has(next) ? previous : new Set(previous).add(next));
    else left.current = section;
    setSection(next);
  };
  const [confirmReturn, setConfirmReturn] = useState(false);
  const returnHome = launcherReturn("settings");
  const appSettingsURL = !returnHome && !owner?.defaultView?.piikNativeWindow && channel.appConnected && channel.appPort !== undefined
    ? clientLaunchURL(`http://127.0.0.1:${channel.appPort}/app?settings=1`, { lang, theme: currentThemePreference() }) : undefined;
  const themeLabel = { light: t("theme.light.short"), dark: t("theme.dark.short"), system: t("theme.system.short") }[theme];
  const parts: { value: PersonalSettingsSection; label: string; icon: GlyphName; summary?: string }[] = [
    { value: "interface", label: t("personal.interface"), icon: "layout", summary: joinItems(lang, [localeMeta[lang].name, themeLabel]) },
    { value: "audio", label: t("personal.audio"), icon: "headphones", summary: playbackDevice && t("personal.audioSummary", { device: playbackDevice }) },
    { value: "playback", label: t("personal.playback"), icon: "branch" },
    { value: "storage", label: t("personal.storage"), icon: "folder" },
  ];
  const activePart = section ? parts.find(part => part.value === section) : undefined;
  return <ChannelSettingsDialog title={t("personal.settings")}
    subpage={{
      pageKey: section,
      title: activePart?.label,
      onBack: () => select(null),
      render: active => {
        const page = (value: PersonalSettingsSection) => ({ "data-page": true, hidden: active !== value });
        return <div className="c3-settings-panels c3-personal-settings-panels">
          <div {...page("interface")}>
            {visited.has("interface") && <div className="c3-personal-setting-list">
              <AppearanceSettings />
              {returnHome && <section className="c3-setting-row">
                <h3>{t("client.appSettings")}</h3>
                <Btn icon="arrowLeft" quiet size="compact" title="client.bookmarks.returnLauncher" cap="client.bookmarks.returnLauncher"
                  hasPopup="dialog" onClick={() => setConfirmReturn(true)} />
              </section>}
              {appSettingsURL && <section className="c3-setting-row">
                <h3>{t("client.quit.action")}</h3>
                <a className="lr-btn is-compact is-quiet" href={appSettingsURL} target="_blank" rel="noopener noreferrer">
                  <Glyph name="sliders" size={16} /><span className="lr-cap">{t("client.appSettings")}</span>
                </a>
              </section>}
              <section className="c3-setting-row"><div><h3>{t("personal.layout")}</h3><p>{t("personal.layoutHint")}</p></div>
                <SegmentedChoice label={t("personal.layout")} value={layout} onChange={onLayout}
                  options={[{ value: "full", label: t("channel.interfaceControl.full"), icon: "sidebar" }, { value: "minimal", label: t("channel.interfaceControl.minimal"), icon: "tv" }]} />
              </section>
            </div>}
          </div>
          <div {...page("audio")}>
            {visited.has("audio") && <div className="c3-audio-settings">
              <section className="lr-audio-settings">
                <h3>{t("stats.group.playback")}</h3>
                <PlaybackDeviceSelect showRecoveryGuide={false} />
                <div className="c3-setting-row c3-setting-wide lr-audio-settings">
                  <AudioVolumeControl volume={channel.listeningVolume} onVolume={channel.setListeningVolume} label="voice.listeningVolume" />
                </div>
                <GuideLink topic="voiceAudio" />
              </section>
              <div ref={microphone} className="c3-audio-settings c3-personal-voice">
                <ChannelVoiceSettingsForm channel={channel} available={channel.connection === "connected"} active={section === "audio"} shortcuts={shortcuts} />
              </div>
              <ChannelFeedbackSounds channel={channel} active={section === "audio"} />
            </div>}
          </div>
          <div {...page("playback")}>
            {visited.has("playback") && <>
              <section>
                <PlaybackSettings buffering={{ target: channel.screenBufferTargetMs, status: channel.screenBufferStatus, onChange: channel.setScreenBufferTarget }} reconnect={null} />
              </section>
              {channel.self && <section>
                <ChannelForwardingSettingsForm channel={channel} />
              </section>}
            </>}
          </div>
          <div {...page("storage")}>
            {active === "storage" && <ChannelHostMediaCleanup channel={channel} />}
          </div>
        </div>;
      },
    }}
    className="c3-personal-settings" sheet dismissOnBackdrop onClose={close}>
      <div ref={pages} className="c3-settings-panels c3-personal-settings-panels">
        <ul className="c3-settings-page-list">
          {parts.map(part => <li key={part.value}>
            <button type="button" className="lr-disclosure-summary c3-settings-page-row" data-section={part.value}
              aria-labelledby={`${id}-${part.value}`} aria-describedby={part.summary ? `${id}-${part.value}-summary` : undefined}
              onClick={() => select(part.value)}>
              <span className="c3-settings-page-glyph"><Glyph name={part.icon} size={20} /></span>
              <span><strong id={`${id}-${part.value}`}>{part.label}</strong>
                {part.summary && <small id={`${id}-${part.value}-summary`}>{part.summary}</small>}</span>
              <Glyph name="chevron" size={16} />
            </button>
          </li>)}
        </ul>
      </div>
      {confirmReturn && returnHome && <ChannelConfirmDialog navigates icon="arrowLeft" title={t("client.bookmarks.returnLauncher")}
        label={t("client.bookmarks.returnLauncher")} question={t("client.bookmarks.switchHint")}
        onClose={() => setConfirmReturn(false)} onConfirm={returnHome} />}
    </ChannelSettingsDialog>;
}
