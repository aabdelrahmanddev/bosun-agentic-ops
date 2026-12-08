---
name: runtime-review-hotspots
description: Recurring architecture risk areas in the deployable runtime (engine leases, process roles, DB identity, health checks, model gateway) that reviews should always re-check
metadata:
  type: project
---

Areas where the docs/ADRs describe a stronger property than the code may enforce. Re-verify each one in every runtime review:

- **Engine lease vs batch claim** (`services/engine.ts` tick): ADR-0005 says "a run is never advanced by two workers at once".
  Check whether the lease is set at claim time for the whole batch while the heartbeat starts per item. Also check for
  fencing (ownership re-check or a version CAS on `workflow_runs` writes) and for the heartbeat swallowing 0-row updates.
- **Process-role separation is by entrypoint only**: `main.ts` gates the polling loop by ROLE, but `http/server.ts`
  and `services/workflows.ts` call `engine.kick()` unconditionally. ADR-0028 says the API role is the control plane.
- **Runtime DB identity**: CDK feeds the Aurora master secret to the API, worker and ops tasks. `db.ts` supports a
  `systemRole` option that `platform.ts` may not set. A least-privilege login role is on the Phase-2 roadmap list
  (docs/05 §6.4); that list is not an ADR, so it does not make the risk "accepted".
- **db.system() call-site list** in docs/03 (around §16, "reviewed as a unit"): grep `\.system(` and diff the results
  against the list. `/healthz` was the undocumented one at the first review.
- **Model gateway**: watch for cross-tier fallback (small to large) on throttling, a process-global per-model breaker,
  `withTimeout` without an AbortSignal (calls Bedrock still bills but nobody records), and SDK default retries layered
  under gateway fallback and node retries. ADR-0035 says "a tenant cannot overspend".
- **Worker scaling**: the worker runs one item at a time and scales on CPU. Queue-age metrics and alarms are deferred
  to Phase 2 (docs/05 §5.2), but ADR-0005's reconsider trigger and the run-start SLO depend on them.

**Why:** in each of these, a reviewer who trusts the ADR text will miss the gap. All of them involve tenant isolation,
duplicate effects or unbounded spend.
**How to apply:** start runtime and infra reviews by checking these first, then the pillars. See [[review-workflow-tips]].
