import { elementVisible } from "../../ui/element-visible";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import type { GlyphName } from "../../ui/icons";
import type { SharingSection } from "../../components/living/SharingSettings";
import { returnsByItself } from "../presentation";
import type { ChannelController, SourceTarget } from "../types";
import { ShareSourcePicker } from "./ShareSourcePicker";
import { ShareSettingsCard } from "./ShareSettingsCard";
import { shareEncoding, sharePending, type ScreenShare, type ShareState } from "./ShareSettings";
import { shareWait, ShareWaitActions, type ShareAction } from "./ShareWait";
import { useNativeSources } from "./use-native-sources";
import "./channel-share-control.css";
import "./channel-interface-control.css";
import { newShareId } from "../share-id";

type ShareControlProps = {
  channel: ChannelController; roomId: string; disabled: boolean;
  onWatch(target: SourceTarget, onOtherSources?: () => void): void;
  action: ShareAction;
  screenTitleFor?(id: string): string | undefined;
};
/** A request from elsewhere in the workspace to open the picker, and the button it came from. */
type PickerRequest = { openRequested?: boolean; pickerSource?: RefObject<HTMLButtonElement | null>; onPickerRequestHandled?(): void };

/** The source of one share: a new share's first one, or a running share's next one. It owns the picker, the identity a new
    share takes while its picker is open, and what a chosen source starts. The caller places the button. */
function useShareSource({ channel, roomId, target, title, disabled, onWatch, action, screenTitleFor,
  settingsOpen = false, closeSettings, openRequested, pickerSource, onPickerRequestHandled }: ShareControlProps & PickerRequest & {
  /** The running share; without one, the source is a new share's. */
  target?: SourceTarget; title?: string;
  settingsOpen?: boolean; closeSettings?(): void;
}) {
  const { t } = useCopy();
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [chooser, setChooser] = useState<SourceTarget | null>(null);
  const [open, setOpen] = useState(false);
  const [otherSourcesRequested, setOtherSourcesRequested] = useState(false);
  const actionTarget = target ?? chooser;
  const captureRequest = actionTarget ? channel.nativeCaptureRequest(roomId, actionTarget) : undefined;
  const selectedNative = actionTarget ? channel.nativeCaptureSelection(roomId, actionTarget) : undefined;
  // Before its share starts, OBS's input belongs to the source picker's OBS page alone; once started it is the share's.
  const obsInput = actionTarget ? channel.externalInput(roomId, actionTarget) : undefined;
  const externalInput = obsInput?.started ? obsInput : undefined;
  const sharing = target?.kind === "screen" ? channel.state?.publications.find((publication): publication is ScreenShare => publication.kind === "screen" &&
    publication.id === target.id && publication.roomId === roomId && channel.ownedScreens.has(publication.id)) : undefined;
  const watching = target?.kind === "watch" ? channel.state?.watchActivities.find(activity =>
    activity.id === target.id && activity.roomId === roomId && activity.sessionId === channel.sessionId) : undefined;
  const room = channel.state?.channel.rooms.find(room => room.id === roomId);
  const pending = sharePending(channel, roomId, actionTarget, sharing);
  const settingsNeedSources = !open && settingsOpen && !watching && !externalInput && selectedNative?.current === true;
  const { sources, refresh } = useNativeSources(channel, open, settingsNeedSources);
  const run = (operation: () => Promise<void>, source?: string, title?: string) => {
    if (actionTarget) action.run(actionTarget, operation, source, title);
  };
  const share: ShareState = {
    channel, roomId, target: actionTarget, sharing, watching, obsInput, externalInput, selectedNative, captureRequest,
    pending, disabled, sources, refreshSources: refresh, encoding: shareEncoding(channel, sharing, sources),
    soundCarrier: (source, options) => {
      const carrierId = actionTarget && channel.soundCarrier(roomId, actionTarget, source, options);
      return carrierId ? screenTitleFor?.(carrierId) ?? t("screen.preparingShare") : undefined;
    },
    error: action.error, run, clearError: () => { if (actionTarget) action.clearError(actionTarget); },
  };
  const switching = !!(sharing || watching);
  const sourceTitle = switching && title ? t("screen.switchNamedSource", { title }) : t(switching ? "host.switchSource" : "host.start");
  const unavailable = !disabled ? undefined : channel.connection === "connected" && !room?.available
    ? "screen.actionWhenRoomOnline" : "screen.actionAfterReconnect";
  const canOpen = !captureRequest && !disabled && !pending.busy && !pending.quality && !pending.microphone;
  // The inner grid scrolls independently, so its clipped outer scrollHeight cannot size placement.
  // A running share's source button is on its picture's row or, where that is too narrow, in its settings card.
  const sourceButton = useCallback(() => [
    ...anchor.current?.closest("[data-source-id]")?.querySelectorAll<HTMLButtonElement>(`[aria-controls="${id}"]`) ?? [],
    ...anchor.current?.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]') ?? [],
  ].find(button => elementVisible(button)), [id]);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useCallback(() => elementVisible(openedFrom.current) ? openedFrom.current : sourceButton(), [sourceButton]);
  const closePicker = useCallback(() => panel.current?.hidePopover(), []);
  const close = () => { closePicker(); closeSettings?.(); };
  // The share that returns after its room was away keeps its open card.
  useLayoutEffect(() => { if (!target || !returnsByItself(channel, target.id)) close(); }, [roomId, target?.kind, target?.id]);
  // A new share has its identity while its source picker is open. A start, or the webpage dialog the picker hands it to,
  // keeps its own copy. Choosing again puts away what came of the last choice.
  const openChange = (value: boolean) => {
    setOpen(value);
    setChooser(value && !target ? { kind: "add", id: newShareId() } : null);
    if (value && target) action.clearError(target);
  };
  useEffect(() => {
    if ((!openRequested && !otherSourcesRequested) || !panel.current) return;
    const stage = pickerSource?.current;
    openedFrom.current = openRequested && stage?.isConnected ? stage : null;
    const source = returnFocus();
    if (canOpen && source) {
      source.scrollIntoView({ block: "nearest" });
      panel.current.showPopover({ source });
    }
    if (openRequested) onPickerRequestHandled?.();
    if (otherSourcesRequested) setOtherSourcesRequested(false);
  }, [openRequested, otherSourcesRequested, canOpen, onPickerRequestHandled, pickerSource, returnFocus, target]);
  const openWatchSource = () => {
    if (!actionTarget) return;
    close();
    // The dialog returns focus to the button it was opened from.
    sourceButton()?.focus({ preventScroll: true });
    onWatch(actionTarget, watching ? () => setOtherSourcesRequested(true) : undefined);
  };
  return {
    share, anchor,
    button: ({ icon, labelled, ...look }: Pick<ComponentProps<typeof Btn>, "id" | "tone" | "quiet" | "className"> & { icon: GlyphName; labelled: boolean }) =>
      <Btn {...look} icon={icon} size="compact" title={{ text: unavailable ? t(unavailable, { action: sourceTitle }) : sourceTitle }}
        cap={!labelled ? undefined : switching ? "host.source" : "host.start"} capOverflowTooltip textTooltip
        disabled={!canOpen} busy={pending.source} hasPopup="dialog"
        // A webpage's source dialog comes first; the other sources are a step inside it.
        {...(watching ? { onClick: openWatchSource }
          : { expanded: open, controls: id, popoverTarget: id, onClick: () => { openedFrom.current = null; } })} />,
    picker: <ShareSourcePicker share={share} id={id} anchor={anchor} panel={panel} open={open} onOpenChange={openChange} returnFocus={returnFocus}
      roomName={room?.name} title={sourceTitle} switching={switching} onStart={(operation, source, title) => { close(); run(operation, source, title); }}
      onStartExternal={() => {
        if (actionTarget) run(() => channel.startExternalScreen(roomId, actionTarget), "obs", "OBS");
        close();
      }}
      onWatch={openWatchSource} onClose={closePicker} />,
  };
}

/** Start sharing: one button that opens the source picker, where the next share's settings are. */
export function StartShare({ compact = false, secondary = false, ...props }: Omit<ShareControlProps, "action"> & PickerRequest & {
  action: Omit<ShareAction, "error">;
  compact?: boolean;
  /** Something is shared here already, or the empty stage shows its own start. */
  secondary?: boolean;
}) {
  const { button, anchor, picker } = useShareSource(props);
  return <>
    <span ref={anchor} className="c3-share-actions c3-start-share">
      {button({ id: "c3-start-sharing", icon: "cast", labelled: !compact, ...(secondary ? { className: "is-tonal" } : { tone: "primary" }) })}
    </span>
    {picker}
  </>;
}

/** The tools of one's own share on its picture: its source, its settings card, and what a start or change still asks for. The
    card holds the share's sound, microphone and remote control, and says that step instead while it is open. */
export function ShareTools({ target, title, marks, ...props }: ShareControlProps & { target: SourceTarget; title: string;
  /** Where the sound's mark stands when that is not with the tools; null until the place is there. */
  marks?: HTMLElement | null }) {
  const { t } = useCopy();
  const { channel, roomId } = props;
  const settingsId = useId();
  const settingsTrigger = useRef<HTMLSpanElement>(null), settingsPanel = useRef<HTMLDivElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [section, setSection] = useState<SharingSection>("picture");
  const { share, button, anchor, picker } = useShareSource({ ...props, target, title, settingsOpen,
    closeSettings: () => settingsPanel.current?.hidePopover() });
  const { sharing, watching, externalInput } = share;
  // These controls belong to a live share, or to an OBS share before its first picture.
  if (!sharing && !watching && !externalInput) return null;
  const wait = shareWait(channel, roomId, target);
  // A webpage watched together has only the App's forwarding to set.
  const hasSettings = !watching || !!channel.watchPlayers.get(watching.id)?.media.page;
  const settingsTitle = t("screen.namedShareSettings", { title });
  const sound = sharing && channel.sourceAudio(sharing.id);
  // The caption speaks of the sound only while viewers hear nothing or this person's microphone.
  const mark = sound && !sound.audible ? { icon: "speakerOff", title: sound.hasAudio ? "screen.soundOff" : "playback.noAudio" } as const
    : sharing && channel.sourceMicrophone(sharing.id)?.enabled ? { icon: "microphone", title: "screen.microphoneOn" } as const : undefined;
  // The picture makes way for the settings, so another control of its row can come under the pointer.
  const soundMark = mark && <span className="c3-share-control c3-share-sound"><Btn movesAway icon={mark.icon} title={mark.title} textTooltip size="compact" quiet hasPopup="dialog" popoverTarget={settingsId} controls={settingsId}
    onClick={event => {
      setSection("sound");
      // A card that is open already turns to its sound instead of closing.
      if (settingsOpen) event?.preventDefault();
    }} /></span>;
  return <>
    {marks ? createPortal(soundMark, marks) : marks === undefined && soundMark}
    <span ref={anchor} className="c3-share-actions" role="group" aria-label={title}>
      {wait.cancellable && (watching || !settingsOpen) ? <ShareWaitActions channel={channel} roomId={roomId} target={target} wait={wait} compact />
        : (sharing || watching) && <span className={sharing ? "c3-share-control c3-share-source" : "c3-share-control"}>
          {button({ icon: "switchSource", quiet: true, labelled: false })}</span>}
      {hasSettings && <span ref={settingsTrigger} className="c3-share-control">
        <Btn movesAway icon="settings" title={{ text: settingsTitle }} textTooltip size="compact" quiet
          hasPopup="dialog" popoverTarget={settingsId} controls={settingsId} expanded={settingsOpen} />
      </span>}
    </span>
    {hasSettings && <ShareSettingsCard share={share} id={settingsId} anchor={settingsTrigger} panel={settingsPanel} open={settingsOpen}
      onOpenChange={setSettingsOpen} label={settingsTitle} tab={{ selected: section, onSelect: setSection }}
      source={<span className="c3-share-control c3-share-source">{button({ icon: "switchSource", labelled: true })}</span>} />}
    {picker}
  </>;
}
