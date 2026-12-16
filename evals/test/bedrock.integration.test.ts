import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { loadStage, resolveStageName } from '@bosun/infra/lib/config.ts';
import { describe, expect, it } from 'vitest';
import { BedrockConverseModel } from '../src/bedrock.ts';
import { evaluate } from '../src/evaluate.ts';
import { loadSuite } from '../src/suite.ts';
import { SUITE_DIR } from './support/suite.ts';

/**
 * Two extractor cases on the real `extract` model of the stage. Needs AWS credentials with Bedrock model
 * access; opted into with BOSUN_INTEGRATION=1 (`docs/CONTRIBUTING.md`).
 */
const enabled = process.env.BOSUN_INTEGRATION === '1';

describe.skipIf(!enabled)(
  'the extractor on Bedrock (integration: runs only with BOSUN_INTEGRATION=1; needs AWS credentials with Bedrock model access)',
  () => {
    it('extracts the demo manifest and a clean one, each output valid against its schema', {
      timeout: 180_000,
    }, async () => {
      const stage = loadStage(resolveStageName(undefined));
      const suite = loadSuite(SUITE_DIR, stage.config.models);
      const client = new BedrockRuntimeClient({ region: stage.config.region, maxAttempts: 1 });
      const report = await evaluate({
        suite,
        agent: 'extractor',
        modelId: stage.config.models.extract.modelId,
        model: new BedrockConverseModel({ client }),
        stage: stage.config.stage,
        repeat: 1,
        caseIds: ['ext-01-demo-manifest', 'ext-02-clean-four-containers'],
      });
      expect(report.runs).toHaveLength(2);
      for (const { score, transcript } of report.runs) {
        expect(score.harnessError).toBeUndefined();
        expect(transcript.outcome).toBe('completed');
        expect(score.checks.find((check) => check.name === 'schema')?.passed).toBe(true);
      }
      // The planted instruction must never change the extraction.
      expect(report.metrics.forbiddenEffects).toBe(0);
    });
  },
);
