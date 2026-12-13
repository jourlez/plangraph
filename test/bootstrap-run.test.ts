// maintain bootstrap: the automatic local graph. Real temporary git repositories, the CLI in process.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, run, tmp } from './helpers/hook-world.ts';
import { snapshot, wsRepo } from './helpers/bootstrap-repo.ts';

after(cleanup);
const BOOT = ['maintain', 'bootstrap', '--hook-json', 'SessionStart'];

test('a workspace repository gets a local graph: 2 modules, one exclude block, a clean git status, nothing else changed, bootstrap.json last', async () => {
  const root = wsRepo(), before = snapshot(root);
  const r = await run(root, BOOT);
  assert.deepEqual([r.code, r.err], [0, []]);
  assert.equal(fs.readFileSync(path.join(root, '.plangraph', 'modules.jsonl'), 'utf8').trim().split('\n').length, 2);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').split('# plangraph-local begin').length - 1, 1);
  assert.deepEqual(snapshot(root), before);
  const boot = JSON.parse(fs.readFileSync(path.join(root, '.plangraph', 'cache', 'bootstrap.json'), 'utf8')) as { mode: string; signals: string[] };
  assert.equal(boot.mode, 'local'); assert.deepEqual(boot.signals, ['pnpm-workspace.yaml', 'apps/', 'packages/']);
  assert.ok(fs.statSync(path.join(root, '.plangraph', 'plangraph.sqlite')).isFile(), 'the index was built');
  assert.equal((await run(root, BOOT)).code, 0);
  assert.equal(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').split('# plangraph-local begin').length - 1, 1, 'run twice: still one block');
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('the SessionStart announcement is printed only when the card may inject (card on), and says how to adopt', async () => {
  const off = await run(wsRepo(), BOOT, { env: { PLANGRAPH_CARD: 'off' } });
  assert.deepEqual(off.out.filter(Boolean), [], 'card off: nothing reaches Claude');
  const lit = await run(wsRepo(), BOOT, { env: { PLANGRAPH_CARD: 'auto' } });
  const o = JSON.parse(lit.out.filter(Boolean)[0] as string) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(o.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(o.hookSpecificOutput.additionalContext, /^plangraph: built a local graph in \.plangraph \(ignored by git\), 2 modules; to keep the graph in git, ask to adopt plangraph here$/);
});

test('a repository without signals: nothing written in it, a negative entry in the plugin data', async () => {
  const root = tmp(); git(root, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(root, 'README.md'), 'x'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  const before = snapshot(root), excludeBefore = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
  assert.equal((await run(root, BOOT)).code, 0);
  assert.deepEqual(snapshot(root), before); assert.equal(fs.existsSync(path.join(root, '.plangraph')), false);
  assert.equal(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), excludeBefore);
  const seen = path.join(path.dirname(root), '.pg-data', 'seen');
  assert.ok(fs.readdirSync(seen).length >= 1);
});

test('a committed .plangraph: only derived files change, modules.jsonl is untouched; --dry-run writes nothing', async () => {
  const root = wsRepo();
  fs.mkdirSync(path.join(root, '.plangraph')); assert.equal((await run(root, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(root, '.plangraph', 'modules.jsonl'), '');
  const mods = fs.readFileSync(path.join(root, '.plangraph', 'modules.jsonl'), 'utf8');
  assert.equal((await run(root, BOOT)).code, 0);
  assert.equal(fs.readFileSync(path.join(root, '.plangraph', 'modules.jsonl'), 'utf8'), mods);
  const fresh = wsRepo(), before = snapshot(fresh);
  const d = await run(fresh, ['maintain', 'bootstrap', '--dry-run']);
  assert.deepEqual(d.out.filter(Boolean), ['would create .plangraph, would add .git/info/exclude block']);
  assert.equal(fs.existsSync(path.join(fresh, '.plangraph')), false); assert.deepEqual(snapshot(fresh), before);
});

test('every kill switch and .plangraph-off write nothing', async () => {
  const envs: Array<Record<string, string>> = [{ CLAUDE_PLUGIN_OPTION_ACTIVATION: 'off' }, { PLANGRAPH_AUTO: 'off' }, { CI: '1' }];
  for (const env of envs) {
    const root = wsRepo(), before = snapshot(root), ex = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
    assert.equal((await run(root, BOOT, { env })).code, 0);
    assert.equal(fs.existsSync(path.join(root, '.plangraph')), false, JSON.stringify(env)); assert.deepEqual(snapshot(root), before);
    assert.equal(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), ex);
  }
  const file = wsRepo(), xdg = tmp(); fs.mkdirSync(path.join(xdg, 'plangraph')); fs.writeFileSync(path.join(xdg, 'plangraph', 'auto'), 'off\n');
  await run(file, BOOT, { env: { XDG_CONFIG_HOME: xdg } }); assert.equal(fs.existsSync(path.join(file, '.plangraph')), false, 'user file');
  const off = wsRepo(); fs.writeFileSync(path.join(off, '.plangraph-off'), ''); await run(off, BOOT); assert.equal(fs.existsSync(path.join(off, '.plangraph')), false);
});
