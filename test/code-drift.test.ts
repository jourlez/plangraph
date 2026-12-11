// Task 8 of the modules/progress plan: tracker status against merged code (lib/code-drift.ts) and `check --drift --code`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { codeDrift } from '../lib/code-drift.ts';
import { makeWorld } from './helpers/world.ts';
import type { CodeDriftInput } from '../lib/code-drift.ts';

const commit = (keys: string[], subject = 'work'): CodeDriftInput['commits'][number] => ({ sha: 'a'.repeat(40), subject, date: '2026-12-01T00:00:00Z', keys, files: ['a.ts'] });
const pr = (number: number, merged: boolean, keys: string[], mergedAt = '2026-12-05'): CodeDriftInput['prs'][number] => ({ number, title: 't', merged, mergedAt, keys });
const base = (o: Partial<CodeDriftInput>): CodeDriftInput => ({ tickets: [], commits: [], prs: [], windowDays: 30, today: '2026-12-10', ...o });
const t = (key: string, xid: string, done: boolean, module = 'mod:web') => ({ key, xid, done, module });

test('a done ticket with a commit under its key is backed; with none it is DONE_NO_CODE', () => {
  const r = codeDrift(base({ tickets: [t('sp:w/1', 'ECO-1', true), t('sp:w/2', 'ECO-2', true)], commits: [commit(['ECO-1'])] }));
  assert.deepEqual(r.findings.map((f) => [f.code, f.key]), [['DONE_NO_CODE', 'sp:w/2']]);
});
test('an open ticket with a merged pull request is MERGED_OPEN; an unmerged pull request backs nothing', () => {
  const r = codeDrift(base({ tickets: [t('sp:w/3', 'ECO-3', false), t('sp:w/4', 'ECO-4', false), t('sp:w/5', 'ECO-5', true)], prs: [pr(1, true, ['ECO-3']), pr(2, false, ['ECO-4', 'ECO-5'])] }));
  assert.deepEqual(r.findings.map((f) => [f.code, f.key]), [['DONE_NO_CODE', 'sp:w/5'], ['MERGED_OPEN', 'sp:w/3']]);
});
test('a merged pull request without a key is PR_NO_KEY inside the window only', () => {
  const r = codeDrift(base({ prs: [pr(7, true, [], '2026-12-05'), pr(8, true, [], '2026-10-01'), pr(9, false, [], '2026-12-05')] }));
  assert.deepEqual(r.findings.map((f) => [f.code, f.pr]), [['PR_NO_KEY', 7]]);
});
test('a merge commit is not evidence', () => {
  const r = codeDrift(base({ tickets: [t('sp:w/1', 'ECO-1', true)], commits: [commit(['ECO-1'], 'Merge pull request #4 from x/ECO-1')] }));
  assert.equal(r.findings.length, 1);
});
test('trust per module is backed over done; no done tickets gives null; a ticket with no module is unmapped', () => {
  const r = codeDrift(base({ tickets: [t('a', 'E-1', true, 'mod:core'), t('b', 'E-2', true, 'mod:web'), t('c', 'E-3', true, 'mod:web'), t('d', 'E-4', false, 'mod:ops'), t('e', 'E-5', true, '')], commits: [commit(['E-1', 'E-2', 'E-5'])] }));
  assert.deepEqual(r.trust, [{ module: 'mod:core', done: 1, backed: 1, pct: 100 }, { module: 'mod:ops', done: 0, backed: 0, pct: null }, { module: 'mod:web', done: 2, backed: 1, pct: 50 }, { module: 'unmapped', done: 1, backed: 1, pct: 100 }]);
});

const modules = [{ id: 'mod:web', name: 'web', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: [] }];
const tickets = [
  { key: 'sp:w/1', files: ['apps/web/a.ts'], tracker: { xid: 'ECO-1', status: 'Done' } },
  { key: 'sp:w/2', files: ['apps/web/b.ts'], tracker: { xid: 'ECO-2', status: 'Done' } },
  { key: 'sp:w/3', files: ['apps/web/c.ts'], tracker: { xid: 'ECO-3', status: 'To Do' } },
];
const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const p = path.join(e.parentPath, e.name); return `${p}:${fs.readFileSync(p).length}:${fs.statSync(p).mtimeMs}`; }).sort();

test('check --drift --code: three codes, trust, nothing written', async () => {
  const w = await makeWorld({ modulesJsonl: modules, tickets,
    commits: [{ subject: 'ECO-1 build a', files: ['apps/web/a.ts'] }, { subject: 'ECO-3 start c', files: ['apps/web/c.ts'] }],
    prs: [{ number: 41, title: 'no key here', merged: true, files: ['x.ts'] }] });
  await w.run(['ingest', 'modules']);
  fs.writeFileSync(path.join(w.dir, 'cache', 'github.jsonl'), fs.readFileSync(path.join(w.dir, 'cache', 'github.jsonl'), 'utf8').replace('"fields":{', '"fields":{"merged_at":"2026-12-01",'));
  await w.run(['maintain', 'build']);
  const before = tree(w.dir), r = await w.run(['check', '--drift', '--code']);
  assert.equal(r.code, 1, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /^code drift: 1 done without code, 1 merged but open, 1 pull requests without a key$/m);
  assert.match(out, /^trust: mod:[a-z-]+ 50% \(1 of 2 done have merged code\)$/m);
  assert.match(out, /^DONE_NO_CODE sp:w\/2 ECO-2$/m);
  assert.match(out, /^MERGED_OPEN sp:w\/3 ECO-3$/m);
  assert.match(out, /^PR_NO_KEY #41$/m);
  assert.deepEqual(tree(w.dir), before);
});
test('check --code alone is a usage error', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1' }], commits: [] });
  const r = await w.run(['check', '--code']);
  assert.equal(r.code, 2);
  assert.match([...r.out, ...r.err].join('\n'), /--code needs --drift/);
});
test('no commit and no pull request row: no code evidence, exit 3', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1' }] });
  fs.rmSync(path.join(w.root, '.git'), { recursive: true });
  const r = await w.run(['check', '--drift', '--code']);
  assert.equal(r.code, 3);
  assert.match([...r.out, ...r.err].join('\n'), /no code evidence: run plangraph ingest fetch \(github\) or work in a git checkout/);
});
const SHALLOW = 'warning: shallow clone, commit evidence is incomplete: done-without-code counts may be too high (git fetch --unshallow)';
const NO_PRS = '; no cache/github.jsonl, so pull request evidence is absent (plangraph ingest fetch)';
const shallowize = (root: string): void => fs.writeFileSync(path.join(root, '.git', 'shallow'), `${fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').startsWith('ref') ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() : ''}\n`);
test('check --drift --code: a shallow clone prints one fixed warning (and names the absent pull request cache), a full one prints none', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:w/1', tracker: { xid: 'ECO-1', status: 'Done' } }], commits: [{ subject: 'ECO-1 build a', files: ['a.ts'] }] });
  const full = [...(await w.run(['check', '--drift', '--code'])).out].join('\n');
  assert.ok(!full.includes('shallow'), full);
  shallowize(w.root);
  const gh = path.join(w.dir, 'cache', 'github.jsonl'), had = fs.existsSync(gh);
  const a = (await w.run(['check', '--drift', '--code'])).out.join('\n').split('\n').filter((l) => l.startsWith('warning:'));
  assert.deepEqual(a, [had ? SHALLOW : SHALLOW + NO_PRS]);
  if (!had) { fs.writeFileSync(gh, ''); await w.run(['maintain', 'build']); assert.deepEqual((await w.run(['check', '--drift', '--code'])).out.join('\n').split('\n').filter((l) => l.startsWith('warning:')), [SHALLOW]); }
});
