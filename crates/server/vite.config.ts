import { defineConfig, mergeConfig } from "vite";
import base from "../../vite.config.ts";

export default mergeConfig(base, defineConfig({
  cacheDir: process.env.PIIK_CHANNEL_VITE_CACHE_DIR,
  server: {
    host: "127.0.0.1", port: Number(process.env.PIIK_CHANNEL_UI_PORT ?? 8790), strictPort: true,
    proxy: { "^/channel(?:/|$)": { target: `http://127.0.0.1:${process.env.PIIK_PORT ?? 8787}`, ws: true } },
  },
}));
