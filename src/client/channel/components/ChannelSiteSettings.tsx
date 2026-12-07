import { useId, useLayoutEffect, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import { can, roomCreationPolicySchema, type RoomCreationPolicy } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsDialog, ChannelSettingsTabs } from "./ChannelSettingsDialog";
import { useSettingsAction, useSubmittedForm, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { ChannelIdentityFields, ChannelIdentityMark } from "./ChannelIdentity";
import { BackupControls } from "./BackupControls";
import "./channel-room-controls.css";

/** Whoever the site lets manage it maintains its identity and hosted metadata. */
export function ChannelSiteSettings({ channel, onClosedOutcome }: { channel: ChannelController; onClosedOutcome?: ClosedFormOutcome }) {
  const { t } = useCopy();
  const current = channel.state?.channel ?? null;
  const manages = can(current, "manage_site");
  const id = useId();
  const [nameDraft, setName] = useState<string>();
  const [iconDraft, setIcon] = useState<string>();
  const [askNameDraft, setAskName] = useState<boolean>();
  const name = nameDraft ?? current?.name ?? "";
  const icon = iconDraft ?? current?.icon ?? "couch";
  const [open, setOpen] = useState(false), [imageBusy, setImageBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [task, setTask] = useState<"site" | "rooms" | "backup">("site");
  const [submittedForm, setSubmittedForm] = useState<"site" | "rooms">();
  const [policyDraft, setPolicyDraft] = useState<RoomCreationPolicy | null>(null);
  const [siteSaved, setSiteSaved] = useState(false);
  const { error: siteError, run: runSiteSave } = useSettingsAction(open);
  const [roomsSaved, setRoomsSaved] = useState(false);
  const { error: roomsError, run: runRoomsSave } = useSettingsAction(open);
  const busy = channel.pending.has("domain"), backupBusy = channel.pending.has("domain-backup");
  const unavailable = !manages || channel.connection !== "connected";
  const disabled = unavailable || busy || backupBusy;
  const resetSiteDraft = () => {
    setName(undefined);
    setIcon(undefined);
    setAskName(undefined);
  };
  const resetDraft = () => {
    setSiteSaved(false);
    setRoomsSaved(false);
    resetSiteDraft();
    setPolicyDraft(null);
  };
  const title = t("channel.siteSettings.siteSettings");
  const policy = policyDraft ?? current?.roomCreationPolicy ?? "ordinary";
  const policyChanged = policy !== current?.roomCreationPolicy;
  const trimmedName = nameDraft?.trim();
  const changedName = trimmedName === current?.name ? undefined : trimmedName;
  const changedIcon = iconDraft === current?.icon ? undefined : iconDraft;
  const askName = askNameDraft ?? current?.askUnnamedMemberName ?? false;
  const changedAskName = askNameDraft === current?.askUnnamedMemberName ? undefined : askNameDraft;
  const canSaveSite = !disabled && !imageBusy && !!name.trim() &&
    (changedName !== undefined || changedIcon !== undefined || changedAskName !== undefined);
  const canSaveRooms = !disabled && policyChanged;
  const close = () => { setOpen(false); setRestoring(false); setPolicyDraft(null); };
  useLayoutEffect(() => { if (!manages && !restoring) setOpen(false); }, [manages, restoring]);
  const formResult = useSubmittedForm(open, close, onClosedOutcome);
  const tasks = [
    { value: "site", label: t("channel.siteSettings.site"), icon: "globe", hint: "hint-advanced" },
    { value: "rooms", label: t("channel.siteSettings.rooms"), icon: "couch" },
    { value: "backup", label: t("channel.siteSettings.backup"), icon: "save", hint: "hint-advanced" },
  ] as const;
  return <>
    {manages ? <Tooltip overflow={{ text: current?.name ?? title, selector: ".lr-cap" }} disabled={open}>
      <Btn icon="chevron" size="dense" quiet title={{ text: title }} cap={{ text: current?.name ?? title }} expanded={open}
        iconOverlay={<ChannelIdentityMark icon={current?.icon ?? "couch"} size={22} />}
        onClick={() => { resetDraft(); setTask("site"); setOpen(true); }} />
    </Tooltip> : <Tooltip overflow={{ text: current?.name ?? "Piik", selector: "strong" }}><span className="c3-site-name-readonly"><ChannelIdentityMark icon={current?.icon ?? "couch"} size={22} /><strong>{current?.name ?? "Piik"}</strong></span></Tooltip>}
    {open && (manages || restoring) && <ChannelSettingsDialog compact connection={channel.connection} title={current?.name ?? title} caption={current ? title : undefined} error={task === "site" ? siteError : task === "rooms" ? roomsError : null} onClose={formResult.close}>
      <div className="c3-settings-body">
        {manages && <ChannelSettingsTabs<typeof task> id={id} label={title} tasks={tasks} selected={task} onSelect={value => { setTask(value); if (value !== "backup") setRestoring(false); }} />}
        <div className="c3-settings-panels">
          {manages && <section id={`${id}-site`} role="tabpanel" aria-labelledby={`${id}-site-tab`} hidden={task !== "site"}>
            <form className="c3-room-form" onKeyDown={event => {
              if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
            }} onSubmit={event => {
              event.preventDefault();
              setSubmittedForm("site");
              void runSiteSave(() => formResult.submit(current?.name ?? title, () => channel.updateDomain({ name: changedName, icon: changedIcon, askUnnamedMemberName: changedAskName }),
                () => "common.saved"), () => { resetSiteDraft(); setSiteSaved(true); });
            }}>
              <ChannelIdentityFields name={name} icon={icon} label={t("channel.siteSettings.siteName")} disabled={disabled}
                onName={value => { setSiteSaved(false); setName(value); }} onIcon={value => { setSiteSaved(false); setIcon(value); }} imageBusy={imageBusy} onImageBusyChange={setImageBusy} />
              <div><label className="c3-check">
                <input type="checkbox" checked={askName} onChange={event => { setSiteSaved(false); setAskName(event.target.checked); }} disabled={disabled} />
                {t("channel.siteSettings.askUnnamedMemberName")}
              </label></div>
              <div className="c3-form-actions">
                <ChannelAction icon="x" quiet label={t(busy && submittedForm ? "common.close" : "common.cancel")} onClick={formResult.close} />
                <ChannelAction icon="check" primary type="submit" label={t("channel.siteSettings.save")} busy={busy && submittedForm === "site"} disabled={!canSaveSite} />
              </div>
              {siteSaved && <p role="status">{t("common.saved")}</p>}
            </form>
          </section>}
          {manages && <section id={`${id}-rooms`} role="tabpanel" aria-labelledby={`${id}-rooms-tab`} hidden={task !== "rooms"}>
            <form className="c3-room-form" onSubmit={event => {
              event.preventDefault();
              setSubmittedForm("rooms");
              void runRoomsSave(() => formResult.submit(current?.name ?? title, () => channel.setRoomCreationPolicy(policy),
                () => "common.saved"), () => { setPolicyDraft(null); setRoomsSaved(true); });
            }}>
              <fieldset className="c3-settings-choices" aria-describedby={`${id}-policy-note`} disabled={disabled}>
                <legend>{t("channel.siteSettings.guestCreation")}</legend>
                {roomCreationPolicySchema.options.map(option => <label className="c3-check" key={option}>
                  <input type="radio" name="roomCreation" checked={policy === option} onChange={() => { setRoomsSaved(false); setPolicyDraft(option); }} />
                  {t(`channel.siteSettings.creation.${option}`)}
                </label>)}
                <div className="c3-settings-choice-note" id={`${id}-policy-note`}>
                  {roomCreationPolicySchema.options.map(option => <p key={option} aria-hidden={option !== policy}>
                    {t(`channel.siteSettings.creationNote.${option}`)}
                  </p>)}
                </div>
              </fieldset>
              <div className="c3-form-actions">
                <ChannelAction icon="x" quiet label={t(busy && submittedForm ? "common.close" : "common.cancel")} onClick={formResult.close} />
                <ChannelAction icon="check" primary type="submit" label={t("channel.siteSettings.save")} busy={busy && submittedForm === "rooms"}
                  disabled={!canSaveRooms} />
              </div>
              {roomsSaved && <p role="status">{t("common.saved")}</p>}
            </form>
          </section>}
          <section id={`${id}-backup`} role={manages ? "tabpanel" : undefined} aria-labelledby={manages ? `${id}-backup-tab` : undefined} hidden={task !== "backup"}>
            <h3>{t("channel.siteSettings.siteBackup")}</h3>
            <BackupControls kind="domain" busy={backupBusy} disabled={unavailable || busy}
              onExport={channel.exportDomainBackup} onRestore={async file => { setRestoring(true); await formResult.submit(current?.name ?? file.name, () => channel.restoreDomainBackup(file), () => "channel.backupControls.siteRestored"); }}
              onRestoreCommitted={resetDraft} />
          </section>
        </div>
      </div>
    </ChannelSettingsDialog>}
  </>;
}
