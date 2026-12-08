import { randomBytes } from 'node:crypto';
import { ConnectorError, type ResolvedTool } from '@platform/core';

/**
 * Simulated external SaaS systems (TMS, CRM, helpdesk, billing, email, Slack, HTTP) used by the POC and tests.
 * Like a real SaaS they are multi-account and authenticate by API key: the credential determines which
 * account is touched, so a tenant can only reach the account its own connection credential belongs to.
 * They honour Idempotency-Key semantics (second layer of exactly-once effects behind the platform ledger).
 */

export interface Shipment {
  shipmentRef: string;
  customer: string;
  customerEmail: string;
  mode: 'sea' | 'air';
  origin: string;
  destination: string;
  carrier: string;
  declaredWeightKg: number;
  pieces: number;
  containers: string[];
  status: string;
  manifestStatus?: string;
  eta?: string;
  notes: string[];
}

interface AccountState {
  kind: string;
  name: string;
  shipments: Map<string, Shipment>;
  exceptions: Map<string, Record<string, unknown>>;
  milestones: Array<Record<string, unknown>>;
  customers: Map<string, { customerId: string; email: string; name: string; tier: string; lifetimeValueEur: number }>;
  tickets: Map<string, Record<string, unknown>>;
  refunds: Array<Record<string, unknown>>;
  emails: Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
  notes: Array<Record<string, unknown>>;
  idempotency: Map<string, unknown>;
  calls: number;
}

export class SandboxSystems {
  private readonly accounts = new Map<string, AccountState>();
  private readonly keys = new Map<string, string>();
  private readonly faults = new Map<string, { remaining: number; retryable: boolean }>();
  private seq = 1000;

  createAccount(kind: string, name: string): { accountId: string; apiKey: string } {
    const accountId = `acct_${randomBytes(6).toString('hex')}`;
    const apiKey = `sbx_${kind}_${randomBytes(18).toString('hex')}`;
    this.accounts.set(accountId, {
      kind,
      name,
      shipments: new Map(),
      exceptions: new Map(),
      milestones: [],
      customers: new Map(),
      tickets: new Map(),
      refunds: [],
      emails: [],
      messages: [],
      notes: [],
      idempotency: new Map(),
      calls: 0,
    });
    this.keys.set(apiKey, accountId);
    return { accountId, apiKey };
  }

  account(accountId: string): AccountState {
    const a = this.accounts.get(accountId);
    if (!a) throw new Error(`no sandbox account ${accountId}`);
    return a;
  }

  accountForKey(apiKey: string | undefined): string | undefined {
    return apiKey ? this.keys.get(apiKey) : undefined;
  }

  /** JSON view of an account's records (dev UI and tests). */
  snapshot(accountId: string) {
    const a = this.account(accountId);
    return {
      kind: a.kind,
      shipments: [...a.shipments.values()],
      exceptions: [...a.exceptions.values()],
      milestones: a.milestones,
      customers: [...a.customers.values()],
      tickets: [...a.tickets.values()],
      refunds: a.refunds,
      emails: a.emails,
      messages: a.messages,
      notes: a.notes,
      calls: a.calls,
    };
  }

  /** Test hook: make the next `count` calls of an action fail. */
  injectFault(connectorId: string, actionId: string, count: number, retryable = true) {
    this.faults.set(`${connectorId}.${actionId}`, { remaining: count, retryable });
  }

  async execute(tool: ResolvedTool, input: Record<string, unknown>, credential: Record<string, string>, idempotencyKey: string): Promise<unknown> {
    const key = credential.apiKey ?? credential.accessToken;
    const accountId = key ? this.keys.get(key) : undefined;
    if (!accountId) throw new ConnectorError('authentication failed: unknown API key', false, 'AUTH_FAILED');
    const acct = this.account(accountId);
    if (acct.kind !== tool.connector.id) throw new ConnectorError('credential belongs to a different system', false, 'AUTH_FAILED');

    const fault = this.faults.get(`${tool.connector.id}.${tool.action.id}`);
    if (fault && fault.remaining > 0) {
      fault.remaining--;
      throw new ConnectorError(`${tool.connector.id} returned 503 (injected fault)`, fault.retryable, 'UPSTREAM_UNAVAILABLE');
    }
    if (acct.idempotency.has(idempotencyKey)) return acct.idempotency.get(idempotencyKey);
    acct.calls++;
    const result = this.dispatch(acct, tool, input);
    acct.idempotency.set(idempotencyKey, result);
    return result;
  }

  private nextId(prefix: string) {
    return `${prefix}-${++this.seq}`;
  }

  private dispatch(a: AccountState, tool: ResolvedTool, i: Record<string, any>): unknown {
    const action = `${tool.connector.id}.${tool.action.id}`;
    const shipment = (ref: string) => {
      const s = a.shipments.get(ref);
      if (!s) throw new ConnectorError(`shipment ${ref} not found`, false, 'NOT_FOUND');
      return s;
    };
    switch (action) {
      case 'tms.get_shipment':
        return { ...shipment(i.shipmentRef), notes: undefined };
      case 'tms.list_shipments':
        return { shipments: [...a.shipments.values()].filter((s) => !i.status || s.status === i.status).map((s) => ({ shipmentRef: s.shipmentRef, status: s.status, customer: s.customer })) };
      case 'tms.update_shipment': {
        const s = shipment(i.shipmentRef);
        const before = { declaredWeightKg: s.declaredWeightKg, pieces: s.pieces, manifestStatus: s.manifestStatus };
        if (i.declaredWeightKg !== undefined) s.declaredWeightKg = i.declaredWeightKg;
        if (i.pieces !== undefined) s.pieces = i.pieces;
        if (i.manifestStatus !== undefined) s.manifestStatus = i.manifestStatus;
        if (i.eta !== undefined) s.eta = i.eta;
        if (i.note) s.notes.push(i.note);
        return { shipmentRef: s.shipmentRef, before, after: { declaredWeightKg: s.declaredWeightKg, pieces: s.pieces, manifestStatus: s.manifestStatus } };
      }
      case 'tms.create_exception': {
        shipment(i.shipmentRef);
        const exceptionId = this.nextId('EXC');
        a.exceptions.set(exceptionId, { exceptionId, ...i, status: 'open', createdAt: new Date().toISOString() });
        return { exceptionId, status: 'open' };
      }
      case 'tms.update_exception': {
        const e = a.exceptions.get(i.exceptionId);
        if (!e) throw new ConnectorError(`exception ${i.exceptionId} not found`, false, 'NOT_FOUND');
        Object.assign(e, { status: i.status, resolution: i.resolution });
        return { exceptionId: i.exceptionId, status: i.status };
      }
      case 'tms.add_milestone': {
        shipment(i.shipmentRef);
        const m = { milestoneId: this.nextId('MS'), ...i, at: new Date().toISOString() };
        a.milestones.push(m);
        return m;
      }
      case 'tms.cancel_shipment': {
        const s = shipment(i.shipmentRef);
        s.status = 'cancelled';
        return { shipmentRef: s.shipmentRef, status: s.status };
      }
      case 'crm.find_customer': {
        const c = a.customers.get(String(i.email).toLowerCase());
        return c ? { found: true, ...c } : { found: false };
      }
      case 'crm.create_note': {
        const n = { noteId: this.nextId('NOTE'), ...i };
        a.notes.push(n);
        return n;
      }
      case 'helpdesk.create_ticket': {
        const ticketId = this.nextId('TCK');
        a.tickets.set(ticketId, { ticketId, ...i, status: 'open' });
        return { ticketId, status: 'open' };
      }
      case 'helpdesk.update_ticket': {
        const t = a.tickets.get(i.ticketId);
        if (!t) throw new ConnectorError(`ticket ${i.ticketId} not found`, false, 'NOT_FOUND');
        Object.assign(t, { status: i.status });
        return { ticketId: i.ticketId, status: i.status };
      }
      case 'billing.get_invoice':
        return { orderRef: i.orderRef, amountCents: 24_000, currency: 'EUR', status: 'paid' };
      case 'billing.issue_refund': {
        const r = { refundId: this.nextId('RF'), ...i, currency: 'EUR', status: 'refunded' };
        a.refunds.push(r);
        return r;
      }
      case 'email.send_email': {
        const m = { messageId: this.nextId('MSG'), ...i, sentAt: new Date().toISOString() };
        a.emails.push(m);
        return { messageId: m.messageId, status: 'sent' };
      }
      case 'slack.post_message': {
        const m = { ts: `${Date.now()}.${++this.seq}`, ...i };
        a.messages.push(m);
        return { ok: true, ts: m.ts };
      }
      case 'http.request': {
        const allowed = (tool.connection.config.allowedHosts as string[] | undefined) ?? [];
        const base = String(tool.connection.config.baseUrl ?? '');
        let host = '';
        try {
          host = new URL(String(i.path), base).host;
        } catch {
          throw new ConnectorError('invalid URL', false, 'BAD_REQUEST');
        }
        if (!allowed.includes(host)) throw new ConnectorError(`egress to ${host || '(none)'} is not allow-listed for this connection`, false, 'EGRESS_DENIED');
        return { status: 200, simulated: true, host, method: i.method, path: i.path };
      }
      default:
        throw new ConnectorError(`action ${action} not implemented in sandbox`, false, 'NOT_IMPLEMENTED');
    }
  }
}
