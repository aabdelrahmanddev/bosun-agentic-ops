import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.ts';
import { DataApiDb } from '../data-api-db.ts';
import { resetDataset } from '../operations/admin-reset.ts';
import { bundledDatasets, bundledSeed } from '../seed.ts';

/**
 * Loads seed data into the stage's database, restoring the business data of each dataset named on the command
 * line (all bundled datasets when none is named); charges callers posted are voided, not deleted. It runs the
 * same reset as `POST /admin/reset`, so it is recorded in the change log, with this actor.
 * Needs TMS_DB_CLUSTER_ARN, TMS_DB_SECRET_ARN, TMS_DB_NAME and AWS credentials that may use both.
 */
const requested = process.argv.slice(2);
const datasets = requested.length > 0 ? requested : bundledDatasets();

const db = DataApiDb.fromConfig(loadConfig(process.env));
for (const dataset of datasets) {
  const result = await resetDataset(
    db,
    { dataset, actor: 'cli/seed', newId: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}` },
    bundledSeed(dataset),
  );
  const { shipments, containers, events, charges, voidedCharges } = result.body;
  console.log(
    `${dataset}: ${shipments} shipments, ${containers} containers, ${events} events, ${charges} charges; ${voidedCharges} posted charge(s) voided`,
  );
}
