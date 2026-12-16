import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelBinding, ModelRole } from '@bosun/contracts';
import { type LoadedSuite, loadSuite } from '../../src/suite.ts';

/** Paths and a test stage's models. The ids are placeholders: tests never call a model. */

export const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
export const SUITE_DIR = resolve(REPO_ROOT, 'evals/suites/manifest-discrepancy');
export const WORKFLOW_DIR = resolve(REPO_ROOT, 'workflows/manifest-discrepancy');

export const TEST_MODELS: Readonly<Record<ModelRole, ModelBinding>> = {
  extract: { modelId: 'test-model-small', fallbackModelId: 'test-model-large' },
  agent: { modelId: 'test-model-large', fallbackModelId: 'test-model-small' },
};

let cached: LoadedSuite | undefined;

export function testSuite(): LoadedSuite {
  cached ??= loadSuite(SUITE_DIR, TEST_MODELS);
  return cached;
}
