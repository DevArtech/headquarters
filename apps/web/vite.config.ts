import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { keepPagesOnBrokenCode } from "./keep-pages-on-broken-code";

const HQ = process.env.HQ_ORIGIN ?? "http://127.0.0.1:4800";

export default defineConfig({
  plugins: [keepPagesOnBrokenCode(), react()],
  server: {
    // other devices reach this through HQ's port (apps/hq/src/api.ts), which proxies to it here
    host: "127.0.0.1",
    proxy: {
      "/api": HQ,
      // sign-in: HQ sets its HttpOnly cookie on this origin (cookies ignore the port, so it covers :4800 too)
      "/login": HQ,
      "/ws": { target: HQ.replace("http", "ws"), ws: true },
      // the PWA's PNG icons are drawn by HQ (apps/hq/src/icons.ts); the manifest, service worker and SVG icon are in public/
      "^/icons/.*\\.png$": HQ,
    },
  },
});
