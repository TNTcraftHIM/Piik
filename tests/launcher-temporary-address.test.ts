import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { LauncherTunnelAddress, LauncherTemporaryAddress } from "../src/client/components/living/LauncherForm";
import { tunnelAddressSchema, temporaryAddressSchema, type TunnelAddress, type TemporaryAddress } from "../src/client/native/temporary-address";
import { setCopy, t } from "../src/client/ui/copy";
import { diagnosisGuideLabel } from "../src/client/ui/diagnosis";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";

vi.mock("../src/client/components/living/Tooltip", () => ({
  Tooltip: ({ children, text, tone }: { children: ReactNode; text?: string; tone?: string }) =>
    tone === "warn" ? createElement("span", { "data-warning": text }, children) : children,
}));
// React detects text-input events when the DOM client loads.
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

const origin = "https://weekend-couch-sample.trycloudflare.com";
// The markup with its apostrophes as a person reads them.
const show = (address: TemporaryAddress) => renderToStaticMarkup(createElement(LauncherTemporaryAddress, {
  address, onReplace: async () => {}, onCancel: async () => {},
})).replaceAll("&#x27;", "'");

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

  for (const reachable of [undefined, null, true, false]) {
    const html = show(temporaryAddressSchema.parse({ state: "published", origin, reachable })!);
    expect(html).toContain(`href="${origin}"`);
    expect(html).toContain(t("en", "common.copy"));
    expect(html).toContain(t("en", "client.launch.address.replace"));
    expect(html).not.toContain("data-reachable");
    expect(html.includes("#public-address-will-not-open-or-shows-1033")).toBe(reachable === false);
  }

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

const server = "https://tunnel.example";
const tunnelURL = "https://k7qmvxrw3nfpld5s.tunnel.example";
const node = { node: "tunnel.example" };

test.each(["zh", "en", "zh-Hant", "ja", "ko"] as const)("published links share the channel address heading in %s", lang => {
  setCopy({ lang });
  const label = t(lang, "client.connect.siteAddress");
  const temporary = show({ state: "published", origin, reachable: true });
  const fixed = renderToStaticMarkup(createElement(LauncherTunnelAddress, {
    tunnel: { server, state: "active", url: tunnelURL },
  }));
  for (const html of [temporary, fixed]) expect(html).toContain(`<span>${label}</span> <a `);
});

test("a tunnel node's address is said in each of its states, and the node is asked again only while the channel runs through it", () => {
  setCopy({ lang: "en" });
  const show = (tunnel: TunnelAddress, running = true) => renderToStaticMarkup(createElement(LauncherTunnelAddress, {
    tunnel, ...running ? { onRetry: async () => {}, onRenew: async () => {}, onReplace: async () => {} } : {}, onRetire: async () => {},
  })).replaceAll("&#x27;", "'");
  const actions = (html: string) => Array.from(html.matchAll(/<button[^>]*?aria-label="([^"]*)"/g), match => match[1]);
  const [retry, copy, replace, revoke, renew, useHere] = (["common.retry", "common.copy", "client.launch.address.replace", "client.launch.tunnel.retire",
    "client.launch.tunnel.renew", "client.launch.tunnel.useHere"] as const).map(key => t("en", key));
  // While the node gives the first address there is nothing to copy or replace.
  const first = show({ server, state: "connecting" });
  expect(first).toContain(t("en", "client.launch.tunnel.connecting", node));
  expect(actions(first)).toEqual([]);
  // A kept address can be copied whatever the node is doing with it; only one the node serves opens. The running channel
  // changes its address in one step. One it does not use can only be revoked: the channel is stopped, runs in another
  // mode, or the address belongs to another channel.
  for (const [state, end] of [["connecting", replace], ["active", replace], ["offline", revoke]] as const) {
    const shown = show({ server, state, url: tunnelURL });
    expect(shown.includes(`href="${tunnelURL}"`)).toBe(state === "active");
    expect(shown).toContain(tunnelURL);
    expect(actions(shown)).toEqual([copy, end]);
  }
  expect(actions(show({ server, state: "offline", url: tunnelURL }, false))).toEqual([copy, revoke]);
  expect(show({ server, state: "offline", url: tunnelURL })).toContain(t("en", "client.launch.tunnel.offline"));
  // A node out of reach says why, and is asked again only while the channel runs through it.
  const failed = show({ server, state: "unavailable", url: tunnelURL, reason: "transport" });
  expect(failed).toContain(t("en", "client.launch.tunnel.unavailable", node));
  expect(failed).toContain(t("en", "client.launch.tunnel.reason.transport"));
  expect(actions(failed)).toEqual([copy, replace, retry]);
  expect(failed).not.toContain('type="password"');
  // Like a temporary address that failed, it leads to the public address guide; a working node to none.
  const guide = t("en", diagnosisGuideLabel("publicAddress"));
  expect(failed).toContain(guide);
  expect(show({ server, state: "active", url: tunnelURL })).not.toContain('class="c3-guide-link"');
  expect(first).not.toContain('class="c3-guide-link"');
  expect(actions(show({ server, state: "unavailable", url: tunnelURL, reason: "transport" }, false))).toEqual([copy, revoke]);
  expect(show({ server, state: "unavailable", reason: "of-tomorrow" })).toContain(t("en", "client.launch.tunnel.reason.other"));
  // The join key a node asks for is typed beside the one retry that sends it.
  const key = show({ server, state: "unavailable", reason: "join_key" });
  const form = key.slice(key.indexOf("<form"), key.indexOf("</form>"));
  expect(form).toContain('type="password"');
  expect(actions(form)).toEqual([retry]);
  expect(actions(key)).toEqual([retry]);
  expect(show({ server, state: "unavailable", reason: "join_key" }, false)).not.toContain("<form");
  // A replacement or revoke the node has not confirmed shows the address and says which one it is. It can then only be
  // asked again, running or not.
  for (const [replacing, underWay, unfinished] of [
    [undefined, "client.launch.tunnel.retiring", "client.launch.tunnel.retireFailed"],
    [true, "client.launch.tunnel.replacing", "client.launch.tunnel.replaceFailed"],
  ] as const) {
    const retiring = show({ server, state: "retiring", url: tunnelURL, retiring: true, replacing });
    expect(retiring).toContain(`href="${tunnelURL}"`);
    expect(retiring).toContain(t("en", underWay));
    expect(actions(retiring)).toEqual([]);
    for (const running of [true, false]) {
      const unconfirmed = show({ server, state: "unavailable", url: tunnelURL, retiring: true, replacing }, running);
      expect(unconfirmed).toContain(t("en", unfinished));
      expect(unconfirmed).toContain(tunnelURL);
      expect(unconfirmed).not.toContain('href="' + tunnelURL + '"');
      expect(show({ server, state: "unavailable", url: tunnelURL, retiring: true, replacing, reason: "join_key" }, running)).not.toContain('type="password"');
      expect(actions(unconfirmed)).toEqual([retry]);
    }
  }
  // A revoked address is followed by a new one only when the person asks, while the channel runs through the node.
  const revoked = show({ server, state: "offline" });
  expect(revoked).toContain(t("en", "client.launch.tunnel.revoked", node));
  expect(actions(revoked)).toEqual([renew]);
  expect(actions(show({ server, state: "offline" }, false))).toEqual([]);
  // So is an address the node no longer holds, revoked elsewhere or forgotten, and its dead link is no longer offered.
  for (const [reason, said] of [["retired", "client.launch.tunnel.revoked"], ["credential", "client.launch.tunnel.lapsed"]] as const) {
    const lost = show({ server, state: "unavailable", url: tunnelURL, reason });
    expect(lost).toContain(t("en", said, node));
    expect(lost).not.toContain(tunnelURL);
    expect(actions(lost)).toEqual([renew]);
  }
  // An address another device serves now is taken back only when asked, and stays the one friends open.
  const elsewhere = show({ server, state: "unavailable", url: tunnelURL, reason: "superseded" });
  expect(elsewhere).toContain(t("en", "client.launch.tunnel.superseded"));
  expect(elsewhere).not.toContain(t("en", "client.launch.tunnel.unavailable", node));
  expect(elsewhere).toContain(`href="${tunnelURL}"`);
  expect(actions(elsewhere)).toEqual([copy, replace, useHere]);
  // A node that no longer serves this App is not asked again: the way on is updating the App.
  const outdated = show({ server, state: "unavailable", url: tunnelURL, reason: "version_retired" });
  expect(outdated).toContain(t("en", "client.launch.tunnel.reason.versionRetired"));
  expect(outdated).toContain('class="c3-guide-link"');
  expect(outdated).not.toContain(guide);
  expect(actions(outdated)).toEqual([copy, replace]);
  // It does not take a revoke either: the revoke stays unconfirmed and is not asked again before the update.
  const outdatedRevoke = show({ server, state: "unavailable", url: tunnelURL, retiring: true, reason: "version_retired" });
  expect(outdatedRevoke).toContain(t("en", "client.launch.tunnel.retireFailed"));
  expect(outdatedRevoke).toContain(t("en", "client.launch.tunnel.reason.versionRetired"));
  expect(outdatedRevoke).toContain('class="c3-guide-link"');
  expect(actions(outdatedRevoke)).toEqual([]);
});

test.each(["en", "zh", "zh-Hant", "ja", "ko"] as const)("distinguishes tunnel rejection from local save failure in %s", lang => {
  setCopy({ lang });
  for (const [reason, key] of [["rejected", "client.launch.tunnel.reason.rejected"], ["storage", "client.connect.saveFailed"]] as const) {
    for (const flags of [{}, { retiring: true }, { retiring: true, replacing: true }]) {
      const html = renderToStaticMarkup(createElement(LauncherTunnelAddress, {
        tunnel: { server, state: "unavailable", url: tunnelURL, reason, ...flags },
      }));
      expect(html).toContain(t(lang, key));
      expect(html).not.toContain(t(lang, "client.launch.tunnel.reason.other"));
      expect(html).not.toContain(t(lang, "client.launch.tunnel.reason.transport"));
    }
  }
});

test("only a site's root is taken as a tunnel node's address", () => {
  const taken = (url: string) => tunnelAddressSchema.safeParse({ server, state: "active", url }).success;
  expect(taken(tunnelURL)).toBe(true);
  for (const url of [`${tunnelURL}/`, `${tunnelURL}/r/1`, `${tunnelURL}?invite=1`, `${tunnelURL}#room=1`, "k7qmvxrw3nfpld5s.tunnel.example"]) {
    expect(taken(url), url).toBe(false);
  }
});

test("the launcher asks a tunnel node again with a join key, follows it until it connects, and replaces the address until confirmed", async () => {
  vi.useFakeTimers();
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const localSite = "http://127.0.0.1:8787";
  const page = new URL("http://127.0.0.1:39731/app");
  page.searchParams.set("bookmarks", "1");
  page.hash = new URLSearchParams({ address: localSite }).toString();
  const events = new EventTarget();
  Object.assign(window, { location: page,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("location", page);
  const running = { sites: [], startupSite: "", localSite, siteAddress: localSite, sitePort: 8787, revision: "test",
    launchId: "running", publication: { mode: "tunnel", tunnelServer: server } };
  // The App takes each request, and its reads after it say what came of it: the last one stays.
  let reads: TunnelAddress[] = [{ server, state: "unavailable", reason: "join_key" }];
  const newURL = "https://p3wzt9.tunnel.example";
  const after: TunnelAddress[][] = [
    [{ server, state: "connecting", url: tunnelURL }, { server, state: "active", url: tunnelURL }],
    [{ server, state: "active", url: tunnelURL }],
    [{ server, state: "unavailable", url: tunnelURL, retiring: true, replacing: true }],
    [{ server, state: "connecting" }, { server, state: "active", url: newURL }, { server, state: "unavailable", url: newURL, reason: "retired" }],
    [{ server: "https://tunnel2.example", state: "connecting" }],
  ];
  // The first replacement fails. The last request is refused: another window has meanwhile started the channel through
  // another node.
  const answers = [200, 503, 200, 200, 409];
  const asked: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/tunnel") {
      asked.push(JSON.parse(String(init?.body)));
      reads = after.shift()!;
      const status = answers.shift();
      return Response.json(status === 409 ? { error: "tunnel_changed" } : {}, { status });
    }
    return Response.json({ ...running, tunnel: reads.length > 1 ? reads.shift() : reads[0] });
  });
  const text = () => dom.container.textContent ?? "";
  const named = (label: string) => Array.from(dom.container.getElementsByTagName("button")).filter(node => node.getAttribute("aria-label") === label);
  const press = async (label: string) => {
    const [button] = named(label);
    expect(button, label).toBeDefined();
    await act(async () => dom.dispatch("click", button));
  };
  try {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(async () => dom.root.render(createElement(AppLauncherPage)));
    expect(text()).toContain(t("en", "client.launch.tunnel.reason.joinKey"));

    // The key goes with the retry, trimmed, and the node is followed until it connects.
    const key = Array.from(dom.container.getElementsByTagName("input")).find(input => input.type === "password")!;
    await act(async () => dom.dispatch("change", Object.assign(key, { value: " k3y " })));
    await act(async () => dom.dispatch("submit", key.parentNode!.parentNode));
    expect(asked).toEqual([{ action: "retry", tunnelServer: server, tunnelJoinKey: "k3y" }]);
    expect(text()).toContain(t("en", "client.launch.tunnel.connecting", node));
    expect(text()).toContain(tunnelURL);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(text()).not.toContain(t("en", "client.launch.tunnel.connecting", node));
    expect(text()).toContain(tunnelURL);

    // Replacing asks first. A failed request is said beside the address, and nothing else is asked in its place.
    const replaceRequest = { action: "replace", tunnelServer: server, url: tunnelURL };
    const copies = named(t("en", "common.copy")).length;
    await press(t("en", "client.launch.address.replace"));
    expect(asked).toHaveLength(1);
    await press(t("en", "client.launch.address.replace"));
    expect(asked.slice(1)).toEqual([replaceRequest]);
    expect(text()).toContain(t("en", "client.launch.address.unconfirmed"));
    expect(text()).toContain(tunnelURL);

    // Until the node confirms it, the old address is no longer offered for copying. Asking again goes on with the same
    // replacement and does not ask the person again.
    await press(t("en", "client.launch.address.replace"));
    await press(t("en", "client.launch.address.replace"));
    expect(asked.slice(2)).toEqual([replaceRequest]);
    expect(text()).not.toContain(t("en", "client.launch.address.unconfirmed"));
    expect(text()).toContain(t("en", "client.launch.tunnel.replaceFailed"));
    expect(named(t("en", "common.copy"))).toHaveLength(copies - 1);
    await press(t("en", "common.retry"));
    expect(asked.slice(3)).toEqual([{ action: "retire", tunnelServer: server, url: tunnelURL }]);
    expect(text()).not.toContain(tunnelURL);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(text()).toContain(newURL);

    // An address revoked elsewhere is followed by a new one only when asked for. A request for an address that has
    // changed meanwhile is refused: the launcher says so and shows what the App holds now.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(text()).toContain(t("en", "client.launch.tunnel.revoked", node));
    await press(t("en", "client.launch.tunnel.renew"));
    expect(asked.slice(4)).toEqual([{ action: "renew", tunnelServer: server, url: newURL }]);
    expect(text()).toContain(t("en", "client.launch.address.unconfirmed"));
    expect(text()).toContain(t("en", "client.launch.tunnel.connecting", { node: "tunnel2.example" }));
  } finally {
    await act(() => dom.root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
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
    expect(dom.container.textContent).toContain(t("en", "common.retryWait", { seconds: "21" }));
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

test("a kept address the App brings back by itself says so, and a node that limits requests is not asked before its time", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const onRetry = vi.fn(async () => {});
  const render = (times: object, reason = "transport") => act(async () => dom.root.render(createElement(LauncherTunnelAddress, {
    tunnel: tunnelAddressSchema.parse({ server, state: "unavailable", url: tunnelURL, reason, ...times }), onRetry, onReplace: async () => {},
  })));
  const retry = () => Array.from(dom.container.getElementsByTagName("button")).find(button => button.textContent === t("en", "common.retry"))!;
  const said = () => dom.container.textContent!;
  const recovering = t("en", "client.launch.tunnel.reconnecting", node), failed = t("en", "client.launch.tunnel.unavailable", node);
  try {
    // The App asks again by itself: the address stays, with why and when, and the person may ask sooner.
    await render({ retryAfterMs: 12_000, manualRetryAfterMs: 0 });
    for (const text of [tunnelURL, recovering, t("en", "client.launch.tunnel.reason.transport"), t("en", "client.launch.address.retryIn", { seconds: "12" })]) {
      expect(said()).toContain(text);
    }
    expect(said()).not.toContain(failed);
    expect(retry().hasAttribute("disabled")).toBe(false);
    // The node asked for a wait first: neither asks before it is over.
    await render({ retryAfterMs: 30_000, manualRetryAfterMs: 30_000 }, "rate_limited");
    expect(said()).toContain(recovering);
    expect(said()).toContain(t("en", "client.launch.address.retryIn", { seconds: "30" }));
    expect(retry().hasAttribute("disabled")).toBe(true);
    // The App stopped asking: only the person can, once the node's wait is over.
    await render({ manualRetryAfterMs: 5_000 }, "rate_limited");
    expect(said()).toContain(failed);
    expect(said()).toContain(t("en", "common.retryWait", { seconds: "5" }));
    expect(retry().hasAttribute("disabled")).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(retry().hasAttribute("disabled")).toBe(true);
    expect(onRetry).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(retry().hasAttribute("disabled")).toBe(false);
    expect(Array.from(dom.container.getElementsByTagName("span")).some(span => span.getAttribute("role") === "timer")).toBe(false);
    await act(async () => dom.dispatch("click", retry()));
    expect(onRetry).toHaveBeenCalledOnce();
    // An App that gives no times leaves the request to the person at once.
    await render({});
    expect(said()).toContain(failed);
    expect(retry().hasAttribute("disabled")).toBe(false);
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

test("the address keeps room for a failed copy and announces the result", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
  Object.assign(document, { defaultView: Object.assign(window, { navigator: { clipboard: { writeText } } }) });
  try {
    await act(async () => dom.root.render(createElement(LauncherTemporaryAddress, {
      address: { state: "published", origin, reachable: true },
    })));
    const button = dom.container.getElementsByTagName("button")[0]!;
    const reserved = Array.from(button.getElementsByTagName("span")).find(span => span.hasAttribute("data-captions"))!
      .getAttribute("data-captions")!.split("\n");
    const status = Array.from(dom.container.getElementsByTagName("span")).find(span => span.getAttribute("role") === "status")!;
    expect(reserved).toContain(button.textContent);
    for (const key of ["common.copyFailed", "common.copied"] as const) {
      await act(async () => dom.dispatch("click", button));
      expect(writeText).toHaveBeenLastCalledWith(origin);
      expect(button.textContent).toBe(t("en", key));
      expect(status.textContent).toBe(button.textContent);
      expect(reserved).toContain(button.textContent);
    }
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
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
  const unconfirmed = "Couldn’t confirm the request. Check the address status before trying again.";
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
  const state = { sites: [], startupSite: "", launchId: crypto.randomUUID(), localSite, siteAddress: localSite, sitePort: 8787, revision: "test" };
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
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
    expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({ launchId: state.launchId });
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
    expect(content).toContain(t("en", "client.launch.link"));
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
    expect(dom.container.textContent).not.toContain(t("en", "client.launch.link"));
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

test("the phone shares only the displayed invitation and keeps a failed share with that link", async () => {
  setCopy({ lang: "en" });
  const { container, root, dispatch } = mountReactDOM();
  const { InvitationValue } = await import("../src/client/channel/components/InvitationValue");
  const { SurfaceDocument } = await import("../src/client/ui/panel-window");
  const share = vi.fn().mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
    .mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
  const writeText = vi.fn(async () => {});
  const surface = { defaultView: { navigator: { share, clipboard: { writeText } }, screen: { width: 390, height: 844 },
    matchMedia: (query: string) => ({ matches: query === "(pointer: coarse)" }) } } as unknown as Document;
  const render = (value: string, primary: boolean) => act(() => root.render(createElement(SurfaceDocument.Provider, { value: surface },
    createElement(InvitationValue, { primary, value, glyph: primary ? "link" : "door", label: "Invitation", copyLabel: "Copy" }))));
  const send = () => Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("aria-label") === t("en", "invite.room.send"));
  const link = "https://channel.test/#room=friday&invite=first";
  try {
    await render("001234", false);
    expect(send()).toBeUndefined();
    await render(link, true);
    expect(send()).toBeDefined();
    const before = container.textContent;
    await act(async () => dispatch("click", send()!));
    expect(share).toHaveBeenCalledExactlyOnceWith({ url: container.getElementsByTagName("input")[0].value });
    expect(container.textContent).toBe(before);
    await act(async () => dispatch("click", send()!));
    expect(share).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenLastCalledWith({ url: link });
    expect(container.textContent).toContain(t("en", "invite.room.sendFailed"));
    expect(writeText).not.toHaveBeenCalled();
    await render("https://channel.test/#room=friday&invite=second", true);
    expect(container.textContent).not.toContain(t("en", "invite.room.sendFailed"));
    let finish!: () => void;
    share.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => dispatch("click", send()!));
    expect(send()!.getAttribute("aria-busy")).toBe("true");
    await act(async () => dispatch("click", send()!));
    expect(share).toHaveBeenCalledTimes(3);
    await act(async () => finish());
    expect(send()!.hasAttribute("aria-busy")).toBe(false);
    expect(container.textContent).not.toContain(t("en", "invite.room.sendFailed"));
    let fail!: (error: DOMException) => void;
    share.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    const copy = () => Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("aria-label") === "Copy");
    await act(async () => dispatch("click", send()!));
    await act(async () => dispatch("click", copy()!));
    await act(async () => fail(new DOMException("Denied", "NotAllowedError")));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://channel.test/#room=friday&invite=second");
    expect(container.textContent).toContain(t("en", "common.copied"));
    expect(container.textContent).not.toContain(t("en", "invite.room.sendFailed"));
    await act(async () => dispatch("click", send()!));
    writeText.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    await act(async () => dispatch("click", copy()!));
    expect(container.textContent).toContain(t("en", "screen.copyManually"));
    await act(async () => dispatch("click", send()!));
    expect(container.textContent).not.toContain(t("en", "screen.copyManually"));
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test.each(["address", "address warning", "private invitation", "code without address", "tunnel address", "channel heading", "room heading"])("ChannelRoomInvitation handles %s changes while open", async kind => {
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
    getRoomInvite: async () => null, createRoomInvite: async () => {},
    cancelTemporaryAddress,
  } as unknown as import("../src/client/channel/types").ChannelController;

  const findDialog = () => Array.from(dom.container.getElementsByTagName("div"))
    .find(node => node.getAttribute("role") === "dialog")!;
  const toggleOpen = async () => {
    const dialog = findDialog();
    const toggle = vi.mocked(dialog.addEventListener).mock.calls.find(([name]) => name === "toggle")?.[1] as ((event: object) => void) | undefined;
    await act(async () => { toggle?.({ type: "toggle", target: dialog, currentTarget: dialog, newState: "open" }); });
    return dialog;
  };
  const openPopover = async (channel: import("../src/client/channel/types").ChannelController) => {
    await act(async () => dom.root.render(createElement(ChannelRoomInvitation, { channel, room })));
    return toggleOpen();
  };

  try {
    if (kind === "channel heading" || kind === "room heading") {
      const { RoomHeading } = await import("../src/client/pages/room-workspace/RoomHeading");
      const overview = kind === "channel heading";
      const address = origin + page.pathname;
      const incomingURL = address + "?ticket=test-ticket#room=friday&invite=test-invite&owner=test-owner";
      const render = (siteURL: string | null, rooms = [room]) => act(async () => dom.root.render(createElement(RoomHeading, {
        channel: { ...baseChannel, siteURL, state: { ...baseChannel.state!, channel: { rooms } } } as typeof baseChannel,
        room: overview ? undefined : room, unlisted: false,
        incomingURL, form: { phone: false, minimal: true, bar: true },
        list: { open: false, coversRoom: false, scrim: false, expanded: false, compact: false, brief: true, hidden: true,
          triggerGlimpse: { onPointerMove() {}, onPointerLeave() {}, onFocus() {}, onBlur() {} },
          glimpse: { onPointerEnter() {}, onPointerLeave() {}, onBlur() {} }, sidebar: { current: null } },
        listToggle: null, toolHome: null, invitationRequested: false, onInvitationOpened() {}, onManageAccess() {},
      })));
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(window, { navigator: { clipboard: { writeText } } });
      await render(null);
      const trigger = Array.from(dom.container.getElementsByTagName("button"))
        .find(button => button.getAttribute("aria-label") === (overview ? "Invite to channel" : "Invite to Friday"))!;
      expect(trigger.textContent).toContain(t("en", "invite.room.short"));
      expect(trigger.hasAttribute("disabled")).toBe(false);
      expect(trigger.getAttribute("aria-disabled")).not.toBe("true");
      expect(trigger.getAttribute("popoverTarget")).toBe(findDialog().getAttribute("id"));
      await act(async () => dom.dispatch("click", trigger));
      // The XML DOM has no native popover default action. Deliver the toggle from the button's target.
      const dialog = await toggleOpen();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(dialog.textContent).toContain(overview ? "Invite friends to the channel" : t("en", "invite.room.heading"));
      const copy = () => Array.from(dialog.getElementsByTagName("button"))
        .find(button => button.textContent === t("en", "common.copy"));
      const unavailable = () => {
        expect(dialog.getElementsByTagName("input")).toHaveLength(0);
        expect(dialog.textContent).not.toContain(page.host);
        expect(copy()).toBeUndefined();
      };
      unavailable();
      await render(address);
      const expected = overview ? address : address + "#room=friday";
      expect(dialog.getElementsByTagName("input")[0]).toMatchObject({ value: expected });
      const defaultView = document.defaultView;
      Object.assign(document, { defaultView: window });
      await act(async () => dom.dispatch("click", copy()!));
      Object.assign(document, { defaultView });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
      await render(null);
      unavailable();
      // Without a public room the overview offers no channel address; a room's own invitation stays.
      const inviteButton = () => Array.from(dom.container.getElementsByTagName("button"))
        .some(button => button.getAttribute("aria-label") === (overview ? "Invite to channel" : "Invite to Friday"));
      const offline = { ...room, available: false };
      const unavailableRooms: (typeof room)[][] = [
        [], [offline], [{ ...room, access: "private", hidden: true }], [{ ...room, access: "private", hidden: false }],
      ];
      for (const rooms of unavailableRooms) {
        await render(address, rooms);
        expect(inviteButton()).toBe(!overview);
      }
      await render(address, [offline, { ...room, id: "saturday" }]);
      expect(inviteButton()).toBe(true);
      return;
    }
    if (kind === "address warning") {
      const dialog = await openPopover(baseChannel);
      const warning = () => Array.from(dom.container.getElementsByTagName("span"))
        .find(node => node.hasAttribute("data-warning"))?.getAttribute("data-warning");
      const update = (values: Partial<typeof baseChannel>) => act(async () => dom.root.render(
        createElement(ChannelRoomInvitation, { room, channel: { ...baseChannel, ...values } })));
      expect(warning()).toBeUndefined();
      const reconnect = t("en", "invite.room.connectAppForAddress");
      // A lost Native endpoint leaves address management on the authenticated control connection.
      await update({ appConnected: false, appControlConnected: true, cancelTemporaryAddress: undefined });
      expect(dialog.textContent).toContain(t("en", "invite.room.addressRetrying"));
      expect(dialog.textContent).not.toContain(reconnect);
      await update({ appConnected: false, appControlConnected: false, canManageSiteAddress: false, cancelTemporaryAddress: undefined });
      expect(dialog.textContent).toContain(reconnect);
      baseChannel.state!.invitationStatus = "unavailable";
      await update({ appConnected: false, appControlConnected: true });
      expect(dialog.textContent).not.toContain(reconnect);
      expect(warning()).toBe(t("en", "client.launch.address.unavailable"));
      for (const [reason, key] of [
        ["superseded", "client.launch.tunnel.superseded"],
        ["retired", "client.launch.tunnel.revoked"],
        ["credential", "client.launch.tunnel.lapsed"],
      ] as const) {
        await update({ tunnelAddress: { server, state: "unavailable", reason } });
        const line = t("en", key, { node: new URL(server).host });
        expect(warning()).toBe(line);
        expect(dialog.textContent).toContain(line);
      }
      const tunnelAddress: TunnelAddress = { server, state: "unavailable", retiring: true };
      await update({ tunnelAddress });
      expect(warning()).toBe(t("en", "client.launch.tunnel.retireFailed"));
      await update({ tunnelAddress, temporaryAddress: { state: "unavailable", reason: "tunnel-stopped" } });
      expect(warning()).toBe(t("en", "client.launch.address.stopped"));
      await update({ tunnelAddress, temporaryAddress: { state: "acquiring", attempt: 1 } });
      expect(warning()).toBeUndefined();
      await update({ tunnelAddress, canManageSiteAddress: false });
      expect(warning()).toBeUndefined();
      await update({ tunnelAddress, siteURL: origin });
      expect(warning()).toBeUndefined();
      return;
    }
    if (kind === "tunnel address") {
      const retryTunnelAddress = vi.fn(async (_joinKey?: string) => {});
      baseChannel.state!.invitationStatus = "unavailable";
      const channel = { ...baseChannel, retryTunnelAddress };
      const prompt: TunnelAddress = { server, state: "unavailable", reason: "join_key" };
      const update = (tunnelAddress: TunnelAddress) => act(async () => dom.root.render(
        createElement(ChannelRoomInvitation, { room, channel: { ...channel, tunnelAddress } })));
      const dialog = await openPopover({ ...channel, tunnelAddress: prompt });
      // A channel published through a tunnel node says what the node answered, and asks it again with a join key.
      expect(dialog.textContent).toContain(t("en", "client.launch.tunnel.reason.joinKey"));
      expect(dialog.textContent).not.toContain(t("en", "client.launch.address.unavailable"));
      const key = Array.from(dialog.getElementsByTagName("input")).find(input => input.type === "password")!;
      await act(async () => dom.dispatch("change", Object.assign(key, { value: "k3y" })));
      await act(async () => dom.dispatch("submit", key.parentNode!.parentNode));
      expect(retryTunnelAddress).toHaveBeenCalledWith("k3y");
      // A successful submission clears the key. Polling the same prompt keeps a draft.
      const typed = () => Array.from(dialog.getElementsByTagName("input")).find(input => input.type === "password")!;
      expect(typed().value).toBe("");
      await act(async () => dom.dispatch("change", Object.assign(typed(), { value: "k3y" })));
      await update({ ...prompt });
      expect(typed().value).toBe("k3y");
      // A late reply can clear only the key that went with its own request.
      let finish!: () => void;
      retryTunnelAddress.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      await act(async () => dom.dispatch("submit", typed().parentNode!.parentNode));
      await act(async () => dom.dispatch("change", Object.assign(typed(), { value: "new draft" })));
      await act(async () => finish());
      expect(typed().value).toBe("new draft");
      // A different node, or a new registration at the same node, starts with an empty field.
      await update({ ...prompt, server: "https://tunnel2.example" });
      expect(typed().value).toBe("");
      await update(prompt);
      expect(typed().value).toBe("");
      await act(async () => dom.dispatch("change", Object.assign(typed(), { value: "stale" })));
      await update({ server, state: "offline" });
      expect(typed()).toBeUndefined();
      await update(prompt);
      expect(typed().value).toBe("");
      return;
    }
    if (kind === "code without address") {
      room.access = "private";
      room.hasPassword = true;
      room.capabilities = { attachments: false, inviteCode: true };
      baseChannel.state!.channel.roomInviteCodes = true;
      const createRoomInvite = vi.fn(async () => null);
      const issueRoomCode = vi.fn(async () => "001234");
      const dialog = await openPopover({ ...baseChannel, createRoomInvite, issueRoomCode });
      const values = () => Array.from(dialog.getElementsByTagName("input"), input => input.value);
      // Without an address friends can open, a code would lead nowhere: the card says where the address is.
      expect(issueRoomCode).not.toHaveBeenCalled();
      expect(values()).toEqual([]);
      expect(dialog.getElementsByTagName("details")).toHaveLength(0);
      expect(dialog.textContent).toContain(t("en", "invite.room.addressRetrying"));
      expect(createRoomInvite).not.toHaveBeenCalled();
      const link = origin + "/#room=friday&invite=existing";
      const channel = { ...baseChannel, siteURL: origin, createRoomInvite, issueRoomCode,
        getRoomInvite: async () => link };
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, { channel, room })));
      // The code stays folded behind the link friends are sent, and is asked for only when shown.
      expect(values()).toEqual([link, ""]);
      expect(dialog.getElementsByTagName("details")[0]?.hasAttribute("open")).toBe(false);
      expect(dialog.textContent).toContain(t("en", "invite.room.codeScopeNote", { join: t("en", "channel.previewPage.joinRoom") }));
      expect(issueRoomCode).not.toHaveBeenCalled();
      const generate = Array.from(dialog.getElementsByTagName("button"))
        .find(button => button.getAttribute("aria-label") === t("en", "invite.room.showCode"));
      await act(async () => { dom.dispatch("click", generate!); });
      // The password-free link leaves the code asking for the password.
      expect(issueRoomCode).toHaveBeenCalledExactlyOnceWith(room.id, true);
      expect(values()).toEqual([link, "001 234"]);
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...channel, sessionId: "other" }, room,
      })));
      // Another session asks for the code again instead of keeping the last one.
      expect(values()).toEqual([link, ""]);
      const reads = issueRoomCode.mock.calls.length;
      // When the address goes, the code goes with it and the card says what happened to the address.
      baseChannel.state!.invitationStatus = "unavailable";
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, { room, channel: { ...baseChannel, createRoomInvite, issueRoomCode } })));
      expect(values()).toEqual([]);
      expect(dialog.getElementsByTagName("details")).toHaveLength(0);
      expect(dialog.textContent).toContain(t("en", "client.launch.address.unavailable"));
      expect(issueRoomCode).toHaveBeenCalledTimes(reads);
      return;
    }
    if (kind === "private invitation") {
      room.access = "private";
      room.hasPassword = true;
      room.capabilities = { attachments: false, inviteCode: true };
      const link = `${origin}/#room=friday&invite=confirmed`;
      const getRoomInvite = vi.fn(async () => link);
      const createRoomInvite = vi.fn(async () => link);
      const issueRoomCode = vi.fn(async () => "001234");
      const channel = { ...baseChannel, siteURL: origin, getRoomInvite, createRoomInvite, issueRoomCode };
      channel.state!.channel.roomInviteCodes = true;
      const dialog = await openPopover(channel);
      const click = async (label: Parameters<typeof t>[1]) => {
        const button = Array.from(dialog.getElementsByTagName("button")).find(node => node.textContent === t("en", label));
        await act(async () => { dom.dispatch("click", button!); });
      };
      const input = () => dialog.getElementsByTagName("input")[0];
      const values = () => Array.from(dialog.getElementsByTagName("input"), input => input.value);
      const writeText = vi.fn(async () => {});
      // The link stands ready to copy; the password room's code waits to be shown.
      expect(issueRoomCode).not.toHaveBeenCalled();
      expect(values()).toEqual([link, ""]);
      const copy = Array.from(dialog.getElementsByTagName("button")).find(node => node.textContent === t("en", "common.copy"))!;
      const defaultView = document.defaultView;
      Object.assign(window, { navigator: { clipboard: { writeText } } });
      Object.assign(document, { defaultView: window });
      await click("common.copy");
      Object.assign(document, { defaultView });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(link);
      expect(copy.textContent).toBe(t("en", "common.copied"));
      await click("invite.room.reset");
      await click("common.cancel");
      expect(createRoomInvite).not.toHaveBeenCalled();
      expect(input().value).toBe(link);
      await click("invite.room.passwordRequired");
      expect(input().value).toBe(`${origin}/#room=friday`);
      await click("invite.room.passwordFree");
      expect(input().value).toBe(link);
      let confirm!: (url: string) => void;
      createRoomInvite.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
      await click("invite.room.reset");
      await click("invite.room.confirmReset");
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...channel, pending: new Set(["invite:friday"]) }, room,
      })));
      // The row keeps its place while the old link ends, and shows neither link.
      expect(values()).toEqual(["", ""]);
      await act(async () => {
        dom.root.render(createElement(ChannelRoomInvitation, { channel, room }));
        confirm(link + "-replacement");
      });
      expect(input().value).toBe(link + "-replacement");
      expect(dialog.textContent).toContain(t("en", "invite.room.resetDone"));
      expect(getRoomInvite).toHaveBeenCalledOnce();
      createRoomInvite.mockRejectedValueOnce(new Error("request_timeout"));
      getRoomInvite.mockRejectedValueOnce(new Error("disconnected"));
      await click("invite.room.reset");
      await click("invite.room.confirmReset");
      expect(values()).toEqual([""]);
      expect(dialog.textContent).toContain(t("en", "invite.room.failed"));
      expect(createRoomInvite).toHaveBeenCalledTimes(2);
      const guest = { ...room, hasPassword: false, can: ["read"] };
      const readInvite = vi.fn();
      const renderGuest = (incomingURL: string, refusedInvitation?: string) => act(async () => {
        dom.root.render(createElement(ChannelRoomInvitation, {
          channel: { ...channel, refusedInvitation, getRoomInvite: readInvite }, room: guest, incomingURL,
        }));
      });
      await renderGuest(link + "&owner=unrelated");
      expect(input().value).toBe(link);
      expect(Array.from(dialog.getElementsByTagName("button"), button => button.getAttribute("aria-label")))
        .toContain(t("en", "invite.room.forward"));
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
      // A legacy server offers links without room codes. Leaving a panel retires its unfinished read.
      const legacy = { ...channel, state: { ...channel.state!, channel: { ...channel.state!.channel, roomInviteCodes: false } } };
      const pending = vi.fn(async (_id: string, _signal?: AbortSignal) => link);
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...legacy, getRoomInvite: pending }, room: { ...room, hasPassword: false },
      })));
      expect(values()).toEqual([link]);
      const signal = pending.mock.calls[0][1];
      await act(async () => dom.root.render(createElement(ChannelRoomInvitation, {
        channel: { ...legacy, getRoomInvite: pending }, room: { ...room, id: "second", access: "public", hasPassword: false },
      })));
      expect(signal?.aborted).toBe(true);
      expect(pending).toHaveBeenCalledOnce();
      expect(values()).toEqual([origin + "/#room=second"]);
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
    expect(Array.from(publishedDialog.getElementsByTagName("button"), button => button.getAttribute("aria-label")))
      .toContain(t("en", "invite.room.copyInvitation"));
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});
