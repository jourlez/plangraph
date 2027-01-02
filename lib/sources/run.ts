// The run of source adapters (docs/sources/INGEST.md): for each prepared source, plan its units, load them through the history sink, then fold what happened into the insight
// tier: one `source_run` row per source, the merged `open_item` register, the identity pass (`person` rows, person id renames across the rows), the coverage report and
// a fresh index. This module holds no knowledge of the CLI, of config, of trust or of any real service: it is given prepared sources, a clock and a few callbacks.
// A unit that throws or reports errors never stops the others; its errors go into the source run, and nothing it did not read completely is marked gone (the adapters' own rule).
import { pool } from '../pool.ts';
import { KIND_NAMES, readHistory } from '../history/index.ts';
import type { HistoryCtx, Row } from '../history/index.ts';
import { historyLookup } from '../history/lookup.ts';
import { validateRow } from '../history/validate.ts';
import { oneLine } from '../sanitize.ts';
import { buildCoverage, renderCoverageMarkdown } from '../insight/coverage.ts';
import type { CountRow } from '../insight/coverage.ts';
import { mergeOpenItems } from '../insight/openitems.ts';
import type { InsightOpenItem, OpenItemDraft as InsightDraft } from '../insight/openitems.ts';
import { historySink } from './history-sink.ts';
import type { HistorySink, Source, SourceContext, SourceRun, SourceUnit } from './port.ts';
import type { IdentityPolicy } from './config.ts';
import { UNATTRIBUTED } from './identity-store.ts';
import type { IdentityStore } from './identity-store.ts';
import { aggregate, insightDraft, openItemRow, personRow, readOpenItems, reconcileOf, scrubber, sourceRunInput, sourceRunRow, unattributedRow } from './insight-rows.ts';
import type { Aggregate, Origin, UnitRun } from './insight-rows.ts';
import { applyRenames, namedPeople } from './rewrite.ts';
import { unplanned } from './unplanned.ts';
import { linkMentions } from './mentions.ts';

/** A source ready to run: built from config and trust by the caller. */
export interface Prepared {
  id: string;
  source: Source;
  /** true when this unit read only what changed since a stored watermark (asked after the load, with its run, or null when it threw) */
  isDelta(unit: SourceUnit, run: SourceRun | null): boolean;
  /** lines to print first: targets this source was not allowed to read (not trusted), each with the command that trusts it; each counts as a refusal */
  refusals?: readonly string[];
  /** what the settings leave out of a full read (a start date, a query), as a sentence that names the setting: people outside it are never seen */
  filter?: string;
  /** a line to print first: the scope this source reads */
  note?: string;
  /** called after a unit loaded without throwing: the caller stores the next watermark */
  after?(unit: SourceUnit, run: SourceRun): void;
}
/** A source that did not run: not configured, not trusted (the command exits 4) or not usable here (no credential, no site address: exit 3). `lines` are the commands that fix it. */
export interface Skipped { skipped: string; kind: 'unconfigured' | 'refused' | 'unavailable'; lines?: string[] }
export interface Step { id: string; prepare(): Promise<Prepared | Skipped> }

export interface IngestInput {
  dir: string;
  now: () => Date;
  steps: readonly Step[];
  /** only the units with these ids (of any source) */
  units?: readonly string[];
  /** true when `steps` holds every source plangraph has, each over its configured scope: only such a run can have seen everybody */
  allSources?: boolean;
  dryRun: boolean;
  identity: IdentityStore;
  policy: IdentityPolicy;
  /** the plangraph version, recorded in `source_run.tool` */
  version: string;
  /** writes the coverage report; returns the path it wrote (for the summary) */
  writeCoverage(markdown: string): string;
  /** called once after the last write: the caller saves its caches and rebuilds the index */
  finish(): void | Promise<void>;
  say(line: string): void;
}

interface UnitSummary { id: string; label: string; fetched: number; expected?: number; written?: { added: number; changed: number; same: number }; errors: number; openItems: number; mode: 'full' | 'delta' }
interface SourceSummary {
  source: string; mode: 'full' | 'delta'; units: UnitSummary[]; fetched: number; written: Aggregate['written']; errors: string[]; openItems: number;
  reconcile: { ok: boolean; expected: number; actual: number; messages: string[] } | null;
}
export interface IngestResult {
  dryRun: boolean;
  sources: SourceSummary[];
  /** the units a dry run would load, per source */
  planned: Array<{ source: string; units: SourceUnit[] }>;
  skipped: Array<{ source: string; reason: string; kind: Skipped['kind']; lines: string[] }>;
  /** targets of a source that ran which were not trusted, with the trust line of each */
  refusals: Array<{ source: string; line: string }>;
  identity: { people: number; identities: number; renames: number; rows: number; split: number } | null;
  coverage: string | null;
  /** nothing but the run log changed */
  unchanged: boolean;
  /** units that threw or reported errors, and sources whose count does not match what the source reports */
  failed: number;
  /** no unit of any source matched `units`, and every source could say so (none failed to plan, was refused or was not usable) */
  noUnit: boolean;
  /** the ids of `units` that no source has, when another of them was found and loaded; empty when a source could not say (see `unsure`) */
  missing: string[];
  /** the ids of `units` that were not found while a source that may have them failed to plan, was refused or was not usable */
  unsure: string[];
}

interface Found { draft: InsightDraft; origin: Origin }
const same = (n: Aggregate['written']): boolean => n.added === 0 && n.changed === 0 && n.gone === 0;

function countingSink(inner: HistorySink, gone: Map<string, number>, unit: string): HistorySink {
  return {
    put: (kind, rows, o) => inner.put(kind, rows, o),
    existingIds: (kind, prefix, lane) => inner.existingIds(kind, prefix, lane),
    stored: (kind, ids) => inner.stored(kind, ids),
    async markGone(kind, ids, at) { const n = await inner.markGone(kind, ids, at); gone.set(unit, (gone.get(unit) ?? 0) + n); return n; },
  };
}

const MAX_WHY = 4; // reasons named in the notice of an incomplete identity cache
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);

export async function runIngest(input: IngestInput): Promise<IngestResult> {
  const { dir, now, say } = input, ctx: HistoryCtx = dir;
  const sink = historySink(ctx), replace = historySink(ctx, { mergeKinds: [] });
  const sctx: SourceContext = { now, person: (o) => input.identity.person(o) };
  const result: IngestResult = { dryRun: input.dryRun, sources: [], planned: [], skipped: [], refusals: [], identity: null, coverage: null, unchanged: true, failed: 0, noUnit: false, missing: [], unsure: [] };
  const found: Found[] = [], covered = new Map<string, { full: boolean; units: Set<string> }>(), unseen: Array<{ source: string; unit: string; item: NonNullable<SourceRun['unseen']> }> = [];
  const only = input.units === undefined ? undefined : new Set(input.units), hit = new Set<string>();
  // who may not have been seen (for the identity pass): what was planned per source, and why a unit or a source was not read whole
  const planned = new Map<string, readonly string[]>(), unread: string[] = [];
  let dataChanged = false, planFailed = false;

  for (const step of input.steps) {
    const prepared = await step.prepare();
    if ('skipped' in prepared) {
      result.skipped.push({ source: step.id, reason: prepared.skipped, kind: prepared.kind, lines: prepared.lines ?? [] });
      if (prepared.kind === 'unconfigured') planned.set(step.id, []); else unread.push(`${step.id}: ${prepared.kind === 'refused' ? 'not trusted' : 'not usable'}`);
      continue;
    }
    for (const line of prepared.refusals ?? []) result.refusals.push({ source: step.id, line });
    if (prepared.refusals?.length) unread.push(`${step.id}: a target is not trusted`);
    if (prepared.note !== undefined) say(prepared.note);
    const started = now().toISOString();
    let units: SourceUnit[];
    try { units = await prepared.source.plan(sctx, input.units); } catch (e) {
      result.failed++; planFailed = true; unread.push(`${step.id}: could not plan`);
      if (!input.dryRun) {
        const a = aggregate([{ unit: 'plan', run: null, delta: false, error: msg(e) }], new Map());
        await replace.put('source_run', [sourceRunRow(step.id, started, now().toISOString(), input.version, a)], { seen: started, source: 'plangraph', unit: step.id, complete: false });
        result.sources.push({ source: step.id, mode: 'full', units: [], fetched: 0, written: a.written, errors: a.errors, openItems: 0, reconcile: null });
        dataChanged = true;
      } else say(`${step.id}: could not plan: ${msg(e)}`);
      continue;
    }
    planned.set(step.id, units.map((u) => u.id));
    if (prepared.filter !== undefined) unread.push(`${step.id}: ${prepared.filter}`);
    const wanted = only === undefined ? units : units.filter((u) => only.has(u.id));
    for (const u of wanted) hit.add(u.id);
    if (input.dryRun) {
      for (const u of wanted) if (u.error !== undefined) { result.failed++; say(`${step.id}: could not plan ${u.id}: ${u.error}`); }
      result.planned.push({ source: step.id, units: wanted.filter((u) => u.error === undefined) });
      continue;
    }
    if (wanted.length === 0) continue;

    const runs: UnitRun[] = [], summaries: UnitSummary[] = [], gone = new Map<string, number>(), loadedUnits = new Set<string>();
    let failedUnits = 0;
    // loaded together when the source allows it, then recorded in the order of the plan, so the outcome does not depend on which finished first
    const loads = await pool(wanted, prepared.source.concurrency ?? 1, async (unit) => {
      if (unit.error !== undefined) return { error: new Error(unit.error) };
      try { return { run: await prepared.source.load(unit, countingSink(sink, gone, unit.id), sctx) }; } catch (error) { return { error }; }
    });
    for (const [i, unit] of wanted.entries()) {
      let delta = false;
      try {
        const loaded = loads[i] as (typeof loads)[number];
        if (!('run' in loaded)) throw loaded.error;
        const run = loaded.run;
        delta = prepared.isDelta(unit, run);
        runs.push({ unit: unit.id, run, delta });
        prepared.after?.(unit, run);
        if (!delta) loadedUnits.add(unit.id); // a delta read does not look at everything: it may not repeat an item a full read found, so it closes nothing
        if (run.unseen !== undefined) unseen.push({ source: step.id, unit: unit.id, item: run.unseen });
        for (const d of run.openItems) found.push({ draft: insightDraft(d), origin: { source: step.id, unit: unit.id } });
        if (run.errors.length > 0) { failedUnits++; result.failed++; }
        const why = run.errors.length > 0 ? 'failed' : run.openItems.some((d) => d.class === 'access') ? 'access was denied' : run.complete === false ? 'not read completely' : delta ? 'only what changed was read' : undefined;
        if (why !== undefined) unread.push(`${step.id} ${unit.id}: ${why}`);
        summaries.push({ id: unit.id, label: unit.label, fetched: run.fetched, ...(run.expected !== undefined ? { expected: run.expected } : {}), written: run.written, errors: run.errors.length, openItems: run.openItems.length, mode: delta ? 'delta' : 'full' });
      } catch (e) {
        failedUnits++; result.failed++; unread.push(`${step.id} ${unit.id}: failed`);
        runs.push({ unit: unit.id, run: null, delta, error: msg(e) });
        summaries.push({ id: unit.id, label: unit.label, fetched: 0, errors: 1, openItems: 0, mode: delta ? 'delta' : 'full' });
      }
    }
    covered.set(step.id, { full: only === undefined && failedUnits === 0 && !runs.some((r) => r.delta), units: loadedUnits });
    const agg = aggregate(runs, gone), rec = reconcileOf(agg);
    if (rec !== null && !rec.ok) { result.failed++; unread.push(`${step.id}: the count does not match`); }
    if (!same(agg.written)) dataChanged = true;
    await replace.put('source_run', [sourceRunRow(step.id, started, now().toISOString(), input.version, agg)], { seen: started, source: 'plangraph', unit: step.id, complete: false });
    result.sources.push({ source: step.id, mode: agg.mode, units: summaries, fetched: agg.fetched, written: agg.written, errors: agg.errors, openItems: runs.reduce((n, r) => n + (r.run?.openItems.length ?? 0), 0), reconcile: rec === null ? null : { ok: rec.ok, expected: rec.expected, actual: rec.actual, messages: rec.messages } });
  }

  if (only !== undefined) {
    const answered = !planFailed && result.refusals.length === 0 && result.skipped.every((s) => s.kind === 'unconfigured');
    if (hit.size === 0 && answered) { result.noUnit = true; return result; }
    result[answered ? 'missing' : 'unsure'] = [...only].filter((id) => !hit.has(id));
  }
  if (input.dryRun || result.sources.length === 0) return result;

  // ---- the identity pass: people, and the person ids that changed
  const at = now().toISOString();
  // documents name repositories and resources, whichever source ran last brought them
  const linked = await linkMentions(ctx, replace, at);
  if (linked.added + linked.changed + linked.gone > 0) dataChanged = true;
  const before = new Set(await replace.existingIds('person', 'person:'));
  const pass = input.identity.pass(input.policy, before), state = input.identity.state();
  const scrub = scrubber(state.observations);
  const persons = [...pass.persons].map(([id, p]) => personRow(id, p, input.policy, scrub));
  if (pass.unattributed) persons.push(unattributedRow(UNATTRIBUTED));
  const put = await replace.put('person', persons, { seen: at, source: 'plangraph', unit: 'identity', complete: true });
  // a graph with people and no observations (the cache was deleted, or the repository was just cloned) knows only whom this run saw: until a run reads every source in full, a
  // person is gone only when the pass says who they became, and no identity item is closed
  let partial = input.identity.incomplete(before.size > 0, false);
  if (partial) {
    const why = input.allSources !== true || only !== undefined ? ['this run was not `ingest source all` without --unit and --root'] : [...unread, ...unplanned(ctx, planned)];
    partial = input.identity.incomplete(true, why.length === 0);
    if (partial) say(`identity: the local cache does not hold everybody the graph names, so nobody is marked gone for not being seen; \`plangraph ingest source all --full\` settles it when it reads everything. Not this time: ${why.slice(0, MAX_WHY).map((w) => oneLine(w, 120)).join('; ')}${why.length > MAX_WHY ? `; and ${why.length - MAX_WHY} more` : ''}`);
  }
  // a person this run did not see is not gone while a row still names them: a source keeps only a recent part of some records (deployments, pipeline runs), which the graph keeps for good
  const keep = new Set(persons.map((p) => p.id)), unseenPeople = partial ? new Set<string>() : new Set([...before].filter((id) => !keep.has(id) && !pass.renames.has(id)));
  const named = namedPeople(ctx, unseenPeople), vanished = [...before].filter((id) => !keep.has(id) && (pass.renames.has(id) || (unseenPeople.has(id) && !named.has(id))));
  const gone = vanished.length > 0 ? await replace.markGone('person', vanished, at) : 0;
  const rewritten = await applyRenames(ctx, replace, pass.renames, at);
  if (put.added + put.changed + gone + rewritten.rows > 0) dataChanged = true;
  covered.set('identity', { full: !partial, units: new Set() });
  for (const d of pass.result.openItems) found.push({ draft: { class: d.class, subject: scrub(d.subject), text: scrub(d.text), needs: d.needs }, origin: { source: 'identity', unit: '' } });
  for (const old of pass.split) found.push({ draft: { class: 'gap', subject: `identity-split:${old}`, text: `rows that name ${old} may belong to more than one person, because identities that were one person are now kept apart`, needs: 'a full reload of the sources (plangraph ingest source all --full)' }, origin: { source: 'identity', unit: '' } });
  result.identity = { people: pass.persons.size, identities: Object.keys(state.resolved).length, renames: pass.renames.size, rows: rewritten.rows, split: pass.split.length };

  // ---- open items: what this run found, merged with the register
  const stored = readOpenItems(readHistory(ctx, 'open_item')), originOf = new Map<string, Origin | null>(stored.map((s) => [s.item.id, s.origin]));
  const drafts = new Map<string, Found>();
  for (const f of found) {
    const bad = validateRow('open_item', { v: 1, kind: 'open_item', id: 'x', src: { system: 'plangraph' }, class: f.draft.class, text: f.draft.text, needs: f.draft.needs, subject: f.draft.subject, opened: at, status: 'open' }, { draft: true });
    if (bad === null) drafts.set(`${f.draft.class}\0${f.draft.subject}`, f); else say(`warning: an open item (${f.draft.class}) was left out: ${bad}`);
  }
  const mergedItems = mergeOpenItems(stored.map((s) => s.item), [...drafts.values()].map((f) => f.draft), at, {
    covers: (item: InsightOpenItem) => { const o = originOf.get(item.id); if (o === null || o === undefined || unseen.some((u) => u.source === o.source && u.unit === o.unit && u.item(item))) return false; const c = covered.get(o.source); return c !== undefined && (c.full || c.units.has(o.unit)); },
  });
  const itemRows = mergedItems.map((item) => {
    const f = [...drafts.values()].find((d) => d.draft.class === item.class && d.draft.subject === item.subject);
    return openItemRow(item, f?.origin ?? originOf.get(item.id) ?? null);
  });
  const oi = await replace.put('open_item', itemRows, { seen: at, source: 'plangraph', unit: 'open-items', complete: false });
  if (oi.added + oi.changed > 0) dataChanged = true;

  // ---- coverage (the live rows per kind and source: counted from the index for the shards it holds unchanged, streamed for the others; the open items and the run log are
  // small kinds, one shard each or one per source and year, read whole)
  const runs = (readHistory(ctx, 'source_run') as Row[]).map(sourceRunInput).filter((r): r is NonNullable<typeof r> => r !== null);
  const counts: CountRow[] = [], lookup = historyLookup(ctx);
  for (const kind of KIND_NAMES) for (const [source, e] of lookup.liveBySystem(kind)) counts.push({ kind, source, count: e.count, as_of: e.seen.slice(0, 10) });
  const model = buildCoverage(runs, counts, mergedItems);
  result.coverage = input.writeCoverage(renderCoverageMarkdown(model));
  result.unchanged = !dataChanged;
  await input.finish();
  return result;
}
