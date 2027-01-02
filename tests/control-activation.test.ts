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
  chip: (activate: () => void) => Chip({ selected: false, title: "720p", textTooltip: true, onClick: activate, children: "720p" }),
  switch: (activate: () => void) => SwitchItem({ checked: false, label: "Setting", note: "Fixed by room", onChange: activate }),
};

describe("Hinted control activation", () => {
  it("does not wrap enabled SwitchItem in a tooltip", () => {
    const activate = vi.fn();
    const node = SwitchItem({ checked: false, label: "Setting", onChange: activate });
    const control = button(node)!;
    expect(control["aria-disabled"]).toBeUndefined();
    control.onClick!({ detail: 1 } as MouseEvent<HTMLButtonElement>);
    expect(activate).toHaveBeenCalledWith(true);
  });

  it.each([{ note: "Unavailable" }, { description: "Unavailable" }])("soft-disables a disabled SwitchItem that explains itself (%o) so the explanation remains reachable", explanation => {
    const activate = vi.fn();
    const control = button(SwitchItem({ checked: false, label: "Setting", disabled: true, ...explanation, onChange: activate }))!;
    expect(control["aria-disabled"]).toBe(true);
    expect(control.disabled).toBe(false);
    control.onClick!({ detail: 1, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).not.toHaveBeenCalled();
  });

  it.each(Object.entries(controls))("%s keeps its focus after a mouse press, so its panel still hears the next key", (_name, render) => {
    const activate = vi.fn(), blur = vi.fn();
    button(render(activate))!.onClick!({ detail: 1, currentTarget: { blur } } as unknown as MouseEvent<HTMLButtonElement>);
    expect(activate).toHaveBeenCalledOnce();
    expect(blur).not.toHaveBeenCalled();
  });
});

describe("Busy control activation", () => {
  // The browser takes focus from a disabled button, so a disabled busy control is disabled for presses alone.
  it.each([0, 1, 2])("keeps a busy control focusable and consumes a press with click count %i", detail => {
    const activate = vi.fn();
    const busy = button(Btn({ icon: "refresh", title: "common.retry", busy: true, disabled: true, onClick: activate }))!;
    expect(busy.disabled).toBe(false);
    expect(busy["aria-disabled"]).toBe(true);
    expect(busy["aria-busy"]).toBe(true);
    const preventDefault = vi.fn(), stopPropagation = vi.fn();
    busy.onClick!({ detail, preventDefault, stopPropagation } as unknown as MouseEvent<HTMLButtonElement>);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
    expect(button(Btn({ icon: "refresh", title: "common.retry", disabled: true, onClick: activate }))!.disabled).toBe(true);
  });
});
