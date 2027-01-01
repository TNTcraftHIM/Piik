import { act, createElement, type ComponentProps } from "react";
import { expect, test, vi } from "vitest";
import { SiteManagement } from "../src/client/components/living/SiteManagement";
import { AppSiteBookmarks } from "../src/client/pages/AppSiteBookmarks";
import { openLauncherSite } from "../src/client/lib/site-address";
import { useSiteBookmarks } from "../src/client/lib/use-site-bookmarks";
import { say, setCopy } from "../src/client/ui/copy";
// React detects text-input events when the DOM client loads.
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

/** The directory with the list as the launcher page hands it over. */
function Bookmarks(props: Omit<ComponentProps<typeof AppSiteBookmarks>, "saved">) {
  return createElement(AppSiteBookmarks, { ...props, saved: useSiteBookmarks(true) });
}

test("initial Add returns focus to Add on Back and to the saved site on Save", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const origin = "https://friday.example";
  try {
    for (const exit of ["back", "save"]) {
      const render = (saved: boolean) => root.render(createElement(SiteManagement, {
        key: exit, adding: true, bookmarks: saved ? [{ id: "1", name: "", origin }] : [],
        currentOrigin: origin, sites: [], startup: "", ownedSites: [], busy: false,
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startup: "", ownedSites: [], busy: false,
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
    expect(container.getElementsByTagName("form")[0].getElementsByTagName("button")[0].getAttribute("aria-label")).toBe("Allow and open");
    let failOpen!: (error: Error) => void;
    fetchBookmarks.mockImplementationOnce(() => new Promise((_resolve, reject) => { failOpen = reject; }));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Checking the channel address");
    await act(() => failOpen(new Error("unavailable")));
    // The address is well formed: the opening failed, so the field is not marked invalid and the action offers the retry.
    expect(invitation.getAttribute("aria-invalid")).toBe("false");
    expect(container.textContent).toContain("Opening grants https://friday.example access to Piik App.");
    expect(container.getElementsByTagName("form")[0].getElementsByTagName("button")[0].getAttribute("aria-label")).toBe("Retry");
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Couldn’t open the channel");
    for (const [reason, message] of [
      ["timeout", "The channel took too long to respond"],
      ["https_response", "No HTTPS response"],
      ["service_unavailable", "The channel service is temporarily unavailable"],
      [undefined, "Couldn’t connect to the channel"],
    ]) {
      fetchBookmarks.mockResolvedValueOnce(Response.json({ detail: "site_unavailable", reason }, { status: 503 }));
      await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
      expect(container.textContent).toContain(message);
      expect(invitation.value).toBe("https://friday.example");
    }
    fetchBookmarks.mockResolvedValueOnce(Response.json({ opened: true }));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.textContent).not.toContain("Couldn’t connect to the channel");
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startup: "", ownedSites: [], busy: false,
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: false, entryURL: target => target, sites: [], startup: "", ownedSites: [], busy: false,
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

test("launcher channel rows describe access and startup in the active language after approval changes", async () => {
  const { root, container } = mountReactDOM();
  const origin = "https://friday.example";
  const render = (approved: boolean) => root.render(createElement(SiteManagement, {
    launcher: { place: "sidebar", manage: vi.fn() }, grantsOnOpen: true,
    localSite: "http://127.0.0.1:8787", bookmarks: [{ id: "1", name: "Friday", origin }],
    sites: approved ? [origin] : [], startup: origin, ownedSites: [], busy: false,
    onSave: vi.fn(), onRemove: vi.fn(), onOpen: vi.fn(), onApprove: vi.fn(), onRevoke: vi.fn(),
  }));
  try {
    for (const lang of ["en", "zh", "zh-Hant", "ja", "ko"] as const) {
      await act(async () => { await setCopy({ lang }); render(false); });
      const [local, saved] = Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("class") === "lr-site-row-open");
      expect(local.hasAttribute("aria-describedby")).toBe(false);
      const labels = () => Array.from(saved.getElementsByTagName("span")).find(span =>
        span.getAttribute("id") === saved.getAttribute("aria-describedby"))?.textContent;
      expect(saved.getAttribute("aria-label")).toContain(say("client.bookmarks.allowAndOpen"));
      expect(labels()).toContain(say("client.bookmarks.allowAndOpen"));
      expect(labels()).toContain(say("client.sites.startup"));
      await act(() => render(true));
      expect(labels()).toBe(say("client.sites.startup"));
      expect(saved.getAttribute("aria-label")).not.toContain(say("client.bookmarks.allowAndOpen"));
    }
  } finally { await act(() => root.unmount()); await setCopy({ lang: "en" }); vi.unstubAllGlobals(); }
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, entryURL: target => target, sites: ["https://approved.example"], localSite: "http://127.0.0.1:8787", startup: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change,
      render: view => createElement("div", null,
        view.directory(false),
        view.opening && `Opening ${view.opening.name}`,
        view.invitationForm,
        view.visited,
      ),
    })));
    const rows = Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("class") === "lr-site-row-open");
    expect(rows).toHaveLength(3);
    expect(rows[0].getAttribute("aria-label")).toMatch(/^Open Local channel/);
    expect(rows[2].getAttribute("aria-label")).toBe("Open https://approved.example");
    const openBookmark = rows[1];
    expect(openBookmark.getAttribute("aria-label")).toBe("Allow and open Friday, https://friday.example");
    expect(openBookmark.textContent).toContain("Allow and open");
    await act(() => dispatch("click", openBookmark));
    // One click starts opening immediately with inline progress and no confirmation dialog.
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Opening Friday");
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/app-launcher/open");
    expect(JSON.parse(String(fetchLauncher.mock.calls[1][1].body))).toEqual({ url: "https://friday.example/", via: [] });
    await act(() => finishOpen(Response.json({ opened: true })));
    // The App's own window took the navigation; this launcher is another page and stays usable.
    expect(container.textContent).not.toContain("Opening Friday");

    const form = container.getElementsByTagName("form")[0]!;
    const input = form.getElementsByTagName("input")[0]!;
    const submit = () => form.getElementsByTagName("button")[0];
    expect(input.getAttribute("aria-label")).toBe("Channel address or invite link");
    expect(input.getAttribute("placeholder")).toBe("Address or link");
    for (const value of ["approved.example/#room=one", "http://127.0.0.1:8787"]) {
      await act(() => dispatch("change", Object.assign(input, { type: "text", value })));
      expect(submit().getAttribute("aria-label")).toBe("Open channel");
      expect(container.textContent).not.toContain("Opening grants");
    }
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
    expect(submit().getAttribute("aria-label")).toBe("Allow and open");
    expect(submit().textContent).toContain("Allow and open");
    expect(container.textContent).toContain("Opening grants https://invite.example access to Piik App.");
    const grant = Array.from(container.getElementsByTagName("p")).find(p => p.getAttribute("id") === input.getAttribute("aria-describedby"));
    expect(grant?.textContent).toContain("https://invite.example");
    expect(container.textContent).not.toContain("#invite=");
    await act(async () => dispatch("submit", form));
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(fetchLauncher.mock.calls[2][0]).toBe("/api/app-launcher/open");
    expect(input.value).toBe("https://invite.example/room#invite=sample" + encodeURIComponent("１２３４５６"));
    expect(JSON.parse(String(fetchLauncher.mock.calls[2][1].body))).toEqual({ url: input.value, via: [] });
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("the keyboard keeps the active address action and its notice in view without pulling focus back", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const viewport = new EventTarget();
  const observed = new Set<Element>();
  class ResizeObserver {
    target?: Element;
    observe(target: Element) { observed.add(target); this.target = target; }
    disconnect() { if (this.target) observed.delete(this.target); }
  }
  Object.assign(document, { defaultView: Object.assign(window, { visualViewport: viewport, ResizeObserver }) });
  vi.stubGlobal("location", new URL("https://launcher.example/app"));
  vi.stubGlobal("fetch", async () => Response.json({ bookmarks: [] }));
  try {
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, entryURL: target => target, sites: [], ownedSites: [], startup: "", busy: false,
      onApprove: async () => {}, onRevoke: async () => {}, render: view => view.invitationForm,
    })));
    const form = container.getElementsByTagName("form")[0]!;
    const input = form.getElementsByTagName("input")[0]!;
    const scrollForm = vi.fn(), scrollNotice = vi.fn();
    Object.assign(form, { scrollIntoView: scrollForm, contains: (node: unknown) => node === input });
    Object.assign(document, { activeElement: input });
    viewport.dispatchEvent(new Event("resize"));
    expect(scrollForm).toHaveBeenCalledWith({ block: "nearest" });
    await act(() => dispatch("change", Object.assign(input, { type: "text", value: "friends.example" })));
    const notice = container.getElementsByTagName("p")[0]!;
    expect(notice.getAttribute("id")).toBe(input.getAttribute("aria-describedby"));
    Object.assign(notice, { scrollIntoView: scrollNotice });
    expect([...observed]).toEqual([notice]);
    viewport.dispatchEvent(new Event("resize"));
    expect(scrollNotice).toHaveBeenCalledOnce();
    Object.assign(document, { activeElement: null });
    viewport.dispatchEvent(new Event("resize"));
    expect(scrollNotice).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
  expect(observed.size).toBe(0);
});

test("the App's window opens nothing else until the page it is on its way to, or the launcher after Cancel, arrives", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  Object.assign(window, { piikNativeWindow: "integrated",
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", new URL("http://127.0.0.1:39721/app"));
  let returning: (response: Response) => void = () => {};
  const fetchLauncher = vi.fn().mockImplementation(async (url, init) => url.endsWith("/bookmarks") ? Response.json({ bookmarks: [] })
    : JSON.parse(init.body).url.endsWith("/app") ? new Promise<Response>(resolve => { returning = resolve; }) : Response.json({ opened: true }));
  vi.stubGlobal("fetch", fetchLauncher);
  const change = async () => {};
  const opened = () => fetchLauncher.mock.calls.filter(([url]) => url === "/api/app-launcher/open").map(([, init]) => JSON.parse(init.body).url);
  try {
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, entryURL: target => target, sites: ["https://friends.example"], startup: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change,
      render: view => createElement("div", null, view.opening && `${view.opening.name} ${view.opening.arriving ? "arriving" : "checking"}`, view.invitationForm),
    })));
    const form = container.getElementsByTagName("form")[0]!;
    await act(() => dispatch("change", Object.assign(form.getElementsByTagName("input")[0]!, { type: "text", value: "https://friends.example" })));
    await act(async () => dispatch("submit", form));
    expect(container.textContent).toContain("friends.example arriving");
    await act(async () => dispatch("submit", form));
    expect(opened()).toEqual(["https://friends.example/"]);
    const cancel = () => act(async () => dispatch("click", form.getElementsByTagName("button")[0]));
    await cancel();
    const tried = ["https://friends.example/", "http://127.0.0.1:39721/app"];
    // The return is on its way: neither another channel nor a second return may overtake it.
    await cancel();
    await act(async () => dispatch("submit", form));
    expect(opened()).toEqual(tried);
    // It failed, so the channel is still arriving and can be cancelled again.
    await act(async () => returning(Response.json({ detail: "Window unavailable" }, { status: 503 })));
    expect(container.textContent).toContain("friends.example arriving");
    await cancel();
    await act(async () => returning(Response.json({ opened: true })));
    await act(async () => dispatch("submit", form));
    expect(opened()).toEqual([...tried, tried[1]]);
    // Back finds this page free again.
    await act(async () => { events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
    expect(container.textContent).not.toContain("arriving");
    await act(async () => dispatch("submit", form));
    expect(opened()).toEqual([...tried, tried[1], tried[0]]);
  } finally {
    await act(() => root.unmount()); Reflect.deleteProperty(window, "piikNativeWindow"); vi.unstubAllGlobals();
  }
});

test.each(["late success", "late failure", "pending open", "unmount"])("the App retires a launcher navigation on Back or unmount (%s)", async scenario => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget(), assign = vi.fn();
  Object.assign(window, { piikNativeWindow: "integrated",
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", Object.assign(new URL("https://launcher.example/app"), { assign }));
  const site = "https://friends.example";
  const requests: { url: string; signal: AbortSignal; finish(response: Response): void }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/bookmarks")) return Response.json({ bookmarks: [] });
    // Simulate a reply already in flight, including when fetch ignores cancellation.
    return new Promise<Response>(finish => {
      requests.push({ url: JSON.parse(String(init.body)).url, signal: init.signal!, finish });
    });
  });
  const change = async () => {};
  let mounted = true;
  try {
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, entryURL: target => target, sites: [site], startup: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change, render: view => createElement("div", null, view.invitationForm),
    })));
    const form = container.getElementsByTagName("form")[0]!;
    const open = () => act(async () => dispatch("submit", form));
    const cancel = () => act(async () => dispatch("click", form.getElementsByTagName("button")[0]));
    const arrive = () => act(async () => requests.at(-1)!.finish(Response.json({ opened: true })));
    await act(() => dispatch("change", Object.assign(form.getElementsByTagName("input")[0]!, { type: "text", value: site })));
    await open();
    if (scenario !== "pending open") {
      await arrive();
      await cancel();
    }
    const old = requests.at(-1)!;
    expect(old.url).toBe(scenario === "pending open" ? site + "/" : location.href);
    expect(old.signal.aborted).toBe(false);
    if (scenario === "unmount") {
      await act(() => root.unmount());
      mounted = false;
    } else {
      await act(() => { events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
      await open();
      await arrive();
      await cancel();
      expect(requests.at(-1)!.url).toBe(location.href);
    }
    const count = requests.length;
    await act(async () => old.finish(scenario === "late failure"
      ? Response.json({ detail: "Window unavailable" }, { status: 503 }) : Response.json({ opened: false })));
    expect(assign).not.toHaveBeenCalled();
    if (mounted) {
      await cancel();
      expect(requests).toHaveLength(count);
      expect(requests.at(-1)!.signal.aborted).toBe(false);
      await arrive();
    }
    expect(old.signal.aborted).toBe(true);
  } finally {
    if (mounted) await act(() => root.unmount());
    Reflect.deleteProperty(window, "piikNativeWindow");
    vi.unstubAllGlobals();
  }
});

test.each(["other channel", "unapproved channel", "launcher", "owned channel", "local channel"])("My channels confirms what ends in the App (%s)", async destination => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  const closeWindow = vi.fn();
  const view = {
    HTMLIFrameElement: class {},
    ResizeObserver: class { observe() {} disconnect() {} },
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
  const needsGrant = destination === "unapproved channel";
  const returning = destination !== "other channel" && !needsGrant;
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, closeOnOpen: true, nativeBookmarkWindow: returning,
      entryURL: target => target + "#launch", sites: needsGrant ? [] : [bookmark.origin], startup: needsGrant ? "" : bookmark.origin,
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
    expect(rowButton.getAttribute("aria-label")).not.toContain("Allow and open");
    await act(() => dispatch("click", rowButton));
    expect(container.getElementsByTagName("dialog")).toHaveLength(1);
    expect(container.textContent).toContain(returning ? activeSite : "Open in Piik App?");
    expect(container.textContent).toContain("If Piik App has a channel open");
    expect(fetchLauncher).toHaveBeenCalledTimes(1);

    const dialog = container.getElementsByTagName("dialog")[0]!;
    const confirm = Array.from(dialog.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === (returning ? "Return to launcher" : needsGrant ? "Allow and open" : "Open"))!;
    await act(async () => dispatch("click", confirm));
    expect(fetchLauncher).toHaveBeenCalledTimes(2);
    expect(fetchLauncher.mock.calls[1][0]).toBe("/api/app-launcher/open");
    expect(JSON.parse(fetchLauncher.mock.calls[1][1].body)).toEqual(returning ? { url: "http://127.0.0.1:39721/app" } : { url: "https://other.example/#launch", via: [] });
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
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, closeOnOpen: true, entryURL: value => value, sites: [], startup: "", ownedSites: [], busy: false,
      onApprove: change, onRevoke: change,
    })));
    // Inline consent card without blurred modal, and ZERO automatic POST /api/app-launcher/open!
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(container.textContent).toContain("Open in Piik App?");
    expect(container.textContent).toContain("https://untrusted.example");
    expect(container.textContent).toContain("Allow only an address you trust");
    expect(fetchLauncher.mock.calls.filter(([url]) => url === "/api/app-launcher/open")).toHaveLength(0);

    const confirm = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === "Allow and open")!;
    await act(async () => dispatch("click", confirm));
    const opens = fetchLauncher.mock.calls.filter(([url]) => url === "/api/app-launcher/open");
    expect(opens).toHaveLength(1);
    expect(JSON.parse(String(opens[0]![1].body))).toEqual({ url: target, via: [] });
    expect(closeWindow).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

function mountBookmarkDialogs() {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const events = new EventTarget();
  const closeWindow = vi.fn();
  const view = {
    HTMLIFrameElement: class {},
    innerWidth: 520, innerHeight: 400,
    ResizeObserver: class { observe() {} disconnect() {} },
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
  return { root, container, dispatch, events, closeWindow };
}

test("the launcher remembers a destination host only on request and resolves the original entry every time", async () => {
  const { root, container, dispatch, events } = mountBookmarkDialogs();
  const entry = "https://entry.example";
  const first = "https://home.example:34567";
  const second = "https://home.example:45678";
  const invitation = entry + "/room?invite=private#secret";
  const redirect = (target: string, trusted = false) => Response.json({ detail: "site_redirect", target, trusted }, { status: 422 });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", origin: entry, name: "Home" }] }))
    .mockResolvedValueOnce(Response.json({ detail: "redirect_disabled" }, { status: 503 }))
    .mockResolvedValueOnce(redirect(first))
    .mockResolvedValueOnce(redirect(first))
    .mockResolvedValueOnce(Response.json({ opened: false }))
    .mockResolvedValueOnce(redirect(second, true))
    .mockResolvedValueOnce(Response.json({ opened: false }))
    .mockResolvedValueOnce(redirect("https://new.example"))
    .mockResolvedValueOnce(Response.json({ detail: "not_piik_site" }, { status: 422 }));
  const assign = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("http://127.0.0.1:39721/app"), { assign }));
  const button = (label: string) => Array.from((container.getElementsByTagName("dialog")[0] ?? container).getElementsByTagName("button"))
    .find(node => node.getAttribute("aria-label")?.includes(label))!;
  const click = (label: string) => act(async () => dispatch("click", button(label)));
  const body = (index: number) => JSON.parse(fetcher.mock.calls[index][1].body);
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: false, entryURL: url => url + "#launch", sites: [], startup: "", ownedSites: [],
      busy: false, onApprove: vi.fn(), onRevoke: vi.fn(),
    })));
    await click("Home");
    expect(body(1)).toEqual({ url: entry + "/#launch", via: [] });
    expect(container.textContent).toContain("Enable HTTPS redirects");

    await click("Home");
    expect(container.textContent).toContain(first);
    await click("Cancel");
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(assign).not.toHaveBeenCalled();
    const input = container.getElementsByTagName("input")[0];
    await act(() => dispatch("change", Object.assign(input, { type: "text", value: invitation })));
    await act(async () => dispatch("submit", container.getElementsByTagName("form")[0]));
    const dialog = container.getElementsByTagName("dialog")[0];
    expect(dialog.textContent).toContain(entry);
    expect(dialog.textContent).toContain(first);
    expect(dialog.textContent).not.toMatch(/private|secret/);
    expect(dialog.textContent).toContain("Follow automatically next time");
    expect(dialog.textContent).toContain("when this link takes you to home.example.");
    const checkbox = dialog.getElementsByTagName("input")[0];
    expect(checkbox.checked).toBeFalsy();
    await act(() => dispatch("click", Object.assign(checkbox, { type: "checkbox", checked: true })));
    await click("Open channel");
    expect(body(4)).toEqual({ url: first + "#launch", via: [entry], rememberRedirect: true });
    expect(assign).toHaveBeenCalledExactlyOnceWith(first + "#launch");
    await act(() => events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
    await click("Home");
    expect(body(5)).toEqual({ url: entry + "/#launch", via: [] });
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(body(6)).toEqual({ url: second + "#launch", via: [entry] });
    expect(assign).toHaveBeenLastCalledWith(second + "#launch");
    await act(() => events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
    await click("Home");
    expect(container.textContent).toContain("https://new.example");
    await click("Open channel");
    expect(body(8)).toEqual({ url: "https://new.example#launch", via: [entry] });
    expect(assign).toHaveBeenCalledTimes(2);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("a second redirect still names the original bookmark and confirms only the current hop", async () => {
  const { root, container, dispatch } = mountBookmarkDialogs();
  const entry = "https://entry.example", middle = "https://middle.example", last = "https://home.example:9443";
  const redirect = (target: string) => Response.json({ detail: "site_redirect", target }, { status: 422 });
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ bookmarks: [] }))
    .mockResolvedValueOnce(redirect(middle)).mockResolvedValueOnce(redirect(last))
    .mockResolvedValueOnce(Response.json({ bookmarks: [{ id: "1", origin: entry, name: "" }] }));
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("location", new URL("http://127.0.0.1:39721/app"));
  const dialog = () => container.getElementsByTagName("dialog")[0];
  const click = (label: string) => act(async () => dispatch("click", Array.from((dialog() ?? container)
    .getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === label)!));
  try {
    await act(async () => root.render(createElement(Bookmarks, {
      windowNavigation: true, entryURL: url => url, sites: [], startup: "", ownedSites: [],
      busy: false, onApprove: vi.fn(), onRevoke: vi.fn(),
    })));
    await click("Save a channel");
    const form = Array.from(container.getElementsByTagName("form")).find(node => node.getAttribute("class") === "lr-site-form")!;
    await act(() => dispatch("change", Object.assign(form.getElementsByTagName("input")[1], { type: "text", value: entry })));
    await act(async () => dispatch("submit", form));
    await click("Save original address");
    expect(Array.from(dialog().getElementsByTagName("dd"), node => node.textContent)).toEqual([entry, middle, last]);
    expect(dialog().getElementsByTagName("input")).toHaveLength(0);
    await click("Save original address");
    expect(JSON.parse(fetcher.mock.calls[3][1].body)).toMatchObject({ origin: last, via: [entry, middle] });
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("redirects stay off for unattended navigation and an aborted confirmation cannot resume", async () => {
  const url = "https://entry.example";
  const fetcher = vi.fn(async () => Response.json({ detail: "site_redirect", target: "https://home.example" }, { status: 422 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    await expect(openLauncherSite(url)).rejects.toThrow("site_redirect");
    expect(fetcher).toHaveBeenCalledWith("/api/app-launcher/open", expect.objectContaining({ body: JSON.stringify({ url }) }));
    const controller = new AbortController();
    await expect(openLauncherSite(url, controller.signal, async () => {
      controller.abort();
      return true;
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});
