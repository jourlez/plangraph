// Teeth for src/commands/doctor-automation.ts (automationLines): each assertion fails on the single-line mutant it was written for.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, run, tmp, world } from './helpers/hook-world.ts';
import { genPlan } from './fixtures/gen.ts';
import { writePlanDir, adoptPlanDir } from './helpers/plan-dir.ts';
import { makeContext as makeContextRaw } from '../src/context.ts';
import { automationLines } from '../src/commands/doctor-automation.ts';
import type { Ctx } from '../src/context.ts';

// every context a test makes is released when the file ends: Windows cannot remove an index file a context still holds open
const openContexts: Array<{ release?: () => void }> = [];
const makeContext: typeof makeContextRaw = (o) => { const c = makeContextRaw(o); openContexts.push(c); return c; };
after(() => { for (const c of openContexts) c.release?.(); });

after(cleanup);
const NOW = new Date('2026-11-20T10:00:00Z');
const ctxAt = (root: string, env: Record<string, string> = {}, now = NOW): Ctx => makeContext({ cwd: root, env: { PATH: process.env.PATH, HOME: tmp(), LC_ALL: 'C', ...env }, now: () => now, io: { out: () => {}, err: () => {}, raw: () => {} } as never }) as unknown as Ctx;
const put = (f: string, text: string): void => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const lines = async (root: string, env: Record<string, string> = {}): Promise<string[]> => { const c = ctxAt(root, env); try { return await automationLines(c); } finally { c.release?.(); } }; // the index handle is closed before the next build replaces the file (Windows)
const settings = (o: unknown): string => { const h = tmp(); put(path.join(h, '.claude', 'settings.json'), typeof o === 'string' ? o : JSON.stringify(o)); return h; };
const opts = (l: string[]): string => l.find((x) => x.startsWith('automation: plugin options')) as string;
const hooks = (l: string[]): string => l.find((x) => x.startsWith('automation: hooks')) as string;
const built = async () => { const w = world(), b = await run(w.root, ['maintain', 'build']); assert.equal(b.code, 0, `${b.out.join('\n')}\n${b.err.join('\n')}`); return w; };
function bigWorld(n: number): { root: string; dir: string } {
  const root = tmp(), dir = path.join(root, '.plangraph'); git(root, 'init', '-q', '-b', 'main');
  const p = genPlan({ n, people: 3, seed: 4, prefix: 'ABC', density: 0 });
  writePlanDir(dir, p); adoptPlanDir(dir); fs.writeFileSync(path.join(dir, '.gitignore'), 'cache/\nplangraph.sqlite*\n.txn/\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'plan'); return { root, dir };
}

test('plugin options: the first plangraph@ entry of the user settings, fixed words only, defaults when unset', async () => {
  const w = await built();
  assert.equal(opts(await lines(w.root, { HOME: tmp() })), 'automation: plugin options card auto, prompt_hook auto, auto_refresh on');
  assert.equal(opts(await lines(w.root, { HOME: settings({ pluginConfigs: { 'plangraph@x': { options: { card: 'on', prompt_hook: 'off', auto_refresh: 'off' } } } }) })), 'automation: plugin options card on, prompt_hook off, auto_refresh off');
  assert.equal(opts(await lines(w.root, { HOME: settings({ pluginConfigs: { 'other@x': { options: { card: 'on', prompt_hook: 'on', auto_refresh: 'off' } } } }) })), 'automation: plugin options card auto, prompt_hook auto, auto_refresh on', 'another plugin is not ours');
  assert.equal(opts(await lines(w.root, { HOME: settings({ pluginConfigs: { 'other@x': { options: { card: 'on' } }, 'plangraph@y': { options: { card: 'off' } } } }) })), 'automation: plugin options card off, prompt_hook auto, auto_refresh on');
  assert.equal(opts(await lines(w.root, { HOME: settings({ pluginConfigs: { 'plangraph@x': { options: { card: 'EVIL', prompt_hook: 3, auto_refresh: null } } } }) })), 'automation: plugin options card auto, prompt_hook auto, auto_refresh on');
});

test('disableAllHooks: each settings scope is named, the user one first, only the value true counts, 1 MiB is read and one byte more is not', async () => {
  const w = await built(), off = JSON.stringify({ disableAllHooks: true });
  const ON = 'automation: hooks enabled (the VS Code extension and the CLI share them; list them with / then Hooks)';
  assert.equal(hooks(await lines(w.root, { HOME: tmp() })), ON);
  assert.equal(hooks(await lines(w.root, { HOME: settings(off) })), 'automation: hooks are switched off by disableAllHooks in user settings');
  put(path.join(w.root, '.claude', 'settings.json'), off); assert.equal(hooks(await lines(w.root, { HOME: tmp() })), 'automation: hooks are switched off by disableAllHooks in project settings');
  fs.rmSync(path.join(w.root, '.claude', 'settings.json')); put(path.join(w.root, '.claude', 'settings.local.json'), off); assert.equal(hooks(await lines(w.root, { HOME: tmp() })), 'automation: hooks are switched off by disableAllHooks in local settings');
  put(path.join(w.root, '.claude', 'settings.json'), off); assert.equal(hooks(await lines(w.root, { HOME: settings(off) })), 'automation: hooks are switched off by disableAllHooks in user settings', 'user before project before local');
  assert.equal(hooks(await lines(w.root, { HOME: tmp() })), 'automation: hooks are switched off by disableAllHooks in project settings', 'project before local');
  fs.rmSync(path.join(w.root, '.claude'), { recursive: true });
  for (const v of ['"yes"', '1', '"true"', 'false']) assert.equal(hooks(await lines(w.root, { HOME: settings(`{"disableAllHooks":${v}}`) })), ON, v);
  const pad = (n: number): string => `{"disableAllHooks":true,"pad":"${'x'.repeat(n)}"}`, head = pad(0).length;
  assert.match(hooks(await lines(w.root, { HOME: settings(pad((1 << 20) - head)) })), /switched off/, 'exactly 1 MiB');
  assert.equal(hooks(await lines(w.root, { HOME: settings(pad((1 << 20) - head + 1)) })), ON, 'one byte more');
});

test('refresh line, last refresh wording and the activation line', async () => {
  const w = await built(), L = (env: Record<string, string> = {}) => lines(w.root, { HOME: tmp(), ...env });
  assert.equal((await L()).find((l) => l.includes('fingerprint-driven')), 'automation: refresh is fingerprint-driven (session start, prompts, git commands by Claude); git hooks are optional and not required');
  fs.mkdirSync(path.join(w.root, '.githooks'));
  assert.equal((await L()).find((l) => l.includes('fingerprint-driven')), 'automation: refresh is fingerprint-driven (session start, prompts, git commands by Claude); git hooks are optional and not required; .githooks exists (setup githooks wrote it)');
  const marker = path.join(w.dir, 'cache', 'refresh.at'), at = (secondsAgo: number): void => put(marker, `${new Date(NOW.getTime() - secondsAgo * 1000).toISOString().slice(0, 19)}Z\n`);
  const last = async (): Promise<string> => (await L()).find((l) => l.startsWith('automation: last refresh')) as string;
  assert.equal(await last(), 'automation: last refresh never');
  for (const [s, want] of [[0, 'just now'], [60, 'just now'], [89, 'just now'], [90, '2 minutes ago'], [150, '3 minutes ago'], [3600, '60 minutes ago']] as const) { at(s); assert.equal(await last(), `automation: last refresh ${want}`, `${s} s`); }
  assert.equal((await L()).find((l) => l.startsWith('automation: activation')), 'automation: activation on');
  assert.equal((await L({ PLANGRAPH_AUTO: 'off' })).find((l) => l.startsWith('automation: activation')), 'automation: activation off (killed by env PLANGRAPH_AUTO=off)');
  assert.equal((await L({ CI: '1' })).find((l) => l.startsWith('automation: activation')), 'automation: activation off (killed by env CI)');
});

test('live documents: none built yet, then the built count, then the stale count', async () => {
  const w = await built(), docs = async (): Promise<string> => (await lines(w.root, { HOME: tmp() })).find((l) => l.startsWith('automation: live documents')) as string;
  assert.equal(await docs(), 'automation: live documents: none built yet');
  { const b = await run(w.root, ['docs', 'build']); assert.equal(b.code, 0, `${b.out.join('\n')}\n${b.err.join('\n')}`); }
  assert.equal(await docs(), 'automation: live documents: 11 built, 0 stale (docs build --auto rebuilds them)');
  const tdir = path.join(w.dir, 'nodes', 'ticket'), f = path.join(tdir, fs.readdirSync(tdir, { recursive: true, encoding: 'utf8' }).find((x) => x.endsWith('.pg')) as string);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('summary "ticket 1"', 'summary "renamed"')); { const b2 = await run(w.root, ['maintain', 'build']); assert.equal(b2.code, 0, `${b2.out.join('\n')}\n${b2.err.join('\n')}`); }
  const stale = /^automation: live documents: 11 built, (\d+) stale \(docs build --auto rebuilds them\)$/.exec(await docs());
  assert.ok(stale && Number(stale[1]) >= 1 && Number(stale[1]) < 11, 'some, not all, documents are stale');
});

test('the graph line: tickets, the card flag, and intent facts too small / validated by the 150-ticket and (5 modules or 1 finished sprint) rule', async () => {
  const progress = (dir: string, modules: number, finished: number): void => put(path.join(dir, 'cache', 'card-progress.json'), JSON.stringify({ fp: 'x', modules, finished }));
  const graph = async (root: string): Promise<string> => (await lines(root, { HOME: tmp() })).find((l) => l.startsWith('automation: graph')) as string;
  const small = await built(); progress(small.dir, 9, 9);
  assert.equal(await graph(small.root), 'automation: graph 6 tickets, card validated, intent facts too small');
  const b149 = bigWorld(149); assert.equal((await run(b149.root, ['maintain', 'build'])).code, 0); progress(b149.dir, 9, 9);
  assert.equal(await graph(b149.root), 'automation: graph 149 tickets, card validated, intent facts too small', '149 tickets');
  const big = bigWorld(150); assert.equal((await run(big.root, ['maintain', 'build'])).code, 0);
  assert.equal(await graph(big.root), 'automation: graph 150 tickets, card validated, intent facts too small', 'no progress numbers');
  progress(big.dir, 4, 0); assert.equal(await graph(big.root), 'automation: graph 150 tickets, card validated, intent facts too small', '4 modules, none finished');
  progress(big.dir, 5, 0); assert.equal(await graph(big.root), 'automation: graph 150 tickets, card validated, intent facts validated', '5 modules');
  progress(big.dir, 0, 1); assert.equal(await graph(big.root), 'automation: graph 150 tickets, card validated, intent facts validated', 'one finished sprint');
});

test('the bootstrap line: only a string that starts with a date, shown as the date', async () => {
  const w = await built(), bj = path.join(w.dir, 'cache', 'bootstrap.json'), find = async (): Promise<string | undefined> => (await lines(w.root, { HOME: tmp() })).find((l) => l.includes('created by bootstrap'));
  assert.equal(await find(), undefined);
  put(bj, JSON.stringify({ at: '2026-11-20T10:00:00Z', mode: 'local' }));
  assert.equal(await find(), 'automation: local graph created by bootstrap on 2026-11-20 (ignored by git); undo: delete .plangraph and the plangraph-local block of .git/info/exclude');
  for (const at of [20261120, 'yesterday', '', null, ['2026-11-20']]) { put(bj, JSON.stringify({ at })); assert.equal(await find(), undefined, JSON.stringify(at)); }
  put(bj, 'not json'); assert.equal(await find(), undefined);
});

test('without an index the section still prints its other lines and the closing one', async () => {
  const root = tmp(); git(root, 'init', '-q', '-b', 'main'); put(path.join(root, '.plangraph', 'config.json'), '{}');
  const l = await lines(root, { HOME: tmp() });
  assert.equal(l.at(-1), 'automation: status line not used (the VS Code extension does not render it)');
  assert.ok(!l.some((x) => x.startsWith('automation: graph') || x.startsWith('automation: live documents')));
  assert.ok(l.some((x) => x.startsWith('automation: activation')));
});
