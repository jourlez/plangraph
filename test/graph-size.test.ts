// The graph directory stays bounded without a cleanup run by hand, through the real CLI: a workspace graph is packed after its commit (never in a hook), old
// schedule versions leave the disk once git holds them, the temp file of a stopped index build goes at the next refresh, and `setup doctor` says the sizes.
// A twin project that is not packed and keeps every version proves that the plan reads the same.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import type { World } from './helpers/delivery-world.ts';
import { initGraphRepo } from '../lib/workspace.ts';
import { acquireLock, readFormat } from '../lib/store.ts';
import { keepScheduleVersions, pruneVersions } from '../src/graph-size.ts';
import { main } from '../src/cli.ts';
import { createRegistry, defineCommand } from '../src/registry.ts';
import { openIndex, INDEX_FILE } from '../src/db.ts';

after(() => { cleanupWorlds(); });
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const counts = (dir: string): { loose: number; packs: number } => { const t = git(dir, 'count-objects', '-v'); return { loose: Number(/^count: (\d+)$/m.exec(t)?.[1]), packs: Number(/^packs: (\d+)$/m.exec(t)?.[1]) }; };
// thousands of files: on a Windows runner one commit or one packing of them takes minutes, so these tests have their own limits
const COMMAND_MS = 600_000, MANY_FILES = { timeout: 1_200_000 };
const KEYS = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6'], PEOPLE = ['ana', 'ben', 'cy'];
/** a project of six tickets and three people; `workspace` makes the graph directory its own repository (as `setup init --workspace` does), `keep` sets schedules.keep_versions */
function world({ workspace = false, keep }: { workspace?: boolean; keep?: number } = {}): World {
  const w = makeWorld({ timeoutMs: COMMAND_MS, tickets: KEYS.map((key) => ({ key, sp: 2 })), people: PEOPLE.map((id) => ({ id })), config: keep === undefined ? {} : { schedules: { keep_versions: keep } } });
  if (workspace) initGraphRepo(w.dir, ISO);
  return w;
}
/** schedule load number `v`: every ticket placed, one ticket moves with each load, so every load is a new version */
const load = (w: World, v: number) => w.runAt(`2026-12-${String(v).padStart(2, '0')}T10:00:00Z`, 'maintain', 'schedule', w.file(`plan-${v}.json`, KEYS.map((item, i) => ({ item, owner: PEOPLE[i % 3], sprint: 1 + ((i + (i === v % 6 ? v : 0)) % 6) }))), `plan-${v}`);
const versions = (w: World): string[] => fs.readdirSync(path.join(w.dir, 'schedules')).filter((f) => f.endsWith('.jsonl')).sort();
const junk = (dir: string, n: number): void => { const d = path.join(dir, 'attachments'); fs.mkdirSync(d, { recursive: true }); for (let i = 0; i < n; i++) fs.writeFileSync(path.join(d, `n${i}.txt`), `note ${i * 7919}\n`); };
/** what a reader of the plan sees: the checks, the versions, what changed, the project (without the line that names the fingerprint of the files), and the text of the current schedule */
const reads = (w: World): string => [w.run('check'), w.run('status', '--versions'), w.run('status', '--changes', '--since', 'plan-2'), w.run('status')].map((r) => `${r.status}\n${r.stdout.replace(/^fresh: .*\n/m, '')}`).join('\n--\n') + JSON.stringify(w.scheduleLines());
/** every row of every table of the index built from the plan (the two tables that describe the source files left out), and the two stamps of the index */
function index(w: World): { rows: string; fingerprint: string; digest: string } {
  using h = openIndex(path.join(w.dir, INDEX_FILE), { readOnly: true, dir: w.dir });
  const meta = (k: string): string => String((h.get('SELECT v FROM index_meta WHERE k = ?', k) as { v: unknown } | undefined)?.v ?? '');
  const tables = (h.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('index_meta', 'source_file') ORDER BY name") as Array<{ name: string }>).map((t) => t.name);
  return { rows: JSON.stringify(tables.map((t) => [t, (h.all(`SELECT * FROM "${t}"`) as unknown[]).map((r) => JSON.stringify(r)).sort()])), fingerprint: meta('source_fingerprint'), digest: meta('content_digest') };
}
const ok = (r: { status: number | null; stdout: string; stderr: string }): typeof r => { assert.equal(r.status, 0, r.stdout + r.stderr); return r; };

test('a workspace graph with 7,000 loose objects is packed by the next writing command, which says so; a hook never packs', MANY_FILES, () => {
  const w = world({ workspace: true }), twin = world(); // the twin is not its own repository: nothing commits or packs there
  junk(w.dir, 7000); junk(twin.dir, 7000);
  const hook = ok(w.run('maintain', 'refresh', '--quiet')); ok(twin.run('maintain', 'refresh', '--quiet'));
  assert.equal(hook.stderr, '');
  assert.equal(counts(w.dir).packs, 0, 'a hook has seconds: it commits and leaves the packing to a command that may take longer');
  const r = ok(load(w, 1)); ok(load(twin, 1));
  assert.match(r.stderr, /^plangraph: packing the graph repository \(7\d\d\d loose objects, 0 packs\): one batch now, the rest after the next commands that write$/m);
  const n = counts(w.dir);
  assert.ok(n.loose < 6700 && n.packs === 1, JSON.stringify(n));
  assert.equal(git(w.dir, 'fsck', '--full', '--strict', '--no-dangling'), '');
  assert.equal(git(w.dir, 'status', '--porcelain'), '', 'everything the command wrote is committed, and every committed file reads back');
  const a = index(w), b = index(twin);
  assert.ok(a.digest.length === 64 && a.fingerprint.length > 0);
  assert.deepEqual(a, b, 'the content digest, the fingerprint of the files and every row of the index are those of the project that was never packed');
  assert.equal(reads(w), reads(twin));
  assert.match(reads(w), /^0\nscheduled 6 of 6 tickets/, 'check passes');
  const again = ok(load(w, 2));
  assert.doesNotMatch(again.stderr, /packing/, 'under the limit: no packing, no line');
  assert.match(git(w.dir, 'log', '-1', '--format=%s'), /^plangraph: maintain schedule \(/);
});

test('twelve schedule loads: the versions on disk and the loose objects stay under their bounds, and the plan reads as in a project that keeps everything', MANY_FILES, () => {
  const w = world({ workspace: true, keep: 3 }), twin = world({ keep: 0 });
  junk(w.dir, 7000);
  assert.equal(versions(w).length, 1, 'the version the project starts with');
  for (let v = 1; v <= 12; v++) {
    const r = ok(load(w, v)); ok(load(twin, v));
    const n = counts(w.dir);
    assert.ok(versions(w).length <= 4, `load ${v}: ${versions(w).length} version files (the current one and the 3 newest at most)`);
    assert.ok(n.loose < 6700 && n.packs <= 50, `load ${v}: ${JSON.stringify(n)}`);
    if (v >= 4) assert.equal(/^plangraph: removed 2 old schedule versions from disk \(git holds them; schedules\.keep_versions in config\.json sets how many stay\)$/m.test(r.stderr), v % 2 === 0, `load ${v}: ${r.stderr}`); // at 5 files the 2 oldest go
  }
  assert.equal(versions(twin).length, 13, 'keep_versions 0 keeps every version');
  assert.equal(versions(w).length, 3);
  assert.equal(reads(w), reads(twin), 'check, the version list, the changes and the current schedule are the same');
  assert.equal(index(w).rows, index(twin).rows, 'every row of the index is the same: nothing reads a version file that is not the current one');
  assert.equal(git(w.dir, 'fsck', '--full', '--strict', '--no-dangling'), '');
  assert.equal(git(w.dir, 'status', '--porcelain'), '');
  let onDisk = 0, inGit = 0; // every version the twin holds is here too, byte for byte: on disk, or in the commit that added it
  for (const f of versions(twin)) {
    const bytes = fs.readFileSync(path.join(twin.dir, 'schedules', f), 'utf8');
    if (fs.existsSync(path.join(w.dir, 'schedules', f))) { assert.equal(fs.readFileSync(path.join(w.dir, 'schedules', f), 'utf8'), bytes); onDisk++; continue; }
    const added = git(w.dir, 'log', '--diff-filter=A', '--format=%H', '--', `schedules/${f}`);
    assert.equal(execFileSync('git', ['show', `${added}:schedules/${f}`], { cwd: w.dir, encoding: 'utf8' }), bytes, f); inGit++;
  }
  assert.deepEqual([onDisk, inGit], [3, 10]);
});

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

test('setup doctor warns when the graph repository holds twice the loose objects packing starts at', MANY_FILES, () => {
  const w = world({ workspace: true });
  junk(w.dir, 13400);
  ok(w.run('maintain', 'refresh', '--quiet'));
  assert.ok(counts(w.dir).loose >= 13400);
  assert.match(w.run('setup', 'doctor').stdout, /^warning: graph size: 134\d\d loose objects in the graph repository \(they are packed from 6700 on\): the next writing command that is not a hook packs them and says so; if this line stays, run `git fsck` in the graph directory$/m);
  ok(load(w, 1));
  assert.doesNotMatch(w.run('setup', 'doctor').stdout, /loose objects/);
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

test('a packing that fails is one warning: the command succeeds and its commit is made', MANY_FILES, () => {
  const w = world({ workspace: true });
  junk(w.dir, 7000);
  ok(w.run('maintain', 'refresh', '--quiet'));
  const id = git(w.dir, 'rev-parse', 'HEAD:attachments/n0.txt'), file = path.join(w.dir, '.git', 'objects', id.slice(0, 2), id.slice(2));
  fs.chmodSync(file, 0o644); fs.writeFileSync(file, 'not an object'); // git cannot read this one, so it cannot pack the batch
  const r = ok(load(w, 1));
  assert.match(r.stderr, /^plangraph: packing the graph repository \(7\d\d\d loose objects, 0 packs\)/m);
  assert.match(r.stderr, /^warning: packing the graph repository failed \(nothing was lost; see `git -C <graph directory> fsck`\)$/m);
  assert.equal(counts(w.dir).packs, 0);
  assert.match(git(w.dir, 'log', '-1', '--format=%s'), /^plangraph: maintain schedule \(/);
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
