import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { participantColor } from "../../components/living/participant-color";
import type { PersonalSettingsEntry } from "../../channel/components/ChannelPersonalSettings";
import { ChannelProfileEditor } from "../../channel/components/ChannelProfileEditor";
import { actionPending, type ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import { FIRST_CHARACTERS, observeTitleFit, WHOLE_TITLE } from "../../ui/title-fit";
import "./personal-dock.css";

// The name is read whole before the settings' word beside it (visual language, Space Priority). In a bar the controls share
// its line, so the call's words follow, and Start sharing's word goes last.
const nameSteps = [["settingsIcon", WHOLE_TITLE]] as const;
const barSteps = [...nameSteps, ["voiceIcons", FIRST_CHARACTERS], ["shareIcon", FIRST_CHARACTERS]] as const;

/** This viewer's corner of the workspace: who they are here, with their profile and personal settings, and the
    actions at hand in every room: the voice dock and what the workspace places at the dock's end. */
export function PersonalDock({ channel, identityKey, rail, askName, roomName, bar, identityOnly, voiceDock,
  onPersonalSettings, profileRequested, onProfileRequestHandled, children }: {
  channel: ChannelController;
  /** The lifetime key of the person in this channel. */
  identityKey: string;
  /** The dock stands in a folded rail, where the face opens the settings and the profile is their first row. */
  rail: boolean;
  /** The site asks an unnamed member for a name now. */
  askName: boolean;
  /** The open room, which that question leads into. */
  roomName?: string;
  /** The dock renders as a bottom bar, with identity before actions. */
  bar: boolean;
  /** Nothing but the identity has a place here. */
  identityOnly: boolean;
  voiceDock: ReactNode;
  onPersonalSettings(entry: PersonalSettingsEntry): void;
  /** Another place asked to edit this viewer's profile, such as their own card. */
  profileRequested?: boolean;
  onProfileRequestHandled?(): void;
  /** What the workspace places after the voice dock: on a phone the room tool's trigger, then the dock's end. */
  children?: ReactNode;
}) {
  const { t, lang } = useCopy();
  const { self, state, connection } = channel;
  const settingsId = useId();
  const dock = useRef<HTMLDivElement>(null);
  const displayName = self && (self.name || t("channel.people.guest"));
  useLayoutEffect(() => {
    const row = dock.current, view = row?.ownerDocument.defaultView;
    const name = row?.querySelector<HTMLElement>(".c3-profile-label strong"), actions = row?.querySelector<HTMLElement>(".c3-living-actions");
    if (view && name && actions) return observeTitleFit(view, [[row, [name], actions]], bar ? barSteps : nameSteps);
  }, [bar, rail, displayName, lang]);
  const identity = self && <div className="c3-identity" key={identityKey}>
      <ChannelProfileEditor
        settings={rail ? { id: settingsId, label: t("personal.settings"), onOpen: trigger => onPersonalSettings({ trigger }) } : undefined}
        displayName={displayName!}
        siteId={state?.channel.id} askUnnamedMemberName={askName} roomName={roomName}
        userId={self.id} name={self.name} avatar={self.avatar} color={participantColor(self.id)} connection={connection} profileReady={channel.profiles.has(self.id)}
        busy={actionPending(channel.pending, "profile")} onSave={channel.updateProfile}
        openRequested={profileRequested} onOpenRequestHandled={onProfileRequestHandled} />
      {!rail && <Btn id={settingsId} icon="settings" title="personal.settings" cap="personal.settings.short"
        className="c3-personal-settings-btn" textTooltip quiet size="dense" hasPopup="dialog"
        onClick={event => { if (event) onPersonalSettings({ trigger: event.currentTarget }); }} />}
    </div>;
  return <div ref={dock} className="c3-personal" data-identity-only={identityOnly || undefined}>
    {/* Keep the actions in place across the phone breakpoint. Moving their DOM closes native popovers. */}
    {bar && identity}
    <div className="c3-living-actions">
      <div className="c3-room-slot">{voiceDock}</div>
      {children}
    </div>
    {!bar && identity}
  </div>;
}
