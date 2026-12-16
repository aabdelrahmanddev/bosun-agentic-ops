import { defineConfig } from 'vitest/config';

// One project per workspace so `vitest run --project <name>` runs a single package.
// Integration and end-to-end suites need real AWS, so they skip unless opted into: BOSUN_INTEGRATION=1
// (`make test-integration`) and BOSUN_E2E=1 (`make test-e2e`), per docs/CONTRIBUTING.md rule 10.
export default defineConfig({
  test: {
    projects: ['libs/*', 'services/*', 'agents/host', 'policies', 'evals', 'demo', 'infra', 'web'],
  },
});
