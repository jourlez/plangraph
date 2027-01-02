// The graph directory stays bounded without a cleanup run by hand, through the real CLI: a workspace graph is packed after its commit (never in a hook), old
// schedule versions leave the disk once git holds them, the temp file of a stopped index build goes at the next refresh, and `setup doctor` says the sizes.
// A twin project that is not packed and keeps every version proves that the plan reads the same.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupWorlds } from './helpers/delivery-world.ts';
import type { World } from './helpers/delivery-world.ts';
import { initGraphRepo } from '../lib/workspace.ts';
import { acquireLock, readFormat } from '../lib/store.ts';
import { keepScheduleVersions, pruneVersions } from '../src/graph-size.ts';
import { main } from '../src/cli.ts';
import { createRegistry, defineCommand } from '../src/registry.ts';
import { git, ISO, world, load, versions, reads, index, ok } from './helpers/graph-size.ts';

after(() => { cleanupWorlds(); });

test('a version git does not hold stays on disk; setup doctor counts them; once committed the next write removes them', () => {
  const w = world({ keep: 2 });
  for (let v = 1; v <= 6; v++) ok(load(w, v));
  assert.equal(versions(w).length, 7, 'nothing is committed: nothing is removed');
  const d = w.run('setup', 'doctor');
  assert.match(d.stdout, /^warning: graph size: 7 schedule versions on disk, 4 more than schedules\.keep_versions \(2\) keeps: the next command that writes removes those git holds unchanged \(a version git does not hold stays\)$/m);
  ok(w.run('record', 'node', 'x-client.stakeholder', 'acme', '--set', 'name=Acme'));
  const before = reads(w), rows = index(w).rows;
  git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'plan');
  const r = ok(w.run('record', 'node', 'x-client.stakeholder', 'acme', '--set', 'name=Acme Inc'));
  assert.match(r.stderr, /^plangraph: removed 5 old schedule versions from disk \(git holds them;/m);
  assert.equal(versions(w).length, 2, 'the two newest, the current one among them');
  assert.equal(reads(w), before);
  assert.equal(index(w).rows, rows.replace('Acme', 'Acme Inc'), 'the index changed by the one write of the command and by nothing else');
  assert.deepEqual(git(w.repo, 'status', '--porcelain').split('\n').filter((l) => l.includes('schedules/')).map((l) => l.slice(0, 2)), [' D', ' D', ' D', ' D', ' D']);
  assert.doesNotMatch(w.run('setup', 'doctor').stdout, /schedule versions on disk/);
  assert.equal(ok(w.run('status')).stderr, '', 'the index followed the removal: no stale warning');
});

test('the default keeps the current version and the 20 newest; a graph in no git repository keeps all', () => {
  const w = world();
  const s = path.join(w.dir, 'schedules'), cur = fs.readFileSync(path.join(s, 'CURRENT'), 'utf8').trim();
  for (let n = 50; n < 75; n++) fs.writeFileSync(path.join(s, `v${n}-000000${n}.jsonl`), '{"k":"version","name":"current","at":"","by":"","reason":"","parent":""}\n');
  git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'plan');
  ok(w.run('record', 'node', 'x-client.stakeholder', 'acme', '--set', 'name=Acme'));
  const left = versions(w);
  assert.equal(left.length, 21);
  assert.ok(left.includes(`${cur}.jsonl`), 'the current version is never removed');
  assert.deepEqual(left.filter((f) => f !== `${cur}.jsonl`).map((f) => Number(/^v(\d+)/.exec(f)?.[1])), Array.from({ length: 20 }, (_, i) => 55 + i));
  const bare = world({ keep: 1 });
  fs.rmSync(path.join(bare.repo, '.git'), { recursive: true, force: true });
  for (let v = 1; v <= 4; v++) ok(load(bare, v));
  assert.equal(versions(bare).length, 5);
});

test('setup doctor: the size line, and a warning for a stopped build\'s temp file, which the next refresh removes', () => {
  const w = world();
  assert.match(ok(w.run('setup', 'doctor')).stdout, /^graph size: under 10 MB$/m);
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'big.bin'), Buffer.alloc(12 << 20));
  const tmp = path.join(w.dir, 'plangraph.sqlite.tmp-4000000'), journal = `${tmp}-journal`; // no process has this id: a build that was killed
  fs.writeFileSync(tmp, Buffer.alloc(3 << 20)); fs.writeFileSync(journal, 'x');
  const fresh = ok(w.run('setup', 'doctor')).stdout;
  assert.match(fresh, /^graph size: 1\d MB \(cache 12 MB, index temp files 3 MB\)$/m);
  assert.doesNotMatch(fresh, /stopped index build/, 'a temp file younger than ten minutes may belong to a running build');
  const old = new Date(Date.now() - 3_600_000); fs.utimesSync(tmp, old, old); fs.utimesSync(journal, old, old);
  assert.match(ok(w.run('setup', 'doctor')).stdout, /^warning: graph size: 2 temp files of a stopped index build \(3 MB\): the next index build or session start removes them \(`plangraph maintain build`\)$/m);
  ok(w.run('status')); w.run('check');
  assert.equal(fs.existsSync(tmp), true, 'a command that only reads removes nothing');
  ok(w.run('maintain', 'refresh', '--fast', '--quiet'));
  assert.equal(fs.existsSync(tmp), false, 'the session-start refresh removes it although the index was fresh');
  assert.equal(fs.existsSync(journal), false);
  assert.doesNotMatch(ok(w.run('setup', 'doctor')).stdout, /temp file/);
  assert.match(ok(w.run('setup', 'doctor')).stdout, /^graph size: 1\d MB \(cache 12 MB\)$/m);
});

test('the commit and the packing of two plangraph processes never overlap: a second one waits, then leaves its change for the next commit', () => {
  const w = world({ workspace: true });
  ok(load(w, 1));
  const n = Number(git(w.dir, 'rev-list', '--count', 'HEAD'));
  fs.mkdirSync(path.join(w.dir, '.txn'), { recursive: true });
  {
    using _held = acquireLock(path.join(w.dir, '.txn', 'git.lock')); // another plangraph process is committing or packing
    const r = ok(load(w, 2));
    assert.match(r.stderr, /^warning: the automatic commit in the graph repository failed \(nothing was lost; see `git -C <graph directory> status`\)$/m);
    assert.equal(Number(git(w.dir, 'rev-list', '--count', 'HEAD')), n);
    assert.notEqual(git(w.dir, 'status', '--porcelain'), '');
  }
  ok(load(w, 3));
  assert.equal(Number(git(w.dir, 'rev-list', '--count', 'HEAD')), n + 1, 'one commit holds both changes');
  assert.equal(git(w.dir, 'status', '--porcelain'), '');
});

/** a project whose schedules directory holds 7 committed versions, of which `keep` (2) and the current one may stay */
function crowded(opt: { workspace?: boolean } = {}): World {
  const w = world({ keep: 2 });
  for (let v = 1; v <= 6; v++) ok(load(w, v));
  if (opt.workspace) { initGraphRepo(w.dir, ISO); git(w.dir, 'add', '-A'); git(w.dir, 'commit', '-qm', 'plan'); } else { git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'plan'); }
  assert.equal(versions(w).length, 7);
  return w;
}
const configOf = (w: World) => ({ dir: w.dir, config: (): unknown => JSON.parse(fs.readFileSync(path.join(w.dir, 'config.json'), 'utf8')) });

test('nothing is removed while schedules/CURRENT does not name a version that is on disk: conflict markers, a missing target, other text, no file', () => {
  const w = crowded(), all = versions(w), cur = path.join(w.dir, 'schedules', 'CURRENT'), oldest = all.find((f) => f.startsWith('v1-'))?.replace('.jsonl', '') as string, name = fs.readFileSync(cur, 'utf8').trim();
  const refused = (text: string | null, why: string): void => {
    if (text === null) fs.rmSync(cur); else fs.writeFileSync(cur, text);
    git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', why);
    assert.deepEqual(pruneVersions(w.dir, 1), { removed: 0, uncommitted: 0 }, why);
    assert.equal(keepScheduleVersions(configOf(w)), 0, why);
    assert.deepEqual(versions(w), all, why);
  };
  refused(`<<<<<<< ours\n${oldest}\n=======\n${name}\n>>>>>>> theirs\n`, 'conflict markers');
  refused('v99-00000000\n', 'missing target');
  refused(`../schedules/${name}\n`, 'not a version name');
  refused(null, 'no CURRENT');
  fs.writeFileSync(cur, `${oldest}\n`); // the oldest version is the current one again
  assert.deepEqual(pruneVersions(w.dir, 1), { removed: 5, uncommitted: 0 });
  assert.ok(versions(w).includes(`${oldest}.jsonl`), 'the current version stays, however old it is');
});

test('a graph of a newer data format is left alone', () => {
  const w = crowded(), all = versions(w), file = path.join(w.dir, 'format.json'), text = fs.readFileSync(file, 'utf8'), f = readFormat(w.dir);
  fs.writeFileSync(file, `${JSON.stringify({ ...f, format_version: f.format_version + 1 })}\n`);
  assert.equal(keepScheduleVersions(configOf(w)), 0);
  assert.deepEqual(versions(w), all);
  fs.writeFileSync(file, text);
  assert.equal(keepScheduleVersions(configOf(w)), 5, 'the same graph in the format this plangraph writes is pruned');
});

test('a hook removes no schedule version and says nothing; the next command that writes removes them', () => {
  const w = crowded({ workspace: true });
  const h = ok(w.run('maintain', 'refresh', '--quiet'));
  assert.deepEqual([h.stdout, h.stderr], ['', '']);
  assert.equal(versions(w).length, 7);
  assert.match(ok(w.run('record', 'node', 'x-client.stakeholder', 'acme', '--set', 'name=Acme')).stderr, /^plangraph: removed 5 old schedule versions from disk/m);
  assert.equal(versions(w).length, 2);
});

test('a hook does not wait for a commit or a packing of another process: it skips its own commit, without a word', () => {
  const w = world({ workspace: true });
  ok(load(w, 1));
  const n = git(w.dir, 'rev-list', '--count', 'HEAD');
  fs.writeFileSync(path.join(w.dir, 'note.txt'), 'x\n');
  {
    using _held = acquireLock(path.join(w.dir, '.txn', 'git.lock'));
    const t0 = performance.now(), r = ok(w.run('maintain', 'refresh', '--quiet')), ms = performance.now() - t0;
    assert.deepEqual([r.stdout, r.stderr], ['', '']);
    assert.ok(ms < 4900, `${Math.round(ms)} ms: the wait of another command alone is 5,000 ms, the time limit of a hook`);
    assert.equal(git(w.dir, 'rev-list', '--count', 'HEAD'), n);
  }
  ok(w.run('maintain', 'refresh', '--quiet'));
  assert.equal(Number(git(w.dir, 'rev-list', '--count', 'HEAD')), Number(n) + 1, 'the next run commits it');
});

test('a hook never prints the stale warning when the index cannot follow the text; another command does', async () => {
  const w = world();
  ok(w.run('maintain', 'build'));
  fs.writeFileSync(path.join(w.dir, 'schedules', 'CURRENT'), '<<<<<<< ours\n'); fs.writeFileSync(path.join(w.dir, 'meta.jsonl'), '{not json\n');
  for (const [name, want] of [['maintain hook', 0], ['maintain probe', 1]] as const) {
    const registry = createRegistry(); defineCommand(registry, name, { run: () => 0, positionals: [0, 0], writes: 'text', guard: 'none', options: {}, summary: 'probe' } as never);
    const err: string[] = [], out: string[] = [];
    assert.equal(await main(name.split(' '), { registry, cwd: w.repo, env: { ...process.env, ...ISO }, io: { out: (s) => { out.push(s); }, err: (s) => { err.push(s); } } }), 0);
    assert.deepEqual([out.length, err.filter((l) => l.startsWith('STALE:')).length, err.length], [0, want, want], name);
  }
});
