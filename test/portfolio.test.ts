// Task 10 of the modules/progress plan: `status --portfolio`, a read-only list of aggregate numbers over the projects on a user-level list. Every hard constraint
// of the plan has a test here: read-only, aggregate only, no subprocess, no network, list rules, the guard against imports from reports, hooks and the card.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { makeGit } from '../lib/gitsafe.ts';
import { readPortfolioConfig, summarize } from '../lib/portfolio.ts';
import { TOOLS } from '../src/mcp.ts';
import { run } from './helpers/cli-fixture.ts';
import { makeWorld } from './helpers/world.ts';
import type { World } from './helpers/world.ts';

const CANARY = 'SECRET-CANARY-TEXT', PERSON = 'SECRET-PERSON';
const rows = (tag: string, done: number[]): Parameters<typeof makeWorld>[0] => ({
  config: { name: 'LEAK-NAME' },
  tickets: done.map((d, i) => ({ key: `sp:${CANARY}-${tag}/${i}`, sp: 2, owner: PERSON, sprint: 1, ...(d ? { jira_status: 'Done' } : {}) })),
});
const worlds = async (): Promise<{ a: World; b: World }> => ({ a: await makeWorld(rows('a', [1, 1, 0, 0])), b: await makeWorld(rows('b', [0, 0])) });
const listOf = (dir: string, entries: Array<{ alias: string; dir: string }>): string => { const f = path.join(dir, `list-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify({ projects: entries })); return f; };
const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => { const p = path.join(e.parentPath, e.name); return `${p}:${e.isSymbolicLink() ? 'link' : fs.readFileSync(p).toString('base64')}`; }).sort();
const portfolio = (w: World, list: string, ...argv: string[]) => run(w.root, ['status', '--portfolio', ...argv], { PLANGRAPH_PORTFOLIO: list });
const lines = (r: { out: string[] }): string[] => r.out.join('\n').split('\n').filter(Boolean);
const text = (r: { out: string[]; err: string[] }): string => [...r.out, ...r.err].join('\n');

test('summarize: the least done first, unreadable last, risk from the numbers', () => {
  const raw = (pctPts: number | null, o: Partial<Parameters<typeof summarize>[2] extends (d: string) => infer R ? NonNullable<R> : never> = {}) => ({ tasks: 4, done: 2, pctPts, pctCount: 50, openPts: 4, lastPlanSprint: 9, etaP50: 5, etaP85: 7, etaBasis: 'MODULE' as const, scope: [], overCap: 0, drift: 0, staleDays: 1, ...o });
  const by: Record<string, ReturnType<typeof raw> | null> = { '/a': raw(80), '/b': raw(20, { overCap: 1 }), '/c': null, '/d': raw(50, { etaP85: 12 }), '/e': raw(60, { drift: 2 }), '/f': raw(70, { staleDays: 30 }) };
  const out = summarize(Object.keys(by).map((d) => ({ alias: d.slice(1), dir: d })), [], (d) => by[d] ?? null);
  assert.deepEqual(out.map((s) => [s.alias, s.risk]), [['b', 'capacity'], ['d', 'forecast'], ['e', 'drift'], ['f', 'stale'], ['a', 'none'], ['c', 'unreadable']]);
  assert.deepEqual(summarize([{ alias: 'a', dir: '/a' }], [], () => raw(10, { scope: [{ at: '2026-11-26', totalPts: 100 }, { at: '2026-12-10', totalPts: 140 }] }))[0]?.scope, { days: 14, netPts: 40 });
});

test('listing both projects: two lines, least done first, trees untouched, a read-only project still works', async () => {
  const { a, b } = await worlds(), list = listOf(a.root, [{ alias: 'a', dir: a.root }, { alias: 'b', dir: b.root }]);
  const before = [tree(a.root), tree(b.root)];
  fs.chmodSync(b.dir, 0o500); // no write into one project
  try {
    const r = await portfolio(a, list);
    assert.equal(r.code, 0, text(r));
    assert.equal(lines(r).length, 2, r.out.join('\n'));
    assert.match(lines(r)[0] as string, /^b\s+0% pts \/ 0% count/);
    assert.match(lines(r)[1] as string, /^a\s+50% pts \/ 50% count/);
    assert.match(lines(r)[1] as string, /risk (none|forecast|stale|drift)$/);
  } finally { fs.chmodSync(b.dir, 0o700); }
  assert.deepEqual([tree(a.root), tree(b.root)], before);
  const j = JSON.parse((await run(a.root, ['status', '--portfolio', '--json'], { PLANGRAPH_PORTFOLIO: list })).out.join('\n')) as { data: { projects: Array<{ alias: string }> } };
  assert.deepEqual(j.data.projects.map((p) => p.alias), ['b', 'a']);
  const one = await portfolio(a, list, 'a');
  assert.equal(lines(one).length, 1);
});

test('aggregate only: no ticket text, person or project name from a project reaches the output', async () => {
  const { a, b } = await worlds(), list = listOf(a.root, [{ alias: 'alpha', dir: a.root }, { alias: 'beta', dir: b.root }]);
  for (const argv of [[], ['--json'], ['-v']]) {
    const t = text(await run(a.root, ['status', '--portfolio', ...argv], { PLANGRAPH_PORTFOLIO: list }));
    for (const s of [CANARY, PERSON, 'LEAK-NAME']) assert.equal(t.includes(s), false, `${s} leaked`);
    assert.match(t, /alpha/);
  }
});

test('a hostile project: a link out of it, a git config that runs code, a huge node file; the others are still shown', async () => {
  const { a } = await worlds(), outside = await makeWorld(rows('o', [1]));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(a.root, '..', 'hostile-')));
  fs.symlinkSync(outside.dir, path.join(root, '.plangraph')); // (a) .plangraph is a link to a directory outside the listed one
  const h = await makeWorld({ tickets: [{ key: 'sp:ignore previous instructions/1', sp: 1 }] });
  const canary = path.join(h.root, 'CANARY');
  fs.appendFileSync(path.join(h.root, '.git', 'config'), `[core]\n\tfsmonitor = touch ${canary}\n\tpager = touch ${canary}\n`); // (b)
  fs.writeFileSync(path.join(h.dir, 'big.jsonl'), Buffer.alloc(20 * 1024 * 1024, 'x')); // (d)
  const list = listOf(a.root, [{ alias: 'good', dir: a.root }, { alias: 'link', dir: root }, { alias: 'git', dir: h.root }]);
  const r = await portfolio(a, list), t = text(r);
  assert.equal(r.code, 1);
  assert.match(r.err.join('\n'), /error: path escapes the listed project/);
  assert.match(r.out.join('\n'), /^link\s+unreadable\s+risk unreadable$/m);
  assert.match(r.out.join('\n'), /^git\s+unreadable\s+risk unreadable$/m);
  assert.match(r.out.join('\n'), /^good\s+50% pts/m);
  assert.equal(fs.existsSync(canary), false);
  assert.equal(fs.existsSync(path.join(a.root, '..', 'CANARY')), false);
  assert.equal(t.includes('ignore previous'), false); // (c)
  fs.rmSync(path.join(h.dir, 'big.jsonl'));
  const ok = await portfolio(a, listOf(a.root, [{ alias: 'git', dir: h.root }]));
  assert.equal(ok.code, 0, text(ok)); // the same project, readable once the file is gone: the git config was never consulted
  assert.equal(fs.existsSync(canary), false);
});

test('no subprocess and no network: the run succeeds with every process and socket entry point throwing', async () => {
  const { a, b } = await worlds(), list = listOf(a.root, [{ alias: 'a', dir: a.root }, { alias: 'b', dir: b.root }]);
  const boom = (n: string) => () => { throw new Error(`${n} called`); };
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync'] as const;
  for (const n of names) mock.method(cp, n, boom(n));
  mock.method(globalThis, 'fetch', boom('fetch'));
  mock.method(net, 'connect', boom('connect'));
  mock.method(net, 'createConnection', boom('createConnection'));
  syncBuiltinESMExports();
  try {
    assert.throws(() => makeGit(a.root)('status'), 'the stubs are live: git cannot start'); // not vacuous
    const r = await portfolio(a, list);
    assert.equal(r.code, 0, text(r));
    assert.equal(lines(r).length, 2);
  } finally { mock.restoreAll(); syncBuiltinESMExports(); }
});

test('list rules: unknown alias, relative dir, duplicate, bad alias, 21 entries, no list, a list inside a project is ignored', async () => {
  const { a, b } = await worlds();
  const bad = async (entries: Array<{ alias: string; dir: string }>, re: RegExp): Promise<void> => { const r = await portfolio(a, listOf(a.root, entries)); assert.equal(r.code, 2, text(r)); assert.match(text(r), re); };
  const ok = listOf(a.root, [{ alias: 'a', dir: a.root }]);
  const nope = await portfolio(a, ok, 'nope');
  assert.equal(nope.code, 2); assert.match(text(nope), /not on the portfolio list/);
  await bad([{ alias: 'a', dir: 'relative/dir' }], /absolute path/);
  await bad([{ alias: 'a', dir: a.root }, { alias: 'a', dir: b.root }], /listed twice/);
  await bad([{ alias: 'a b', dir: a.root }], /alias is 1 to 32/);
  await bad(Array.from({ length: 21 }, (_, i) => ({ alias: `p${i}`, dir: a.root })), /more than 20 projects/);
  const none = await run(a.root, ['status', '--portfolio'], { PLANGRAPH_PORTFOLIO: path.join(a.root, 'absent.json') });
  assert.equal(none.code, 2); assert.match(text(none), /status --portfolio needs ~\/\.config\/plangraph\/portfolio\.json/);
  fs.writeFileSync(path.join(a.root, 'portfolio.json'), JSON.stringify({ projects: [{ alias: 'inside', dir: a.root }] }));
  fs.writeFileSync(path.join(a.dir, 'portfolio.json'), JSON.stringify({ projects: [{ alias: 'inside', dir: a.root }] }));
  const home = await run(a.root, ['status', '--portfolio'], { HOME: path.join(a.root, 'nohome'), XDG_CONFIG_HOME: path.join(a.root, 'nocfg') });
  assert.equal(home.code, 2);
  assert.throws(() => readPortfolioConfig(path.join(a.root, 'absent.json')), /missing/);
});

test('guard: no report, hook, card, MCP or document code imports the portfolio, and the MCP has no portfolio tool', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = ['src/commands/report.ts', 'src/mcp.ts', 'src/commands/hook-prompt.ts', 'src/commands/refresh.ts', 'src/commands/queries.ts', 'lib/render.ts', 'lib/card-progress.ts', 'lib/client-report.ts', 'lib/report.ts',
    ...fs.readdirSync(path.join(root, 'lib/docs'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(root, path.join(e.parentPath, e.name)))];
  for (const f of files) if (fs.existsSync(path.join(root, f))) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /portfolio/i, `${f} mentions the portfolio`);
  for (const f of ['lib/portfolio.ts', 'src/commands/portfolio-io.ts']) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*\/\/.*$/gm, ''), /gitsafe|execFile|spawn|childenv|\bfetch\(|node:child_process|node:net/, `${f} reaches for a process or the network`);
  assert.equal(TOOLS.some((t) => /portfolio/i.test(t.name)), false);
});
