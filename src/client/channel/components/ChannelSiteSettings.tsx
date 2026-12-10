import { useId, useLayoutEffect, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import { can, roomCreationPolicySchema, type DomainSettings, type RoomCreationPolicy } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsTabs } from "./ChannelSettingsDialog";
import { useSettingsAction, useSubmittedForm, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { protectFormComposition } from "../../ui/shortcut-key";
import { ChannelIdentityFields, ChannelIdentityMark } from "./ChannelIdentity";
import { BackupControls } from "./BackupControls";
import "./channel-room-controls.css";

/** Whoever the site lets manage it maintains its identity and hosted metadata. */
export function ChannelSiteSettings({ channel, onClosedOutcome, compact = false }: { compact?: boolean; channel: ChannelController; onClosedOutcome?: ClosedFormOutcome }) {
  const { t } = useCopy();
  const current = channel.state?.channel ?? null;
  const manages = can(current, "manage_site");
  const id = useId();
  const [draft, setDraft] = useState<Partial<DomainSettings & { roomCreationPolicy: RoomCreationPolicy }>>({});
  const name = draft.name ?? current?.name ?? "";
  const icon = draft.icon ?? current?.icon ?? "couch";
  const [open, setOpen] = useState(false), [imageBusy, setImageBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [task, setTask] = useState<"site" | "rooms" | "backup">("site");
  const { error, run } = useSettingsAction(open);
  const busy = channel.pending.has("domain"), backupBusy = channel.pending.has("domain-backup");
  const unavailable = !manages || channel.connection !== "connected";
  const disabled = unavailable || busy || backupBusy;
  const resetDraft = () => setDraft({});
  const title = t("channel.siteSettings.siteSettings");
  const policy = draft.roomCreationPolicy ?? current?.roomCreationPolicy ?? "ordinary";
  const askName = draft.askUnnamedMemberName ?? current?.askUnnamedMemberName ?? false;
  const identity: Partial<DomainSettings> = {};
  if (name.trim() !== current?.name) identity.name = name.trim();
  if (icon !== current?.icon) identity.icon = icon;
  if (askName !== (current?.askUnnamedMemberName ?? false)) identity.askUnnamedMemberName = askName;
  const identityChanged = Object.keys(identity).length > 0;
  const policyChanged = policy !== current?.roomCreationPolicy;
  const changed = identityChanged || policyChanged;
  const canSave = !!current && changed && !disabled && !imageBusy && !!name.trim();
  const close = () => { setOpen(false); setRestoring(false); };
  useLayoutEffect(() => { if (!manages && !restoring) setOpen(false); }, [manages, restoring]);
  const formResult = useSubmittedForm(open, close, onClosedOutcome);
  const tasks = [
    { value: "site", label: t("channel.siteSettings.site"), icon: "globe", hint: "hint-advanced" },
    { value: "rooms", label: t("channel.siteSettings.rooms"), icon: "couch" },
    { value: "backup", label: t("channel.siteSettings.backup"), icon: "save", hint: "hint-advanced" },
  ] as const;
  const openSettings = () => { resetDraft(); setTask("site"); setOpen(true); };
  const identityContent = <><ChannelIdentityMark icon={current?.icon ?? "couch"} size={22} /><strong>{current?.name ?? "Piik"}</strong></>;
  return <>
    <Tooltip overflow={{ text: current?.name ?? "Piik", selector: "strong" }}>
      {compact && manages ? <button type="button" className="lr-btn is-compact is-quiet c3-site-name-action" aria-label={`${current?.name ?? "Piik"} · ${title}`}
        aria-haspopup="dialog" aria-expanded={open} onClick={openSettings}>{identityContent}</button> : <span className="c3-site-name-readonly">{identityContent}</span>}
    </Tooltip>
    {manages && !compact && <Btn icon="sliders" size="dense" quiet title={{ text: title }} textTooltip expanded={open}
      onClick={openSettings} />}
    {open && (manages || restoring) && <ChannelSettingsDialog compact connection={channel.connection} title={current?.name ?? title} caption={current ? title : undefined} error={error} onClose={formResult.close}>
      <div className="c3-settings-body">
        {manages && <ChannelSettingsTabs<typeof task> id={id} label={title} tasks={tasks} selected={task} onSelect={value => { setTask(value); if (value !== "backup") setRestoring(false); }} />}
        <form id={id} className="c3-settings-panels" onKeyDownCapture={protectFormComposition} onSubmit={event => {
          event.preventDefault();
          if (!canSave) return;
          void run(() => formResult.submit(current.name, async () => {
            if (identityChanged) await channel.updateDomain(identity);
            if (policyChanged) await channel.setRoomCreationPolicy(policy);
          }, () => "common.saved"), close);
        }}>
          {manages && <section id={`${id}-site`} role="tabpanel" aria-labelledby={`${id}-site-tab`} hidden={task !== "site"}>
            <ChannelIdentityFields name={name} icon={icon} label={t("channel.siteSettings.siteName")} disabled={disabled}
              onName={value => setDraft(draft => ({ ...draft, name: value }))} onIcon={value => setDraft(draft => ({ ...draft, icon: value }))} imageBusy={imageBusy} onImageBusyChange={setImageBusy} />
            <div><label className="c3-check">
              <input type="checkbox" checked={askName} onChange={event => {
                const checked = event.target.checked;
                setDraft(draft => ({ ...draft, askUnnamedMemberName: checked }));
              }} disabled={disabled} />
              {t("channel.siteSettings.askUnnamedMemberName")}
            </label></div>
          </section>}
          {manages && <section id={`${id}-rooms`} role="tabpanel" aria-labelledby={`${id}-rooms-tab`} hidden={task !== "rooms"}>
            <fieldset className="c3-settings-choices" aria-describedby={`${id}-policy-note`} disabled={disabled}>
              <legend>{t("channel.siteSettings.guestCreation")}</legend>
              <div className="lr-toggle is-stacked">
                {roomCreationPolicySchema.options.map(option => <label key={option}>
                  <input type="radio" name="roomCreation" checked={policy === option} onChange={() => setDraft(draft => ({ ...draft, roomCreationPolicy: option }))} />
                  <span>{t(`channel.siteSettings.creation.${option}`)}</span>
                </label>)}
              </div>
              <div className="c3-settings-choice-note" id={`${id}-policy-note`}>
                {roomCreationPolicySchema.options.map(option => <p key={option} aria-hidden={option !== policy}>
                  {t(`channel.siteSettings.creationNote.${option}`)}
                </p>)}
              </div>
            </fieldset>
          </section>}
          <section id={`${id}-backup`} role={manages ? "tabpanel" : undefined} aria-labelledby={manages ? `${id}-backup-tab` : undefined} hidden={task !== "backup"}>
            <h3>{t("channel.siteSettings.siteBackup")}</h3>
            <BackupControls kind="domain" busy={backupBusy} disabled={unavailable || busy}
              onExport={channel.exportDomainBackup} onRestore={async file => { setRestoring(true); await formResult.submit(current?.name ?? file.name, () => channel.restoreDomainBackup(file), () => "channel.backupControls.siteRestored"); }}
              onRestoreCommitted={resetDraft} />
          </section>
        </form>
      </div>
      {manages && (task !== "backup" || changed) && <ChannelSettingsActions>
        <ChannelAction icon="x" quiet label={t(busy ? "common.close" : "common.cancel")} onClick={formResult.close} />
        <ChannelAction icon="check" primary type="submit" form={id} label={t("channel.siteSettings.save")} busy={busy} disabled={!canSave} />
      </ChannelSettingsActions>}
    </ChannelSettingsDialog>}
  </>;
}
