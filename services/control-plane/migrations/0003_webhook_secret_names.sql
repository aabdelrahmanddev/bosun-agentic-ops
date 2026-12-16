-- Webhook signing secrets move to Secrets Manager (docs/DECISIONS.md D-028). Each endpoint's HMAC key is a secret
-- of its own in the cell account, named `bosun/<stage>/<tenant>/webhooks/<hookId>` (`webhookSecretName` in
-- libs/contracts) and tagged with the project, the stage and the tenant. The registry keeps only the name; the
-- plaintext column goes.
--
-- Rows from before this migration have no secret in Secrets Manager, so their endpoints are revoked here: a
-- revoked hook answers 404 and its sender creates a new one (the demo's `ensureHook` does so by itself). Their
-- rows stay for the history of deliveries; the CHECK lets only such revoked rows go without a name.

ALTER TABLE webhooks ADD COLUMN secret_name text;

-- The owner is subject to the table's forced row-level security like everyone else, and a migration has no
-- tenant: lifted for this one statement, inside the migration's transaction, and forced again at once.
ALTER TABLE webhooks NO FORCE ROW LEVEL SECURITY;
UPDATE webhooks SET revoked_at = now() WHERE revoked_at IS NULL;
ALTER TABLE webhooks FORCE ROW LEVEL SECURITY;

-- contract: before the first deploy; no stage has run an earlier image
ALTER TABLE webhooks DROP COLUMN secret;

ALTER TABLE webhooks ADD CONSTRAINT webhooks_secret_name CHECK (secret_name IS NOT NULL OR revoked_at IS NOT NULL);
