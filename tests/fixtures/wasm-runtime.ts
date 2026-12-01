import { readFileSync } from "node:fs";
import { initSync } from "../../prototype/channel-browser/pkg/piik_channel_browser.js";

// Page code reads the Core's numbers, such as the read window, from the WASM module the room page loads.
initSync({ module: readFileSync(new URL("../../prototype/channel-browser/pkg/piik_channel_browser_bg.wasm", import.meta.url)) });
