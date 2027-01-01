import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { arrowKeyStep } from "../../ui/arrow-step";
import { DRAG_ACTIVATION_DISTANCE_PX } from "../../ui/control-timing";
import { useCopy, type CopyKey } from "../../ui/copy";
import { onDocumentInactive } from "../../ui/document-active";
import { Glyph } from "../../ui/icons";
import { useLayer } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { isDismissKey } from "../../ui/shortcut-key";
import { heldDirections } from "../../remote-control/keyboard";
import type { PadOutput } from "../../remote-control/pad-output";
import type { RemoteInputState } from "../../remote-control/protocol";
import type { RemoteTouchpad } from "../../remote-control/touchpad";
import {
  defaultPadSize, freePadPlace, GAMEPAD_BUTTONS, GAMEPAD_CONTROLS, isDirectional, isPadKeys, isTallPad, joinPadKeys, MAX_COMBINED_KEYS,
  movePadControl, PAD_DEFAULTS, PAD_OPACITY, PAD_SIZE, padKeys, padLayoutKey, padUnit, POINTER_CONTROLS,
  type PadControl, type PadMode, type PadView, type RemotePadPreferences,
} from "../../remote-control/pad-layout";
import { Btn, Chip, FieldCap, RangeSlider, SegmentedChoice } from "./primitives";
import { ARROW_KEYS, ENTRY_KEYS, NAVIGATION_KEYS, useRemoteKeys } from "./remote-keys";
import "./remote-pad.css";

const NAMES: Record<string, CopyKey> = {
  "left-stick": "remote.leftStick", "right-stick": "remote.rightStick", dpad: "remote.dpad",
  wasd: "remote.directionPad", arrows: "remote.arrowStick", "mouse-stick": "remote.mouseStick",
  "mouse:0": "remote.mouseLeft", "mouse:1": "remote.mouseMiddle", "mouse:2": "remote.mouseRight",
};
/** Signs a keyboard key explains by its place, written out on a button of its own. */
const WORDS: Record<string, string> = { "⇧": "Shift", "␣": "Space" };
const MOUSE_BUTTONS = ["M12 3v8H6V9a6 6 0 0 1 6-6Z", "M10.5 6h3v5h-3Z", "M12 3a6 6 0 0 1 6 6v2h-6Z"];

/** A mouse with the button it presses filled in, or only its outline. */
function MouseFace({ button }: { button?: number }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 3a6 6 0 0 1 6 6v6a6 6 0 0 1-12 0V9a6 6 0 0 1 6-6ZM6 11h12M12 3v8" />
    {button !== undefined && <path className="is-filled" d={MOUSE_BUTTONS[button]} />}
  </svg>;
}

type Contact = { id: string; element: HTMLElement; drag?: { x: number; y: number; from: PadControl; moved?: PadControl } };

/** The controls a phone lays over the picture: a game controller, or keys and mouse buttons. Each finger owns what it
 *  touches. The picture between them stays the pointer's. */
export function RemotePad({ pointer, output, gamepad, platform, view, pad, onChange }: {
  pointer: RemoteTouchpad; output: PadOutput;
  /** The sharing computer takes a game controller. */
  gamepad: boolean;
  platform: RemoteInputState["platform"]; view: PadView;
  pad: RemotePadPreferences; onChange(patch: Partial<RemotePadPreferences>): void;
}) {
  const { t } = useCopy();
  const owner = useSurfaceDocument();
  const layer = useRef<HTMLDivElement>(null);
  const contacts = useRef(new Map<number, Contact>());
  const mode: PadMode = gamepad ? pad.mode : "keyboard";
  const unit = padUnit(view), size = { width: view.width / unit, height: view.height / unit };
  const layoutKey = padLayoutKey(mode, isTallPad(view));
  const [dragged, setDragged] = useState<PadControl | null>(null);
  const saved = pad.layouts[layoutKey] ?? PAD_DEFAULTS[layoutKey];
  const controls = saved.map(control => control.id === dragged?.id ? dragged : control);
  const [held, setHeld] = useState<readonly string[]>([]);
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const faces = usePadFaces(platform);
  const save = (next: PadControl[]) => onChange({ layouts: { ...pad.layouts, [layoutKey]: next } });

  const follow = (contact: Contact, x: number, y: number) => {
    const { element, id } = contact, box = element.getBoundingClientRect();
    const dx = (x - box.left) * 2 / box.width - 1, dy = (y - box.top) * 2 / box.height - 1;
    const reach = Math.max(1, Math.hypot(dx, dy));
    const thumb = element.querySelector<HTMLElement>("i");
    const travel = thumb ? (element.clientWidth - thumb.offsetWidth) / 2 : 0;
    element.style.setProperty("--thumb-x", `${dx / reach * travel}px`);
    element.style.setProperty("--thumb-y", `${dy / reach * travel}px`);
    element.dataset.held = heldDirections(dx / reach, dy / reach).join(" ");
    output.direct(id, dx / reach, dy / reach);
  };
  const letGo = (id: number) => {
    const contact = contacts.current.get(id);
    if (!contact) return;
    contacts.current.delete(id);
    if (contact.drag) {
      if (contact.drag.moved) { replace(contact.id, contact.drag.moved); setDragged(null); }
      return;
    }
    if (isDirectional(contact.id)) {
      rest(contact.element);
      output.direct(contact.id, 0, 0);
    } else { output.release(id); setHeld(output.held); }
  };
  const letAllGo = useEffectEvent(() => {
    for (const { element } of contacts.current.values()) rest(element);
    contacts.current.clear();
    output.reset();
    setHeld([]); setDragged(null);
  });
  useEffect(() => owner ? onDocumentInactive(owner, letAllGo) : undefined, [owner]);
  // A change of layout takes the controls from under the fingers that hold them.
  useLayoutEffect(() => letAllGo, [output, layoutKey, editing]);
  useLayoutEffect(() => {
    pointer.setMode("look");
    return () => pointer.setMode("direct");
  }, [pointer]);

  const move = (control: PadControl, dx: number, dy: number) => movePadControl(control, dx / unit, -dy / unit, size);
  const replace = (id: string, next?: PadControl) => save(saved.flatMap(control => control.id !== id ? control : next ?? []));
  const chosen = editing ? controls.find(control => control.id === selected) : undefined;
  const close = () => {
    setEditing(false); setSelected(null);
    // The picture's own keys go on from where they were.
    layer.current?.parentElement?.focus({ preventScroll: true });
  };
  useLayer(editing, close);

  const pressed = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-pad-control]") : null;
    if (event.button !== 0) return;
    if (!element) { if (event.target === event.currentTarget) setSelected(null); return; }
    event.preventDefault();
    const id = element.dataset.padControl!, control = controls.find(value => value.id === id)!;
    if ((editing || isDirectional(id)) && [...contacts.current.values()].some(contact => contact.id === id)) return;
    element.setPointerCapture(event.pointerId);
    const contact: Contact = { id, element };
    contacts.current.set(event.pointerId, contact);
    if (editing) contact.drag = { x: event.clientX, y: event.clientY, from: control };
    else if (isDirectional(id)) follow(contact, event.clientX, event.clientY);
    else { output.press(event.pointerId, id); setHeld(output.held); }
  };
  const moved = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const contact = contacts.current.get(event.pointerId);
    if (!contact) return;
    if (contact.drag) {
      const { x, y, from } = contact.drag, dx = event.clientX - x, dy = event.clientY - y;
      if (!contact.drag.moved && Math.hypot(dx, dy) < DRAG_ACTIVATION_DISTANCE_PX) return;
      contact.drag.moved = move(from, dx, dy);
      setSelected(contact.id); setDragged(contact.drag.moved);
    } else if (isDirectional(contact.id)) follow(contact, event.clientX, event.clientY);
    else {
      // A thumb slides from one button onto the next. Between them it still holds the last one.
      const under = event.currentTarget.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-pad-control]");
      const id = under?.dataset.padControl;
      if (!id || id === contact.id || isDirectional(id) || !event.currentTarget.contains(under)) return;
      contact.id = id;
      output.press(event.pointerId, id); setHeld(output.held);
    }
  };
  const ended = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const contact = contacts.current.get(event.pointerId);
    if (event.type === "pointerup" && contact?.drag && !contact.drag.moved) setSelected(contact.id === selected ? null : contact.id);
    letGo(event.pointerId);
  };

  return <div ref={layer} className="lr-remote-pad" role="group" aria-label={t("remote.pad")} data-editing={editing || undefined}
    style={{ "--pad-opacity": pad.opacity, "--pad-unit": `${unit}px` } as CSSProperties}
    onPointerDown={pressed} onPointerMove={moved} onPointerUp={ended} onPointerCancel={ended} onLostPointerCapture={ended}
    // The keys stay with the picture: a press here moves no focus.
    onMouseDown={event => { event.stopPropagation(); if (event.target instanceof Element && event.target.closest("[data-pad-control]")) event.preventDefault(); }}
    onMouseUp={event => event.stopPropagation()} onMouseMove={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onAuxClick={event => event.stopPropagation()} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
    onFocus={event => event.stopPropagation()} onBlur={event => event.stopPropagation()} onKeyUp={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (editing && isDismissKey(event.nativeEvent)) { event.preventDefault(); close(); }
    }}>
    {controls.map(control => <button key={control.id} type="button" data-pad-control={control.id}
      className={`lr-pad-control${isDirectional(control.id) ? control.id === "dpad" ? " is-dpad" : " is-stick" : ""}`}
      aria-label={faces.name(control.id)} aria-pressed={editing ? control.id === selected : undefined} tabIndex={editing ? 0 : -1}
      data-down={held.includes(control.id) || undefined}
      style={{ "--x": control.x, "--y": control.y, "--size": control.size, "--side": control.side === "left" ? 0 : 1 } as CSSProperties}
      onClick={event => {
        // Assistive technology presses without a pointer.
        if (event.detail !== 0) return;
        if (editing) setSelected(control.id === selected ? null : control.id);
        else if (!isDirectional(control.id)) { output.press(-1, control.id); output.release(-1); }
      }}
      onKeyDown={event => {
        if (!editing) return;
        const step = arrowKeyStep(event.key);
        if (step) { event.preventDefault(); setSelected(control.id); replace(control.id, move(control, step.dx, step.dy)); }
        else if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); replace(control.id); }
      }}>{faces.face(control.id)}</button>)}
    {editing ? <PadSettings key={String(isTallPad(view))} mode={mode} gamepad={gamepad} pad={pad} onChange={onChange} close={close} faces={faces}
      controls={saved} chosen={chosen} changed={pad.layouts[layoutKey] !== undefined}
      onSize={next => chosen && replace(chosen.id, move({ ...chosen, size: next }, 0, 0))}
      onRemove={() => { if (chosen) replace(chosen.id); setSelected(null); }}
      onReset={() => { onChange({ layouts: { ...pad.layouts, [layoutKey]: undefined } }); setSelected(null); }}
      onPick={(id, instead) => {
        if (instead) replace(instead, move({ ...controls.find(control => control.id === instead)!, id,
          ...isDirectional(id) !== isDirectional(instead) && { size: defaultPadSize(id) } }, 0, 0));
        else save([...saved, freePadPlace(saved, id, size)]);
        setSelected(id);
      }} />
      : <button type="button" className="lr-pad-settings-open" aria-label={t("remote.padSettings")}
        onClick={() => setEditing(true)}><Glyph name="sliders" size={18} /></button>}
  </div>;
}

function rest(element: HTMLElement) {
  element.style.removeProperty("--thumb-x");
  element.style.removeProperty("--thumb-y");
  delete element.dataset.held;
}

function usePadFaces(platform: RemoteInputState["platform"]) {
  const { t } = useCopy();
  const { modifiers, rows, editing, keyName } = useRemoteKeys(platform);
  const groups = [[...modifiers, ...ENTRY_KEYS, ...NAVIGATION_KEYS, ...ARROW_KEYS], rows.letters.flat(), rows.symbols.flat(),
    [...rows.functions.flat(), ...editing]];
  const captions = new Map(groups.flat().map(([caption, code]) => [code, WORDS[caption] ?? caption]));
  const caption = (code: string) => captions.get(code) ?? code;
  const text = (id: string) => id.startsWith("button:") ? GAMEPAD_BUTTONS[Number(id.slice(7)) as keyof typeof GAMEPAD_BUTTONS] ?? id
    : padKeys(id).map(caption).join("+");
  const face = (id: string): ReactNode => {
    if (id === "dpad" || id === "arrows") return <>{ARROW_KEYS.map(([arrow]) => <span key={arrow}>{arrow}</span>)}{id === "arrows" && <i />}</>;
    if (id === "wasd") return <>{[..."WASD"].map(letter => <span key={letter}>{letter}</span>)}<i /></>;
    if (id === "left-stick" || id === "right-stick") return <i>{id === "left-stick" ? "L" : "R"}</i>;
    if (id === "mouse-stick") return <i><MouseFace /></i>;
    if (id.startsWith("mouse:")) return <MouseFace button={Number(id.slice(6))} />;
    // Keys pressed together stand on lines of their own, as large as the longest allows.
    const lines = text(id).split("+");
    const scale = Math.min(1, 3.2 / Math.max(...lines.map(line => line.length)), 2.4 / lines.length);
    return <b style={{ "--scale": scale } as CSSProperties}>{lines.map(line => <span key={line}>{line}</span>)}</b>;
  };
  const name = (id: string) => NAMES[id] ? t(NAMES[id]) : id.startsWith("button:") ? text(id)
    : padKeys(id).map(code => keyName(caption(code), code)).join(" + ");
  return { face, text, name, keyGroups: groups.map(group => group.map(([, code]) => code)) };
}

function PadSettings({ mode, gamepad, pad, controls, chosen, changed, faces, onChange, onSize, onRemove, onReset, onPick, close }: {
  mode: PadMode; gamepad: boolean; pad: RemotePadPreferences; controls: readonly PadControl[]; chosen?: PadControl; changed: boolean;
  faces: ReturnType<typeof usePadFaces>;
  onChange(patch: Partial<RemotePadPreferences>): void; onSize(size: number): void; onRemove(): void; onReset(): void;
  onPick(id: string, instead?: string): void; close(): void;
}) {
  const { t } = useCopy();
  const card = useRef<HTMLElement>(null);
  const [picking, setPicking] = useState<{ instead?: string } | null>(null);
  const [picked, setPicked] = useState<readonly string[]>([]);
  // The card moves off a control that lies under it.
  const [place, setPlace] = useState({ x: 0, y: 0 });
  const grip = useRef<{ x: number; y: number } | null>(null);
  const drag = (event: PointerEvent<HTMLElement>) => {
    if (grip.current) setPlace({ x: event.clientX - grip.current.x, y: event.clientY - grip.current.y });
  };
  useEffect(() => card.current?.focus({ preventScroll: true }), [picking]);
  const pick = (instead?: string) => { setPicked(instead ? isPadKeys(instead) ? padKeys(instead) : [instead] : []); setPicking({ instead }); };
  // Keys combine. A stick or a button of its own stands alone.
  const toggle = (id: string) => setPicked(current => current.includes(id) ? current.filter(value => value !== id)
    : isPadKeys(id) && current.every(isPadKeys) ? current.length < MAX_COMBINED_KEYS ? [...current, id] : current : [id]);
  const result = joinPadKeys(picked);
  const taken = controls.some(control => control.id === result);
  const chip = (id: string) => <Chip key={id} title={faces.name(id)} selected={picked.includes(id)}
    disabled={!isPadKeys(id) && id !== picking?.instead && controls.some(control => control.id === id)} onClick={() => toggle(id)}>
    {NAMES[id] ? t(NAMES[id]) : faces.text(id)}</Chip>;
  const range = chosen ? { label: "remote.padSize", min: PAD_SIZE[0], max: PAD_SIZE[1], value: chosen.size, set: onSize } as const
    : { label: "interaction.overlay.opacity", min: PAD_OPACITY[0], max: PAD_OPACITY[1], value: pad.opacity, set: (opacity: number) => onChange({ opacity }) } as const;
  const title = t(!picking ? "remote.padSettings" : picking.instead ? "remote.padReplace" : "remote.padAdd");

  return <section ref={card} tabIndex={-1} className="lr-pad-settings" aria-label={title}
    style={{ "--move-x": `${place.x}px`, "--move-y": `${place.y}px` } as CSSProperties}>
    <div className="lr-remote-panel-header" onPointerMove={drag} onLostPointerCapture={() => { grip.current = null; }}
      onPointerDown={event => {
        if (event.button !== 0 || event.target instanceof Element && event.target.closest("button")) return;
        const box = card.current!, room = box.offsetParent;
        if (!room) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        // Start at the visible position even if the picture has shrunk since the last drag.
        const rect = box.getBoundingClientRect(), bounds = room.getBoundingClientRect();
        grip.current = { x: event.clientX - (rect.x - bounds.x - (bounds.width - rect.width) / 2),
          y: event.clientY - (rect.y - bounds.y - box.offsetTop) };
      }}>
      {picking && <Btn icon="arrowLeft" size="compact" quiet textTooltip hintPlace="below" title="common.back" onClick={() => setPicking(null)} />}
      <strong>{!picking && <Glyph name="gamepad" size={18} />}{title}</strong>
      {picking ? <Btn icon="check" title={picking.instead ? "remote.padReplace" : "remote.padAdd"} textTooltip hintPlace="below"
        tone="primary" size="compact" disabled={!picked.length || taken} onClick={() => { onPick(result, picking.instead); setPicking(null); }} />
        : <Btn icon="x" size="compact" quiet textTooltip hintPlace="below" className="lr-popover-close" title="common.close" onClick={close} />}
    </div>
    {picking ? <div className="lr-pad-picker">
      {mode === "keyboard" && <p>{t("remote.padCombination")}</p>}
      {(mode === "gamepad" ? [GAMEPAD_CONTROLS] : [POINTER_CONTROLS, ...faces.keyGroups]).map((group, index) => <div key={index}>{group.map(chip)}</div>)}
    </div> : <>
      {gamepad ? <SegmentedChoice label={t("remote.padSettings")} value={mode} onChange={value => onChange({ mode: value })} options={[
        { value: "gamepad", label: t("remote.gamepadMode") },
        { value: "keyboard", label: t("remote.keyboardMouseMode") },
      ]} /> : <p>{t("remote.padKeyboardOnly")}</p>}
      <div className="lr-pad-range"><FieldCap k={range.label} />
        <RangeSlider min={range.min} max={range.max} step={.1} value={range.value} aria-label={t(range.label)}
          onChange={event => range.set(Number(event.currentTarget.value))} /></div>
      <div className="lr-pad-actions">
        {chosen ? <>
          <Btn icon="switchSource" cap="remote.padReplace" title="remote.padReplace" size="compact" onClick={() => pick(chosen.id)} />
          <Btn icon="trash" cap="remote.padRemove" title="remote.padRemove" size="compact" onClick={onRemove} />
        </> : <>
          <Btn icon="plus" cap="remote.padAdd" title="remote.padAdd" size="compact" onClick={() => pick()} />
          <Btn icon="refresh" cap="remote.padReset" title="remote.padReset" size="compact" disabled={!changed} onClick={onReset} />
        </>}
      </div>
      <p>{chosen ? faces.name(chosen.id) : t("remote.padHelp")}</p>
    </>}
  </section>;
}
