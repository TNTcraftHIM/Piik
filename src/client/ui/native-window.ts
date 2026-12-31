import { installCaptionTouch } from "./caption-touch";
import controls from "./window-controls.json";
import { windowAppearance } from "./window-appearance";
import { applyWindowTheme } from "./theme";
import { applyWindowCopy } from "./copy";
import { isLang } from "../locales/meta";
import "./native-window.css";

type PageBounds = { x: number; y: number; width: number; height: number };

declare global {
  interface Window {
    piikNativeWindow?: "integrated" | "system";
    piikMountWatchPage?: (pageId: string, bounds: PageBounds | null) => Promise<boolean>;
    ipc?: { postMessage(message: string): void };
  }
}

export const nativeBookmarkWindow = window.piikNativeWindow === "system"
  && location.pathname === "/app" && new URLSearchParams(location.search).has("bookmarks");

// The Windows host supplies these capabilities. Content requests bar gestures
// and describes appearance and the slot for the separately trusted caption controls.

function mouseGesture(event: MouseEvent): "drag" | "maximize" | "systemmenu" | null {
  if (event.type === "contextmenu") return event.button === 2 ? "systemmenu" : null;
  if (event.button !== 0 || event.detail > 2) return null;
  return event.detail === 2 ? "maximize" : "drag";
}

function containsPoint(rect: DOMRectReadOnly, x: number, y: number): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** What a press on a window's bar means: the first one moves the window, the second maximizes. */
export function barGesture(event: MouseEvent, bar: string, controls: string): "drag" | "maximize" | "systemmenu" | null {
  const target = event.target instanceof Element ? event.target : null;
  if (!target?.closest(bar) || target.closest(controls)) return null;
  return mouseGesture(event);
}
if (window.piikNativeWindow) {
  const root = document.documentElement;
  root.dataset.piikNativeWindow = window.piikNativeWindow;
  root.style.setProperty("--native-caption-height", `${controls.height}px`);
}

if (window.piikNativeWindow && window.ipc) {
  const integrated = window.piikNativeWindow === "integrated";
  if (nativeBookmarkWindow) {
    window.addEventListener("piik-window-appearance", event => {
      const { detail } = event as CustomEvent<{ theme?: unknown; language?: unknown } | null>;
      if (detail?.theme === "light" || detail?.theme === "dark") applyWindowTheme(detail.theme);
      if (isLang(detail?.language)) applyWindowCopy(detail.language);
    });
  }
  const ipc = window.ipc;
  const root = document.documentElement;
  const headers = ".c3-site-bar,.lr-app > .lr-top,.lr-launcher-shell > .lr-top,.c3-monitor.is-theater > .c3-monitor-heading";
  const barControls = "button,a,input,select,textarea,[role=button],[popover],dialog,.lr-comic-tip-wrap.is-disabled-trigger";
  let removeTouch: (() => void) | undefined;
  let observed: Element | undefined;
  let previousAppearance = "";
  let previousHeader = "";
  let scheduled = false;
  const resize = integrated ? new ResizeObserver(schedule) : null;

  /** What holds the page: a modal, or a settings sheet that cannot be left yet and so dims the room beside it. */
  function topModal(): Element | undefined {
    return [...document.querySelectorAll("dialog:modal, dialog[data-modal-material]:popover-open")].at(-1);
  }

  function captionMetric(property: "--native-caption-width" | "--native-caption-height", fallback: number): number {
    const raw = typeof getComputedStyle === "function" ? getComputedStyle(root)?.getPropertyValue?.(property) : "";
    const parsed = parseFloat(raw ?? "");
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  function activeHeader(): Element | undefined {
    const width = captionMetric("--native-caption-width", controls.width);
    const height = captionMetric("--native-caption-height", controls.height);
    return [...document.querySelectorAll(headers)].find(element => {
      const rect = element.getBoundingClientRect();
      return rect.width >= width && rect.height >= height
        && rect.top >= 0 && rect.top + height <= innerHeight
        && getComputedStyle(element).visibility === "visible";
    });
  }

  function modalBarPoint(event: Pick<MouseEvent, "target" | "clientX" | "clientY">, modal = topModal()): boolean {
    // A press beside a modal reaches its backdrop; one beside a sheet that holds the page reaches only the page itself.
    const target = event.target as Element | null;
    if (!modal || document.fullscreenElement || target !== modal && target !== document.body && target !== root) return false;
    if (containsPoint(modal.getBoundingClientRect(), event.clientX, event.clientY)) return false;
    const header = activeHeader();
    if (!header) return false;
    const rect = header.getBoundingClientRect();
    const width = captionMetric("--native-caption-width", controls.width);
    const height = captionMetric("--native-caption-height", controls.height);
    return event.clientX >= rect.left && event.clientX < rect.right - width
      && event.clientY >= rect.top && event.clientY < Math.min(rect.bottom, rect.top + height);
  }

  function modalMaterial(): "surface" | "image" | null {
    const material = topModal()?.getAttribute("data-modal-material");
    return material === "surface" || material === "image" ? material : null;
  }

  function report(): void {
    scheduled = false;
    const appearance = JSON.stringify(windowAppearance(root, modalMaterial()));
    if (appearance !== previousAppearance) {
      ipc.postMessage(appearance);
      previousAppearance = appearance;
    }
    if (!integrated) return;
    const header = activeHeader();
    if (header !== observed) {
      resize?.disconnect();
      removeTouch?.();
      removeTouch = header && installCaptionTouch(header, barControls, event => modalBarPoint(event));
      observed = header;
      if (header) resize?.observe(header);
    }
    const rect = header?.getBoundingClientRect();
    const width = captionMetric("--native-caption-width", controls.width);
    const message = JSON.stringify({ kind: "header", slot: rect && !document.fullscreenElement
      ? [rect.right - width, rect.top] : null });
    if (message !== previousHeader) {
      ipc.postMessage(message);
      previousHeader = message;
    }
  }

  function schedule(): void {
    if (!scheduled) { scheduled = true; requestAnimationFrame(report); }
  }

  new MutationObserver(schedule).observe(root, { subtree: true, childList: true,
    attributes: true, attributeFilter: integrated
      ? ["class", "hidden", "data-theme", "lang", "open", "data-modal-material"]
      : ["data-theme", "lang", "open", "data-modal-material"] });
  if (integrated) {
    // The host moves the window. WebView2 recomputes a CSS drag region on the App's window
    // thread after each layout change and answers each pointer move over it there, which stalls
    // every window of the App; so the bar is ordinary content that asks on a press.
    const handleBar = (event: MouseEvent) => {
      if (document.fullscreenElement) return;
      const modal = topModal();
      if (modal) {
        const gesture = mouseGesture(event);
        if (!gesture || !modalBarPoint(event, modal)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        ipc.postMessage(JSON.stringify({ kind: gesture }));
        return;
      }
      const gesture = barGesture(event, headers, barControls);
      if (!gesture) return;
      // The system's move loop takes the release, so the page must not start a gesture of its own.
      event.preventDefault();
      ipc.postMessage(JSON.stringify({ kind: gesture }));
    };
    addEventListener("mousedown", handleBar, true);
    addEventListener("contextmenu", handleBar, true);
    addEventListener("resize", schedule);
    addEventListener("scroll", schedule, { capture: true, passive: true });
    document.addEventListener("fullscreenchange", schedule);
    root.style.setProperty("--native-caption-width", `${controls.width}px`);
  }
  report();
}
