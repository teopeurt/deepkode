// Responsibility: Vite config —— the dev proxy forwards /api and /api/events to the backend service (it sends no CORS headers, so a same-origin proxy is required).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Node's `process` (this config runs in Node; the project has no @types/node)
declare const process: { env: Record<string, string | undefined> };

export default defineConfig({
  plugins: [react()],
  server: {
    // Loopback by default: the dev server proxies the whole API, so exposing it exposes the engine.
    // Opt in to remote access with HELMSMAN_WEB_HOST=0.0.0.0 (and put TLS in front, see docs/SECURITY.md).
    host: process.env.HELMSMAN_WEB_HOST ?? '127.0.0.1',
    port: 5173,
    proxy: {
      // REST + WS (/api/events) are all proxied to the helmsman service; ws:true lets /api/events go through the WebSocket upgrade.
      '/api': {
        target: process.env.HELMSMAN_ENGINE_URL ?? 'http://127.0.0.1:3081',
        // Keep the browser's Host header: the engine's same-origin (CSRF) check compares it with Origin.
        changeOrigin: false,
        // Adds X-Forwarded-For so the engine's login throttling sees the real client, not the proxy.
        xfwd: true,
        ws: true,
      },
    },
  },
});