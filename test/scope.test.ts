// Task 4 of the modules/progress plan: daily scope snapshots (runs/scope/), net points added per sprint, and a growth draw in the forecast.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import { snapshotRow, upsertScope, addedBySprint, growthSeries, burnUp, readScope, writeScope, scopeFiles } from '../lib/scope.ts';
import type { ScopeRow } from '../lib/scope.ts';
import { monteCarlo } from '../lib/backtest.ts';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';
import { makeContext as makeContextRaw } from '../src/context.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import { trust } from '../lib/fetch/trust.ts';
import { commands as fetchCmds } from '../src/commands/sync-fetch.ts';
import { commands as planCmds } from '../src/commands/plan.ts';
import type { Runner } from '../lib/fetch/gh.ts';


// every context a test makes is released when the file ends: Windows cannot remove an index file a context still holds open
const openContexts: Array<{ release?: () => void }> = [];
const makeContext: typeof makeContextRaw = (o) => { const c = makeContextRaw(o); openContexts.push(c); return c; };
after(() => { for (const c of openContexts) c.release?.(); });

const row = (at: string, total: number): ScopeRow => ({ at, open_pts: total, done_pts: 0, total_pts: total, open_n: 1, done_n: 0, unsized_n: 0, src: 'jira:t' });
const made: string[] = [];
after(() => { for (const b of made) fs.rmSync(b, { recursive: true, force: true }); });

test('snapshotRow sums open, done and total points and counts unsized open tasks', () => {
  assert.deepEqual(snapshotRow('2026-12-01', 'jira:t', [{ sp: 3, done: true }, { sp: 5, done: false }, { sp: null, done: false }]), { at: '2026-12-01', open_pts: 5, done_pts: 3, total_pts: 8, open_n: 2, done_n: 1, unsized_n: 1, src: 'jira:t' });
});

test('upsertScope replaces the same day, keeps order and keeps the newest 800 rows', () => {
  const a = upsertScope([row('2026-12-01', 1), row('2026-12-03', 3)], row('2026-12-02', 2));
  assert.deepEqual(a.map((r) => r.at), ['2026-12-01', '2026-12-02', '2026-12-03']);
  const b = upsertScope(a, row('2026-12-02', 9));
  assert.equal(b.length, 3); assert.equal(b[1]?.total_pts, 9);
  const many = Array.from({ length: 800 }, (_, i) => row(new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10), i));
  const c = upsertScope(many, row('2030-01-01', 1));
  assert.equal(c.length, 800); assert.equal(c[0]?.at, many[1]?.at); assert.equal(c[799]?.at, '2030-01-01');
});

test('addedBySprint is net total change between two snapshots; unknown is absent, never 0; shrink is negative here and 0 in growthSeries', () => {
  const rows = [row('2026-12-01', 100), row('2026-12-08', 110), row('2026-12-15', 130)];
  const w = [{ n: 1, start: '2026-12-01', end: '2026-12-08' }, { n: 2, start: '2026-12-08', end: '2026-12-15' }];
  const m = addedBySprint(rows, w);
  assert.equal(m.get(1), 10); assert.equal(m.get(2), 20);
  assert.equal(addedBySprint(rows, [{ n: 3, start: '2026-11-20', end: '2026-12-08' }]).has(3), false); // no snapshot on or before the start
  assert.equal(addedBySprint(rows, [{ n: 4, start: '2026-12-02', end: '2026-12-07' }]).has(4), false); // both ends resolve to the 12-01 snapshot
  const shrink = [row('2026-12-01', 100), row('2026-12-08', 90)];
  assert.equal(addedBySprint(shrink, [w[0] as (typeof w)[0]]).get(1), -10);
  assert.deepEqual(growthSeries(shrink, [w[0] as (typeof w)[0]]), [0]);
  assert.deepEqual(growthSeries(rows, w), [10, 20]);
});

test('burnUp returns parallel arrays', () => {
  const b = burnUp([{ ...row('2026-12-01', 100), done_pts: 10 }, { ...row('2026-12-08', 110), done_pts: 25 }]);
  assert.deepEqual(b, { dates: ['2026-12-01', '2026-12-08'], scope: [100, 110], done: [10, 25] });
});

test('monteCarlo: growth of three or more sprints finishes later; fewer is ignored and says so', () => {
  const base = { runs: 2000, seed: 7 };
  const none = monteCarlo([10, 12, 11], 100, base), grown = monteCarlo([10, 12, 11], 100, { ...base, growth: [20, 20, 20] }), few = monteCarlo([10, 12, 11], 100, { ...base, growth: [20, 20] });
  assert.ok(none.ok && grown.ok && few.ok);
  if (!(none.ok && grown.ok && few.ok)) return;
  assert.ok(grown.p50 > none.p50);
  assert.equal(grown.growth.used, true); assert.equal(grown.growth.n, 3); assert.equal(grown.growth.median, 20);
  assert.equal(few.p50, none.p50); assert.equal(few.p95, none.p95);
  assert.equal(few.growth.used, false);
  assert.equal(few.growth.note, 'not modelled: 2 sprint(s) with a measured scope change');
});

const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

test('forecast prints the measured growth line, or says growth is not modelled', async () => {
  const mk = async (scopeRows: object[]) => {
    const tickets = Array.from({ length: 8 }, (_, i) => ({ key: `T-${i + 1}`, sp: 5, sprint: 5 + (i % 2) }));
    const w = await makeWorld({ tickets, scopeRows });
    const wins: Array<[number, string, string]> = [[1, '2026-10-18', '2026-10-25'], [2, '2026-10-25', '2026-11-01'], [3, '2026-11-01', '2026-11-08']];
    openStore({ dir: w.dir, root: w.root }).writeKind('sprint', wins.map(([n, start, end]) => ({ n, start, end })) as never);
    fs.writeFileSync(path.join(w.dir, 'history.jsonl'), jl([{ sprint: 1, planned: 20, done: 18, added: 0, carried: 2 }, { sprint: 2, planned: 20, done: 22, added: 0, carried: 0 }, { sprint: 3, planned: 20, done: 20, added: 0, carried: 0 }]));
    const b = await w.run(['maintain', 'build']); assert.equal(b.code, 0, b.err.join('\n'));
    return w;
  };
  const four = await mk([row('2026-10-18', 100), row('2026-10-25', 110), row('2026-11-01', 125), row('2026-11-08', 140)]);
  const t = await four.text(['forecast']);
  assert.match(t, /^scope: \+\d+(\.\d+)? pts per sprint \(median of \d+ measured, net\)/m, t);
  const one = await mk([row('2026-11-08', 140)]);
  const u = await one.text(['forecast']);
  assert.match(u, /^scope: growth not modelled \(0 measured sprints, 3 needed\)$/m, u);
});

test('ingest fetch writes one scope row for the injected day and a second fetch the same day leaves one row', async () => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-scope-'))); made.push(parent);
  const root = path.join(parent, 'widgets');
  makeRepo({ dir: root }).commit({ files: { 'README.md': '# w\n' } });
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ jira: { tenant: 'acme', jql: 'project = ABC' } }));
  const cfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-scope-cfg-')); made.push(cfgHome);
  const managed = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-scope-managed-')); made.push(managed);
  const env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: cfgHome, PLANGRAPH_MANAGED_DIR: managed };
  trust('jira:cloud-1234', env);
  const fx = (n: string): string => fs.readFileSync(new URL(`./fixtures/fetch/${n}`, import.meta.url), 'utf8');
  const pages = ['jira-p1.http', 'jira-p2.http'].map(fx); let i = 0;
  const runner: Runner = async (argv) => (String(argv.at(-1)).startsWith('/rest/api/3/field') ? { code: 0, out: 'HTTP/2.0 200 OK\n\n[]', err: '' } : { code: 0, out: pages[Math.min(i++, pages.length - 1)] as string, err: '' });
  const fetchDeps = { github: () => runner, atlassian: { tenant: () => 'cloud-1234', runner: async () => runner } };
  const ctx = { ...makeContext({ cwd: root, env, now: () => new Date('2026-12-01T10:00:00Z'), io: { out: () => {}, err: () => {}, data: () => {}, outBlock: () => {} } as never }), fetchDeps } as never;
  const call = async (cmds: Record<string, unknown>, name: string) => (cmds[name] as { run: (c: never, a: never) => Promise<number> | number }).run(ctx, { values: {}, positionals: [] } as never);
  await call(planCmds as never, 'setup init');
  await call(fetchCmds as never, 'ingest fetch');
  const file = fs.readdirSync(path.join(dir, 'runs', 'scope', '2026-12')).map((n) => path.join(dir, 'runs', 'scope', '2026-12', n))[0] as string;
  const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as ScopeRow);
  assert.deepEqual(rows().map((r) => r.at), ['2026-12-01']);
  assert.equal(rows()[0]?.src, 'jira:acme');
  await call(fetchCmds as never, 'ingest fetch');
  assert.equal(rows().length, 1);
});

test('scope rows live in committed runs/scope files; a cache/scope.jsonl is moved there once and two branches merge by day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-scope-move-'));
  try {
    const row = (at: string, total: number): ScopeRow => ({ at, open_pts: total, done_pts: 0, total_pts: total, open_n: 1, done_n: 0, unsized_n: 0, src: 'jira:acme' });
    fs.mkdirSync(path.join(dir, 'cache'));
    fs.writeFileSync(path.join(dir, 'cache', 'scope.jsonl'), `${JSON.stringify(row('2026-11-30', 3))}\n${JSON.stringify(row('2026-12-01', 4))}\n`);
    assert.deepEqual(readScope(dir).map((r) => r.at), ['2026-11-30', '2026-12-01'], 'a leftover file at the old place is still read');
    writeScope(dir, dir, upsertScope(readScope(dir), row('2026-12-02', 5)), { branch: 'main' });
    assert.equal(fs.existsSync(path.join(dir, 'cache', 'scope.jsonl')), false, 'the old file is gone');
    const files = scopeFiles(dir);
    assert.equal(files.length, 2, 'one file per month');
    assert.match(files[0] as string, /^runs\/scope\/2026-11\/[0-9a-f]{8}\.jsonl$/);
    assert.deepEqual(readScope(dir).map((r) => r.total_pts), [3, 4, 5]);
    const before = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    writeScope(dir, dir, readScope(dir), { branch: 'main' });
    assert.deepEqual(scopeFiles(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), before, 'a second write changes nothing');
    writeScope(dir, dir, upsertScope(readScope(dir), row('2026-12-02', 9)), { branch: 'feature' });
    assert.equal(scopeFiles(dir).length, 3, 'another branch writes its own file');
    assert.equal(readScope(dir).find((r) => r.at === '2026-12-02')?.total_pts, 9);
    assert.equal(readScope(dir).length, 3, 'one row per day');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
