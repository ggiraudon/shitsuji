import react from '@vitejs/plugin-react';
import { defineConfig, type ProxyOptions } from 'vite';

/** Where a locally running `core` listens; `pnpm --filter @shitsuji/web dev` proxies to it. */
const coreOrigin = 'http://127.0.0.1:3001';

/** Rewrite the dev server's Origin so core's same-origin check accepts state-changing requests. */
function pointOriginAtCore(proxy: Parameters<NonNullable<ProxyOptions['configure']>>[0]): void {
  proxy.on('proxyReq', (request) => request.setHeader('origin', coreOrigin));
  // The events socket upgrades on its own event; without this it carries the dev server's origin.
  proxy.on('proxyReqWs', (request) => request.setHeader('origin', coreOrigin));
}

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // The REST API and the live events socket.
      '/api': {
        target: coreOrigin,
        changeOrigin: true,
        ws: true,
        configure: pointOriginAtCore,
      },
      // The desktop viewer page and its socket.
      '/desktop': {
        target: coreOrigin,
        changeOrigin: true,
        ws: true,
        configure: pointOriginAtCore,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
