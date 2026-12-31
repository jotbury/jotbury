import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies /api/* to the local Jotbury API (Fastify on :3000), stripping the
// /api prefix so the front end can call same-origin /api/... in dev. In production the
// front end is served behind the same origin as the API, so no proxy is needed.
export default defineConfig({
  plugins: [react()],
  build: {
    // The Hunspell dictionary files are fetched at runtime. A small .aff would otherwise be inlined as a data: URI,
    // which the production CSP (default-src 'self', no data: in connect) blocks.
    assetsInlineLimit: (file) => (/\.(aff|dic)$/.test(file) ? false : undefined),
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        ws: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
});
