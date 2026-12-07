// 2.7.1 lane 3, items 5c, 6a, 6b, 6c, 6d (each through the real command line, isolated env):
//  5c a retired 1.x command name answers where it went (exit 2), from one table; no retired name is a registered command;
//  6a flow next --by WHO lists only that person's ready tasks, --limit defaults to 20 with an `omitted K, raise --limit` line;
//  6b maintain build counts flow evidence next to the evidence rows of the index;
//  6c ingest plan prints the ledger part of its line only with -v or a named --ledger;
//  6d an epic whose id was shortened with a hash is shown as `sp:...-HASH (title)` in status, graph and context.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { retiredCommand } from '../src/errors.ts';
import { epicLabel } from '../lib/render.ts';
import { registry } from '../src/registry.ts';

const HERE = import.meta.dirname, BRAIN = path.join(HERE, '../bin/plangraph');
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1' });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
before(() => { BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-p271l3b-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(files: Record<string, readonly object[]>): string {
  const d = path.join(BASE, `r${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  for (const [f, rows] of Object.entries(files)) put(d, `.plangraph/${f}`, jl(rows));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('5c: chain and neighbors answer where they went, exit 2, through the real command line; explain says renamed and shows the new home', () => {
  const d = path.join(BASE, 'empty'); fs.mkdirSync(d);
  for (const [cmd, text] of [['chain', 'chain is part of ticket: plangraph ticket KEY'], ['neighbors', 'neighbors is part of graph: plangraph graph KEY']] as const) {
    const r = run(d, [cmd, 'sp:p/1']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`error: ${text}`), r.stderr);
    assert.ok(!/unknown command/.test(r.stderr), r.stderr);
    const e = run(d, ['explain', cmd]); // explain does not refuse a retired name: it explains the command that replaced it (test/retired-try-line.test.ts)
    assert.equal(e.status, 0, e.stderr); assert.ok(e.stdout.startsWith(`renamed: ${text}\n`), e.stdout);
  }
  const other = run(d, ['chian']); // a near name that is not retired keeps the did-you-mean path
  assert.equal(other.status, 2); assert.match(other.stderr, /unknown command chian/);
});

test('5c: the table holds no registered command, and answers null for any other name', () => {
  for (const name of ['chain', 'neighbors', 'ready', 'context', 'map', 'blockers', 'findings', 'sprint', 'person', 'rules', 'verify', 'stale', 'simulate', 'whatif', 'sync']) {
    assert.equal(registry.has(name), false, `${name} is registered, so it cannot be retired`);
    assert.match(retiredCommand(name) ?? '', new RegExp(`^${name} (is part of|is now) .*plangraph `));
  }
  for (const name of ['status', 'ticket', 'graph', 'constructor', '__proto__', 'toString', '', undefined, 3]) assert.equal(retiredCommand(name), null, String(name));
});

const MANY = (k: number) => ({
  'tickets.jsonl': Array.from({ length: k }, (_, i) => ({ key: `sp:p/${i + 1}`, sp: 1 })),
  'schedule.jsonl': Array.from({ length: k }, (_, i) => ({ key: `sp:p/${i + 1}`, owner: i < 3 ? 'ana' : 'ben', sprint: 1 })),
});

test('6a: flow next --by lists only that person\'s ready tasks; --for still lists the others after', () => {
  const d = project(MANY(6));
  const by = run(d, ['flow', 'next', '--by', 'ana']);
  assert.equal(by.status, 0, by.stdout + by.stderr);
  assert.deepEqual(by.stdout.trim().split('\n').map((l) => l.split(' ')[0]), ['sp:p/1', 'sp:p/2', 'sp:p/3']);
  assert.ok(!by.stdout.includes('ben'), by.stdout);
  const all = run(d, ['flow', 'next', '--for', 'ana']).stdout.trim().split('\n');
  assert.equal(all.length, 6);
  const none = run(d, ['flow', 'next', '--by', 'nobody']);
  assert.equal(none.status, 1); assert.match(none.stdout, /no such person: nobody/);
  const j = JSON.parse(run(d, ['flow', 'next', '--by', 'ana', '--json']).stdout);
  assert.equal(j.data.ready.length, 3); assert.equal(j.data.omitted, 0);
});

test('6a: flow next shows 20 by default with an "omitted K, raise --limit" line, and --limit raises it', () => {
  const d = project(MANY(25));
  const r = run(d, ['flow', 'next']);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 21, r.stdout);
  assert.match(lines[20] as string, /^omitted 5, raise --limit/);
  const by = run(d, ['flow', 'next', '--by', 'ben', '--limit', '3']).stdout.trim().split('\n');
  assert.equal(by.length, 4); assert.match(by[3] as string, /^omitted 19, raise --limit/);
  assert.ok(!/omitted/.test(run(d, ['flow', 'next', '--limit', '30']).stdout));
});

test('6b: maintain build counts the evidence of flow events beside the index evidence rows', () => {
  const d = project(MANY(2));
  assert.match(run(d, ['maintain', 'build']).stdout, /, 0 evidence rows, /); // nothing to add: the line is as before
  assert.equal(run(d, ['flow', 'claim', 'sp:p/1', '--by', 'ana']).status, 0);
  const done = run(d, ['flow', 'done', 'sp:p/1', '--by', 'ana', '--evidence', 'pr:o/r#1', '--evidence', 'test:suite']);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const b = run(d, ['maintain', 'build']);
  assert.match(b.stdout, /, 0 evidence rows \(2 from flow events\), /, b.stdout);
});

const PLAN = 'docs/superpowers/plans/2026-11-20-widget-export.md';
function spRepo(): string {
  const d = path.join(BASE, `sp${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  put(d, PLAN, fs.readFileSync(path.join(HERE, 'fixtures/superpowers/plans/2026-11-20-widget-export.md'), 'utf8'));
  assert.equal(run(d, ['setup', 'init']).status, 0);
  return d;
}

test('6c: ingest plan prints the ledger part only with -v or a named --ledger', () => {
  const d = spRepo();
  const q = run(d, ['ingest', 'plan', PLAN]);
  assert.equal(q.status, 0, q.stderr);
  assert.equal(q.stdout, 'ingested sp:2026-11-20-widget-export: 3 tasks, 2 edges, 4 findings\n');
  const v = run(d, ['ingest', 'plan', PLAN, '-v']);
  assert.match(v.stdout, /4 findings, 0 statuses from ledger \(no ledger found: no impl_status set; plan checkboxes are never read as progress\)/);
  const named = run(d, ['ingest', 'plan', PLAN, '--ledger', 'none']);
  assert.match(named.stdout, /0 statuses from ledger \(--ledger none: /);
});

const LONG = 'sp:2026-10-31-instalacion-en-sitio-y-entr-65ce261d', TITLE = 'Instalacion en sitio y entrega tecnica';
test('6d: epicLabel names a shortened epic id with its title and leaves other ids alone', () => {
  assert.equal(epicLabel(LONG, TITLE), `sp:...-65ce261d (${TITLE})`);
  assert.equal(epicLabel(LONG, ''), null);
  assert.equal(epicLabel('sp:2026-10-17-recaudacion-mvp', TITLE), null);
  assert.equal(epicLabel('sp:2026-10-22-complementos-modulos-planificados', TITLE), null); // long, but no hash: not shortened
  assert.equal(epicLabel(`${LONG}/3`, TITLE), null); // a task, not an epic
  assert.equal(epicLabel('PRJ-12', TITLE), null);
});

test('6d: status, graph and ticket (context) show the epic title beside a shortened id; the id itself still works as a key', () => {
  const d = project({
    'tickets.jsonl': [{ key: LONG, summary: TITLE }, { key: `${LONG}/1`, sp: 1, epic: LONG, summary: 'first' }],
    'schedule.jsonl': [{ key: `${LONG}/1`, owner: 'ana', sprint: 1 }],
  });
  const s = run(d, ['status']).stdout;
  assert.match(s, new RegExp(`^epics: sp:\\.\\.\\.-65ce261d \\(<untrusted n="[0-9a-f]+">${TITLE}</untrusted>\\) 0/1$`, 'm'), s);
  const g = run(d, ['graph', `${LONG}/1`]).stdout;
  assert.match(g, new RegExp(`^1 belongs_to sp:\\.\\.\\.-65ce261d \\(${TITLE}\\) epic$`, 'm'), g);
  const t = run(d, ['ticket', LONG]);
  assert.match(t.stdout, new RegExp(`^context sp:\\.\\.\\.-65ce261d \\(<untrusted n="[0-9a-f]+">${TITLE}</untrusted>\\) \\|`, 'm'), t.stdout);
  assert.match(t.stdout, new RegExp(`^${LONG} \\|`, 'm'), 'the ticket header keeps the full key'); // what a person copies
  assert.equal(run(d, ['ticket', LONG]).status, 0);
});
