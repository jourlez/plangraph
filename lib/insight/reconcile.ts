// Reconciliation of a load against what the source itself reports: ok only when loaded equals expected minus the known exclusions.
// Pure. Exclusions are data (a moved or deleted Jira key, a disabled repository), each with a reason, never code.

/** A known, explained difference. `key` names one item; without a key, `count` (default 1) is a number of items not named (a count-only exclusion). */
export interface Exclusion { key?: string; count?: number; reason: string }
export type Side = number | readonly string[];

export interface SetResult { ok: boolean; missing: string[]; extra: string[]; excluded: string[]; unusedExclusions: string[] }
export interface ReconcileResult {
  ok: boolean;
  /** Items the source reports, after exclusions. */
  expected: number;
  /** Items loaded. */
  actual: number;
  /** Expected (after exclusions) and not loaded; empty when only counts were given. */
  missing: string[];
  /** Loaded and not expected (an excluded key that was loaded counts here); empty when only counts were given. */
  extra: string[];
  /** The exclusions that explained something (in the expected side). */
  excluded: Exclusion[];
  /** missing and extra together, sorted: the keys nobody explained. */
  unexplained: string[];
  /** One precise sentence per problem; empty when ok. */
  messages: string[];
}

/** Natural order (ACME-9 before ACME-10), independent of locale: digit runs compare as numbers, everything else by code unit. */
function natural(a: string, b: string): number {
  const x = a.match(/\d+|\D+/g) ?? [], y = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i] as string, q = y[i] as string;
    if (p === q) continue;
    const dp = /^\d/.test(p), dq = /^\d/.test(q);
    if (dp && dq) {
      const np = p.replace(/^0+(?=\d)/, ''), nq = q.replace(/^0+(?=\d)/, ''); // exact for any length: no float rounding
      if (np.length !== nq.length) return np.length - nq.length;
      return np !== nq ? (np < nq ? -1 : 1) : p.length - q.length;
    }
    return p < q ? -1 : 1;
  }
  return x.length - y.length;
}
const sorted = (s: Iterable<string>): string[] => [...new Set(s)].sort(natural);
const SHOW = 10;
const list = (keys: string[]): string => (keys.length <= SHOW ? keys.join(', ') : `${keys.slice(0, SHOW).join(', ')} and ${keys.length - SHOW} more`);
const noun = (n: number): string => (n === 1 ? 'key' : 'keys');

/**
 * Key sets: `missing` = (expected minus excluded) minus actual; `extra` = actual minus (expected minus excluded), so an excluded key that was loaded anyway is extra.
 * `excluded` = exclusions that were in expected; `unusedExclusions` = exclusions that were not (reported, never a failure). All lists in natural order.
 */
export function reconcileSets(expected: Iterable<string>, actual: Iterable<string>, exclusions: Iterable<string>): SetResult {
  const exp = new Set(expected), act = new Set(actual), ex = new Set(exclusions);
  const effective = new Set([...exp].filter((k) => !ex.has(k)));
  const missing = sorted([...effective].filter((k) => !act.has(k))), extra = sorted([...act].filter((k) => !effective.has(k)));
  return { ok: missing.length === 0 && extra.length === 0, missing, extra, excluded: sorted([...ex].filter((k) => exp.has(k))), unusedExclusions: sorted([...ex].filter((k) => !exp.has(k))) };
}

function checkCount(n: number, what: string): void {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`${what} count must be a non-negative integer: ${n}`);
}

/**
 * Compares what a load produced (`loaded`) with what the source reports (`expected`), each a count or a list of keys, minus `exclusions`.
 * With two key lists the difference is named key by key. With a count on either side only the counts are compared and the message does the arithmetic.
 */
export function reconcile(loaded: Side, expected: Side, exclusions: readonly Exclusion[] = []): ReconcileResult {
  for (const e of exclusions) {
    if (typeof e.reason !== 'string' || e.reason.trim() === '') throw new RangeError('every exclusion needs a reason');
    if (e.count !== undefined && (!Number.isInteger(e.count) || e.count < 1)) throw new RangeError(`exclusion count must be a positive integer: ${e.count}`);
  }
  if (typeof loaded === 'number') checkCount(loaded, 'loaded');
  if (typeof expected === 'number') checkCount(expected, 'expected');
  const base = { missing: [] as string[], extra: [] as string[], unexplained: [] as string[], messages: [] as string[] };

  if (typeof loaded !== 'number' && typeof expected !== 'number') {
    const byKey = new Map<string, Exclusion>();
    for (const e of exclusions) if (e.key !== undefined) byKey.set(e.key, e);
    const r = reconcileSets(expected, loaded, byKey.keys());
    const messages: string[] = [];
    if (r.missing.length) messages.push(`${r.missing.length} expected ${noun(r.missing.length)} not loaded: ${list(r.missing)}`);
    if (r.extra.length) messages.push(`${r.extra.length} loaded ${noun(r.extra.length)} not expected: ${list(r.extra)}`);
    for (const k of r.extra) { const e = byKey.get(k); if (e) messages.push(`${k} is excluded (${e.reason}) but was loaded`); }
    const unnamed = exclusions.filter((e) => e.key === undefined);
    const excluded = [...r.excluded.map((k) => byKey.get(k) as Exclusion), ...unnamed];
    return { ok: r.ok, expected: new Set(expected).size - r.excluded.length, actual: new Set(loaded).size, missing: r.missing, extra: r.extra, excluded, unexplained: sorted([...r.missing, ...r.extra]), messages };
  }

  const exp = typeof expected === 'number' ? expected : new Set(expected).size, act = typeof loaded === 'number' ? loaded : new Set(loaded).size;
  const dropped = exclusions.reduce((n, e) => n + (e.key !== undefined ? 1 : (e.count ?? 1)), 0);
  const want = exp - dropped;
  const ok = act === want;
  const messages = ok ? [] : [`expected ${exp} from the source, minus ${dropped} excluded = ${want}; loaded ${act}: ${Math.abs(act - want)} ${act < want ? 'fewer' : 'more'} than expected (keys unknown: only counts were given)`];
  return { ...base, ok, expected: want, actual: act, excluded: [...exclusions], messages };
}
