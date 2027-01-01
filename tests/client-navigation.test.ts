import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { afterEach, expect, test, vi } from "vitest";
import type { ComponentProps, ReactElement } from "react";
import { OpenInClient } from "../src/client/components/living/OpenInClient";
import { Btn } from "../src/client/components/living/primitives";
import { clientNavigationTarget, useClientNavigationTarget } from "../src/client/channel/client-navigation";
import { channelAppDiscovery } from "../src/client/channel/app-link";
import { NATIVE_CLIENT_PORT_START } from "../src/client/native/discovery-ports";
import type { AppDiscovery } from "../src/client/native/discovery";

const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0, cleanups: [] as (() => void)[] }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[index], (value: unknown) => { hooks.values[index] = typeof value === "function" ? value(hooks.values[index]) : value; }];
  },
  useRef: (value: unknown) => {
    const index = hooks.index++;
    return hooks.values[index] ??= { current: value };
  },
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => (() => void) | void) => { const cleanup = effect(); if (cleanup) hooks.cleanups.push(cleanup); },
}));
vi.mock("../src/client/ui/copy", () => ({ useCopy: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  hooks.cleanups.splice(0).forEach(cleanup => cleanup());
  hooks.values = []; hooks.index = 0;
  vi.unstubAllGlobals();
});
const site = "https://site.example/";
const invitation = `${site}#room=private&invite=original-secret`;
const local = `http://127.0.0.1:${NATIVE_CLIENT_PORT_START}/app`;
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

type ButtonProps = Pick<ComponentProps<typeof Btn>, "onClick" | "disabled">;

function buttons(node: unknown): ReactElement<ButtonProps>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<ButtonProps & { children?: unknown }>;
  return [...(element.type === Btn ? [element] : []), ...buttons(element.props.children)];
}
function mount(navigation: NonNullable<AppDiscovery["navigation"]> = vi.fn(async (_signal?: AbortSignal) => ({ url: local, windowNavigation: true }))) {
  const popup = Object.assign(new EventTarget(), { opener: {}, closed: false, close: vi.fn(), location: { replace: vi.fn() } });
  const open = vi.fn(() => popup);
  vi.stubGlobal("window", { open });
  const discovery = { navigation, health: vi.fn(), connect: vi.fn(), compatibilityIssue: () => null };
  const onIssue = vi.fn();
  const render = () => { hooks.index = 0; return OpenInClient({ discovery, targetURL: invitation, active: true, onIssue }); };
  const button = buttons(render())[0]!;
  expect(button.props.disabled).toBe(false);
  button.props.onClick!();
  return { popup, open, discovery, render, onIssue };
}

test("one click hands the original invitation to local confirmation without approving or connecting", async () => {
  const page = mount();
  expect(page.open).toHaveBeenCalledOnce();
  expect(page.discovery.navigation).toHaveBeenCalledOnce();
  await settle();
  const destination = new URL(page.popup.location.replace.mock.calls[0]![0]);
  expect(destination.pathname).toBe("/app");
  expect(destination.search).toBe("");
  expect(new URLSearchParams(destination.hash.slice(1)).get("open")).toBe(invitation);
  expect(page.popup.opener).toBeNull();
  expect(page.discovery.health).not.toHaveBeenCalled();
  expect(page.discovery.connect).not.toHaveBeenCalled();
  hooks.cleanups.splice(0).forEach(cleanup => cleanup());
  expect(page.popup.close).not.toHaveBeenCalled();
});

test("each handoff discovers the current App port and window capability", async () => {
  const moved = new URL(local);
  moved.port = String(NATIVE_CLIENT_PORT_START + 2);
  const navigation = vi.fn()
    .mockResolvedValueOnce({ url: local, windowNavigation: true })
    .mockResolvedValueOnce({ url: moved.href, windowNavigation: true })
    .mockResolvedValueOnce({ url: moved.href, windowNavigation: false });
  const page = mount(navigation);
  await settle();
  const again = () => page.render().props.onClick();
  again();
  await settle();
  const destinations = page.popup.location.replace.mock.calls.map(([url]) => new URL(url));
  expect(destinations.map(url => url.port)).toEqual([new URL(local).port, moved.port]);
  expect(new URLSearchParams(destinations[1].hash.slice(1)).get("open")).toBe(invitation);
  again();
  await settle();
  expect(page.onIssue).toHaveBeenLastCalledWith("unsupported");
  expect(page.popup.location.replace).toHaveBeenCalledTimes(2);
  expect(page.discovery.connect).not.toHaveBeenCalled();
  expect(page.discovery.health).not.toHaveBeenCalled();
});

test("missing native window closes the reserved tab and reports browser availability to the App panel", async () => {
  const page = mount(vi.fn(async () => ({ url: local, windowNavigation: false })));
  await settle();
  expect(page.popup.close).toHaveBeenCalledOnce();
  expect(page.popup.location.replace).not.toHaveBeenCalled();
  expect(page.onIssue).toHaveBeenLastCalledWith("unsupported");
});

test("an absent App closes the reserved tab and reports the failed navigation to the App panel", async () => {
  const page = mount(vi.fn(async () => null));
  await settle();
  expect(page.popup.close).toHaveBeenCalledOnce();
  expect(page.popup.location.replace).not.toHaveBeenCalled();
  expect(page.onIssue).toHaveBeenLastCalledWith("unavailable");
});

test("dismissal cancels discovery, closes its tab and rejects a late result", async () => {
  let resolve!: (value: { url: string; windowNavigation: boolean }) => void;
  const discovery = vi.fn((_signal?: AbortSignal) => new Promise<{ url: string; windowNavigation: boolean }>(done => { resolve = done; }));
  const page = mount(discovery);
  expect(buttons(page.render())[0]!.props.disabled).toBe(true);
  hooks.cleanups.splice(0).forEach(cleanup => cleanup());
  expect(discovery.mock.calls[0]![0]!.aborted).toBe(true);
  expect(page.popup.close).toHaveBeenCalledOnce();
  resolve({ url: local, windowNavigation: true }); await settle();
  expect(page.popup.location.replace).not.toHaveBeenCalled();
});

test("closing the reserved tab cancels its pending discovery and releases the navigation action", async () => {
  const navigation = vi.fn((signal?: AbortSignal) => new Promise<null>(resolve => {
    signal!.addEventListener("abort", () => resolve(null), { once: true });
  }));
  const page = mount(navigation);
  page.popup.dispatchEvent(new Event("pagehide"));
  await settle();
  expect(navigation.mock.calls[0][0]?.aborted).toBe(true);
  expect(buttons(page.render())[0]!.props.disabled).toBe(false);
  expect(page.popup.close).not.toHaveBeenCalled();
  expect(page.onIssue).not.toHaveBeenCalledWith("unavailable");
});

test("App handoff preserves compact links and never pairs fields from different formats", () => {
  const room = "00112233-4455-4677-8899-aabbccddeeff";
  const compact = "ABEiM0RVRneImaq7zN3u_w";
  const key = "_-7M3ZmISrutzv4BI0VniQ";
  const url = site + "#r=" + compact;
  expect(clientNavigationTarget(url + "&i=" + key + "&owner=other", room)).toBe(url + "&i=" + key);
  expect(clientNavigationTarget(url + "&i=" + key + "&l=m", room)).toBe(url + "&i=" + key);
  expect(clientNavigationTarget(url + "&i=" + key + "&l=m", "another")).toBe(site + "#room=another");
  expect(clientNavigationTarget(url + "&invite=legacy", room)).toBe(url);
  expect(clientNavigationTarget(site + "#room=" + compact + "&i=" + key, compact)).toBe(site + "#room=" + compact);
  expect(clientNavigationTarget(url + "&i=" + key.slice(0, -1) + "R", room)).toBe(url);
});

test("page memory survives admission cleanup, and another room receives no private invitation", () => {
  vi.stubGlobal("location", new URL(invitation));
  vi.stubGlobal("window", new EventTarget());
  expect(useClientNavigationTarget("private").targetURL).toBe(invitation);
  location.hash = "room=private"; // replaceState admission cleanup emits no hashchange.
  hooks.index = 0;
  expect(useClientNavigationTarget("private").targetURL).toBe(invitation);
  expect(clientNavigationTarget(invitation, "another")).toBe(`${site}#room=another`);
  expect(clientNavigationTarget(`${invitation}&owner=owner-secret&credential=session-secret`, "private")).toBe(invitation);
  location.hash = "room=second&invite=new-key";
  window.dispatchEvent(new Event("hashchange")); hooks.index = 0;
  expect(useClientNavigationTarget("second").targetURL).toBe(`${site}#room=second&invite=new-key`);
});

test.each([true, false])("navigation discovers verified capability without health or site approval (window: %s)", async windowNavigation => {
  vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL(site) });
  const fetcher = vi.fn(async (raw: string) => {
    if (raw !== `${local.replace("/app", "")}/connect-discovery`) return new Response(null, { status: 404 });
    return Response.json({ service: "piik-app", ...PRODUCT_VERSION,
      port: NATIVE_CLIENT_PORT_START, connectURL: local, windowNavigation });
  });
  vi.stubGlobal("fetch", fetcher);
  await expect(channelAppDiscovery.navigation!()).resolves.toEqual({ url: local, windowNavigation });
  expect(fetcher.mock.calls.every(([url]) => url.endsWith("/connect-discovery"))).toBe(true);
});

test("a handoff from an active connection only probes that App", async () => {
  vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL(site) });
  const selected = NATIVE_CLIENT_PORT_START + 2;
  const url = `http://127.0.0.1:${selected}/app`;
  const fetcher = vi.fn(async () => Response.json({
    service: "piik-app", ...PRODUCT_VERSION, port: selected, connectURL: url, windowNavigation: true,
  }));
  vi.stubGlobal("fetch", fetcher);
  await expect(channelAppDiscovery.navigation!(undefined, selected)).resolves.toEqual({ url, windowNavigation: true });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${selected}/connect-discovery`, expect.anything());
});

test("retiring a captured invitation leaves a newer link in the same room", () => {
  vi.stubGlobal("location", new URL(invitation));
  vi.stubGlobal("window", new EventTarget());
  const { retireInvitation } = useClientNavigationTarget("private");
  location.hash = "room=private&invite=replacement";
  window.dispatchEvent(new Event("hashchange"));
  retireInvitation("private", "original-secret");
  hooks.index = 0;
  expect(useClientNavigationTarget("private").targetURL).toBe(site + "#room=private&invite=replacement");
});
