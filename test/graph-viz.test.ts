// `plangraph graph --html`: the plan as one offline page. Covers the data model (pure), the layout (crossings, determinism, no overlap), the
// page (escaping, the CSP hashes, no external reference, determinism, the script parses) and the command end to end. The drawing itself is
// checked by eye in a browser (docs/research/2026-12-21-plan-visualization.md); no test here claims it.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { buildModel } from '../lib/model.ts';
import { readySet } from '../lib/ready.ts';
import { buildVizModel } from '../lib/graph/viz-model.ts';
import type { VizModel } from '../lib/graph/viz-model.ts';
import { forceLayout } from '../lib/graph/viz-force.ts';
import { countCrossings, layoutBoard } from '../lib/graph/viz-layout.ts';
import type { Unit } from '../lib/graph/viz-layout.ts';
import { embedJson, layoutSource, renderVizHtml } from '../lib/graph/viz-html.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const HOSTILE = '</script><img src=x onerror=alert(1)><!-- \u2028 & "q" \'a\'';
const tk = (key: string, more: Record<string, unknown> = {}) => ({ key, summary: key, epic: 'E1', sp: 3, jira_status: 'To Do', verdict: 'READY', ...more });
function fixture() {
  return buildModel({
    tickets: [tk('T-1', { jira_status: 'Done' }), tk('T-2', { summary: HOSTILE }), tk('T-3', { impl_status: 'in_progress', epic: 'E2' }), tk('T-4', { sp: null, epic: '' }), tk('T-5', { verdict: 'BLOCKED' })],
    edges: [{ consumer: 'T-2', producer: 'T-1' }, { consumer: 'T-3', producer: 'T-2' }, { consumer: 'T-3', producer: 'T-1' }, { consumer: 'T-9', producer: 'T-1' }],
    schedule: [{ key: 'T-1', owner: 'Ana', sprint: 1 }, { key: 'T-2', owner: 'Ben', sprint: 2 }, { key: 'T-3', owner: 'Ana', sprint: 3 }, { key: 'T-5', owner: 'Ben', sprint: 3 }],
    config: { caps: { default: 10, Ana: 12 }, min_per_sprint: { Ana: 6 }, first_sprint: 1, end_sprint: 5 },
  });
}
const viz = (): VizModel => { const m = fixture(); return buildVizModel(m, readySet(m, []), [{ id: 'E1', name: 'First epic' }]); };

test('the model: sorted tasks, owners as people with cap and minimum, statuses, links of the plan only', () => {
  const v = viz();
  assert.deepEqual(v.tasks.map((t) => t.k), ['T-1', 'T-2', 'T-3', 'T-4', 'T-5']);
  assert.deepEqual(v.people, [{ name: 'Ana', cap: 12, min: 6 }, { name: 'Ben', cap: 10, min: 0 }]);
  assert.deepEqual(v.sprints, [1, 2, 3]);
  assert.deepEqual(v.window, [1, 5]);
  assert.deepEqual(v.epics, [{ id: 'E1', name: 'First epic' }, { id: 'E2', name: '' }]);
  assert.deepEqual(v.tasks.map((t) => t.st), [0, 2, 1, 2, 3], 'done, ready, in progress, ready, blocked by its verdict');
  assert.deepEqual(v.links, [[1, 0], [2, 0], [2, 1]], 'T-9 is not in the plan: its link is left out');
  assert.equal(v.tasks[3]?.p, 0, 'a null sp is 0 points');
  assert.equal(v.tasks[3]?.o, -1, 'no schedule row, no owner');
});

test('the model is the same bytes twice, and a hostile title is only shortened, never altered into markup', () => {
  assert.equal(JSON.stringify(viz()), JSON.stringify(viz()));
  const long = buildModel({ tickets: [tk('T-1', { summary: `a\u0000b\n${'x'.repeat(500)}` })] });
  const t = buildVizModel(long, readySet(long, []), []).tasks[0];
  assert.ok(t && t.t.length <= 160 && !/[\u0000\n]/.test(t.t));
});

const unit = (col: number, lane: number, group = 0): Unit => ({ col, lane, group, weight: 1 });

test('layout: two sweeps do not add crossings and the same input gives the same drawing', () => {
  const units = [unit(0, 0), unit(0, 0), unit(1, 0), unit(1, 0)];
  const edges: Array<[number, number]> = [[0, 3], [1, 2]]; // a cross
  const a = layoutBoard(units, edges, 2, 1, 1, 30, 10), b = layoutBoard(units, edges, 2, 1, 1, 30, 10);
  assert.deepEqual(a, b);
  assert.equal(a.crossings, 0, 'the sweeps uncross the pair');
  assert.equal(countCrossings(units, [[0, 3], [1, 2]], [0, 1, 0, 1]), 1);
});

test('layout: units of one cell never share a spot, a dense column gets wider, lanes and columns do not overlap', () => {
  const units: Unit[] = [];
  for (let i = 0; i < 60; i++) units.push(unit(i % 3 === 0 ? 0 : 1, i % 2, i % 4));
  const B = layoutBoard(units, [], 2, 2, 5, 30, 8);
  const seen = new Set(B.pos.map((p) => `${p.x}|${p.y}`));
  assert.equal(seen.size, units.length);
  assert.ok((B.colW[0] as number) > 5 * 30 + 30, 'column 0 holds 20 units per lane: more than 8 rows of 5, so it widens');
  for (let c = 1; c < 2; c++) assert.equal(B.colX[c], (B.colX[c - 1] as number) + (B.colW[c - 1] as number));
  for (let l = 1; l < 2; l++) assert.equal(B.laneY[l], (B.laneY[l - 1] as number) + (B.laneH[l - 1] as number));
  B.pos.forEach((p, i) => { const u = units[i] as Unit; assert.ok(p.x > (B.colX[u.col] as number) && p.x < (B.colX[u.col] as number) + (B.colW[u.col] as number)); assert.ok(p.y > (B.laneY[u.lane] as number) && p.y < (B.laneY[u.lane] as number) + (B.laneH[u.lane] as number)); });
});

test('layout: an empty plan and a link to nowhere are harmless', () => {
  assert.deepEqual(layoutBoard([], [], 0, 0, 5, 30, 8).pos, []);
  const B = layoutBoard([unit(0, 0)], [[0, 7], [0, 0]], 1, 1, 5, 30, 8);
  assert.equal(B.pos.length, 1);
});

test('force layout: deterministic, finite, linked tasks end up closer than unlinked ones, lone tasks sit in a grid apart', () => {
  const n = 120, edges: Array<[number, number]> = [];
  for (let i = 0; i < 100; i++) edges.push([i, (i * 7 + 1) % 100]); // one tangled cluster of 100; 20 tasks have no link
  const group = Array.from({ length: n }, (_, i) => i % 5);
  const a = forceLayout(n, edges, group, 120), b = forceLayout(n, edges, group, 120);
  assert.deepEqual(a, b);
  assert.ok([...a.x, ...a.y].every(Number.isFinite));
  const dist = (i: number, j: number) => Math.hypot((a.x[i] as number) - (a.x[j] as number), (a.y[i] as number) - (a.y[j] as number));
  const linked = edges.filter(([p, q]) => p !== q).reduce((s, [p, q]) => s + dist(p, q), 0) / edges.length;
  let far = 0, cnt = 0; for (let i = 0; i < 100; i++) for (let j = i + 1; j < 100; j += 7) { far += dist(i, j); cnt++; }
  assert.ok(linked < far / cnt, `linked ${linked.toFixed(0)} against ${(far / cnt).toFixed(0)} for any pair`);
  assert.ok(a.iso !== null);
  const [, iy] = a.iso as number[];
  for (let i = 100; i < n; i++) assert.ok((a.y[i] as number) > (iy as number), 'a lone task is under the cluster');
  assert.equal(new Set(Array.from({ length: 20 }, (_, k) => `${a.x[100 + k]}|${a.y[100 + k]}`)).size, 20, 'no two lone tasks on one spot');
  const all = forceLayout(3, [[0, 1], [1, 2], [2, 2], [0, 9]], [-1, -1, -1], 20);
  assert.equal(all.iso, null);
  assert.deepEqual(forceLayout(0, [], [], 10), { x: [], y: [], iso: null });
});

const html = (m: VizModel = viz()) => renderVizHtml(m);
const part = (h: string, tag: string) => (new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(h) as RegExpExecArray)[1] as string;

test('page: a hostile title cannot close the data block, open a tag or run; the JSON round-trips', () => {
  const h = html();
  assert.equal((h.match(/<script/g) ?? []).length, 2, 'exactly the data block and the one script');
  assert.equal((h.match(/<\/script>/g) ?? []).length, 2);
  assert.ok(!/<img|<!--/.test(h.replace(/<style>[\s\S]*?<\/style>/, '')), 'no hostile tag or comment start anywhere');
  const data = JSON.parse(/<script type="application\/json" id="plan">([\s\S]*?)<\/script>/.exec(h)?.[1] as string) as VizModel;
  assert.equal(data.tasks[1]?.t, HOSTILE.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim(), 'the title comes back as data, line separator folded to a space');
  assert.equal(embedJson({ a: '<>&\u2028\u2029' }), '{"a":"\\u003c\\u003e\\u0026\\u2028\\u2029"}');
});

test('page: the CSP names the hash of the one script and the one stylesheet, and nothing reaches the network', () => {
  const h = html(), sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
  const csp = /Content-Security-Policy" content="([^"]*)"/.exec(h)?.[1] as string;
  assert.ok(csp.includes(`script-src ${sha(/<script>([\s\S]*?)<\/script>/.exec(h)?.[1] as string)}`));
  assert.ok(csp.includes(`style-src ${sha(part(h, 'style'))}`));
  assert.ok(csp.startsWith("default-src 'none'"));
  assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
  assert.ok(!/(src|href|action)=|@import|url\(\s*['"]?https?:|fetch\(|XMLHttpRequest|WebSocket|importScripts|eval\(|new Function/.test(h.replace(/<script type="application\/json"[\s\S]*?<\/script>/, '')), 'no external reference, no eval');
});

test('page: deterministic, the script parses, the layout shipped is the layout tested', () => {
  assert.equal(html(), html());
  const script = /<script>([\s\S]*?)<\/script>/.exec(html())?.[1] as string;
  assert.doesNotThrow(() => new vm.Script(script), 'the page script is valid JavaScript');
  assert.ok(script.includes(layoutSource()), 'the page carries the exact layout functions');
  assert.ok(!/\bas (number|Unit)\b|: number\b/.test(layoutSource()), 'type annotations are stripped from the shipped source');
});

test('performance: a 2,000 task plan with 6,000 links is built, laid out and rendered in a few seconds and stays one small file', () => {
  const tickets = Array.from({ length: 2000 }, (_, i) => tk(`T-${String(i).padStart(4, '0')}`, { epic: `E${i % 60}`, sp: 1 + (i % 8) }));
  const schedule = tickets.map((t, i) => ({ key: t.key, owner: ['Ana', 'Ben', 'Cy', 'Di'][i % 4], sprint: 1 + (i % 14) }));
  const edges = Array.from({ length: 6000 }, (_, i) => ({ consumer: tickets[(i * 7 + 13) % 2000]?.key as string, producer: tickets[(i * 3) % 2000]?.key as string })).filter((e) => e.consumer !== e.producer);
  const m = buildModel({ tickets, edges, schedule, config: { caps: { default: 100 } } });
  const t0 = Date.now(), v = buildVizModel(m, readySet(m, []), []), h = renderVizHtml(v);
  const units: Unit[] = v.tasks.map((t) => unit(((t.s ?? 1) - 1), Math.max(0, t.o), t.e + 1));
  const B = layoutBoard(units, v.links.map(([a, b]) => [b, a] as [number, number]), 14, 4, 5, 30, 20);
  const ms = Date.now() - t0;
  assert.ok(ms < 60_000, `build, render and layout took ${ms} ms`);
  assert.ok(h.length < 2_000_000, `${h.length} bytes`);
  assert.equal(B.pos.length, 2000);
});

let BASE = '';
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const BIN = path.join(import.meta.dirname, '../bin/plangraph');
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 60000 });
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-viz-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('command: graph --html prints one page for the whole plan, reads only, and refuses what does not fit', () => {
  const d = path.join(BASE, 'p'); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(path.join(d, '.plangraph', 'tickets.jsonl'), jl([tk('T-1'), tk('T-2', { summary: HOSTILE })]));
  fs.writeFileSync(path.join(d, '.plangraph', 'edges.jsonl'), jl([{ consumer: 'T-2', producer: 'T-1', kind: 'plan_need' }]));
  fs.writeFileSync(path.join(d, '.plangraph', 'schedule.jsonl'), jl([{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }, { version: 'current', key: 'T-2', owner: 'Ana', sprint: 3 }]));
  adoptPlanDir(path.join(d, '.plangraph'), { track: false });
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  const before = fs.readdirSync(path.join(d, '.plangraph')).sort().join();
  const r = run(d, ['graph', '--html']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith('<!DOCTYPE html>'));
  assert.ok(!r.stdout.includes('<img src=x'), 'the hostile title is escaped');
  assert.equal(r.stdout, run(d, ['graph', '--html']).stdout, 'the same plan gives the same bytes');
  assert.equal(fs.readdirSync(path.join(d, '.plangraph')).sort().join(), before, 'nothing was written');
  for (const bad of [['graph', 'T-1', '--html'], ['graph', '--html', '--depth', '2'], ['graph', '--html', '--format', 'dot'], ['graph']]) assert.equal(run(d, bad).status, 2, bad.join(' '));
});

test('performance: the force layout grows about linearly with the plan (4x the tasks takes well under 16x the time), however slow the machine', () => {
  const run = (n: number): number => {
    const edges: Array<[number, number]> = Array.from({ length: 3 * n }, (_, i) => [(i * 7 + 13) % n, (i * 3) % n]);
    const group = Array.from({ length: n }, (_, i) => i % 60);
    let best = Infinity;
    for (let r = 0; r < 2; r++) { const t0 = performance.now(); forceLayout(n, edges, group, 120); best = Math.min(best, performance.now() - t0); }
    return best;
  };
  const small = run(1000), big = run(4000);
  assert.ok(big < 12 * Math.max(small, 5), `1,000 tasks ${small.toFixed(0)} ms, 4,000 tasks ${big.toFixed(0)} ms: more than 12x`);
  assert.ok(big < 120_000, `4,000 tasks took ${big.toFixed(0)} ms`);
});
