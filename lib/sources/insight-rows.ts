// History rows for the insight side of a source run: `source_run` (one per source per run, aggregated over its units), `open_item` (the merged register, lib/insight/openitems.ts)
// and `person` (the identity pass), and the reverse: reading them back as the plain types lib/insight uses. Pure: no file, no clock.
// Rows written here have the source system `plangraph`. An open item row remembers which source and unit found it in `x["insight.source"]` and `x["insight.unit"]`, so a later run
// closes only the items its own source looked at again (mergeOpenItems `covers`), and `x["insight.closed_at"]` keeps the close date the schema has no field for.
import { createHash } from 'node:crypto';
import { HISTORY_VERSION } from '../history/index.ts';
import type { Row } from '../history/index.ts';
import { reconcile } from '../insight/reconcile.ts';
import type { Exclusion } from '../insight/reconcile.ts';
import { OPEN_ITEM_CLASSES } from '../insight/openitems.ts';
import type { InsightOpenItem, OpenItemClass, OpenItemDraft as InsightDraft } from '../insight/openitems.ts';
import type { SourceRunInput } from '../insight/coverage.ts';
import type { Person } from '../insight/identity.ts';
import type { HistoryRowDraft, OpenItemDraft, PutResult, SourceRun } from './port.ts';
import type { IdentityPolicy } from './config.ts';
import type { StoredObservation } from './identity-store.ts';

const PLANGRAPH_SRC = Object.freeze({ system: 'plangraph' });
type Draft = HistoryRowDraft;

export interface UnitRun { unit: string; run: SourceRun | null; delta: boolean; error?: string }
interface Written extends PutResult { gone: number }
export interface Aggregate {
  fetched: number; written: Written; errors: string[]; mode: 'full' | 'delta';
  /** what the adapters left out of the units in `counted` (named, never silently dropped) */
  excluded: string[];
  /** the units that read in full and reported their own count: what the source said and what those units loaded (a delta read is not compared, it reads only part) */
  counted?: { expected: number; actual: number };
}

/** One source's units folded into one run summary. `mode` is delta when any unit read only what changed. */
export function aggregate(units: readonly UnitRun[], gone: ReadonlyMap<string, number>): Aggregate {
  const out: Aggregate = { fetched: 0, written: { added: 0, changed: 0, same: 0, gone: 0 }, errors: [], excluded: [], mode: 'full' };
  let expected = 0, actual = 0, counted = 0;
  for (const u of units) {
    if (u.error !== undefined) out.errors.push(`${u.unit}: ${u.error}`);
    if (u.run === null) continue;
    out.fetched += u.run.fetched;
    out.written.added += u.run.written.added; out.written.changed += u.run.written.changed; out.written.same += u.run.written.same;
    out.errors.push(...u.run.errors);
    if (u.delta) out.mode = 'delta';
    if (u.run.expected !== undefined && !u.delta) { expected += u.run.expected; actual += u.run.fetched; counted++; out.excluded.push(...u.run.excluded); }
  }
  out.written.gone = [...gone.values()].reduce((n, x) => n + x, 0);
  if (counted > 0) out.counted = { expected, actual };
  return out;
}

const excluded = (a: Aggregate): Exclusion[] => (a.excluded.length === 0 ? [] : [{ count: a.excluded.length, reason: `left out by the source adapter: ${a.excluded.slice(0, 3).join('; ').slice(0, 300)}${a.excluded.length > 3 ? `; and ${a.excluded.length - 3} more` : ''}` }]);

/** The reconciliation of an aggregate (null when the source gave no count, or the run was a delta read): what it loaded against what the source reported, minus what the adapter left out. */
export function reconcileOf(a: Aggregate): { expected: number; actual: number; exclusions: Exclusion[]; ok: boolean; messages: string[] } | null {
  if (a.counted === undefined) return null;
  const ex = excluded(a), r = reconcile(a.counted.actual, a.counted.expected, ex);
  return { expected: a.counted.expected, actual: a.counted.actual, exclusions: ex, ok: r.ok, messages: r.messages };
}

export function sourceRunRow(source: string, started: string, finished: string, version: string, a: Aggregate): Draft {
  const rec = reconcileOf(a);
  return {
    v: HISTORY_VERSION, kind: 'source_run', id: `run:${source}:${started}`, src: PLANGRAPH_SRC, source, started, finished, mode: a.mode, tool: { name: 'plangraph', version },
    counts: { fetched: a.fetched, added: a.written.added, changed: a.written.changed, gone: a.written.gone },
    ...(rec !== null ? { reconcile: { expected: rec.expected, actual: rec.actual, exclusions: rec.exclusions, ok: rec.ok } } : {}),
    ...(a.errors.length > 0 ? { errors: a.errors.map((e) => e.slice(0, 500)).slice(0, 50) } : {}),
  };
}

export function sourceRunInput(r: Row): SourceRunInput | null {
  if (typeof r.id !== 'string' || typeof r.source !== 'string' || typeof r.started !== 'string' || (r.mode !== 'full' && r.mode !== 'delta')) return null;
  const counts = r.counts as SourceRunInput['counts'], rec = r.reconcile as { expected?: number; actual?: number; exclusions?: Exclusion[]; ok: boolean } | undefined;
  return {
    id: r.id, source: r.source, started: r.started, finished: typeof r.finished === 'string' ? r.finished : r.started, mode: r.mode,
    ...(counts !== undefined && counts !== null ? { counts } : {}),
    ...(rec !== undefined && rec !== null ? { reconcile: { expected: rec.expected ?? 0, actual: rec.actual ?? 0, exclusions: rec.exclusions ?? [], ok: rec.ok } } : {}),
    ...(Array.isArray(r.errors) ? { errors: r.errors.filter((e): e is string => typeof e === 'string') } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------- open items
const DEFAULT_NEED: Readonly<Record<OpenItemClass, string>> = Object.freeze({
  access: 'read access for the signed-in account', unverified: 'human confirmation', conflict: 'a human decision', gap: 'a source that shows it', limit: 'a larger limit or a narrower scope',
});
/** An adapter's open item as the insight register wants it (a missing `needs` gets the usual need of its class). */
export const insightDraft = (d: OpenItemDraft): InsightDraft => ({ class: d.class, subject: d.subject, text: d.text, needs: d.needs !== undefined && d.needs.trim() !== '' ? d.needs : DEFAULT_NEED[d.class] });

export interface Origin { source: string; unit: string }
export interface StoredItem { item: InsightOpenItem; origin: Origin | null }

/** The open items on record, from the `open_item` rows (a row that is not a valid item is ignored). */
export function readOpenItems(rows: readonly Row[]): StoredItem[] {
  const out: StoredItem[] = [];
  for (const r of rows) {
    if (typeof r.id !== 'string' || typeof r.text !== 'string' || typeof r.subject !== 'string' || typeof r.opened !== 'string' || !(OPEN_ITEM_CLASSES as readonly string[]).includes(r.class as string) || (r.status !== 'open' && r.status !== 'closed')) continue;
    const x = (r.x ?? {}) as Record<string, unknown>;
    out.push({
      item: { id: r.id, class: r.class as OpenItemClass, text: r.text, needs: typeof r.needs === 'string' ? r.needs : '', subject: r.subject, opened: r.opened, owner: typeof r.owner === 'string' ? r.owner : null, status: r.status, closed_reason: typeof r.closed_reason === 'string' ? r.closed_reason : null, closed_at: typeof x['insight.closed_at'] === 'string' ? x['insight.closed_at'] : null },
      origin: typeof x['insight.source'] === 'string' ? { source: x['insight.source'], unit: typeof x['insight.unit'] === 'string' ? x['insight.unit'] : '' } : null,
    });
  }
  return out;
}

export function openItemRow(item: InsightOpenItem, origin: Origin | null): Draft {
  const x: Record<string, string> = {};
  if (origin !== null) { x['insight.source'] = origin.source; if (origin.unit !== '') x['insight.unit'] = origin.unit; }
  if (item.closed_at !== null) x['insight.closed_at'] = item.closed_at;
  return {
    v: HISTORY_VERSION, kind: 'open_item', id: item.id, src: PLANGRAPH_SRC, class: item.class, text: item.text, needs: item.needs, subject: item.subject, opened: item.opened, status: item.status,
    ...(item.owner !== null ? { owner: item.owner } : {}), ...(item.closed_reason !== null ? { closed_reason: item.closed_reason } : {}), ...(Object.keys(x).length > 0 ? { x } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------- people
const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8);
/** The slug of an identity key (`git:ana@x.example`) without the identifier in it: the system and the hash `scrubber` puts in its place (`git-1a2b3c4d`). */
export const hashedSlug = (key: string): string => { const i = key.indexOf(':'); return `${key.slice(0, i)}-${hash(key.slice(i + 1).toLowerCase())}`; };

/** Replaces every identifier the observations hold (emails, logins, ids and the identity keys made of them) in `text` by `#<8 hex of its hash>`: the same text always gives the same result, and the identifier is not in it. */
export function scrubber(observations: readonly StoredObservation[]): (text: string) => string {
  const secrets = new Map<string, string>();
  for (const o of observations) {
    for (const v of [o.email, o.login, o.id]) if (v !== undefined && v.trim().length >= 3) secrets.set(v.trim().toLowerCase(), `#${hash(v.trim().toLowerCase())}`);
    const anchor = o.id?.trim() ?? o.login?.trim().toLowerCase() ?? o.email?.trim().toLowerCase();
    if (anchor !== undefined && anchor.length >= 3) secrets.set(`${o.system}:${anchor.toLowerCase()}`, `${o.system}:#${hash(anchor.toLowerCase())}`);
  }
  const ordered = [...secrets.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  if (ordered.length === 0) return (t) => t;
  const re = new RegExp(ordered.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  return (t) => t.replace(re, (m) => secrets.get(m.toLowerCase()) ?? m);
}

export function personRow(id: string, p: Person, policy: IdentityPolicy, scrub: (s: string) => string): Draft {
  const keep = policy.storeIdentifiers, say = (s: string): string => (keep ? s : scrub(s));
  const systems = [...new Set(p.refs.map((r) => r.slice(0, r.indexOf(':'))))].sort();
  const merges = p.merges.map((m) => ({ class: m.class, evidence: m.evidence, ...(keep ? { a: m.a, b: m.b } : {}) }));
  return {
    v: HISTORY_VERSION, kind: 'person', id, src: PLANGRAPH_SRC, display_name: say(p.display_name), aliases: p.aliases.map(say), bot: p.bot,
    ...(keep && p.identifiers.length > 0 ? { identifiers: p.identifiers.map((i) => ({ system: i.system, id_kind: i.id_kind, value: i.value })) } : {}),
    x: { 'identity.ownership': p.ownership, 'identity.external': p.external, 'identity.systems': systems, ...(merges.length > 0 ? { 'identity.merges': merges } : {}) },
  };
}

export const unattributedRow = (id: string): Draft => ({ v: HISTORY_VERSION, kind: 'person', id, src: PLANGRAPH_SRC, display_name: 'Unattributed', aliases: [], bot: false, x: { 'identity.ownership': false, 'identity.external': false } });
