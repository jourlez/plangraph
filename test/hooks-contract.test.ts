// hooks/hooks.json against the Claude Code hook contract (https://code.claude.com/docs/en/hooks): the SessionStart card never fetches or writes
// documents, and the consent hook blocks the tool call when the hook itself fails (crash, timeout), because the default is to let the call run.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, run, cleanup } from './helpers/hook-world.ts';
import { FAST_CARD_BUDGET_SECONDS } from '../src/commands/refresh.ts';
import { INDEX_FILE } from '../src/db.ts';

after(cleanup);
const ROOT = path.resolve(import.meta.dirname, '..');
interface Hook { type: string; command: string; args: string[]; timeout: number; onFailure?: string; async?: boolean; if?: string }
const hooks = (JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Hook[] }>> }).hooks;

test('SessionStart card never fetches: --fast goes with --refresh, and the timeout is unchanged', () => {
  const h = hooks.SessionStart?.[0]?.hooks[0] as Hook;
  assert.deepEqual(h.args, ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'card', '--if-present', '--refresh', '--fast']);
  assert.equal(h.timeout, 10);
  assert.equal(h.onFailure, undefined, 'a failing card never blocks a session');
});

test('the consent hook blocks the tool call when the hook itself fails; no other hook blocks', () => {
  const pre = hooks.PreToolUse?.[0] as { matcher: string; hooks: Hook[] };
  assert.equal(pre.matcher, 'Bash|Write|Edit|MultiEdit|NotebookEdit');
  assert.equal(pre.hooks[0]?.onFailure, 'block');
  assert.deepEqual(pre.hooks[0]?.args, ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'consent-hook']);
  for (const ev of ['SessionStart', 'UserPromptSubmit']) for (const g of hooks[ev] ?? []) for (const h of g.hooks) assert.notEqual(h.onFailure, 'block', `${ev} must fail open`);
});

const editTicket = (dir: string): void => {
  const tdir = path.join(dir, 'nodes', 'ticket'), f = path.join(tdir, fs.readdirSync(tdir, { recursive: true, encoding: 'utf8' }).find((x) => x.endsWith('.pg')) as string);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('summary "ticket 1"', 'summary "renamed"'));
};

test('card --refresh --fast: the index step only, no fetch, no live document', async () => {
  const w = world();
  assert.equal((await run(w.root, ['maintain', 'build'])).code, 0);
  const steps: string[] = []; let fetched = 0;
  const deps = { syncFetch: async () => { fetched++; }, beforeStep: (n: string) => { steps.push(n); } };
  const r = await run(w.root, ['maintain', 'card', '--if-present', '--refresh', '--fast'], { deps });
  assert.equal(r.code, 0);
  assert.ok(r.out.some((l) => l.startsWith('plangraph ')), 'the card itself is printed');
  assert.equal(fetched, 0);
  assert.deepEqual(steps, ['index']);
  assert.equal(fs.existsSync(path.join(w.root, 'docs/plangraph')), false);
});

test('control: the same card without --fast fetches once and writes the live documents', async () => {
  const w = world();
  assert.equal((await run(w.root, ['maintain', 'build'])).code, 0);
  const steps: string[] = []; let fetched = 0;
  const deps = { syncFetch: async () => { fetched++; }, beforeStep: (n: string) => { steps.push(n); } };
  assert.equal((await run(w.root, ['maintain', 'card', '--if-present', '--refresh'], { deps })).code, 0);
  assert.equal(fetched, 1);
  assert.deepEqual(steps, ['index', 'fetch', 'index', 'docs']);
  assert.ok(fs.existsSync(path.join(w.root, 'docs/plangraph/roadmap.md')));
});

test('card --refresh --fast with a stale index stops the build at the fast budget, not at the default one', async () => {
  assert.equal(FAST_CARD_BUDGET_SECONDS, 4);
  const w = world();
  assert.equal((await run(w.root, ['maintain', 'build'])).code, 0);
  editTicket(w.dir); // the index is stale now
  const slow = [process.execPath, '-e', 'const t=Date.now();while(Date.now()-t<12000);']; // a build that outlives both budgets
  const t0 = Date.now();
  const r = await run(w.root, ['maintain', 'card', '--if-present', '--refresh', '--fast'], { deps: { buildCommand: slow } });
  const took = Date.now() - t0;
  assert.equal(r.code, 0);
  assert.ok(took >= 3500 && took < 7500, `stopped after ${took} ms: the 4 s fast budget, not the 8 s default`);
  assert.ok(fs.existsSync(path.join(w.dir, INDEX_FILE)), 'the old index is still there');
});

test('maintain refresh --fast (the git hooks) still regenerates the live documents', async () => {
  const w = world();
  assert.equal((await run(w.root, ['maintain', 'refresh', '--fast', '--quiet'])).code, 0);
  assert.ok(fs.existsSync(path.join(w.root, 'docs/plangraph/roadmap.md')));
});

test('timeout budget: every async, PostToolUse and SubagentStart handler has a timeout of 1 to 30 (the bootstrap only is declared 120), and the sync ones are unchanged', () => {
  const all = Object.entries(hooks).flatMap(([ev, gs]) => gs.flatMap((g) => g.hooks.map((h) => ({ ev, h, matcher: g.matcher }))));
  for (const { ev, h } of all) {
    if (h.args.includes('bootstrap')) { assert.equal(h.timeout, 120); continue; }
    if (ev === 'PostToolUse' || ev === 'SubagentStart' || h.async) assert.ok(h.timeout >= 1 && h.timeout <= 30, `${ev} ${h.args.join(' ')}`);
  }
  assert.equal(hooks.SessionStart?.[0]?.hooks[0]?.timeout, 10); assert.equal(hooks.UserPromptSubmit?.[0]?.hooks[0]?.timeout, 5); assert.equal(hooks.SubagentStart?.[0]?.hooks[0]?.timeout, 5);
});

test('exec form everywhere, no onFailure except the consent hook, every async handler is fire-and-forget, every PostToolUse handler has an if filter', () => {
  const all = Object.entries(hooks).flatMap(([ev, gs]) => gs.flatMap((g) => g.hooks.map((h) => ({ ev, h }))));
  for (const { ev, h } of all) {
    assert.equal(h.command, 'node'); assert.equal(h.args[0], '${CLAUDE_PLUGIN_ROOT}/src/entry.js');
    if (h.onFailure !== undefined) assert.deepEqual([ev, h.onFailure, h.args[2]], ['PreToolUse', 'block', 'consent-hook']);
    if (ev === 'PostToolUse') assert.ok(h.if && h.async === true, 'PostToolUse: if filter and async');
  }
  assert.deepEqual(hooks.PostToolUse?.map((g) => g.matcher), ['Bash', 'Edit|Write|MultiEdit|NotebookEdit']);
  assert.equal(hooks.SubagentStart?.[0]?.matcher, 'general-purpose|Explore|Plan');
  assert.deepEqual(all.filter(({ h }) => h.async).map(({ ev }) => ev).sort(), ['PostToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit']);
});

test('SessionStart: the card handler is the only sync one; the bootstrap handler is async for startup and resume only; the consent hook entry is unchanged', () => {
  const [card, boot] = hooks.SessionStart as Array<{ matcher?: string; hooks: Hook[] }>;
  assert.equal(card?.hooks[0]?.async, undefined);
  assert.equal(boot?.matcher, 'startup|resume'); assert.equal(boot?.hooks[0]?.async, true); assert.equal(boot?.hooks[0]?.onFailure, undefined);
  assert.deepEqual(boot?.hooks[0]?.args, ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'bootstrap', '--hook-json', 'SessionStart']);
  assert.deepEqual(hooks.PreToolUse, [{ matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'consent-hook'], timeout: 15, onFailure: 'block' }] }]);
});
