import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { locales } from "../src/client/locales";
import { setCopy, say } from "../src/client/ui/copy";
import { openLayerNames } from "../src/client/ui/layer-history";

const select = vi.fn(), enterRoomCode = vi.fn<(code: string) => Promise<string>>(), layoutChange = vi.fn();
let phase: "recovering" | "joined" | "left" = "recovering";
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({ ChannelRoomTool: () => null }));
vi.mock("../src/client/pages/room-workspace/MovingContent", () => ({ MovingContent: () => null }));
vi.mock("../src/client/pages/ChannelPage", async importOriginal => {
  const real = await importOriginal<typeof import("../src/client/pages/ChannelPage")>();
  return { ...real, ChannelRoomPage(props: Parameters<typeof real.ChannelRoomPage>[0]) {
    const { channel } = props;
    const [joining, setJoining] = useState(false);
    return createElement(real.ChannelRoomPage, { ...props, selected: "", onSelect: select,
      onLayoutChange: value => { layoutChange(value); props.onLayoutChange(value); }, channel: {
      ...channel, pending: joining ? new Set(["enter-room-code"]) : channel.pending,
      enterRoomCode: code => {
        setJoining(true);
        return enterRoomCode(code).finally(() => setJoining(false));
      },
      state: { ...channel.state!, channel: { ...channel.state!.channel, roomInviteCodes: true }, voice: phase === "joined"
        ? [{ roomId: "friday", sessionId: channel.sessionId!, muted: false, deafened: false }] : [] },
      pendingVoiceReadmission: () => phase === "recovering" ? ["friday"] : [],
    } });
  } };
});

afterEach(() => vi.unstubAllGlobals());

test.each(["full", "minimal"])("the %s overview retains voice recovery until re-admission or leave", layout => {
  vi.stubGlobal("location", new URL(`https://room.test/?screens=0&layout=${layout}`));
  setCopy({ lang: "en" });
  const render = () => renderToStaticMarkup(createElement(ChannelRoomPreview));
  phase = "recovering";
  const recovering = render();
  expect(recovering).toContain(say("channel.voiceDock.voiceConnecting"));
  expect(recovering).toContain(`aria-label="${say("voice.leave")}"`);
  expect(recovering).not.toContain('data-identity-only="true"');
  phase = "joined";
  const joined = render();
  expect(joined).toContain(`aria-label="${say("voice.leave")}"`);
  expect(joined).not.toContain(say("channel.voiceDock.voiceConnecting"));
  phase = "left";
  const left = render();
  expect(left).not.toContain(`aria-label="${say("voice.leave")}"`);
  expect(left.includes('data-minimal="true"')).toBe(layout === "minimal");
});

test("Full keeps an offline last room only while the member can still read it", () => {
  phase = "left";
  setCopy({ lang: "en" });
  const stored = JSON.stringify({ lastRoomByIdentity: { [JSON.stringify(["sample", "sample-ada"])]: "friday" } });
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key === "piik:room-preferences:v1" ? stored : null } });
  const render = (extra: string) => {
    vi.stubGlobal("location", new URL(`https://room.test/?layout=full&host-offline${extra}`));
    return renderToStaticMarkup(createElement(ChannelRoomPreview));
  };
  expect(render("")).toContain(`<small>${say("channel.previewPage.lastRoom")}</small>`);
  expect(render("&offline-locked")).not.toContain(say("channel.previewPage.lastRoom"));
});

test.each(["zh", "en"] as const)("the personal bar uses the local guest label without a member tag in %s", lang => {
  phase = "left";
  setCopy({ lang });
  vi.stubGlobal("document", { documentElement: { clientWidth: 1280 } });
  vi.stubGlobal("location", new URL("https://room.test/?layout=full&unnamed-guest"));
  const html = renderToStaticMarkup(createElement(ChannelRoomPreview));
  expect(html).toContain(`aria-label="${say("channel.people.guest")} ${say("channel.profileEditor.editProfile")}"`);
});

test("Minimal overview labels the last room when history exists and keeps empty entry clean", () => {
  phase = "left";
  setCopy({ lang: "zh" });
  const stored = JSON.stringify({ lastRoomByIdentity: { [JSON.stringify(["sample", "sample-ada"])]: "friday" } });
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key === "piik:room-preferences:v1" ? stored : null } });
  vi.stubGlobal("location", new URL("https://room.test/?layout=minimal&screens=0"));
  const withHistory = renderToStaticMarkup(createElement(ChannelRoomPreview));
  const lead = (html: string) => html.slice(html.indexOf('"c3-quick-start-action"'), html.indexOf('id="c3-join-room"'));
  expect(withHistory).toContain(`<small>${say("channel.previewPage.lastRoom")}</small>`);
  expect(withHistory).not.toContain("c3-overview-rooms");
  expect(lead(withHistory)).toContain(say("host.start"));
  // A room that cannot take a share now is opened instead.
  vi.stubGlobal("location", new URL("https://room.test/?layout=minimal&screens=0&host-offline"));
  const offline = lead(renderToStaticMarkup(createElement(ChannelRoomPreview)));
  expect(offline).toContain(say("channel.previewPage.openRoom"));
  expect(offline).not.toContain(say("host.start"));

  vi.stubGlobal("location", new URL("https://room.test/?layout=minimal&screens=0"));
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  const empty = renderToStaticMarkup(createElement(ChannelRoomPreview, { firstUse: true }));
  expect(empty).not.toContain(say("channel.previewPage.lastRoom"));
  setCopy({ lang: "en" });
});

test.each(["full", "minimal"])("switching from %s while joining by code still opens the room", async layout => {
  vi.stubGlobal("location", new URL(`https://room.test/?screens=0&layout=${layout}`));
  phase = "left";
  select.mockClear();
  enterRoomCode.mockClear();
  let accept!: (id: string) => void;
  enterRoomCode.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  // React detects text-input support when the DOM client first loads.
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false });
  Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("history", { state: null });
  try {
    await act(() => root.render(createElement(ChannelRoomPreview)));
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    const field = document.getElementById("c3-room-link-input")!;
    // Back closes the form instead of leaving the page.
    expect(openLayerNames(document)).toEqual(["join"]);
    await act(() => dispatch("change", Object.assign(field, { type: "text", value: "001234" })));
    await act(() => dispatch("submit", field.parentNode));
    expect(enterRoomCode).toHaveBeenCalledWith("001234");
    expect(field.hasAttribute("disabled")).toBe(true);
    const other = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-labelledby")?.endsWith(layout === "full" ? "-minimal" : "-full"))!;
    await act(() => dispatch("click", other));
    expect(other.getAttribute("aria-pressed")).toBe("true");
    expect(select).not.toHaveBeenCalled();
    await act(async () => { accept("friday"); });
    expect(select).toHaveBeenCalledWith("friday");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); }
});

test.each([
  ["minimal", 1360, true, true],
  ["minimal", 1360, false, false],
  ["full", 1360, true, false],
  ["minimal", 390, true, true],
  ["full", 390, true, true],
  ["minimal", 390, false, false],
  ["full", 390, false, false],
] as const)("joining offers the room list only when needed (%s, %i, rooms=%s)", async (layout, width, rooms, offered) => {
  vi.stubGlobal("location", new URL(`https://room.test/?screens=0&layout=${layout}`));
  phase = "left";
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false, querySelector: (selector: string) => document.getElementById(selector.slice(1)) });
  Object.assign(document.documentElement!, { clientWidth: width, clientHeight: 844 });
  Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("history", { state: null });
  const shortcut = () => Array.from(container.getElementsByTagName("button"))
    .find(button => button.textContent?.includes(say("room.entry.chooseFromList")));
  try {
    await act(() => root.render(createElement(ChannelRoomPreview, { firstUse: !rooms })));
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    const field = document.getElementById("c3-room-link-input")!;
    expect(field).toBeTruthy();
    expect(!!shortcut()).toBe(offered);
    if (!rooms) return;
    if (!offered) await act(() => dispatch("click", document.getElementById("c3-rooms-trigger")));
    await act(() => dispatch("change", Object.assign(field, { type: "text", value: "001234" })));
    expect(shortcut()?.getAttribute("aria-controls")).toBe("c3-room-list");
    await act(() => dispatch("click", shortcut()!));
    expect(shortcut()).toBeUndefined();
    expect(document.getElementById("c3-room-link-input")).toBe(field);
    expect((field as HTMLInputElement).value).toBe("001234");
    const first = Array.from(document.getElementById("c3-room-list")!.getElementsByTagName("button"))
      .find(button => button.getAttribute("class")?.split(" ").includes("c3-room-link"));
    select.mockClear();
    await act(() => dispatch("click", first!));
    expect(select).toHaveBeenCalledWith("friday");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); }
});

test("empty-room overview keeps its playful welcome line stable across join and layout toggles", async () => {
  vi.stubGlobal("location", new URL("https://room.test/?screens=0&layout=full"));
  phase = "left";
  setCopy({ lang: "zh" });
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false });
  Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("history", { state: null });
  const zhWelcome = new Set(locales.zh.playful.welcome.map(entry => entry.text));
  const enWelcome = new Set(locales.en.playful.welcome.map(entry => entry.text));
  const headingText = () => {
    const body = Array.from(container.getElementsByTagName("div"))
      .find(el => el.getAttribute("class")?.split(" ").includes("c3-living-couch-body"));
    return body?.getElementsByTagName("h2")[0]?.textContent ?? "";
  };
  try {
    await act(() => root.render(createElement(ChannelRoomPreview, { firstUse: true })));
    const initial = headingText();
    expect(zhWelcome.has(initial)).toBe(true);
    expect(container.textContent).toContain(say("channel.previewPage.createRoom"));
    expect(container.textContent).toContain(say("channel.previewPage.joinRoom"));

    // Open and close Join a room: focus returns to #c3-join-room and the drawn line stays identical.
    const joinBtn = document.getElementById("c3-join-room")!;
    const focusJoin = vi.spyOn(joinBtn, "focus");
    await act(() => dispatch("click", joinBtn));
    expect(document.getElementById("c3-room-join")).not.toBeNull();
    const backBtn = Array.from(document.getElementById("c3-room-join")!.getElementsByTagName("button"))[0]!;
    await act(() => dispatch("click", backBtn));
    expect(document.getElementById("c3-room-join")).toBeNull();
    expect(focusJoin).toHaveBeenCalled();
    expect(headingText()).toBe(initial);

    // Switching Full -> Minimal -> Full keeps the exact same line and never invokes View Transitions.
    // Explicitly clicking the active layout still notifies onLayoutChange so first-use / suggested layouts persist.
    const startViewTransition = vi.fn();
    Object.assign(document, { startViewTransition });
    const minimalBtn = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-labelledby")?.endsWith("-minimal"))!;
    const fullBtn = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-labelledby")?.endsWith("-full"))!;
    layoutChange.mockClear();
    await act(() => dispatch("click", fullBtn));
    expect(layoutChange).toHaveBeenCalledWith("full");
    expect(container.getElementsByTagName("main")[0]?.hasAttribute("data-layout-motion")).toBe(false);
    await act(() => dispatch("click", minimalBtn));
    expect(container.textContent).toContain(initial);
    await act(() => dispatch("click", fullBtn));
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(headingText()).toBe(initial);

    // Switching language draws from the target language's own pool and keeps English action labels intact.
    await act(() => { setCopy({ lang: "en" }); });
    expect(enWelcome.has(headingText())).toBe(true);
    expect(container.textContent).toContain(say("channel.previewPage.createRoom"));
    expect(container.textContent).toContain(say("channel.previewPage.joinRoom"));
  } finally {
    await act(() => root.unmount());
    setCopy({ lang: "en" });
    vi.restoreAllMocks();
  }
});

test("join form exit handles rapid reopen without stale cleanup and collapses instantly under reduced motion", async () => {
  vi.stubGlobal("location", new URL("https://room.test/?screens=0&layout=full"));
  phase = "left";
  setCopy({ lang: "en" });
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container, dispatch } = mountReactDOM();
  let motionControl = "150ms";
  Object.assign(window, {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: (name: string) => name === "--motion-control" ? motionControl : "" }),
  });
  Object.assign(document, { defaultView: window, hasFocus: () => false });
  vi.stubGlobal("history", { state: null });
  const joinPanels = () => Array.from(container.getElementsByTagName("div"))
    .filter(el => el.getAttribute("class")?.split(" ").includes("c3-room-join-step"));
  try {
    await act(() => root.render(createElement(ChannelRoomPreview, { firstUse: true })));

    // 1. Animated exit + rapid reopen before exit finishes.
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    let finishExit!: () => void;
    const firstPanel = joinPanels()[0]!;
    Object.assign(firstPanel, {
      getAnimations: () => [{ finished: new Promise<void>(resolve => { finishExit = resolve; }) }],
    });
    const back1 = Array.from(document.getElementById("c3-room-join")!.getElementsByTagName("button"))[0]!;
    await act(() => dispatch("click", back1));
    expect(document.getElementById("c3-room-join")).toBeNull();
    expect(joinPanels()).toHaveLength(1);
    expect(joinPanels()[0].getAttribute("data-entry-state")).toBe("closing");

    // Reopen mid-exit: replaces exiting panel cleanly and ignores the stale exit resolution.
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    expect(joinPanels()).toHaveLength(1);
    expect(document.getElementById("c3-room-join")).not.toBeNull();
    expect(joinPanels()[0].getAttribute("data-entry-state")).toBe("open");
    await act(async () => { finishExit(); await Promise.resolve(); });
    expect(document.getElementById("c3-room-join")).not.toBeNull();

    // 2. Normal close finishes cleanly once its animations settle.
    const secondPanel = joinPanels()[0]!;
    let finishSecond!: () => void;
    Object.assign(secondPanel, {
      getAnimations: () => [{ finished: new Promise<void>(resolve => { finishSecond = resolve; }) }],
    });
    await act(() => dispatch("click", Array.from(document.getElementById("c3-room-join")!.getElementsByTagName("button"))[0]!));
    expect(joinPanels()).toHaveLength(1);
    expect(joinPanels()[0].getAttribute("data-entry-state")).toBe("closing");
    await act(async () => { finishSecond(); await Promise.resolve(); });
    expect(joinPanels()).toHaveLength(0);

    // 3. Reduced motion (--motion-control: 0ms) unmounts immediately with no closing phase.
    motionControl = "0ms";
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    await act(() => dispatch("click", Array.from(document.getElementById("c3-room-join")!.getElementsByTagName("button"))[0]!));
    expect(joinPanels()).toHaveLength(0);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
  }
});

test("returning overview with existing rooms but no lastRoom keeps welcome and Create room alongside Join a room", () => {
  phase = "left";
  setCopy({ lang: "zh" });
  const stale = JSON.stringify({ lastRoomByIdentity: { [JSON.stringify(["sample", "sample-ada"])]: "deleted-room" } });
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key === "piik:room-preferences:v1" ? stale : null } });

  vi.stubGlobal("location", new URL("https://room.test/?screens=0&layout=full"));
  const fullHtml = renderToStaticMarkup(createElement(ChannelRoomPreview));
  const zhWelcome = locales.zh.playful.welcome.map(entry => entry.text);
  expect(zhWelcome.some(line => fullHtml.includes(`<h2>${line}</h2>`))).toBe(true);
  expect(fullHtml).toContain(say("channel.previewPage.createRoom"));
  expect(fullHtml).toContain(say("channel.previewPage.joinRoom"));

  // Minimal mode with a stale lastRoom also retains its primary Start sharing CTA beside Join a room.
  vi.stubGlobal("location", new URL("https://room.test/?screens=0&layout=minimal"));
  const minimalHtml = renderToStaticMarkup(createElement(ChannelRoomPreview));
  expect(minimalHtml).toContain(say("host.start"));
  expect(minimalHtml).toContain(say("channel.previewPage.joinRoom"));
  setCopy({ lang: "en" });
});

test("collapsed minimal sidebar rail does not reserve an obsolete left-rail heading offset", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../src/client/pages/channel-living.css", import.meta.url), "utf8");
  expect(css).not.toContain('.c3-shell[data-minimal][data-sidebars="rail"]:not([data-room-list-open]) .c3-main-body { margin-block-start: var(--workspace-rail-heading-height); }');
  expect(css).not.toContain(':not([data-room-list-open], [data-overview]) .c3-main-body');
});
