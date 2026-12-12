import { useLayoutEffect, useRef, type ComponentProps } from "react";

/** The shared selection surface follows its item across rows and size changes. */
export function WrappingSegmentedControl({ children, className = "", ...props }: ComponentProps<"div">) {
  const control = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = control.current!;
    const selected = element.querySelector<HTMLElement>(".is-selected");
    if (!selected) {
      element.removeAttribute("data-placed");
      return;
    }
    const measure = () => {
      // A closed dialog has a selection but no layout yet.
      if (!selected.offsetWidth || !selected.offsetHeight) {
        element.removeAttribute("data-placed");
        return;
      }
      // Include tooltip offset parents without measuring opening or press transforms.
      let x = 0, y = 0;
      for (let item: HTMLElement | null = selected; item && item !== element; item = item.offsetParent as HTMLElement | null) {
        x += item.offsetLeft;
        y += item.offsetTop;
      }
      element.style.setProperty("--lr-selection-x", `${x}px`);
      element.style.setProperty("--lr-selection-y", `${y}px`);
      element.style.setProperty("--lr-selection-width", `${selected.offsetWidth}px`);
      element.style.setProperty("--lr-selection-height", `${selected.offsetHeight}px`);
      // The surface is drawn only once it has a place, so it never travels there from the corner.
      element.dataset.placed = "";
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [children]);
  return <div {...props} ref={control} className={`lr-toggle is-wrapping ${className}`}>{children}</div>;
}
