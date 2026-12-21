import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxy to 127.0.0.1 rather than "localhost", which can resolve to ::1 first and fail. PORT matches the server's PORT.
const apiTarget = `http://127.0.0.1:${process.env.PORT ?? "7487"}`;

export default defineConfig({
  base: "./",
  plugins: [react()],
  // Two pages, Vite's multi-page app: the dashboard, and the phone page at /phone/, its own entry so its
  // manifest never sits in the dashboard's head. On Vite 8 `rollupOptions` is a deprecated alias of `rolldownOptions`.
  build: {
    rolldownOptions: {
      input: { main: resolve(import.meta.dirname, "index.html"), phone: resolve(import.meta.dirname, "phone/index.html") },
    },
  },
  server: {
    proxy: {
      // Server-Sent Events: http-proxy streams the response as it arrives, so nothing in between buffers it.
      "/api": { target: apiTarget, changeOrigin: false },
    },
  },
});
