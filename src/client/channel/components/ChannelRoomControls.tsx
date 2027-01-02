import { DisclosureSummary } from "../../components/living/primitives";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ForwardingLimit } from "./ChannelForwardingSettings";
import { AudioBitrateControl } from "../../components/living/QualityPresets";
import { Glyph } from "../../ui/icons";
import { joinCompleteSentences, useCopy, type CopyKey } from "../../ui/copy";
import { saveBlob } from "../../lib/download";
import { formatChatTranscript } from "../../lib/room-chat-export";
import { can, readableRoom, type ChannelMessage, type ChannelUser, type ChannelRoom, type RoomCreationPolicy } from "../protocol";
import { MAX_ROOM_PASSWORD_UNITS } from "../../../shared/core-limits";
import { canSetServiceRelay, RoomCreationInterrupted, roomCreationPolicyFor, roomDraft, roomSettings, roomSettingsPatch, type RoomDraft } from "../room-creation";
import { channelErrorPresentation } from "../../ui/error-presentation";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelRemovalRow, ChannelRoomRemoval } from "./ChannelRemovalRow";
import { ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsError, type SettingsDialogControl } from "./ChannelSettingsDialog";
import { useSettingsAction, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { ChannelIdentityFields } from "./ChannelIdentity";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { defaultRoomName } from "./default-room-name";
import "./channel-room-controls.css";
import { BackupControls, RoomRestoreResult } from "./BackupControls";
import { WriterWait } from "./WriterWait";
import { roomRestoreRecovery, type RoomRestoreRecovery } from "../hosting-api";
import { messageAuthorName, messageUsers, requiredForwarding } from "../presentation";
import { useRoomClosure } from "../use-room-closure";
import { RoomAccessRevocation, roomMembers } from "./RoomAccessRevocation";
import { RoomClosureText } from "./RoomClosureText";
import { fileSize, type AttachmentLimits } from "../attachments";
import { roomBackupSignsIn } from "../backup-archive";
import { protectRoomComposition, useRoomFormFocus } from "./room-form-interaction";
import { readBrowserRoomPersistence } from "../browser-room-persistence";

type ChatAuthor = Pick<ChannelUser, "id" | "name">;

export function RoomChatExport({ messages, users, profiles, children }: {
  messages: readonly ChannelMessage[]; users: readonly ChatAuthor[]; profiles?: ReadonlyMap<string, ChatAuthor>; children?: ReactNode;
}) {
  const { t } = useCopy();
  const [saveFailed, setSaveFailed] = useState(false);
  const hasText = messages.some(message => message.text);
  return <section className="c3-backup-controls">
    {children}
    <p>{t("room.chat.exportNote")}</p>
    {messages.length === 0 && <p role="status">{t("room.chat.nothingLoaded")}</p>}
    <ChannelAction icon="save" quiet label={t("room.chat.export")}
      disabled={!hasText} onClick={() => {
        const authors = messageUsers(users, profiles);
        const text = formatChatTranscript(messages.filter(message => message.text)
          .map(message => ({ time: message.time, author: messageAuthorName(message, authors), text: message.text })));
        setSaveFailed(false);
        saveBlob(new Blob([text], { type: "text/plain;charset=utf-8" }),
          `piik-chat-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`).catch(() => setSaveFailed(true));
      }} />
    {saveFailed && <ChannelSettingsError error="download_failed" />}
  </section>;
}

function RoomForwardingDefault({ value, disabled, onChange }: { value: number | null; disabled: boolean; onChange(value: number | null): void }) {
  const { t } = useCopy();
  return <div className="lr-door-group">
    <ForwardingLimit name="relay-capacity" label={t("room.relay.defaultLimit")} value={value} min={1} disabled={disabled} onChange={onChange} />
    <p>{t("room.relay.defaultNote")}</p>
  </div>;
}

export function ServiceTransit({ room, enabled, disabled, onChange }: {
  room: ChannelRoom; enabled?: boolean; disabled: boolean; onChange(value: boolean): void;
}) {
  const { t, lang } = useCopy();
  const relay = room.serviceRelay;
  if (!can(room, "manage") || !can(room, "read") || !room.available || !relay) return null;
  const kinds = requiredForwarding(room, lang, t);
  return <section className="c3-room-relay">
    <label className="c3-check"><input type="checkbox" checked={enabled ?? relay.enabled} disabled={disabled || !canSetServiceRelay(relay)}
      onChange={event => onChange(event.target.checked)} />{t("room.transit.allow")}</label>
    {kinds ? <p>{t("room.transit.required", { kinds })}</p> : relay.available && <p>{t("room.transit.note")}</p>}
    {!relay.available && <p role="status">{t("room.transit.unavailable")}</p>}
  </section>;
}

function RoomForm({ id, disabled, canSave, onSave, children }: {
  id?: string; disabled: boolean; canSave: boolean; onSave(): Promise<unknown> | void; children: ReactNode;
}) {
  const restoreField = useRoomFormFocus(disabled);
  return <form id={id} className="c3-room-form" onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!canSave) return;
    const submission = onSave();
    if (!submission) return;
    const restore = restoreField(event.currentTarget);
    // A successful save closes or replaces this form.
    void submission.then(restore);
  }}>
    {children}
  </form>;
}

function RoomFormActions({ form, canSave, busy, closeOnly, createLabel, onCancel }: {
  form?: string; canSave: boolean; busy: boolean; closeOnly: boolean; createLabel?: string; onCancel(): void;
}) {
  const { t } = useCopy();
  return <>
    <ChannelAction icon="x" quiet label={t(busy || closeOnly ? "common.close" : "common.cancel")} onClick={onCancel} />
    <ChannelAction icon={createLabel ? "plus" : "check"} label={createLabel ?? t("room.action.save")}
      primary type="submit" form={form} disabled={!canSave} busy={busy} />
  </>;
}

export function roomHostingNoteKey(channel: ChannelController, room?: ChannelRoom): CopyKey {
  const serverHosted = channel.state?.channel.hostingMode === "hosted";
  if (room) {
    if (serverHosted) return "room.hosting.server";
    if (room.available && room.delivery?.hostSessionId === channel.sessionId && channel.sessionId) {
      return "room.create.browserHostedNote";
    }
    return "room.hosting.creatorDevice";
  }
  if (serverHosted) return "room.create.serverHostedNote";
  return channel.appConnected ? "room.create.appHostedNote" : "room.create.browserHostedNote";
}

export function roomAccessNoteKey(access: RoomDraft["access"] | "invite_only"): CopyKey {
  if (access === "invite_only") return "room.settings.inviteOnlyNote";
  return access === "public" ? "room.settings.publicNote" : "room.settings.privateNote";
}

function RoomIdentityAndAccess({ accessRow, room, onOpenRoom, value, onChange: change, inviteOnly, disabled, imageBusy, onImageBusyChange }: {
  accessRow?: RefObject<HTMLDivElement | null>;
  room?: ChannelRoom; onOpenRoom?(): void; value: RoomDraft; onChange(value: Partial<RoomDraft>): void; inviteOnly: boolean;
  disabled: boolean; imageBusy: boolean; onImageBusyChange(value: boolean): void;
}) {
  const { t, lang } = useCopy();
  const { name, icon, access, hidden, password, removePassword } = value;
  const id = useId();
  return <>
    <ChannelIdentityFields name={name} icon={icon} label={t("room.settings.name")} selectInitialName={!room}
      roomPicture={{ value: value.picture !== undefined ? value.picture : !room || room.reading ? room?.picture ?? null : undefined,
        onOpenRoom: room && can(room, "read") ? onOpenRoom : undefined, onChange: picture => change({ picture }) }}
      disabled={disabled} onName={name => change({ name })} onIcon={icon => change({ icon })} imageBusy={imageBusy} onImageBusyChange={onImageBusyChange} />
    {inviteOnly ? <p>{t(roomAccessNoteKey("invite_only"))}</p> : <>
      <div ref={accessRow} className="c3-setting-row">
        <div><span id={`${id}-access`} className="c3-setting-name">{t("room.settings.admission")}</span>
          <p id={`${id}-access-note`}>{joinCompleteSentences(lang, [t(roomAccessNoteKey(access)),
            room?.access === "public" && access === "private" && t("room.settings.madePrivateNote"),
            room?.access === "private" && access === "public" && t("room.settings.madePublicNote")])}</p></div>
      <fieldset className="lr-toggle" disabled={disabled} aria-labelledby={`${id}-access`} aria-describedby={`${id}-access-note`}>
        {(["public", "private"] as const).map(value => <label key={value}>
          <input type="radio" name="access" value={value} checked={access === value}
            onChange={() => change({ access: value, password: "", removePassword: false })} />
          <span><Glyph name={value === "public" ? "users" : "lock"} size={18} />
            {value === "public" ? t("room.settings.public") : t("room.settings.private")}</span>
        </label>)}
      </fieldset>
      </div>
      {access === "private" && <div className="c3-private-options">
        <label><span>{t("room.settings.optionalPassword")}</span><input className="c3-input" type="password"
          maxLength={MAX_ROOM_PASSWORD_UNITS} autoComplete="new-password" value={password} disabled={disabled || removePassword}
          placeholder={room?.hasPassword ? t("room.settings.keepPassword") : undefined}
          onChange={event => change({ password: event.target.value })} /></label>
        {room?.hasPassword && <label className="c3-check"><input type="checkbox" checked={removePassword} disabled={disabled}
          onChange={event => { change({ removePassword: event.target.checked, password: "" }); }} />{t("room.settings.removePassword")}</label>}
        <label className="c3-check"><input type="checkbox" checked={hidden} disabled={disabled} onChange={event => change({ hidden: event.target.checked })} />
          {t("room.settings.hidden")}</label>
      </div>}
    </>}
  </>;
}

type RoomCreationState = {
  draft: RoomDraft;
  imageBusy: boolean;
  copy: { file: File; retainedFileCount: number } | null;
  inspecting: boolean;
  creating: boolean;
};

function RoomCreationForm({ formId, channel, inviteOnly, creation, disabled, canSave, onChange, onImageBusyChange, onRemoveCopy, onSave }: {
  formId: string; channel: ChannelController; inviteOnly: boolean; creation: RoomCreationState;
  disabled: boolean; canSave: boolean;
  onChange(fields: Partial<RoomDraft>): void; onImageBusyChange(busy: boolean): void;
  onRemoveCopy(): void; onSave(): Promise<void>;
}) {
  const { t } = useCopy();
  const busy = channel.pending.has("create-room"), backupBusy = channel.pending.has("room-backup");
  const { draft, imageBusy, copy, inspecting, creating } = creation;
  const hostingNote = roomHostingNoteKey(channel);
  return <div className="c3-room-creation">
    <RoomForm id={formId} disabled={disabled || creating} canSave={canSave} onSave={onSave}>
      <RoomIdentityAndAccess value={draft} onChange={onChange} inviteOnly={inviteOnly} disabled={disabled}
        imageBusy={imageBusy} onImageBusyChange={onImageBusyChange} />
      {copy && <section className="c3-room-copy-load"><p>{copy.file.name}</p>
        <p>{t("room.copy.retainedFileCount", { count: String(copy.retainedFileCount) })}</p><p>{t("room.copy.loadNote")}</p>
        <ChannelAction icon="x" quiet label={t("room.copy.remove")} disabled={busy || backupBusy || inspecting} onClick={onRemoveCopy} />
      </section>}
      {hostingNote !== "room.create.appHostedNote" && <p>{t(hostingNote)}</p>}
    </RoomForm>
  </div>;
}

/** Creation inputs follow the person; a submitted restore keeps its result owner. */
export function ChannelRoomCreateDialog({ channel, initialInterruption = null, creationPolicy, onCreated, onClose, onClosedOutcome }: {
  channel: ChannelController; onClosedOutcome?: ClosedFormOutcome; initialInterruption?: RoomCreationInterrupted | null; creationPolicy: RoomCreationPolicy; onCreated(id: string): void; onClose(): void;
}) {
  const { t } = useCopy();
  const owner = JSON.stringify([channel.state?.channel.id, channel.self?.id]);
  const formId = useId();
  const [completed, setCompleted] = useState<"uncached" | "restored-uncached" | RoomRestoreRecovery | RoomCreationInterrupted | null>(initialInterruption);
  const interrupted = completed instanceof RoomCreationInterrupted ? completed : null;
  const [restoreStarted, setRestoreStarted] = useState(false);
  const showCreateForm = !completed && creationPolicy !== "owner_only";
  const { error, run } = useSettingsAction(showCreateForm, owner, onClosedOutcome);
  const formScope = showCreateForm ? owner : null;
  const newCreation = (): RoomCreationState => ({
    draft: { ...roomDraft(), name: channel.self ? defaultRoomName(channel.self, t) : "" },
    imageBusy: false, copy: null, inspecting: false, creating: false,
  });
  const [creation, setCreation] = useState(newCreation);
  const [creationScope, setCreationScope] = useState(formScope);
  if (creationScope !== formScope) {
    setCreationScope(formScope);
    setCreation(newCreation());
  }
  const setImageBusy = useCallback((imageBusy: boolean) =>
    setCreation(previous => previous.imageBusy === imageBusy ? previous : { ...previous, imageBusy }), []);
  const connected = channel.connection === "connected";
  const inviteOnly = creationPolicy === "invite_only";
  const canRestore = creationPolicy !== "owner_only";
  const busy = channel.pending.has("create-room");
  const backupBusy = channel.pending.has("room-backup");
  const canImport = canRestore && connected && !busy && !creation.inspecting && !creation.creating && !creation.imageBusy;
  const formDisabled = !connected || busy || creation.inspecting || (creation.copy !== null && backupBusy);
  const canSave = !formDisabled && !creation.creating && !creation.imageBusy;
  const inspect = (file: File, restore: () => void) => {
    void run(async signal => {
      setCreation(previous => ({ ...previous, inspecting: true }));
      try { return await channel.inspectRoomArchive(file); }
      finally { if (!signal.aborted) setCreation(previous => ({ ...previous, inspecting: false })); }
    }, archive => {
      if (archive.kind === "room") return restore();
      const { settings: info, retainedFileCount } = archive;
      setCreation(previous => ({
        ...previous, copy: { file, retainedFileCount },
        draft: { ...roomDraft(), ...info, name: info.name ?? "", icon: info.icon ?? "couch", access: "private", password: "", hidden: false },
      }));
    });
  };
  const title = t("room.action.create");
  const interruptedRoomId = interrupted?.roomId;
  const recovered = interruptedRoomId && connected && readableRoom(channel.state?.channel.rooms, interruptedRoomId)?.available;
  return <ChannelSettingsDialog connection={channel.connection} title={title} compact error={error} onClose={onClose}>
      <div className="c3-settings-panels">
        {connected && (creation.creating || creation.inspecting || backupBusy) && <WriterWait />}
        {interrupted ? <div className="c3-backup-confirm">
          <p role="status">{recovered ? t("room.create.recovered") : channelErrorPresentation(interrupted.message, t).message}</p>
          {recovered && <ChannelAction icon="couch" primary label={t("room.create.openRecovered")} onClick={() => {
            onCreated(interruptedRoomId);
            onClose();
          }} />}
        </div> : completed ? <RoomRestoreResult onClose={onClose}
          unconfirmed={completed === "room_restore_unconfirmed" || completed === "room_restore_acceptance_unconfirmed"}
          message={completed === "room_restore_unconfirmed" || completed === "room_restore_acceptance_unconfirmed" ? channelErrorPresentation(completed, t).message ?? ""
            : t(completed === "room_restored_connection_failed" ? "room.create.reconnect"
            : completed === "restored-uncached" ? "room.create.restoredUncached" : "room.create.createdUncached")} />
        : <>
        {creationPolicy === "owner_only" ? !restoreStarted && <div className="c3-backup-confirm">
          <p role="status">{t("channel.previewPage.ownerCreatesRooms")}</p>
          <ChannelAction icon="x" quiet label={t("common.cancel")} onClick={onClose} />
        </div> : <RoomCreationForm key={owner} formId={formId} channel={channel} inviteOnly={inviteOnly}
          creation={creation} disabled={formDisabled} canSave={canSave}
          onChange={fields => setCreation(previous => ({ ...previous, draft: { ...previous.draft, ...fields } }))}
          onImageBusyChange={setImageBusy}
          onRemoveCopy={() => setCreation(previous => ({ ...previous, copy: null }))}
          onSave={() => {
            const settings = roomSettings(creation.draft, inviteOnly);
            const file = creation.copy?.file;
            return run(async signal => {
              setCreation(previous => ({ ...previous, creating: true }));
              try {
                return file ? await channel.importRoomCopy(file, settings)
                  : { roomId: await channel.createRoom(settings, () => !signal.aborted), cached: true };
              } catch (error) {
                // The page a closed form reports to offers the way on from the failure itself.
                if (signal.aborted) throw error;
                const recovery = error instanceof RoomCreationInterrupted ? error : file && roomRestoreRecovery(error);
                if (!recovery) throw error;
                return recovery;
              } finally {
                if (!signal.aborted) setCreation(previous => ({ ...previous, creating: false }));
              }
            }, result => {
              if (typeof result === "string" || result instanceof RoomCreationInterrupted) setCompleted(result);
              else {
                onCreated(result.roomId);
                if (result.cached) onClose(); else setCompleted("uncached");
              }
            }, { target: settings.name, success: result => typeof result === "object" && "cached" in result && !result.cached ? "room.create.createdUncached" : undefined });
          }} />}
        {(canRestore || restoreStarted) && <details className="c3-settings-details c3-room-import"><DisclosureSummary>{t("room.create.import")}</DisclosureSummary>
          <BackupControls report={onClosedOutcome} fileOwner={owner} onClose={onClose} available={canRestore} disabled={!canImport} busy={backupBusy}
            creation={{ inviteOnly, inspecting: creation.inspecting, inspect }}
            onRecovery={setCompleted} onRestore={file => { setRestoreStarted(true); return channel.restoreRoomBackup(file); }} onRestored={result => {
              if (!result) return;
              onCreated(result.roomId);
              if (result.cached) onClose(); else setCompleted("restored-uncached");
            }} />
        </details>}
        </>}
      </div>
      {showCreateForm && <ChannelSettingsActions><RoomFormActions form={formId} canSave={canSave} busy={creation.creating}
        closeOnly={restoreStarted} createLabel={t(creation.copy ? "room.copy.create" : "room.action.create")} onCancel={onClose} /></ChannelSettingsActions>}
    </ChannelSettingsDialog>;
}

/** What a way into the settings asks to see first. */
export type RoomSettingsSection = "access" | "relay";

interface RoomSettingsProps {
  channel: ChannelController; room: ChannelRoom; onOpenRoom?(): void; onClose(left?: boolean): void; onClosedOutcome?: ClosedFormOutcome;
  /** The section brought into view on opening, for a way in that names it. */
  initialSection?: RoomSettingsSection;
  onDelete(deleteData: boolean): Promise<void>; onLeave?(): Promise<void>; removalError?: string | null; removing?: boolean;
}
/** One dialog instance manages the requested room independently of room navigation. */
export function ChannelRoomSettingsDialog(props: RoomSettingsProps) {
  return <RoomSettings key={props.room.id} {...props} />;
}

function RoomCopyExport({ channel, roomId, includeFiles, disabled, busy }: {
  channel: ChannelController; roomId: string; includeFiles: boolean; disabled: boolean; busy: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [includeRoomInfo, setIncludeRoomInfo] = useState(true);
  const [exporting, setExporting] = useState(false);
  return <section className="c3-backup-controls">
    <h4>{t("room.copy.title")}</h4>
    <p>{t("room.copy.exportNote")}</p>
    <label className="c3-check"><input type="checkbox" checked={includeRoomInfo} disabled={disabled || busy}
      onChange={event => setIncludeRoomInfo(event.target.checked)} />
      {t("room.copy.includeSettings")}</label>
    <ChannelAction icon="save" quiet label={t("room.copy.export")} disabled={disabled || busy} busy={exporting}
      onClick={() => { setExporting(true); void run(signal => channel.exportRoomCopy(roomId, includeRoomInfo, includeFiles, signal),
        blob => { void run(() => saveBlob(blob, "piik-room-copy.zip")); })
        .finally(() => setExporting(false)); }} />
    <ChannelSettingsError error={error} />
  </section>;
}

function BrowserRoomPersistence() {
  const { t } = useCopy();
  const [persisted, setPersisted] = useState<boolean | null>();
  useEffect(() => {
    let current = true;
    void readBrowserRoomPersistence().then(value => { if (current) setPersisted(value); });
    return () => { current = false; };
  }, []);
  if (persisted === undefined) return null;
  return <p role="status">{t(persisted === null ? "room.settings.browserStorageUnknown"
    : persisted ? "room.settings.browserStoragePersistent" : "room.settings.browserStorageBestEffort")}</p>;
}

function RoomSettings({ channel, room, initialSection, onOpenRoom, onClose, onDelete, onLeave, removalError, removing: removalPending, onClosedOutcome }: RoomSettingsProps) {
  const { t } = useCopy();
  const id = useId();
  const { error, run } = useSettingsAction(true, undefined, onClosedOutcome);
  const sheet = useRef<SettingsDialogControl>(null);
  const [historyPurged, setHistoryPurged] = useState(false);
  const historyAction = useSettingsAction(true, undefined, onClosedOutcome);
  const [draft, setDraft] = useState<Partial<RoomDraft>>({});
  const accessRow = useRef<HTMLDivElement>(null), networkPanel = useRef<HTMLDetailsElement>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [backupStatus, setBackupStatus] = useState<boolean | "checking">(false);
  const backupAvailable = backupStatus === true;
  const [includeFiles, setIncludeFiles] = useState(true);
  const [fileLimits, setFileLimits] = useState<AttachmentLimits | null>(null);
  useEffect(() => {
    let current = true;
    // Rechecking the writer keeps an existing copy export mounted but disables new requests.
    setBackupStatus(previous => previous ? "checking" : false);
    setFileLimits(null);
    if (can(room, "manage")) void channel.roomBackupAvailable(room.id).then(value => {
      if (!current) return;
      setBackupStatus(value);
      if (value && room.available) void channel.attachments.limits().then(limits => { if (current) setFileLimits(limits); }).catch(() => {});
    });
    return () => { current = false; };
  }, [room.id, can(room, "manage"), room.available, room.delivery?.bindingId, channel.sessionId, channel.appConnected, channel.connection, channel.roomBackupAvailable, channel.attachments]);
  const connected = channel.connection === "connected";
  const site = channel.state?.channel;
  const serverHosted = site?.hostingMode === "hosted";
  const browserHostsRoom = can(room, "manage") && !!channel.sessionId && room.delivery?.hostSessionId === channel.sessionId;
  const removable = can(room, "remove");
  // The site deletes what it holds. A room on its maker's device is deleted there by its maker; anyone else only removes it from this site.
  const deleteData = serverHosted || room.available && can(room, "manage");
  const deleteQuestion = serverHosted ? "room.settings.confirmHostedDelete" :
    deleteData ? "room.settings.confirmDelete"
      : room.creatorId === channel.self?.id ? "room.settings.confirmRemove" : "room.settings.confirmRemoveOther";
  const canPurge = can(room, "moderate");
  const inviteOnly = !!site && roomCreationPolicyFor(site, room.creatorId) === "invite_only";
  const closure = useRoomClosure(channel, room);
  const available = connected && room.available;
  const busy = channel.pending.has(`room:${room.id}`);
  const backupBusy = channel.pending.has("room-backup");
  const removing = channel.pending.has(`delete:${room.id}`);
  const purging = channel.pending.has(`clear-history:${room.id}`);
  const leaving = !!channel.self && channel.pending.has(`revoke:${room.id}:${channel.self.id}`);
  const working = busy || removing || leaving;
  const members = useMemo(() => roomMembers(room), [room.access, room.creatorId, room.members]);
  const [membersError, setMembersError] = useState(false);
  useEffect(() => {
    let current = true; setMembersError(false);
    if (can(room, "manage") && members.length) void channel.profileNames(members).catch(() => { if (current) setMembersError(true); });
    return () => { current = false; };
  }, [room.id, members, can(room, "manage"), channel.profileNames, channel.connection]);
  const value = { ...roomDraft(room), ...draft };
  const disabled = !available || working;
  const change = (fields: Partial<RoomDraft>) => setDraft(previous => ({ ...previous, ...fields }));
  const changes = roomSettingsPatch(draft, room, inviteOnly);
  // As in the channel's settings, Save waits for a change: with none, Cancel is the way out.
  const canSave = !disabled && !imageBusy && Object.keys(changes).length > 0;
  // A way in that names a section shows it first, as a voice shortcut shows the microphone in personal settings.
  useLayoutEffect(() => {
    const section = initialSection && (initialSection === "relay" ? networkPanel : accessRow).current;
    if (!section) return;
    section.scrollIntoView({ block: "start" });
    section.querySelector<HTMLElement>("summary, input:checked")?.focus({ preventScroll: true });
  }, []);
  // A new session or room writer needs a fresh confirmation, without resetting the settings draft.
  const confirmationOwner = JSON.stringify([channel.sessionId, room.delivery?.bindingId]);
  const leave = onLeave && room.available && can(room, "leave") && <ChannelInlineConfirm key={confirmationOwner} icon="signOut" label={t("room.action.leave")}
    question={t("room.settings.confirmLeave", { name: room.name })}
    busy={leaving} disabled={!connected || working || removalPending || purging}
    onConfirm={() => { void onLeave(); }} />;
  // The parts are titled sections of one page, so Save and Cancel stay the only way to finish; leaving and removal end it.
  return <ChannelSettingsDialog control={sheet} connection={!room.available && (can(room, "read") || can(room, "manage")) ? undefined : channel.connection} title={room.name} caption={t("room.settings.title")} sheet
    dismissOnBackdrop={!Object.keys(changes).length && !working && !imageBusy && !backupBusy && !removalPending && !purging}
    error={error} onClose={onClose}>
    <div className="c3-settings-body">
      <div className="c3-settings-panels">
        {!can(room, "read") && !can(room, "manage") ? <p className="c3-settings-offline">{t("room.settings.notInRoom")}</p>
        : closure && (closure.state === "offline" && !closure.reopen && can(room, "manage") && closure.message !== "channel.error.roomCreationRestricted"
          ? <p className="c3-settings-offline">{t(serverHosted ? "room.settings.offlineHostedManager" : "room.settings.offlineManager")}</p>
          : <div className="c3-settings-offline" role={closure.reopen ? "group" : "status"}><RoomClosureText closure={closure} />
            {closure.reopen && <ChannelAction icon="refresh" label={t("room.offline.reopen")}
              onClick={() => { void channel.reopenRoom(room.id).catch(() => {}); }} />}
            {closure.guide && <ChannelDiagnosisHelp diagnosis={{ topic: closure.guide }} />}</div>)}
        {can(room, "manage") && <section className="c3-settings-section" aria-labelledby={`${id}-room`}>
          <h3 id={`${id}-room`}>{t("room.settings.roomTab")}</h3>
          <RoomForm id={`${id}-room-form`} disabled={disabled} canSave={canSave}
            onSave={() => run(() => channel.updateRoom(room.id, changes), () => onClose(), { target: room.name })}>
            <RoomIdentityAndAccess accessRow={accessRow} room={room} onOpenRoom={onOpenRoom} value={value} onChange={change} inviteOnly={inviteOnly} disabled={disabled}
              imageBusy={imageBusy} onImageBusyChange={setImageBusy} />
            {room.available && <p>{t(roomHostingNoteKey(channel, room))}</p>}
            {members.length > 0 && <details className="c3-room-members">
              <DisclosureSummary>{t("room.settings.members")}</DisclosureSummary>
              {members.map(userId => <RoomAccessRevocation key={userId}
                channel={channel} room={room} userId={userId} disabled={!available || working} report={onClosedOutcome} />)}
              {membersError && <p className="c3-settings-error" role="alert">{t("room.settings.profilesFailed")}</p>}
            </details>}
            {/* The browser focuses the first wrong value right after this event, which needs it on screen. */}
            {can(room, "read") && <details ref={networkPanel} className="c3-settings-details" open={initialSection === "relay" || undefined}
              onInvalidCapture={event => { event.currentTarget.open = true; }}>
              <DisclosureSummary>{t("host.settings.connection")}</DisclosureSummary>
              <div className="c3-room-form">
                <RoomForwardingDefault value={value.relayCapacity} disabled={disabled} onChange={relayCapacity => change({ relayCapacity })} />
                <AudioBitrateControl purpose="voice" value={value.voiceBitrate ?? room.voiceBitrate}
                  disabled={disabled} onChange={voiceBitrate => change({ voiceBitrate })} />
                <ServiceTransit room={room} enabled={changes.allowServiceRelay} disabled={disabled} onChange={allowServiceRelay => change({ allowServiceRelay })} />
              </div>
            </details>}
          </RoomForm>
        </section>}
        {(can(room, "read") || can(room, "manage")) && <section className="c3-settings-section" aria-labelledby={`${id}-data`}>
          <h3 id={`${id}-data`}>{t("room.settings.recordsTab")}</h3>
          {browserHostsRoom && <BrowserRoomPersistence />}
          {/* One choice for the copy and the backup below it, so it stands above both and under neither's name. */}
          {can(room, "manage") && backupAvailable && room.available && <section className="c3-backup-controls">
            <label className="c3-check"><input type="checkbox" checked={includeFiles} disabled={!available || working}
              onChange={event => setIncludeFiles(event.target.checked)} />{t("room.backup.includeFiles")}</label>
            <p>{t("room.backup.fileScope")}</p>
            {fileLimits && <p>{t("room.backup.fileLimits", { count: String(fileLimits.maxRetainedFiles), size: fileSize(fileLimits.maxRetainedBytes) })}</p>}
          </section>}
          {can(room, "manage") && backupStatus && room.available && <RoomCopyExport key={room.delivery?.bindingId} channel={channel} roomId={room.id} includeFiles={includeFiles}
            disabled={!backupAvailable || !available || busy || removing} busy={backupBusy} />}
          {can(room, "manage") && <BackupControls target={room.name} report={onClosedOutcome} onClose={onClose} available={backupAvailable} disabled={!connected || busy || removing || !backupAvailable}
            signsIn={roomBackupSignsIn(room.creatorId, channel.self?.id, site?.ownerId)}
            busy={backupBusy} onExport={room.available ? signal => channel.exportRoomBackup(room.id, includeFiles, signal) : undefined}
            onRestore={file => channel.restoreRoomBackup(file, room.id)} onRestoreCommitted={() => setDraft({})}>
            <h4>{t("room.backup.title")}</h4>
            {backupAvailable && inviteOnly && <p>{t("room.backup.inviteOnlyNote")}</p>}
          </BackupControls>}
          {can(room, "read") && <RoomChatExport messages={channel.messagesByRoom[room.id] ?? []} users={channel.state?.users ?? []} profiles={channel.profiles}>
            {/* A member finds nothing else here, so the section's own title names it. */}
            {can(room, "manage") && <h4>{t("room.chat.title")}</h4>}
          </RoomChatExport>}
        </section>}
        {leave && <section className="c3-settings-section" aria-labelledby={`${id}-leave`}>
          <h3 id={`${id}-leave`}>{t("room.action.leave")}</h3>
          <p>{t("room.settings.leaveScope")}</p>
          {leave}
        </section>}
        {/* What cannot be undone closes the page in its own group. */}
        {(canPurge || removable) && <section className="c3-settings-section" aria-labelledby={`${id}-removal`}>
          <h3 id={`${id}-removal`}>{t("room.settings.removalTab")}</h3>
          <div key={confirmationOwner}>
            {canPurge && <ChannelRemovalRow title={t("room.chat.history")} scope={t("room.chat.purgeScope")}
              label={t("room.chat.purge")} accessibleLabel={t("room.chat.purgeHistory")}
              question={t("room.chat.confirmPurgeHistory", { name: room.name })}
              busy={purging} disabled={!available || working}
              onConfirm={() => {
                setHistoryPurged(false);
                void historyAction.run(() => channel.purgeRoomHistory(room.id), () => setHistoryPurged(true),
                  { target: room.name, success: () => "room.chat.historyPurged" });
              }}>
              {historyPurged && <p role="status">{t("room.chat.historyPurged")}</p>}
              <ChannelSettingsError error={historyAction.error} />
            </ChannelRemovalRow>}
            {removable && <ChannelRoomRemoval key={deleteQuestion} deleteData={deleteData} question={t(deleteQuestion, { name: room.name })}
              busy={removing} disabled={!connected || working || removalPending} onDelete={() => { void onDelete(deleteData); }} />}
          </div>
        </section>}
        <ChannelSettingsError error={removalError ?? null} />
      </div>
    </div>
    {can(room, "manage") && <ChannelSettingsActions>
      <RoomFormActions form={`${id}-room-form`} canSave={canSave} busy={busy} closeOnly={backupBusy} onCancel={() => sheet.current?.close()} />
    </ChannelSettingsActions>}
  </ChannelSettingsDialog>;
}
