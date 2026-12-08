import type { EgressChannel, ResolvedTool } from './types';

/**
 * Egress containment (ADR-0036). An action that sends data to a destination chosen at run time (an e-mail
 * recipient, a chat channel, an HTTP host) is checked against the tenant's egress rules before credentials are
 * read or anything is sent. This is the "external communication" leg of the lethal trifecta: an agent that read
 * a hostile document cannot mail the data it can see to an address the tenant never approved.
 *
 * Pure functions only: the rule store and the decision on what to do (enforce or monitor) live in the platform.
 */

export const EGRESS_CHANNELS: readonly EgressChannel[] = ['email', 'chat', 'http'];

export interface EgressTarget {
  channel: EgressChannel;
  /** normalised destinations: lower-case e-mail addresses, channel names, or host[:port] */
  destinations: string[];
  /** set when a destination field could not be parsed: the call is refused rather than guessed */
  invalid?: string;
}

/** "Jane <jane@x.example>, ops@y.example; z@w.example" → ["jane@x.example", "ops@y.example", "z@w.example"] */
export function parseEmailList(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(/[,;]/)
    .map((part) => {
      const angle = /<([^>]+)>/.exec(part);
      return (angle ? angle[1] : part).trim().toLowerCase();
    })
    .filter(Boolean);
}

const EMAIL = /^[^\s@]+@([a-z0-9-]+\.)+[a-z0-9-]+$/;

/** Destinations of one call, or null when the action has no run-time destination. */
export function egressTarget(tool: ResolvedTool, input: Record<string, unknown>): EgressTarget | null {
  const spec = tool.action.egress;
  if (!spec) return null;
  if (spec.channel === 'http') {
    const base = String(tool.connection.config.baseUrl ?? '');
    try {
      return { channel: 'http', destinations: [new URL(String(input.path ?? ''), base).host.toLowerCase()] };
    } catch {
      return { channel: 'http', destinations: [], invalid: 'request URL could not be parsed' };
    }
  }
  const out: string[] = [];
  for (const field of spec.fields ?? []) {
    const v = input[field];
    if (v === undefined || v === null || v === '') continue;
    if (spec.channel === 'email') {
      const list = parseEmailList(v);
      const bad = list.find((a) => !EMAIL.test(a));
      if (bad) return { channel: 'email', destinations: out, invalid: `"${bad}" in ${field} is not an e-mail address` };
      out.push(...list);
    } else {
      out.push(String(v).trim().toLowerCase());
    }
  }
  return { channel: spec.channel, destinations: [...new Set(out)] };
}

function glob(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value);
}

/**
 * First rule that admits a destination, or null.
 *   email: "bergmann.example" (that domain), "*.bergmann.example" (its subdomains), "ops@x.example" (one address)
 *   chat:  "#ocean-import-ops", "#ops-*"
 *   http:  "api.carrier.example", "*.carrier.example", "api.carrier.example:8443"
 *   "*" admits everything on that channel: an explicit, audited opt-out.
 */
export function matchEgress(channel: EgressChannel, destination: string, patterns: string[]): string | null {
  const d = destination.toLowerCase();
  for (const raw of patterns) {
    const p = raw.toLowerCase();
    if (p === '*') return raw;
    if (channel === 'email') {
      const target = p.includes('@') ? d : d.slice(d.lastIndexOf('@') + 1);
      if (glob(p, target)) return raw;
    } else if (glob(p, d)) {
      return raw;
    }
  }
  return null;
}

/** Validation for patterns an administrator enters; returns an error message or null. */
export function validateEgressPattern(channel: EgressChannel, pattern: string): string | null {
  const p = pattern.trim().toLowerCase();
  if (!p) return 'pattern is required';
  if (p.length > 200) return 'pattern is too long';
  if (p === '*') return null;
  if (/\s/.test(p)) return 'pattern must not contain spaces';
  if (channel === 'email') {
    if (p.includes('@')) return /^[^@*]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(p) ? null : 'use a full address (ops@example.com) or a domain (example.com, *.example.com)';
    return /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]+$/.test(p) ? null : 'use a domain such as example.com or *.example.com';
  }
  if (channel === 'chat') return /^[#@]?[a-z0-9._*-]+$/.test(p) ? null : 'use a channel name such as #ocean-import-ops';
  return /^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+(:\d{1,5})?$/.test(p) ? null : 'use a host such as api.example.com or *.example.com';
}
