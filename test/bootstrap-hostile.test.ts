// maintain bootstrap on hostile repositories: exit 0, nothing written outside .plangraph/ and .git/info/exclude, no repository text on stdout, no repository command run.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, run, tmp } from './helpers/hook-world.ts';
import { snapshot, wsRepo } from './helpers/bootstrap-repo.ts';
import { NO_POSIX } from './helpers/posix-mode.ts';

after(cleanup);
const BOOT = ['maintain', 'bootstrap', '--hook-json', 'SessionStart'];
const go = async (root: string): Promise<void> => {
  const t = Date.now(), r = await run(root, BOOT);
  assert.equal(r.code, 0); assert.ok(Date.now() - t < 5000, 'under 5 s');
  assert.ok(!r.out.join('\n').match(/\u001b|evil|\$\(|CANARY/), 'no repository text on stdout');
  assert.equal(r.err.length, 0);
};

test('.plangraph is a symlink to a directory outside: nothing written there', async () => {
  const root = wsRepo(), outside = tmp(); fs.symlinkSync(outside, path.join(root, '.plangraph'));
  await go(root); assert.deepEqual(fs.readdirSync(outside), []);
});

test('.git/info is a symlink, and .git is a file: no .plangraph, nothing written outside', async () => {
  const a = wsRepo(), out = tmp(); fs.rmSync(path.join(a, '.git', 'info'), { recursive: true, force: true }); fs.symlinkSync(out, path.join(a, '.git', 'info'));
  await go(a); assert.deepEqual(fs.readdirSync(out), []); assert.equal(fs.existsSync(path.join(a, '.plangraph')), false);
  const b = wsRepo(), real = path.join(tmp(), 'gitdir'); fs.renameSync(path.join(b, '.git'), real); fs.writeFileSync(path.join(b, '.git'), `gitdir: ${real}\n`);
  await go(b); assert.equal(fs.existsSync(path.join(b, '.plangraph')), false);
});

test('a core.fsmonitor command in .git/config never runs; a hostile workspaces string and a newline-and-escape directory name print nothing', { skip: NO_POSIX }, async () => {
  const root = wsRepo({ 'package.json': '{"workspaces":"$(touch CANARY)"}', 'apps/evil\u001b[31m dir/package.json': '{}', 'apps/evil\u001b[31m dir/a.ts': 'x' });
  git(root, 'config', 'core.fsmonitor', `touch ${path.join(root, 'CANARY')}`);
  await go(root);
  assert.equal(fs.existsSync(path.join(root, 'CANARY')), false);
  assert.equal(git(root, 'status', '--porcelain').includes('.plangraph'), false);
});

test('20,000 empty files under apps/ stay within the budget and the caps', { skip: NO_POSIX }, async () => {
  const root = wsRepo(), d = path.join(root, 'apps', 'many'); fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(d, `f${i}`), '');
  const before = snapshot(root); await go(root); assert.deepEqual(snapshot(root), before);
});
