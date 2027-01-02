// The settings adapter on its own (lib/sources/settings/source.ts): what it says when a clone cannot be read in full, and that a partial read never marks a setting gone.
// Synthetic repositories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSettingsSource } from '../lib/sources/settings/source.ts';
import type { SettingsSourceOptions } from '../lib/sources/settings/source.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import type { GitExec } from '../lib/sources/git/exec.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { commit, git, makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

type Sink = ReturnType<typeof memorySink>;
const marks = (): { get(k: string): Promise<string | undefined>; set(k: string, v: string): Promise<void> } => {
  const m = new Map<string, string>();
  return { get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); } };
};
async function run(o: SettingsSourceOptions, sink: Sink = memorySink()) {
  const source = createSettingsSource(o), ctx = makeCtx(), runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { source, sink, runs };
}
const names = (sink: Sink): string[] => sink.rows('setting').map((r) => r.name as string);
const items = (r: SourceRun | undefined): string[] => (r?.openItems ?? []).map((i) => `${i.class} ${i.subject}: ${i.text}`);
const refuse = (command: string): GitExec => async (cwd, args, opts) => {
  if (args.includes(command)) throw new Error('refused');
  return nodeGitExec(cwd, args, opts);
};
const settings = (...keys: string[]): string => JSON.stringify(Object.fromEntries(keys.map((k) => [k, 'x'])));
function world(files: Record<string, string>): { root: string; dir: string } {
  const root = tmp();
  return { root, dir: newRepo(root, 'shop', files) };
}

test('a unit that was not planned is refused', async () => {
  const source = createSettingsSource({ roots: [tmp()] });
  await source.plan(makeCtx());
  await assert.rejects(source.load({ id: 'local/nothing', label: 'nothing' }, memorySink(), makeCtx()), /unit local\/nothing is not in the plan/);
});

test('refs that git cannot list are an error, and nothing is marked gone', async () => {
  const { root } = world({ 'appsettings.json': settings('A') });
  const { runs, sink } = await run({ roots: [root], exec: refuse('for-each-ref') });
  assert.deepEqual(runs[0]?.errors, ['refs: git could not list the refs of the clone']);
  assert.deepEqual(names(sink), []);
});

test('a clone with tags and no branch is a gap; a repository without commits is silent', async () => {
  const { root, dir } = world({ 'appsettings.json': settings('A') });
  git(dir, 'tag', 'v1');
  git(dir, 'checkout', '-q', '--detach');
  git(dir, 'branch', '-q', '-D', 'main');
  fs.mkdirSync(path.join(root, 'empty'));
  git(path.join(root, 'empty'), 'init', '-q', '-b', 'main');
  const { runs, sink } = await run({ roots: [root] });
  assert.deepEqual(runs.flatMap(items), ['gap local/shop: The clone has tags but no branch, so setting names were not read.']);
  assert.deepEqual(runs.flatMap((r) => r.errors), []);
  assert.deepEqual(names(sink), []);
});

test('an unchanged clone is not read again, unless --full asks', async () => {
  const { root } = world({ 'appsettings.json': settings('A') }), watermarks = marks();
  assert.equal((await run({ roots: [root], watermarks })).runs[0]?.fetched, 1);
  const again = await run({ roots: [root], watermarks });
  assert.equal(again.runs[0]?.fetched, 0);
  assert.equal(again.source.unchanged('local/shop'), true);
  const full = await run({ roots: [root], watermarks, full: true });
  assert.equal(full.runs[0]?.fetched, 1);
  assert.equal(full.source.unchanged('local/shop'), false);
});

test('a file list or a file that git cannot read is an error, and the watermark and the edges stay', async () => {
  const { root, dir } = world({ 'appsettings.json': settings('A') }), watermarks = marks(), sink = memorySink();
  await run({ roots: [root], watermarks }, sink);
  commit(dir, 'rename', { 'appsettings.json': settings('B') });
  const noTree = await run({ roots: [root], watermarks, exec: refuse('ls-tree') }, sink);
  assert.deepEqual(noTree.runs[0]?.errors, ['tree: the file list of the default branch could not be read']);
  const noBlobs = await run({ roots: [root], watermarks, exec: refuse('cat-file') }, sink);
  assert.deepEqual(noBlobs.runs[0]?.errors, ['files: git could not read some files']);
  assert.deepEqual(sink.gone('edge'), []);
  await run({ roots: [root], watermarks }, sink);
  assert.deepEqual(sink.gone('edge'), ['declares|local/shop|setting:A']);
});

test('a file over the size limit and a file that is not JSON are named, and a key that looks like a value is counted', async () => {
  const { root } = world({
    'appsettings.json': settings('A', '0123456789abcdef0123456789abcdef'),
    'appsettings.Broken.json': '{ not json',
    'src/Big.cs': `// ${'x'.repeat(1024 * 1024)}\n`,
  });
  const { runs, sink } = await run({ roots: [root] });
  assert.deepEqual(names(sink), ['A']);
  assert.deepEqual(items(runs[0]), [
    'limit local/shop: 1 file(s) over 1024 KB were not read for setting names: src/Big.cs.',
    'gap settings-unreadable:local/shop: 1 settings file(s) are not readable JSON, so their names are not in the graph: appsettings.Broken.json.',
    'limit settings-refused:local/shop: 1 key(s) look like a value (an id, a token or a host name) and were not taken as setting names.',
  ]);
  assert.deepEqual(problems(sink), []);
});

test('only the first ten files of a list are named', async () => {
  const { root } = world(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`appsettings.E${10 + i}.json`, '{'])));
  const { runs } = await run({ roots: [root] });
  assert.match(items(runs[0])[0] ?? '', /appsettings\.E19\.json and 2 more\.$/);
});

test('over max_files the settings files are read first, the limit says what to raise, and nothing is marked gone', async () => {
  const { root, dir } = world({ 'a/code.cs': 'var a = Configuration["FromCode"];\n', 'b/appsettings.json': settings('FromFile') }), sink = memorySink();
  await run({ roots: [root] }, sink);
  commit(dir, 'drop', { 'b/appsettings.json': settings('Other') });
  const { runs } = await run({ roots: [root], maxFiles: 1 }, sink);
  assert.deepEqual(names(sink), ['FromCode', 'FromFile', 'Other']);
  assert.deepEqual(runs[0]?.openItems.map((i) => [i.class, i.needs]), [['limit', 'sources.settings.max_files raised to 2 or more']]);
  assert.deepEqual(sink.gone('edge'), []);
});
