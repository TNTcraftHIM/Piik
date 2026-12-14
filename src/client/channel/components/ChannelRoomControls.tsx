import { DisclosureSummary } from "../../components/living/primitives";
import { memberName } from "../member-name";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { ForwardingLimit } from "./ChannelForwardingSettings";
import { AudioBitrateControl } from "../../components/living/QualityPresets";
import { Glyph } from "../../ui/icons";
import { joinCompleteSentences, useCopy, type Copy, type CopyKey } from "../../ui/copy";
import { downloadBlob } from "../../lib/download";
import { formatChatTranscript } from "../../lib/room-chat-export";
import { can, type ChannelMessage, type ChannelUser, type ChannelRoom, type RoomCreationPolicy } from "../protocol";
import { MAX_ROOM_PASSWORD_UNITS } from "../../../shared/core-limits";
import { RoomCreationInterrupted, roomCreationPolicyFor, roomDraft, roomSettings, roomSettingsPatch, type RoomDraft } from "../room-creation";
import { diagnoseChannelFact } from "../../ui/diagnosis";
import { channelErrorPresentation } from "../../ui/error-presentation";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsError, ChannelSettingsTabs } from "./ChannelSettingsDialog";
import { useSettingsAction, useSubmittedForm, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { ChannelIdentityFields } from "./ChannelIdentity";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import "./channel-room-controls.css";
import { BackupControls, RoomRestoreResult } from "./BackupControls";
import { roomRestoreRecovery, type RoomRestoreRecovery, type NativeRoomOpenReason } from "../hosting-api";
import { messageAuthorName, messageUsers, requiredForwarding, userProfile } from "../presentation";
import { fileSize, type AttachmentLimits } from "../attachments";
import { protectRoomComposition, useRoomFormFocus } from "./room-form-interaction";
import { readBrowserRoomPersistence } from "../browser-room-persistence";

type ChatAuthor = Pick<ChannelUser, "id" | "name">;

export function RoomChatExport({ messages, users, profiles }: {
  messages: readonly ChannelMessage[]; users: readonly ChatAuthor[]; profiles?: ReadonlyMap<string, ChatAuthor>;
}) {
  const { t } = useCopy();
  const hasText = messages.some(message => message.text);
  return <section className="c3-room-transcript" aria-label={t("room.chat.title")}>
    <p>{t("room.chat.exportNote")}</p>
    {messages.length === 0 && <p role="status">{t("room.chat.nothingLoaded")}</p>}
    <ChannelAction icon="save" quiet label={t("room.chat.export")}
      disabled={!hasText} onClick={() => {
        const authors = messageUsers(users, profiles);
        const text = formatChatTranscript(messages.filter(message => message.text).map(message => ({
          occurredAt: message.time,
          sender: { displayName: messageAuthorName(message, authors) },
          payload: { kind: "chat" as const, text: message.text },
        })));
        downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }),
          `piik-chat-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
      }} />
  </section>;
}

function RoomForwardingDefault({ value, disabled, onChange }: { value: number | null; disabled: boolean; onChange(value: number | null): void }) {
  const { t } = useCopy();
  return <div className="lr-door-group c3-relay-limit">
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
    <h3>{t("room.transit.title")}</h3>
    <label className="c3-check"><input type="checkbox" checked={enabled ?? relay.enabled} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />{t("room.transit.allow")}</label>
    <p>{kinds ? t("room.transit.required", { kinds }) : t("room.transit.note")}</p>
    {!relay.available && <p role="status">{t("room.transit.unavailable")}</p>}
  </section>;
}

function RoomForm({ id, formRef, disabled, canSave, hidden, onSave, children }: {
  id?: string; formRef?: Ref<HTMLFormElement>; disabled: boolean; canSave: boolean; hidden?: boolean; onSave(): Promise<unknown> | void; children: ReactNode;
}) {
  const restoreField = useRoomFormFocus(disabled);
  return <form ref={formRef} id={id} className="c3-room-form" noValidate={hidden} onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!canSave) return;
    if (!hidden && event.currentTarget.checkValidity?.() === false) {
      event.currentTarget.reportValidity?.();
      return;
    }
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

function RoomIdentityAndAccess({ room, onOpenRoom, value, onChange: change, inviteOnly, disabled, imageBusy, onImageBusyChange, nameRef }: {
  room?: ChannelRoom; onOpenRoom?(): void; value: RoomDraft; onChange(value: Partial<RoomDraft>): void; inviteOnly: boolean;
  disabled: boolean; imageBusy: boolean; onImageBusyChange(value: boolean): void;
  nameRef?: Ref<HTMLInputElement>;
}) {
  const { t } = useCopy();
  const { name, icon, access, hidden, password, removePassword } = value;
  const id = useId();
  return <>
    <ChannelIdentityFields name={name} icon={icon} label={t("room.settings.name")} nameRef={nameRef} selectInitialName={!room}
      roomPicture={{ value: value.picture !== undefined ? value.picture : !room || room.reading ? room?.picture ?? null : undefined,
        onOpenRoom: room && can(room, "read") ? onOpenRoom : undefined, onChange: picture => change({ picture }) }}
      disabled={disabled} onName={name => change({ name })} onIcon={icon => change({ icon })} imageBusy={imageBusy} onImageBusyChange={onImageBusyChange} />
    {inviteOnly ? <p>{t(roomAccessNoteKey("invite_only"))}</p> : <>
      <div className="c3-setting-row">
        <div><span id={`${id}-access`} className="c3-setting-name">{t("room.settings.admission")}</span>
          <p id={`${id}-access-note`}>{t(roomAccessNoteKey(access))}</p></div>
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

function RoomCreationForm({ formId, channel, inviteOnly, creation, disabled, canLoadCopy, canSave, onChange, onImageBusyChange, onRemoveCopy, onInspectCopy, onSave }: {
  formId: string; channel: ChannelController; inviteOnly: boolean; creation: RoomCreationState;
  disabled: boolean; canLoadCopy: boolean; canSave: boolean;
  onChange(fields: Partial<RoomDraft>): void; onImageBusyChange(busy: boolean): void;
  onRemoveCopy(): void; onInspectCopy(file: File): void; onSave(): Promise<void>;
}) {
  const { t } = useCopy();
  const input = useRef<HTMLInputElement>(null);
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
      <details className="c3-settings-details">
        <DisclosureSummary><span>{t("room.relay.default")}</span><span className="c3-settings-value">{draft.relayCapacity ?? t("channel.forwarding.auto")}</span></DisclosureSummary>
        <RoomForwardingDefault value={draft.relayCapacity} disabled={disabled} onChange={relayCapacity => onChange({ relayCapacity })} />
      </details>
    </RoomForm>
    <div className="c3-room-copy-source">
      <input ref={input} type="file" accept=".zip,application/zip" hidden onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = "";
        if (file && canLoadCopy) onInspectCopy(file);
      }} />
      <ChannelAction icon="copy" quiet label={t("room.copy.load")}
        disabled={!canLoadCopy} busy={inspecting} onClick={() => input.current?.click()} />
    </div>
  </div>;
}

export function defaultRoomName(self: ChannelUser, t: Copy["t"]): string {
  return t("room.create.defaultName", { name: memberName(self.id, self.name) });
}

/** Creation inputs follow the person; a submitted restore keeps its result owner. */
export function ChannelRoomCreateDialog({ channel, initialInterruption = null, creationPolicy, onCreated, onClose, onClosedOutcome }: {
  channel: ChannelController; onClosedOutcome?: ClosedFormOutcome; initialInterruption?: RoomCreationInterrupted | null; creationPolicy: RoomCreationPolicy; onCreated(id: string): void; onClose(): void;
}) {
  const { t } = useCopy();
  const owner = JSON.stringify([channel.state?.channel.id, channel.self?.id]);
  const formId = useId();
  const formResult = useSubmittedForm(true, onClose, onClosedOutcome);
  const [completed, setCompleted] = useState<"uncached" | "restored-uncached" | RoomRestoreRecovery | RoomCreationInterrupted | null>(initialInterruption);
  const interrupted = completed instanceof RoomCreationInterrupted ? completed : null;
  const [restoreStarted, setRestoreStarted] = useState(false);
  const showCreateForm = !completed && creationPolicy !== "owner_only";
  const { error, run } = useSettingsAction(showCreateForm, owner);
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
  const canLoadCopy = connected && !busy && !backupBusy && !creation.inspecting && !creation.creating && !creation.imageBusy;
  const formDisabled = !connected || busy || creation.inspecting || (creation.copy !== null && backupBusy);
  const canSave = !!creation.draft.name.trim() && !formDisabled && !creation.creating && !creation.imageBusy;
  const title = t("room.action.create");
  const interruptedRoomId = interrupted?.roomId;
  const recovered = interruptedRoomId && connected && channel.state?.channel.rooms.some(room =>
    room.id === interruptedRoomId && can(room, "read") && room.available);
  return <ChannelSettingsDialog connection={channel.connection} title={title} compact error={error} onClose={formResult.close}>
      <div className="c3-settings-panels">
        {interrupted ? <div className="c3-backup-confirm">
          <p role="status">{recovered ? t("room.create.recovered") : channelErrorPresentation(interrupted.message, t).message}</p>
          {recovered && <ChannelAction icon="couch" primary label={t("room.create.openRecovered")} onClick={() => {
            onCreated(interruptedRoomId);
            onClose();
          }} />}
        </div> : completed ? <RoomRestoreResult onClose={formResult.close}
          unconfirmed={completed === "room_restore_unconfirmed" || completed === "room_restore_acceptance_unconfirmed"}
          message={completed === "room_restore_unconfirmed" || completed === "room_restore_acceptance_unconfirmed" ? channelErrorPresentation(completed, t).message ?? ""
            : t(completed === "room_restored_connection_failed" ? "room.create.reconnect"
            : completed === "restored-uncached" ? "room.create.restoredUncached" : "room.create.createdUncached")} />
        : <>
        {creationPolicy === "owner_only" ? !restoreStarted && <div className="c3-backup-confirm">
          <p role="status">{t("channel.previewPage.ownerCreatesRooms")}</p>
          <ChannelAction icon="x" quiet label={t("common.cancel")} onClick={onClose} />
        </div> : <RoomCreationForm key={owner} formId={formId} channel={channel} inviteOnly={inviteOnly}
          creation={creation} disabled={formDisabled} canLoadCopy={canLoadCopy} canSave={canSave}
          onChange={fields => setCreation(previous => ({ ...previous, draft: { ...previous.draft, ...fields } }))}
          onImageBusyChange={setImageBusy}
          onRemoveCopy={() => setCreation(previous => ({ ...previous, copy: null }))}
          onInspectCopy={file => {
            void run(async signal => {
              setCreation(previous => ({ ...previous, inspecting: true }));
              try { return await channel.inspectRoomCopy(file); }
              finally { if (!signal.aborted) setCreation(previous => ({ ...previous, inspecting: false })); }
            }, ({ settings: info, retainedFileCount }) => {
              setCreation(previous => ({
                ...previous, copy: { file, retainedFileCount },
                draft: { ...roomDraft(), ...info, name: info.name ?? "", icon: info.icon ?? "couch", access: "private", password: "", hidden: false },
              }));
            });
          }}
          onSave={() => {
            const settings = roomSettings(creation.draft, inviteOnly);
            const file = creation.copy?.file;
            return run(async signal => {
              setCreation(previous => ({ ...previous, creating: true }));
              try {
                return await formResult.submit(settings.name, async () => file
                  ? channel.importRoomCopy(file, settings)
                  : { roomId: await channel.createRoom(settings, () => !signal.aborted), cached: true },
                  result => result.cached ? undefined : "room.create.createdUncached");
              } catch (error) {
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
            });
          }} />}
        {(canRestore || restoreStarted) && <details className="c3-settings-details c3-room-restore"><DisclosureSummary>{t("room.backup.restore")}</DisclosureSummary>
          {inviteOnly && <p>{t("room.backup.inviteOnlyNote")}</p>}
          <BackupControls fileOwner={owner} onClose={formResult.close} available={canRestore} disabled={!canRestore || !connected || busy} busy={backupBusy} replacing={false}
            onRecovery={setCompleted} onRestore={file => { setRestoreStarted(true); return formResult.submit(file.name, () => channel.restoreRoomBackup(file),
              result => result.cached ? "channel.backupControls.roomRestored" : "channel.backupControls.roomRestoredWithoutFiles"); }} onRestored={result => {
              if (!result) return;
              onCreated(result.roomId);
              if (result.cached) onClose(); else setCompleted("restored-uncached");
            }} />
        </details>}
        </>}
      </div>
      {showCreateForm && <ChannelSettingsActions><RoomFormActions form={formId} canSave={canSave} busy={creation.creating}
        closeOnly={restoreStarted} createLabel={t(creation.copy ? "room.copy.create" : "room.action.create")} onCancel={formResult.close} /></ChannelSettingsActions>}
    </ChannelSettingsDialog>;
}

interface RoomSettingsProps {
  channel: ChannelController; room: ChannelRoom; initialTask?: RoomSettingsTask; onOpenRoom?(): void; onClose(): void; onClosedOutcome?: ClosedFormOutcome;
  onDelete(deleteData: boolean): Promise<void>; onLeave?(): Promise<void>; removalError?: string | null; removing?: boolean;
}
/** One dialog instance manages the requested room independently of room navigation. */
export function ChannelRoomSettingsDialog(props: RoomSettingsProps) {
  return <RoomSettings key={props.room.id} {...props} />;
}
type RoomSettingsTask = "room" | "relay" | "data";

function RoomCopyExport({ channel, roomId, includeFiles, disabled, busy }: {
  channel: ChannelController; roomId: string; includeFiles: boolean; disabled: boolean; busy: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [includeRoomInfo, setIncludeRoomInfo] = useState(true);
  const [exporting, setExporting] = useState(false);
  return <section className="c3-backup-controls">
    <h3>{t("room.copy.title")}</h3>
    <p>{t("room.copy.exportNote")}</p>
    <label className="c3-check"><input type="checkbox" checked={includeRoomInfo} disabled={disabled || busy}
      onChange={event => setIncludeRoomInfo(event.target.checked)} />
      {t("room.copy.includeSettings")}</label>
    <ChannelAction icon="save" quiet label={t("room.copy.export")} disabled={disabled || busy} busy={exporting}
      onClick={() => { setExporting(true); void run(signal => channel.exportRoomCopy(roomId, includeRoomInfo, includeFiles, signal), blob => downloadBlob(blob, "piik-room-copy.zip"))
        .finally(() => setExporting(false)); }} />
    <ChannelSettingsError error={error} />
  </section>;
}

function RoomMemberAccess({ channel, room, userId, disabled }: {
  channel: ChannelController; room: ChannelRoom; userId: string; disabled: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const member = memberName(userId, userProfile(channel.state, channel.profiles, userId)?.name, true);
  return <div className="c3-room-member">
    <div className="c3-room-member-action">
      <span>{member}</span>
      <ChannelInlineConfirm size="dense" label={t("room.settings.revokeAccess")}
        question={t("room.settings.confirmRevokeAccess", { member, room: room.name })}
        busy={channel.pending.has(`revoke:${room.id}:${userId}`)} disabled={disabled}
        onConfirm={() => { void run(() => channel.revokeRoomAccess(room.id, userId)); }} />
    </div>
    <ChannelSettingsError error={error} showHelp={false} />
    {error && <ChannelDiagnosisHelp diagnosis={{ topic: "manageRoom" }} />}
  </div>;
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

function NativeRoomOpenNotice({ channel, roomId, operator, serverHosted = false }: {
  channel: ChannelController; roomId: string; operator: "app" | "domain"; serverHosted?: boolean;
}) {
  const { t, lang } = useCopy();
  const read = channel.nativeRoomOpenFailure;
  const [reason, setReason] = useState<NativeRoomOpenReason>();
  useEffect(() => {
    const controller = new AbortController();
    void read(roomId, operator, controller.signal).then(value => {
      if (!controller.signal.aborted) setReason(value);
    }).catch(() => {});
    return () => controller.abort();
  }, [read, roomId, operator]);
  const diagnosis = reason && diagnoseChannelFact({ area: "roomOpen", failure: reason });
  if (!diagnosis) return null;
  return <div className="c3-settings-offline" role="status">
    <strong>{t(operator === "app" ? "room.unopened.localOperator" : serverHosted ? "room.unopened.siteServer" : "room.unopened.domainOperator")}</strong>
    <p>{joinCompleteSentences(lang, [t(diagnosis.message), diagnosis.next && t(diagnosis.next)])}</p>
  </div>;
}

function RoomSettings({ channel, room, initialTask, onOpenRoom, onClose, onDelete, onLeave, removalError, removing: removalPending, onClosedOutcome }: RoomSettingsProps) {
  const { t, lang } = useCopy();
  const id = useId();
  const { error, run } = useSettingsAction();
  const formResult = useSubmittedForm(true, onClose, onClosedOutcome);
  const [cacheCleared, setCacheCleared] = useState(false);
  const cacheAction = useSettingsAction();
  const historyAction = useSettingsAction();
  const [draft, setDraft] = useState<Partial<RoomDraft>>({});
  const networkPanel = useRef<HTMLElement>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [task, setTask] = useState<RoomSettingsTask>(initialTask ?? (can(room, "manage") ? "room" : "relay"));
  const [backupAvailable, setBackupAvailable] = useState(false);
  const [includeFiles, setIncludeFiles] = useState(true);
  const [fileLimits, setFileLimits] = useState<AttachmentLimits | null>(null);
  useEffect(() => {
    let current = true; setBackupAvailable(false); setFileLimits(null);
    if (task === "data" && can(room, "manage")) void channel.roomBackupAvailable(room.id).then(value => {
      if (!current) return;
      setBackupAvailable(value);
      if (value && room.available) void channel.attachments.limits().then(limits => { if (current) setFileLimits(limits); }).catch(() => {});
    });
    return () => { current = false; };
  }, [task, room.id, can(room, "manage"), room.available, room.delivery?.bindingId, channel.sessionId, channel.appConnected, channel.connection, channel.roomBackupAvailable, channel.attachments]);
  const connected = channel.connection === "connected";
  const site = channel.state?.channel;
  const serverHosted = site?.hostingMode === "hosted";
  const browserHostsRoom = can(room, "manage") && !!channel.sessionId && room.delivery?.hostSessionId === channel.sessionId;
  const removable = can(room, "remove");
  // The site deletes what it holds. A room on its maker's device is deleted there by its maker; anyone else only removes it from this site.
  const deleteData = serverHosted || room.available && can(room, "manage");
  const deleteQuestion = serverHosted ? "room.settings.confirmHostedDelete" :
    deleteData ? "room.settings.confirmDelete" : "room.settings.confirmRemove";
  const canPurge = can(room, "moderate");
  const inviteOnly = !!site && roomCreationPolicyFor(site, room.creatorId) === "invite_only";
  const openFailure = channel.roomOpenFailures.get(room.id);
  const diagnosis = openFailure && diagnoseChannelFact({ area: "roomOpen", failure: openFailure });
  const inspectNative = connected && can(room, "read") && !room.available && !!channel.self;
  const available = connected && room.available;
  const busy = channel.pending.has(`room:${room.id}`);
  const backupBusy = channel.pending.has("room-backup");
  const removing = channel.pending.has(`delete:${room.id}`);
  const purging = channel.pending.has(`clear-history:${room.id}`);
  const clearingCache = channel.pending.has(`clear-local-cache:${room.id}`);
  const leaving = !!channel.self && channel.pending.has(`revoke:${room.id}:${channel.self.id}`);
  const working = busy || removing || leaving;
  const members = room.members?.filter(userId => userId !== room.creatorId) ?? [];
  const [membersError, setMembersError] = useState(false);
  useEffect(() => {
    let current = true; setMembersError(false);
    if (can(room, "manage") && room.members?.length) void channel.loadProfiles(room.members).catch(() => { if (current) setMembersError(true); });
    return () => { current = false; };
  }, [room.id, room.members, can(room, "manage"), channel.loadProfiles, channel.connection]);
  const roomPanel = useRef<HTMLElement>(null);
  const roomForm = useRef<HTMLFormElement>(null);
  const networkForm = useRef<HTMLFormElement>(null);
  const roomName = useRef<HTMLInputElement>(null);
  const value = { ...roomDraft(room), ...draft };
  const disabled = !available || working;
  const change = (fields: Partial<RoomDraft>) => setDraft(previous => ({ ...previous, ...fields }));
  const changes = roomSettingsPatch(draft, room, inviteOnly);
  const changed = Object.keys(changes).length > 0;
  const canSave = !disabled && !imageBusy;
  const revealInvalid = (panel: "room" | "relay", target: () => HTMLInputElement | null | undefined, formElement: () => HTMLFormElement | null) => {
    setTask(panel);
    requestAnimationFrame(() => {
      const field = target();
      if (field) {
        field.focus();
        field.reportValidity?.();
      } else {
        formElement()?.reportValidity?.();
      }
    });
  };
  const form = { disabled, canSave, onSave: () => {
    if (!value.name.trim()) {
      if (value.name) change({ name: "" });
      revealInvalid("room", () => roomName.current, () => roomForm.current);
      return;
    }
    const invalidRoom = roomPanel.current?.querySelector<HTMLInputElement>("input:invalid");
    if (invalidRoom || roomForm.current?.checkValidity?.() === false) {
      revealInvalid("room", () => roomPanel.current?.querySelector<HTMLInputElement>("input:invalid"), () => roomForm.current);
      return;
    }
    const invalidNetwork = networkPanel.current?.querySelector<HTMLInputElement>("input:invalid");
    if (invalidNetwork || networkForm.current?.checkValidity?.() === false) {
      revealInvalid("relay", () => networkPanel.current?.querySelector<HTMLInputElement>("input:invalid"), () => networkForm.current);
      return;
    }
    return Object.keys(changes).length ? run(() => formResult.submit(room.name, () => channel.updateRoom(room.id, changes)), onClose) : onClose();
  } };
  const tasks = [
    ...(can(room, "manage") || removable ? [{ value: "room", label: t("room.settings.roomTab"), icon: "couch" } as const] : []),
    ...(can(room, "read") && can(room, "manage") ? [{ value: "relay", label: t("room.settings.connectionTab"), icon: "branch" } as const] : []),
    ...(can(room, "read") || can(room, "manage") ? [{ value: "data", label: t("room.settings.recordsTab"), icon: "save" } as const] : []),
  ];
  const selected = tasks.some(value => value.value === task) ? task : tasks[0]?.value;
  // One task is not a choice: its panel stands alone, without a tab strip.
  const panel = (value: RoomSettingsTask) => tasks.length > 1 ? { role: "tabpanel", "aria-labelledby": `${id}-${value}-tab` } : {};
  const formTab = selected === "room" || selected === "relay";
  const leave = onLeave && room.available && can(room, "leave") && <section className="c3-room-removal">
    <ChannelInlineConfirm icon="signOut" label={t("room.action.leave")}
      question={t("room.settings.confirmLeave", { name: room.name })}
      busy={leaving} disabled={!connected || working || removalPending || purging || clearingCache}
      onConfirm={() => { void onLeave(); }} />
  </section>;
  return <ChannelSettingsDialog connection={!room.available && (can(room, "read") || can(room, "manage")) ? undefined : channel.connection} title={room.name} caption={t("room.settings.title")} compact error={error} onClose={formResult.close}>
    <div className="c3-settings-body">
      {tasks.length > 1 && <ChannelSettingsTabs<RoomSettingsTask> id={id} label={t("room.settings.title")} tasks={tasks} selected={selected ?? "room"} onSelect={setTask} />}
      <div className="c3-settings-panels">
        {!can(room, "read") && !can(room, "manage") ? <p className="c3-settings-offline">{t("room.settings.notInRoom")}</p>
        : !room.available && (diagnosis ? <div className="c3-settings-offline" role="status">
          {joinCompleteSentences(lang, [t(diagnosis.message), diagnosis.next && t(diagnosis.next)])} <ChannelDiagnosisHelp diagnosis={diagnosis} />
        </div> : <p className="c3-settings-offline">{can(room, "manage")
          ? t(serverHosted ? "room.settings.offlineHostedManager" : "room.settings.offlineManager")
          : t(channel.messagesByRoom[room.id]?.length ? "room.offline.retained" : "room.offline.empty")}</p>)}
        {inspectNative && !serverHosted && channel.self?.id === room.creatorId && channel.appConnected &&
          <NativeRoomOpenNotice key={JSON.stringify(["app", site?.id, channel.self?.id, channel.sessionId, channel.appPort])}
            channel={channel} roomId={room.id} operator="app" />}
        {inspectNative && (can(site, "manage_site") || serverHosted && channel.self?.id === room.creatorId) &&
          <NativeRoomOpenNotice key={JSON.stringify(["domain", site?.id, channel.self?.id, channel.sessionId, serverHosted])}
            channel={channel} roomId={room.id} operator="domain" serverHosted={serverHosted} />}
        {(can(room, "manage") || removable) && <section ref={roomPanel} id={`${id}-room`} {...panel("room")} hidden={selected !== "room"}>
          {can(room, "manage") && <RoomForm formRef={roomForm} id={`${id}-room-form`} hidden={selected !== "room"} {...form}>
            <RoomIdentityAndAccess room={room} onOpenRoom={onOpenRoom} value={value} onChange={change} inviteOnly={inviteOnly} disabled={disabled}
              nameRef={roomName} imageBusy={imageBusy} onImageBusyChange={setImageBusy} />
            {room.available && <p>{t(roomHostingNoteKey(channel, room))}</p>}
          </RoomForm>}
          {can(room, "manage") && room.access === "private" && members.length > 0 && <details className="c3-room-members">
            <DisclosureSummary>{t("room.settings.members")}</DisclosureSummary>
            {members.map(userId => <RoomMemberAccess key={userId}
              channel={channel} room={room} userId={userId} disabled={!available || working} />)}
            {membersError && <p role="status">{t("room.settings.profilesFailed")}</p>}
          </details>}
          {selected === "room" && leave}
          {removable && <section className="c3-room-removal">
            {selected === "room" && <ChannelInlineConfirm key={deleteQuestion}
              label={t(deleteData ? "room.action.delete" : "room.action.remove")}
              question={t(deleteQuestion, { name: room.name })}
              busy={removing} disabled={!connected || working || removalPending}
              onConfirm={() => { void onDelete(deleteData); }} />}
          </section>}
        </section>}
        {can(room, "read") && can(room, "manage") && <section ref={networkPanel} id={`${id}-relay`} {...panel("relay")} hidden={selected !== "relay"}>
          <RoomForm formRef={networkForm} id={`${id}-relay-form`} hidden={selected !== "relay"} {...form}>
            <RoomForwardingDefault value={value.relayCapacity} disabled={disabled} onChange={relayCapacity => change({ relayCapacity })} />
            <AudioBitrateControl purpose="voice" value={value.voiceBitrate ?? room.voiceBitrate}
              disabled={disabled} onChange={voiceBitrate => change({ voiceBitrate })} />
            <ServiceTransit room={room} enabled={draft.allowServiceRelay} disabled={disabled} onChange={allowServiceRelay => change({ allowServiceRelay })} />
          </RoomForm>
        </section>}
        {(can(room, "read") || can(room, "manage")) && <section id={`${id}-data`} {...panel("data")} hidden={selected !== "data"}>
          {selected === "data" && browserHostsRoom && <BrowserRoomPersistence />}
          {can(room, "manage") && backupAvailable && room.available && <section className="c3-backup-controls">
            <h3>{t("room.backup.title")}</h3>
            <label className="c3-check"><input type="checkbox" checked={includeFiles} disabled={!available || working}
              onChange={event => setIncludeFiles(event.target.checked)} />{t("room.backup.includeFiles")}</label>
            <p>{t("room.backup.fileScope")}</p>
            {fileLimits && <p>{t("room.backup.fileLimits", { count: String(fileLimits.maxRetainedFiles), size: fileSize(fileLimits.maxRetainedBytes) })}</p>}
          </section>}
          {can(room, "manage") && backupAvailable && room.available && <RoomCopyExport channel={channel} roomId={room.id} includeFiles={includeFiles}
            disabled={!available || busy || removing} busy={backupBusy} />}
          {can(room, "manage") && backupAvailable && !room.available && <h3>{t("room.backup.title")}</h3>}
          {can(room, "manage") && backupAvailable && inviteOnly && <p>{t("room.backup.inviteOnlyNote")}</p>}
          {can(room, "manage") && <BackupControls onClose={formResult.close} available={backupAvailable} disabled={!connected || busy || removing || !backupAvailable}
            busy={backupBusy} onExport={room.available ? signal => channel.exportRoomBackup(room.id, includeFiles, signal) : undefined}
            onRestore={file => formResult.submit(room.name, () => channel.restoreRoomBackup(file, room.id),
              result => result.cached ? "channel.backupControls.roomRestored" : "channel.backupControls.roomRestoredWithoutFiles")} onRestoreCommitted={() => setDraft({})} />}
          {can(room, "read") && <RoomChatExport messages={channel.messagesByRoom[room.id] ?? []} users={channel.state?.users ?? []} profiles={channel.profiles} />}
          {can(room, "read") && <section className="c3-room-removal">
            <p>{t("room.settings.localCacheScope")}</p>
            {selected === "data" && <ChannelInlineConfirm label={t("room.settings.clearLocalCache")}
              question={t("room.settings.confirmClearLocalCache", { name: room.name })}
              busy={clearingCache} disabled={working || purging}
              onConfirm={() => {
                setCacheCleared(false);
                void cacheAction.run(() => formResult.submit(room.name, () => channel.clearLocalRoomCache(room.id), () => "room.cache.cleared"),
                  () => setCacheCleared(true));
              }} />}
            {cacheCleared && <p role="status">{t("room.cache.cleared")}</p>}
            <ChannelSettingsError error={cacheAction.error} />
          </section>}
          {canPurge && <section className="c3-room-removal">
            {selected === "data" && <ChannelInlineConfirm label={t("room.chat.purgeHistory")}
              question={t("room.chat.confirmPurgeHistory", { name: room.name })}
              busy={purging} disabled={!available || working}
              onConfirm={() => { void historyAction.run(() => channel.purgeRoomHistory(room.id)); }} />}
            <ChannelSettingsError error={historyAction.error} />
          </section>}
        </section>}
        {!removable && leave}
        <ChannelSettingsError error={removalError ?? null} />
      </div>
    </div>
    {can(room, "manage") && (formTab || changed) && <ChannelSettingsActions>
      <RoomFormActions form={`${id}-${formTab ? selected : "room"}-form`} canSave={canSave} busy={busy} closeOnly={backupBusy} onCancel={formResult.close} />
    </ChannelSettingsActions>}
  </ChannelSettingsDialog>;
}
