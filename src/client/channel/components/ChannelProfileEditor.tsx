import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Tooltip } from "../../components/living/Tooltip";
import { Btn } from "../../components/living/primitives";
import { PawnSvg } from "../../components/living/Pawn";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { ChannelIdentityImageInput } from "./ChannelIdentity";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { MAX_USER_NAME_UNITS, type ProfileUpdate } from "../protocol";
import { useSettingsAction } from "../../ui/use-settings-action";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import { memberName } from "../member-name";
import "./channel-profile-editor.css";

/**
 * A name and a picture are typed, previewed and saved, so they are edited in the named task
 * surface and leave it only by Save, Cancel or Close. A card that a press elsewhere dismisses is
 * for a choice made and left: it would drop a half-written name without a word.
 */
export function ChannelProfileEditor({ name, avatar, color, disabled, profileReady, busy, onSave, userId, siteId, askUnnamedMemberName, triggerStyle }: {
  userId: string; siteId?: string; askUnnamedMemberName: boolean; triggerStyle: "name" | "pencil" | "pawn";
  name: string; avatar: string | null; color: string; disabled: boolean; profileReady: boolean; busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>;
}) {
  const { t } = useCopy();
  const trigger = useRef<HTMLButtonElement>(null);
  const dismissed = useRef(false);
  // "prompt" is the site's own question to a member without a name; "edit" is the member's press.
  const [open, setOpen] = useState<"edit" | "prompt" | null>(null);
  const editable = !disabled && profileReady && !busy;
  const identityKey = siteId ? JSON.stringify([siteId, userId]) : null;
  const canPrompt = askUnnamedMemberName && editable && !name;
  useEffect(() => {
    if (!canPrompt || !identityKey || dismissed.current || readRoomPreferences("nicknamePromptDismissedByIdentity")[identityKey]) return;
    // The question waits behind a task that already holds the page.
    if (trigger.current?.ownerDocument.querySelector("dialog:modal")) return;
    setOpen(current => current ?? "prompt");
  }, [canPrompt, identityKey]);
  const dismissPrompt = () => {
    if (!identityKey || dismissed.current) return;
    dismissed.current = true;
    saveRoomPreferences({ nicknamePromptDismissedByIdentity: {
      ...readRoomPreferences("nicknamePromptDismissedByIdentity"), [identityKey]: true,
    } });
  };
  const close = () => {
    // Leaving the question unanswered is an answer: the site does not ask this member again.
    if (open === "prompt" || (askUnnamedMemberName && !name)) dismissPrompt();
    setOpen(null);
  };
  const editLabel = t("channel.profileEditor.editProfile");
  const displayName = memberName(userId, name);
  const hint = triggerStyle === "name"
    ? { text: editLabel, overflow: { text: displayName, selector: "strong" } }
    : { kind: "hint-rename" as const, text: editLabel };
  return <>
    <span className="c3-profile-editor">
      <Tooltip {...hint} disabled={!!open}>
        <button ref={trigger} type="button" className={"lr-btn is-dense is-quiet c3-profile-" + triggerStyle} disabled={disabled}
          aria-label={triggerStyle === "name" ? undefined : editLabel} aria-haspopup="dialog" aria-expanded={!!open}
          onClick={() => setOpen("edit")}>
          {triggerStyle === "name" ? <strong>{displayName}</strong> : triggerStyle === "pawn"
            ? <PawnSvg centered color={color} identity={userId} avatar={avatar ?? undefined} /> : <Glyph name="pencil" />}
        </button>
      </Tooltip>
    </span>
    {open && <ProfileDialog prompt={open === "prompt"} name={name} avatar={avatar} color={color} editable={editable}
      waiting={!disabled && !profileReady} busy={busy} onSave={onSave} onClose={close}
      onSaved={unnamed => { if (askUnnamedMemberName && unnamed) dismissPrompt(); setOpen(null); }} />}
  </>;
}

/** One opening owns its drafts: they begin from the saved profile and end with the dialog. */
function ProfileDialog({ prompt, name, avatar, color, editable, waiting, busy, onSave, onSaved, onClose }: {
  prompt: boolean; name: string; avatar: string | null; color: string; editable: boolean; waiting: boolean; busy: boolean;
  onSave(profile: ProfileUpdate): Promise<void>; onSaved(unnamed: boolean): void; onClose(): void;
}) {
  const { t } = useCopy();
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(name), [pictureDraft, setPicture] = useState<string | null>();
  const [preparing, setPreparing] = useState(false);
  const { error, run } = useSettingsAction();
  const picture = pictureDraft === undefined ? avatar : pictureDraft;
  // The name is what this surface asks first, so typing starts there once the dialog is shown.
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  const dismissLabel = prompt ? { text: t("channel.profileEditor.skipNickname") } : "common.cancel" as const;
  return <ChannelSettingsDialog compact className="c3-profile-dialog" error={error} onClose={onClose}
    title={t(prompt ? "channel.profileEditor.chooseNickname" : "channel.profileEditor.editProfile")}>
    <form className="c3-settings-panels c3-profile-form" onSubmit={event => {
      event.preventDefault();
      if (!editable || preparing) return;
      const trimmed = draft.trim();
      const changedName = trimmed === name ? undefined : trimmed;
      if (changedName === undefined && pictureDraft === undefined) { onSaved(!trimmed); return; }
      void run(() => onSave({ name: changedName, avatar: pictureDraft }), () => onSaved(!trimmed));
    }} onKeyDown={event => { if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault(); }}>
      <label htmlFor={`${id}-name`}>{t("channel.profileEditor.nickname")}</label>
      <span className="lr-input"><input ref={input} id={`${id}-name`} name="nickname" maxLength={MAX_USER_NAME_UNITS} autoComplete="nickname"
        value={draft} onChange={event => setDraft(event.target.value)} disabled={!editable} /></span>
      <div className="c3-profile-picture" style={{ "--profile-color": color } as CSSProperties}>
        <ChannelIdentityImageInput value={picture} onChange={setPicture} disabled={!editable}
          busy={preparing} onBusyChange={setPreparing}
          fallbackPreview={<span className="c3-profile-preview"><PawnSvg color={color} /></span>} />
      </div>
      {waiting && <p className="c3-profile-status" role="status">{t("channel.profileEditor.waitingForProfile")}</p>}
      <div className="c3-form-actions">
        <Btn icon="x" size="compact" quiet title={dismissLabel} cap={dismissLabel} onClick={onClose} />
        <Btn icon="check" type="submit" size="compact" tone="primary" title={{ text: t("channel.profileEditor.saveProfile") }}
          cap={{ text: t("channel.profileEditor.saveProfile") }} busy={busy} disabled={!editable || preparing} />
      </div>
    </form>
  </ChannelSettingsDialog>;
}
