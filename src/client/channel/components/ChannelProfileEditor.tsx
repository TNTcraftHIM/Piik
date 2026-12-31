import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Tooltip } from "../../components/living/Tooltip";
import { Btn } from "../../components/living/primitives";
import { PawnSvg } from "../../components/living/Pawn";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { ChannelIdentityImageInput } from "./ChannelIdentity";
import { ChannelSettingsActions, ChannelSettingsDialog } from "./ChannelSettingsDialog";
import type { ChannelView } from "../types";
import type { ProfileUpdate } from "../protocol";
import { MAX_USER_NAME_UNITS } from "../../../shared/core-limits";
import { useSettingsAction } from "../../ui/use-settings-action";
import { protectFormComposition } from "../../ui/shortcut-key";
import { layerHistoryChange, openDialog } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import "./channel-profile-editor.css";

export function ChannelProfileEditor({ name, displayName, avatar, color, connection, profileReady, busy, onSave, userId, siteId, askUnnamedMemberName, roomName, settings, editLabel: customEditLabel, dialogTitle, hint, openRequested, onOpenRequestHandled }: {
  userId: string; siteId?: string; askUnnamedMemberName: boolean;
  /** The open room, which a first visit's question for a name leads into. */
  roomName?: string;
  /** In a folded rail the face stands for the settings, where `ProfileSettingsRow` is the first row. */
  settings?: { id?: string; label: string; onOpen(trigger: HTMLButtonElement): void };
  displayName: string;
  name: string; avatar: string | null; color: string; connection: ChannelView["connection"]; profileReady: boolean; busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>;
  editLabel?: string; dialogTitle?: string; hint?: string;
  /** Another place asked for the editor, such as this person's own card. */
  openRequested?: boolean; onOpenRequestHandled?(): void;
}) {
  const { t } = useCopy();
  const owner = useSurfaceDocument();
  const dismissed = useRef(false);
  const [open, setOpen] = useState<"edit" | "prompt" | null>(null);
  const disabled = connection !== "connected";
  const editable = !disabled && profileReady && !busy;
  const identityKey = siteId ? JSON.stringify([siteId, userId]) : null;
  const canPrompt = askUnnamedMemberName && editable && !name;
  useEffect(() => {
    if (!owner || open || !canPrompt || !identityKey || dismissed.current || readRoomPreferences("nicknamePromptDismissedByIdentity")[identityKey]) return;
    // The question waits behind a task that already holds the page.
    const promptWhenAvailable = () => {
      if (!owner.querySelector(openDialog)) setOpen(current => current ?? "prompt");
    };
    owner.addEventListener(layerHistoryChange, promptWhenAvailable);
    promptWhenAvailable();
    return () => owner.removeEventListener(layerHistoryChange, promptWhenAvailable);
  }, [owner, open, canPrompt, identityKey]);
  const dismissPrompt = () => {
    if (!identityKey || dismissed.current) return;
    dismissed.current = true;
    saveRoomPreferences({ nicknamePromptDismissedByIdentity: {
      ...readRoomPreferences("nicknamePromptDismissedByIdentity"), [identityKey]: true,
    } });
  };
  useEffect(() => {
    if (!openRequested) return;
    onOpenRequestHandled?.();
    setOpen(current => current ?? "edit");
  }, [openRequested]);
  const close = () => {
    if (open === "prompt" || (askUnnamedMemberName && !name)) dismissPrompt();
    setOpen(null);
  };
  const editLabel = customEditLabel ?? t("channel.profileEditor.editProfile");
  const face = <PawnSvg centered color={color} identity={userId} avatar={avatar ?? undefined} />;
  return <>
    <span className="c3-profile-editor">
      {settings ? <Tooltip text={settings.label}>
        <button id={settings.id} type="button" className="lr-btn is-dense is-quiet c3-profile-pawn" aria-label={settings.label} aria-haspopup="dialog"
          onClick={event => settings.onOpen(event.currentTarget)}>{face}</button>
      </Tooltip> : <Tooltip text={editLabel} overflow={{ text: displayName, selector: "strong" }} disabled={!!open}>
        <button type="button" className="lr-btn is-dense is-quiet c3-profile-name" disabled={disabled}
          aria-label={displayName !== editLabel ? `${displayName} ${editLabel}` : editLabel} aria-haspopup="dialog" aria-expanded={!!open}
          onClick={() => setOpen("edit")}>
          {face}
          <span className="c3-profile-label"><strong>{displayName}</strong></span>
        </button>
      </Tooltip>}
    </span>
    {open && <ProfileDialog connection={connection} prompt={open === "prompt"} roomName={open === "prompt" ? roomName : undefined} name={name} displayName={displayName} avatar={avatar} color={color} editable={editable}
      waiting={!disabled && !profileReady} busy={busy} onSave={onSave} onClose={close}
      title={dialogTitle} hint={hint}
      onSaved={unnamed => { if (askUnnamedMemberName && unnamed) dismissPrompt(); setOpen(null); }} />}
  </>;
}

/** The first row of a settings list says whose settings these are and leads to their profile, as a phone's settings do. */
export function ProfileSettingsRow({ name, hint, identity, color, avatar, disabled, onEdit }: {
  name: string; hint: string; identity: string; color: string; avatar: string | null; disabled?: boolean; onEdit(): void;
}) {
  return <button type="button" className="lr-disclosure-summary c3-settings-page-row c3-settings-profile-row" aria-haspopup="dialog"
    aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onEdit(); }}>
    <span className="c3-settings-page-glyph"><PawnSvg centered color={color} identity={identity} avatar={avatar ?? undefined} /></span>
    <span><strong>{name}</strong><small>{hint}</small></span>
    <Glyph name="pencil" size={16} />
  </button>;
}

function ProfileDialog({ connection, prompt, roomName, name, displayName, avatar, color, editable, waiting, busy, onSave, onSaved, onClose, title, hint }: {
  connection: ChannelView["connection"]; prompt: boolean; roomName?: string; name: string; displayName: string; avatar: string | null; color: string; editable: boolean; waiting: boolean; busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>; onSaved(unnamed: boolean): void; onClose(): void;
  title?: string; hint?: string;
}) {
  const { t } = useCopy();
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const [nameDraft, setDraft] = useState<string>(), [pictureDraft, setPicture] = useState<string | null>();
  const [preparing, setPreparing] = useState(false);
  const { error, run } = useSettingsAction();
  const draft = nameDraft ?? name;
  const picture = pictureDraft === undefined ? avatar : pictureDraft;
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  const dismissLabel = prompt ? { text: t("channel.profileEditor.skipNickname") } : "common.cancel" as const;
  const submitLabel = roomName ? "room.entry.enter" : "channel.profileEditor.saveProfile";
  return <ChannelSettingsDialog connection={connection} compact closeDisabled={busy} error={error} onClose={onClose} caption={roomName}
    title={title ?? t(prompt ? "channel.profileEditor.chooseNickname" : "channel.profileEditor.editProfile")}>
    <form id={id} className="c3-settings-panels c3-profile-form" onSubmit={event => {
      event.preventDefault();
      if (!editable || preparing) return;
      const trimmed = draft.trim();
      const changedName = trimmed === name ? undefined : trimmed;
      if (changedName === undefined && pictureDraft === undefined) { onSaved(!trimmed); return; }
      void run(() => onSave({ name: changedName, avatar: pictureDraft }), () => onSaved(!trimmed));
    }} onKeyDownCapture={protectFormComposition}>
      <label className="c3-field-label" htmlFor={`${id}-name`}>{t("channel.profileEditor.nickname")}</label>
      <input className="c3-input" ref={input} id={`${id}-name`} name="nickname" maxLength={MAX_USER_NAME_UNITS} autoComplete="nickname"
        placeholder={!name ? displayName : undefined}
        value={draft} onChange={event => setDraft(event.target.value)} disabled={!editable} />
      <div className="c3-profile-picture" style={{ "--profile-color": color } as CSSProperties}>
        <ChannelIdentityImageInput round value={picture} onChange={setPicture} disabled={!editable}
          busy={preparing} onBusyChange={setPreparing}
          fallbackPreview={<span className="c3-profile-preview"><PawnSvg color={color} /></span>} />
      </div>
      {waiting && <p className="c3-profile-status" role="status">{t("channel.profileEditor.waitingForProfile")}</p>}
      {hint && <p className="c3-profile-status">{hint}</p>}
    </form>
    <ChannelSettingsActions>
      <Btn icon="x" size="compact" quiet title={dismissLabel} cap={dismissLabel} disabled={busy} onClick={onClose} />
      <Btn icon={roomName ? "door" : "check"} type="submit" form={id} size="compact" tone="primary" title={submitLabel} cap={submitLabel}
        busy={busy} disabled={!editable || preparing} />
    </ChannelSettingsActions>
  </ChannelSettingsDialog>;
}
