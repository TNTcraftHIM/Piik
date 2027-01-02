import { readFile } from "node:fs/promises";
import { vi } from "vitest";
import { initializeRuntime } from "../../crates/browser/src/runtime";

// Start the same participant runtime the page uses. The writer stays cold.
const bytes = await readFile(new URL("../../crates/browser/pkg/piik_browser_bg.wasm", import.meta.url));
const download = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
  new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/wasm" } }),
);
try { await initializeRuntime(); }
finally { download.mockRestore(); }
