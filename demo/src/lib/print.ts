import type { RunEvent } from '@bosun/contracts';

/**
 * What the runner prints. Plain lines a presenter can read aloud and an audience can follow on a projected
 * terminal: what they see, then the platform's own output, then the time against the script's budget. It
 * prints identifiers, decisions and model ids; never a token, a password, a secret or a TOTP code.
 */

export function heading(text: string): void {
  console.log(`\n${'='.repeat(100)}\n${text}\n${'='.repeat(100)}`);
}

export function section(text: string): void {
  console.log(`\n-- ${text}`);
}

/** What the audience sees at this moment, from the script (§13.3). */
export function audience(text: string): void {
  console.log(`   [audience] ${text}`);
}

export function line(text: string): void {
  console.log(`   ${text}`);
}

export function field(name: string, value: string | number | boolean | undefined): void {
  console.log(`   ${`${name}:`.padEnd(28)}${value === undefined ? '(not reported)' : String(value)}`);
}

export function warn(text: string): void {
  console.log(`   ! ${text}`);
}

export function ok(text: string): void {
  console.log(`   ✓ ${text}`);
}

export function fail(text: string): void {
  console.log(`   ✗ ${text}`);
}

/** EUR 180.00 from 18000 minor units. */
export function money(amountMinor: number, currency: string): string {
  return `${currency} ${(amountMinor / 100).toFixed(2)}`;
}

/** $0.0123 from micro-dollars. */
export function usd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

/** Cuts a model's text for one line of the terminal. */
export function clip(text: string, length = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`;
}

const where = (event: { stepId: string; itemKey?: string | undefined }) =>
  event.itemKey === undefined ? event.stepId : `${event.stepId}[${event.itemKey}]`;

/**
 * Where a run waits, on `run.parked` and on the `run.resumed` that ends the wait. Elements of a `foreach` can
 * wait at the same time, so a line that named only the step could not say which of them a resume ended.
 */
function waitAt(event: { stepId?: string | undefined; itemKey?: string | undefined }): string {
  if (event.stepId !== undefined) return ` at ${where({ stepId: event.stepId, itemKey: event.itemKey })}`;
  return event.itemKey === undefined ? '' : ` at item ${event.itemKey}`;
}

/** One timeline line per event, as the web app's run view shows it. */
export function describeEvent(event: RunEvent): string {
  const at = `#${String(event.seq).padStart(3, ' ')}`;
  switch (event.type) {
    case 'run.started':
      return `${at} run started: ${event.workflow}, bundle ${event.bundleHash.slice(0, 12)}…, persona ${event.persona}`;
    case 'run.parked':
      return `${at} run parked: waiting for ${event.reason}${waitAt(event)}`;
    case 'run.resumed':
      return `${at} run resumed${waitAt(event)}`;
    case 'run.completed':
      return `${at} run completed, cost ${usd(event.costMicroUsd)}`;
    case 'run.failed':
      return `${at} run FAILED: ${event.error.code}: ${event.error.message}`;
    case 'run.cancelled':
      return `${at} run cancelled: ${event.reason}`;
    case 'step.started':
      return `${at} step ${where(event)} started (${event.kind}, attempt ${event.attempt})`;
    case 'step.completed':
      return `${at} step ${where(event)} completed${event.port === undefined ? '' : ` through "${event.port}"`}`;
    case 'step.failed':
      return `${at} step ${where(event)} failed: ${event.error.code}: ${event.error.message}`;
    case 'step.retried':
      return `${at} step ${where(event)} retried (attempt ${event.attempt}) after ${event.cause.code}`;
    case 'model.called':
      return `${at} model ${event.modelId} (${event.modelRole}${event.fallback ? ', FALLBACK' : ''}) in ${where(event)}: ${event.inputTokens} in / ${event.outputTokens} out tokens, ${event.latencyMs} ms, ${usd(event.costMicroUsd)}`;
    case 'tool.called': {
      const denial =
        event.decision === 'denied'
          ? ` DENIED${event.reading === undefined ? '' : `: ${event.reading}`}${event.determiningPolicies === undefined ? '' : ` [${event.determiningPolicies.join(', ')}]`}`
          : ' allowed';
      const ledger = event.ledgerState === undefined ? '' : `, ledger ${event.ledgerState}`;
      return `${at} tool ${event.tool} (${event.lane} lane) in ${where(event)}:${denial}, outcome ${event.outcome}${ledger}, ${event.latencyMs} ms`;
    }
    case 'approval.requested':
      return `${at} approval requested ${event.approvalId} for ${where(event)}, role ${event.requiredRole}, expires ${event.expiresAt}`;
    case 'approval.decided':
      return `${at} approval ${event.approvalId} decided: ${event.verdict} by ${event.decidedBy}`;
    case 'approval.expired':
      return `${at} approval ${event.approvalId} expired${event.escalatedTo === undefined ? '' : `, escalated to ${event.escalatedTo}`}`;
    case 'compensation.started':
      return `${at} compensation of ${where(event)} started: ${event.tool}`;
    case 'compensation.completed':
      return `${at} compensation of ${where(event)}: ${event.outcome}`;
    case 'context.queried':
      return `${at} context queried in ${where(event)} as ${event.ref.persona}, ontology ${event.ref.ontologyVersion}, ${event.latencyMs} ms`;
  }
}
