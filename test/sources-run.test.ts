// The run of source adapters (lib/sources/run.ts) with fake sources: the run log, reconciliation, the open item register (what a run may close), delta reads, failures, --unit, the
// dry run, and the pieces it is built from (lib/sources/insight-rows.ts, lib/sources/state.ts). No file but a temp graph, no network, no CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHistory } from '../lib/history/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { IdentityObservation, OpenItemDraft, Source, SourceRun, SourceUnit } from '../lib/sources/port.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { identityStore, readIdentityState } from '../lib/sources/identity-store.ts';
import { aggregate, openItemRow, readOpenItems, reconcileOf, scrubber, sourceRunInput, sourceRunRow } from '../lib/sources/insight-rows.ts';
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
  await r.go([fake('s', { units: ['u1', 'u2'], items: { u1: [access('s:u1')] } }).step], { units: ['u1'] });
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
  const one = await r.go([a.step], { units: ['u2'] });
  assert.deepEqual(a.loads, ['u2']);
  assert.equal(one.noUnit, false);
  assert.deepEqual(one.missing, []);
  const dir = fs.readdirSync(r.dir).sort();
  const none = await r.go([fake('s', { units: ['u1'] }).step], { units: ['nope', 'nada'] });
  assert.equal(none.noUnit, true);
  assert.deepEqual(none.missing, []);
  assert.deepEqual(fs.readdirSync(r.dir).sort(), dir);
  assert.equal(r.rows('source_run').length, 1);
});

test('several units: the ones named load in one run, across sources, in the order of each plan; one that no source has is reported, and nothing is closed for the units not read', async () => {
  const r = rig(), both = { u1: [access('s:u1')], u3: [access('s:u3')] };
  await r.go([fake('s', { units: ['u1', 'u2', 'u3'], items: both }).step, fake('t', { units: ['t1', 't2'] }).step]);
  const s = fake('s', { units: ['u1', 'u2', 'u3'] }), t = fake('t', { units: ['t1', 't2'] }), asked: Array<readonly string[] | undefined> = [];
  const plan = s.source.plan.bind(s.source);
  s.source.plan = (ctx, only) => { asked.push(only); return plan(ctx, only); };
  const res = await r.go([s.step, t.step], { units: ['u3', 't2', 'u1', 'nope'] });
  assert.deepEqual(s.loads, ['u1', 'u3']);
  assert.deepEqual(t.loads, ['t2']);
  assert.deepEqual(asked, [['u3', 't2', 'u1', 'nope']], 'the source is told which units will load');
  assert.equal(res.noUnit, false);
  assert.deepEqual(res.missing, ['nope']);
  assert.deepEqual(res.sources.map((x) => [x.source, x.units.map((u) => u.id)]), [['s', ['u1', 'u3']], ['t', ['t2']]]);
  // u1 and u3 were read in full and report nothing now: their items close; a run of some units is never a full read of the source
  assert.deepEqual(r.rows('open_item').map((i) => [i.subject, i.status]).sort(), [['s:u1', 'closed'], ['s:u3', 'closed']]);
  const whole = await r.go([fake('s', { units: ['u1'] }).step]);
  assert.deepEqual(whole.missing, []);
});

test('--unit: a source whose plan failed is not a source without the unit: its error is reported, and the units it may have are not called missing', async () => {
  const r = rig();
  const alone = await r.go([fake('bad', { planThrows: true }).step], { units: ['u1'] });
  assert.equal(alone.noUnit, false);
  assert.deepEqual(alone.missing, []);
  assert.equal(alone.failed, 1);
  assert.deepEqual(alone.sources[0]?.errors, ['plan: 403 on the project list']);
  const ok = fake('ok', { units: ['u2'] }), beside = await r.go([fake('bad', { planThrows: true }).step, ok.step], { units: ['u1', 'u2'] });
  assert.deepEqual([beside.noUnit, beside.missing, beside.failed, ok.loads], [false, [], 1, ['u2']]);
  const refused = await r.go([skip('ado', { skipped: 'not trusted', kind: 'refused' })], { units: ['u1'] });
  assert.equal(refused.noUnit, false, 'a source that was not allowed to answer does not prove that the unit is not there');
  assert.deepEqual(refused.missing, []);
  const prepared = (await fake('s').step.prepare()) as Prepared, target = await r.go([{ id: 's', prepare: async () => ({ ...prepared, refusals: ['refused azure:1: not trusted'] }) }], { units: ['in-azure-1'] });
  assert.deepEqual([target.noUnit, target.missing, target.unsure], [false, [], ['in-azure-1']], 'the unit may belong to the target that was refused');
  assert.equal((await r.go([skip('ado', { skipped: 'no settings', kind: 'unconfigured' })], { units: ['u1'] })).noUnit, true);
});

test('a unit the plan could not look up is not loaded: its error is a failure of that unit alone, also in a dry run', async () => {
  const r = rig(), s = fake('s', { units: ['u1', 'u2'] }), plan = s.source.plan.bind(s.source);
  s.source.plan = async (ctx, only) => (await plan(ctx, only)).map((u) => (u.id === 'u1' ? { ...u, error: 'forbidden 403' } : u));
  const res = await r.go([s.step], { units: ['u1', 'u2', 'nope'] });
  assert.deepEqual(s.loads, ['u2']);
  assert.deepEqual([res.failed, res.missing, res.sources[0]?.errors], [1, ['nope'], ['u1: forbidden 403']]);
  const dry = await r.go([s.step], { units: ['u1', 'u2'], dryRun: true });
  assert.deepEqual([dry.failed, dry.noUnit, dry.planned.map((p) => p.units.map((u) => u.id))], [1, false, [['u2']]]);
  assert.match(r.lines.join('\n'), /s: could not plan u1: forbidden 403/);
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

// ---------------------------------------------------------------------------------------------------------------- the identity pass and failures of a run
/** A source that only names people: each unit of `people` is the list of observations its load asks the identity store about. */
function namers(id: string, people: Record<string, IdentityObservation[]>, over: { throwText?: unknown } = {}): Step {
  const source: Source = {
    id, kinds: ['person'],
    async plan() { return Object.keys(people).map((u): SourceUnit => ({ id: u, label: u })); },
    async load(unit, _sink, ctx): Promise<SourceRun> {
      if ('throwText' in over) throw over.throwText;
      for (const o of people[unit.id] ?? []) ctx.person(o);
      return { source: id, unit: unit.id, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    },
  };
  return { id, prepare: async () => ({ id, source, isDelta: () => false }) };
}

test('a person who stops existing after two identities merge is marked gone, never deleted', async () => {
  const r = rig();
  await r.go([namers('n', { u: [{ system: 'git', name: 'A. Torres', email: 'atorres@acme.example' }, { system: 'tracker', name: 'Zed Other', id: 'z' }] })], { policy: { ...POLICY, config: { domains: ['acme.example'] } } });
  assert.deepEqual(r.rows('person').map((p) => p.id).sort(), ['person:a-torres', 'person:zed-other']);
  const res = await r.go([namers('n', { u: [{ system: 'directory', name: 'Zed Other', email: 'atorres@acme.example', id: 'z' }] })], { policy: { ...POLICY, config: { domains: ['acme.example'] } } });
  assert.deepEqual(r.rows('person').filter((p) => p.gone === undefined).map((p) => p.id), ['person:zed-other']);
  assert.equal(typeof r.rows('person').find((p) => p.id === 'person:a-torres')?.gone, 'string', 'the person is kept as history, marked gone');
  assert.equal(res.identity?.people, 1);
  assert.equal(res.identity?.renames, 2);
  assert.equal(res.unchanged, false);
});

test('without the identity cache a partial run keeps the people and the identity items it did not see, and so do the runs after it, until everything is read again', async () => {
  const r = rig(), ana: IdentityObservation = { system: 'git', name: 'Ana Torres', email: 'ana@acme.example' }, ben: IdentityObservation = { system: 'git', name: 'Ben Okafor', email: 'ben@acme.example' };
  const names = (): string[] => r.rows('person').filter((p) => p.gone === undefined).map((p) => p.display_name).sort();
  const item = (): string => r.rows('open_item').find((i) => i.subject === 'identity-split:person:x')?.status;
  await r.go([namers('n', { a: [ana], b: [ben] })]);
  await historySink(r.dir, { mergeKinds: [] }).put('open_item', [openItemRow({ id: 'oi-gap-1', class: 'gap', text: 't', needs: 'n', subject: 'identity-split:person:x', opened: T(0), owner: null, status: 'open', closed_reason: null, closed_at: null }, { source: 'identity', unit: '' })], { seen: T(0), source: 'plangraph', unit: 'seed', complete: false });
  // the cache is gone; what the runs keep in it is read back as the command does
  let cache: unknown = null;
  const go = async (people: Record<string, IdentityObservation[]>, over: Partial<IngestInput>): Promise<void> => { const identity = identityStore(readIdentityState(cache)); await r.go([namers('n', people)], { identity, ...over }); cache = JSON.parse(JSON.stringify(identity.state())); };
  await go({ a: [ana], b: [ben] }, { units: ['a'], allSources: true });
  assert.deepEqual([names(), item()], [['Ana Torres', 'Ben Okafor'], 'open'], 'a run of one unit');
  assert.match(r.lines.join('\n'), /plangraph ingest source all --full/);
  await go({ a: [ana] }, { units: ['a'], allSources: true });
  assert.deepEqual([names(), item()], [['Ana Torres', 'Ben Okafor'], 'open'], 'the cache is there again, but holds only what one unit named');
  await go({ a: [ana] }, {});
  assert.deepEqual([names(), item()], [['Ana Torres', 'Ben Okafor'], 'open'], 'a run of one source of several');
  await go({ a: [ana] }, { allSources: true });
  assert.deepEqual([names(), item()], [['Ana Torres'], 'closed'], 'every source was read in full: who is not there is gone');
  assert.equal('partial' in (cache as object), false);
});

const ANA: IdentityObservation = { system: 'git', name: 'Ana Torres', email: 'ana@acme.example' }, BEN: IdentityObservation = { system: 'git', name: 'Ben Okafor', email: 'ben@acme.example' };
/** Ana (source g) and Ben (source h) are on record, the identity cache is gone, and a run of all sources that does not see Ben follows. */
async function unseenBen(steps: Step[], seed: (r: Run) => Promise<unknown> = async () => {}): Promise<{ live: string[]; partial: boolean; notice: string }> {
  const r = rig(), identity = identityStore();
  await r.go([namers('g', { a: [ANA] }), namers('h', { b: [BEN] })], { allSources: true });
  await seed(r);
  r.lines.length = 0;
  await r.go([namers('g', { a: [ANA] }), ...steps], { allSources: true, identity });
  return { live: r.rows('person').filter((p) => p.gone === undefined).map((p) => p.display_name).sort(), partial: identity.state().partial === true, notice: r.lines.find((l) => l.startsWith('identity:')) ?? '' };
}
const KEPT = ['Ana Torres', 'Ben Okafor'];

test('without the identity cache a run of all sources is not whole when one of them could not show everybody, and the notice names it', async () => {
  const h = (over: Partial<SourceRun> & { complete?: boolean }): Step => { const f = fake('h', { units: ['b'] }), load = f.source.load.bind(f.source); f.source.load = async (...a) => ({ ...(await load(...a)), ...over }); return f.step; };
  const cases: Array<[string, Step[], RegExp]> = [
    ['access denied, no error', [h({ openItems: [access('h:b')], errors: [] })], /h b: access was denied/],
    ['not read completely', [h({ complete: false })], /h b: not read completely/],
    ['a source that ran before and plans nothing', [fake('h', { units: [] }).step], /h: has history but nothing to read/],
    ['a source that ran before and is not configured now', [skip('h', { skipped: 'no settings', kind: 'unconfigured' })], /h: has history but nothing to read/],
    ['a source that is not usable', [skip('h', { skipped: 'no credential', kind: 'unavailable' })], /h: not usable/],
    ['a unit that failed', [fake('h', { units: ['b'], throws: ['b'] }).step], /h b: failed/],
    ['a plan that failed', [fake('h', { planThrows: true }).step], /h: could not plan/],
    ['a count that does not match', [fake('h', { units: ['b'], expected: { b: 9 } }).step], /h: the count does not match/],
    ['a configured filter', [{ id: 'h', prepare: async () => ({ ...((await fake('h', { units: ['b'] }).step.prepare()) as Prepared), filter: 'only what sources.h.since lets through is read' }) }], /h: only what sources\.h\.since lets through is read/],
    ['a delta read', [fake('h', { units: ['b'], delta: ['b'] }).step], /h b: only what changed was read/],
  ];
  for (const [name, steps, why] of cases) {
    const got = await unseenBen(steps);
    assert.deepEqual([got.live, got.partial], [KEPT, true], name);
    assert.match(got.notice, why, name);
  }
  assert.deepEqual(await unseenBen([fake('h', { units: ['b'] }).step, fake('never', { units: [] }).step, skip('off', { skipped: 'no settings', kind: 'unconfigured' })]), { live: ['Ana Torres'], partial: false, notice: '' }, 'everything was read: a source that never held anything is not in the way');
});

test('without the identity cache a repository or project with history that no source planned keeps the state incomplete', async () => {
  const put = (kind: string, rows: Json[]) => (r: Run): Promise<unknown> => historySink(r.dir, { mergeKinds: [] }).put(kind, rows.map(({ seen: _s, first_seen: _f, h: _h, ...x }) => x) as never, { seen: T(1), source: 'seed', unit: 'seed', complete: false });
  const S = SAMPLES as Record<string, Json>, h = (): Step => fake('h', { units: ['b'] }).step, repo = S.repo?.id as string, tail = repo.split('/').slice(2).join('/');
  const commits = async (r: Run): Promise<void> => { await put('repo', [S.repo as Json])(r); await put('commit_ref', [S.commit_ref as Json])(r); };
  const git = await unseenBen([h(), fake('git', { units: ['local/other'] }).step], commits);
  assert.deepEqual([git.live, git.partial], [KEPT, true]);
  assert.ok(git.notice.includes(`git ${repo}: has history but was not planned`), git.notice);
  assert.equal((await unseenBen([h(), fake('git', { units: [repo] }).step], commits)).partial, false);
  assert.equal((await unseenBen([h(), fake('git', { units: ['local/other'] }).step], put('repo', [S.repo as Json]))).partial, false, 'a repository known only from its server was never read by git');
  const pulls = put('pull_request', [S.pull_request as Json]);
  const ado = await unseenBen([h(), fake('ado', { units: ['project:proj1'] }).step], pulls);
  assert.equal(ado.partial, true);
  assert.ok(ado.notice.includes(`ado prs:${tail}: has history but was not planned`), ado.notice);
  assert.equal((await unseenBen([h(), fake('ado', { units: [`prs:${tail}`] }).step], pulls)).partial, false);
  const hub = put('pull_request', [{ ...S.pull_request, id: 'github/acme/web#1', repo: 'github/acme/web', src: { system: 'github' } }]);
  assert.match((await unseenBen([h(), fake('github', { units: ['prs:Acme/Api'] }).step], hub)).notice, /github prs:acme\/web: has history but was not planned/);
  assert.equal((await unseenBen([h(), fake('github', { units: ['prs:Acme/Web'] }).step], hub)).partial, false);
  const tenants = put('directory', ['aaaa', 'BBBB'].map((t) => ({ ...S.directory, id: `entra:${t}`, src: { system: 'entra', tenant: t }, tenant_id: t })));
  const entra = await unseenBen([h(), fake('entra', { units: ['aaaa'] }).step], tenants);
  assert.match(entra.notice, /entra bbbb: has history but was not planned/);
  assert.equal((await unseenBen([h(), fake('entra', { units: ['aaaa', 'bbbb'] }).step], tenants)).partial, false);
  const issues = async (r: Run): Promise<void> => { await put('project', [S.project as Json])(r); await put('work_item', [S.work_item as Json])(r); };
  assert.match((await unseenBen([h(), fake('jira', { units: ['catalog'] }).step], issues)).notice, /jira project:ST: has history but was not planned/);
  assert.equal((await unseenBen([h(), fake('jira', { units: ['catalog', 'project:ST'] }).step], issues)).partial, false);
});

test('an incomplete identity cache still marks a person gone who became another one', async () => {
  const r = rig(), policy = { ...POLICY, config: { domains: ['acme.example'] } };
  await r.go([namers('n', { u: [{ system: 'git', name: 'A. Torres', email: 'atorres@acme.example' }, { system: 'git', name: 'Ben Okafor', email: 'ben@acme.example' }] })], { policy });
  const identity = identityStore();
  await r.go([namers('n', { u: [{ system: 'git', name: 'A. Torres', email: 'atorres@acme.example' }, { system: 'tracker', name: 'Zed Other', id: 'z' }] })], { policy, identity });
  await r.go([namers('n', { u: [{ system: 'directory', name: 'Zed Other', email: 'atorres@acme.example', id: 'z' }] })], { policy, identity });
  assert.deepEqual(r.rows('person').filter((p) => p.gone === undefined).map((p) => p.id).sort(), ['person:ben-okafor', 'person:zed-other']);
});

test('an observation with nothing to tell people apart is the unattributed person, written once', async () => {
  const r = rig();
  const res = await r.go([namers('n', { u: [{ system: 'git' }, { system: 'git', name: 'unknown' }] })]);
  const un = r.rows('person').filter((p) => p.id === 'person:unattributed');
  assert.equal(un.length, 1);
  assert.equal(un[0]?.display_name, 'Unattributed');
  assert.equal(res.identity?.people, 0, 'it is not counted among the people the pass found');
});

test('a person that one identity splits into two by a human decision is an open item that asks for a full reload', async () => {
  const r = rig();
  const both: IdentityObservation[] = [{ system: 'git', name: 'Ana Torres', email: 'ana@acme.example' }, { system: 'tracker', name: 'Ana Torres', id: 't1' }];
  await r.go([namers('n', { u: both })]);
  assert.deepEqual(r.rows('person').map((p) => p.id), ['person:ana-torres']);
  const res = await r.go([namers('n', { u: [] })], { policy: { ...POLICY, overrides: { keepSeparate: [['ana@acme.example', 't1']] } } });
  assert.equal(res.identity?.split, 1);
  const item = r.rows('open_item').find((i) => i.subject === 'identity-split:person:ana-torres');
  assert.equal(item?.class, 'gap');
  assert.match(item?.needs, /--full/);
  assert.equal(item?.x['insight.source'], 'identity');
});

test('something thrown that is not an Error is still reported, in one line, in the run row; a plan that throws text is a failed plan', async () => {
  const r = rig();
  const res = await r.go([namers('n', { u: [] }, { throwText: 'plain\ntext   thrown' })]);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.sources[0]?.errors, ['u: plain text thrown']);
  const planFails: Step = { id: 'p', prepare: async () => ({ id: 'p', isDelta: () => false, source: { id: 'p', kinds: [], plan: () => Promise.reject('no plan, just text'), load: async () => { throw new Error('unreachable'); } } }) };
  const planned = await r.go([planFails]);
  assert.equal(planned.failed, 1);
  assert.deepEqual(r.rows('source_run').find((x) => x.source === 'p')?.errors, ['plan: no plan, just text']);
});

test('a source that marks rows gone through its sink has them counted in its run row', async () => {
  const r = rig();
  const seed = async (): Promise<void> => { await r.go([fake('s', { units: ['u1'] }).step]); };
  await seed();
  const id = r.rows('work_item')[0]?.id as string;
  const marker: Step = {
    id: 's',
    prepare: async () => ({
      id: 's', isDelta: () => false,
      source: {
        id: 's', kinds: ['work_item'],
        async plan() { return [{ id: 'u1', label: 'u1' }]; },
        async load(unit, sink, ctx): Promise<SourceRun> {
          assert.deepEqual(await sink.existingIds('work_item', 's:'), [id]);
          const n = await sink.markGone('work_item', [id], ctx.now().toISOString());
          return { source: 's', unit: unit.id, fetched: 0, written: { added: 0, changed: 0, same: n }, excluded: [], openItems: [], errors: [] };
        },
      },
    }),
  };
  const res = await r.go([marker]);
  assert.equal(res.sources[0]?.written.gone, 1);
  assert.equal(r.rows('source_run').at(-1)?.counts?.gone, 1);
  assert.equal(typeof r.rows('work_item').find((w) => w.id === id)?.gone, 'string');
  assert.equal(res.unchanged, false, 'marking a row gone is a change of the data');
});

test('an open item that is on record without a source is kept as it is, and no run closes it', async () => {
  const r = rig();
  const item = { id: 'oi-gap-1', class: 'gap' as const, text: 'written by hand', needs: 'a human', subject: 'manual:thing', opened: T(0), owner: null, status: 'open' as const, closed_reason: null, closed_at: null };
  await historySink(r.dir, { mergeKinds: [] }).put('open_item', [openItemRow(item, null)], { seen: T(0), source: 'plangraph', unit: 'seed', complete: false });
  const res = await r.go([fake('s').step]);
  assert.equal(res.failed, 0);
  const kept = r.rows('open_item').find((i) => i.id === 'oi-gap-1');
  assert.equal(kept?.status, 'open');
  assert.equal(kept?.x, undefined, 'no source is invented for it');
});

// ---------------------------------------------------------------------------------------------------------------- insight rows
test('a run row that lacks optional fields still reads back, with the fields it has; one that is not a run is ignored', () => {
  const base = { id: 'run:x:1', source: 'x', started: T(1), mode: 'full' } as never;
  assert.deepEqual(sourceRunInput(base), { id: 'run:x:1', source: 'x', started: T(1), finished: T(1), mode: 'full' });
  const full = sourceRunInput({ ...(base as object), finished: T(2), counts: { fetched: 1, added: 1, changed: 0, gone: 0 }, reconcile: { ok: false }, errors: ['e', 5, null] } as never);
  assert.equal(full?.finished, T(2));
  assert.deepEqual(full?.reconcile, { expected: 0, actual: 0, exclusions: [], ok: false }, 'counts the row does not state read as zero');
  assert.deepEqual(full?.errors, ['e'], 'only text is an error');
  assert.deepEqual(sourceRunInput({ ...(base as object), counts: null, reconcile: null } as never)?.counts, undefined);
  assert.equal(sourceRunInput({ ...(base as object), mode: 'sometimes' } as never), null);
  assert.equal(sourceRunInput({ ...(base as object), started: 5 } as never), null);
});

test('open items read back with the defaults of a row that lacks the optional fields, and the origin only when its source is text', () => {
  const row = { id: 'oi-gap-9', class: 'gap', text: 't', subject: 's', opened: T(1), status: 'open' };
  const [bare] = readOpenItems([row as never]);
  assert.deepEqual(bare?.item, { id: 'oi-gap-9', class: 'gap', text: 't', needs: '', subject: 's', opened: T(1), owner: null, status: 'open', closed_reason: null, closed_at: null });
  assert.equal(bare?.origin, null);
  const [odd] = readOpenItems([{ ...row, needs: 5, owner: 5, closed_reason: 5, x: { 'insight.source': 'jira', 'insight.closed_at': 7 } } as never]);
  assert.deepEqual([odd?.item.needs, odd?.item.owner, odd?.item.closed_reason, odd?.item.closed_at], ['', null, null, null]);
  assert.deepEqual(odd?.origin, { source: 'jira', unit: '' }, 'a source with no unit reads as the whole source');
  const [noOrigin] = readOpenItems([{ ...row, x: { 'insight.source': 4, 'insight.unit': 'u' } } as never]);
  assert.equal(noOrigin?.origin, null);
  const [unit] = readOpenItems([{ ...row, x: { 'insight.source': 'jira', 'insight.unit': 'u1' } } as never]);
  assert.deepEqual(unit?.origin, { source: 'jira', unit: 'u1' });
});

test('an open item row carries only what it has: an origin without a unit, a close date without an origin', () => {
  const item = { id: 'oi-gap-2', class: 'gap' as const, text: 't', needs: 'n', subject: 's', opened: T(1), owner: null, status: 'open' as const, closed_reason: null, closed_at: null };
  const plain = openItemRow(item, null);
  assert.equal('x' in plain, false);
  assert.equal('owner' in plain, false);
  assert.equal('closed_reason' in plain, false);
  assert.deepEqual(openItemRow(item, { source: 'identity', unit: '' }).x, { 'insight.source': 'identity' });
  assert.deepEqual(openItemRow({ ...item, status: 'closed', closed_reason: 'resolved', closed_at: T(2) }, null).x, { 'insight.closed_at': T(2) });
  assert.equal(openItemRow({ ...item, owner: 'person:ana' }, null).owner, 'person:ana');
});

test('scrubber: with nothing to hide the text is returned as it is; short identifiers are left alone; an identity key made of a login or an address is hidden too', () => {
  assert.equal(scrubber([])('keep ana@acme.example as is'), 'keep ana@acme.example as is');
  const scrub = scrubber([{ system: 'git', login: 'Dev-Login' }, { system: 'git', email: 'only@acme.example' }, { system: 'tracker', id: 'ab' }, { system: 'directory', name: 'Nobody' }]);
  const out = scrub('git:dev-login wrote as DEV-LOGIN, mail only@acme.example, tracker id ab, Nobody');
  assert.doesNotMatch(out, /dev-login|only@acme/i);
  assert.match(out, /git:#[0-9a-f]{8} wrote as #[0-9a-f]{8}, mail #[0-9a-f]{8}, tracker id ab, Nobody/);
  assert.equal(scrub('DEV-LOGIN'), scrub('dev-login'), 'case does not change the token');
  // letters that fold together under a case-insensitive match but have different lower case forms (final and medial sigma): the text is returned as written, never lost or thrown on
  const greek = scrubber([{ system: 'git', login: '\u03b1\u03c3\u03c3-x' }]);
  assert.equal(greek('\u03b1\u03c3\u03c2-x'), '\u03b1\u03c3\u03c2-x');
});
