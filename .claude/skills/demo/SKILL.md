---
name: demo
description: Run, rehearse, smoke-test or change the product demo of this platform (npm run demo, the API-driven presenter script npm run demo:api, the seeded tenants Hanse and Northwind, the 5-minute script in docs/DEMO.md and the docs/walkthrough.html tour). Use when the user asks to run or show the app, prepare or redo a demo or recording, check that the demo still works after a change, or change seed data, fixtures, demo steps or their timings.
allowed-tools: Bash(npm run demo*) Bash(node scripts/demo-api.mjs *) Bash(git diff *)
---

# Demo

## What exists
- `npm run demo` (`scripts/demo.mjs`): builds the web app, starts one process with `ROLE=all` on :8080, fresh
  in-memory PGlite, seeded by `packages/api/src/seed/demo.ts` with fixtures from `seed/fixtures.ts`.
  `npm run demo:aws` does the same with Secrets Manager and S3 calls sent to a local moto server.
  In this app use the `demo-offline` / `demo-aws` launch configs (`preview_start`), never Bash, to run the server.
- `npm run demo:api` (`scripts/demo-api.mjs`): the presenter script. 11 steps over plain HTTP (signed webhooks,
  bearer tokens): use case 1 = Hanse manifest → agent → approval (steps 1–6), use case 2 = Northwind e-mail → gated
  refund (7–11). Enter advances; `--auto` runs unattended; `--only manifest|email`; `--base <url>`.
- `docs/DEMO.md` §5: the spoken 5-minute script whose rows match those 11 steps, then four stops in
  `docs/walkthrough.html` (anchors `#path`, `#architecture`, `#tenancy`, `#engine`, `#status`).

## Smoke test (after changes to seed, fixtures, services, http, or the scripts)
1. Start a **fresh** instance (`preview_start` name `demo-offline`; restart it if a previous run used it).
2. `node scripts/demo-api.mjs --auto` must end with `Done.`; any `demo failed:` names the request that broke.
3. Stop the server. CI runs the same smoke (`.github/workflows/ci.yml`, job `demo-smoke`).

## Changing the demo
- A step reads specific seeded facts: users `anna`, `carla`, `vic` (Hanse), `olivia`, `rita` (Northwind); workflow
  names "Freight manifest processing" and "Customer email to ticket"; shipments HF-SEA-10023 / 10031; refund 240
  and 7,500 EUR (from `GET /api/dev/samples`). Renaming any of them breaks the script: change both together.
- When a step's output or meaning changes, update the matching row in `docs/DEMO.md` §5 (time, terminal column,
  spoken line) and keep Part 1 at about 3¼ minutes.
- Figures quoted on stage (test count, ADR count) come from `docs/walkthrough.html`; `verify/scripts/doc-drift.sh`
  checks the test count.

## Gotchas
- Each run consumes the fresh state (approvals decided, refunds issued). A second run against the same instance
  fails at step 5 or 8: restart first. This is by design, not flakiness.
- The webhook signature is `sha256=` + hex HMAC over `"<timestamp>.<raw body>"`; a replay within the window is 409.
- The script needs `AUTH_MODE=dev` (dev login, `/api/dev/*`). Never point it at an OIDC deployment.
- Model output is the deterministic demo model: exact figures (19,700 kg, 3 SOP sources) are stable. With
  `MODEL_PROVIDER=bedrock` the wording and costs change, and the script's assertions on fields may not hold.
