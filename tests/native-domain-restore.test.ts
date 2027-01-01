import { afterEach, expect, test, vi } from "vitest";
import { NativeDomainHosting, NativeRoomHosting } from "../src/client/channel/hosting-api";

const hosting = new NativeDomainHosting({});
afterEach(() => vi.unstubAllGlobals());

test.each([
  ["explicit rejection", Response.json({ error: "forbidden" }, { status: 403 }), "forbidden"],
  ["a different channel on a relay", Response.json({ error: "domain_restore_local_required" }, { status: 409 }), "domain_restore_local_required"],
  ["service rejected before handoff", Response.json({ error: "domain_restore_unavailable" }, { status: 409 }), "domain_restore_unavailable"],
  ["scratch storage unavailable", Response.json({ error: "restore_scratch_limit" }, { status: 507 }), "domain_storage_full"],
  ["committed with hosting failure", Response.json({ error: "domain_restored_connection_failed" }, { status: 409 }), "domain_restored_connection_failed"],
  ["service lost the result", Response.json({ error: "domain_restore_unavailable" }, { status: 503 }), "domain_restore_unconfirmed"],
  ["upstream failure", new Response("bad gateway", { status: 502 }), "domain_restore_unconfirmed"],
  ["truncated success", new Response('{"domainId":'), "domain_restore_unconfirmed"],
  ["success without the site ID", Response.json({}), "domain_restore_unconfirmed"],
] as const)("classifies a site restore reply indicating %s", async (_outcome, reply, expected) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply));
  await expect(hosting.restore(new Blob())).rejects.toThrow(expected);
});

test.each(["channel", "room"] as const)("a %s snapshot rejects empty or substituted responses before saving", async kind => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const room = new NativeRoomHosting("/channel/rooms", {});
  const read = () => kind === "room" ? room.snapshot("fixture") : hosting.snapshot();
  for (const response of [
    new Response(null, { status: 204 }),
    new Response(null, { status: 200 }),
    new Response(new Blob([], { type: "application/zip" })),
    new Response("<html>Sign in</html>", { headers: { "Content-Type": "application/zip" } }),
    Response.json({ error: "unavailable" }),
    new Response("PK\x03\x04partial", { status: 206 }),
  ]) {
    fetch.mockResolvedValueOnce(response);
    await expect.soft(read()).rejects.toThrow("backup_failed");
  }
  fetch.mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
  await expect(read()).rejects.toThrow("forbidden");
  const zip = await import("@zip.js/zip.js/lib/zip-core-native.js");
  const writer = new zip.ZipWriter(new zip.BlobWriter(), { useWebWorkers: false });
  await writer.add("manifest.json", new zip.TextReader("{}"));
  const bytes = await writer.close();
  fetch.mockResolvedValueOnce(new Response(bytes));
  expect(new Uint8Array(await (await read()).arrayBuffer())).toEqual(new Uint8Array(await bytes.arrayBuffer()));
});
