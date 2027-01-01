// lib/secrets/redact.ts: replaces secrets in text and in history rows before they are stored (docs/HISTORY.md, Secrets). Pure. Nothing of a removed value is
// kept: no copy, no hash, no length.
import { MARKER_HEAD, markerOf, RULES } from './rules.ts';

export interface Redacted { text: string; rules: string[] }
export interface Finding { kind: string; id: string; field: string; rule: string }

const ANY_HINT = [...new Set(RULES.flatMap((r) => r.hint))];

/** The removed values of one run, to find where they are repeated without the words that identified them: held in memory only, never stored or printed. */
export type Known = Map<string, string>;
/** What the writers of one process have identified so far. */
export const RUN: Known = new Map();

// Only a value that cannot be a word or a name is looked for elsewhere: a plain word used as a password is also the name of things.
const distinctive = (v: string): boolean => /^[A-Za-z]{5,}\d{3,}$/.test(v) || v.length >= 8 && /[A-Za-z]/.test(v) && ((/\d/.test(v) && ((/[a-z]/.test(v) && /[A-Z]/.test(v)) || v.length >= 16)) || /[!@#$%^&*+=?~]/.test(v));
const ALNUM = /[A-Za-z0-9]/;

const ANY = new WeakMap<Known, { size: number; re: RegExp }>();
/** One expression for all known values: most texts hold none, and this says so in one pass. */
function anyOf(known: Known): RegExp {
  let have = ANY.get(known);
  if (have?.size !== known.size) { have = { size: known.size, re: new RegExp([...known.keys()].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')) }; ANY.set(known, have); }
  return have.re;
}

/** Replaces every place a known value stands on its own (not inside a longer word). */
function follow(text: string, known: Known): Redacted {
  const rules: string[] = [];
  let out = text;
  if (!anyOf(known).test(text)) return { text, rules };
  for (const [value, rule] of known) {
    for (let at = out.indexOf(value); at >= 0; at = out.indexOf(value, at + 1)) {
      const end = at + value.length;
      if ((ALNUM.test(value.charAt(0)) && ALNUM.test(out.charAt(at - 1))) || (ALNUM.test(value.charAt(value.length - 1)) && ALNUM.test(out.charAt(end)))) continue;
      out = `${out.slice(0, at)}${markerOf(rule)}${out.slice(end)}`;
      rules.push(rule);
    }
  }
  return { text: out, rules };
}

/** `text` with every secret replaced by its marker, and the rule of each replacement. A text without a finding comes back as it was. */
export function redactText(text: string, known?: Known): Redacted {
  const rules: string[] = [];
  if (text.length < 8) return { text, rules };
  let lower = text.toLowerCase();
  if (!ANY_HINT.some((h) => lower.includes(h))) return known?.size ? follow(text, known) : { text, rules };
  let out = text;
  const take = (rule: string, value: string): string => {
    const bare = value.replace(/^["']|["']$/g, '');
    if (distinctive(bare)) known?.set(bare, rule);
    rules.push(rule);
    return markerOf(rule);
  };
  const kept = (value: string): boolean => value.startsWith(MARKER_HEAD.slice(0, -2));
  for (const rule of RULES) {
    if (!rule.hint.some((h) => lower.includes(h))) continue;
    const before = out;
    if (rule.spans) {
      for (const [from, to] of [...rule.spans(out)].reverse()) if (!kept(out.slice(from, to))) out = `${out.slice(0, from)}${take(rule.name, out.slice(from, to))}${out.slice(to)}`;
    } else {
      out = out.replace(rule.re as RegExp, (...args: unknown[]) => {
        const match = args[0] as string, last = args[args.length - 1], groups = typeof last === 'object' && last !== null ? (last as { v?: string }) : undefined;
        const value = groups?.v ?? match;
        if (kept(value) || (rule.accept && !rule.accept(value, args[args.length - (groups ? 2 : 1)] as string))) return match;
        const at = match.lastIndexOf(value);
        return `${match.slice(0, at)}${take(rule.name, value)}${match.slice(at + value.length)}`;
      });
    }
    if (out !== before) lower = out.toLowerCase();
  }
  if (!known?.size) return { text: out, rules };
  const more = follow(out, known);
  return { text: more.text, rules: [...rules, ...more.rules] };
}

// identifiers, hashes and times of the envelope: changing one would break links between rows, and none holds free text
const KEPT = new Set(['id', 'kind', 'h', 'h_content', 'sha', 'from', 'to', 'repo', 'path', 'seen', 'first_seen', 'gone']);

function walk(v: unknown, field: string, change: (text: string) => Redacted, found: (field: string, rule: string) => void): unknown {
  if (typeof v === 'string') { const r = change(v); for (const rule of r.rules) found(field, rule); return r.rules.length ? r.text : v; }
  if (Array.isArray(v)) { let changed = false; const out = v.map((e) => { const n = walk(e, field, change, found); changed ||= n !== e; return n; }); return changed ? out : v; }
  if (typeof v !== 'object' || v === null) return v;
  let out: Record<string, unknown> | undefined;
  for (const [k, e] of Object.entries(v)) {
    if (k === 'id' || k === 'sha' || (field === '' && KEPT.has(k))) continue;
    const n = walk(e, field === '' ? k : `${field}.${k}`, change, found);
    if (n !== e) { out ??= { ...(v as Record<string, unknown>) }; out[k] = n; }
  }
  return out ?? v;
}

export interface RedactedRows<T> { rows: T[]; findings: Finding[] }

/** Rows with their secrets replaced (the same object for a row that has none) and what was found: never a removed value. A value identified in one row is also
 * removed where another row only repeats it. A changed row loses `h_content`: a hash of the text as it was would let a guess at the value be checked. */
export function redactRows<T extends Readonly<Record<string, unknown>>>(kind: string, rows: readonly T[], known: Known = new Map()): RedactedRows<T> {
  const findings: Finding[] = [];
  const pass = (row: T, change: (text: string) => Redacted): T => walk(row, '', change, (field, rule) => { findings.push({ kind, id: String(row.id), field, rule }); }) as T;
  const first = rows.map((row) => pass(row, (t) => redactText(t, known)));
  const out = first.map((row, i) => {
    const again = known.size ? pass(row, (t) => follow(t, known)) : row;
    if (again === rows[i] || !('h_content' in again)) return again;
    const { h_content: _, ...rest } = again;
    return rest as unknown as T;
  });
  return { rows: out, findings };
}

export function redactRow<T extends Readonly<Record<string, unknown>>>(kind: string, row: T, known?: Known): { row: T; findings: Finding[] } {
  const r = redactRows(kind, [row], known);
  return { row: r.rows[0] as T, findings: r.findings };
}

const MARKER = /\[secret removed: [a-z ]+\]/;
const GAP = 200;
// What stands where a marker stood is held back only when it could be a secret on its own: an edit to ordinary words must be stored. With blanks in it, one
// of its words has to look the part too, or ordinary prose with a digit or a mark in it would pass.
const secretLike = (v: string): boolean => {
  const bare = v.replace(/^["']|["']$/g, '');
  return distinctive(bare) && (!/\s/.test(bare) || bare.split(/\s+/).some((w) => distinctive(w) || (/\d/.test(w) && /[!@#$%^&*+=?~]/.test(w))));
};
/** Whether `now` is `stored` with a value where each marker stands. */
function fills(stored: string, now: string): boolean {
  const parts = stored.split(new RegExp(MARKER.source, 'g')), head = parts[0] as string;
  if (parts.length < 2 || !now.startsWith(head)) return false;
  let at = head.length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i] as string, last = i === parts.length - 1;
    const next = last ? (now.endsWith(part) ? now.length - part.length : -1) : part === '' ? at + 1 : now.indexOf(part, at + 1);
    if (next <= at || next - at > GAP || now.slice(at, next).includes('\n') || !secretLike(now.slice(at, next))) return false;
    at = next + part.length;
  }
  return at === now.length;
}

/** `now`, the source read again, with the markers of `stored` kept where only a removed value tells them apart: a value that stands without its context is
 * not recognized on its own, and reading it again must not put it back. Ordinary words in that place are an edit and are taken. Nothing about the value is
 * needed or kept. */
export function keepRemoved(stored: unknown, now: unknown): unknown {
  if (typeof now === 'string') return typeof stored === 'string' && stored !== now && fills(stored, now) ? stored : now;
  if (Array.isArray(now)) {
    if (!Array.isArray(stored)) return now;
    const idOf = (e: unknown): unknown => (typeof e === 'object' && e !== null ? (e as { id?: unknown }).id : undefined);
    const byId = new Map(stored.flatMap((e) => (idOf(e) === undefined ? [] : [[idOf(e), e] as const])));
    let changed = false;
    const out = now.map((e, i) => { const n = keepRemoved(idOf(e) === undefined ? stored[i] : byId.get(idOf(e)), e); changed ||= n !== e; return n; });
    return changed ? out : now;
  }
  if (typeof now !== 'object' || now === null || typeof stored !== 'object' || stored === null) return now;
  let out: Record<string, unknown> | undefined;
  for (const [k, e] of Object.entries(now)) {
    const n = keepRemoved((stored as Record<string, unknown>)[k], e);
    if (n !== e) { out ??= { ...(now as Record<string, unknown>) }; out[k] = n; }
  }
  return out ?? now;
}
