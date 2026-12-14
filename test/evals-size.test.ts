// Task 12b, no model and no network: the graph copy, the subset, the owner questions and the zero-setup arm of evals/ab. A small world graph stands in for the owner's project.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertCopyPaths, copyGraph, graphMarkdown, treeHash } from '../evals/ab/size.ts';
import { pickEpics, subsetGraph } from '../evals/ab/subset.ts';
import { ownerQuestions } from '../evals/ab/owner-questions.ts';
import { ARMS, renderReport } from '../evals/ab/report.ts';
import { PLUGIN_DIR, argvFor, cellEnv, grade } from '../evals/ab/run.ts';
import { TOTAL_GUARD_USD, listLine, parseArgs, renderGraphReports, resultsFile } from '../evals/ab/bench.ts';
import { makeWorld } from './helpers/world.ts';
import { made } from './helpers/cli-fixture.ts';
import { readNodes, withNodes } from '../lib/store2/nodes.ts';
import type { World } from './helpers/world.ts';

const dirs: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'evsize-'))); dirs.push(d); return d; };
after(() => { for (const d of [...dirs, ...made]) fs.rmSync(d, { recursive: true, force: true }); });

const EPICS = ['E1', 'E2', 'E3', 'E4'];
const key = (e: number, n: number): string => `T-${e}${n}`;
/** Four epics of three tickets each, two modules (apps/web, packages/core), a chain inside each epic and one edge across epics; T-11 is done. */
async function world(): Promise<World> {
  const tickets = EPICS.flatMap((e, ei) => [1, 2, 3].map((n) => ({
    key: key(ei + 1, n), epic: e, sp: n, owner: ['Ana', 'Ben'][(ei + n) % 2] as string, sprint: 1 + (n % 2), jira_status: ei === 0 && n === 1 ? 'Done' : '',
    files: [ei % 2 === 0 ? `apps/web/f${ei}${n}.ts` : `packages/core/f${ei}${n}.ts`],
  })));
  const w = await makeWorld({ epics: EPICS, tickets, commits: [{ subject: 'seed', files: tickets.flatMap((t) => t.files) }] });
  const needs: Array<[string, string]> = [];
  for (let e = 1; e <= 4; e++) { needs.push([key(e, 2), key(e, 1)], [key(e, 3), key(e, 2)]); }
  needs.push([key(3, 3), key(1, 3)], [key(4, 3), key(2, 1)], [key(4, 3), key(4, 1)]); // cross-epic edges, and a ticket with several open blockers
  withNodes(w.dir, (tx) => {
    for (const t of tx.read('ticket')) {
      const mine = needs.filter(([c]) => c === t.id).map(([, p]) => ({ rel: 'needs', to: p, attrs: { kind: 'plan_need' } }));
      if (mine.length) tx.write('ticket', { ...t, links: [...(Array.isArray(t.links) ? t.links : []), ...mine] });
    }
  });
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  return w;
}

test('copyGraph leaves the source byte-identical and the copy equal to it; the hash sees a changed byte', async () => {
  const w = await world(), dest = tmp(), before = treeHash(w.dir);
  const copy = copyGraph(w.dir, path.join(dest, 'work'), w.dir);
  assert.equal(treeHash(w.dir), before);
  assert.equal(treeHash(copy), before);
  fs.appendFileSync(path.join(copy, 'config.json'), ' ');
  assert.notEqual(treeHash(copy), before);
  assert.equal(treeHash(w.dir), before);
});

test('copyGraph refuses a source outside the named directory, a destination inside the source, inside the repository or outside the temp directory, and an existing copy', async () => {
  const w = await world(), dest = tmp();
  assert.throws(() => assertCopyPaths(w.dir, path.join(dest, 'x'), path.join(w.root, 'elsewhere')), /not under the graph directory you named/);
  assert.throws(() => assertCopyPaths(w.dir, path.join(w.dir, 'cache', 'x'), w.dir), /overlap/);
  assert.throws(() => assertCopyPaths(w.dir, path.join(PLUGIN_DIR, 'evals', 'copy'), w.dir), /inside the plangraph repository/);
  assert.throws(() => assertCopyPaths(w.dir, path.join(os.homedir(), 'plangraph-copy-never'), w.dir), /under the temp directory/);
  copyGraph(w.dir, path.join(dest, 'work'), w.dir);
  assert.throws(() => copyGraph(w.dir, path.join(dest, 'work'), w.dir), /already holds/);
});

test('pickEpics is deterministic: every other epic by id until the target is reached; a small graph keeps everything', () => {
  const sizes = new Map([['e5', 4], ['e1', 4], ['e3', 4], ['e2', 4], ['e4', 4], ['e6', 4]]);
  assert.deepEqual(pickEpics(sizes, 8), ['e1', 'e3']);
  assert.deepEqual(pickEpics(sizes, 9), ['e1', 'e3', 'e5']);
  assert.deepEqual(pickEpics(sizes, 100), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
  assert.deepEqual(pickEpics(sizes, 8), pickEpics(new Map([...sizes].reverse()), 8));
});

test('subsetGraph keeps every edge between kept tickets and none to dropped ones, never writes the source, and the copy still builds', async () => {
  const w = await world(), dest = tmp(), src = treeHash(w.dir);
  const copy = copyGraph(w.dir, path.join(dest, 'sub'), w.dir);
  const r = subsetGraph(copy, 4);
  assert.deepEqual(r.epics, ['E1', 'E3']); // E1 and E3: every other epic by id, 6 tickets kept (the target is "about")
  assert.equal(treeHash(w.dir), src);
  const left = readNodes(copy, 'ticket').nodes, ids = new Set(left.map((t) => t.id));
  assert.equal(r.keptTickets, left.length);
  for (const id of ids) assert.ok(id === 'E1' || id === 'E3' || /^T-[13]\d$/.test(id), id);
  const edges = left.flatMap((t) => (Array.isArray(t.links) ? (t.links as Array<{ rel: string; to: string }>).filter((l) => l.rel === 'needs').map((l) => [t.id, l.to] as const) : []));
  for (const [, to] of edges) assert.ok(ids.has(to), `edge to a dropped ticket: ${to}`);
  assert.ok(edges.some(([c, p]) => c === key(3, 3) && p === key(1, 3)), 'an edge between kept tickets in two epics stays');
  assert.ok(edges.some(([c, p]) => c === key(3, 2) && p === key(3, 1)));
  assert.ok(!edges.some(([c]) => c === key(4, 3)));
  assert.deepEqual(readNodes(copy, 'epic').nodes.map((e) => e.id).filter((e) => e === 'E2' || e === 'E4'), []);
  const built = spawnSync(process.execPath, [path.join(PLUGIN_DIR, 'bin', 'plangraph'), 'maintain', 'build'], { cwd: path.dirname(copy), encoding: 'utf8', env: { ...process.env, UV_CACHE_DIR: path.join(dest, 'uv') } });
  assert.equal(built.status, 0, built.stderr + built.stdout);
});

test('ownerQuestions: every kind present, ground truth from the library equals the real CLI answer', async () => {
  const w = await world(), qs = ownerQuestions(w.root);
  assert.deepEqual(ownerQuestions(w.root), qs, 'deterministic');
  const kinds = new Set(qs.map((q) => q.kind));
  for (const k of ['owner', 'blocker', 'start', 'module-percent']) assert.ok(kinds.has(k as never), `no ${k} question`);
  assert.equal(new Set(qs.map((q) => q.id)).size, qs.length);
  assert.ok(qs.some((q) => q.kind === 'blocker' && (q.blockers ?? 0) >= 2), 'a multi-blocker question is drawn');
  for (const q of qs) {
    const r = await w.run(q.golden);
    const text = r.out.join('\n');
    if (q.kind === 'owner') assert.match(text, new RegExp(`\\b${q.answer}\\b`), q.id);
    else if (q.kind === 'blocker') for (const b of q.answer.split(',')) assert.ok(text.includes(b), `${q.id}: ${b} not in the ticket answer`);
    else if (q.kind === 'start') assert.equal(r.code === 0, q.answer === 'yes', q.id);
    else if (q.kind === 'module-percent') assert.match(text, new RegExp(`${q.ref}\\s+${q.answer}% pts`), q.id);
    else if (q.kind === 'finish') assert.ok(text.includes(`${q.ref} ${q.answer}`) || text.includes(`${q.ref} ${q.answer} `) || new RegExp(`${q.ref}\\s+${q.answer}\\b`).test(text), q.id);
    assert.ok(!q.text.includes(q.answer) || q.kind === 'start', `${q.id}: the text holds the answer`); // start: "yes or no" is in the text
    assert.ok(grade({ answer: q.answer }, q.answer), q.id);
  }
  const wrong = await w.run(['ticket', key(1, 1)]);
  assert.ok(wrong.out.join('\n').length > 0);
});

test('graphMarkdown lists every ticket once with its owner, sprint and blockers', async () => {
  const md = graphMarkdown((await world()).root);
  assert.equal(md.split('\n').filter((l) => l.startsWith('- T-')).length, 12);
  assert.match(md, /- T-43 owner=\w+ sprint=\d epic=E4 sp=3 status=none blocked_by=T-21,T-41,T-42/);
  assert.match(md, /- T-11 .*status=Done/);
});

test('plugin-zero-setup: the real plugin, hooks on, no PLANGRAPH_ entry in the environment even when the host has one', () => {
  const arm = ARMS.find((a) => a.name === 'plugin-zero-setup');
  assert.ok(arm && arm.family === 'graph' && arm.plugin && arm.hooks && !arm.mcp && arm.optional);
  const cell = { arm: 'plugin-zero-setup', model: 'sonnet', repeat: 0 };
  const argv = argvFor(cell, 'q');
  assert.ok(argv.includes('--plugin-dir') && argv[argv.indexOf('--plugin-dir') + 1] === PLUGIN_DIR);
  assert.ok(!argv.some((a) => a.includes('PLANGRAPH_')));
  const host = { PATH: '/usr/bin', PLANGRAPH_CARD: 'on', PLANGRAPH_PROMPT_HOOK: 'on', PLANGRAPH_AUTO: 'off', HOME: '/h' };
  assert.deepEqual(Object.keys(cellEnv(cell, '', host)).filter((k) => k.startsWith('PLANGRAPH_')), []);
  assert.equal(cellEnv({ arm: 'graph', model: 'sonnet', repeat: 0 }, '', host).PLANGRAPH_CARD, 'auto'); // the measured graph arm still switches the options on
  assert.deepEqual(Object.keys(cellEnv({ arm: 'baseline', model: 'sonnet', repeat: 0 }, '', host)).filter((k) => k.startsWith('PLANGRAPH_')), ['PLANGRAPH_CARD', 'PLANGRAPH_PROMPT_HOOK', 'PLANGRAPH_AUTO']); // plugin-off arms are not touched
});

test('the runner refuses without EVAL_LIVE=1 and --max-cost-usd, a graph without --source, a cap above the guard, and a source inside the repository', () => {
  const out = tmp();
  const bench = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [path.join(PLUGIN_DIR, 'evals', 'ab', 'bench.ts'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
  const a = bench(['run', '--family', 'graph', '--out', out, '--max-cost-usd', '5']);
  assert.notEqual(a.status, 0); assert.match(a.stderr, /live run refused/);
  const b = bench(['run', '--family', 'graph', '--out', out], { EVAL_LIVE: '1' });
  assert.notEqual(b.status, 0); assert.match(b.stderr, /--max-cost-usd is required/);
  assert.throws(() => parseArgs(['--family', 'graph', '--out', out, '--graph', 'large']), /needs --source/);
  assert.throws(() => parseArgs(['--family', 'graph', '--out', out, '--max-cost-usd', String(TOTAL_GUARD_USD + 1)]), /at most 50/);
  assert.throws(() => parseArgs(['--family', 'graph', '--out', out, '--max-cost-usd', '0']), /above 0/);
  assert.throws(() => parseArgs(['--family', 'coding', '--out', out, '--graph', 'mid', '--source', out]), /graph family/);
  assert.throws(() => parseArgs(['--family', 'graph', '--out', out, '--graph', 'large', '--source', path.join(PLUGIN_DIR, 'evals')]), /inside the plangraph repository/);
  assert.throws(() => parseArgs(['--family', 'graph', '--out', out, '--graph', 'huge']), /--graph must be one of/);
  assert.equal(parseArgs(['--family', 'graph', '--out', out, '--graph', 'large', '--source', out, '--max-cost-usd', '50']).maxCostUsd, 50);
});

test('list prints a cell count and an estimate that says it is not measured; a report has one table per graph and arm', () => {
  assert.match(listLine(240), /^240 cells; estimated cost \$24 to \$41 \(an estimate .* not measured/);
  const out = tmp(), row = (arm: string, id: string, correct: boolean) => JSON.stringify({ arm, model: 'sonnet', id, correct, firstIn: 10, tokensIn: 10, tokensOut: 5, tokens: 15, calls: 1, cost: 0.1, ms: 1000, repeat: 0, toolCalls: 0, error: null });
  fs.writeFileSync(resultsFile(out, 'graph', 'large'), `${row('baseline', 'large:a', true)}\n${row('plugin-zero-setup', 'large:a', false)}\n`);
  fs.writeFileSync(resultsFile(out, 'graph', 'mid'), `${row('baseline', 'mid:a', true)}\n`);
  const all = renderGraphReports(out);
  assert.match(all, /### graph: mid[\s\S]*### graph: large/);
  assert.match(all, /plugin-zero-setup \| sonnet \| 1 \| 0\.00/);
  assert.ok(!renderGraphReports(out, 'mid').includes('### graph: large'));
  assert.equal(resultsFile(out, 'graph'), path.join(out, 'graph.jsonl')); // the control graph keeps its file name
  assert.ok(renderReport([]).includes('plugin-zero-setup') === false); // an optional arm with no rows is not listed
});
