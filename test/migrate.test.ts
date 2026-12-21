// The migration framework (lib/migrate/, plangraph maintain migrate). The registry holds no real step today, so the framework is tested with synthetic steps
// injected through the `steps` and `latest` options: dry run, backup (git commit or copy), staged apply, idempotence, refusals.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { migrateGraph, MigrateError, restoreGraph, sourceFiles } from '../lib/migrate/run.ts';
import { STEPS, checkSteps, oldestSupported } from '../lib/migrate/steps.ts';
import type { MigrationStep } from '../lib/migrate/steps.ts';
import { FORMAT_VERSION, readFormat } from '../lib/store.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const mk = (p = 'pg-migrate-'): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmps.push(d); return d; };
const put = (dir: string, rel: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const get = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' });

// 4 -> 5 adds a key to config.json; 5 -> 6 renames the `summary` line of every node file to `title`. Both are idempotent.
const A: MigrationStep = { from: 4, to: 5, id: 'config-flag', summary: 'config.json gains "flag"', select: (r) => r === 'config.json', transform: (_r, t) => (t.includes('"flag"') ? t : t.replace(/\}\s*$/, ',"flag":true}\n')) };
const B: MigrationStep = { from: 5, to: 6, id: 'summary-to-title', summary: 'node field summary becomes title', select: (r) => r.endsWith('.pg'), transform: (_r, t) => t.replace(/^summary /gm, 'title '), minReader: 6 };
const STEPS2 = [A, B];

function graph(format = 4): string {
  const d = mk(); const g = path.join(d, '.plangraph');
  put(g, 'format.json', `{"format_version":${format},"min_reader":${format},"storage":"entity","history":1}\n`);
  put(g, 'config.json', '{"cap":3}\n');
  put(g, 'nodes/ticket/ab/t~abc.pg', 'id "T-1"\nsummary "one"\n');
  put(g, 'nodes/ticket/cd/u~cde.pg', 'id "T-2"\nsummary "two"\n');
  put(g, 'events/2026-12/a.12345678.01.jsonl', '{"at":"2026-12-01T00:00:00Z"}\n');
  put(g, 'cache/jira.jsonl', 'derived\n');
  put(g, '.gitignore', 'cache/\nplangraph.sqlite*\n.txn/\n');
  return g;
}
function gitGraph(): string {
  const g = graph();
  const root = path.dirname(g);
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 't@example.com'); git(root, 'config', 'user.name', 'T'); git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'graph');
  return g;
}
const tree = (g: string): Record<string, string> => Object.fromEntries(sourceFiles(g).files.concat(['format.json']).map((f) => [f, get(g, f)]));
const noIndex = { rebuild: () => {} };
const rejects = async (p: Promise<unknown>, code: string, re: RegExp): Promise<void> => { await assert.rejects(p, (e: MigrateError) => e instanceof MigrateError && e.code === code && re.test(e.message)); };

test('the registry holds the steps 3 to 4 and 4 to 5, which rewrite no file, and 5 to 6, which drops the stored status copy', () => {
  assert.deepEqual(STEPS.map((x) => [x.from, x.to, x.id]), [[3, 4, 'history-tier'], [4, 5, 'shard-layout'], [5, 6, 'status-contract']]);
  assert.equal(oldestSupported(STEPS, FORMAT_VERSION), 3);
  assert.doesNotThrow(() => checkSteps(STEPS));
  for (const step of STEPS.slice(0, 2) as readonly MigrationStep[]) {
    for (const rel of ['nodes/ticket/ab/x.pg', 'schedules/CURRENT', 'history.jsonl', 'meta.jsonl', 'config.json', 'history/work_item/x/0.jsonl']) assert.equal(step.select(rel), false, rel);
    assert.equal(step.transform('x', 'unchanged\n'), 'unchanged\n');
  }
  assert.equal((STEPS[1] as MigrationStep).minReader, 5, 'format 5 needs a reader that knows the 3.1 shard layout: 3.0 must refuse it');
  const six = STEPS[2] as MigrationStep;
  assert.equal(six.dropsData, true, 'only maintain migrate may run it, after a restore point');
  assert.equal(six.minReader, 6, 'an older reader must refuse a graph without the status copy');
  assert.equal(typeof six.prepare, 'function'); assert.equal(typeof six.verify, 'function');
});

test('checkSteps accepts one unbroken chain and refuses gaps, repeats and jumps; oldestSupported finds the start of the chain', () => {
  assert.doesNotThrow(() => checkSteps(STEPS2));
  assert.throws(() => checkSteps([A, { ...B, from: 6, to: 7 }]), /ascending chain/);
  assert.throws(() => checkSteps([A, A]), /ascending chain/);
  assert.throws(() => checkSteps([{ ...A, to: 7 }]), /N to N\+1/);
  assert.equal(oldestSupported(STEPS2, 6), 4);
  assert.equal(oldestSupported([B], 6), 5);
  assert.equal(oldestSupported(STEPS2, 5), 4);
});

test('the graph at the latest format has nothing to migrate and nothing is written', async () => {
  const g = gitGraph(), before = tree(g);
  const r = await migrateGraph(g, { steps: STEPS2, latest: 4, ...noIndex });
  assert.equal(r.status, 'current');
  assert.deepEqual(tree(g), before);
  assert.equal(git(path.dirname(g), 'log', '--oneline').trim().split('\n').length, 1, 'no commit');
});

test('--dry-run lists the steps and the files each would rewrite, and writes nothing', async () => {
  const g = gitGraph(), before = tree(g);
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, dryRun: true, ...noIndex });
  assert.equal(r.status, 'dry-run');
  assert.deepEqual([r.from, r.to], [4, 6]);
  assert.deepEqual(r.steps.map((s) => [s.id, s.files]), [['config-flag', ['config.json']], ['summary-to-title', ['nodes/ticket/ab/t~abc.pg', 'nodes/ticket/cd/u~cde.pg']]]);
  assert.equal(r.backup, null);
  assert.deepEqual(tree(g), before);
  assert.equal(git(path.dirname(g), 'log', '--oneline').trim().split('\n').length, 1);
  assert.equal(fs.existsSync(path.join(g, '.txn')), false);
});

test('a real run in a clean git repository commits a restore point, rewrites the files, bumps format.json, rebuilds the index and is idempotent', async () => {
  const g = gitGraph(), root = path.dirname(g); let rebuilt = 0;
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, rebuild: () => { rebuilt++; } });
  assert.equal(r.status, 'migrated');
  assert.match(r.backup ?? '', /^git commit [0-9a-f]+$/);
  assert.equal(rebuilt, 1);
  assert.equal(readFormat(g).format_version, 6);
  assert.equal(readFormat(g).min_reader, 6);
  assert.equal(JSON.parse(get(g, 'format.json')).history, 1, 'unknown and stamped fields survive');
  assert.match(get(g, 'config.json'), /"flag":true/);
  assert.equal(get(g, 'nodes/ticket/ab/t~abc.pg'), 'id "T-1"\ntitle "one"\n');
  assert.equal(get(g, 'events/2026-12/a.12345678.01.jsonl'), '{"at":"2026-12-01T00:00:00Z"}\n', 'an unselected file is untouched');
  assert.equal(get(g, 'cache/jira.jsonl'), 'derived\n', 'derived data is untouched');
  assert.equal(fs.existsSync(path.join(g, '.txn', 'lock')) && fs.readdirSync(path.join(g, '.txn')).filter((n) => n !== 'lock').length > 0, false, 'no staging left');
  const log = git(root, 'log', '--format=%s').trim().split('\n');
  assert.equal(log.length, 2);
  assert.match(log[0] as string, /restore point before migrating the graph from format 4 to 6/);
  assert.equal(git(root, 'show', 'HEAD:.plangraph/format.json').includes('"format_version":4'), true, 'the restore point holds the old format');
  const after1 = tree(g);
  const again = await migrateGraph(g, { steps: STEPS2, latest: 6, rebuild: () => { rebuilt++; } });
  assert.equal(again.status, 'current');
  assert.equal(rebuilt, 1);
  assert.deepEqual(tree(g), after1);
  assert.equal(git(root, 'log', '--oneline').trim().split('\n').length, 2, 'no second commit');
});

test('--to stops at a middle format', async () => {
  const g = gitGraph();
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, to: 5, ...noIndex });
  assert.deepEqual([r.from, r.to, r.steps.length], [4, 5, 1]);
  assert.equal(readFormat(g).format_version, 5);
  assert.equal(get(g, 'nodes/ticket/ab/t~abc.pg'), 'id "T-1"\nsummary "one"\n');
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, ...noIndex }), 'NEEDS_BACKUP', /uncommitted/); // the first migration left its changes for the owner to review and commit
  git(path.dirname(g), 'add', '-A'); git(path.dirname(g), 'commit', '-q', '-m', 'migrated to 5');
  const r2 = await migrateGraph(g, { steps: STEPS2, latest: 6, ...noIndex });
  assert.deepEqual([r2.from, r2.to], [5, 6]);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, to: 9, ...noIndex }), 'BAD_TARGET', /--to 9/);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, to: 5, ...noIndex }), 'BAD_TARGET', /--to 5/);
});

test('an unsafe tree is refused with a backup instruction; --backup DIR copies the affected files instead', async () => {
  const g = gitGraph(); put(g, 'nodes/ticket/ab/t~abc.pg', 'id "T-1"\nsummary "edited"\n');
  const before = tree(g);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, ...noIndex }), 'NEEDS_BACKUP', /uncommitted changes.*--backup DIR.*nothing was written/);
  assert.deepEqual(tree(g), before);
  const bk = path.join(mk('pg-migrate-bk-'), 'out');
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, backupDir: bk, ...noIndex });
  assert.equal(r.backup, `copy ${bk}`);
  assert.equal(readFormat(g).format_version, 6);
  assert.equal(fs.readFileSync(path.join(bk, 'nodes/ticket/ab/t~abc.pg'), 'utf8'), 'id "T-1"\nsummary "edited"\n', 'the copy holds the pre-migration text');
  assert.equal(fs.readFileSync(path.join(bk, 'config.json'), 'utf8'), '{"cap":3}\n');
  assert.match(fs.readFileSync(path.join(bk, 'format.json'), 'utf8'), /"format_version":4/);
  assert.equal(fs.existsSync(path.join(bk, 'events')), false, 'only the files that change are copied');
});

test('a graph outside git, a staged file or a non-empty backup directory is refused before anything is written', async () => {
  const g = graph(), before = tree(g);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, ...noIndex }), 'NEEDS_BACKUP', /not in a git repository/);
  const full = mk('pg-migrate-full-'); put(full, 'keep.txt', 'x');
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, backupDir: full, ...noIndex }), 'BACKUP_FAILED', /never overwritten/);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, backupDir: path.join(g, 'bk'), ...noIndex }), 'BACKUP_FAILED', /outside the graph directory/);
  assert.deepEqual(tree(g), before);
  const gg = gitGraph(); put(path.dirname(gg), 'other.txt', 'x'); git(path.dirname(gg), 'add', 'other.txt');
  await rejects(migrateGraph(gg, { steps: STEPS2, latest: 6, ...noIndex }), 'NEEDS_BACKUP', /staged/);
});

test('a newer graph, a graph below the oldest supported format and a directory with no format.json are refused', async () => {
  await rejects(migrateGraph(graph(9), { steps: STEPS2, latest: 6, ...noIndex }), 'TOO_NEW', /this plangraph \(.*\) reads data format 6 and the graph is format 9.*update the plugin/);
  await rejects(migrateGraph(graph(3), { steps: STEPS2, latest: 6, ...noIndex }), 'NO_PATH', /oldest format this plangraph migrates \(4\).*setup takeover/);
  const empty = mk();
  await rejects(migrateGraph(empty, { steps: STEPS2, latest: 6, ...noIndex }), 'NO_GRAPH', /no format\.json/);
});

test('a step that throws, or a result too large, writes nothing and leaves the format as it was', async () => {
  const g = gitGraph(), before = tree(g);
  const boom: MigrationStep = { ...B, transform: (r, t) => { if (r.endsWith('u~cde.pg')) throw new Error('bad node'); return t.replace(/^summary /gm, 'title '); } };
  await assert.rejects(migrateGraph(g, { steps: [A, boom], latest: 6, backupDir: path.join(mk('pg-migrate-bk-'), 'o'), ...noIndex }), /bad node/);
  assert.deepEqual(tree(g), before);
  await rejects(migrateGraph(g, { steps: STEPS2, latest: 6, maxBytes: 10, backupDir: path.join(mk('pg-migrate-bk-'), 'o2'), ...noIndex }), 'TOO_BIG', /nothing was written/);
  assert.deepEqual(tree(g), before);
  assert.equal(readFormat(g).format_version, 4);
});

test('a symlinked file is skipped and reported, never followed', async () => {
  const g = gitGraph(); const outside = path.join(mk('pg-migrate-out-'), 'secret.pg'); fs.writeFileSync(outside, 'summary "x"\n');
  fs.symlinkSync(outside, path.join(g, 'nodes/ticket/ab/link~000.pg'));
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, dryRun: true, ...noIndex });
  assert.deepEqual(r.skipped, ['nodes/ticket/ab/link~000.pg']);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'summary "x"\n');
});

test('a failure of the index rebuild is reported, not thrown: the data is already migrated', async () => {
  const g = gitGraph();
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, rebuild: () => { throw new Error('disk full'); } });
  assert.equal(r.status, 'migrated');
  assert.match(r.indexNote ?? '', /disk full.*plangraph maintain build/);
});

// ---- cross-file steps: prepare, verify, dropsData, restore
// 4 -> 5 reads every node's id (prepare, a cross-file fact) and writes the count of ticket nodes into config.json; its verify refuses a count that disagrees.
const idsOf = (dir: string): string[] => sourceFiles(dir).files.filter((f) => f.endsWith('.pg')).map((f) => /^id "(.*)"/m.exec(get(dir, f))?.[1] ?? '').sort();
const X: MigrationStep = {
  from: 4, to: 5, id: 'count-tickets', summary: 'config.json records how many nodes exist', dropsData: true,
  prepare: (dir) => ({ n: idsOf(dir).length }),
  select: (r) => r === 'config.json',
  transform: (_r, t, ctx) => t.replace(/\}\s*$/, `,"nodes":${(ctx as { n: number }).n}}\n`),
  verify: (before, after, ctx) => {
    const got = JSON.parse(after.read('config.json')).nodes, want = (ctx as { n: number }).n;
    return [...(got === want ? [] : [`config says ${got} nodes, the graph has ${want}`]), ...(before.files.length === after.files.length ? [] : ['the file set changed'])];
  },
};

test('a step whose verify returns a message aborts before any file is changed or any backup made, in a real run and in a dry run', async () => {
  const g = gitGraph(), before = tree(g), root = path.dirname(g);
  const bad: MigrationStep = { ...X, transform: (_r, t) => t.replace(/\}\s*$/, ',"nodes":99}\n') };
  await rejects(migrateGraph(g, { steps: [bad], latest: 5, ...noIndex }), 'VERIFY_FAILED', /count-tickets.*config says 99 nodes, the graph has 2.*nothing was written/);
  await rejects(migrateGraph(g, { steps: [bad], latest: 5, dryRun: true, ...noIndex }), 'VERIFY_FAILED', /config says 99/);
  assert.deepEqual(tree(g), before);
  assert.equal(git(root, 'log', '--oneline').trim().split('\n').length, 1, 'no restore-point commit for a refused migration');
  assert.equal(fs.existsSync(path.join(g, '.txn')) ? fs.readdirSync(path.join(g, '.txn')).filter((n) => n !== 'lock').length : 0, 0);
});

test('prepare reads the whole graph once and hands its context to select and transform; a step without the hooks behaves as before', async () => {
  const g = gitGraph();
  const r = await migrateGraph(g, { steps: [X], latest: 5, ...noIndex });
  assert.equal(r.status, 'migrated');
  assert.equal(JSON.parse(get(g, 'config.json')).nodes, 2);
  const plain = gitGraph();
  const r2 = await migrateGraph(plain, { steps: STEPS2, latest: 6, ...noIndex });
  assert.deepEqual(r2.steps.map((s) => s.id), ['config-flag', 'summary-to-title']);
});

test('the backup of a step with prepare holds every source file it may have read, not only the files that change', async () => {
  const g = gitGraph(); put(g, 'nodes/ticket/ab/t~abc.pg', 'id "T-1"\nsummary "edited"\n');
  const bk = path.join(mk('pg-migrate-bk-'), 'out');
  const r = await migrateGraph(g, { steps: [X], latest: 5, backupDir: bk, ...noIndex });
  assert.equal(r.backup, `copy ${bk}`);
  const want: Record<string, string> = { 'config.json': '{"cap":3}\n', 'nodes/ticket/ab/t~abc.pg': 'id "T-1"\nsummary "edited"\n', 'nodes/ticket/cd/u~cde.pg': 'id "T-2"\nsummary "two"\n', 'events/2026-12/a.12345678.01.jsonl': '{"at":"2026-12-01T00:00:00Z"}\n' };
  for (const [f, text] of Object.entries(want)) assert.equal(fs.readFileSync(path.join(bk, f), 'utf8'), text, f);
  assert.match(fs.readFileSync(path.join(bk, 'format.json'), 'utf8'), /"format_version":4/);
  assert.equal(fs.existsSync(path.join(bk, 'cache')), false, 'derived data is not source data');
});

test('a restore returns the graph byte-identical to the state the backup was taken from', async () => {
  const g = gitGraph(); put(g, 'nodes/ticket/ab/t~abc.pg', 'id "T-1"\nsummary "edited"\n');
  const before = tree(g), bk = path.join(mk('pg-migrate-bk-'), 'out');
  await migrateGraph(g, { steps: [X], latest: 5, backupDir: bk, ...noIndex });
  assert.notDeepEqual(tree(g), before);
  const r = await restoreGraph(g, bk, { rebuild: () => {} });
  assert.equal(r.format, 4);
  assert.deepEqual(tree(g), before);
  assert.equal(readFormat(g).format_version, 4);
  await rejects(restoreGraph(g, mk('pg-migrate-nobk-'), { rebuild: () => {} }), 'NO_RESTORE', /not a restore point/);
  await rejects(restoreGraph(g, path.join(g, 'nodes'), { rebuild: () => {} }), 'NO_RESTORE', /outside the graph directory/);
});

test('--restore DIR on the command restores a copy and refuses to be combined with other options', () => {
  const d = mk('pg-migrate-cli-'); git(d, 'init', '-q');
  assert.equal(cli(d, ['setup', 'init']).status, 0);
  const bk = path.join(mk('pg-migrate-bk-'), 'out');
  const g = path.join(d, '.plangraph'); fs.mkdirSync(bk); fs.copyFileSync(path.join(g, 'format.json'), path.join(bk, 'format.json'));
  const ok = cli(d, ['maintain', 'migrate', '--restore', bk]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /restored 1 file from/);
  const both = cli(d, ['maintain', 'migrate', '--restore', bk, '--dry-run']);
  assert.equal(both.status, 2);
  assert.match(both.stderr + both.stdout, /--restore/);
});

// ---- the command
const cli = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
test('maintain migrate on a current graph says nothing to migrate (exit 0); an older graph points to setup takeover; a newer one to an upgrade', () => {
  const d = mk('pg-migrate-cli-'); git(d, 'init', '-q');
  assert.equal(cli(d, ['setup', 'init']).status, 0);
  const ok = cli(d, ['maintain', 'migrate']);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /nothing to migrate/);
  const dry = cli(d, ['maintain', 'migrate', '--dry-run', '--json']);
  assert.equal(dry.status, 0);
  assert.equal(JSON.parse(dry.stdout).data.status, 'current');
  const fmt = path.join(d, '.plangraph', 'format.json'), orig = fs.readFileSync(fmt, 'utf8');
  fs.writeFileSync(fmt, '{"format_version":2,"min_reader":2}\n');
  const old = cli(d, ['maintain', 'migrate']);
  assert.equal(old.status, 2);
  assert.match(old.stderr + old.stdout, /no migration path.*setup takeover/s);
  fs.writeFileSync(fmt, '{"format_version":99,"min_reader":99}\n');
  const newer = cli(d, ['maintain', 'migrate']);
  assert.equal(newer.status, 2);
  assert.match(newer.stderr + newer.stdout, /this plangraph \(\S+\) reads data format 6 and the graph is format 99.*update the plugin/);
  fs.writeFileSync(fmt, orig);
  const bad = cli(d, ['maintain', 'migrate', '--to', '9']);
  assert.equal(bad.status, 2);
});

test('an untracked file the migration never touches does not block the git restore point; one it would rewrite does', async () => {
  const g = gitGraph(), root = path.dirname(g);
  put(g, 'history/work_item/x/0.jsonl', '{"id":"jira:X-1"}\n'); // a private folder kept out of git on purpose: not a file the migration changes
  assert.match(git(root, 'status', '--porcelain'), /\?\? .*history\//);
  const r = await migrateGraph(g, { steps: STEPS2, latest: 6, ...noIndex });
  assert.equal(r.status, 'migrated');
  assert.match(r.backup ?? '', /^git commit /);
  assert.equal(get(g, 'history/work_item/x/0.jsonl'), '{"id":"jira:X-1"}\n', 'the untracked file is left alone');
  const h = gitGraph(), hroot = path.dirname(h);
  git(hroot, 'rm', '-q', '--cached', '.plangraph/nodes/ticket/ab/t~abc.pg'); git(hroot, 'commit', '-q', '-m', 'untrack the node'); // the migration would rewrite a file the restore point does not hold
  const before = tree(h);
  await rejects(migrateGraph(h, { steps: STEPS2, latest: 6, ...noIndex }), 'NEEDS_BACKUP', /uncommitted changes.*--backup DIR.*nothing was written/);
  assert.deepEqual(tree(h), before, 'nothing was written');
  // a step that reads every file (prepare) copies them all for a --backup DIR, but a git restore point only has to hold the files it changes
  const k = gitGraph(); put(k, 'history/work_item/x/0.jsonl', '{"id":"jira:X-1"}\n');
  const rk = await migrateGraph(k, { steps: [X], latest: 5, ...noIndex });
  assert.equal(rk.status, 'migrated', 'the untracked file is read by the step but not changed by it');
  assert.match(rk.backup ?? '', /^git commit /);
});
