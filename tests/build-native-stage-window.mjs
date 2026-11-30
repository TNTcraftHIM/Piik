import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
  entryPoints: ["tests/native-stage-window.tsx"], bundle: true, jsx: "automatic",
  target: "es2022", format: "esm", define: { "import.meta.env": "{}" },
  loader: { ".svg": "dataurl", ".png": "dataurl" }, outfile: process.argv[2], metafile: true,
  // Only byte forwarding consumes these SDK functions. The stage uses an original page.
  plugins: [{ name: "standalone-stage", setup(builder) {
    builder.onResolve({ filter: /\/pkg\/piik_channel_browser$/ }, args => ({
      path: args.path, external: true, sideEffects: false,
    }));
  } }],
});
for (const output of Object.values(result.metafile.outputs)) {
  assert(!output.imports.some(entry => entry.external), "The fixture must run without external modules");
}
