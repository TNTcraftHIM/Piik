import { useCallback, useRef, useState } from "react";
import { useSurfaceDocument } from "../ui/panel-window";

/** Observe the panel's border box in local CSS pixels, before zoom or transforms. */
export function useSizeObserver(onSize: (width: number, height: number) => void) {
  const view = useSurfaceDocument()?.defaultView;
  return useCallback((element: HTMLElement | null) => {
    if (!element || !view) return;
    const measure = () => {
      const width = element.offsetWidth;
      if (width > 0) onSize(width, element.offsetHeight);
    };
    measure();
    const observer = new view.ResizeObserver(measure);
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [view, onSize]);
}

export function useElementWidth(initialWidth = 640) {
  const [width, setWidth] = useState(initialWidth);
  return [useSizeObserver(useCallback((value: number) => setWidth(value), [])), width] as const;
}

/** A layout chosen from the element's size, rendered again only when one of its choices changes. */
export function useElementLayout<T extends Record<string, boolean>>(initialSize: () => readonly [width: number, height: number],
  layoutFor: (width: number, height: number) => T) {
  const [layout, setLayout] = useState(() => layoutFor(...initialSize()));
  const current = useRef(layout);
  const update = useCallback((width: number, height: number) => {
    const next = layoutFor(width, height);
    for (const key in next) {
      if (next[key] !== current.current[key]) {
        current.current = next;
        setLayout(next);
        return;
      }
    }
  }, [layoutFor]);
  return [useSizeObserver(update), layout] as const;
}
