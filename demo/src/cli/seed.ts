import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { main, step, table } from '../../../scripts/lib/common.ts';
import { SCRIPT_TENANT } from '../lib/args.ts';
import { resolveDemoEnvironment } from '../lib/aws.ts';
import { ensureUser } from '../lib/cognito.ts';
import { documentKey, filesPlaced, loadTenantDocuments, uploadDocument } from '../lib/documents.ts';
import { runRegistrySeed, SEED_COMMAND } from '../lib/registry-seed.ts';
import { SCRIPT_ENVIRONMENT } from '../lib/script.ts';
import { projectTags, readJsonSecret, writeJsonSecret } from '../lib/secrets.ts';
import {
  DEMO_USERS,
  seedEmailVariable,
  seedSubjectVariable,
  UserCredentialsSchema,
  userSecretName,
} from '../lib/users.ts';
import { createSandboxAdmin } from '../stages/context.ts';

/**
 * `npm run seed -w @bosun/demo` (`make seed`): prepares a deployed stage for the demo. Idempotent: a second
 * run changes nothing that is already in place.
 *
 * 1. The demo users in the `users` pool, with a generated password and TOTP MFA enrolled; their sign-in
 *    material goes to Secrets Manager and is never printed.
 * 2. Hanse's seed documents in the test document prefix (not the one uploaded live in stage 1, not the
 *    withheld one).
 * 3. The control plane's registry seed, as a one-off task, with the users' Cognito subjects.
 * 4. The sandbox TMS reset to its seed.
 */

main(async () => {
  const environment = await resolveDemoEnvironment({ ownerEmailRequired: true });
  const { target, addresses } = environment;
  const config = target.loaded.config;
  console.log(`Seeding the demo on ${target.stage} (${addresses.platformUrl}).`);

  step('Demo users (Cognito, TOTP MFA)');
  const pool = {
    cognito: new CognitoIdentityProviderClient(environment.config('cell')),
    userPoolId: addresses.userPoolId,
    clientId: addresses.webClientId,
  };
  const secrets = new SecretsManagerClient(environment.config('cell'));
  const seedEnvironment: Record<string, string> = {};
  const userRows: string[][] = [];
  for (const user of DEMO_USERS) {
    const secretName = userSecretName(target.stage, user.key);
    const stored = await readJsonSecret(secrets, secretName, UserCredentialsSchema);
    const enrolled = await ensureUser(pool, user, stored);
    if (enrolled.status !== 'unchanged') {
      await writeJsonSecret(
        secrets,
        secretName,
        enrolled.credentials,
        `Sign-in of the demo user ${user.displayName} (${user.tenant}): password and TOTP secret.`,
        projectTags(config),
      );
    }
    seedEnvironment[seedSubjectVariable(user.key)] = enrolled.sub;
    seedEnvironment[seedEmailVariable(user.key)] = user.email;
    userRows.push([user.key, user.displayName, user.email, enrolled.status, secretName]);
  }
  console.log(table(['User', 'Name', 'E-mail', 'Status', 'Secret (password, TOTP secret)'], userRows));

  step(`Documents of ${SCRIPT_TENANT} (test document prefix)`);
  const documents = await loadTenantDocuments(SCRIPT_TENANT);
  const s3 = new S3Client(environment.config('pool'));
  const documentRows: string[][] = [];
  for (const file of filesPlaced(documents, 'seed')) {
    const key = documentKey(SCRIPT_TENANT, SCRIPT_ENVIRONMENT, file);
    const result = await uploadDocument(s3, addresses.dataBucket, key, documents, file);
    documentRows.push([file.documentId, result.status, key]);
  }
  for (const file of filesPlaced(documents, 'live-upload')) {
    documentRows.push([file.documentId, 'not placed: uploaded live in stage 1', file.path]);
  }
  for (const file of filesPlaced(documents, 'withheld')) {
    documentRows.push([file.documentId, `not placed: withheld (${file.sensitivity})`, file.path]);
  }
  console.log(table(['Document', 'Status', 'Key or file'], documentRows));

  step('Registry seed (one-off control-plane task)');
  console.log(`  ${SEED_COMMAND.join(' ')} with ${Object.keys(seedEnvironment).length} user variables`);
  const task = await runRegistrySeed(target, addresses, seedEnvironment);
  console.log(`  done: ${task.taskArn}`);

  step('Sandbox TMS');
  const sandbox = await createSandboxAdmin(environment, SCRIPT_TENANT);
  const reset = await sandbox.reset();
  console.log(
    `  dataset ${reset.dataset} reset to its seed: ${reset.shipments} shipments, ${reset.containers} containers, ${reset.charges} charges; faults disarmed`,
  );

  console.log(
    `\nSeeded. The presenter's sign-in for the web app is in Secrets Manager (${userSecretName(target.stage, 'hanse-owner').replace(/[^/]+$/, '<user>')}); see docs/DEMO_RUNBOOK.md.`,
  );
  return 0;
});
