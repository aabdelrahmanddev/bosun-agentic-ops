import { defineConfig } from 'vitest/config';

// Validating the whole pack runs the Cedar and Dogwood WebAssembly validators over every policy: about 0.8 s on an
// idle machine, and once over the default 5 s on a busy one while other workspaces' tests and builds ran beside it.
// The default time-out then measures the machine, not the assertion (the same reasoning as infra/vitest.config.ts).
export default defineConfig({
  test: {
    name: '@bosun/policies',
    testTimeout: 30_000,
  },
});
