// Per-kind validators of the history tier, generated from the registry (lib/history/kinds.ts). A validator returns the first problem as one
// line (`"field" must ...`, never the value's text) or null. The checks follow docs/HISTORY.md: required fields, types, enums, ids, times,
// nested shapes; a field the kind does not declare is refused (extensions go under `x`).
import { HISTORY_VERSION, KINDS } from './kinds.ts';
import type { Field, Row, Ty } from './kinds.ts';

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const X_KEY = /^[a-z][a-z0-9_-]*\.[A-Za-z0-9_.-]+$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const MAX_ID = 1024;

/** Whether `v` is an ISO 8601 UTC time with `Z` naming a real calendar date and time. */
export const isTime = (v: unknown): boolean => {
  if (typeof v !== 'string') return false;
  const m = TIME_RE.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h < 24 && mi < 60 && s < 60;
};
const isDate = (v: unknown): boolean => {
  const m = typeof v === 'string' ? DATE_RE.exec(v) : null;
  if (!m) return false;
  const [y, mo, d] = [m[1], m[2], m[3]].map(Number) as [number, number, number], t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): boolean => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && !CONTROL.test(v);

/** The problem with `v` as a `ty`, or null. `at` is the field path used in the message. */
function problemOf(ty: Ty, v: unknown, at: string): string | null {
  if (typeof ty === 'string') {
    switch (ty) {
      case 'string': return typeof v !== 'string' ? `"${at}" must be a string` : v === '' ? `"${at}" must not be an empty string (leave it out or use null)` : null;
      case 'text': return typeof v === 'string' ? null : `"${at}" must be a string`;
      case 'integer': return Number.isSafeInteger(v) ? null : `"${at}" must be a whole number`;
      case 'number': return typeof v === 'number' && Number.isFinite(v) ? null : `"${at}" must be a number`;
      case 'boolean': return typeof v === 'boolean' ? null : `"${at}" must be true or false`;
      case 'time': return isTime(v) ? null : `"${at}" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z`;
      case 'when': return isTime(v) || isDate(v) ? null : `"${at}" must be an ISO 8601 UTC time or a date such as 2026-11-04`;
      case 'id': return isId(v) ? null : `"${at}" must be an id (a non-empty string without control characters, at most ${MAX_ID} characters)`;
      case 'person': return isId(v) && String(v).startsWith('person:') ? null : `"${at}" must be a person id such as person:jane-doe`;
      case 'map': return isObj(v) ? null : `"${at}" must be an object`;
      default: return null; // any
    }
  }
  if ('enum' in ty) return typeof v === 'string' && ty.enum.includes(v) ? null : `"${at}" must be one of ${ty.enum.join(', ')}`;
  if ('list' in ty) {
    if (!Array.isArray(v)) return `"${at}" must be a list`;
    for (let i = 0; i < v.length; i++) { const p = problemOf(ty.list, v[i], `${at}[${i}]`); if (p) return p; }
    return null;
  }
  return isObj(v) ? fieldsProblem(ty.obj, v, at) : `"${at}" must be an object`;
}

/** The first problem among `fields` of `o` (required present, types right), then any field `fields` does not declare. `base` prefixes nested paths. */
function fieldsProblem(fields: readonly Field[], o: Record<string, unknown>, base: string, known: readonly string[] = []): string | null {
  const path = (n: string): string => (base ? `${base}.${n}` : n);
  for (const x of fields) {
    const v = o[x.name];
    if (v === undefined || v === null) { if (x.req) return `"${path(x.name)}" is required`; continue; }
    const p = problemOf(x.ty, v, path(x.name));
    if (p) return p;
  }
  const names = new Set([...fields.map((x) => x.name), ...known]);
  for (const k of Object.keys(o)) if (!names.has(k)) return base ? `unknown field "${path(k)}"` : `unknown field "${k}" (an extension goes under "x" as "<namespace>.<name>")`;
  return null;
}

const SRC: readonly Field[] = [{ name: 'system', ty: 'string', req: true }, { name: 'tenant', ty: 'string' }, { name: 'native_id', ty: 'string' }, { name: 'url', ty: 'string' }, { name: 'conv', ty: 'string' }, { name: 'field_ids', ty: 'any' }];

export interface ValidateOpts {
  /** A row as an adapter hands it to the writer: `seen`, `first_seen` and `h` are the writer's to set and must not be present. */
  draft?: boolean;
}

/** The first problem of a row of `kind`, or null. The row is checked in this order: the envelope, the kind's fields, the id rule, unknown fields. */
export function validateRow(kind: string, row: unknown, opts: ValidateOpts = {}): string | null {
  const def = KINDS.get(kind);
  if (!def) return `unknown kind "${String(kind).slice(0, 40)}"`;
  if (!isObj(row)) return 'a row must be a JSON object';
  if (row.v !== HISTORY_VERSION) return `"v" must be ${HISTORY_VERSION}`;
  if (row.kind !== kind) return `"kind" must be "${kind}"`;
  if (!isId(row.id)) return '"id" must be a non-empty string without control characters';
  if (row.src === undefined || row.src === null) return '"src" is required';
  const src = problemOf({ obj: SRC }, row.src, 'src');
  if (src) return src;
  for (const k of ['seen', 'first_seen', 'h']) {
    if (opts.draft) { if (row[k] !== undefined) return `"${k}" is set by the writer: leave it out`; continue; }
    if (row[k] === undefined || row[k] === null) return `"${k}" is required`;
    if (k === 'h' ? typeof row.h !== 'string' || !HASH_RE.test(row.h) : !isTime(row[k])) return k === 'h' ? '"h" must be sha256: followed by 64 hex digits' : `"${k}" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z`;
  }
  if (row.gone !== undefined && row.gone !== null && !isTime(row.gone)) return '"gone" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z';
  if (row.x !== undefined && row.x !== null) {
    if (!isObj(row.x)) return '"x" must be an object';
    for (const k of Object.keys(row.x)) if (!X_KEY.test(k)) return `"x.${k.slice(0, 40)}" must be named <namespace>.<name>`;
  }
  const bad = fieldsProblem(def.fields, row, '', ['v', 'kind', 'id', 'src', 'seen', 'first_seen', 'h', 'gone', 'x']);
  if (bad) return bad;
  return def.checkId(row as Row);
}
