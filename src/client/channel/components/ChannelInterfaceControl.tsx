import { elementVisible } from "../../ui/element-visible";
import { ChoiceMenu } from "../../components/living/ChoiceMenu";
import { Glyph } from "../../ui/icons";
import { useCallback, useId, useRef, useState } from "react";
import { Btn, Chip, DisclosureSummary } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy, type Copy } from "../../ui/copy";
import type { RoomLayout } from "../../lib/room-preferences";
import "./channel-interface-control.css";

const interfaceIcon = "layout";

const interfaceOptions = (t: Copy["t"]) => [
  { value: "full", label: t("channel.interfaceControl.full"),
    description: t("channel.interfaceControl.fullDescription") },
  { value: "minimal", label: t("channel.interfaceControl.minimal"),
    description: t("channel.interfaceControl.minimalDescription") },
] as const;

export function ChannelInterfaceMenu({ value, onChange, narrow, fallbackFocus, order }: {
  value: RoomLayout; onChange(value: RoomLayout): void; narrow: boolean;
  order?: { editing: boolean; disabled: boolean; toggle(): void };
  fallbackFocus(): HTMLElement | null | undefined;
}) {
  const { t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const returnFocus = useCallback(() => {
    const button = trigger.current?.querySelector("button");
    return elementVisible(button, { visibilityProperty: true }) && !button.closest("[inert]") ? button : fallbackFocus();
  }, [fallbackFocus]);
  const panelRef = useAnchoredPopover(trigger, panel, { returnFocus });
  const dismiss = () => {
    panel.current?.hidePopover();
    returnFocus()?.focus({ preventScroll: true });
  };
  return <>
    <span ref={trigger} onKeyDown={event => {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      trigger.current?.querySelector("button")?.click();
    }}>
      <Btn icon={interfaceIcon} title="channel.interfaceControl.interface" size={narrow ? "compact" : "dense"}
        quiet textTooltip popoverTarget={id} controls={id} expanded={open} hasPopup="menu" />
    </span>
    <ChoiceMenu ref={panelRef} id={id} label={t("channel.interfaceControl.interface")}
      className="c3-interface-menu" value={value} options={interfaceOptions(t)}
      onToggle={event => setOpen(event.newState === "open")} onTab={dismiss}
      onBlur={event => {
        if (!trigger.current?.contains(event.relatedTarget) && !event.currentTarget.contains(event.relatedTarget)) {
          event.currentTarget.hidePopover();
        }
      }}
      onChoose={next => {
        const original = returnFocus();
        onChange(next);
        dismiss();
        // A layout change may remove the original sidebar trigger when React commits.
        requestAnimationFrame(() => {
          const target = returnFocus();
          if (target !== original) target?.focus({ preventScroll: true });
        });
      }}>
      {order && <>
        <div role="separator" className="lr-menu-separator" />
        <button type="button" role="menuitem" tabIndex={-1} className="lr-choice-menu-item"
          aria-disabled={order.disabled || undefined} aria-label={order.disabled ? t("room.order.edit") : undefined}
          aria-describedby={order.disabled ? `${id}-order-description` : undefined}
          onClick={() => { if (!order.disabled) { dismiss(); order.toggle(); } }}>
          <span><span className="lr-choice-menu-label">{t(order.editing ? "room.order.done" : "room.order.edit")}</span>
            {order.disabled && <small className="lr-menu-description" id={`${id}-order-description`}>{t("room.order.needTwo")}</small>}
          </span>
        </button>
      </>}
    </ChoiceMenu>
  </>;
}

function LayoutThumbnail({ layout }: { layout: RoomLayout }) {
  const full = layout === "full";
  return <svg className="c3-layout-thumbnail" viewBox="0 0 140 68" aria-hidden="true">
    <rect x="1" y="1" width="138" height="66" rx="5" fill="var(--paper)" stroke="var(--control-edge)" />
    {full && <>
      <path d="M32 2v64m72-64v64" stroke="var(--line)" />
      <rect x="4" y="11" width="25" height="9" rx="3" fill="var(--control-selected)" />
      <path d="M8 16h15M8 28h12M8 40h15" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round" />
      <g transform="translate(109 10)"><Glyph name="chat" size={17} /></g>
      <path d="M111 35h20m-20 7h14" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round" />
    </>}
    <g transform={full ? "translate(50 5)" : "translate(44 6)"}>
      <Glyph name="tv" size={full ? 38 : 52} />
    </g>
    {full && <g transform="translate(56 40)" color="var(--couch-dark)"><Glyph name="couch" size={25} /></g>}
  </svg>;
}

/** An optional first-use choice: either card applies its layout, which retires the suggestion. */
export function ChannelInterfaceSuggestion({ value, onChange }: {
  value: RoomLayout; onChange(value: RoomLayout): void;
}) {
  const { t } = useCopy();
  const headingId = useId();
  const [before, after] = t("channel.interfaceControl.changeLater").split("{interface}");
  return <details className="c3-interface-suggestion">
    <DisclosureSummary id={headingId}>{t("channel.interfaceControl.chooseYourView")}</DisclosureSummary>
    <div className="c3-interface-options" role="group" aria-labelledby={headingId}>
      {interfaceOptions(t).map(option => <Chip key={option.value} selected={value === option.value}
        title={`${option.label}: ${option.description}`} onClick={() => onChange(option.value)}>
        <LayoutThumbnail layout={option.value} />
        <span className="c3-interface-option-label">{option.label}{option.value === "full" && <small>{t("channel.interfaceControl.default")}</small>}</span>
        <span className="c3-interface-option-description">{option.description}</span>
      </Chip>)}
    </div>
    <p>{before}<span className="c3-interface-reference"><Glyph name={interfaceIcon} size={14} />{t("channel.interfaceControl.interface")}</span>{after}</p>
  </details>;
}
