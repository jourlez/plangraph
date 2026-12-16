// The run of source adapters (lib/sources/run.ts) with fake sources: the run log, reconciliation, the open item register (what a run may close), delta reads, failures, --unit, the
// dry run, and the pieces it is built from (lib/sources/insight-rows.ts, lib/sources/state.ts). No file but a temp graph, no network, no CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHistory } from '../lib/history/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { OpenItemDraft, Source, SourceRun, SourceUnit } from '../lib/sources/port.ts';
import { identityStore } from '../lib/sources/identity-store.ts';
import { aggregate, openItemRow, readOpenItems, reconcileOf, sourceRunInput, sourceRunRow } from '../lib/sources/insight-rows.ts';
import { runIngest } from '../lib/sources/run.ts';
import type { IngestInput, Prepared, Skipped, Step } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { SAMPLES } from './helpers/history-gen.ts';

type Json = Record<string, any>;
const T = (n: number): string => `2026-12-15T1${n}:00:00.000Z`;
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-run-')); fs.writeFileSync(path.join(d, 'format.json'), '{}'); return d; };
const POLICY = { storeIdentifiers: false, config: {}, overrides: {} };

interface Behaviour { units?: string[]; items?: Record<string, OpenItemDraft[]>; throws?: string[]; errors?: Record<string, string[]>; expected?: Record<string, number>; fetched?: Record<string, number>; planThrows?: boolean; excluded?: Record<string, string[]>; delta?: string[]; author?: Record<string, string> }
function fake(id: string, b: Behaviour = {}): { step: Step; source: Source; loads: string[] } {
  const loads: string[] = [];
  const source: Source = {
    id, kinds: ['work_item'],
    async plan() { if (b.planThrows) throw new Error('403 on the project list'); return (b.units ?? ['u1']).map((u): SourceUnit => ({ id: u, label: u })); },
    async load(unit, sink, ctx): Promise<SourceRun> {
      loads.push(unit.id);
      if (b.throws?.includes(unit.id)) throw new Error(`boom in ${unit.id}`);
      const author = b.author?.[unit.id] === undefined ? undefined : ctx.person({ system: 'git', name: b.author[unit.id] as string, email: `${(b.author[unit.id] as string).toLowerCase().replace(/ /g, '.')}@acme.example` });
      const { seen: _s, first_seen: _f, h: _h, ...base } = SAMPLES.work_item as Record<string, unknown>;
      const row = { ...base, id: `${id}:${unit.id.toUpperCase()}-1`, src: { system: id }, tracker: id, project: unit.id.toUpperCase(), key: `${unit.id.toUpperCase()}-1`, assignee: undefined, reporter: undefined, ...(author !== undefined ? { assignee: author } : {}) };
      const w = await sink.put('work_item', [row as never], { seen: ctx.now().toISOString(), source: id, unit: unit.id, complete: false });
      return { source: id, unit: unit.id, fetched: b.fetched?.[unit.id] ?? 1, written: w, ...(b.expected?.[unit.id] !== undefined ? { expected: b.expected[unit.id] as number } : {}), excluded: b.excluded?.[unit.id] ?? [], openItems: b.items?.[unit.id] ?? [], errors: b.errors?.[unit.id] ?? [] };
    },
  };
  const prepared: Prepared = { id, source, isDelta: (u) => b.delta?.includes(u.id) ?? false };
  return { step: { id, prepare: async () => prepared }, source, loads };
}
const skip = (id: string, s: Skipped): Step => ({ id, prepare: async () => s });
const access = (subject: string): OpenItemDraft => ({ class: 'access', subject, text: `no access to ${subject}`, needs: 'Reader' });

interface Run { dir: string; lines: string[]; go(steps: Step[], over?: Partial<IngestInput>): ReturnType<typeof runIngest>; rows(kind: string): Json[] }
function rig(): Run {
  const dir = graph(), lines: string[] = [], clock = { n: 0 }, store = identityStore();
  return {
    dir, lines,
    go: (steps, over = {}) => runIngest({ dir, now: () => new Date(T(Math.min(9, clock.n++))), steps, dryRun: false, identity: store, policy: POLICY, version: '9.9.9', writeCoverage: () => 'coverage.md', finish() {}, say: (l) => lines.push(l), ...over }),
    rows: (kind) => readHistory(dir, kind) as Json[],
  };
}

test('a run writes the rows, one source_run row per source with its counts and version, and a person row for the people the adapters named', async () => {
  const r = rig(), a = fake('alpha', { units: ['u1', 'u2'], author: { u1: 'Ana Torres' }, expected: { u1: 1, u2: 1 } });
  const res = await r.go([a.step]);
  assert.equal(res.failed, 0, JSON.stringify(res.sources[0]?.errors));
  assert.deepEqual(a.loads, ['u1', 'u2']);
  const [run] = r.rows('source_run');
  assert.equal(run?.source, 'alpha');
  assert.deepEqual(run?.counts, { fetched: 2, added: 2, changed: 0, gone: 0 });
  assert.deepEqual(run?.tool, { name: 'plangraph', version: '9.9.9' });
  assert.equal(run?.mode, 'full');
  assert.deepEqual(run?.reconcile, { expected: 2, actual: 2, exclusions: [], ok: true });
  assert.equal(validateRow('source_run', run as never), null);
  assert.deepEqual(r.rows('person').map((p) => p.display_name), ['Ana Torres']);
  assert.equal(r.rows('work_item').find((w) => w.id === 'alpha:U1-1')?.assignee, 'person:ana-torres');
  assert.equal(res.identity?.people, 1);
});

test('reconciliation: a count that does not match is a failure named in the result; what the adapter left out is subtracted; a delta read is not compared', async () => {
  const r = rig();
  const bad = await r.go([fake('alpha', { units: ['u1'], expected: { u1: 3 } }).step]);
  assert.equal(bad.sources[0]?.reconcile?.ok, false);
  assert.equal(bad.failed, 1);
  assert.match(bad.sources[0]?.reconcile?.messages[0] ?? '', /expected 3 from the source, minus 0 excluded = 3; loaded 1/);
  const left = await r.go([fake('alpha', { units: ['u1'], expected: { u1: 3 }, excluded: { u1: ['two rows failed validation', 'x'] } }).step]);
  assert.equal(left.sources[0]?.reconcile?.ok, true, 'expected 3 minus 2 left out = 1 loaded');
  assert.equal(left.failed, 0);
  const delta = await r.go([fake('alpha', { units: ['u1'], expected: { u1: 30 }, delta: ['u1'] }).step]);
  assert.equal(delta.sources[0]?.reconcile, null);
  assert.equal(delta.sources[0]?.mode, 'delta');
  assert.equal(delta.failed, 0);
  const mixed = aggregate([{ unit: 'a', delta: false, run: { source: 's', unit: 'a', fetched: 4, expected: 4, written: { added: 4, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] } }, { unit: 'b', delta: true, run: { source: 's', unit: 'b', fetched: 1, expected: 99, written: { added: 1, changed: 0, same: 0 }, excluded: ['x'], openItems: [], errors: [] } }], new Map());
  assert.equal(mixed.mode, 'delta');
  assert.deepEqual(reconcileOf(mixed), { expected: 4, actual: 4, exclusions: [], ok: true, messages: [] }, 'only the unit read in full is compared');
});

test('open items: found items are opened once, an item the source stops reporting is closed as resolved, and only an item of a unit that was read in full again', async () => {
  const r = rig();
  const both = { u1: [access('s:u1')], u2: [access('s:u2')] };
  await r.go([fake('s', { units: ['u1', 'u2'], items: both }).step]);
  assert.deepEqual(r.rows('open_item').map((i) => [i.subject, i.status, i.x['insight.source'], i.x['insight.unit']]).sort(), [['s:u1', 'open', 's', 'u1'], ['s:u2', 'open', 's', 'u2']]);
  const opened = r.rows('open_item')[0]?.opened;
  // a second run of one unit: the other unit's item stays; the item it still reports keeps its opened date
  await r.go([fake('s', { units: ['u1', 'u2'], items: { u1: [access('s:u1')] } }).step], { unit: 'u1' });
  assert.deepEqual(r.rows('open_item').map((i) => i.status), ['open', 'open']);
  assert.equal(r.rows('open_item')[0]?.opened, opened);
  // a full run that no longer reports u2: closed as resolved
  await r.go([fake('s', { units: ['u1', 'u2'], items: { u1: [access('s:u1')] } }).step]);
  const closed = r.rows('open_item').find((i) => i.subject === 's:u2') as Json;
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closed_reason, 'resolved');
  assert.match(closed.x['insight.closed_at'], /^2026-12-15T/);
  // it comes back: reopened
  await r.go([fake('s', { units: ['u1', 'u2'], items: both }).step]);
  assert.equal(r.rows('open_item').find((i) => i.subject === 's:u2')?.status, 'open');
  // a unit that throws closes nothing of its own: u1 was read and no longer reports its item (closed), u2 failed (still open)
  await r.go([fake('s', { units: ['u1', 'u2'], throws: ['u2'] }).step]);
  assert.deepEqual(r.rows('open_item').map((i) => [i.subject, i.status]).sort(), [['s:u1', 'closed'], ['s:u2', 'open']], 'a failed read is not evidence that the item is gone');
  await r.go([fake('s', { units: ['u1', 'u2'], items: both }).step]);
  await r.go([fake('s', { units: ['u1', 'u2'], delta: ['u1', 'u2'] }).step]);
  assert.deepEqual(r.rows('open_item').map((i) => i.status), ['open', 'open'], 'a delta read does not look at everything');
  await r.go([fake('t', { units: ['x'], items: {} }).step]);
  assert.deepEqual(r.rows('open_item').map((i) => i.status), ['open', 'open'], 'another source never closes it');
});

test('a unit that throws or reports errors does not stop the others; its errors are in the run row; the run counts it as failed', async () => {
  const r = rig();
  const a = fake('s', { units: ['u1', 'u2', 'u3'], throws: ['u2'], errors: { u3: ['a page failed'] } });
  const res = await r.go([a.step]);
  assert.deepEqual(a.loads, ['u1', 'u2', 'u3']);
  assert.equal(res.failed, 2);
  assert.deepEqual(res.sources[0]?.errors, ['u2: boom in u2', 'a page failed']);
  assert.deepEqual(r.rows('source_run')[0]?.errors, ['u2: boom in u2', 'a page failed']);
  assert.equal(r.rows('work_item').length, 2);
});

test('a source whose plan fails gets a run row with the error and counts as failed; the other sources still run', async () => {
  const r = rig();
  const res = await r.go([fake('bad', { planThrows: true }).step, fake('ok').step]);
  assert.equal(res.failed, 1);
  assert.deepEqual(r.rows('source_run').map((x) => [x.source, x.errors?.[0]]), [['bad', 'plan: 403 on the project list'], ['ok', undefined]]);
});

test('--unit: only the unit asked for is loaded; one that is nowhere writes nothing', async () => {
  const r = rig(), a = fake('s', { units: ['u1', 'u2'] });
  const one = await r.go([a.step], { unit: 'u2' });
  assert.deepEqual(a.loads, ['u2']);
  assert.equal(one.noUnit, false);
  const dir = fs.readdirSync(r.dir).sort();
  const none = await r.go([fake('s', { units: ['u1'] }).step], { unit: 'nope' });
  assert.equal(none.noUnit, true);
  assert.deepEqual(fs.readdirSync(r.dir).sort(), dir);
  assert.equal(r.rows('source_run').length, 1);
});

test('a dry run plans and loads nothing', async () => {
  const r = rig(), a = fake('s', { units: ['u1', 'u2'] });
  const res = await r.go([a.step], { dryRun: true });
  assert.deepEqual(res.planned.map((p) => [p.source, p.units.map((u) => u.id)]), [['s', ['u1', 'u2']]]);
  assert.deepEqual(a.loads, []);
  assert.deepEqual(fs.readdirSync(r.dir), ['format.json']);
  const planFails = await r.go([fake('s', { planThrows: true }).step], { dryRun: true });
  assert.equal(planFails.failed, 1);
  assert.match(r.lines.join('\n'), /s: could not plan: 403 on the project list/);
  assert.deepEqual(fs.readdirSync(r.dir), ['format.json']);
});

test('a source that did not run is reported with its kind and the lines that fix it; targets refused inside a running source are carried', async () => {
  const r = rig();
  const prepared = (await fake('s').step.prepare()) as Prepared;
  const res = await r.go([skip('a', { skipped: 'not configured', kind: 'unconfigured' }), skip('b', { skipped: 'not trusted', kind: 'refused', lines: ['plangraph setup connect ado --org x'] }), { id: 's', prepare: async () => ({ ...prepared, refusals: ['refused azure:1: not trusted'] }) }]);
  assert.deepEqual(res.skipped.map((s) => [s.source, s.kind, s.lines]), [['a', 'unconfigured', []], ['b', 'refused', ['plangraph setup connect ado --org x']]]);
  assert.deepEqual(res.refusals, [{ source: 's', line: 'refused azure:1: not trusted' }]);
  assert.equal(res.sources.length, 1);
  const none = await r.go([skip('a', { skipped: 'x', kind: 'unavailable' })]);
  assert.deepEqual(none.sources, []);
  assert.equal(none.identity, null, 'nothing ran: no identity pass, nothing written');
});

test('an open item that is not a valid row is left out with a warning, never written', async () => {
  const r = rig();
  await r.go([fake('s', { items: { u1: [{ class: 'gap', subject: 'bad\u0001subject', text: 't', needs: 'n' }, access('s:ok')] } }).step]);
  assert.deepEqual(r.rows('open_item').map((i) => i.subject), ['s:ok']);
  assert.match(r.lines.join('\n'), /an open item \(gap\) was left out/);
});

test('a run that changes no data row says so; a run with new rows does not', async () => {
  const r = rig();
  const steps = (): Step[] => [fake('s', { units: ['u1'], items: { u1: [access('s:u1')] } }).step];
  assert.equal((await r.go(steps())).unchanged, false);
  // the same clock tick: the same rows, the same run row
  const rr = rig();
  const fixed = { now: () => new Date(T(1)) };
  await rr.go(steps(), fixed);
  assert.equal((await rr.go(steps(), fixed)).unchanged, true);
});

// ---------------------------------------------------------------------------------------------------------------- the pieces
test('source_run and open_item rows round-trip through the reader; a row that is not an item is ignored', () => {
  const a = aggregate([{ unit: 'u', delta: false, run: { source: 's', unit: 'u', fetched: 2, expected: 2, written: { added: 1, changed: 1, same: 0 }, excluded: [], openItems: [], errors: ['e'] } }], new Map([['u', 3]]));
  const row = sourceRunRow('s', T(1), T(2), '1.0.0', a);
  assert.equal(validateRow('source_run', row as never, { draft: true }), null);
  assert.deepEqual(row.counts, { fetched: 2, added: 1, changed: 1, gone: 3 });
  const input = sourceRunInput({ ...row, seen: T(1), first_seen: T(1), h: 'sha256:0' } as never);
  assert.deepEqual(input?.counts, { fetched: 2, added: 1, changed: 1, gone: 3 });
  assert.deepEqual(input?.errors, ['e']);
  assert.equal(sourceRunInput({ id: 'x' } as never), null);
  const item = { id: 'oi-access-1', class: 'access' as const, text: 't', needs: 'n', subject: 's', opened: T(1), owner: 'person:ana', status: 'closed' as const, closed_reason: 'resolved', closed_at: T(2) };
  const back = readOpenItems([openItemRow(item, { source: 'x', unit: 'u' }) as never, { id: 'junk' } as never, { ...openItemRow(item, null), class: 'nope' } as never]);
  assert.equal(back.length, 1);
  assert.deepEqual(back[0]?.item, item);
  assert.deepEqual(back[0]?.origin, { source: 'x', unit: 'u' });
  assert.equal(validateRow('open_item', openItemRow(item, { source: 'x', unit: 'u' }) as never, { draft: true }), null);
});

test('watermark store: reads answer nothing under --full, hits are recorded, a change is reported once, keys and values are bounded', () => {
  const raw = { v: 1, marks: { 'git:r': 'abc', 'jira:acme:project:A': '2026-01-01T00:00:00.000Z', 'bad\u0001key': 'x', ok: 5 } };
  const s = watermarkStore(raw, { full: false });
  assert.equal(s.get('git:r'), 'abc');
  assert.equal(s.hit('git:r'), true);
  assert.equal(s.hit('jira:acme:project:A'), false);
  assert.equal(s.peek('jira:acme:project:A'), '2026-01-01T00:00:00.000Z');
  assert.equal(s.peek('bad\u0001key'), undefined);
  assert.equal(s.changed(), null);
  s.set('git:r', 'abc');
  assert.equal(s.changed(), null, 'the same value is no change');
  s.set('git:r', 'def');
  assert.deepEqual(s.changed(), { v: 1, marks: { 'git:r': 'def', 'jira:acme:project:A': '2026-01-01T00:00:00.000Z' } });
  assert.throws(() => s.set('a\nb', 'x'), /not plain/);
  const full = watermarkStore(raw, { full: true });
  assert.equal(full.get('git:r'), undefined);
  assert.equal(full.peek('git:r'), undefined);
  assert.equal(full.hit('git:r'), false);
  full.set('git:r', 'new');
  assert.equal(full.changed()?.marks['git:r'], 'new');
  for (const junk of [null, 5, 'x', {}, { v: 2, marks: {} }, { v: 1, marks: 5 }]) assert.equal(watermarkStore(junk, { full: false }).changed(), null);
});
