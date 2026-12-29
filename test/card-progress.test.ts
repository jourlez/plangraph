// Task 5 of the modules/progress plan: the one progress line of the session card (lib/card-progress.ts), written by `maintain refresh`, read by the card hook, repeated once on the first prompt.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { progressLine, readCardProgress } from '../lib/card-progress.ts';
import type { Ctx } from '../src/context.ts';
import type { CardProgress } from '../lib/card-progress.ts';
import { renderCard, estTokens } from '../lib/render.ts';
import { buildModel } from '../lib/model.ts';
import { makeWorld } from './helpers/world.ts';
import { world as hookWorld, run as hookRun, cleanup } from './helpers/hook-world.ts';
import type { Ticket } from '../lib/model.ts';
import { assertMode } from './helpers/posix-mode.ts';

after(cleanup);
const base: CardProgress = { fp: 'a1', at: '2026-12-01', pctPts: 62.4, pctCount: 58, finish: { p50: 14, p85: 16 }, modules: 5, behind: 3 };

test('progressLine: the full line, the count fallback, unknown finish, no modules', () => {
  assert.equal(progressLine(base, 'a1'), 'progress: 62% pts done, finish S14-S16, 3 of 5 modules behind plan');
  assert.equal(progressLine(base, 'zz'), null);
  assert.equal(progressLine(null, 'a1'), null);
  assert.match(progressLine({ ...base, pctPts: null }, 'a1') as string, /^progress: 58% of tickets done, finish S14-S16/);
  assert.match(progressLine({ ...base, finish: { p50: null, p85: null } }, 'a1') as string, /no forecast \(needs 3 finished sprints of this plan: plangraph record history\)/);
  assert.equal(progressLine({ ...base, modules: 0, behind: 0 }, 'a1'), 'progress: 62% pts done, finish S14-S16');
  assert.equal(progressLine({ ...base, behind: null }, 'a1'), 'progress: 62% pts done, finish S14-S16');
});

test('progressLine: hostile numbers give no line and every line is ASCII on one line', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -3]) {
    assert.equal(progressLine({ ...base, pctPts: bad }, 'a1'), null);
    assert.equal(progressLine({ ...base, pctPts: null, pctCount: bad }, 'a1'), null);
    assert.equal(progressLine({ ...base, finish: { p50: bad, p85: 16 } }, 'a1'), null);
    assert.equal(progressLine({ ...base, modules: bad }, 'a1'), null);
  }
  assert.equal(progressLine({ ...base, fp: 'a1\nINJECT' } as CardProgress, 'a1\nINJECT'), progressLine({ ...base }, 'a1'));
  for (const p of [base, { ...base, pctPts: null }, { ...base, finish: { p50: null, p85: null } }]) assert.match(progressLine(p, 'a1') as string, /^[ -~]+$/);
});

const ticket = (n: number): Ticket => ({ key: `X-${n}`, summary: `s${n}`, epic: '', sp: 3, jira_status: '', verdict: n % 2 ? 'READY' : 'UNSURE', verdict_source: '', first_verdict: '', owner: 'Ana', sprint: 1 } as unknown as Ticket);

test('renderCard: the progress line is the 2nd or 3rd line, the card stays within 250 tokens, and a tight budget drops it before the first line and STALE', () => {
  const model = buildModel({ tickets: Array.from({ length: 40 }, (_, i) => ticket(i)), schedule: Array.from({ length: 40 }, (_, i) => ({ version: 'current', key: `X-${i}`, owner: `P${i % 7}`, sprint: 1 + (i % 4) })), config: { cap: { default: 5 } } as never });
  const line = progressLine(base, 'a1') as string;
  const card = renderCard(model, { fp: 'abcdef12', progress: line, work: { done: 3, ready: 4, waiting: 5 } });
  const lines = card.split('\n');
  assert.ok(lines.slice(1, 3).includes(line), card);
  assert.ok(estTokens(`${card}\n`) <= 250, `${estTokens(`${card}\n`)} tokens`);
  const tight = renderCard(model, { fp: 'abcdef12', progress: line, stale: true }, { maxTokens: 45 });
  assert.ok(!tight.includes('progress:'));
  assert.match(tight, /^plangraph abcdef12/);
  assert.match(tight, /STALE:/);
  assert.equal(renderCard(model, { fp: 'abcdef12' }), renderCard(model, { fp: 'abcdef12', progress: '' }));
});

const closed = (n: number, done: boolean) => ({ xid: `T-${n}`, status: done ? 'Done' : 'To Do', sprint_state: 'closed' as const, sprint_name: `Sprint ${n % 3 + 1}`, sprint_id: String(10 + (n % 3)), story_points: 3 });
const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];
const wtickets = Array.from({ length: 12 }, (_, i) => ({ key: `sp:p/${i}`, sp: 3, sprint: 1 + (i % 3), files: [i % 2 ? 'apps/web/a.ts' : 'packages/core/b.ts'], tracker: closed(i, i < 6) }));

test('CLI: refresh --fast writes cache/card-progress.json, the card prints the line, an index change drops it, the stored numbers need no tracker cache', async () => {
  const w = await makeWorld({ commits, tickets: wtickets });
  await w.run(['ingest', 'modules']);
  const env = { PLANGRAPH_CARD: 'on' };
  const file = path.join(w.dir, 'cache', 'card-progress.json');
  assert.equal(fs.existsSync(file), false);
  const r = await w.run(['maintain', 'refresh', '--fast', '--quiet']);
  assert.equal(r.code, 0);
  assertMode(file, 0o600);
  const { run } = await import('./helpers/cli-fixture.ts');
  const card = await run(w.root, ['maintain', 'card', '--if-present'], env);
  assert.match(card.out.join('\n'), /^progress: \d+% pts done, finish S\d+(-S\d+)?( \(from \d+ sprints\))?(, \d+ of \d+ modules behind plan)?$/m);
  // the stored numbers are read without touching the tracker cache (the card itself still reads it for the done tier of Task 0: not asserted here)
  const jira = path.join(w.dir, 'cache', 'jira.jsonl');
  fs.chmodSync(jira, 0o000);
  try { assert.equal(readCardProgress({ dir: w.dir } as Ctx)?.modules, 2); } finally { fs.chmodSync(jira, 0o600); }
  // an index change without a refresh: the stored numbers belong to another index
  const store = (await import('../lib/planstore.ts')).openStore({ dir: w.dir, root: w.root, now: () => new Date(1795305600 * 1000) });
  const rows = store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>;
  store.writeKind('ticket', rows.map((t) => (t.key === 'sp:p/0' ? { ...t, sp: 8 } : t)) as never);
  await w.run(['maintain', 'build']);
  const after2 = await run(w.root, ['maintain', 'card', '--if-present'], env);
  assert.equal(after2.code, 0); assert.deepEqual(after2.err, []);
  assert.ok(!after2.out.join('\n').includes('progress:'));
});

test('hook: the first prompt of a session carries the progress line once; a new session again; off prints nothing', async () => {
  const w = hookWorld();
  await hookRun(w.root, ['maintain', 'refresh', '--fast', '--quiet', '--budget', '30']); // the build is a child process: a Windows runner under load needs more than the 8 s default
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'card-progress.json')), true);
  const prompt = (session: string): string => JSON.stringify({ session_id: session, prompt: 'hello', hook_event_name: 'UserPromptSubmit' });
  const first = await hookRun(w.root, ['maintain', 'hook'], { stdin: prompt('s1') });
  assert.equal(first.code, 0);
  assert.equal(first.out.length, 1);
  const c = (JSON.parse(first.out[0] as string) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(c, /progress: \d+% (pts done|of tickets done)/);
  assert.ok(estTokens(first.out[0] as string) <= 200);
  assert.deepEqual((await hookRun(w.root, ['maintain', 'hook'], { stdin: prompt('s1') })).out, []);
  assert.equal((await hookRun(w.root, ['maintain', 'hook'], { stdin: prompt('s2') })).out.length, 1);
  assert.deepEqual((await hookRun(w.root, ['maintain', 'hook'], { stdin: prompt('s3'), env: { PLANGRAPH_CARD: 'off' } })).out, []);
});
