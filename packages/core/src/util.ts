import { createHash, randomUUID } from 'node:crypto';

export const newId = (): string => randomUUID();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID_RE.test(s);

/** Deterministic JSON serialisation (sorted keys) used for hashing definitions and frozen actions. */
export function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const o = v as Record<string, unknown>;
  return (
    '{' +
    Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(o[k]))
      .join(',') +
    '}'
  );
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const hashOf = (v: unknown): string => sha256(stableStringify(v));

const SECRET_KEY_RE = /(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)/i;

/** Removes anything that looks like a credential before data reaches logs, traces, audit or model context. */
export function redactSecrets<T>(v: T, depth = 0): T {
  if (v === null || typeof v !== 'object') return v;
  // Fail safe: structures deeper than we inspect are dropped, not passed through unredacted.
  if (depth > 12) return '[TRUNCATED]' as unknown as T;
  if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactSecrets(val, depth + 1);
  }
  return out as T;
}

/** Value-based scrubbing: replaces any occurrence of a known secret value, whatever key it hides under. */
export function scrubKnownSecrets<T>(v: T, secrets: string[], depth = 0): T {
  const needles = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
  if (!needles.length) return v;
  if (depth > 12) return '[TRUNCATED]' as unknown as T;
  if (typeof v === 'string') {
    let s: string = v;
    for (const n of needles) s = s.split(n).join('[REDACTED]');
    return s as unknown as T;
  }
  if (Array.isArray(v)) return v.map((x) => scrubKnownSecrets(x, needles, depth + 1)) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = scrubKnownSecrets(val, needles, depth + 1);
    return out as T;
  }
  return v;
}

export const estimateTokens =(s: string): number => Math.ceil((s ?? '').length / 4);

export function truncate(s: string, max = 2000): string {
  return s.length > max ? s.slice(0, max) + `…[+${s.length - max} chars]` : s;
}

export function deepClone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Node timers overflow above 2^31-1 ms (~24.8 days) and fire after 1 ms; long waits are durable timers, not this. */
const MAX_TIMER_MS = 2_147_483_647;

export async function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), Math.min(Math.max(ms, 1), MAX_TIMER_MS));
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Extract a JSON value from model text (handles ```json fences and leading prose). */
export function parseJsonLoose(text: string): unknown {
  const trimmed = (text ?? '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
