import { Children, isValidElement, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { Btn, Chip, SwitchItem } from "../src/client/components/living/primitives";

vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useId: () => "control",
}));

vi.mock("../src/client/ui/copy", () => ({
  useCopy: () => ({ t: (key: string) => key }),
}));

function button(node: ReactNode): ComponentProps<"button"> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(node)) return;
  if (node.type === "button") return node.props;
  return Children.toArray(node.props.children).map(button).find(Boolean);
}

const controls = {
  button: (activate: () => void) => Btn({ icon: "play", title: "playback.play", hint: "hint-route-p2p", onClick: activate }),
  chip: (activate: () => void) => Chip({ selected: false, title: "720p", hint: "hint-route-p2p", onClick: activate, children: "720p" }),
  "locked switch": (activate: () => void) => SwitchItem({ checked: false, label: "Setting", locked: true, note: "Fixed by room", hint: "hint-route-p2p", onChange: activate }),
};

describe("Hinted control activation", () => {
  it("keeps a dialog invoker focused so native modal dismissal can return to it", () => {
    const activate = vi.fn(), blur = vi.fn();
    const control = button(Btn({ icon: "sliders", title: "host.settings.button", textTooltip: true,
      hasPopup: "dialog", onClick: activate }))!;
    control.onClick!({ detail: 1, currentTarget: { blur } } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).toHaveBeenCalledOnce();
    expect(blur).not.toHaveBeenCalled();
  });

  it("does not wrap enabled SwitchItem in a tooltip or blur on click", () => {
    const activate = vi.fn(), blur = vi.fn();
    const node = SwitchItem({ checked: false, label: "Setting", hint: "hint-route-p2p", onChange: activate });
    const control = button(node)!;
    expect(control["aria-disabled"]).toBeUndefined();
    control.onClick!({ detail: 1, currentTarget: { blur } } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).toHaveBeenCalledWith(true);
    expect(blur).not.toHaveBeenCalled();
  });

  it.each([{ note: "Unavailable" }, { description: "Unavailable" }])("soft-disables a disabled SwitchItem that explains itself (%o) so the explanation remains reachable", explanation => {
    const activate = vi.fn();
    const control = button(SwitchItem({ checked: false, label: "Setting", disabled: true, ...explanation, onChange: activate }))!;
    expect(control["aria-disabled"]).toBe(true);
    expect(control.disabled).toBe(false);
    control.onClick!({ detail: 1, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).not.toHaveBeenCalled();
  });

  it.each(Object.entries(controls))("%s applies the chosen action before focus-leave commits a draft", (_name, render) => {
    const changes: string[] = [];
    let pendingDraft = true;
    const control = button(render(() => { pendingDraft = false; changes.push("chosen action"); }))!;
    const blur = vi.fn(() => { if (pendingDraft) changes.push("unconfirmed draft"); });

    control.onClick!({ detail: 1, currentTarget: { blur } } as unknown as MouseEvent<HTMLButtonElement>);

    expect(changes).toEqual(["chosen action"]);
    expect(blur).toHaveBeenCalledOnce();
  });

  it.each(Object.entries(controls))("%s keeps keyboard focus when activated", (_name, render) => {
    const activate = vi.fn();
    const blur = vi.fn();
    button(render(activate))!.onClick!({ detail: 0, currentTarget: { blur } } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).toHaveBeenCalledOnce();
    expect(blur).not.toHaveBeenCalled();
  });
});

describe("Busy control activation", () => {
  // The browser takes focus from a disabled button, so a disabled busy control is disabled for presses alone.
  it("keeps a busy control focusable while it ignores presses", () => {
    const activate = vi.fn();
    const busy = button(Btn({ icon: "refresh", title: "common.retry", busy: true, disabled: true, onClick: activate }))!;
    expect(busy.disabled).toBe(false);
    expect(busy["aria-disabled"]).toBe(true);
    busy.onClick!({ detail: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).not.toHaveBeenCalled();
    expect(button(Btn({ icon: "refresh", title: "common.retry", disabled: true, onClick: activate }))!.disabled).toBe(true);
  });
});
