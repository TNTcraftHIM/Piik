import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { LauncherTemporaryAddress } from "../src/client/components/living/LauncherForm";
import { temporaryAddressSchema, type TemporaryAddress } from "../src/client/native/temporary-address";
import { setCopy, t } from "../src/client/ui/copy";
import { diagnosisGuideLabel } from "../src/client/ui/diagnosis";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));

const origin = "https://weekend-couch-sample.trycloudflare.com";
// The markup with its apostrophes as a person reads them.
const show = (address: TemporaryAddress) => renderToStaticMarkup(createElement(LauncherTemporaryAddress, {
  address, onReplace: async () => {}, onCancel: async () => {}, onAlternative: async () => {},
})).replaceAll("&#x27;", "'");

test("localhost.run is offered only when advertised and reports its own progress and failure", () => {
  setCopy({ lang: "en" });
  const label = t("en", "client.launch.address.alternative");
  for (const state of [{ state: "acquiring", attempt: 1 }, { state: "unavailable", reason: "tunnel-exited" }]) {
    expect(show(temporaryAddressSchema.parse(state)!)).not.toContain(label);
    expect(show(temporaryAddressSchema.parse({ ...state, alternativeAvailable: true })!)).toContain(label);
  }
  const pending = show(temporaryAddressSchema.parse({ state: "acquiring", attempt: 1, alternativePending: true })!);
  expect(pending).toContain(t("en", "client.launch.address.alternativePending"));
  expect(pending).not.toContain(label);
  expect(show({ state: "unavailable", reason: "alternative-failed" })).toContain(t("en", "client.launch.address.alternativeFailed"));
});

test("a temporary address is shown as on its way, there with what asking it found, or gone with the reason", () => {
  setCopy({ lang: "en" });
  const acquiring = show({ state: "acquiring", attempt: 1 });
  expect(acquiring).toContain(t("en", "client.launch.address.acquiring", { attempt: "1" }));
  expect(acquiring).toContain(t("en", "client.launch.address.cancel"));

  const retrying = show({ state: "acquiring", attempt: 1, retryAt: performance.now() + 1900, lastFailure: { reason: "tunnel-exited", provider: { stage: "allocation-http-status", httpStatus: 429 } } });
  expect(retrying).toContain(t("en", "client.launch.address.attemptFailed", { attempt: "1" }));
  expect(retrying).toContain(t("en", "client.launch.address.retryIn", { seconds: "2" }));
  expect(retrying).toContain(t("en", "client.launch.address.rateLimited"));
  expect(retrying).toContain(t("en", "client.launch.address.cancel"));

  const unchecked = show({ state: "published", origin, reachable: null });
  expect(unchecked).toContain(`href="${origin}"`);
  expect(unchecked).toContain(t("en", "common.copy"));
  expect(unchecked).toContain(t("en", "client.launch.address.replace"));
  expect(unchecked).not.toContain("data-reachable");

  const answering = show({ state: "published", origin, reachable: true });
  expect(answering).toContain(`href="${origin}"`);
  const silent = show({ state: "published", origin, reachable: false });
  expect(silent).toContain(`href="${origin}"`);

  // Allocation, registration, and post-registration disconnects stay distinct in plain language.
  const allocFailed = show({ state: "acquiring", attempt: 2, retryAt: performance.now() + 1900,
    lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "address-request-failed" } } });
  expect(allocFailed).toContain(t("en", "client.launch.address.stage.allocation"));
  const regFailed = show({ state: "acquiring", attempt: 2, retryAt: performance.now() + 1900,
    lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } } });
  expect(regFailed).toContain(t("en", "client.launch.address.stage.registration"));
  const dropped = show({ state: "unavailable", reason: "tunnel-exited", status: 3, provider: { stage: "edge-registered" } });
  expect(dropped).toContain(t("en", "client.launch.address.stage.disconnected"));

  const stopped = show({ state: "unavailable", reason: "tunnel-stopped" });
  expect(stopped).toContain(t("en", "client.launch.address.stopped"));
  expect(stopped).toContain(t("en", "client.launch.address.acquire"));

  const gone = show({ state: "unavailable", reason: "tunnel-exited", status: 3 });
  expect(gone).toContain(t("en", "client.launch.address.unavailable"));
  expect(gone).toContain(t("en", "client.launch.address.reason.exited", { status: "3" }));
  expect(gone).not.toContain("trycloudflare");
  // A reason this page does not know is still said as a failure, not left blank.
  expect(show({ state: "unavailable", reason: "tunnel-of-tomorrow" })).toContain(t("en", "client.launch.address.reason.other"));
});

test("the countdown reaches the due state before the App confirms the next attempt", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const render = (address: TemporaryAddress) => act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
    address, onReplace: async () => {}, onCancel: async () => {},
  })));
  try {
    await render({
      state: "acquiring", attempt: 1, retryAt: performance.now() + 2000,
      lastFailure: { reason: "tunnel-exited", provider: { stage: "allocation-http-status", httpStatus: 429 } },
    });
    const timer = () => Array.from(dom.container.getElementsByTagName("span"))
      .find(node => node.getAttribute("role") === "timer")?.textContent;
    expect(timer()).toBe(t("en", "client.launch.address.retryIn", { seconds: "2" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(timer()).toBe(t("en", "client.launch.address.retryInOne"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(timer()).toBe(t("en", "client.launch.address.retryDue"));
    expect(dom.container.textContent).not.toContain(t("en", "client.launch.address.acquiring", { attempt: "2" }));
    await render({ state: "acquiring", attempt: 2 });
    expect(timer()).toBeUndefined();
    expect(dom.container.textContent).toContain(t("en", "client.launch.address.acquiring", { attempt: "2" }));
  } finally {
    await act(() => dom.root.unmount());
    vi.useRealTimers();
  }
});

test("the manual retry opens after the provider wait and closes when the next attempt starts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const onRetry = vi.fn(async () => {});
  const render = (address: unknown) => act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
    address: temporaryAddressSchema.parse(address)!, onRetry,
  })));
  const buttons = () => Array.from(dom.container.getElementsByTagName("button"));
  const waiting = { state: "acquiring", attempt: 1, retryAfterMs: 96_000,
    lastFailure: { reason: "tunnel-exited", provider: { stage: "allocation-http-status", httpStatus: 429 } } };
  try {
    await render(waiting);
    expect(buttons()).toHaveLength(0); // An older App offers automatic retries only.
    await render({ ...waiting, manualRetryAfterMs: 21_000 });
    expect(buttons()[0]!.hasAttribute("disabled")).toBe(true);
    expect(dom.container.textContent).toContain(t("en", "client.launch.address.retryWait", { seconds: "21" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(buttons()[0]!.hasAttribute("disabled")).toBe(false);
    expect(dom.container.textContent).toContain(t("en", "client.launch.address.retryIn", { seconds: "75" }));
    await act(async () => dom.dispatch("click", buttons()[0]!));
    expect(onRetry).toHaveBeenCalledOnce();
    await render({ state: "acquiring", attempt: 2 });
    expect(buttons()).toHaveLength(0);
  } finally {
    await act(() => dom.root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("the public address guide appears during retry failures and after a long initial wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  setCopy({ lang: "en" });
  const guideLabel = t("en", diagnosisGuideLabel("publicAddress"));
  expect(show({ state: "acquiring", attempt: 1 })).not.toContain(guideLabel);
  expect(show({
    state: "acquiring", attempt: 1, retryAt: performance.now() + 2000,
    lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } },
  })).toContain(guideLabel);

  const dom = mountReactDOM();
  const render = (address: TemporaryAddress) => act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
    address, onReplace: async () => {}, onCancel: async () => {},
  })));
  try {
    await render({ state: "acquiring", attempt: 1 });
    expect(dom.container.textContent).not.toContain(guideLabel);
    await act(async () => { await vi.advanceTimersByTimeAsync(LONG_WAIT_MS - 1); });
    expect(dom.container.textContent).not.toContain(guideLabel);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(dom.container.textContent).toContain(guideLabel);

    // Leaving acquiring resets the wait clock for a later request.
    await render({ state: "published", origin, reachable: true });
    expect(dom.container.textContent).not.toContain(guideLabel);
    await render({ state: "acquiring", attempt: 1 });
    expect(dom.container.textContent).not.toContain(guideLabel);
  } finally {
    await act(() => dom.root.unmount());
    vi.useRealTimers();
  }
});

test("replacing a working address asks only after it is confirmed", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const onReplace = vi.fn(async () => {}), onCancel = vi.fn(async () => {});
  const button = (key: Parameters<typeof t>[1]) => Array.from(dom.container.getElementsByTagName("button"))
    .find(candidate => candidate.textContent === t("en", key));
  try {
    await act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "acquiring", attempt: 1 }, onReplace, onCancel,
    })));
    await act(async () => dom.dispatch("click", button("client.launch.address.cancel")!));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onReplace).not.toHaveBeenCalled();
    await act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "published", origin, reachable: true }, onReplace, onCancel,
    })));
    expect(dom.container.getElementsByTagName("details")).toHaveLength(0);

    const openReplacement = () => act(async () => dom.dispatch("click", button("client.launch.address.replace")!));
    await openReplacement();
    expect(button("common.cancel")).toBeDefined();
    await act(async () => dom.dispatch("click", button("common.cancel")!));
    expect(button("common.cancel")).toBeUndefined();
    await openReplacement();
    await act(async () => dom.dispatch("keydown", button("common.cancel")!, "Escape"));
    expect(button("common.cancel")).toBeUndefined();
    expect(onReplace).not.toHaveBeenCalled();
    await openReplacement();
    expect(dom.container.textContent).toContain(t("en", "client.launch.address.replaceNote"));
    // A background update keeps the same confirmation; a different address requires its own.
    const publish = (address: string, reachable: boolean) => act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "published", origin: address, reachable }, onReplace, onCancel,
    })));
    await publish(origin, false);
    expect(button("common.cancel")).toBeDefined();
    await publish("https://replacement.example", true);
    expect(button("common.cancel")).toBeUndefined();
    await publish(origin, true);
    expect(button("common.cancel")).toBeUndefined();
    await act(async () => dom.dispatch("click", button("client.launch.address.replace")!));
    await act(async () => dom.dispatch("click", button("client.launch.address.replace")!));
    expect(onReplace).toHaveBeenCalledExactlyOnceWith();

    // With no address there is nothing to lose, so one press asks.
    await act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "unavailable", reason: "tunnel-exited", status: 3 }, onReplace, onCancel,
    })));
    await act(async () => dom.dispatch("click", button("client.launch.address.acquire")!));
    expect(onReplace).toHaveBeenCalledTimes(2);
    expect(onReplace).toHaveBeenLastCalledWith();
  } finally {
    await act(() => dom.root.unmount());
  }
});

test("an unconfirmed request is shown beside the address until the next request", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const onCancel = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("Response lost")).mockResolvedValue();
  const cancel = () => Array.from(dom.container.getElementsByTagName("button"))
    .find(candidate => candidate.textContent === t("en", "client.launch.address.cancel"))!;
  const unconfirmed = "Could not confirm the request. Check the current address status before trying again.";
  try {
    await act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "acquiring", attempt: 1 }, onCancel,
    })));
    expect(dom.container.textContent).not.toContain(unconfirmed);
    await act(async () => dom.dispatch("click", cancel()));
    expect(dom.container.textContent).toContain(unconfirmed);
    await act(async () => dom.dispatch("click", cancel()));
    expect(dom.container.textContent).not.toContain(unconfirmed);
  } finally {
    await act(() => dom.root.unmount());
  }
});

test("a lost address command reply still reloads the current address", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const localSite = "http://127.0.0.1:8787";
  const page = new URL("http://127.0.0.1:39731/app");
  page.searchParams.set("bookmarks", "1");
  page.hash = new URLSearchParams({ address: localSite }).toString();
  Object.assign(window, { location: page, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("location", page);
  const replacement = "https://replacement.example";
  const state = { sites: [], startupSite: "", localSite, siteAddress: localSite, sitePort: 8787, revision: "test" };
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/address/replace") throw new Error("Response lost");
    return Response.json({ ...state, invitation: {
      state: "published",
      origin: fetch.mock.calls.some(([requested]) => requested === "/api/app-launcher/address/replace") ? replacement : origin,
      reachable: true,
    } });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(async () => dom.root.render(createElement(AppLauncherPage)));
    const replace = () =>
      act(async () => dom.dispatch("click", Array.from(dom.container.getElementsByTagName("button"))
        .find(candidate => candidate.textContent === t("en", "client.launch.address.replace"))!));
    await replace();
    await replace();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/app-launcher", "/api/app-launcher/bookmarks", "/api/app-launcher/address/replace", "/api/app-launcher",
    ]);
    expect(dom.container.textContent).toContain(replacement);
    expect(dom.container.textContent).toContain(t("en", "client.launch.address.unconfirmed"));
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});

test.each([true, false])("the address window matches the requested site to the running App site (%s)", async matches => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const localSite = "http://127.0.0.1:8787";
  const page = new URL("http://127.0.0.1:39731/app");
  page.searchParams.set("bookmarks", "1");
  page.hash = new URLSearchParams({ address: matches ? localSite : "https://friend.example" }).toString();
  const events = new EventTarget();
  Object.assign(window, { location: page, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", page);
  const fetch = vi.fn(async (url: RequestInfo | URL) => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : {
    sites: ["https://friend.example"], startupSite: "", localSite, siteAddress: localSite,
    sitePort: 8787, revision: "test", invitation: { state: "published", origin, reachable: true },
  }));
  vi.stubGlobal("fetch", fetch);
  try {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(async () => dom.root.render(createElement(AppLauncherPage)));
    const content = dom.container.textContent;
    expect(content).toContain(t("en", "client.launch.publicAddress"));
    if (matches) {
      expect(content).toContain(localSite);
      expect(content).toContain(origin);
      expect(content).toContain(t("en", "client.launch.address.replace"));
    } else {
      expect(content).toContain(t("en", "client.launch.address.notHostedHere"));
      expect(content).not.toContain(origin);
      expect(content).not.toContain(t("en", "client.launch.address.replace"));
    }
    await act(() => {
      page.hash = new URLSearchParams({ site: matches ? localSite : "https://friend.example" }).toString();
      events.dispatchEvent(new Event("hashchange"));
    });
    expect(dom.container.textContent).toContain(t("en", "client.sites.current"));
    expect(dom.container.textContent).not.toContain(t("en", "client.launch.publicAddress"));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/app-launcher", "/api/app-launcher/bookmarks"]);
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});

test.each(["acquiring", "published"] as const)("a failed %s poll reports loss then recovers the current address", async initial => {
  vi.useFakeTimers();
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const localSite = "http://127.0.0.1:8787";
  const page = new URL("http://127.0.0.1:39731/app");
  page.searchParams.set("bookmarks", "1");
  page.hash = new URLSearchParams({ address: localSite }).toString();
  Object.assign(window, { location: page, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("location", page);
  const state = { sites: [], startupSite: "", localSite, siteAddress: localSite, sitePort: 8787, revision: "test" };
  const readState = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...state, invitation: initial === "acquiring"
      ? { state: initial, attempt: 1, lastFailure: { reason: "tunnel-exited", status: 1 }, retryAfterMs: 1900 }
      : { state: initial, origin, reachable: null } }))
    .mockRejectedValueOnce(new Error("Connection refused"))
    .mockResolvedValueOnce(Response.json({ ...state, invitation: { state: "published", origin, reachable: true } }));
  vi.stubGlobal("fetch", (url: string) => url === "/api/app-launcher/bookmarks" ? Promise.resolve(Response.json({ bookmarks: [] })) : readState());
  try {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(async () => dom.root.render(createElement(AppLauncherPage)));
    if (initial === "published") {
      expect(dom.container.textContent).toContain(origin);
      expect(dom.container.textContent).toContain(t("en", "common.copy"));
    } else {
      expect(dom.container.textContent).toContain(t("en", "client.launch.address.attemptFailed", { attempt: "1" }));
      expect(dom.container.textContent).toContain(t("en", "client.launch.address.retryIn", { seconds: "2" }));
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(initial === "acquiring" ? 750 : 5000); });
    expect(dom.container.textContent).toContain(t("en", "client.launch.loadFailed"));
    await act(async () => { await vi.advanceTimersByTimeAsync(initial === "acquiring" ? 750 : 5000); });
    expect(dom.container.textContent).not.toContain(t("en", "client.launch.loadFailed"));
    expect(readState).toHaveBeenCalledTimes(3);
    expect(dom.container.textContent).toContain(origin);
  } finally {
    await act(() => dom.root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test.each(["address", "private invitation", "code without address"])("ChannelRoomInvitation handles %s changes while open", async kind => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const page = new URL("http://127.0.0.1:8787/channel");
  Object.assign(window, {
    location: page,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("location", page);
  const { ChannelRoomInvitation } = await import("../src/client/channel/components/ChannelRoomInvitation");
  const cancelTemporaryAddress = vi.fn(async () => {});
  const room = {
    id: "friday", name: "Friday", access: "public", hidden: false, hasPassword: false,
    available: true, reading: true, can: ["manage"], participantSessionIds: [], fileActivity: [],
  } as unknown as import("../src/client/channel/protocol").ChannelRoom;
  const baseChannel = {
    connection: "connected", pending: new Set<string>(), siteURL: null, appConnected: true,
    canManageSiteAddress: true, appPort: 39731, state: { invitationStatus: "retrying", channel: {} },
    getRoomInvite: async () => ({ state: "missing" as const }), createRoomInvite: async () => {},
    cancelTemporaryAddress,
  } as unknown as import("../src/client/channel/types").ChannelController;

  const findDialog = () => Array.from(dom.container.getElementsByTagName("div"))
    .find(node => node.getAttribute("role") === "dialog")!;
  const openPopover = async (channel: import("../src/client/channel/types").ChannelController) => {
    await act(async () => dom.root.render(createElement(ChannelRoomInvitation, { channel, room })));
    const dialog = findDialog();
    const toggle = vi.mocked(dialog.addEventListener).mock.calls.find(([name]) => name === "toggle")?.[1] as ((event: object) => void) | undefined;
    await act(async () => { toggle?.({ type: "toggle", target: dialog, currentTarget: dialog, newState: "open" }); });
    return dialog;
  };

  try {
    if (kind === "code without address") {
      room.access = "private";
      room.hasPassword = true;
      room.capabilities = { attachments: false, inviteCode: true };
      baseChannel.state!.channel.roomInviteCodes = true;
      const createRoomInvite = vi.fn(async () => null);
      const issueRoomCode = vi.fn(async () => ({ code: "001234", validForMs: 300000 }));
      const dialog = await openPopover({ ...baseChannel, createRoomInvite, issueRoomCode });
      const click = async (label: Parameters<typeof t>[1]) => {
        const button = Array.from(dialog.getElementsByTagName("button")).find(node => node.textContent === t("en", label));
        await act(async () => { dom.dispatch("click", button!); });
      };
      await click("invite.room.passwordRequired");
      await click("invite.room.issueCode");
      expect(issueRoomCode).toHaveBeenCalledWith(room.id, true);
      expect(createRoomInvite).not.toHaveBeenCalled();
      await click("invite.room.passwordFree");
      await click("invite.room.generate");
      await click("invite.room.issueCode");
      expect(createRoomInvite).toHaveBeenCalledOnce();
      expect(issueRoomCode).toHaveBeenLastCalledWith(room.id, false);
      expect(Array.from(dialog.getElementsByTagName("input"), input => input.value)).toEqual(["001 234"]);
      const link = origin + "/#room=friday&invite=existing";
      const channel = { ...baseChannel, siteURL: origin, createRoomInvite, issueRoomCode,
        getRoomInvite: async () => ({ state: "available" as const, url: link }) };
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, { channel, room })));
      expect(Array.from(dialog.getElementsByTagName("input"), input => input.value)).toEqual([link, "001 234"]);
      expect(issueRoomCode).toHaveBeenCalledTimes(2);
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...channel, sessionId: "other" }, room,
      })));
      expect(Array.from(dialog.getElementsByTagName("input"), input => input.value)).toEqual([link]);
      return;
    }
    if (kind === "private invitation") {
      room.access = "private";
      room.hasPassword = true;
      room.capabilities = { attachments: false, inviteCode: true };
      const getRoomInvite = vi.fn(async () => ({ state: "missing" as const }));
      const link = `${origin}/#room=friday&invite=confirmed`;
      const createRoomInvite = vi.fn(async () => link);
      const issueRoomCode = vi.fn(async () => ({ code: "001234", validForMs: 300000 }));
      const channel = { ...baseChannel, siteURL: origin, getRoomInvite, createRoomInvite, issueRoomCode };
      channel.state!.channel.roomInviteCodes = true;
      const dialog = await openPopover(channel);
      const click = async (label: Parameters<typeof t>[1]) => {
        const button = Array.from(dialog.getElementsByTagName("button")).find(node => node.textContent === t("en", label));
        await act(async () => { dom.dispatch("click", button!); });
      };
      const input = () => dialog.getElementsByTagName("input")[0];
      expect(createRoomInvite).not.toHaveBeenCalled();
      expect(input()).toBeUndefined();
      expect(dialog.textContent).toContain(t("en", "invite.room.codeAfterCreate"));
      await click("invite.room.generate");
      expect(input().value).toBe(link);
      expect(issueRoomCode).not.toHaveBeenCalled();
      await click("invite.room.issueCode");
      expect(issueRoomCode).toHaveBeenCalledWith(room.id, false);
      expect(Array.from(dialog.getElementsByTagName("input"), input => input.value)).toEqual([link, "001 234"]);
      const summaries = Array.from(dialog.getElementsByTagName("summary"));
      expect(summaries[0]!.textContent).toContain(t("en", "channel.invitationLink.qrCode"));
      expect(summaries[1]!.textContent).toContain(t("en", "invite.room.options"));
      expect(dialog.textContent).toContain(t("en", "invite.room.copyCode"));
      await click("invite.room.passwordRequired");
      expect(input().value).toBe(`${origin}/#room=friday`);
      await click("invite.room.passwordFree");
      expect(input().value).toBe(link);
      let confirm!: (url: string) => void;
      createRoomInvite.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
      await click("invite.room.confirmReset");
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...channel, pending: new Set(["invite:friday"]) }, room,
      })));
      expect(input()).toBeUndefined();
      await act(async () => {
        dom.root.render(createElement(ChannelRoomInvitation, { channel, room }));
        confirm(link + "-replacement");
      });
      expect(input().value).toBe(link + "-replacement");
      expect(getRoomInvite).toHaveBeenCalledOnce();
      createRoomInvite.mockRejectedValueOnce(new Error("request_timeout"));
      getRoomInvite.mockRejectedValueOnce(new Error("disconnected"));
      await click("invite.room.confirmReset");
      expect(input()).toBeUndefined();
      expect(dialog.textContent).toContain(t("en", "invite.room.failed"));
      expect(createRoomInvite).toHaveBeenCalledTimes(3);
      const guest = { ...room, hasPassword: false, can: ["read"] };
      const readInvite = vi.fn();
      const renderGuest = (incomingURL: string, refusedInvitation?: string) => act(async () => {
        dom.root.render(createElement(ChannelRoomInvitation, {
          channel: { ...channel, refusedInvitation, getRoomInvite: readInvite }, room: guest, incomingURL, layout: "minimal",
        }));
      });
      await renderGuest(link + "&owner=unrelated");
      expect(input().value).toBe(link + "&l=m");
      expect(dialog.textContent).toContain(t("en", "invite.room.forward"));
      await renderGuest(link.replace("friday", "another"));
      expect(input()).toBeUndefined();
      await renderGuest(link.replace(origin, "https://elsewhere.example"));
      expect(input()).toBeUndefined();
      guest.can = [];
      await renderGuest(link);
      expect(input()).toBeUndefined();
      guest.can = ["read"];
      await renderGuest(link, room.id);
      expect(input()).toBeUndefined();
      expect(readInvite).not.toHaveBeenCalled();
      return;
    }
    const retryTemporaryAddress = vi.fn(async () => {});
    const retryingDialog = await openPopover({
      ...baseChannel, retryTemporaryAddress,
      temporaryAddress: {
        state: "acquiring", attempt: 3, retryAt: performance.now() + 12_000, manualRetryAt: performance.now(),
        lastFailure: { reason: "tunnel-exited", status: 1, provider: { stage: "awaiting-edge-registration" } },
      },
    });
    expect(retryingDialog.textContent).toContain(t("en", "client.launch.address.attemptFailed", { attempt: "3" }));
    expect(retryingDialog.textContent).toContain(t("en", "client.launch.address.stage.registration"));
    expect(retryingDialog.textContent).toContain(t("en", "client.launch.address.cancel"));
    expect(retryingDialog.querySelector('a[href*="bookmarks"]')).toBeNull();
    const retryButton = Array.from(retryingDialog.getElementsByTagName("button"))
      .find(button => button.textContent === t("en", "common.retry"));
    await act(async () => { dom.dispatch("click", retryButton!); });
    expect(retryTemporaryAddress).toHaveBeenCalledOnce();
    const cancelButton = Array.from(retryingDialog.getElementsByTagName("button"))
      .find(button => button.textContent?.includes(t("en", "client.launch.address.cancel")));
    await act(async () => { dom.dispatch("click", cancelButton!); });
    expect(cancelTemporaryAddress).toHaveBeenCalledTimes(1);

    // 2. Published invitations stay focused on the room link.
    await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
      channel: {
        ...baseChannel,
        siteURL: `${origin}/`,
        temporaryAddress: { state: "published", origin, reachable: false },
      },
      room,
    })));
    const publishedDialog = findDialog();
    expect(publishedDialog.querySelector('a[href*="bookmarks"]')).toBeNull();
    expect(publishedDialog.textContent).not.toContain(t("en", "client.launch.address.replace"));
    expect(publishedDialog.textContent).toContain(t("en", "invite.room.copyInvitation"));
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});
