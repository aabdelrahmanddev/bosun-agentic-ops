import { defineConfig } from 'vitest/config';

// Each test file starts an in-memory PostgreSQL (PGlite), migrates it and seeds it in `beforeAll`, which takes
// several seconds and longer on a busy CI runner. The default 10 s hook limit measures the machine, not the code.
export default defineConfig({
  test: {
    name: '@bosun/sandbox-tms',
    hookTimeout: 30_000,
  },
});
