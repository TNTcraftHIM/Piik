import { readFileSync } from "node:fs";
import { initSync } from "../../crates/browser/pkg/piik_browser.js";

// Page code runs the room rules, such as the forwarding budget, in the WASM module the room page loads.
initSync({ module: readFileSync(new URL("../../crates/browser/pkg/piik_browser_bg.wasm", import.meta.url)) });
