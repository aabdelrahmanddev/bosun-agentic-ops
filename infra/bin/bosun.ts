import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { buildStacks, readDeployInputs } from '../lib/app.ts';
import { loadStage, resolveStageName } from '../lib/config.ts';

/**
 * Entry point of the CDK app: the stacks of one stage.
 *
 * The stage comes from `-c stage=<dev|demo>` or `BOSUN_STAGE` (default `dev`). Without account ids the app
 * synthesises on placeholders and says so; `scripts/deploy.ts` refuses such a configuration.
 */
const app = new App();
const loaded = loadStage(resolveStageName(app.node.tryGetContext('stage')));
buildStacks(app, loaded, readDeployInputs(app.node));

// cdk-nag as a validation plugin: any finding that is not acknowledged on its construct stops synthesis.
Validations.of(app).addPlugins(new AwsSolutionsChecks(app));

if (loaded.synthOnly.length > 0) {
  console.error(`Bosun ${loaded.config.stage}: synth only, not deployable:`);
  for (const reason of loaded.synthOnly) console.error(`  - ${reason}`);
}

app.synth();
