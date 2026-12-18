import { fileURLToPath } from "node:url";
import { productVersionDefine } from "./scripts/release-version.mjs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: productVersionDefine(process.env.PIIK_BUILD_VERSION),
  plugins: [{
    name: "preload-test-locales",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "./preload" && importer?.replaceAll("\\", "/").endsWith("/src/client/locales/loader.ts")) {
        return fileURLToPath(new URL("./src/client/locales/preload-all.ts", import.meta.url));
      }
    },
  }],
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
