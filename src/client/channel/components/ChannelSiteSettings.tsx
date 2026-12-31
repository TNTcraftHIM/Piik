import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";
import { BrandMark } from "../../components/living/BrandMark";
import { ChoiceMenuItems } from "../../components/living/ChoiceMenu";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import { can, hostingModeSchema, roomCreationPolicySchema, type DomainSettings, type HostingMode, type RoomCreationPolicy } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsActions, ChannelSettingsDialog, type SettingsDialogControl } from "./ChannelSettingsDialog";
import { useSettingsAction, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { protectFormComposition } from "../../ui/shortcut-key";
import { ChannelIdentityFields, ChannelIdentityMark } from "./ChannelIdentity";
import { interfaceOptions } from "./ChannelInterfaceControl";
import { BackupControls } from "./BackupControls";
import { useLauncherReturn } from "./use-launcher-return";
import "./channel-room-controls.css";
import "./channel-site-settings.css";

const HOSTING_HOLDS = ["writer_offline", "room_busy", "room_storage", "room_presence"] as const;
/** Why rooms stay with their host for now. A reason this page does not know yet still says that they do. */
const hostingHold = (change: string) =>
  `channel.siteSettings.hostingReason.${HOSTING_HOLDS.find(hold => hold === change) ?? "other"}` as const;

/**
 * The channel's place menu at the top left: the way to its rooms, this page's layout, its maintenance
 * and the way back to the launcher. Whoever the site lets manage it maintains its identity and hosted metadata here.
 */
export function ChannelSiteSettings({ ref, channel, onClosedOutcome, compact = false, brief = false, onOverview, onOpenConnections, confirmLeave = false, layout, onLayoutChange }: {
  /** The page returns focus here when what it was on disappears. */
  ref?: RefObject<HTMLButtonElement | null>;
  channel: ChannelController; onClosedOutcome?: ClosedFormOutcome;
  /** Touch-sized trigger. */
  compact?: boolean;
  /** Where the trigger is too narrow for the name, it keeps the mascot and chevron and the open menu names the channel. */
  brief?: boolean;
  onOverview(): void;
  /** Opens the room-wide connections view when a readable room is active. */
  onOpenConnections?: () => void;
  /** Whether leaving this page would end something on it. */
  confirmLeave?: boolean;
  layout: RoomLayout; onLayoutChange(value: RoomLayout): void;
}) {
  const { t } = useCopy();
  const current = channel.state?.channel ?? null;
  const manages = can(current, "manage_site");
  const id = useId();
  const [draft, setDraft] = useState<Partial<DomainSettings & { roomCreationPolicy: RoomCreationPolicy; hostingMode: HostingMode }>>({});
  const name = draft.name ?? current?.name ?? "";
  const icon = draft.icon ?? current?.icon ?? "couch";
  const [open, setOpen] = useState(false), [imageBusy, setImageBusy] = useState(false);
  const { error, run } = useSettingsAction(open, undefined, onClosedOutcome);
  const busy = channel.pending.has("domain"), backupBusy = channel.pending.has("domain-backup");
  const unavailable = !manages || channel.connection !== "connected";
  const disabled = unavailable || busy || backupBusy;
  const resetDraft = () => setDraft({});
  const title = t("channel.siteSettings.siteSettings");
  const policy = draft.roomCreationPolicy ?? current?.roomCreationPolicy ?? "ordinary";
  const askName = draft.askUnnamedMemberName ?? current?.askUnnamedMemberName ?? false;
  // Rooms move to the other host only while the site says they can; otherwise the choice shows where they are.
  const hostingChange = current?.hostingModeChange;
  const hosting = (hostingChange === "available" ? draft.hostingMode : undefined) ?? current?.hostingMode;
  const identity: Partial<DomainSettings> = {};
  if (name.trim() !== current?.name) identity.name = name.trim();
  if (icon !== current?.icon) identity.icon = icon;
  if (askName !== (current?.askUnnamedMemberName ?? false)) identity.askUnnamedMemberName = askName;
  const identityChanged = Object.keys(identity).length > 0;
  const policyChanged = policy !== current?.roomCreationPolicy;
  const hostingChanged = hosting !== current?.hostingMode;
  const changed = identityChanged || policyChanged || hostingChanged;
  const canSave = !!current && changed && !disabled && !imageBusy;
  const close = () => setOpen(false);
  useLayoutEffect(() => { if (!manages) setOpen(false); }, [manages]);
  const openSettings = () => { resetDraft(); setOpen(true); };
  const launcher = useLauncherReturn(confirmLeave);
  const [expanded, setExpanded] = useState(false);
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = ref ?? ownTrigger;
  const menu = useRef<HTMLDivElement>(null);
  const sheet = useRef<SettingsDialogControl>(null);
  const attach = useAnchoredPopover(trigger, menu, { align: "start", returnFocus: () => trigger.current });
  const dismiss = () => {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  const overview = () => { dismiss(); onOverview(); };
  const channelName = current?.name ?? "Piik";
  const menuLabel = t("channel.siteSettings.menu", { name: channelName });
  const channelIdentity = <><ChannelIdentityMark icon={current?.icon ?? "couch"} size={22} /><strong>{channelName}</strong></>;
  return <>
    <Tooltip disabled={expanded} {...brief ? { text: menuLabel, place: "below", align: "start" } as const : { overflow: { text: channelName, selector: "strong" } }}>
      <button ref={trigger} className={`lr-btn is-quiet c3-site-name-action ${compact ? "is-compact" : "is-dense"}${expanded ? " is-on" : ""}`}
        type="button" aria-label={menuLabel} aria-haspopup="menu" aria-expanded={expanded} aria-controls={`${id}-menu`} popoverTarget={`${id}-menu`}
        onClick={event => {
          // Pressing the channel again with its menu open goes to its overview.
          if (!menu.current?.matches(":popover-open")) return;
          event.preventDefault();
          overview();
        }}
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
      <div className="c3-channel-menu-heading" aria-hidden="true">{channelIdentity}</div>
      <div role="separator" className="lr-menu-separator" />
      <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item"
        aria-label={t("channel.previewPage.roomsOverview")} aria-describedby={`${id}-overview`}
        onClick={overview}><Glyph name="couch" size={18} />
        <span><span className="lr-choice-menu-label">{t("channel.previewPage.roomsOverview")}</span>
          <small className="lr-menu-description" id={`${id}-overview`}>{t("channel.previewPage.roomsOnThisSite")}</small></span></button>
      <div role="separator" className="lr-menu-separator" />
      <div role="group" aria-labelledby={`${id}-layout`} className="lr-menu-group">
        <span id={`${id}-layout`} className="lr-menu-group-label">{t("channel.interfaceControl.interface")}</span>
        <ChoiceMenuItems id={`${id}-layout`} value={layout} options={interfaceOptions(t)}
          onChoose={value => { dismiss(); onLayoutChange(value); }} />
      </div>
      {(onOpenConnections || manages) && <div role="separator" className="lr-menu-separator" />}
      {onOpenConnections && <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item" aria-haspopup="dialog"
        onClick={() => { dismiss(); onOpenConnections(); }}><Glyph name="bars" size={18} /><span className="lr-choice-menu-label">{t("host.details")}</span></button>}
      {manages && <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item" aria-haspopup="dialog"
        onClick={() => { dismiss(); openSettings(); }}><Glyph name="settings" size={18} /><span className="lr-choice-menu-label">{title}</span></button>}
      {launcher && <div role="separator" className="lr-menu-separator" />}
      {launcher &&
        <button type="button" tabIndex={-1} role="menuitem" className="lr-choice-menu-item" aria-haspopup={launcher.hasPopup}
          aria-label={t("client.bookmarks.returnLauncher")} aria-describedby={`${id}-launcher`}
          onClick={() => { dismiss(); launcher.go(); }}><Glyph name="arrowLeft" size={18} />
          <span><span className="lr-choice-menu-label">{t("client.bookmarks.returnLauncher")}</span>
            <small className="lr-menu-description" id={`${id}-launcher`}>{t("client.bookmarks.returnLauncherHint")}</small></span></button>}
    </div>
    {launcher?.dialog}
    {/* The parts are titled sections of one page, so Save and Cancel stay the only way to finish. */}
    {open && manages && <ChannelSettingsDialog control={sheet} sheet connection={channel.connection} title={current?.name ?? title} caption={current ? title : undefined}
      dismissOnBackdrop={!changed && !busy && !backupBusy && !imageBusy} error={error} onClose={close}>
      <div className="c3-settings-body">
        <form id={id} className="c3-settings-panels" onKeyDownCapture={protectFormComposition} onSubmit={event => {
          event.preventDefault();
          if (!canSave) return;
          void run(async () => {
            if (identityChanged) await channel.updateDomain(identity);
            if (policyChanged) await channel.setRoomCreationPolicy(policy);
            if (hosting && hostingChanged) await channel.setHostingMode(hosting);
          }, close, { target: current.name, success: () => "common.saved" });
        }}>
          <section className="c3-settings-section" aria-labelledby={`${id}-site`}>
            <h3 id={`${id}-site`}>{t("channel.siteSettings.site")}</h3>
            <ChannelIdentityFields name={name} icon={icon} label={t("channel.siteSettings.siteName")} disabled={disabled}
              onName={value => setDraft(draft => ({ ...draft, name: value }))} onIcon={value => setDraft(draft => ({ ...draft, icon: value }))} imageBusy={imageBusy} onImageBusyChange={setImageBusy} />
            <div><label className="c3-check">
              <input type="checkbox" checked={askName} onChange={event => {
                const checked = event.target.checked;
                setDraft(draft => ({ ...draft, askUnnamedMemberName: checked }));
              }} disabled={disabled} />
              {t("channel.siteSettings.askUnnamedMemberName")}
            </label></div>
          </section>
          <section className="c3-settings-section">
            <fieldset className="c3-settings-choices" aria-describedby={`${id}-policy-note`} disabled={disabled}>
              <legend>{t("channel.siteSettings.guestCreation")}</legend>
              <div className="lr-toggle is-stacked" style={{ "--lr-segments": roomCreationPolicySchema.options.length } as CSSProperties}>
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
          </section>
          {hostingChange && <section className="c3-settings-section">
            <fieldset className="c3-settings-choices" disabled={disabled}
              aria-describedby={`${id}-hosting-note${hostingChange === "available" ? "" : ` ${id}-hosting-hold`}`}>
              <legend>{t("channel.siteSettings.hosting")}</legend>
              <div className="lr-toggle is-stacked" style={{ "--lr-segments": hostingModeSchema.options.length } as CSSProperties}>
                {hostingModeSchema.options.map(option => <label key={option}>
                  <input type="radio" name="hostingMode" checked={hosting === option} disabled={hostingChange !== "available" && option !== hosting}
                    onChange={() => setDraft(draft => ({ ...draft, hostingMode: option }))} />
                  <span>{t(`channel.siteSettings.hostingMode.${option}`)}</span>
                </label>)}
              </div>
              <div className="c3-settings-choice-note" id={`${id}-hosting-note`}>
                {hostingModeSchema.options.map(option => <p key={option} aria-hidden={option !== hosting}>
                  {t(`channel.siteSettings.hostingNote.${option}`)}
                </p>)}
              </div>
              {hostingChange !== "available" && <p id={`${id}-hosting-hold`}>
                {t(hostingHold(hostingChange))}
                {hostingChange === "room_storage" && hosting === "lightweight" && <> {t("channel.siteSettings.restoreHold")}</>}
              </p>}
            </fieldset>
          </section>}
          <section className="c3-settings-section" aria-labelledby={`${id}-backup`}>
            <h3 id={`${id}-backup`}>{t("channel.siteSettings.siteBackup")}</h3>
            <p>{t("channel.siteSettings.siteCredentialNote")}</p>
            <BackupControls kind="domain" target={current?.name} report={onClosedOutcome} busy={backupBusy} disabled={unavailable || busy}
              onExport={channel.exportDomainBackup} onRestore={async file => { await channel.restoreDomainBackup(file); }}
              onRestoreCommitted={resetDraft} />
          </section>
        </form>
      </div>
      <ChannelSettingsActions>
        <ChannelAction icon="x" quiet label={t(busy ? "common.close" : "common.cancel")} onClick={() => sheet.current?.close()} />
        <ChannelAction icon="check" primary type="submit" form={id} label={t("channel.siteSettings.save")} busy={busy} disabled={!canSave} />
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}
