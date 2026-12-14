import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { launcherReturn, openMyChannels } from "../../native/activation";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";
import { BrandMark } from "../../components/living/BrandMark";
import { ChoiceMenuItems } from "../../components/living/ChoiceMenu";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import { can, roomCreationPolicySchema, type DomainSettings, type RoomCreationPolicy } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { ChannelConfirmDialog, ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsTabs } from "./ChannelSettingsDialog";
import { useSettingsAction, useSubmittedForm, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { protectFormComposition } from "../../ui/shortcut-key";
import { ChannelIdentityFields, ChannelIdentityMark } from "./ChannelIdentity";
import { interfaceOptions } from "./ChannelInterfaceControl";
import { BackupControls } from "./BackupControls";
import "./channel-room-controls.css";

/**
 * The channel's place menu at the top left: the way to its rooms, this page's layout, its maintenance
 * and the way back to the launcher. Whoever the site lets manage it maintains its identity and hosted metadata here.
 */
export function ChannelSiteSettings({ ref, channel, onClosedOutcome, compact = false, brief = false, onOverview, confirmLeave, layout, onLayoutChange }: {
  /** The page returns focus here when what it was on disappears. */
  ref?: RefObject<HTMLButtonElement | null>;
  channel: ChannelController; onClosedOutcome?: ClosedFormOutcome;
  /** Touch-sized trigger. */
  compact?: boolean;
  /** Where the trigger is too narrow for the name, it keeps the mascot and chevron and the open menu names the channel. */
  brief?: boolean;
  onOverview(): void; confirmLeave?: boolean;
  layout: RoomLayout; onLayoutChange(value: RoomLayout): void;
}) {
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
    { value: "site", label: t("channel.siteSettings.site"), icon: "globe" },
    { value: "rooms", label: t("channel.siteSettings.rooms"), icon: "couch" },
    { value: "backup", label: t("channel.siteSettings.backup"), icon: "save" },
  ] as const;
  const openSettings = () => { resetDraft(); setTask("site"); setOpen(true); };
  const returnHome = launcherReturn();
  const manageChannels = openMyChannels();
  const [confirming, setConfirming] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = ref ?? ownTrigger;
  const menu = useRef<HTMLDivElement>(null);
  const attach = useAnchoredPopover(trigger, menu, { align: "start", returnFocus: () => trigger.current });
  const dismiss = () => {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  const channelName = current?.name ?? "Piik";
  const channelIdentity = <><ChannelIdentityMark icon={current?.icon ?? "couch"} size={22} /><strong>{channelName}</strong></>;
  return <>
    <Tooltip disabled={expanded} {...brief ? { text: channelName, place: "below", align: "start" } as const : { overflow: { text: channelName, selector: "strong" } }}>
      <button ref={trigger} className={`lr-btn is-quiet c3-site-name-action ${compact ? "is-compact" : "is-dense"}${expanded ? " is-on" : ""}`}
        type="button" aria-label={channelName} aria-haspopup="menu" aria-expanded={expanded} aria-controls={`${id}-menu`} popoverTarget={`${id}-menu`}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); menu.current?.showPopover(); }
        }}>
        <BrandMark size={30} motion="once" />
        {!brief && <span className="c3-site-name">{channelIdentity}</span>}
        <Glyph name="chevron" size={16} />
      </button>
    </Tooltip>
    <div ref={attach} id={`${id}-menu`} role="menu" aria-label={channelName} popover="auto"
      className="lr-menu c3-channel-menu" onToggle={event => {
        if (event.target !== event.currentTarget) return;
        const shown = event.newState === "open";
        setExpanded(shown);
        if (shown) menu.current?.querySelector("button")?.focus({ preventScroll: true });
      }} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) menu.current?.hidePopover();
      }} onKeyDown={event => {
        if (event.key === "Tab") dismiss();
        else navigateMenu(event);
      }}>
      {/* The menu's accessible name already says this; the line restores what a brief trigger leaves out. */}
      {brief && <><div className="c3-channel-menu-heading" aria-hidden="true">{channelIdentity}</div>
        <div role="separator" className="lr-menu-separator" /></>}
      <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item"
        aria-label={t("channel.previewPage.roomsOverview")} aria-describedby={`${id}-overview`}
        onClick={() => { dismiss(); onOverview(); }}><Glyph name="couch" size={18} />
        <span><span className="lr-choice-menu-label">{t("channel.previewPage.roomsOverview")}</span>
          <small className="lr-menu-description" id={`${id}-overview`}>{t("channel.previewPage.roomsOnThisSite")}</small></span></button>
      <div role="separator" className="lr-menu-separator" />
      <div role="group" aria-labelledby={`${id}-layout`} className="c3-channel-menu-group">
        <span id={`${id}-layout`} className="c3-channel-menu-group-label">{t("channel.interfaceControl.interface")}</span>
        <ChoiceMenuItems id={`${id}-layout`} value={layout} options={interfaceOptions(t)}
          onChoose={value => { dismiss(); onLayoutChange(value); }} />
      </div>
      {manages && <><div role="separator" className="lr-menu-separator" />
        <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item" aria-haspopup="dialog"
          onClick={() => { dismiss(); openSettings(); }}><Glyph name="sliders" size={18} /><span className="lr-choice-menu-label">{title}</span></button></>}
      {(manageChannels || returnHome) && <div role="separator" className="lr-menu-separator" />}
      {manageChannels && <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item"
        onClick={() => { dismiss(); manageChannels(); }}><Glyph name="star" size={18} />
        <span className="lr-choice-menu-label">{t("client.sites.title")}</span></button>}
      {returnHome &&
        <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item"
          aria-label={t("client.bookmarks.returnLauncher")} aria-describedby={`${id}-launcher`}
          onClick={() => { dismiss(); if (confirmLeave) setConfirming(true); else returnHome(); }}><Glyph name="arrowLeft" size={18} />
          <span><span className="lr-choice-menu-label">{t("client.bookmarks.returnLauncher")}</span>
            <small className="lr-menu-description" id={`${id}-launcher`}>{t("client.bookmarks.returnLauncherHint")}</small></span></button>}
    </div>
    {confirming && returnHome && <ChannelConfirmDialog icon="arrowLeft" title={t("client.bookmarks.returnLauncher")}
      label={t("client.bookmarks.returnLauncher")} question={t("client.bookmarks.switchHint")}
      onClose={() => setConfirming(false)} onConfirm={returnHome} />}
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
