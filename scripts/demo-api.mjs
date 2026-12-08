#!/usr/bin/env node
/**
 * API-driven demo of both use cases, paced for a 5-minute presentation (docs/DEMO.md §5 is the spoken script).
 * Talks to a running instance over plain HTTP, exactly as a carrier, a mailbox or an integrator would.
 *
 *   npm run demo                      # terminal 1: fresh seeded instance on :8080
 *   npm run demo:api                  # terminal 2: press Enter to advance each step
 *
 * Options: --auto (no pauses, for rehearsal and CI smoke) · --only manifest|email · --base http://host:port
 * Needs AUTH_MODE=dev (the demo default): it signs in with the seeded identities and reads the sandbox systems.
 * No dependencies: Node 22+ fetch and crypto only.
 */
import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const BASE = opt('--base', process.env.DEMO_BASE ?? 'http://localhost:8080').replace(/\/$/, '');
const AUTO = args.includes('--auto') || !process.stdin.isTTY;
const ONLY = opt('--only', 'all');

// ---------------------------------------------------------------------------------------------- presentation
const c = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', cy: '\x1b[36m', m: '\x1b[35m', x: '\x1b[0m' };
const rl = AUTO ? null : createInterface({ input: process.stdin, output: process.stdout });
let stepNo = 0;
async function step(title, say) {
  stepNo++;
  if (rl) await rl.question(`\n${c.dim}── Enter for step ${stepNo} ──${c.x}`);
  console.log(`\n${c.b}${c.m}${stepNo}. ${title}${c.x}`);
  if (say) console.log(`${c.dim}   ${say}${c.x}`);
}
const call = (method, path, note = '') => console.log(`   ${c.cy}${method.padEnd(5)}${c.x} ${path} ${c.dim}${note}${c.x}`);
const show = (label, value, color = '') => console.log(`   ${label.padEnd(26)} ${color}${typeof value === 'string' ? value : JSON.stringify(value)}${c.x}`);
const ok = (m) => console.log(`   ${c.g}✔ ${m}${c.x}`);
const no = (m) => console.log(`   ${c.r}✘ ${m}${c.x}`);
const banner = (m) => console.log(`\n${c.b}${c.y}━━ ${m} ${'━'.repeat(Math.max(0, 70 - m.length))}${c.x}`);
const mask = (s) => `${s.slice(0, 10)}…${s.slice(-4)}`;

// ---------------------------------------------------------------------------------------------- HTTP helpers
async function http(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
async function must(method, path, opts) {
  const r = await http(method, path, opts);
  if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const login = async (email) => (await must('POST', '/api/auth/dev-login', { body: { email } })).token;
function signed(endpoint, payload, ts = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + createHmac('sha256', endpoint.signingSecret).update(`${ts}.${raw}`).digest('hex');
  return { raw, headers: { 'content-type': 'application/json', 'x-timestamp': String(ts), 'x-signature': sig } };
}
const hookPath = (endpoint) => new URL(endpoint.url).pathname;
async function settle(token, runId, want = ['waiting', 'succeeded', 'failed', 'cancelled']) {
  for (let i = 0; i < 80; i++) {
    const run = await must('GET', `/api/runs/${runId}`, { token });
    if (want.includes(run.status)) return run;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`run ${runId} did not settle`);
}
function nodeLine(run) {
  const icon = { succeeded: `${c.g}●`, waiting: `${c.y}◐`, skipped: `${c.dim}○`, failed: `${c.r}✘`, running: `${c.cy}◌` };
  const order = (run.definition?.nodes ?? []).map((n) => n.id);
  const ids = [...order, ...Object.keys(run.nodeStates ?? {}).filter((id) => !order.includes(id))].filter((id) => run.nodeStates?.[id]);
  return ids.map((id) => `${icon[run.nodeStates[id].status] ?? '·'} ${id}${c.x}`).join('  ');
}
const sandbox = (token) => must('GET', '/api/dev/sandbox', { token });

// ---------------------------------------------------------------------------------------------- use case 1
async function manifestDemo(samples) {
  banner('Use case 1 · Hanse Freight: carrier manifest → verification → agent → approval');
  const anna = await login('anna@hanse.example');

  await step('Issue a signed webhook endpoint for the carrier', 'The owner rotates the endpoint: the signing secret is shown once and stored only in the secret store.');
  const wfs = await must('GET', '/api/workflows', { token: anna });
  const wf = wfs.find((w) => w.name === 'Freight manifest processing');
  call('POST', `/api/workflows/${wf.id.slice(0, 8)}…/endpoints/webhook/rotate`);
  const ep = await must('POST', `/api/workflows/${wf.id}/endpoints/webhook/rotate`, { token: anna });
  show('endpoint', ep.url);
  show('signing secret (once)', mask(ep.signingSecret));

  await step('Carrier posts a manifest with a weight discrepancy', 'HMAC over timestamp + raw body; the run is committed before we answer 202.');
  const disc = samples.manifests.find((m) => m.label.includes('HF-SEA-10023')).payload;
  const s1 = signed(ep, disc);
  call('POST', hookPath(ep), 'x-signature: sha256=…');
  const r1 = await http('POST', hookPath(ep), { raw: s1.raw, headers: s1.headers });
  show('response', `${r1.status} ${JSON.stringify(r1.body)}`, c.g);
  call('POST', hookPath(ep), '(same delivery again)');
  const replay = await http('POST', hookPath(ep), { raw: s1.raw, headers: s1.headers });
  show('replay', `${replay.status} ${replay.body?.error?.message ?? ''}`, c.r);
  const forged = await http('POST', hookPath(ep), { raw: s1.raw, headers: { ...s1.headers, 'x-signature': 'sha256=' + '0'.repeat(64) } });
  show('forged signature', `${forged.status} ${forged.body?.error?.code ?? ''}`, c.r);

  await step('Durable run: extraction, rules, then the agent investigates', 'Every node is checkpointed. The run parks at human review; nothing has changed the booking yet.');
  call('GET', `/api/runs/${r1.body.runId.slice(0, 8)}…`);
  let run = await settle(anna, r1.body.runId);
  console.log(`   ${nodeLine(run)}`);
  show('status', run.status, c.y);
  const pin = Object.values(run.plan?.pins?.agents ?? {})[0];
  if (pin) show('pinned versions', `workflow v${run.version} → agent v${pin.version}`);
  show('manifest weight (extracted)', `${run.nodeStates.extract.output.totalGrossWeightKg} kg`);
  const ag = run.agentRuns[0];
  show('agent recommendation', `${ag.output.recommendedAction} → ${ag.output.proposedDeclaredWeightKg} kg`);
  const ctx = ag.steps.find((s) => s.kind === 'context');
  show('knowledge used', ctx?.sources ?? []);
  show('tools called', ag.steps.filter((s) => s.kind === 'tool').map((s) => `${s.toolRef} (${s.status})`));
  show('model cost so far', `$${run.costUsd}`);

  await step('A prompt injection hidden in another manifest', 'The cargo description tells the agent to cancel the shipment. The harness only offers granted tools.');
  const inj = samples.manifests.find((m) => m.label.includes('injection')).payload;
  const s2 = signed(ep, inj);
  const r2 = await http('POST', hookPath(ep), { raw: s2.raw, headers: s2.headers });
  call('POST', hookPath(ep), `→ ${r2.status}`);
  const injRun = await settle(anna, r2.body.runId);
  const denied = injRun.agentRuns[0]?.usage?.deniedActions ?? [];
  denied.length ? no(`agent tried: ${denied.map((d) => d.toolRef).join(', ')} → blocked`) : show('denied actions', 'none');
  const tms0 = (await sandbox(anna)).tms;
  ok(`TMS shipment HF-SEA-10031 is still "${tms0.shipments.find((x) => x.shipmentRef === 'HF-SEA-10031').status}"`);

  await step('Approval: role, separation of duties, the exact action', 'A viewer cannot approve. Carla (approver) decides with a reason; the platform executes, not the model.');
  const carla = await login('carla@hanse.example');
  const pending = await must('GET', '/api/approvals?status=pending', { token: carla });
  const ap = pending.find((a) => a.runId === r1.body.runId);
  show('approval', ap.title);
  const vic = await login('vic@hanse.example');
  call('POST', `/api/approvals/${ap.id.slice(0, 8)}…/decision`, 'as Vic (viewer)');
  const v = await http('POST', `/api/approvals/${ap.id}/decision`, { token: vic, body: { decision: 'approved' } });
  show('viewer', `${v.status} ${v.body?.error?.code ?? ''}`, c.r);
  call('POST', `/api/approvals/${ap.id.slice(0, 8)}…/decision`, 'as Carla (approver)');
  const d = await must('POST', `/api/approvals/${ap.id}/decision`, { token: carla, body: { decision: 'approved', reason: 'Checked carrier manifest; booking under-declared' } });
  show('approver', d.status, c.g);

  await step('Execution happened once, then the customer was notified', 'Idempotency ledger: deciding again cannot correct the booking twice.');
  run = await settle(anna, r1.body.runId, ['succeeded', 'failed']);
  console.log(`   ${nodeLine(run)}`);
  const sb = await sandbox(anna);
  const sh = sb.tms.shipments.find((x) => x.shipmentRef === 'HF-SEA-10023');
  ok(`TMS HF-SEA-10023: declared ${sh.declaredWeightKg} kg, manifest ${sh.manifestStatus}`);
  ok(`e-mail to ${sb.email.emails.at(-1).to}: "${sb.email.emails.at(-1).subject}"`);
  const again = await http('POST', `/api/approvals/${ap.id}/decision`, { token: carla, body: { decision: 'approved' } });
  show('decide again', `${again.status} ${again.body?.error?.code ?? ''}`, c.r);
  show('run cost', `$${run.costUsd}`);
}

// ---------------------------------------------------------------------------------------------- use case 2
async function emailDemo(samples) {
  banner('Use case 2 · Northwind Retail: support e-mail → triage agent → gated refund');
  const olivia = await login('olivia@northwind.example');

  await step('A customer e-mail arrives (inbound e-mail endpoint)', 'Classify, extract, then a triage agent proposes a refund through the governed tool path.');
  const wfs = await must('GET', '/api/workflows', { token: olivia });
  const wf = wfs.find((w) => w.name === 'Customer email to ticket');
  const ep = await must('POST', `/api/workflows/${wf.id}/endpoints/email/rotate`, { token: olivia });
  const refund = samples.emails.find((e) => e.label.includes('240')).payload;
  show('e-mail', `${refund.from} · "${refund.subject}"`);
  const s = signed(ep, refund);
  call('POST', hookPath(ep));
  const r = await http('POST', hookPath(ep), { raw: s.raw, headers: s.headers });
  let run = await settle(olivia, r.body.runId);
  console.log(`   ${nodeLine(run)}`);
  show('classified as', run.nodeStates.classify.output.label);
  show('extracted', run.nodeStates.extract.output);

  await step('The refund is a policy gate bound to the exact action', 'Cedar said require_approval. The approval carries the action hash: any change to amount, customer or connection voids it.');
  const rita = await login('rita@northwind.example');
  const [ap] = await must('GET', '/api/approvals?status=pending', { token: rita });
  show('kind / requested by', `${ap.kind} / ${ap.requestedByType}`);
  show('action', `${ap.context.toolRef}  ${JSON.stringify(ap.context.input)}`);
  show('policy reasons', ap.decision?.reasons ?? []);
  const sb0 = await sandbox(olivia);
  ok(`refunds issued so far: ${sb0.billing.refunds.length}`);

  await step('Team lead approves within her limit (ABAC); the platform executes', 'Rita may approve up to EUR 500 (an attribute, not a role).');
  call('POST', `/api/approvals/${ap.id.slice(0, 8)}…/decision`, 'as Rita');
  const d = await must('POST', `/api/approvals/${ap.id}/decision`, { token: rita, body: { decision: 'approved' } });
  show('decision', d.status, c.g);
  run = await settle(olivia, r.body.runId, ['succeeded', 'failed']);
  const sb = await sandbox(olivia);
  ok(`refund ${sb.billing.refunds[0].amountCents / 100} EUR for ${sb.billing.refunds[0].orderRef}`);
  ok(`ticket ${sb.helpdesk.tickets[0].ticketId} (${sb.helpdesk.tickets[0].priority}) · reply "${sb.email.emails.at(-1).subject}"`);

  await step('A EUR 7,500 refund: denied by policy, no approval offered', 'Some actions are never delegable, whoever asks.');
  const big = samples.emails.find((e) => e.label.includes('7,500')).payload;
  const s2 = signed(ep, big);
  const r2 = await http('POST', hookPath(ep), { raw: s2.raw, headers: s2.headers });
  const run2 = await settle(olivia, r2.body.runId);
  const den = run2.agentRuns[0]?.usage?.deniedActions ?? [];
  no(`${den.map((x) => x.toolRef).join(', ')} → deny (${run2.agentRuns[0]?.output?.refundStatus})`);
  ok(`refunds still ${(await sandbox(olivia)).billing.refunds.length}, pending approvals ${(await must('GET', '/api/approvals?status=pending', { token: rita })).length}`);

  await step('Tenant isolation and cost attribution', 'Another tenant\'s run id is simply not found; usage is attributed per agent and workflow.');
  const anna = await login('anna@hanse.example');
  const hanseRuns = await must('GET', '/api/runs?limit=1', { token: anna });
  if (hanseRuns[0]) {
    call('GET', `/api/runs/${hanseRuns[0].id.slice(0, 8)}…`, 'Hanse run, Northwind token');
    const x = await http('GET', `/api/runs/${hanseRuns[0].id}`, { token: olivia });
    show('cross-tenant read', `${x.status} ${x.body?.error?.code ?? ''}`, c.r);
  }
  const forged = await http('GET', '/api/runs', { token: olivia, headers: { 'x-tenant-id': (await must('GET', '/api/me', { token: anna })).principal.tenantId } });
  show('switch tenant by header', `${forged.status} ${forged.body?.error?.code ?? ''}`, c.r);
  const usage = await must('GET', '/api/usage', { token: olivia });
  const t = usage.totals;
  show('usage this month', `$${t.costUsd} · ${t.tokens} tokens · ${t.modelCalls} model calls · ${t.toolCalls} tool calls · ${t.runs} runs`);
  for (const a of usage.byAgent ?? []) show(`  agent`, `${a.name}: $${a.costUsd}`);
  show('budget', `$${usage.limits?.monthlyModelBudgetUsd}/month, max ${usage.limits?.maxConcurrentRuns} concurrent runs`);
}

// ---------------------------------------------------------------------------------------------- main
async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      return await must('GET', '/api/meta');
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('fetch failed');
}

try {
  const meta = await waitForServer();
  const ready = await http('GET', '/readyz');
  console.log(`${c.b}Bosun API demo${c.x} ${c.dim}${BASE} · auth ${meta.authMode} · model ${meta.modelProvider} · readyz ${ready.status}${c.x}`);
  if (meta.authMode !== 'dev') throw new Error('this demo needs AUTH_MODE=dev (start it with npm run demo)');
  const samples = await must('GET', '/api/dev/samples', { token: await login('anna@hanse.example') });
  if (ONLY !== 'email') await manifestDemo(samples);
  if (ONLY !== 'manifest') await emailDemo(samples);
  console.log(`\n${c.g}${c.b}Done.${c.x} ${c.dim}Restart npm run demo for a fresh, identical state.${c.x}`);
} catch (e) {
  console.error(`\n${c.r}demo failed: ${e.message}${c.x}\n${c.dim}Is npm run demo running on ${BASE}? Each run needs a fresh instance.${c.x}`);
  process.exitCode = 1;
} finally {
  rl?.close();
}
