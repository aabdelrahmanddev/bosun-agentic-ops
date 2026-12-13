import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { architecturePage } from '../vite.config.ts';

/**
 * The fixture preview (D-015): the same app, started from `preview/main.tsx`, which swaps the network for
 * recorded-shape fixtures. It is a development server only; nothing here is part of the production build.
 */
export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  publicDir: false,
  plugins: [react(), architecturePage()],
  server: { port: 4173, strictPort: true, host: '127.0.0.1' },
});
