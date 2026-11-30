import { expect, it, vi } from "vitest";
import { launcherPost } from "../src/client/lib/launcher-request.ts";

it("asks the App as the App takes a request: a POST of JSON, with a body even when there is nothing to say", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  try {
    const { signal } = new AbortController();
    await launcherPost("address/check");
    await launcherPost("launch", { mode: "link" }, signal);
    expect(fetch.mock.calls).toEqual([
      ["/api/client-launcher/address/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      ["/api/client-launcher/launch", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"mode":"link"}', signal }],
    ]);
  } finally { vi.unstubAllGlobals(); }
});
