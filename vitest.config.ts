import { defineConfig } from 'vitest/config';

// One project per workspace so `vitest run --project <name>` runs a single package.
// Integration and end-to-end suites need real AWS and are opted into with BOSUN_STAGE (see docs/OPERATIONS.md).
export default defineConfig({
  test: {
    projects: ['libs/*', 'services/*', 'agents/host', 'policies', 'evals', 'demo', 'infra', 'web'],
  },
});
