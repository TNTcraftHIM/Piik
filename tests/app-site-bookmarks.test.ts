import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { SiteManagement } from "../src/client/components/living/SiteManagement";
import { AppSiteBookmarks } from "../src/client/pages/AppSiteBookmarks";
import { setCopy } from "../src/client/ui/copy";
// React detects text-input events when the DOM client loads.
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

test("initial Add returns focus to Add on Back and to the saved site on Save", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const origin = "https://friday.example";
  try {
    for (const exit of ["back", "save"]) {
      const render = (saved: boolean) => root.render(createElement(SiteManagement, {
        key: exit, adding: true, bookmarks: saved ? [{ id: "1", name: "", origin }] : [],
        currentOrigin: origin, sites: [], startupSite: "", ownedSites: [], busy: false,
        onSave: async () => render(true), onApprove: vi.fn(), onRevoke: vi.fn(),
        onRemove: vi.fn(), onStartup: vi.fn(), onOpen: vi.fn(),
      }));
      await act(() => render(false));
      const focus = vi.fn();
      const expected = exit === "back" ? "[data-site-add] button" : '[data-site-index="0"] .lr-site-row-manage';
      Object.assign(container.getElementsByTagName("section")[0], {
        querySelector: (selector: string) => selector === expected ? { focus } : null,
      });
      await act(() => exit === "back"
        ? dispatch("click", container.getElementsByTagName("button")[0])
        : dispatch("submit", container.getElementsByTagName("form")[0]));
      expect(focus).toHaveBeenCalledOnce();
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a failed bookmark refresh leaves saved rows available and can be retried", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const focusEvents = new EventTarget();
  Object.assign(window, {
    addEventListener: focusEvents.addEventListener.bind(focusEvents),
    removeEventListener: focusEvents.removeEventListener.bind(focusEvents),
  });
  vi.stubGlobal("location", new URL("https://launcher.example/client"));
  const fetchBookmarks = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", name: "Evening", origin: "https://evening.example" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", name: "Friday", origin: "https://evening.example" }] }));
  vi.stubGlobal("fetch", fetchBookmarks);
  const onChange = async () => {};
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startupSite: "", ownedSites: [], busy: false,
      onApprove: onChange, onRevoke: onChange, onStartup: onChange,
    })));
    expect(container.textContent).toContain("Evening");
    await act(async () => { focusEvents.dispatchEvent(new Event("focus")); });
    expect(container.textContent).toContain("Evening");
    expect(container.textContent).toContain("Could not load saved channels. Try again.");
    const retry = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("aria-label") === "Retry");
    expect(retry).toBeDefined();
    await act(async () => dispatch("click", retry));
    expect(fetchBookmarks).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("Friday");
    expect(container.textContent).not.toContain("Could not load saved channels. Try again.");
    const invitation = container.getElementsByTagName("input")[0];
    await act(() => dispatch("change", Object.assign(invitation, { type: "text", value: "https://friday.example" })));
    let failOpen!: (error: Error) => void;
    fetchBookmarks.mockImplementationOnce(() => new Promise((_resolve, reject) => { failOpen = reject; }));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Checking the channel address");
    await act(() => failOpen(new Error("unavailable")));
    // The address is well formed: the opening failed, so the field is not marked invalid and the action offers the retry.
    expect(invitation.getAttribute("aria-invalid")).toBe("false");
    expect(container.getElementsByTagName("form")[0].getElementsByTagName("button")[0].getAttribute("aria-label")).toBe("Retry");
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Could not open the channel");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
