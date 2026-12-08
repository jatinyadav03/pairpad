import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the browser talks to Vite (5173), which proxies the API and
// WebSockets to the server (3001): same origin, so the session cookie works.
const target = process.env.API_TARGET ?? "http://127.0.0.1:3001";

export default defineConfig({
  plugins: [react()],
  // CodeMirror + its language packs are ~600 KB minified (~200 KB gzipped).
  build: { chunkSizeWarningLimit: 800 },
  server: {
    port: 5173,
    proxy: {
      "/api": { target },
      "/ws": { target, ws: true },
    },
  },
});
