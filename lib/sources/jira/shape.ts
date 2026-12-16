// lib/sources/jira/shape.ts: small readers for untrusted Jira JSON. Every read tests the value at run time; nothing here throws on a bad shape.
import type { IdentityObservation } from '../port.ts';

export type Rec = Record<string, unknown>;
export const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
export const rec = (v: unknown): Rec => (isRec(v) ? v : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const recs = (v: unknown): Rec[] => arr(v).filter(isRec);
/** A non-empty string, else undefined. */
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** A string or a number as a non-empty string (Jira ids arrive as either). */
export const idStr = (v: unknown): string | undefined => (typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v));
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const int = (v: unknown): number | undefined => (Number.isSafeInteger(v) ? (v as number) : undefined);
/** An own property (an answer that lacks `toString` must not read Object.prototype.toString). */
export const own = (o: Rec, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** A Jira time ("2026-03-02T09:00:00.000+0000", with or without the colon in the offset) as an ISO UTC time with Z; undefined when it is not a time. */
export function iso(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const ms = Date.parse(v.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
/** A date ("2026-04-01") or a time as the `time` type wants it. */
export function isoDay(v: unknown): string | undefined {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return iso(`${v}T00:00:00.000Z`);
  return iso(v);
}

/** Drops undefined and null members (a missing value is absent, never null or empty). */
export function compact<T extends Rec>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null) delete o[k];
  return o;
}

/** The identity observation of a Jira user object, or undefined when it names nobody. */
export function observationOf(u: unknown): IdentityObservation | undefined {
  const r = rec(u), name = str(r.displayName), id = str(r.accountId) ?? str(r.key) ?? str(r.name), email = str(r.emailAddress);
  if (!name && !id && !email) return undefined;
  return compact({ system: 'tracker', name, email, id }) as IdentityObservation;
}

/** `ACME-12` -> project `ACME`. */
export const projectOfKey = (key: string): string => key.slice(0, key.lastIndexOf('-'));
export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]*$/;
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
