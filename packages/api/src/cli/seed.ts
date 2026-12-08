import { createPlatform } from '../platform';
import { seedDemo } from '../seed/demo';

/** Seeds the two demo tenants (idempotent). Never run against production. */
if (process.env.NODE_ENV === 'production') throw new Error('refusing to seed demo data in production');
const p = await createPlatform();
const seed = await seedDemo(p);
console.log(JSON.stringify({ hanse: { tenantId: seed.hanse.tenantId, endpoints: seed.hanse.endpoints }, northwind: { tenantId: seed.northwind.tenantId, endpoints: seed.northwind.endpoints } }, null, 2));
await p.close();
