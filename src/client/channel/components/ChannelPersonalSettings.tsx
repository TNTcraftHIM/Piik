import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { LanguageControl } from "../../components/living/LanguageControl";
import { SegmentedChoice } from "../../components/living/primitives";
import { PlaybackSettings } from "../../components/living/PlaybackSettings";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { applyTheme, currentThemePreference, subscribeTheme } from "../../ui/theme";
import { useCopy } from "../../ui/copy";
import { diagnosisGuide, diagnosisGuideLabel } from "../../ui/diagnosis";
import { Glyph } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { ChannelSettingsDialog, ChannelSettingsTabs } from "./ChannelSettingsDialog";
import { ChannelFeedbackSounds } from "./ChannelFeedbackSounds";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import { ChannelVoiceSettingsForm } from "./ChannelVoiceSettings";
import { ChannelForwardingSettingsForm } from "./ChannelForwardingSettings";
import "./channel-personal-settings.css";
import "../../components/channel-diagnosis-help.css";

export type PersonalSettingsSection = "interface" | "audio" | "playback";
export type PersonalSettingsEntry = { section: PersonalSettingsSection; microphone?: boolean; trigger: HTMLButtonElement };

/** One presentation of the existing setting owners; opening it starts no activity. */
export function ChannelPersonalSettings({ channel, layout, onLayout, shortcuts, entry, onClose }: {
  channel: ChannelController; layout: RoomLayout; onLayout(value: RoomLayout): void;
  shortcuts: ReturnType<typeof useVoiceShortcuts>; entry: PersonalSettingsEntry; onClose(): void;
}) {
  const { lang, t } = useCopy();
  const id = useId();
  const [section, setSection] = useState<PersonalSettingsSection>(entry.section);
  const [visited, setVisited] = useState(() => new Set<PersonalSettingsSection>([entry.section]));
  const theme = useSyncExternalStore(subscribeTheme, currentThemePreference) ?? "system";
  const microphone = useRef<HTMLDivElement>(null);
  const owner = useSurfaceDocument();
  useLayoutEffect(() => {
    setSection(entry.section);
    setVisited(previous => previous.has(entry.section) ? previous : new Set(previous).add(entry.section));
    if (!entry.microphone) return;
    const frame = owner?.defaultView?.requestAnimationFrame(() => {
      const heading = microphone.current?.querySelector("h3");
      heading?.setAttribute("tabindex", "-1");
      heading?.scrollIntoView({ block: "start" });
      heading?.focus({ preventScroll: true });
    });
    return () => { if (frame !== undefined) owner?.defaultView?.cancelAnimationFrame(frame); };
  }, [entry, owner]);
  const close = () => {
    onClose();
    owner?.defaultView?.requestAnimationFrame(() => {
      const trigger = entry.trigger.isConnected ? entry.trigger : entry.trigger.ownerDocument.getElementById(entry.trigger.id);
      const returnToInvoker = owner.defaultView?.piikNativeWindow !== "integrated" || trigger?.ownerDocument === owner;
      const target = returnToInvoker && trigger?.checkVisibility({ visibilityProperty: true }) && !trigger.closest("[inert]")
        ? trigger : owner.querySelector<HTMLButtonElement>(".lr-header-more button");
      target?.ownerDocument.defaultView?.focus();
      target?.focus({ preventScroll: true });
    });
  };
  const select = (next: PersonalSettingsSection) => {
    shortcuts.setRecording(null);
    setVisited(previous => previous.has(next) ? previous : new Set(previous).add(next));
    setSection(next);
  };
  const tasks = [
    { value: "interface", label: t("personal.interface"), icon: "layout" },
    { value: "audio", label: t("personal.audio"), icon: "headphones" },
    { value: "playback", label: t("personal.playback"), icon: "branch" },
  ] as const;
  return <ChannelSettingsDialog title={t("personal.settings")} className="c3-personal-settings" dismissOnBackdrop onClose={close}>
      <ChannelSettingsTabs<PersonalSettingsSection> id={id} label={t("personal.settings")} tasks={tasks} selected={section} onSelect={select} />
      <div className="c3-settings-panels c3-personal-settings-panels">
        <div role="tabpanel" id={`${id}-interface`} aria-labelledby={`${id}-interface-tab`} hidden={section !== "interface"}>
          {visited.has("interface") && <div className="c3-personal-setting-list">
            <section className="c3-setting-row"><h3>{t("mode.language")}</h3><LanguageControl /></section>
            <section className="c3-setting-row"><h3>{t("personal.theme")}</h3>
              <SegmentedChoice label={t("personal.theme")} value={theme} onChange={choice => applyTheme(choice === "system" ? null : choice)}
                options={[{ value: "light", label: t("theme.light.short"), icon: "sun" }, { value: "dark", label: t("theme.dark.short"), icon: "moon" },
                  { value: "system", label: t("theme.system.short"), icon: "display" }]} />
            </section>
            <section className="c3-setting-row"><div><h3>{t("personal.layout")}</h3><p>{t("personal.layoutHint")}</p></div>
              <SegmentedChoice label={t("personal.layout")} value={layout} onChange={onLayout}
                options={[{ value: "full", label: t("channel.interfaceControl.full"), icon: "sidebar" }, { value: "minimal", label: t("channel.interfaceControl.minimal"), icon: "tv" }]} />
            </section>
          </div>}
        </div>
        <div role="tabpanel" id={`${id}-audio`} aria-labelledby={`${id}-audio-tab`} hidden={section !== "audio"}>
          {visited.has("audio") && <div className="c3-audio-settings">
            <section className="lr-audio-settings">
              <h3>{t("stats.group.playback")}</h3>
              <PlaybackDeviceSelect />
              <div className="c3-setting-row c3-setting-wide lr-audio-settings">
                <AudioVolumeControl volume={channel.listeningVolume} onVolume={channel.setListeningVolume} label="voice.listeningVolume" />
              </div>
              <a className="c3-inline-guide-link" href={diagnosisGuide("voiceAudio", lang)} target="_blank" rel="noopener noreferrer">
                <Glyph name="book" size={14} />{t(diagnosisGuideLabel("voiceAudio"))}
              </a>
            </section>
            <div ref={microphone} className="c3-audio-settings c3-personal-voice">
              <ChannelVoiceSettingsForm channel={channel} available={channel.connection === "connected"} active={section === "audio"} shortcuts={shortcuts} />
            </div>
            <ChannelFeedbackSounds channel={channel} />
          </div>}
        </div>
        <div role="tabpanel" id={`${id}-playback`} aria-labelledby={`${id}-playback-tab`} hidden={section !== "playback"}>
          {visited.has("playback") && <>
            <section>
              <PlaybackSettings buffering={{ target: channel.screenBufferTargetMs, status: channel.screenBufferStatus, onChange: channel.setScreenBufferTarget }} reconnect={null} />
            </section>
            {channel.self && <section>
              <ChannelForwardingSettingsForm channel={channel} />
            </section>}
          </>}
        </div>
      </div>
    </ChannelSettingsDialog>;
}
