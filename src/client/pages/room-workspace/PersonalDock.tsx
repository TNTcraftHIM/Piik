import { useId, type ReactNode, type RefObject } from "react";
import { Btn } from "../../components/living/primitives";
import { participantColor } from "../../components/living/participant-color";
import type { PersonalSettingsEntry } from "../../channel/components/ChannelPersonalSettings";
import { ChannelProfileEditor } from "../../channel/components/ChannelProfileEditor";
import { actionPending, type ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import type { RoomVoice } from "./use-room-voice";
import "./personal-dock.css";

/** This viewer's corner of the workspace: who they are here, with their profile and personal settings, and the
    actions at hand in every room: the voice dock's home and what the workspace places at the dock's end. */
export function PersonalDock({ channel, identityKey, triggerStyle, askName, minimal, identityOnly, voice, voiceInTool,
  voiceSlot, onPersonalSettings, profileRequested, onProfileRequestHandled, children }: {
  channel: ChannelController;
  /** The lifetime key of the person in this channel. */
  identityKey: string;
  triggerStyle: "name" | "pawn";
  /** The site asks an unnamed member for a name now. */
  askName: boolean;
  minimal: boolean;
  /** Nothing but the identity has a place here. */
  identityOnly: boolean;
  voice: RoomVoice;
  /** The voice dock lives in the room tool's own window. */
  voiceInTool: boolean;
  voiceSlot: RefObject<HTMLDivElement | null>;
  onPersonalSettings(entry: PersonalSettingsEntry): void;
  /** Another place asked to edit this viewer's profile, such as their own card. */
  profileRequested?: boolean;
  onProfileRequestHandled?(): void;
  /** What the workspace places after the voice dock: on a phone the room tool's trigger, then the dock's end. */
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const { self, state, connection } = channel;
  const settingsId = useId();
  const identity = self && <div className="c3-identity" key={identityKey}>
      <ChannelProfileEditor triggerStyle={triggerStyle}
        displayName={self.name || t("channel.people.guest")}
        siteId={state?.channel.id} askUnnamedMemberName={askName}
        userId={self.id} name={self.name} avatar={self.avatar} color={participantColor(self.id)} connection={connection} profileReady={channel.profiles.has(self.id)}
        busy={actionPending(channel.pending, "profile")} onSave={channel.updateProfile}
        openRequested={profileRequested} onOpenRequestHandled={onProfileRequestHandled} />
      <Btn id={settingsId} icon="sliders" title="personal.settings" textTooltip quiet size="dense" hasPopup="dialog"
        onClick={event => { if (event) onPersonalSettings({ trigger: event.currentTarget }); }} />
    </div>;
  return <div className="c3-personal" data-identity-only={identityOnly || undefined}>
    {/* Keep the actions in place across the phone breakpoint. Moving their DOM closes native popovers. */}
    {minimal && identity}
    <div className="c3-living-actions">
      {voiceInTool && <small className="c3-popout-voice">{voice.roomName
        ? t("channel.voiceDock.voiceJoinedIn", { name: voice.roomName })
        : t(voice.intent ? "channel.voiceDock.voiceConnecting" : "channel.voiceDock.notJoined")}</small>}
      <div ref={voiceSlot} className="c3-room-slot" />
      {children}
    </div>
    {!minimal && identity}
  </div>;
}
