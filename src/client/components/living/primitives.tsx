// Living-room control primitives. Every glyph control keeps its copy in
// tooltip/aria; optional captions come from the same catalog.
import { useId, useState, type AriaAttributes, type ComponentProps, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import { AppIcon } from "./BrandMark";
import { participantColor } from "./participant-color";
import type { ComicKind } from "./Comic";
import type { HintKind } from "./hints";
import type { ComicTone } from "./comic-presentation";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";

// The `disabled` attribute takes a control's focus and pointer events, and a hint needs both. A control that must stay
// focusable reads as disabled and ignores presses instead; styles.css gives both the same look.
function availability(disabled: boolean | undefined, focusable: boolean | undefined, onClick: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined) {
  if (!disabled || !focusable) return { disabled, onClick };
  return { disabled: false, "aria-disabled": true, onClick(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
  } };
}

/** `captions` are all the texts a control shows in turn; it keeps the width of the widest. */
type ControlCopy = CopyKey | { text: string; captions?: readonly string[] };

export function Cap({ k }: { k: ControlCopy }) {
  const { t } = useCopy();
  return typeof k === "string" ? <span className="lr-cap">{t(k)}</span> : <span className="lr-cap" data-captions={k.captions?.join("\n")}>{k.text}</span>;
}

export function BackButton({ onClick, disabled, autoFocus }: { onClick: () => void; disabled?: boolean; autoFocus?: boolean }) {
  return <Btn icon="arrowLeft" title="common.back" cap="common.back" size="dense" quiet disabled={disabled} autoFocus={autoFocus} onClick={onClick} />;
}

export function Btn({
  id,
  className,
  autoFocus,
  movesAway,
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
  hintPlace,
  hintAlign,
  iconOverlay,
}: ({ icon: GlyphName | "piikApp"; cap?: ControlCopy } | { icon?: never; cap: ControlCopy }) & {
  id?: string;
  className?: string;
  autoFocus?: boolean;
  /** The room must not send a second click to the control that replaces this one. */
  movesAway?: boolean;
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
  // A disabled control stays focusable while it shows a hint or is busy with what its press started: the browser takes
  // focus from a disabled button, which would drop a keyboard user to the page. React Aria's pending button does the same.
  const focusable = showHint || showTextTooltip || busy;
  // A control whose popover, menu or dialog is open reads as on until that surface closes.
  const activeTone = tone ?? (pressed || expanded && (popoverTarget !== undefined || hasPopup !== undefined) ? "on" : undefined);
  // Dismiss, return, reload and help are round; other controls take the shape their container gives them.
  const round = icon === "arrowLeft" || !cap && (icon === "x" || icon === "refresh" || icon === "help");
  const button = (
    <button
      id={id}
      autoFocus={autoFocus}
      data-moves-away={movesAway ? "" : undefined}
      type={type}
      form={form}
      className={`lr-btn${size ? ` is-${size}` : ""}${quiet ? " is-quiet" : ""}${round ? " is-round" : ""}${activeTone ? ` is-${activeTone}` : ""}${className ? ` ${className}` : ""}`}
      aria-label={label}
      {...availability(disabled, focusable, onClick)}
      aria-busy={busy || undefined}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={hasPopup}
      aria-keyshortcuts={keyShortcuts}
      aria-controls={controls}
      popoverTarget={popoverTarget}
    >
      <ControlGlyph icon={icon} busy={Boolean(busy)} />
      {iconOverlay}
      {cap ? <Cap k={cap} /> : null}
    </button>
  );
  return showHint && hint ? (
    <Tooltip kind={hint} disabled={expanded} tone={hintTone} place={hintPlace} align={hintAlign} text={resolvedHintText ?? label} shortcut={tooltipShortcut}>{button}</Tooltip>
  ) : showTextTooltip ? (
    <Tooltip text={plainTooltipText} shortcut={tooltipShortcut} tone={hintTone} place={hintPlace} align={hintAlign} disabled={expanded}
      overflow={caption && distinctHintText && distinctHintText !== label ? { selector: ".lr-cap", visibleText: caption, text: label } : undefined}>
      {button}
    </Tooltip>
  ) : caption ? (
    <Tooltip overflow={{ text: caption, visibleText: caption, selector: ".lr-cap" }} disabled={expanded}>{button}</Tooltip>
  ) : (
    button
  );
}

export function Chip({
  selected,
  disabled,
  onClick,
  title,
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
  /** Show a compact plain-text tooltip using hintText or title. */
  textTooltip?: boolean;
  hintText?: string;
  name?: string;
  value?: string;
  children: ReactNode;
}) {
  const chip = (
    <button
      type="button"
      className={`lr-chip${selected ? " is-selected" : ""}`}
      name={name}
      value={value}
      aria-pressed={selected}
      {...availability(disabled, textTooltip, onClick)}
      aria-label={disabled && hintText ? `${title}\n${hintText}` : title}
    >
      {children}
    </button>
  );
  return textTooltip ? (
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
  disabled,
  onChange,
}: {
  label: string;
  describedBy?: string;
  options: readonly { value: T; label: ReactNode; icon?: GlyphName }[];
  value: T;
  /** Ignores another choice while one runs, and keeps the focus where it is. */
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const name = useId();
  const style = {
    "--lr-segments": options.length,
    "--lr-selected-index": options.findIndex(option => option.value === value),
  } as CSSProperties;
  return <div className="lr-toggle" role="radiogroup" aria-label={label} aria-describedby={describedBy} style={style}>
    {options.map(option => <label key={option.value}>
      <input type="radio" name={name} value={option.value} checked={value === option.value} aria-disabled={disabled || undefined}
        onChange={() => { if (!disabled) onChange(option.value); }} />
      <span>{option.icon && <Glyph name={option.icon} size={17} />}<span className="lr-cap">{option.label}</span></span>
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
  tone = "warn",
  label,
  alert,
  onDismiss,
}: {
  icon: GlyphName;
  tone?: ComicTone;
  label: string;
  alert?: boolean;
  onDismiss?: () => void;
}) {
  return (
    <Notice tone={tone} role={alert ? "alert" : "status"} onDismiss={onDismiss}>
      <span className="lr-pill">
        <Glyph name={icon} size={16} />
        <span>{label}</span>
      </span>
    </Notice>
  );
}

/** A control's icon draws when another icon replaces it, as the control enters a new state. The icon it first appears
    with, and the same icon shown again once busy ends, are simply shown. */
function ControlGlyph({ icon, busy }: { icon?: GlyphName | "piikApp"; busy: boolean }) {
  const name = busy ? "loader" : icon;
  // The glyph shown, whether it drew in, and the control's icon outside busy, with which the next one is compared.
  const [shown, setShown] = useState({ name, draw: false, settled: icon });
  if (name !== shown.name) setShown({ name, draw: !busy && icon !== shown.settled, settled: busy ? shown.settled : icon });
  if (!name) return null;
  return name === "piikApp" ? <AppIcon /> : <Glyph key={name} name={name} draw={shown.draw} className={busy ? "lr-spin" : undefined} />;
}

export function DisclosureSummary({ children, className, ...props }: ComponentProps<"summary">) {
  return <summary {...props} className={className ? `lr-disclosure-summary ${className}` : "lr-disclosure-summary"}>
    <Glyph name="chevron" size={16} />{children}
  </summary>;
}

/** The shared slider. It owns its fill, so every caller draws the same track from the value it already holds.
    `rest` marks the normal value, where a dragged handle stops briefly. `bubble` stands above the handle while the slider
    is used and shows its value where the surface has no room to print it. */
export function RangeSlider({ min, max, step, value, rest, bubble, className, style, ...props }:
  Omit<ComponentProps<"input">, "type" | "min" | "max" | "step" | "value" | "list"> & {
    min: number; max: number; step?: number | "any"; value: number; rest?: number;
    /** What the bubble says: the value's text, or how to read any place, which a resting mouse then asks for. */
    bubble?: string | ((at: number) => string);
  }) {
  const restId = useId();
  const share = (at: number) => max > min ? Math.min(1, Math.max(0, (at - min) / (max - min))) : 0;
  // The handle stays inside the slider's ends, so its middle runs from half a handle to half a handle before the end.
  const place = (at: number) => `calc(${100 * share(at)}% + ${.5 - share(at)} * var(--range-thumb-size))`;
  const [aim, setAim] = useState<number | null>(null);
  const reads = typeof bubble === "function", at = reads && aim !== null ? min + aim * (max - min) : value;
  const point = (event: PointerEvent<HTMLInputElement>) => {
    if (event.pointerType !== "mouse") return;
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const handle = parseFloat(getComputedStyle(event.currentTarget).getPropertyValue("--range-thumb-size"));
    setAim(width > handle ? Math.min(1, Math.max(0, (event.clientX - left - handle / 2) / (width - handle))) : null);
  };
  const rests = rest !== undefined && rest < max;
  const slider = <>
    <input type="range" min={min} max={max} step={step} {...reads && { onPointerMove: point, onPointerLeave: () => setAim(null), onKeyDown: () => setAim(null) }} {...props} value={value} list={rests ? restId : undefined}
      className={className ? `lr-range ${className}` : "lr-range"}
      style={{ ...style, "--range-fill": `${100 * share(value)}%`, "--range-rest": rests ? place(rest) : undefined } as CSSProperties} />
    {rests && <datalist id={restId}><option value={rest} /></datalist>}
  </>;
  return bubble === undefined ? slider : <span className="lr-range-box">
    {slider}<span className="lr-comic-tip is-text" aria-hidden="true" style={{
      left: place(at),
      "--tooltip-caret": reads ? `clamp(14px, ${100 * share(at)}%, 100% - 14px)` : undefined,
    } as CSSProperties}>{reads ? bubble(at) : bubble}</span>
  </span>;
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
  onChange,
  label,
  description,
  truncateDescription,
  note,
  help,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  /** Supporting copy shown under the name and announced as the switch's description. */
  description?: string;
  /** Show a long value on one line and offer its full text on demand. */
  truncateDescription?: boolean;
  /** Reason why this switch is disabled, or extra accessible detail. */
  note?: string;
  /** Help about the setting, placed after its name. */
  help?: ReactNode;
}) {
  const id = useId();
  const disabledReason = disabled && note && note !== label ? note : undefined;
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
        // A disabled switch that explains itself stays in the Tab order, so the explanation is reached by keyboard.
        {...availability(disabled, Boolean(disabledReason || description), () => onChange(!checked))}
      />
  );
  return <span className="lr-switch-item">
    {description ? <span className="lr-switch-copy">
      {caption}
      {truncateDescription ? <Tooltip overflow={{ text: description, selector: "small" }}>{detail}</Tooltip> : detail}
    </span> : caption}
    {disabledReason ? <Tooltip text={disabledReason}>{control}</Tooltip> : control}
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
