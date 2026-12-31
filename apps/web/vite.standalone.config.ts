import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Builds ONLY the standalone editor test (standalone-test/index.html) — no backend.
// Used to verify the Tiptap blocks + slash menu in a real browser on the build
// machine, where the full app cannot run (no database). Not part of the shipped app.
export default defineConfig({
  plugins: [react()],
  root: 'standalone-test',
  build: {
    outDir: '../dist-standalone',
    emptyOutDir: true,
  },
});
