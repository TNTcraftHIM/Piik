import { readFileSync } from "node:fs";
import { initSync } from "../../crates/browser/pkg/piik_browser.js";

// Page code reads the Core's numbers, such as the read window, from the WASM module the room page loads.
initSync({ module: readFileSync(new URL("../../crates/browser/pkg/piik_browser_bg.wasm", import.meta.url)) });
