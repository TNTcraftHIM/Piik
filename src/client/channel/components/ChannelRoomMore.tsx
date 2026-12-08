import { useCallback, useId, useRef, useState } from "react";
import { DiagnosticsButton, WebVersion } from "../../components/living/Header";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { diagnosisGuide } from "../../ui/diagnosis";
import { Glyph } from "../../ui/icons";
import { navigateMenu } from "../../ui/menu-navigation";
import type { ChannelController } from "../types";
import { ChannelHostMediaCleanup } from "./ChannelHostMediaCleanup";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { RoomMenuAction } from "./RoomMenuAction";

export function ChannelRoomMore({ channel, appPort, people, onPersonalSettings }: {
  people?: { open: boolean; disabled: boolean; toggle(): void };
  channel: ChannelController; appPort?: number; onPersonalSettings(trigger: HTMLButtonElement): void;
}) {
  const { lang, t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const returnFocus = useCallback(() => trigger.current?.querySelector("button"), []);
  const attach = useAnchoredPopover(trigger, panel, { returnFocus });
  const restoreFocus = () => returnFocus()?.focus();
  const dismiss = () => { panel.current?.hidePopover(); restoreFocus(); };
  const closeReport = () => { setReportOpen(false); restoreFocus(); };
  return <>
    <span ref={trigger} className="lr-header-more" onKeyDown={event => {
      if (event.key === "ArrowDown") { event.preventDefault(); returnFocus()?.click(); }
    }}>
      <Btn icon="more" title="header.more" textTooltip size="compact" quiet hasPopup="menu"
        popoverTarget={id} controls={`${id}-menu`} expanded={open} />
    </span>
    <div ref={attach} id={id} popover="auto" className="lr-menu c3-room-more" onToggle={event => {
      if (event.target !== event.currentTarget) return;
      setOpen(event.newState === "open");
      if (event.newState === "open") event.currentTarget.querySelector<HTMLElement>('[role="menuitemcheckbox"]:not(:disabled), [role="menuitem"]')?.focus();
    }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget) && !trigger.current?.contains(event.relatedTarget)) {
        event.currentTarget.hidePopover();
      }
    }}>
      <div id={`${id}-menu`} role="menu" aria-label={t("header.more")} onKeyDown={event => {
        if (event.key === "Tab" && (event.shiftKey || !panel.current?.querySelector("small a"))) dismiss();
        else navigateMenu(event);
      }}>
        {people && <button type="button" role="menuitemcheckbox" tabIndex={-1} className="lr-choice-menu-item"
          aria-checked={people.open} disabled={people.disabled} aria-controls="c3-people"
          onClick={() => { dismiss(); people.toggle(); }}><Glyph name="users" size={16} />{t("channel.people.users")}</button>}
        <RoomMenuAction icon="sliders" label={`${t("personal.settings")}…`} name={t("personal.settings")} onClick={() => {
          dismiss();
          const button = returnFocus();
          if (button) onPersonalSettings(button);
        }} />
        <ChannelHostMediaCleanup channel={channel} moreOpen={open} restoreFocus={restoreFocus} dismissMenu={dismiss} />
        <a role="menuitem" tabIndex={-1} className="lr-choice-menu-item" href={diagnosisGuide("troubleshooting", lang)}
          target="_blank" rel="noopener noreferrer" aria-label={t("shareHelp.guide")} onClick={dismiss}
          onKeyDown={event => {
            if (event.key === " ") { event.preventDefault(); event.currentTarget.click(); }
          }}>
          <Glyph name="book" size={16} /><span>{t("help.troubleshooting")}</span><span aria-hidden="true">↗</span>
        </a>
        <RoomMenuAction icon="arrowDown" label={`${t("debug.exportAction")}…`}
          onClick={() => { dismiss(); setReportOpen(true); }} />
      </div>
      <small className="c3-room-menu-version">Piik Web <WebVersion /></small>
    </div>
    <DiagnosticsButton appPort={appPort} size="compact" renderDialog={({ body, action }) => reportOpen && <ChannelSettingsDialog title={t("debug.exportAction")} compact onClose={closeReport}>
      <div className="c3-settings-panels c3-report-dialog">
        {body}
        <div className="c3-form-actions">
          <ChannelAction icon="x" quiet label={t("common.close")} onClick={closeReport} />
          {action}
        </div>
      </div>
    </ChannelSettingsDialog>} />
  </>;
}
