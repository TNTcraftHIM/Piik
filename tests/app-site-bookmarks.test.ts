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

test("canceling Open leaves a newer attempt in charge of Browser navigation", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  const assign = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("https://launcher.example/client"), { assign }));
  let finishFirst!: (result: { opened: boolean }) => void;
  let finishRetry!: (result: Response) => void;
  const fetchSite = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [] }))
    .mockResolvedValueOnce({ ok: true, status: 200, json: () => new Promise(resolve => { finishFirst = resolve; }) })
    .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
  vi.stubGlobal("fetch", fetchSite);
  const change = async () => {};
  const target = "https://invite.example/room";
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startupSite: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change, onStartup: change,
    })));
    const form = container.getElementsByTagName("form")[0];
    const action = () => form.getElementsByTagName("button")[0];
    await act(() => dispatch("change", Object.assign(form.getElementsByTagName("input")[0], { type: "text", value: target })));
    await act(async () => dispatch("submit", form));
    expect(action().getAttribute("aria-label")).toBe("Cancel");
    await act(() => dispatch("click", action()));
    expect(fetchSite.mock.calls[1][1].signal.aborted).toBe(true);
    await act(async () => dispatch("submit", form));
    await act(() => finishFirst({ opened: false }));
    expect(action().getAttribute("aria-label")).toBe("Cancel");
    expect(assign).not.toHaveBeenCalled();
    await act(() => finishRetry(Response.json({ opened: false })));
    expect(assign.mock.calls).toEqual([[target]]);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("bookmark writes wait for the invitation request to release its certificate prompt", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", new URL("https://launcher.example/client"));
  const bookmark = { id: "1", name: "Friday", origin: "https://saved.example" };
  const fetchLauncher = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [] }))
    .mockImplementationOnce((_url, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }))
    .mockResolvedValueOnce(Response.json({ bookmarks: [bookmark] }));
  vi.stubGlobal("fetch", fetchLauncher);
  const change = async () => {};
  const form = (className: string) => Array.from(container.getElementsByTagName("form"))
    .find(node => node.getAttribute("class") === className)!;
  const save = () => form("lr-site-form").getElementsByTagName("button")[0];
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startupSite: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change, onStartup: change,
    })));
    const add = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === "Save a channel");
    await act(() => dispatch("click", add));
    const bookmarkForm = form("lr-site-form"), invitation = form("lr-site-bookmark-open");
    await act(() => dispatch("change", Object.assign(bookmarkForm.getElementsByTagName("input")[1], { type: "text", value: bookmark.origin })));
    await act(() => dispatch("change", Object.assign(invitation.getElementsByTagName("input")[0], { type: "text", value: "https://invite.example" })));
    await act(() => dispatch("submit", invitation));
    expect(container.textContent).toContain("Checking the channel address");
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/client-launcher/open");
    const saveBlocked = save().hasAttribute("disabled");
    await act(() => dispatch("submit", bookmarkForm));
    expect(fetchLauncher).toHaveBeenCalledTimes(2);
    expect(saveBlocked).toBe(true);

    await act(() => dispatch("click", invitation.getElementsByTagName("button")[0]));
    expect(fetchLauncher.mock.calls[1][1].signal.aborted).toBe(true);
    expect(save().hasAttribute("disabled")).toBe(false);
    await act(async () => dispatch("submit", bookmarkForm));
    expect(fetchLauncher.mock.calls[2][0]).toBe("/api/client-launcher/bookmarks");
    expect(container.textContent).toContain(bookmark.name);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});
