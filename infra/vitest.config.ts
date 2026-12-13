import { defineConfig } from 'vitest/config';

// Each test synthesizes a CDK app of up to nine stacks, which takes seconds and is slower still on a busy CI
// runner. The default 5 s time-out measures the machine, not the assertion.
export default defineConfig({
  test: {
    name: '@bosun/infra',
    testTimeout: 60_000,
  },
});
