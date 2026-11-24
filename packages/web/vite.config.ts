import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';

// Timeouts off so the SSE stream is never cut; http-proxy pipes it through unbuffered.
const proxy = {
  '/api': { target: `http://127.0.0.1:${process.env.BXS_PORT ?? 4747}`, timeout: 0, proxyTimeout: 0 },
};

export default defineConfig({
  plugins: [solid()],
  server: { proxy },
  preview: { proxy },
  build: { outDir: 'dist', target: 'es2022' },
});
