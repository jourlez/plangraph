// 2.7.1 branch coverage for the two new modules: the coverage-label lines (lib/ingest/coverage-hint.ts) and the per-ticket facts of change impact
// (src/commands/tracker-obs.ts: schedule row vs tracker observation, status order, done sources).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { coverageLabelsLine, orphanHint } from '../lib/ingest/coverage-hint.ts';
import { obsFor } from '../src/commands/tracker-obs.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';

test('coverageLabelsLine: default when absent, the list when set, and the empty list says so', () => {
  assert.match(coverageLabelsLine(undefined), /^coverage labels: default \(bold form only: Spec coverage, /);
  assert.equal(coverageLabelsLine(['Covers', 'Serves']), 'coverage labels: Covers, Serves');
  assert.equal(coverageLabelsLine([]), 'coverage labels: none (the list is empty)');
});

test('orphanHint: silent under 20 orphans or at most a tenth; names the setting when set or default', () => {
  assert.equal(orphanHint(19, 100, undefined, 'x'), null);
  assert.equal(orphanHint(20, 300, undefined, 'x'), null);
  assert.match(String(orphanHint(30, 100, undefined, 'are orphans')), /^hint: 30 of 100 criteria are orphans: .*coverage_labels/);
  assert.match(String(orphanHint(30, 100, ['Spec'], 'are orphans')), /check that requirements\.coverage_labels lists every label/);
});

test('obsFor: exact system, a bare jira xref takes the newest alias, --sys limits, no match is null', () => {
  const o = (sys: string, seen: string) => ({ sys, xid: 'K-1', fields: {}, seen });
  const m = new Map([['a', o('jira:eco', '2026-01-01')], ['b', o('jira:other', '2026-02-01')], ['c', { sys: 'jira:eco', xid: 'K-2', fields: {}, seen: '2026-03-01' }]]);
  assert.equal(obsFor(m, 'jira:eco', 'K-1')?.sys, 'jira:eco');
  assert.equal(obsFor(m, 'jira', 'K-1')?.sys, 'jira:other');
  assert.equal(obsFor(m, 'jira', 'K-1', 'jira:eco')?.sys, 'jira:eco');
  assert.equal(obsFor(m, 'jira', 'K-1', 'github'), null);
  assert.equal(obsFor(m, 'jira:eco', 'NOPE'), null);
});

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '';
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1' });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
before(() => { BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-p271-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });
const ob = (xid: string, fields: object, sys = 'jira:eco') => ({ sys, xid, type: 'ticket', fields, links: [], fp: '0123456789abcdef', seen: '2026-12-01' });

test('ticketFactsOf: plan row beats the tracker; the tracker gives owner and sprint when there is no row; status order; done sources', async () => {
  const d = path.join(BASE, 'r'); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', jl([{ key: 'sp:a/1', sp: null, summary: 'One' }, { key: 'sp:a/2', sp: null, summary: 'Two' }, { key: 'sp:a/3', sp: null, summary: 'Three', jira_status: 'Blocked' }, { key: 'sp:a/4', sp: null, summary: 'Four' }, { key: 'sp:a/5', sp: null, summary: 'sp:a/5' }]));
  put(d, '.plangraph/schedule.jsonl', jl([{ version: 'current', key: 'sp:a/1', owner: 'ana', sprint: 3 }]));
  put(d, '.plangraph/xrefs.jsonl', jl([{ type: 'ticket', id: 'sp:a/1', sys: 'jira:eco', xid: 'ECO-1', src: 'hand', seen: '2026-12-01' }, { type: 'ticket', id: 'sp:a/2', sys: 'jira:eco', xid: 'ECO-2', src: 'hand', seen: '2026-12-01' }]));
  put(d, '.plangraph/cache/jira.jsonl', jl([ob('ECO-1', { assignee: 'Gabriel Carranza', status: 'Done', sprint_name: 'Sprint 5' }), ob('ECO-2', { assignee: 'Gabriel Carranza', status: 'In Progress', sprint_name: 'Nugora Sprint 4' })]));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['record', 'link', 'person', 'jira:eco:Gabriel Carranza', 'gabriel', '--name', 'Gabriel Carranza']).status, 0);
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  assert.equal(run(d, ['flow', 'claim', 'sp:a/4', '--by', 'ana']).status, 0);
  const { makeContext } = await import('../src/context.ts'), { loadModel } = await import('../lib/model.ts'), { ticketFactsOf } = await import('../src/commands/tracker-obs.ts');
  const ctx = makeContext({ cwd: d, env: env() as never }), model = loadModel(ctx.dir, { config: ctx.config() });
  const xrefs = [{ type: 'ticket', id: 'sp:a/1', sys: 'jira:eco', xid: 'ECO-1' }, { type: 'ticket', id: 'sp:a/2', sys: 'jira:eco', xid: 'ECO-2' }, { type: 'ticket', id: 'sp:a/1', sys: 'jira:eco', xid: 'ECO-1' }, { type: 'ticket', id: 7, sys: 'jira:eco', xid: 'X' }]; // a repeat and a malformed row are skipped
  const facts = ticketFactsOf(ctx, model, xrefs, ['sp:a/1', 'sp:a/2', 'sp:a/3', 'sp:a/4', 'sp:a/5', 'sp:none/9']);
  assert.deepEqual([facts('sp:a/1').owner, facts('sp:a/1').sprint, facts('sp:a/1').status, facts('sp:a/1').done], ['ana', 3, 'Done', true]);
  assert.deepEqual([facts('sp:a/2').owner, facts('sp:a/2').sprint, facts('sp:a/2').status, facts('sp:a/2').done], ['gabriel', 4, 'In Progress', false]);
  assert.equal(facts('sp:a/3').status, 'Blocked');
  assert.match(String(facts('sp:a/4').status), /claimed|in_progress|held/);
  assert.equal(facts('sp:a/5').title, undefined, 'a title equal to the key is no title');
  assert.deepEqual([facts('sp:none/9').owner, facts('sp:none/9').sprint, facts('sp:none/9').done], [null, null, false]);
});
