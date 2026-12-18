// Living-room control primitives. Every glyph control keeps its copy in
// tooltip/aria; optional captions come from the same catalog.
import { useId, useState, type AriaAttributes, type ComponentProps, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import { participantColor } from "./participant-color";
import type { ComicKind } from "./Comic";
import type { HintKind } from "./hints";
import type { ComicTone, ComicMotion } from "./comic-presentation";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";

// Matches the global `button:disabled` look (styles.css) without the disabled
// attribute, which would swallow the pointer events and focus the comic
// tooltip needs. pointer-events: none routes hover/touch to the wrap so all
// three show channels keep working; keyboard focus is unaffected.
const SOFT_DISABLED_STYLE: CSSProperties = { opacity: 0.4, pointerEvents: "none" };

// Activation guard for soft-disabled (aria-disabled) hint triggers: the
// control stays focusable so its comic is reachable, but it never fires.
function blockSoftDisabledClick(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

// Pointer activations blur the trigger so the comic is not pinned open by
// focus after the action completes; keyboard clicks (detail 0) keep focus,
// so the panel persists for genuine keyboard use. Run the action first:
// leaving an enclosing field group may otherwise commit a superseded draft.
function blurAfterPointerClick(event: MouseEvent<HTMLButtonElement>): void {
  if (event.detail !== 0) event.currentTarget.blur();
}

type ControlCopy = CopyKey | { text: string };

export function Cap({ k }: { k: ControlCopy }) {
  const { t } = useCopy();
  return <span className="lr-cap">{typeof k === "string" ? t(k) : k.text}</span>;
}

export function BackButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return <Btn icon="arrowLeft" title="common.back" cap="common.back" size="dense" quiet disabled={disabled} onClick={onClick} />;
}

export function Btn({
  id,
  className,
  autoFocus,
  icon,
  cap,
  capOverflowTooltip,
  tone,
  size,
  quiet = false,
  title,
  disabled,
  busy,
  pressed,
  expanded,
  hasPopup,
  keyShortcuts,
  shortcutLabel,
  controls,
  popoverTarget,
  onClick,
  type = "button",
  form,
  hint,
  textTooltip,
  hintText,
  hintVars,
  hintTone,
  hintMotion,
  hintPlace,
  hintAlign,
  iconOverlay,
}: {
  id?: string;
  className?: string;
  autoFocus?: boolean;
  icon: GlyphName;
  cap?: ControlCopy;
  /** Show guidance if the visible caption is clipped or condensed by CSS. */
  capOverflowTooltip?: boolean;
  tone?: "primary" | "danger" | "on";
  size?: "compact" | "dense";
  quiet?: boolean;
  title: ControlCopy;
  disabled?: boolean;
  busy?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  hasPopup?: AriaAttributes["aria-haspopup"];
  controls?: string;
  popoverTarget?: string;
  keyShortcuts?: string;
  shortcutLabel?: string;
  onClick?: (event?: MouseEvent<HTMLButtonElement>) => void;
  type?: "button" | "submit";
  form?: string;
  /** Shared hint comic with its localized caption. */
  hint?: ComicKind | HintKind;
  /** Use the existing title as a plain text hint, without an illustration. */
  textTooltip?: boolean;
  /** Optional explanation beyond the control's accessible name. */
  hintText?: CopyKey;
  hintVars?: Record<string, string>;
  hintTone?: ComicTone;
  hintMotion?: ComicMotion;
  hintPlace?: ComponentProps<typeof Tooltip>["place"];
  hintAlign?: ComponentProps<typeof Tooltip>["align"];
  /** Noninteractive artwork that moves with the icon, such as its input meter. */
  iconOverlay?: ReactNode;
}) {
  const { t } = useCopy();
  const label = typeof title === "string" ? t(title) : title.text;
  const capText = typeof cap === "string" ? t(cap) : cap?.text;
  const caption = capOverflowTooltip && capText;
  const resolvedHintText = hintText ? t(hintText, hintVars) : undefined;
  const distinctHintText = resolvedHintText && resolvedHintText !== capText ? resolvedHintText : undefined;
  const distinctLabel = capText && label !== capText ? label : undefined;
  const redundant = Boolean(capText && !distinctHintText && !shortcutLabel && !distinctLabel);
  const showHint = Boolean(hint && !redundant);
  const showTextTooltip = Boolean(!showHint && ((textTooltip && !redundant) || (!hint && distinctHintText)));
  const plainTooltipBase = capText ? (distinctHintText ?? (shortcutLabel && !disabled ? undefined : distinctLabel)) : (distinctHintText ?? label);
  const plainTooltipText = plainTooltipBase ?? label;
  const tooltipShortcut = shortcutLabel && !disabled ? shortcutLabel : undefined;
  const wrapped = Boolean(showHint || showTextTooltip);
  // A disabled control stays focusable while it shows a hint or is busy with what its press started: the browser takes
  // focus from a disabled button, which would drop a keyboard user to the page. Like React Aria's pending button, it
  // reads as disabled and ignores presses.
  const softDisabled = Boolean(disabled && (wrapped || busy));
  // A control whose popover, menu or dialog is open reads as on until that surface closes.
  const activeTone = tone ?? (pressed || expanded && (popoverTarget !== undefined || hasPopup !== undefined) ? "on" : undefined);
  // Dismiss, return, reload and help are round; other controls take the shape their container gives them.
  const round = icon === "arrowLeft" || !cap && (icon === "x" || icon === "refresh" || icon === "help");
  const button = (
    <button
      id={id}
      autoFocus={autoFocus}
      type={type}
      form={form}
      className={`lr-btn${size ? ` is-${size}` : ""}${quiet ? " is-quiet" : ""}${round ? " is-round" : ""}${activeTone ? ` is-${activeTone}` : ""}${className ? ` ${className}` : ""}`}
      aria-label={label}
      disabled={disabled && !softDisabled}
      aria-disabled={softDisabled || undefined}
      aria-busy={busy || undefined}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={hasPopup}
      aria-keyshortcuts={keyShortcuts}
      aria-controls={controls}
      popoverTarget={popoverTarget}
      style={softDisabled ? SOFT_DISABLED_STYLE : undefined}
      onClick={
        softDisabled
          ? blockSoftDisabledClick
          : wrapped
            ? (event) => {
                onClick?.(event);
                if (!popoverTarget && hasPopup !== "dialog") blurAfterPointerClick(event);
              }
            : onClick
      }
    >
      <ControlGlyph icon={icon} busy={Boolean(busy)} />
      {iconOverlay}
      {cap ? <Cap k={cap} /> : null}
    </button>
  );
  return showHint && hint ? (
    <Tooltip kind={hint} disabled={expanded} tone={hintTone} motion={hintMotion} place={hintPlace} align={hintAlign} text={resolvedHintText ?? label} shortcut={tooltipShortcut}>{button}</Tooltip>
  ) : showTextTooltip ? <Tooltip text={plainTooltipText} shortcut={tooltipShortcut} tone={hintTone} place={hintPlace} align={hintAlign} disabled={expanded}>{button}</Tooltip> : caption ? (
    <Tooltip overflow={{ text: caption, selector: ".lr-cap" }} disabled={expanded}>{button}</Tooltip>
  ) : (
    button
  );
}

export function Chip({
  selected,
  disabled,
  onClick,
  title,
  hint,
  textTooltip,
  hintText,
  name,
  value,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  onClick?: () => void;
  title: string;
  /** Shared hint comic with its localized caption. */
  hint?: HintKind;
  /** Show a compact plain-text tooltip using hintText or title. */
  textTooltip?: boolean;
  hintText?: string;
  name?: string;
  value?: string;
  children: ReactNode;
}) {
  const wrapped = Boolean(hint || textTooltip);
  const softDisabled = Boolean(wrapped && disabled);
  const chip = (
    <button
      type="button"
      className={`lr-chip${selected ? " is-selected" : ""}`}
      name={name}
      value={value}
      aria-pressed={selected}
      disabled={disabled && !softDisabled}
      aria-disabled={softDisabled || undefined}
      style={softDisabled ? SOFT_DISABLED_STYLE : undefined}
      aria-label={disabled && hintText ? `${title}\n${hintText}` : title}
      onClick={
        softDisabled
          ? blockSoftDisabledClick
          : wrapped
            ? (event) => {
                onClick?.();
                blurAfterPointerClick(event);
              }
            : onClick
      }
    >
      {children}
    </button>
  );
  return hint ? (
    <Tooltip kind={hint} text={hintText ?? title}>{chip}</Tooltip>
  ) : textTooltip ? (
    <Tooltip text={hintText ?? title}>{chip}</Tooltip>
  ) : (
    chip
  );
}

export function SegmentedChoice<T extends string>({
  label,
  describedBy,
  options,
  value,
  onChange,
}: {
  label: string;
  describedBy?: string;
  options: readonly { value: T; label: string; icon?: GlyphName }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const name = useId();
  const style = {
    "--lr-segments": options.length,
    "--lr-selected-index": options.findIndex(option => option.value === value),
  } as CSSProperties;
  return <div className="lr-toggle" role="radiogroup" aria-label={label} aria-describedby={describedBy} style={style}>
    {options.map(option => <label key={option.value}>
      <input type="radio" name={name} value={option.value} checked={value === option.value}
        onChange={() => onChange(option.value)} />
      <span>{option.icon && <Glyph name={option.icon} size={17} />}<Cap k={{ text: option.label }} /></span>
    </label>)}
  </div>;
}

export function RowGroup({ children }: { children: ReactNode }) {
  return <div className="lr-row-group">{children}</div>;
}

/** A notice's actions and its dismissal form one group, so a wrapping bar moves them below its message together. */
export function Notice({ tone, bar, icon, role = "status", action, onDismiss, children }: {
  tone: ComicTone;
  bar?: boolean;
  icon?: GlyphName;
  role?: "alert" | "status" | "group";
  action?: ReactNode;
  onDismiss?: () => void;
  children: ReactNode;
}) {
  const Container = bar ? "div" : "span";
  return <Container className={`lr-notice is-${tone}${bar ? " is-bar" : ""}${onDismiss ? " is-dismissible" : ""}`} role={role}>
    {icon && <Glyph name={icon} size={16} />}
    {children}
    {(action || onDismiss) && <span className="lr-notice-actions">
      {action}
      {onDismiss && <span className="lr-notice-dismiss"><Btn icon="x" size="dense" quiet
        title="notice.dismiss" textTooltip onClick={onDismiss} /></span>}
    </span>}
  </Container>;
}

export function Pill({
  icon,
  tone,
  label,
  detail,
  alert,
  comic,
  motion = "still",
  onDismiss,
}: {
  icon: GlyphName;
  tone?: ComicTone;
  label: string;
  /** Supplementary explanation distinct from label; only then expose an interactive help tooltip. */
  detail?: string;
  alert?: boolean;
  comic?: ComicKind | HintKind;
  motion?: ComicMotion;
  onDismiss?: () => void;
}) {
  const resolvedTone = tone ?? "warn";
  const hasDetail = Boolean(detail && detail !== label);
  const content = (
    <>
      <Glyph name={icon} size={16} />
      <span>{label}</span>
    </>
  );
  return (
    <Notice tone={resolvedTone} role={alert ? "alert" : "status"} onDismiss={onDismiss}>
      {hasDetail ? (
        comic ? (
          <Tooltip toggleOnClick kind={comic} motion={motion} tone={resolvedTone} text={detail!}>
            <button type="button" className="lr-pill">{content}</button>
          </Tooltip>
        ) : (
          <Tooltip toggleOnClick tone={resolvedTone} text={detail!}>
            <button type="button" className="lr-pill">{content}</button>
          </Tooltip>
        )
      ) : (
        <span className="lr-pill">{content}</span>
      )}
    </Notice>
  );
}

/** A control's icon draws when another icon replaces it, as the control enters a new state. The icon it first appears
    with, and the same icon shown again once busy ends, are simply shown. */
function ControlGlyph({ icon, busy }: { icon: GlyphName; busy: boolean }) {
  const name = busy ? "loader" : icon;
  // The glyph shown, whether it drew in, and the control's icon outside busy, with which the next one is compared.
  const [shown, setShown] = useState({ name, draw: false, settled: icon });
  if (name !== shown.name) setShown({ name, draw: !busy && icon !== shown.settled, settled: busy ? shown.settled : icon });
  return <Glyph key={name} name={name} draw={shown.draw} className={busy ? "lr-spin" : undefined} />;
}

export function DisclosureSummary({ children, className, ...props }: ComponentProps<"summary">) {
  return <summary {...props} className={className ? `lr-disclosure-summary ${className}` : "lr-disclosure-summary"}>
    <Glyph name="chevron" size={16} />{children}
  </summary>;
}

/** The shared slider. It owns its fill, so every caller draws the same track from the value it already holds. */
export function RangeSlider({ min, max, step, value, className, style, ...props }:
  Omit<ComponentProps<"input">, "type" | "min" | "max" | "step" | "value"> & { min: number; max: number; step?: number | "any"; value: number }) {
  const fill = max > min ? Math.min(100, Math.max(0, 100 * (value - min) / (max - min))) : 0;
  return <input type="range" min={min} max={max} step={step} {...props} value={value} className={className ? `lr-range ${className}` : "lr-range"}
    style={{ ...style, "--range-fill": `${fill}%` } as CSSProperties} />;
}

export function HelpButton({ label, text }: { label: string; text: string }) {
  const { t } = useCopy();
  return <Tooltip toggleOnClick text={text} place="below">
    <button type="button" className="lr-btn is-dense is-quiet is-round" aria-label={label + " / " + t("help.title")}>
      <Glyph name="help" size={16} />
    </button>
  </Tooltip>;
}

export function SwitchItem({
  checked,
  disabled,
  locked,
  onChange,
  label,
  description,
  truncateDescription,
  note,
  hint,
  hintPlace,
  help,
}: {
  checked: boolean;
  disabled?: boolean;
  /** Configuration fixes this switch's value; keep the control and explain why. */
  locked?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  /** Supporting copy shown under the name and announced as the switch's description. */
  description?: string;
  /** Show a long value on one line and offer its full text on demand. */
  truncateDescription?: boolean;
  /** Reason why this switch is disabled or locked, or extra accessible detail. */
  note?: string;
  /** Optional shared comic shown only when disabled or locked with a distinct reason. */
  hint?: ComicKind | HintKind;
  hintPlace?: ComponentProps<typeof Tooltip>["place"];
  /** Help about the setting, placed after its name. */
  help?: ReactNode;
}) {
  const id = useId();
  const disabledReason = (disabled || locked) && note && note !== label ? note : undefined;
  const wrapped = Boolean(disabledReason);
  // A disabled switch that explains itself stays in the Tab order, so the explanation is reached by keyboard.
  const softDisabled = Boolean(disabled && (wrapped || description));
  const descriptionId = `${id}-description`;
  const name = <label className="lr-cap" htmlFor={id}>{label}</label>;
  const caption = help ? <span className="lr-switch-name">{name}{help}</span> : name;
  const detail = <small id={descriptionId}>{description}</small>;
  const accessibleName = note ? `${label}\n${note}` : label;
  const control = (
      <button id={id}
        type="button"
        className="lr-switch"
        role="switch"
        aria-checked={checked}
        aria-label={accessibleName}
        aria-describedby={description ? descriptionId : undefined}
        disabled={disabled && !softDisabled}
        aria-disabled={softDisabled || undefined}
        style={softDisabled ? SOFT_DISABLED_STYLE : undefined}
        onClick={
          softDisabled
            ? blockSoftDisabledClick
            : (event) => {
                onChange(!checked);
                if (wrapped) blurAfterPointerClick(event);
              }
        }
      />
  );
  return <span className="lr-switch-item">
    {description ? <span className="lr-switch-copy">
      {caption}
      {truncateDescription ? <Tooltip overflow={{ text: description, selector: "small" }}>{detail}</Tooltip> : detail}
    </span> : caption}
    {locked ? <Glyph name="lock" size={12} /> : null}
    {disabledReason ? (
      hint ? <Tooltip kind={hint} place={hintPlace} text={disabledReason}>{control}</Tooltip>
        : <Tooltip place={hintPlace} text={disabledReason}>{control}</Tooltip>
    ) : control}
  </span>;
}

export function NameTag({ name, identity }: { name: string; identity: string }) {
  return (
    <Tooltip overflow={{ text: name, selector: ".lr-name-tag > span" }} className="lr-name-hint">
      <span className="lr-name-tag">
        <i
          aria-hidden="true"
          style={{ backgroundColor: participantColor(identity) }}
        />
        <span>{name}</span>
      </span>
    </Tooltip>
  );
}

export function FieldCap({ k }: { k: CopyKey }) {
  const { t } = useCopy();
  return <span className="lr-field-cap">{t(k)}</span>;
}
