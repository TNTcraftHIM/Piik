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
        onRemove: vi.fn(), onOpen: vi.fn(),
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
  vi.stubGlobal("location", new URL("https://launcher.example/app"));
  const fetchBookmarks = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", name: "Evening", origin: "https://evening.example" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", name: "Friday", origin: "https://evening.example" }] }));
  vi.stubGlobal("fetch", fetchBookmarks);
  const onChange = async () => {};
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startupSite: "", ownedSites: [], busy: false,
      onApprove: onChange, onRevoke: onChange,
    })));
    expect(container.textContent).toContain("Evening");
    await act(async () => { focusEvents.dispatchEvent(new Event("focus")); });
    expect(container.textContent).toContain("Evening");
    expect(container.textContent).toContain("Couldn’t load saved channels. Try again.");
    const retry = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("aria-label") === "Retry");
    expect(retry).toBeDefined();
    await act(async () => dispatch("click", retry));
    expect(fetchBookmarks).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("Friday");
    expect(container.textContent).not.toContain("Couldn’t load saved channels. Try again.");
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
    expect(container.textContent).toContain("Couldn’t open the channel");
    for (const [reason, message] of [
      ["timeout", "The channel took too long to respond"],
      ["service_unavailable", "The channel service is temporarily unavailable"],
      [undefined, "Couldn’t verify the channel"],
    ]) {
      fetchBookmarks.mockResolvedValueOnce(Response.json({ detail: "site_unavailable", reason }, { status: 503 }));
      await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
      expect(container.textContent).toContain(message);
      expect(invitation.value).toBe("https://friday.example");
    }
    fetchBookmarks.mockResolvedValueOnce(Response.json({ opened: true }));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.textContent).not.toContain("Couldn’t verify the channel");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("canceling Open leaves a newer attempt in charge of Browser navigation", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  const assign = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("https://launcher.example/app"), { assign }));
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
      onApprove: change, onRevoke: change,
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

test("canceling an invitation check re-enables bookmark writes", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", new URL("https://launcher.example/app"));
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
      onApprove: change, onRevoke: change,
    })));
    const add = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === "Save a channel");
    await act(() => dispatch("click", add));
    const bookmarkForm = form("lr-site-form"), invitation = form("lr-site-bookmark-open");
    await act(() => dispatch("change", Object.assign(bookmarkForm.getElementsByTagName("input")[1], { type: "text", value: bookmark.origin })));
    await act(() => dispatch("change", Object.assign(invitation.getElementsByTagName("input")[0], { type: "text", value: "https://invite.example" })));
    await act(() => dispatch("submit", invitation));
    expect(container.textContent).toContain("Checking the channel address");
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/app-launcher/open");
    const saveBlocked = save().hasAttribute("disabled");
    await act(() => dispatch("submit", bookmarkForm));
    expect(fetchLauncher).toHaveBeenCalledTimes(2);
    expect(saveBlocked).toBe(true);

    await act(() => dispatch("click", invitation.getElementsByTagName("button")[0]));
    expect(fetchLauncher.mock.calls[1][1].signal.aborted).toBe(true);
    expect(save().hasAttribute("disabled")).toBe(false);
    await act(async () => dispatch("submit", bookmarkForm));
    expect(fetchLauncher.mock.calls[2][0]).toBe("/api/app-launcher/bookmarks");
    expect(container.textContent).toContain(bookmark.name);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("idle launcher opens bookmarks and invitations in one click without a switch confirmation modal", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    close: vi.fn(),
  });
  vi.stubGlobal("location", new URL("http://127.0.0.1:39721/app"));
  const bookmark = { id: "1", name: "Friday", origin: "https://friday.example" };
  let finishOpen!: (response: Response) => void;
  const fetchLauncher = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [bookmark] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finishOpen = resolve; }))
    .mockResolvedValueOnce(Response.json({ opened: true }));
  vi.stubGlobal("fetch", fetchLauncher);
  const change = async () => {};
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: true, entryURL: target => target, sites: [bookmark.origin, "https://approved.example"], localSite: "http://127.0.0.1:8787", startupSite: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change,
      render: view => createElement("div", null,
        view.directory(false),
        view.invitationForm,
      ),
    })));
    const rows = Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("class") === "lr-site-row-open");
    expect(rows).toHaveLength(3);
    expect(rows[1].getAttribute("aria-label")).toContain("https://approved.example");
    expect(rows[2].getAttribute("aria-label")).toContain("Local channel");
    const openBookmark = rows[0];
    await act(() => dispatch("click", openBookmark));
    // One click starts opening immediately with inline progress and no confirmation dialog.
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Checking the channel address");
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/app-launcher/open");
    expect(JSON.parse(String(fetchLauncher.mock.calls[1][1].body))).toEqual({ url: "https://friday.example/" });
    await act(() => finishOpen(Response.json({ opened: true })));

    const form = container.getElementsByTagName("form")[0]!;
    const input = form.getElementsByTagName("input")[0]!;
    // Enter submits directly. Clicking Open first runs address completion on blur.
    for (const [value, blur] of [["234567", false], ["001234", true], ["001-234", true], ["001 234", false],
      ["１２３４５６", true], ["００１－２３４", false]] as const) {
      await act(() => dispatch("change", Object.assign(input, { type: "text", value })));
      if (blur) await act(() => dispatch("focusout", input));
      await act(async () => dispatch("submit", form));
      expect(input.value).toBe(value);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(container.textContent).toContain("Open the channel first, then enter the room code.");
      expect(fetchLauncher).toHaveBeenCalledTimes(2);
    }
    await act(() => dispatch("change", Object.assign(input, { type: "text", value: "invite.example/room#invite=sample１２３４５６" })));
    expect(input.getAttribute("aria-invalid")).toBe("false");
    await act(async () => dispatch("submit", form));
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(fetchLauncher.mock.calls[2][0]).toBe("/api/app-launcher/open");
    expect(input.value).toBe("https://invite.example/room#invite=sample" + encodeURIComponent("１２３４５６"));
    expect(JSON.parse(String(fetchLauncher.mock.calls[2][1].body))).toEqual({ url: input.value });
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test.each(["other channel", "launcher", "owned channel", "local channel"])("My channels confirms leaving the current page (%s)", async destination => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  const closeWindow = vi.fn();
  const view = {
    HTMLIFrameElement: class {},
    innerWidth: 520, innerHeight: 400,
    visualViewport: { offsetLeft: 0, offsetTop: 0, width: 520, height: 400, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    getComputedStyle: () => ({ getPropertyValue: () => "0px" }),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    close: closeWindow,
  };
  Object.assign(document, { body: container, defaultView: view, fullscreenElement: null });
  Object.assign(document.documentElement!, { dataset: {} });
  Object.assign(window, view, { document });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => {
    const node = create(tag);
    if (tag === "dialog") {
      const dialog = node as unknown as HTMLDialogElement;
      Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
    }
    return node;
  });
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  const returning = destination !== "other channel";
  const localSite = "http://127.0.0.1:8787";
  const activeSite = destination === "local channel" ? localSite : "https://active.example";
  const details = destination === "launcher";
  vi.stubGlobal("location", new URL(`http://127.0.0.1:39721/app?bookmarks=1#piik-app=1&${details ? "address" : "site"}=${encodeURIComponent(activeSite)}`));
  const bookmark = { id: "1", name: "Other", origin: "https://other.example" };
  const fetchLauncher = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [bookmark] }))
    .mockResolvedValueOnce(Response.json({ opened: true }));
  vi.stubGlobal("fetch", fetchLauncher);
  const change = async () => {};
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: true, closeOnOpen: true, nativeBookmarkWindow: destination !== "other channel",
      entryURL: target => target + "#launch", sites: [bookmark.origin], startupSite: bookmark.origin,
      localSite, ownedSites: destination === "owned channel" ? [activeSite] : [], busy: false,
      onApprove: change, onRevoke: change,
    })));
    if (details) {
      expect(container.textContent).not.toContain("Return to launcher");
      await act(() => {
        location.hash = "piik-app=1&site=https%3A%2F%2Factive.example";
        events.dispatchEvent(new Event("hashchange"));
      });
    }
    const buttons = Array.from(container.getElementsByTagName("button"));
    const back = buttons.find(button => button.textContent === "Return to launcher");
    expect(!!back).toBe(returning);
    const rowButton = returning ? back! : buttons.find(button => button.getAttribute("aria-label")?.includes("Other"))!;
    await act(() => dispatch("click", rowButton));
    expect(container.getElementsByTagName("dialog")).toHaveLength(1);
    expect(container.textContent).toContain(returning ? activeSite : "Open in Piik App?");
    expect(container.textContent).toContain("Leaving this channel");
    expect(fetchLauncher).toHaveBeenCalledTimes(1);

    const dialog = container.getElementsByTagName("dialog")[0]!;
    const confirm = Array.from(dialog.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === (returning ? "Return to launcher" : "Open"))!;
    await act(async () => dispatch("click", confirm));
    expect(fetchLauncher).toHaveBeenCalledTimes(2);
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/app-launcher/open");
    expect(JSON.parse(fetchLauncher.mock.calls[1][1].body)).toEqual({ url: returning ? "http://127.0.0.1:39721/app" : "https://other.example/#launch" });
    expect(closeWindow).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("external Browser /app#open handoff renders inline consent and never auto-approves untrusted origins", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  const closeWindow = vi.fn();
  Object.assign(window, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    close: closeWindow,
  });
  const target = "https://untrusted.example/room#invite=secret";
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  vi.stubGlobal("location", new URL(`http://127.0.0.1:39721/app#open=${encodeURIComponent(target)}`));
  const fetchLauncher = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [] }))
    .mockResolvedValueOnce(Response.json({ opened: true }));
  vi.stubGlobal("fetch", fetchLauncher);
  const change = async () => {};
  try {
    await act(async () => root.render(createElement(AppSiteBookmarks, {
      windowNavigation: true, closeOnOpen: true, entryURL: value => value, sites: [], startupSite: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change,
    })));
    // Inline consent card without blurred modal, and ZERO automatic POST /api/app-launcher/open!
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Open in Piik App?");
    expect(container.textContent).toContain("https://untrusted.example");
    expect(container.textContent).toContain("Allow only an address you trust");
    expect(fetchLauncher.mock.calls.filter(([url]) => url === "/api/app-launcher/open")).toHaveLength(0);

    const confirm = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === "Open")!;
    await act(async () => dispatch("click", confirm));
    const opens = fetchLauncher.mock.calls.filter(([url]) => url === "/api/app-launcher/open");
    expect(opens).toHaveLength(1);
    expect(JSON.parse(String(opens[0]![1].body))).toEqual({ url: target });
    expect(closeWindow).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});
