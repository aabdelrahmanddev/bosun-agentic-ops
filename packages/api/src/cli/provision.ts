import { parseArgs } from 'node:util';
import { createPlatform } from '../platform';

/**
 * Operator CLI: create an organization (tenant) and its first owner. In AWS it runs as a one-off ECS task with the
 * API task definition (command override); the owner then signs in through the IdP with the same verified email.
 *
 *   node packages/api/dist/provision.js --name "Hanse Freight" --slug hanse-freight --plan enterprise \
 *        --owner-email anna@example.com --owner-name "Anna Schmidt" [--region eu-central-1]
 */
const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    slug: { type: 'string' },
    plan: { type: 'string', default: 'standard' },
    'owner-email': { type: 'string' },
    'owner-name': { type: 'string' },
    region: { type: 'string', default: 'eu-central-1' },
  },
});
if (!values.name || !values.slug || !values['owner-email']) {
  console.error('usage: provision --name <name> --slug <slug> --owner-email <email> [--owner-name <name>] [--plan standard|enterprise|regulated] [--region <aws-region>]');
  process.exit(2);
}
const p = await createPlatform({ env: { ...process.env, AUTO_MIGRATE: process.env.AUTO_MIGRATE ?? 'false', SEED_DEMO: 'false' } });
try {
  const r = await p.tenants.provision({
    name: values.name,
    slug: values.slug,
    plan: values.plan as 'standard' | 'enterprise' | 'regulated',
    owner: { email: values['owner-email'], displayName: values['owner-name'] ?? values['owner-email'] },
    dataRegion: values.region,
  });
  console.log(JSON.stringify({ tenantId: r.tenant.id, slug: r.tenant.slug, owner: r.owner.email, workspaceId: r.workspace.id }));
} finally {
  await p.close();
}
