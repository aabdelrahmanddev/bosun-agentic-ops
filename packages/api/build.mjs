// Production bundle: the API and the workspace's @platform/core (TypeScript source) go into one ESM file.
// Third-party packages stay external and are installed in the image with `npm ci --omit=dev`.
import { build } from 'esbuild';

const externalExceptCore = {
  name: 'external-except-core',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith('@platform/core') ? undefined : { path: args.path, external: true }));
  },
};

await build({
  entryPoints: { main: 'src/main.ts', migrate: 'src/cli/migrate.ts', provision: 'src/cli/provision.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outdir: 'dist',
  sourcemap: true,
  plugins: [externalExceptCore],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('built dist/main.js, dist/migrate.js and dist/provision.js');
