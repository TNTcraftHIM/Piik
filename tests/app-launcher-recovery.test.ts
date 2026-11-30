import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { runInNewContext } from "node:vm";
import { createElement, Fragment, useState, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return { ...actual, useState: vi.fn(actual.useState) };
});
import { z } from "zod";
import { SiteStartControls, type LocalCertificate } from "../src/client/components/living/LauncherForm";
import { SiteManagement } from "../src/client/components/living/SiteManagement";
import { DiagnosticsButton } from "../src/client/components/living/Header";
import { exportDiagnostics } from "../src/client/lib/diagnostic-export";
import * as files from "../src/client/lib/download";
import { Btn } from "../src/client/components/living/primitives";
import { isQuickTunnelAddress, publicSiteOrigin, siteEntryError, siteEntryURL } from "../src/client/lib/site-address";
import { clientLaunchURL, type AppMode } from "../src/client/lib/app-launch";
import type { RoomLayout } from "../src/client/lib/room-preferences";
import { appUpdateSchema } from "../src/client/lib/use-app-update";
import { say } from "../src/client/ui/copy";

it("reloads the installed UI once after observed installation hands over, while failures and outages preserve the page", async () => {
  const updateSource = ts.createSourceFile("use-app-update.ts", readFileSync(
    new URL("../src/client/lib/use-app-update.ts", import.meta.url), "utf8",
  ), ts.ScriptTarget.Latest, true);
  const hook = updateSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "useAppUpdate")!;
  const code = ts.transpileModule(`${hook.getText(updateSource).replace(/^export /, "")}\nuseAppUpdate();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const state of ["idle", "unavailable", "failed"] as const) {
    const reload = vi.fn();
    const window = Object.assign(new EventTarget(), { location: { reload } });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ state: "installing", operationId: "original-install" }))
      .mockRejectedValueOnce(new Error("App is restarting"))
      .mockResolvedValue(Response.json(state === "failed" ? { state, operationId: "original-install" } : { state }));
    let cleanup: (() => void) | undefined;
    let timer: (() => void) | undefined;
    const views: unknown[] = [];
    let stateSlot = 0;
    runInNewContext(code, {
      appUpdateSchema, fetch, window, AbortController,
      useRef: (current: unknown) => ({ current }),
      useState: (initial: unknown) => [initial, stateSlot++ === 0 ? (view: unknown) => views.push(view) : () => {}],
      useEffect: (effect: () => () => void) => { cleanup = effect(); },
      setTimeout: (callback: () => void) => { timer = callback; return 1; },
      clearTimeout: () => { timer = undefined; },
    });
    await settle();
    expect(reload).not.toHaveBeenCalled();
    timer!(); await settle();
    expect(reload).not.toHaveBeenCalled();
    expect(views).toEqual([{ state: "installing", operationId: "original-install" }]);
    expect(timer).toBeDefined();
    timer!(); await settle();
    expect(reload).toHaveBeenCalledTimes(state === "failed" ? 0 : 1);
    fetch.mockResolvedValue(Response.json({ state: "idle" }));
    window.dispatchEvent(new Event("focus")); await settle();
    expect(reload).toHaveBeenCalledTimes(state === "failed" ? 0 : 1);
    cleanup!();
  }
});

// Run the page's actual state-read effect, including cleanup, without a DOM.
const source = ts.createSourceFile("AppLauncherPage.tsx", readFileSync(
  new URL("../src/client/pages/AppLauncherPage.tsx", import.meta.url), "utf8",
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations: string[] = [];
let effect: string | undefined;
let approvalEffect: string | undefined;
let startupRecoveryControl: string | undefined;
let diagnosticControl: string | undefined;
function collect(node: ts.Node): void {
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
    && node.arguments[1]?.getText(source).includes("approvalCurrent")) approvalEffect = node.arguments[0]!.getText(source);
  if (ts.isJsxExpression(node) && node.expression?.getText(source).startsWith("approvalCurrent && siteError?.startupEnabled"))
    startupRecoveryControl = node.expression.getText(source);
  if (ts.isJsxAttribute(node) && node.name.getText(source) === "diagnosticControl"
    && node.initializer && ts.isJsxExpression(node.initializer)) {
    diagnosticControl = node.initializer.expression!.getText(source);
  }
  if (ts.isVariableDeclaration(node) && /^(?:launcher.*|localCertificate)Schema$/.test(node.name.getText(source))) {
    declarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isFunctionDeclaration(node) && ["beginStateChange", "changeSite", "manageSite", "approveSite", "launchURL", "enterOwnedSite", "launch", "openForm", "startSite", "reopen", "askAddress"].includes(node.name?.text ?? "")) {
    declarations.push(node.getText(source));
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
    && node.arguments[1]?.getText(source) === "[reload]") {
    effect = node.arguments[0]!.getText(source);
  }
  ts.forEachChild(node, collect);
}
collect(source);
// Run the shared request function with the page's fetch.
declarations.push(readFileSync(new URL("../src/client/lib/launcher-request.ts", import.meta.url), "utf8").replace("export function", "function"));
if (!effect) throw new Error("Missing App launcher state-read owner");
if (!diagnosticControl) throw new Error("Missing App launcher diagnostic control");
const diagnosticExecutable = ts.transpileModule(`(${diagnosticControl})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const executable = ts.transpileModule(`${declarations.join("\n")}\n({cleanup: (${effect})(), changeSite, manageSite, approveSite, launch, reopen, openForm, askAddress});`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const saved = {
  sites: ["https://site.example"], startupSite: "",
  revision: "test", version: "development", sitePort: 8787, siteAddress: "http://127.0.0.1:8787",
  lan: { addresses: [{ address: "192.0.2.1", name: "LAN" }], selected: "192.0.2.1" },
};
const response = (state: typeof saved & { detail?: string; target?: string; localCertificate?: LocalCertificate; startupMode?: "local" | "link" | "external"; publicOrigin?: string;
  publication?: { mode: "local" | "link" | "external"; publicOrigin?: string; lanAddress?: string } } = saved) => ({ ok: true, status: 200, json: async () => state });

function mount(fetch: ReturnType<typeof vi.fn>, { mode, startup = false, publicOrigin, roomLayout }: {
  mode?: AppMode; startup?: boolean; publicOrigin?: string; roomLayout?: RoomLayout;
} = {}) {
  const initialMode: AppMode = mode ?? "link";
  const state: Record<string, unknown> = { Mode: initialMode };
  // Keep assertions about the rendered facts while the page owns one snapshot.
  for (const [name, field] of Object.entries({ ControlPort: "controlPort", Target: "target",
    LocalCertificate: "localCertificate", Sites: "sites", StartupSite: "startupSite",
    StartupMode: "startupMode", OwnedSites: "ownedSites", LocalSite: "localSite" })) {
    Object.defineProperty(state, name, { get: () => {
      const value = (state.ServerState as Record<string, unknown> | undefined)?.[field];
      return name === "StartupMode" ? value || undefined : value;
    } });
  }
  Object.defineProperty(state, "Build", { get: () => state.ServerState });
  Object.defineProperty(state, "Lan", { get: () => {
    const lan = (state.ServerState as typeof saved | undefined)?.lan;
    return lan && { ...lan, selected: state.LanAddress ?? lan.selected };
  } });
  Object.defineProperty(state, "Starting", { get: () => (state.Error as { kind?: string } | null)?.kind !== "load"
    && (state.Launching === true || (state.ServerState as { starting?: boolean } | undefined)?.starting === true) });
  const setters = Object.fromEntries([
    "Mode", "LanAddress", "ServerState", "Launching", "Error", "Loading", "PublicEntry", "PublicEntryError",
    "SiteBusy", "SiteError", "Reload", "PortDraft", "Panel",
  ].map(name => [`set${name}`, vi.fn((value: unknown) => {
    state[name] = typeof value === "function" ? value(state[name]) : value;
  })]));
  const window = Object.assign(new EventTarget(), { location: { replace: vi.fn(), search: startup ? "?start=1" : "" } });
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimer = 0;
  const actions = runInNewContext(executable, {
    ...setters, z, fetch, window, URLSearchParams, AbortController, AbortSignal,
    stateRead: { current: null }, pendingStateChanges: { current: 0 },
    windowNavigation: false, siteBusy: false, debugBusy: false, starting: false, sites: saved.sites, startupSite: saved.startupSite, openOnApproval: false,
    mode: initialMode, lang: "en", roomLayout, lan: saved.lan, sitePort: saved.sitePort,
    publicEntry: { existing: publicOrigin !== undefined, origin: publicOrigin ?? "" }, publicSiteOrigin,
    chineseOrEnglish: () => "en", clientLaunchURL, currentThemePreference: () => null, hasCopyPreference: () => false,
    controlPort: undefined, t: (key: string) => key,
    setTimeout: (callback: () => void, delay: number) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
  }) as { cleanup(): void; changeSite(site: string, setting?: "site" | "startup-site" | "website-permissions", starAfterApproval?: boolean, allowed?: boolean): Promise<boolean>; manageSite(site: string, setting: "site" | "startup-site" | "website-permissions", allowed?: boolean): Promise<void>; approveSite(site: string): Promise<void>; launch(event: { preventDefault(): void }): Promise<void>; reopen(): Promise<void>; openForm(state: object): void; askAddress(action: "check" | "replace"): Promise<void> };
  return { state, setters, ...actions, navigate: window.location.replace, focus: () => window.dispatchEvent(new Event("focus")),
    notifyApproval: (site: string, postMessage: ReturnType<typeof vi.fn>) => runInNewContext(`(${approvalEffect})()`, {
      approvalCurrent: (state.Sites as string[]).includes(site), requestedSite: site,
      siteBusy: state.SiteBusy, siteError: state.SiteError, window: { opener: { postMessage } },
    }),
    startupRecovery: (site: string) => runInNewContext(ts.transpileModule(`(${startupRecoveryControl})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText, { React: { createElement, Fragment: "div" }, Btn,
      approvalCurrent: (state.Sites as string[]).includes(site), requestedSite: site,
      siteBusy: state.SiteBusy, siteError: state.SiteError, changeSite: actions.changeSite, setSiteError: setters.setSiteError,
    }) as ReactElement<{ children: ReactElement<{ onClick(): void }>[] }>,
    retry: () => {
      const entry = [...timers].find(([, timer]) => timer.delay === 750);
      expect(entry).toBeDefined();
      const [id, { callback }] = entry!;
      timers.delete(id);
      callback();
    },
    /** The read that watches a published address, when one is waiting. */
    watchAddress: () => {
      const entry = [...timers].find(([, timer]) => timer.delay === 5_000);
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1].callback();
      return true;
    },
    expireRequest: () => {
      const entry = [...timers].find(([, timer]) => timer.delay > 750);
      expect(entry).toBeDefined();
      const [id, { callback }] = entry!;
      timers.delete(id);
      callback();
    },
  };
}

describe("App launcher state recovery", () => {
  it.each(["retry", "continue"])("keeps the committed HTTP grant and offers %s after startup persistence fails", async decision => {
    const site = "https://partial.example", postMessage = vi.fn();
    const calls: string[] = [];
    let approved = false, startup = false, startupRequests = 0;
    const server = createServer((request, reply) => {
      request.resume();
      request.on("end", () => {
        const url = request.url!;
        if (request.method === "POST") calls.push(url);
        if (url.endsWith("/site")) approved = true;
        const failed = url.endsWith("/startup-site") && ++startupRequests === 1;
        if (url.endsWith("/startup-site") && !failed) startup = true;
        reply.writeHead(failed ? 503 : 200, { "Content-Type": "application/json" });
        reply.end(JSON.stringify(failed ? { detail: "owned startup save failure" }
          : { ...saved, sites: approved ? [...saved.sites, site] : saved.sites, startupSite: startup ? site : "" }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const http = vi.fn((path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}${path}`, init));
    const page = mount(http);
    try {
      await vi.waitFor(() => expect(page.state.ServerState).toBeDefined());
      await expect(page.changeSite(site, "site", true)).resolves.toBe(false);
      expect(page.state.Sites).toContain(site);
      expect(page.state.StartupSite).toBe("");
      expect(page.state.SiteError).toMatchObject({ site, startupEnabled: true, message: "client.connect.startupSaveFailed" });
      page.notifyApproval(site, postMessage);
      expect(postMessage).not.toHaveBeenCalled();
      const controls = page.startupRecovery(site).props.children;
      expect(controls).toHaveLength(2);
      expect(renderToStaticMarkup(page.startupRecovery(site))).toContain(say("common.retry"));
      controls[decision === "retry" ? 0 : 1]!.props.onClick();
      await vi.waitFor(() => expect(page.state.SiteBusy).toBe(false));
      expect(page.state.SiteError).toBeUndefined();
      expect(page.state.StartupSite).toBe(decision === "retry" ? site : "");
      page.notifyApproval(site, postMessage);
      expect(postMessage).toHaveBeenCalledWith({ type: "piik-app-approved", site }, site);
      expect(calls).toEqual(["/api/client-launcher/site", "/api/client-launcher/startup-site",
        ...(decision === "retry" ? ["/api/client-launcher/startup-site"] : [])]);
    } finally {
      page.cleanup(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it("restores an owned external entry within the public launch choice", async () => {
    const fetch = vi.fn(async () => response({ ...saved, startupMode: "external", publicOrigin: "https://piik.example",
      publication: { mode: "external", publicOrigin: "https://piik.example" } }));
    const page = mount(fetch);
    try {
      await settle();
      expect(page.state.Mode).toBe("link");
      expect(page.state.PublicEntry).toEqual({ existing: true, origin: "https://piik.example" });
      expect(page.navigate).not.toHaveBeenCalled();
    } finally { page.cleanup(); }
  });

  it("uses the configured HTTPS origin without changing the local owner entry", async () => {
    const target = "http://127.0.0.1:8787/#piik-client=1";
    const fetch = vi.fn().mockResolvedValueOnce(response(saved))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ target: `${target}&launch=fresh-ticket` }) });
    const page = mount(fetch, { mode: "link", publicOrigin: "https://PIIK.example:443/" });
    try {
      await settle(); await page.launch({ preventDefault() {} });
      expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
        mode: "external", publicOrigin: "https://piik.example", port: 8787, language: "en",
      });
      expect(fetch.mock.calls[2]![0]).toBe("/api/client-launcher/owner-entry");
      expect(page.navigate).toHaveBeenCalledWith(expect.stringContaining("launch=fresh-ticket"));
    } finally { page.cleanup(); }
  });

  it("keeps an invalid public-address draft out of startup", async () => {
    const fetch = vi.fn(async () => response(saved));
    const page = mount(fetch, { mode: "link", publicOrigin: "https://piik.example/room#invite=key" });
    try {
      await settle(); await page.launch({ preventDefault() {} });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(page.state.PublicEntryError).toBe(true);
      expect(page.navigate).not.toHaveBeenCalled();
    } finally { page.cleanup(); }
  });

  it("replaces a failed launch response with the running App's state on return", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response(saved))
      .mockRejectedValueOnce(new Error("Startup response disconnected"));
    const page = mount(fetch);
    try {
      await settle();
      await page.launch({ preventDefault() {} });
      expect(page.state.Error).toEqual({ kind: "launch" });
      const localCertificate = { origin: "https://192.0.2.1:8791", sha256Fingerprint: "a".repeat(64) };
      fetch.mockResolvedValueOnce(response({ ...saved, target: "http://127.0.0.1:8791/", localCertificate }));
      page.focus(); await settle();
      expect(page.state).toMatchObject({ Target: "http://127.0.0.1:8791/", LocalCertificate: localCertificate, Starting: false, Error: null });
      expect(page.navigate).not.toHaveBeenCalled();
    } finally { page.cleanup(); }
  });
  it("opens the launch form from the App's record of how the site is published, and keeps none of its own", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem } });
    const lan = { addresses: [{ address: "192.0.2.1", name: "LAN" }, { address: "192.0.2.7", name: "Other" }], selected: "192.0.2.1" };
    try {
      // A first run has no record: the form is as it ships.
      const first = mount(vi.fn(async () => response(saved))); await settle();
      expect(first.state).toMatchObject({ Mode: "link", LanAddress: "192.0.2.1", PublicEntry: { existing: false, origin: "" } });
      first.cleanup();
      // With no startup preference at all, the record alone fills mode, address and LAN choice.
      const local = mount(vi.fn(async () => response({ ...saved, lan,
        publication: { mode: "local", lanAddress: "192.0.2.7", publicOrigin: "https://piik.example" } }))); await settle();
      expect(local.state).toMatchObject({ Mode: "local", LanAddress: "192.0.2.7" });
      // The address of another mode is offered again without being the choice.
      expect(local.state.PublicEntry).toEqual({ existing: false, origin: "https://piik.example" });
      local.cleanup();
      // A LAN address this device no longer has gives its place to one it has.
      const moved = mount(vi.fn(async () => response({ ...saved, publication: { mode: "local", lanAddress: "192.0.2.7" } }))); await settle();
      expect(moved.state).toMatchObject({ Mode: "local", LanAddress: "192.0.2.1" });
      moved.cleanup();
      expect(setItem).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it("starts again by asking the App, which builds the start from its own record, and returns to the form when that fails", async () => {
    const record = { ...saved, publication: { mode: "local" as const, lanAddress: "192.0.2.7" } };
    const target = "http://127.0.0.1:8787/#piik-client=1";
    const fetch = vi.fn().mockResolvedValueOnce(response(record))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ target: `${target}&launch=again` }) });
    // A draft left in the form, as after an edit that was cancelled.
    const page = mount(fetch, { mode: "link", publicOrigin: "https://draft.example" });
    try {
      await settle(); await page.reopen();
      expect(fetch.mock.calls[1]![0]).toBe("/api/client-launcher/reopen");
      expect(fetch.mock.calls[1]![1].body).toBe("{}");
      expect(page.navigate).toHaveBeenCalledWith(expect.stringContaining("launch=again"));
      expect(page.state.Panel).toBeUndefined();
    } finally { page.cleanup(); }

    // The saved local address is gone from this device: the App refuses, and the form opens with the reason.
    const refused = vi.fn().mockResolvedValueOnce(response(record))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ reason: "local-network", detail: "Select an available local network address" }) });
    const later = mount(refused);
    try {
      await settle(); await later.reopen();
      expect(later.state).toMatchObject({ Panel: "launch", Launching: false,
        Error: { kind: "launch", reason: "local-network" } });
      expect(later.navigate).not.toHaveBeenCalled();
      // Closing the form drops what was edited in it: it opens from the record again.
      later.setters.setMode("link"); later.setters.setPortDraft(9000);
      later.openForm({ ...record, lan: { ...saved.lan, addresses: [...saved.lan.addresses, { address: "192.0.2.7", name: "Other" }] } });
      expect(later.state).toMatchObject({ Mode: "local", LanAddress: "192.0.2.7", PortDraft: undefined });
    } finally { later.cleanup(); }
  });

  it.each([undefined, "minimal"] as const)("carries the saved layout (%s) only in the destination fragment and omits diagnostic flags", async roomLayout => {
    const target = "http://127.0.0.1:41234/#piik-client=1";
    const fetch = vi.fn(async () => response(saved));
    const page = mount(fetch, { mode: "local", roomLayout });
    vi.stubGlobal("window", { location: { href: "http://127.0.0.1:39722/client" } });
    try {
      await settle();
      fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target }) } as ReturnType<typeof response>);
      fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target: `${target}&launch=test-ticket` }) } as ReturnType<typeof response>);
      await page.launch({ preventDefault() {} });
      const [path, request] = fetch.mock.calls.at(-2)! as unknown as [string, { body: string }];
      expect(path).toBe("/api/client-launcher/launch");
      expect(JSON.parse(request.body)).toEqual({ mode: "local", port: saved.sitePort, language: "en", lanAddress: saved.lan.selected });
      const destination = new URL(page.navigate.mock.calls[0]![0] as string);
      expect(destination.origin).toBe(new URL(target).origin);
      expect(destination.searchParams.has("debug")).toBe(false);
      const fragment = new URLSearchParams(destination.hash.slice(1));
      expect(fragment.get("piik-client")).toBe("1");
      expect(fragment.get("piik-layout")).toBe(roomLayout ?? null);
    } finally {
      page.cleanup();
      vi.unstubAllGlobals();
    }
  });
  it("uses the shared diagnostic action on the launcher", () => {
    const control = runInNewContext(diagnosticExecutable, {
      React: { createElement, Fragment }, DiagnosticsButton,
    }) as ReactElement<{ launcher: boolean }>;
    expect(control.type).toBe(DiagnosticsButton);
    expect(control.props.launcher).toBe(true);
  });
  it("allows retrying the launcher ZIP download after a request fails", async () => {
    const blob = new Blob(["fixture ZIP"], { type: "application/zip" });
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, blob: async () => blob });
    const download = vi.spyOn(files, "downloadBlob").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    const outcome = vi.fn();
    try {
      await expect(exportDiagnostics(undefined, true, signal, outcome, vi.fn())).rejects.toThrow("app_export_failed");
      expect(download).not.toHaveBeenCalled();
      await exportDiagnostics(undefined, true, signal, outcome, vi.fn());
      expect(fetch).toHaveBeenLastCalledWith("/api/client-launcher/debug/export", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal,
      });
      expect(download).toHaveBeenCalledWith(blob, expect.stringMatching(/^piik-app-.*\.zip$/), { signal, outcome });
    } finally {
      download.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("uses the installed build identity without retaining a second presentation state", async () => {
    const revision = "a".repeat(40);
    const localCertificate = { origin: "https://192.0.2.1:8787", sha256Fingerprint: "A1".repeat(32) };
    const fetch = vi.fn(async () => response({ ...saved, version: "development", revision, localCertificate }));
    const page = mount(fetch);
    await settle();
    expect(page.state.Build).toMatchObject({ version: "development", revision });
    expect(page.state.LocalCertificate).toEqual(localCertificate);
    fetch.mockResolvedValueOnce(response(saved));
    page.focus(); await settle();
    expect(page.state.LocalCertificate).toBeUndefined();
    page.cleanup();
  });

  it("shows a failed Enter attempt and navigates after its retry succeeds", async () => {
    type Result = { ok: boolean; status: number; json(): Promise<unknown> };
    const fetch = vi.fn(async (): Promise<Result> => response());
    const page = mount(fetch);
    await settle();
    let finish!: (value: Result) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const event = { preventDefault() {} };
    const first = page.launch(event);
    expect(fetch).toHaveBeenCalledTimes(2); // Initial state and launch.
    finish({ ok: false, status: 503, json: async () => ({ detail: "Startup failed" }) });
    await first;
    expect(page.state).toMatchObject({ Starting: false, Error: { kind: "launch", detail: "Startup failed" } });
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target: "https://room.example/#piik-client=1",
      localCertificate: { origin: "https://192.0.2.1:8787", sha256Fingerprint: "A1".repeat(32) } }) });
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target: "https://room.example/#piik-client=1&launch=fresh" }) });
    await page.launch(event);
    expect(page.navigate).toHaveBeenCalledWith("https://room.example/#piik-client=1&launch=fresh&piik-lang=en&piik-theme=system");
    page.cleanup();
  });

  it("keeps mode choices and the submit action available after a failed room start", () => {
    const html = renderToStaticMarkup(createElement(SiteStartControls, {
      mode: "link",
      onModeChange() {},
      roomError: createElement("p", { role: "alert" }, "Connection timed out"),
    }));
    expect(html).toContain("Connection timed out");
    expect(html).toContain('role="radiogroup"');
    expect(html).not.toContain('type="password"');
    expect(html).toMatch(/type="submit"[^>]*aria-label="(?:Retry|重试)"/);
  });

  it("reopens a healthy room without offering another mode or password", () => {
    const html = renderToStaticMarkup(createElement(SiteStartControls, {
      mode: "local", target: "http://127.0.0.1:8787/#piik-client=1",
      onModeChange() {},
    }));
    expect(html).toContain('href="http://127.0.0.1:8787/#piik-client=1"');
    expect(html).not.toContain('role="radiogroup"');
    expect(html).not.toContain('type="password"');
  });

  it("renders the complete App entry for the existing room before any click", () => {
    const html = renderToStaticMarkup(createElement(SiteStartControls, {
      mode: "local",
      target: "http://127.0.0.1:8787/#piik-client=1",
      entryURL: target => clientLaunchURL(target, { lang: "en", theme: "light", explicit: ["theme"] }, 39729),
      onModeChange() {},
    }));
    const entries = [...html.matchAll(/href="([^"]+)"/g)]
      .map(match => new URL(match[1]!.replaceAll("&amp;", "&")));
    expect(entries).toHaveLength(1);
    for (const entry of entries) {
      expect(entry.searchParams.get("piik-client-port")).toBe("39729");
      expect(entry.searchParams.get("piik-preferences")).toBe("theme");
      const fragment = new URLSearchParams(entry.hash.slice(1));
      expect(fragment.get("piik-client")).toBe("1");
      expect(fragment.get("piik-lang")).toBe("en");
      expect(fragment.get("piik-theme")).toBe("light");
    }
    expect(entries.map(entry => entry.origin)).toEqual(["http://127.0.0.1:8787"]);
  });

  it("selects only an HTTP(S) origin for explicit approval, including pasted full URLs", () => {
    const invitation = siteEntryURL("https://friendly-site.trycloudflare.com/r/1234#invite");
    expect(isQuickTunnelAddress(invitation)).toBe(true);
    expect(siteEntryError("site_unavailable", invitation)).toBe("client.bookmarks.temporaryUnavailable");
    for (const stable of ["piik.example", "trycloudflare.com", "nested.site.trycloudflare.com", "site.trycloudflare.com.example", "site.trycloudflare.com:8443"]) {
      expect(isQuickTunnelAddress(siteEntryURL(stable))).toBe(false);
    }
    expect(siteEntryURL(" PIIK.example:443 ")?.origin).toBe("https://piik.example");
    expect(siteEntryURL("https://piik.example/r/1234?lang=en#v=private-invitation")?.origin).toBe("https://piik.example");
    expect(siteEntryURL("https://example.com/my room?q=hello world")?.origin).toBe("https://example.com");
    expect(siteEntryURL("http://127.0.0.1:8787/")?.origin).toBe("http://127.0.0.1:8787");
    expect(siteEntryURL(" HTTPS://piik.example/r/1234?lang=en#v=private-invitation ")?.href)
      .toBe("https://piik.example/r/1234?lang=en#v=private-invitation");
    expect(siteEntryURL(" PIIK.example:443 ")?.href).toBe("https://piik.example/");
    for (const invalid of ["", "https://user:password@piik.example", "javascript:alert(1)", "mailto:person@example.com", "file:///local", "https://", "not a site"]) {
      expect(siteEntryURL(invalid)).toBeNull();
    }
  });

  it("saves exact-origin approval separately from navigation and preserves failures", async () => {
    const fetch = vi.fn(async () => response());
    const page = mount(fetch);
    await settle();
    fetch.mockResolvedValueOnce({ ...response(), ok: false, status: 503 });
    await page.approveSite("https://next.example");
    expect(page.navigate).not.toHaveBeenCalled();
    expect(page.state.SiteError).toMatchObject({ message: "client.connect.saveFailed" });
    fetch.mockResolvedValueOnce(response({ ...saved, sites: [...saved.sites, "https://next.example"] }));
    await page.approveSite("https://next.example");
    expect(page.navigate).not.toHaveBeenCalled();
    expect(fetch.mock.calls[1]).toEqual(["/api/client-launcher/site", expect.objectContaining({
      body: JSON.stringify({ site: "https://next.example", allowed: true }),
    })]);
    page.cleanup();
  });

  it.each([true, false])("keeps approval pending until the optional startup preference settles (saved: %s)", async (savedStartup) => {
    const nextSite = "https://next.example";
    let finishStartup!: (value: ReturnType<typeof response>) => void;
    const fetch = vi.fn(async () => response());
    const page = mount(fetch);
    await settle();
    fetch.mockResolvedValueOnce(response({ ...saved, sites: [...saved.sites, nextSite] }))
      .mockImplementationOnce(() => new Promise(resolve => { finishStartup = resolve; }));
    const approval = page.changeSite(nextSite, "site", true);
    await settle();
    expect(page.state).toMatchObject({ Sites: [...saved.sites, nextSite], StartupSite: "", SiteBusy: true });
    expect(fetch.mock.calls[2]).toEqual(["/api/client-launcher/startup-site", expect.objectContaining({
      body: JSON.stringify({ site: nextSite }),
    })]);
    finishStartup({ ...response({ ...saved, sites: [...saved.sites, nextSite], startupSite: savedStartup ? nextSite : "" }),
      ok: savedStartup, status: savedStartup ? 200 : 503 });
    await approval;
    expect(page.state).toMatchObject({ Sites: [...saved.sites, nextSite], SiteBusy: false,
      StartupSite: savedStartup ? nextSite : "", SiteError: savedStartup ? undefined : { site: nextSite, startupEnabled: true, message: "client.connect.startupSaveFailed" } });
    page.cleanup();
  });

  it("restores saved choices after a failed first read, then preserves unsaved edits on focus", async () => {
    const fetch = vi.fn(async () => response()).mockRejectedValueOnce(new Error("unavailable"));
    const page = mount(fetch);
    await settle();
    expect(page.state.Error).toEqual({ kind: "load" });
    page.focus();
    await settle();
    expect(page.state).toMatchObject({
      Error: null, Loading: false, Sites: saved.sites, Lan: saved.lan,
    });
    Object.assign(page.state, { Mode: "local", LanAddress: "192.0.2.2" });
    page.focus();
    await settle();
    expect(page.state).toMatchObject({ Mode: "local", Lan: { selected: "192.0.2.2" } });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(page.state.Build).toMatchObject({ version: saved.version, revision: saved.revision });
    page.cleanup();
  });

  it("preserves launch errors on successful reads and accepts the App's current failure detail", async () => {
    const fetch = vi.fn(async () => response());
    const page = mount(fetch);
    await settle();
    page.state.Error = { kind: "launch", detail: "launch request failed" };
    page.focus();
    await settle();
    expect(page.state.Error).toEqual({ kind: "launch", detail: "launch request failed" });
    fetch.mockResolvedValueOnce(response({ ...saved, detail: "App runtime failed" }));
    page.focus();
    await settle();
    expect(page.state.Error).toEqual({ kind: "launch", detail: "App runtime failed" });
    page.cleanup();
  });

  it("ignores an in-flight response and future focus after retirement", async () => {
    let complete!: (value: ReturnType<typeof response>) => void;
    const fetch = vi.fn((_url: string, _options?: { signal?: AbortSignal }) => new Promise<ReturnType<typeof response>>(resolve => { complete = resolve; }));
    const page = mount(fetch);
    const signal = fetch.mock.calls[0]?.[1]?.signal;
    page.cleanup();
    expect(signal?.aborted).toBe(true);
    complete(response());
    await settle();
    page.focus();
    expect(fetch).toHaveBeenCalledOnce();
    expect(page.state).toEqual({ Mode: "link" });
    for (const setter of Object.values(page.setters)) expect(setter).not.toHaveBeenCalled();
  });

  it.each(["site", "startup-site", "launch"] as const)("retires stale reads as soon as a %s command starts", async (operation) => {
    for (const failedRead of [false, true]) {
      let obsoleteSignal: AbortSignal | undefined;
      let resolveRead!: (value: ReturnType<typeof response>) => void;
      let rejectRead!: (error: Error) => void;
      const fetch = vi.fn(async (_url: string, options?: { method?: string; signal?: AbortSignal }) => options?.method === "POST"
        ? { ok: true, status: 200, json: async () => ({ sites: [], startupSite: "", target: "https://room.example" }) }
        : response());
      const page = mount(fetch);
      await settle();
      fetch.mockImplementationOnce((_url, options) => new Promise((resolve, reject) => {
        obsoleteSignal = options?.signal;
        resolveRead = resolve;
        rejectRead = reject;
      }));
      page.focus();
      if (operation === "site") await page.changeSite(saved.sites[0]!, "site", false, false);
      if (operation === "startup-site") await page.changeSite(saved.sites[0]!, "startup-site");
      if (operation === "launch") await page.launch({ preventDefault() {} });
      expect(obsoleteSignal?.aborted).toBe(true);
      page.state.LanAddress = "192.0.2.2";
      fetch.mockResolvedValueOnce(response({ ...saved, sites: [], startupSite: "https://site.example" }));
      // Focus can start a current read while the old promise is still pending.
      page.focus();
      await settle();
      expect(page.state).toMatchObject({ Sites: [], StartupSite: "https://site.example", Lan: { selected: "192.0.2.2" } });
      const committed = { ...page.state };
      if (failedRead) rejectRead(new Error("old read failed"));
      else resolveRead(response());
      await settle();
      expect(page.state).toEqual(committed);
      page.cleanup();
    }
  });

  it("waits for all overlapping commands before reading again", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const fetch = vi.fn((_url: string, options?: { method?: string }) => options?.method === "POST"
      ? new Promise(resolve => pending.push(resolve)) : Promise.resolve(response()));
    const page = mount(fetch);
    await settle();
    const approve = page.changeSite(saved.sites[0]!, "site", false, false);
    const startup = page.changeSite(saved.sites[0]!, "startup-site");
    page.focus();
    expect(fetch).toHaveBeenCalledTimes(3);
    pending[0]!({ ok: true, status: 200, json: async () => ({ sites: [], startupSite: "" }) });
    await approve;
    page.retry();
    expect(fetch).toHaveBeenCalledTimes(3);
    pending[1]!({ ok: true, status: 200, json: async () => ({ sites: [], startupSite: "" }) });
    await startup;
    page.retry();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(4);
    page.cleanup();
  });

  it("asks about a temporary address as the App takes a request, and fails when the App refuses", async () => {
    const origin = "https://weekend-couch-sample.trycloudflare.com";
    const running = { ...saved, target: "http://127.0.0.1:8787/", invitation: { state: "published", origin, reachable: true } };
    let taken = false;
    const fetch = vi.fn(async (_url: string, options?: { method?: string }) => options?.method !== "POST" ? response(running)
      : { ok: taken, status: taken ? 200 : 403, json: async () => ({ asked: true }) });
    const page = mount(fetch);
    await settle();
    // Refused: the request fails for the control that made it, and the state is read again.
    await expect(page.askAddress("check")).rejects.toThrow("address_request_refused");
    expect(fetch).toHaveBeenLastCalledWith("/api/client-launcher/address/check", expect.objectContaining({
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }));
    expect(page.setters.setReload).toHaveBeenCalledTimes(1);
    taken = true;
    await expect(page.askAddress("replace")).resolves.toBeUndefined();
    expect(fetch).toHaveBeenLastCalledWith("/api/client-launcher/address/replace", expect.objectContaining({
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }));
    expect(page.setters.setReload).toHaveBeenCalledTimes(2);
    page.cleanup();
  });

  it("keeps reading a published address, and takes such a read only when the address is another", async () => {
    const origin = "https://weekend-couch-sample.trycloudflare.com";
    const running = { ...saved, target: "http://127.0.0.1:8787/" };
    let invitation: object = { state: "published", origin, reachable: true };
    const fetch = vi.fn(async () => response({ ...running, invitation } as typeof saved));
    const page = mount(fetch);
    await settle();
    expect(page.setters.setServerState).toHaveBeenCalledTimes(1);
    // What the person was told meanwhile stays: the same address is no news.
    page.state.Error = { kind: "launch" };
    expect(page.watchAddress()).toBe(true);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(page.setters.setServerState).toHaveBeenCalledTimes(1);
    expect(page.state.Error).toEqual({ kind: "launch" });
    // A read the person asked for is taken whole.
    page.focus();
    await settle();
    expect(page.setters.setServerState).toHaveBeenCalledTimes(2);
    // Another launcher can lose an address and acquire a new one while this one stays focused.
    invitation = { state: "unavailable", reason: "tunnel-exited", status: 3 };
    expect(page.watchAddress()).toBe(true);
    await settle();
    expect(page.setters.setServerState).toHaveBeenCalledTimes(3);
    expect((page.state.ServerState as { invitation: object }).invitation).toEqual(invitation);
    invitation = { state: "published", origin: "https://replacement.example", reachable: true };
    expect(page.watchAddress()).toBe(true);
    await settle();
    expect((page.state.ServerState as { invitation: object }).invitation).toEqual(invitation);
    page.cleanup();
  });
});

it("releases the approval page when saving a site never responds", async () => {
    const fetch = vi.fn(async (_url: string, options?: { method?: string; signal?: AbortSignal }) => {
      if (options?.method === "POST") return await new Promise<never>((_, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
      });
      return response();
    });
    const page = mount(fetch);
    await settle();
    const approval = page.approveSite("https://next.example");
    await settle();
    expect(page.state.SiteBusy).toBe(true);
    page.expireRequest();
    await approval;
    expect(page.state).toMatchObject({ SiteBusy: false, SiteError: { site: "https://next.example", message: "client.connect.saveFailed" } });
    expect(page.navigate).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(response({ ...saved, sites: [...saved.sites, "https://next.example"] }));
    await page.approveSite("https://next.example");
    expect(page.navigate).not.toHaveBeenCalled();
    expect(page.state.SiteBusy).toBe(false);
    page.cleanup();
  });

it("keeps committed approval when the startup preference body stalls", async () => {
    const nextSite = "https://next.example";
    const approved = { ...saved, sites: [...saved.sites, nextSite] };
    const fetch = vi.fn(async (url: string, options?: { method?: string; signal?: AbortSignal }) => {
      if (url.endsWith("/startup-site")) return { ...response(), json: () => new Promise<never>((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("body aborted")), { once: true });
      }) };
      return response(options?.method === "POST" ? approved : saved);
    });
    const page = mount(fetch);
    await settle();
    const approval = page.changeSite(nextSite, "site", true);
    await settle();
    expect(page.state).toMatchObject({ Sites: approved.sites, StartupSite: "", SiteBusy: true });
    page.expireRequest();
    await expect(approval).resolves.toBe(false);
    expect(page.state).toMatchObject({ Sites: approved.sites, StartupSite: "", SiteBusy: false, SiteError: { site: "https://next.example", startupEnabled: true, message: "client.connect.startupSaveFailed" } });
    page.cleanup();
  });

it("enters the fresh App-owned startup result once with its port", async () => {
  vi.stubGlobal("window", { location: { href: "http://127.0.0.1:39731/client?start=1" } });
  const fetch = vi.fn().mockResolvedValueOnce(response({ ...saved, starting: true } as typeof saved));
  const page = mount(fetch, { startup: true });
  try {
    await settle();
    expect(page.navigate).not.toHaveBeenCalled();
    const fresh = "http://127.0.0.1:45678/#piik-client=1";
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...saved, target: fresh, controlPort: 39732 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ target: `${fresh}&launch=fresh` }) })
      .mockResolvedValue(response(saved));
    page.retry();
    await settle();
    const destination = new URL(page.navigate.mock.calls[0]![0]);
    expect(destination.origin).toBe("http://127.0.0.1:45678");
    expect(destination.searchParams.has("debug")).toBe(false);
    expect(destination.searchParams.get("piik-client-port")).toBe("39732");
    page.focus();
    await settle();
    expect(page.navigate).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.filter(call => call[1]?.method).map(call => call[0])).toEqual(["/api/client-launcher/owner-entry"]);
  } finally {
    page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("leaves a failed owned startup available for manual retry", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response({ ...saved, detail: "tunnel failed" }));
  const page = mount(fetch, { startup: true });
  try {
    await settle();
    expect(page.state.Starting).toBe(false);
    expect(page.state.Error).toMatchObject({ kind: "launch" });
    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ target: "http://127.0.0.1:45678/" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ target: "http://127.0.0.1:45678/#launch=fresh" }) });
    await page.launch({ preventDefault() {} });
    expect(page.navigate).toHaveBeenCalledTimes(1);
  } finally { page.cleanup(); }
});

it("clears an owned startup from the existing settings operation", async () => {
  const fetch = vi.fn().mockResolvedValueOnce({
    ok: true, status: 200, json: async () => ({ ...saved, startupMode: "link", ownedSites: ["https://current.example"] }),
  });
  const page = mount(fetch);
  try {
    await settle();
    expect(page.state.StartupMode).toBe("link");
    fetch.mockResolvedValueOnce(response(saved));
    expect(await page.changeSite("", "startup-site")).toBe(true);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ site: "" });
    expect(page.state.StartupMode).toBeUndefined();
    expect(page.navigate).not.toHaveBeenCalled();
  } finally { page.cleanup(); }
});

it("replaces automatic local access from mutation snapshots, including its retirement", async () => {
  const localSite = "http://127.0.0.1:8787";
  const fetch = vi.fn().mockResolvedValueOnce(response(saved));
  const page = mount(fetch);
  try {
    await settle();
    fetch.mockResolvedValueOnce(Response.json({ ...saved, localSite, startupMode: "link", ownedSites: [localSite] }));
    expect(await page.changeSite(localSite, "startup-site")).toBe(true);
    expect(page.state.LocalSite).toBe(localSite);
    expect(page.state.Sites).toEqual(saved.sites);
    fetch.mockResolvedValueOnce(Response.json(saved));
    expect(await page.changeSite("", "startup-site")).toBe(true);
    expect(page.state.LocalSite).toBeUndefined();
  } finally { page.cleanup(); }
});

it("lists automatic local access independently from persistent approvals and public invitations", () => {
  const localSite = "http://127.0.0.1:8787";
  const invitation = "https://public.example";
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [{ id: "public", name: "Public", origin: invitation }], sites: saved.sites,
    startupSite: "", ownedSites: [localSite, invitation], localSite, busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, async onStartup() {}, onOpen() {},
  }));
  expect(html).toContain(localSite);
  expect(html).toContain(say("client.sites.automatic"));
  const publicRow = html.slice(html.indexOf('<strong>Public</strong>'), html.indexOf('</li>'));
  expect(publicRow).not.toContain(say("client.sites.automatic"));
  expect(publicRow).not.toContain(say("client.sites.allowed"));
});


it.each(["local", "link"] as const)("names the owned startup site and saved %s mode", mode => {
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [], sites: saved.sites, startupSite: "", ownedStartup: mode, ownedSites: [], busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, async onStartup() {}, onOpen() {},
  }));
  expect(html).toMatch(/my site|我的站点/);
  expect(html).toMatch(mode === "local" ? /Local network|局域网使用/ : /Public address|公网地址/);
  expect(html).toMatch(/type="checkbox"[^>]*checked/);
});

it("surfaces manager save failures and revokes only the selected origin", async () => {
  const fetch = vi.fn(async () => response());
  const page = mount(fetch);
  try {
    await settle();
    fetch.mockResolvedValueOnce({ ...response(), ok: false, status: 503 });
    await expect(page.manageSite("https://next.example", "site")).rejects.toThrow();
    expect(page.state.SiteError).toMatchObject({ message: "client.connect.saveFailed" });
    fetch.mockResolvedValueOnce(response({ ...saved, sites: [] }));
    await page.manageSite(saved.sites[0]!, "site", false);
    expect(fetch).toHaveBeenLastCalledWith("/api/client-launcher/site", expect.objectContaining({
      body: JSON.stringify({ site: saved.sites[0], allowed: false }),
    }));
    expect(page.navigate).not.toHaveBeenCalled();
  } finally { page.cleanup(); }
});


it("keeps an asynchronous site A failure with A while other details and the list stay clean", async () => {
  const siteA = "https://a.example", siteB = "https://b.example";
  const fetcher = vi.fn(async () => response());
  const page = mount(fetcher);
  let rejectOperation!: (error: Error) => void;
  try {
    await settle();
    fetcher.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOperation = reject; }));
    const operation = page.changeSite(siteA);
    const renderSelected = (site?: string) => {
      vi.mocked(useState).mockReturnValueOnce([site ? { origin: site, draft: { name: site, origin: site } } : undefined, vi.fn()]);
      return renderToStaticMarkup(createElement(SiteManagement, {
        bookmarks: [], sites: [siteA, siteB], startupSite: "", ownedSites: [], busy: false,
        accessError: page.state.SiteError as { site: string | null; message: string } | undefined,
        async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, async onStartup() {}, onOpen() {},
      }));
    };
    expect(renderSelected(siteB)).not.toContain("client.connect.saveFailed");
    rejectOperation(new Error("App unavailable"));
    expect(await operation).toBe(false);
    expect(page.state.SiteError).toEqual({ site: siteA, message: "client.connect.saveFailed" });
    expect(renderSelected(siteB)).not.toContain("client.connect.saveFailed");
    expect(renderSelected()).not.toContain("client.connect.saveFailed");
    expect(renderSelected(siteA)).toContain("client.connect.saveFailed");
  } finally { page.cleanup(); vi.mocked(useState).mockClear(); }
});


it("resets only the selected website's saved grants and retains launcher capabilities", async () => {
  const fetcher = vi.fn(async () => Response.json({
    ...saved, websitePermissionReset: true, windowNavigation: true,
  }));
  const page = mount(fetcher);
  const site = saved.sites[0]!;
  try {
    await settle();
    expect(page.state.ServerState).toMatchObject({ websitePermissionReset: true, windowNavigation: true });
    // Mutation replies contain the shared registry snapshot, not runtime capabilities.
    fetcher.mockResolvedValueOnce(Response.json(saved));
    await page.manageSite(site, "website-permissions");
    expect(fetcher).toHaveBeenLastCalledWith("/api/client-launcher/website-permissions", expect.objectContaining({
      body: JSON.stringify({ site }),
    }));
    expect(page.state.ServerState).toMatchObject({ websitePermissionReset: true, windowNavigation: true });
    expect(page.state.Sites).toEqual(saved.sites);
    expect(page.state.StartupSite).toBe("");
    expect(page.navigate).not.toHaveBeenCalled();

    fetcher.mockRejectedValueOnce(new Error("Reset failed"));
    await expect(page.manageSite(site, "website-permissions")).rejects.toThrow();
    expect(page.state.SiteError).toEqual({ site, message: "client.connect.saveFailed" });
    expect(page.state.ServerState).toMatchObject({ websitePermissionReset: true, windowNavigation: true });
  } finally { page.cleanup(); }
});

it("offers website reset independently of App approval only when the Native capability exists", () => {
  const site = "https://website.example";
  const props = {
    bookmarks: [{ id: "one", origin: site, name: "Website" }], sites: [], startupSite: "", ownedSites: [], busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, async onStartup() {}, onOpen() {},
  };
  const render = (reset?: (origin: string) => Promise<void>) => {
    vi.mocked(useState).mockReturnValueOnce([{ origin: site, draft: { origin: site, name: "Website" } }, vi.fn()]);
    return renderToStaticMarkup(createElement(SiteManagement, { ...props, onResetWebsitePermissions: reset }));
  };
  const resetLabel = /Reset website permissions|\u91cd\u7f6e\u7f51\u9875\u6743\u9650/;
  expect(render()).not.toMatch(resetLabel);
  expect(render(async () => {})).toMatch(resetLabel);
});

it("retries disabling startup for the selected site and keeps a list action with the list", async () => {
  const local = "http://127.0.0.1:8787";
  const fetcher = vi.fn(async () => response({ ...saved, sites: [local],
    startupSite: "https://public.example", startupMode: "link" }));
  const page = mount(fetcher);
  try {
    await settle();
    fetcher.mockRejectedValueOnce(new Error("Save failed"));
    expect(await page.changeSite(local, "startup-site", false, false)).toBe(false);
    expect(page.state.SiteError).toMatchObject({ site: local });
    page.startupRecovery(local).props.children[0]!.props.onClick();
    await vi.waitFor(() => expect(page.state.SiteBusy).toBe(false));
    expect(fetcher).toHaveBeenLastCalledWith("/api/client-launcher/startup-site",
      expect.objectContaining({ body: JSON.stringify({ site: "" }) }));
    fetcher.mockRejectedValueOnce(new Error("Save failed"));
    await expect(page.manageSite("", "startup-site", false)).rejects.toThrow();
    expect(page.state.SiteError).toMatchObject({ site: null });
  } finally { page.cleanup(); }
});

it("keeps the owned startup control available from a bookmarked invitation with no device grant", () => {
  const origin = "https://public.example";
  vi.mocked(useState).mockReturnValueOnce([{ origin, draft: { origin, name: "Public" } }, vi.fn()]);
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [{ id: "public", name: "Public", origin }], sites: [], startupSite: origin,
    ownedStartup: "link", ownedSites: ["http://127.0.0.1:8787", origin], busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, async onStartup() {}, onOpen() {},
  }));
  expect(html).toContain(say("client.sites.notAllowed"));
  expect(html).toMatch(/type="checkbox"[^>]*checked/);
});
