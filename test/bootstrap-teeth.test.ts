// Teeth for lib/bootstrap/{detect,exclude,policy}.ts: every behaviour below was checked by breaking the implementation one line at a time (scripts-free, by hand):
// each case fails on its mutation. The first tests of these modules (test/bootstrap-*.test.ts) were written after the code and left these lines unpinned.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, tmp } from './helpers/hook-world.ts';
import { wsRepo } from './helpers/bootstrap-repo.ts';
import { detect } from '../lib/bootstrap/detect.ts';
import { applyExclude, planExcludeBlock } from '../lib/bootstrap/exclude.ts';
import { INJECT_VALIDATED, INTENT_MIN_TICKETS, intentSizeOk, mayInject, policyOf } from '../lib/bootstrap/policy.ts';
import type { Policy } from '../lib/bootstrap/policy.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

after(cleanup);
const put = (root: string, rel: string, text = ''): void => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const bare = (): string => { const r = tmp(); git(r, 'init', '-q', '-b', 'main'); return r; };

// ---------- detect ----------
test('detect: git is true only when .git exists (a directory or a worktree pointer file)', () => {
  assert.equal(detect(tmp()).git, false);
  assert.equal(detect(bare()).git, true);
  const wt = tmp(); put(wt, '.git', 'gitdir: /elsewhere\n'); assert.equal(detect(wt).git, true);
});

test('detect: a root that does not exist or cannot be read gives no entries and never throws', () => {
  const d = detect(path.join(tmp(), 'missing'));
  assert.deepEqual([d.git, d.planDir, d.off, d.moduleSignals], [false, 'none', false, []]);
});

test('detect: .plangraph is committed only as a real directory: absent is none, a regular file and a symlink are unsafe', () => {
  const r = bare();
  assert.equal(detect(r).planDir, 'none');
  put(r, '.plangraph', 'not a directory'); assert.equal(detect(r).planDir, 'unsafe');
  fs.rmSync(path.join(r, '.plangraph')); fs.symlinkSync(r, path.join(r, '.plangraph')); assert.equal(detect(r).planDir, 'unsafe');
  fs.rmSync(path.join(r, '.plangraph')); fs.mkdirSync(path.join(r, '.plangraph')); assert.equal(detect(r).planDir, 'committed');
});

test('detect: a root marker counts only as a regular file; the six names each give their own signal', () => {
  const r = bare();
  for (const f of ['pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json', 'go.work', 'CODEOWNERS']) put(r, f, 'x');
  assert.deepEqual(detect(r).moduleSignals, ['pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json', 'go.work', 'CODEOWNERS']);
  const d = bare(); fs.mkdirSync(path.join(d, 'turbo.json')); fs.symlinkSync(path.join(r, 'nx.json'), path.join(d, 'nx.json'));
  assert.deepEqual(detect(d).moduleSignals, [], 'a directory or a link named like a marker is no signal');
});

test('detect: .github/CODEOWNERS is a signal once, even next to a root CODEOWNERS; as a directory it is none', () => {
  const a = bare(); put(a, '.github/CODEOWNERS', '* @x'); assert.deepEqual(detect(a).moduleSignals, ['CODEOWNERS']);
  const b = bare(); put(b, '.github/CODEOWNERS', '* @x'); put(b, 'CODEOWNERS', '* @x'); assert.deepEqual(detect(b).moduleSignals, ['CODEOWNERS']);
  const c = bare(); fs.mkdirSync(path.join(c, '.github', 'CODEOWNERS'), { recursive: true }); assert.deepEqual(detect(c).moduleSignals, []);
  const d = bare(); put(d, '.github/other', 'x'); assert.deepEqual(detect(d).moduleSignals, []);
});

test('detect: package.json workspaces is a signal for an array or an object, not for a string, a missing key, invalid JSON, null or a file over 1 MiB', () => {
  const sig = (text: string): string[] => { const r = bare(); put(r, 'package.json', text); return detect(r).moduleSignals; };
  assert.deepEqual(sig('{"workspaces":["a"]}'), ['package.json workspaces']);
  assert.deepEqual(sig('{"workspaces":{"packages":["a"]}}'), ['package.json workspaces']);
  assert.deepEqual(sig('{"workspaces":"a"}'), []);
  assert.deepEqual(sig('{"workspaces":3}'), []);
  assert.deepEqual(sig('{"name":"x"}'), []);
  assert.deepEqual(sig('null'), []);
  assert.deepEqual(sig('{not json'), []);
  const pad = (n: number): string => `{"workspaces":["a"],"pad":"${'x'.repeat(n)}"}`;
  const head = pad(0).length;
  assert.deepEqual(sig(pad((1 << 20) - head)), ['package.json workspaces'], 'exactly 1 MiB is read');
  assert.deepEqual(sig(pad((1 << 20) - head + 1)), [], 'one byte more is ignored');
});

test('detect: apps/ and packages/ are signals only as real, non-empty directories (a link to a directory is not followed)', () => {
  const r = bare(); fs.mkdirSync(path.join(r, 'apps')); fs.mkdirSync(path.join(r, 'packages')); put(r, 'packages/a/x', '');
  assert.deepEqual(detect(r).moduleSignals, ['packages/'], 'empty apps/ is no signal');
  const l = bare(); const real = tmp(); put(real, 'a/x', ''); fs.symlinkSync(real, path.join(l, 'apps'));
  assert.deepEqual(detect(l).moduleSignals, [], 'a symlinked apps/ is not followed');
  const f = bare(); put(f, 'apps', 'a file'); assert.deepEqual(detect(f).moduleSignals, []);
});

test('detect: at most 2,000 directory entries are read, and the 2,000th still counts', () => {
  const root = bare();
  const fake = (marker: number): { reads: number; restore: () => void } => {
    const state = { reads: 0 };
    const orig = fs.opendirSync.bind(fs);
    const m = mock.method(fs, 'opendirSync', ((dir: string, ...rest: unknown[]) => {
      if (dir !== root) return (orig as (...a: unknown[]) => unknown)(dir, ...rest);
      let i = 0;
      return { readSync: () => { state.reads++; if (i >= 5000) return null; const n = i++; return { name: n === marker ? 'turbo.json' : `f${n}` }; }, closeSync: () => {} };
    }) as never);
    return { get reads() { return state.reads; }, restore: () => m.mock.restore() } as { reads: number; restore: () => void };
  };
  put(root, 'turbo.json', 'x'); // the real file the fake names
  const inside = fake(1999);
  try { assert.deepEqual(detect(root).moduleSignals, ['turbo.json']); assert.equal(inside.reads, 2001, 'stops after the cap'); } finally { inside.restore(); }
  const outside = fake(2000);
  try { assert.deepEqual(detect(root).moduleSignals, [], 'entry 2,001 is never read'); } finally { outside.restore(); }
});

// ---------- exclude ----------
const BEGIN = '# plangraph-local begin', END = '# plangraph-local end';
const exFile = (r: string): string => path.join(r, '.git', 'info', 'exclude');

test('exclude: the exact bytes written for each shape of the existing file, and the exact bytes removed', () => {
  const block = `${BEGIN}\n/.plangraph/\n${END}\n`, blockNl = `\n${BEGIN} (line end added)\n/.plangraph/\n${END}\n`;
  const cases: Array<[string, string]> = [['', block], ['*.log\n', `*.log\n${block}`], ['# c\r\n*.tmp\r\n', `# c\r\n*.tmp\r\n${block}`], ['*.tmp\nno-final-newline', `*.tmp\nno-final-newline${blockNl}`]];
  for (const [original, want] of cases) {
    const r = wsRepo(); fs.writeFileSync(exFile(r), original);
    assert.equal(planExcludeBlock(r, 'add')?.text, want, JSON.stringify(original));
    assert.equal(applyExclude(r, 'add'), true); assert.equal(fs.readFileSync(exFile(r), 'utf8'), want);
    assert.equal(planExcludeBlock(r, 'add')?.text, want, 'a second add changes nothing');
    assert.equal(planExcludeBlock(r, 'remove')?.text, original);
    fs.appendFileSync(exFile(r), '*.after\n');
    assert.equal(planExcludeBlock(r, 'remove')?.text, `${original}*.after\n`, 'bytes after the block stay');
  }
});

test('exclude: remove with no block, or with no file at all, plans the text it found', () => {
  const r = wsRepo(); fs.writeFileSync(exFile(r), '*.log\n'); assert.equal(planExcludeBlock(r, 'remove')?.text, '*.log\n');
  fs.rmSync(exFile(r)); assert.deepEqual(planExcludeBlock(r, 'remove'), { file: exFile(r), text: '' });
});

test('exclude: no .git, a .git file, a .git symlink, an info that is a file or a link, an exclude that is a link or over 1 MiB: null and false', () => {
  assert.equal(planExcludeBlock(tmp(), 'add'), null); assert.equal(applyExclude(tmp(), 'add'), false);
  const a = tmp(); put(a, '.git', 'gitdir: /x\n'); assert.equal(planExcludeBlock(a, 'add'), null); assert.equal(applyExclude(a, 'add'), false);
  const s = wsRepo(), t = tmp(); fs.renameSync(path.join(s, '.git'), path.join(t, 'g')); fs.symlinkSync(path.join(t, 'g'), path.join(s, '.git')); assert.equal(planExcludeBlock(s, 'add'), null);
  const i = wsRepo(); fs.rmSync(path.join(i, '.git', 'info'), { recursive: true, force: true }); put(i, '.git/info', 'a file'); assert.equal(planExcludeBlock(i, 'add'), null); assert.equal(applyExclude(i, 'add'), false);
  const big = wsRepo(); fs.writeFileSync(exFile(big), 'x'.repeat((1 << 20) + 1)); assert.equal(planExcludeBlock(big, 'add'), null);
  const ok = wsRepo(); fs.writeFileSync(exFile(ok), 'x'.repeat(1 << 20)); assert.notEqual(planExcludeBlock(ok, 'add'), null, 'exactly 1 MiB is allowed');
  const l = wsRepo(); fs.rmSync(exFile(l)); fs.symlinkSync(path.join(tmp(), 'x'), exFile(l)); assert.equal(planExcludeBlock(l, 'add'), null);
});

test('exclude: apply creates a missing info directory, writes mode 0644, and returns false when the write fails', { skip: NO_POSIX }, () => {
  const r = wsRepo(); fs.rmSync(path.join(r, '.git', 'info'), { recursive: true, force: true });
  assert.equal(applyExclude(r, 'add'), true);
  assert.equal(fs.readFileSync(exFile(r), 'utf8'), `${BEGIN}\n/.plangraph/\n${END}\n`);
  assertMode(exFile(r), 0o644);
  assert.equal(git(r, 'check-ignore', '.plangraph/x').trim(), '.plangraph/x');
  const ro = wsRepo(); fs.chmodSync(path.join(ro, '.git', 'info'), 0o555);
  try { assert.equal(applyExclude(ro, 'add'), false); } finally { fs.chmodSync(path.join(ro, '.git', 'info'), 0o755); }
});

// ---------- policy ----------
const pol = (env: Record<string, string | undefined>, file: string | null | 'throw' = null): Policy => policyOf(env, () => { if (file === 'throw') throw new Error('x'); return file; });

test('policy: defaults, with a user file that is absent or unreadable', () => {
  for (const f of [null, 'throw'] as const) assert.deepEqual(pol({}, f), { activation: true, card: 'auto', promptHook: 'auto', autoRefresh: true, killedBy: null });
  assert.deepEqual(pol({ CLAUDE_PLUGIN_OPTION_ACTIVATION: 'bogus', CLAUDE_PLUGIN_OPTION_CARD: 'bogus', PLANGRAPH_PROMPT_HOOK: '', CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'x' }), { activation: true, card: 'auto', promptHook: 'auto', autoRefresh: true, killedBy: null });
});

test('policy: each kill switch, its spelling, its message and its priority', () => {
  for (const v of ['off', 'OFF', ' Off ']) assert.equal(pol({ CLAUDE_PLUGIN_OPTION_ACTIVATION: v }).killedBy, 'option activation=off', v);
  for (const v of ['off', 'OFF', ' Off ']) assert.equal(pol({ PLANGRAPH_AUTO: v }).killedBy, 'env PLANGRAPH_AUTO=off', v);
  for (const v of ['on', '', 'offf']) assert.equal(pol({ PLANGRAPH_AUTO: v }).killedBy, null, v);
  for (const f of ['off', 'OFF\n', '  off  ', ` ${' '.repeat(50)}off`]) assert.equal(pol({}, f).killedBy, 'user file ~/.config/plangraph/auto', JSON.stringify(f));
  for (const f of ['on', '', `${' '.repeat(64)}off`, `${' '.repeat(100)}off`, `${'x'.repeat(64)}off`]) assert.equal(pol({}, f).killedBy, null, JSON.stringify(f));
  assert.equal(pol({ CI: '1' }).killedBy, 'env CI'); assert.equal(pol({ CI: 'false' }).killedBy, 'env CI');
  for (const ci of [undefined, '']) assert.equal(pol({ CI: ci }).killedBy, null, `CI=${JSON.stringify(ci)}`);
  const all = { CLAUDE_PLUGIN_OPTION_ACTIVATION: 'off', PLANGRAPH_AUTO: 'off', CI: '1' };
  assert.equal(pol(all, 'off').killedBy, 'option activation=off');
  assert.equal(pol({ PLANGRAPH_AUTO: 'off', CI: '1' }, 'off').killedBy, 'env PLANGRAPH_AUTO=off');
  assert.equal(pol({ CI: '1' }, 'off').killedBy, 'user file ~/.config/plangraph/auto');
});

test('policy: killed turns everything off whatever the options say; the activation flag follows the kill', () => {
  const on = { CLAUDE_PLUGIN_OPTION_CARD: 'on', CLAUDE_PLUGIN_OPTION_PROMPT_HOOK: 'on', CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'on' };
  assert.deepEqual(pol({ ...on, PLANGRAPH_AUTO: 'off' }), { activation: false, card: 'off', promptHook: 'off', autoRefresh: false, killedBy: 'env PLANGRAPH_AUTO=off' });
  assert.deepEqual(pol(on), { activation: true, card: 'on', promptHook: 'on', autoRefresh: true, killedBy: null });
});

test('policy: card, prompt hook and auto refresh read the plugin option first, then the environment name, then the default', () => {
  assert.equal(pol({ CLAUDE_PLUGIN_OPTION_CARD: 'on', PLANGRAPH_CARD: 'off' }).card, 'on');
  assert.equal(pol({ CLAUDE_PLUGIN_OPTION_CARD: 'bogus', PLANGRAPH_CARD: 'off' }).card, 'off');
  assert.equal(pol({ PLANGRAPH_CARD: ' ON ' }).card, 'on');
  assert.equal(pol({ CLAUDE_PLUGIN_OPTION_PROMPT_HOOK: 'off', PLANGRAPH_PROMPT_HOOK: 'on' }).promptHook, 'off');
  assert.equal(pol({ PLANGRAPH_PROMPT_HOOK: 'on' }).promptHook, 'on');
  assert.equal(pol({ CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'off', PLANGRAPH_AUTO_REFRESH: 'on' }).autoRefresh, false);
  assert.equal(pol({ PLANGRAPH_AUTO_REFRESH: 'off' }).autoRefresh, false);
  assert.equal(pol({ CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'x', PLANGRAPH_AUTO_REFRESH: 'off' }).autoRefresh, false);
  assert.equal(pol({ PLANGRAPH_AUTO_REFRESH: 'on' }).autoRefresh, true);
});

test('policy: the size rule is 150 leaf tickets and (5 modules or 1 finished sprint); the shipped validation flags are on (2.13.0)', () => {
  assert.equal(INTENT_MIN_TICKETS, 150);
  assert.deepEqual(INJECT_VALIDATED, { card: true, intent: true });
  const ok = (leafTickets: number, modules: number, finishedSprints: number): boolean => intentSizeOk({ leafTickets, modules, finishedSprints });
  assert.deepEqual([ok(149, 9, 9), ok(150, 5, 0), ok(151, 0, 1), ok(150, 4, 0), ok(150, 0, 0), ok(150, 5, 1), ok(150, 6, 0), ok(150, 0, 2)], [false, true, true, false, false, true, true, true]);
});

test('policy: mayInject, the whole table', () => {
  const p = (card: Policy['card'], promptHook: Policy['promptHook'], killedBy: string | null = null): Policy => ({ activation: killedBy === null, card, promptHook, autoRefresh: true, killedBy });
  const big = { hasGraph: true, leafTickets: 500, modules: 9, finishedSprints: 3 }, small = { hasGraph: true, leafTickets: 3, modules: 0, finishedSprints: 0 };
  const dark = { card: false, intent: false }, lit = { card: true, intent: true }, cardOnly = { card: true, intent: false }, intentOnly = { card: false, intent: true };
  assert.equal(mayInject(p('on', 'on', 'env CI'), big, 'card', lit), false, 'killed');
  assert.equal(mayInject(p('on', 'on'), { ...big, hasGraph: false }, 'card', lit), false, 'no graph');
  assert.equal(mayInject(p('on', 'on'), { ...big, hasGraph: false }, 'intent', lit), false);
  assert.equal(mayInject(p('off', 'on'), big, 'card', lit), false); assert.equal(mayInject(p('on', 'off'), big, 'intent', lit), false);
  assert.equal(mayInject(p('on', 'off'), big, 'card', dark), true, 'card on: the card option, not the prompt hook');
  assert.equal(mayInject(p('off', 'on'), big, 'intent', dark), true, 'intent on: the prompt hook option, not the card');
  assert.equal(mayInject(p('on', 'on'), small, 'card', dark), true, 'card on needs no size and no validation');
  assert.equal(mayInject(p('on', 'on'), small, 'intent', dark), true, 'intent on needs no size and no validation');
  assert.equal(mayInject(p('auto', 'auto'), small, 'card', dark), false); assert.equal(mayInject(p('auto', 'auto'), small, 'card', cardOnly), true, 'auto card: validation, no size test');
  assert.equal(mayInject(p('auto', 'auto'), big, 'card', intentOnly), false);
  assert.equal(mayInject(p('auto', 'auto'), big, 'intent', dark), false, 'auto intent needs validation');
  assert.equal(mayInject(p('auto', 'auto'), small, 'intent', intentOnly), false, 'auto intent needs the size rule');
  assert.equal(mayInject(p('auto', 'auto'), big, 'intent', intentOnly), true);
  assert.equal(mayInject(p('auto', 'auto'), big, 'intent', cardOnly), false);
  assert.equal(mayInject(p('auto', 'auto'), big, 'card'), true, 'default: the shipped flags are on');
  assert.equal(mayInject(p('auto', 'auto'), big, 'intent'), true);
  assert.equal(mayInject(p('auto', 'auto'), small, 'intent'), false, 'default intent still needs the size rule');
});
