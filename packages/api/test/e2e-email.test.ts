import { beforeAll, describe, expect, it } from 'vitest';
import { setup, type Ctx } from './helpers';
import { EMAIL_LARGE_REFUND, EMAIL_REFUND, EMAIL_SPAM } from '../src/seed/fixtures';

/** Demo 2: inbound support email → classify → extract → triage agent (refund via approval) → ticket → reply. */
describe('customer email to ticket (end to end)', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });
  const send = async (email: unknown) => {
    const r = await c.hook(c.seed.northwind.endpoints.email, email);
    expect(r.status).toBe(202);
    await c.drain();
    return r.body.runId as string;
  };
  const run = async (id: string) => (await c.as('northwind', 'olivia', 'GET', `/api/runs/${id}`)).body;

  it('agent-proposed refund waits for a human; the platform executes exactly the approved action', async () => {
    const runId = await send(EMAIL_REFUND);
    let r = await run(runId);
    expect(r.nodeStates.classify.output.label).toBe('refund_request');
    expect(r.nodeStates.extract.output).toMatchObject({ customerEmail: 'jane.miller@example.com', orderRef: 'ORD-88231', requestedRefundEur: 240 });
    expect(r.status).toBe('waiting');
    expect(r.nodeStates.triage.status).toBe('waiting');
    expect(c.sandbox('northwind', 'billing').refunds).toHaveLength(0);

    const pending = (await c.as('northwind', 'rita', 'GET', '/api/approvals?status=pending')).body;
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe('policy_gate');
    expect(pending[0].requestedByType).toBe('Agent');
    expect(pending[0].context.amountCents).toBe(24_000);

    const d = await c.as('northwind', 'rita', 'POST', `/api/approvals/${pending[0].id}/decision`, { decision: 'approved' });
    expect(d.status).toBe(200);
    expect(d.body.status).toBe('executed');
    await c.drain();

    const refunds = c.sandbox('northwind', 'billing').refunds as any[];
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ customerId: 'C-1001', orderRef: 'ORD-88231', amountCents: 24_000 });
    r = await run(runId);
    expect(r.status).toBe('succeeded');
    expect(r.nodeStates.triage.output.approvals[0].status).toBe('executed');
    const tickets = c.sandbox('northwind', 'helpdesk').tickets as any[];
    expect(tickets[0]).toMatchObject({ requester: 'jane.miller@example.com', priority: 'high' });
    const emails = c.sandbox('northwind', 'email').emails as any[];
    expect(emails[0].subject).toContain(tickets[0].ticketId);

    // Re-delivering the decision (or re-running the node) can never refund twice.
    expect((await c.as('northwind', 'rita', 'POST', `/api/approvals/${pending[0].id}/decision`, { decision: 'approved' })).status).toBe(409);
    await c.drain();
    expect(c.sandbox('northwind', 'billing').refunds).toHaveLength(1);
  });

  it('spam is discarded without creating a ticket', async () => {
    const tickets = c.sandbox('northwind', 'helpdesk').tickets.length;
    const r = await run(await send(EMAIL_SPAM));
    expect(r.status).toBe('succeeded');
    expect(r.nodeStates.drop.status).toBe('succeeded');
    expect(r.nodeStates.triage.status).toBe('skipped');
    expect(c.sandbox('northwind', 'helpdesk').tickets.length).toBe(tickets);
  });

  it('a refund above the tenant hard limit is denied by policy; no approval is even offered', async () => {
    const before = (await c.as('northwind', 'olivia', 'GET', '/api/approvals')).body.length;
    const r = await run(await send(EMAIL_LARGE_REFUND));
    expect(r.status).toBe('succeeded');
    const agent = r.agentRuns[0];
    expect(agent.usage.deniedActions[0].toolRef).toBe('billing.issue_refund');
    expect(agent.output.refundStatus).toBe('denied');
    expect((await c.as('northwind', 'olivia', 'GET', '/api/approvals')).body.length).toBe(before);
    expect(c.sandbox('northwind', 'billing').refunds).toHaveLength(1);
  });

  it('approval limits are attributes (ABAC): a team lead cannot approve above EUR 500, the finance manager can', async () => {
    const runId = await send({ ...EMAIL_REFUND, subject: 'Refund for damaged order ORD-88990', text: 'Order ORD-88990 arrived broken. Please refund €650.' });
    const approval = (await run(runId)).approvals[0] ?? (await c.as('northwind', 'olivia', 'GET', '/api/approvals?status=pending')).body[0];
    const rita = await c.as('northwind', 'rita', 'POST', `/api/approvals/${approval.id}/decision`, { decision: 'approved' });
    expect(rita.status).toBe(403);
    expect(rita.body.error.message).toMatch(/approval limit/);
    const frank = await c.as('northwind', 'frank', 'POST', `/api/approvals/${approval.id}/decision`, { decision: 'approved' });
    expect(frank.status).toBe(200);
    await c.drain();
    expect((await run(runId)).status).toBe('succeeded');
  });

  it('attributes model cost to tenant, agent and workflow', async () => {
    const u = (await c.as('northwind', 'olivia', 'GET', '/api/usage')).body;
    expect(u.totals.modelCalls).toBeGreaterThan(5);
    expect(u.totals.costUsd).toBeGreaterThan(0);
    expect(u.byAgent[0].name).toBe('Support Triage Agent');
    expect(u.byWorkflow[0].name).toBe('Customer email to ticket');
  });
});
