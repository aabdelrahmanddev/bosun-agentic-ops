import type { JsonObject } from '@bosun/contracts';
import { type Target, textResult } from './gateway.ts';

/**
 * A fake of the sandbox TMS behind the gateway, enough to count effects: charges deduplicate on their
 * `idempotencyKey` (mode `native`), exceptions are stored with their `clientRef` and found by `findChange`
 * (mode `lookup`), a cancellation has no key at all (mode `none`).
 *
 * `dropNextResponse` is the sandbox's `commit_then_drop_response` fault: the change is committed and the
 * caller gets the answer API Gateway gives for a timed-out integration.
 */
export class FakeTms {
  readonly charges = new Map<string, JsonObject>();
  readonly changes = new Map<string, JsonObject>();
  /** Effects in the order they happened. A duplicate would show here twice. */
  readonly effects: string[] = [];
  /** Every call that reached the target, reads included. */
  readonly calls: { name: string; args: JsonObject }[] = [];
  dropNextResponse: 'none' | 'as_5xx' | 'as_error_result' = 'none';
  rejectNext = false;
  /** While true, `findChange` answers 503: the reconcile read cannot establish anything. */
  lookupUnavailable = false;
  /** Extra fields of the shipment `getShipment` answers. */
  shipment: JsonObject = {};

  readonly target: Target = (name, args) => {
    this.calls.push({ name, args });
    if (this.lookupUnavailable && name === 'tms___findChange') {
      return {
        status: 503,
        body: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Service unavailable' } },
      };
    }
    if (this.rejectNext) {
      this.rejectNext = false;
      return { status: 200, result: textResult({ code: 'VALIDATION', message: 'Unknown container' }, true) };
    }
    const result = this.apply(name, args);
    if (this.dropNextResponse !== 'none') {
      const mode = this.dropNextResponse;
      this.dropNextResponse = 'none';
      if (mode === 'as_5xx') {
        return {
          status: 504,
          body: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Endpoint request timed out' } },
        };
      }
      return {
        status: 200,
        result: { content: [{ type: 'text', text: 'Endpoint request timed out' }], isError: true },
      };
    }
    return { status: 200, result };
  };

  private apply(name: string, args: JsonObject): JsonObject {
    switch (name) {
      case 'tms___postCharge': {
        const key = String(args.idempotencyKey);
        const existing = this.charges.get(key);
        if (existing !== undefined) return textResult(existing);
        const charge = { chargeId: `chg_${this.charges.size + 1}`, amountMinor: args.amountMinor ?? 0 };
        this.charges.set(key, charge);
        this.effects.push(`charge:${charge.chargeId}`);
        return textResult(charge);
      }
      case 'tms___voidCharge': {
        const key = String(args.idempotencyKey);
        if (!this.charges.has(`void:${key}`)) {
          this.charges.set(`void:${key}`, { voided: args.chargeId ?? null });
          this.effects.push(`void:${String(args.chargeId)}`);
        }
        return textResult({ chargeId: args.chargeId ?? null, status: 'VOIDED' });
      }
      case 'tms___createException': {
        const clientRef = String(args.clientRef);
        const existing = this.changes.get(clientRef);
        if (existing !== undefined) return textResult(existing);
        const change = { changeId: `chg_ex_${this.changes.size + 1}`, clientRef };
        this.changes.set(clientRef, change);
        this.effects.push(`exception:${clientRef}`);
        return textResult(change);
      }
      case 'tms___correctWeight': {
        const clientRef = String(args.clientRef);
        const existing = this.changes.get(clientRef);
        if (existing !== undefined) return textResult(existing);
        const change = {
          changeId: `chg_wt_${this.changes.size + 1}`,
          clientRef,
          containerNo: args.containerNo ?? null,
          correctedKg: args.correctedKg ?? null,
        };
        this.changes.set(clientRef, change);
        this.effects.push(`weight:${String(args.containerNo)}=${String(args.correctedKg)}`);
        return textResult(change);
      }
      case 'slack___postMessage':
      case 'mail___sendEmail': {
        // Mode `none`: no key, so every delivery is a new message.
        this.effects.push(`${name}:${this.effects.length + 1}`);
        return textResult({ delivered: true });
      }
      case 'tms___findChange': {
        const change = this.changes.get(String(args.clientRef));
        return change === undefined
          ? textResult(
              { code: 'CHANGE_NOT_FOUND', message: 'No change has been recorded with this reference.' },
              true,
            )
          : textResult(change);
      }
      case 'tms___cancelShipment':
        this.effects.push(`cancel:${String(args.reference)}`);
        return textResult({ reference: args.reference ?? null, status: 'CANCELLED' });
      case 'tms___getShipment':
        return textResult({ reference: args.reference ?? null, status: 'IN_TRANSIT', ...this.shipment });
      default:
        return textResult({ code: 'NOT_FOUND', message: 'unknown tool' }, true);
    }
  }
}
