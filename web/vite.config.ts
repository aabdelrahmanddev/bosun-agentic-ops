import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));

/** The architecture page is built by `demo/architecture`; the app only links to it. */
const ARCHITECTURE_SOURCE = resolve(here, '../demo/architecture/index.html');
const ARCHITECTURE_PATH = '/architecture/index.html';

/**
 * Serves the architecture page under `/architecture/` while developing and copies it into the build output,
 * if the page has been built. Without it the footer link answers "not found", which is the honest state.
 */
export function architecturePage(): Plugin {
  let outDir = resolve(here, 'dist');
  let writes = true;
  return {
    name: 'bosun-architecture-page',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      writes = config.build.write;
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? '').split('?')[0];
        if ((path === ARCHITECTURE_PATH || path === '/architecture/') && existsSync(ARCHITECTURE_SOURCE)) {
          response.setHeader('content-type', 'text/html; charset=utf-8');
          response.end(readFileSync(ARCHITECTURE_SOURCE));
          return;
        }
        next();
      });
    },
    closeBundle() {
      if (!writes || !existsSync(ARCHITECTURE_SOURCE)) {
        return;
      }
      mkdirSync(resolve(outDir, 'architecture'), { recursive: true });
      copyFileSync(ARCHITECTURE_SOURCE, resolve(outDir, 'architecture/index.html'));
    },
  };
}

export default defineConfig({
  root: here,
  plugins: [react(), architecturePage()],
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2023' },
  server: { port: 5173, strictPort: true },
});
