import { defineConfig, mergeConfig } from "vitest/config";
import defaults from "../../vitest.config.ts";

const guard = 'if (detected === "unknown" && this.timeline !== "media") throw new Error("watch_source_inspection_unavailable");';

export default defineConfig(({ mode }) => {
  const config = mergeConfig(defaults, {
    plugins: mode === "candidate" ? [{
      name: "r018-remove-creator-guard",
      enforce: "pre" as const,
      transform(code: string, id: string) {
        if (!id.endsWith("/src/client/channel/watch-media.ts")) return;
        if (code.split(guard).length !== 2) throw new Error("Expected one creator guard on 602404631");
        return code.replace(guard, "");
      },
    }] : [],
  });
  config.test!.include = ["lab/r018/windows.spec.ts"];
  config.test!.reporters = ["verbose"];
  config.test!.silent = false;
  return config;
});
