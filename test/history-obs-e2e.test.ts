// End to end through the CLI: a plan whose tickets point at Jira keys, a graph with NO tracker cache and only the history tier that `ingest source jira` writes.
// The done count, the ticket view and the schedule-from-tracker preview must read the Jira work items from there. Synthetic rows only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN, workItem } from './helpers/history-gen.ts';
import { makeContext } from '../src/context.ts';
import { writeDerivedHistory } from '../src/commands/history-derive.ts';
import { writeScopeSnapshot } from '../src/commands/scope-snapshot.ts';
import { historyDatedItems } from '../src/commands/history-obs.ts';
import { readScope } from '../lib/scope.ts';
import type { Row } from '../lib/history/kinds.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hobs-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 90000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph');
  const tk = (n: number, more: Record<string, unknown> = {}) => ({ key: `sp:demo/${n}`, summary: `task ${n}`, epic: 'sp:demo', sp: 2, verdict: 'READY', impl_status: 'todo', ...more });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk(0), tk(1), tk(2)]));
  fs.writeFileSync(path.join(B, 'people.jsonl'), jl([{ id: 'ana', name: 'Ana', active: true }]));
  fs.writeFileSync(path.join(B, 'xrefs.jsonl'), jl([{ type: 'ticket', id: 'sp:demo/0', sys: 'jira', xid: 'ST-1' }, { type: 'ticket', id: 'sp:demo/1', sys: 'jira', xid: 'ST-2' }]));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([0, 1, 2].map((n) => ({ version: 'current', key: `sp:demo/${n}`, owner: 'ana', sprint: 7 })))); // sprint 7: the tracker's closed `Sprint 7` is then a sprint of the plan's own numbering (lib/sprint-history.ts ownSprints)
  adoptPlanDir(B);
  const sprint = (id: string, name: string, state: string): Row => ({ ...SAMPLES.sprint, id, name, state, start: '2026-03-01T00:00:00.000Z', src: { system: 'jira', tenant: 'acme', native_id: id.slice(5), url: `https://tracker.example/${id}` } });
  writeHistoryRows(B, 'person', [{ ...SAMPLES.person, id: 'person:ana-diaz', display_name: 'Ana Diaz', aliases: [] }], { seen: SEEN });
  writeHistoryRows(B, 'sprint', [sprint('jira:7', 'Sprint 7', 'closed')], { seen: SEEN });
  writeHistoryRows(B, 'work_item', [
    { ...workItem('ST', 1), status: 'Done', assignee: 'person:ana-diaz', sprints: ['jira:7'], points: 2 },
    { ...workItem('ST', 2), status: 'In Progress', assignee: 'person:ana-diaz', sprints: ['jira:7'], points: 2 },
  ], { seen: SEEN });
  assert.equal(fs.existsSync(path.join(B, 'cache', 'jira.jsonl')), false, 'there is no tracker cache');
  assert.equal(run('maintain', 'build').status, 0);
  return Object.assign(run, { repo, env });
}

test('with only the history tier, a plan ticket that Jira closed counts as done and the ticket view names the tracker status and the plan person', () => {
  const run = world();
  const s = run('status');
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.match(s.stdout, /done 1\/3 tasks/);
  const t = run('ticket', 'sp:demo/0');
  assert.match(t.stdout, /tracker ST-1 Done, Ana Diaz \(ana\)/, t.stdout);
  assert.doesNotMatch(t.stdout, /not fetched/);
  const u = run('ticket', 'sp:demo/1');
  assert.match(u.stdout, /tracker ST-2 In Progress/);
});

test('the schedule-from-tracker preview maps the assignee to the plan person with no identity question', () => {
  const run = world();
  const r = run('record', 'schedule', 'tracker');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /0 unmapped assignee/, r.stdout);
});

test('writeDerivedHistory runs on a real context (its io is read-only), adds the finished sprint once, and keeps a row the owner wrote', () => {
  const run = world();
  const first = (() => { using ctx = makeContext({ cwd: run.repo, env: run.env as never, flags: {}, io: { out: () => {}, err: () => {} } } as never); return writeDerivedHistory(ctx); })(); // disposed: an open index handle blocks the cleanup on Windows
  assert.match(first ?? '', /^wrote 1 row\(s\) to history\.jsonl$/);
  const file = path.join(run.repo, '.plangraph', 'history.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { sprint: number; source: string });
  assert.deepEqual(rows.map((r) => [r.sprint, r.source]), [[7, 'tracker']]);
  fs.writeFileSync(file, `${JSON.stringify({ sprint: 7, planned: 1, done: 1, source: 'owner' })}\n`);
  const again = (() => { using ctx = makeContext({ cwd: run.repo, env: run.env as never, flags: {}, io: { out: () => {}, err: () => {} } } as never); return writeDerivedHistory(ctx); })();
  assert.equal(again, null, 'nothing to write: the owner row of that sprint is kept');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').trim()).source, 'owner');
});

test('check --drift reads the Jira work items of the history tier: a plan ticket Jira closed and the owner reopened is DRIFT_DONE with no tracker cache', () => {
  const run = world();
  // format 6: the plan stores no status, so the plan only disagrees with a tracker Done where the owner reopened the ticket
  assert.equal(run('record', 'reopen', 'sp:demo/0', '--reason', 'searched every branch, no code').status, 0);
  assert.equal(run('maintain', 'build').status, 0);
  const r = run('check', '--drift');
  assert.match(r.stdout, /DRIFT_DONE sp:demo\/0 ST-1/, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /DRIFT_DONE sp:demo\/1/, 'an In Progress issue is not a done drift');
  assert.match(r.stdout, /jira:acme: 2 fetched, 2 linked to a plan ticket/);
});

const ctxOf = (run: ReturnType<typeof world>) => makeContext({ cwd: run.repo, env: run.env as never, flags: {}, io: { out: () => {}, err: () => {} } } as never);

const snap = (run: ReturnType<typeof world>): boolean => { using ctx = ctxOf(run); return writeScopeSnapshot(ctx); }; // the index handle closes before the test's cleanup: Windows will not delete a directory with an open database in it

test('forecast derives the burn-up from the created and resolved dates of the Jira work items when there are no scope snapshots', () => {
  const run = world(), B = path.join(run.repo, '.plangraph');
  writeHistoryRows(B, 'work_item', [
    { ...workItem('ST', 1), status: 'Done', created: '2026-11-01T10:00:00.000Z', resolved: '2026-11-03T09:00:00.000Z', points: 2 },
    { ...workItem('ST', 2), status: 'In Progress', created: '2026-11-02T10:00:00.000Z', points: 2 },
  ], { seen: SEEN });
  assert.equal(run('maintain', 'build').status, 0);
  const f = run('forecast', '--velocity', '5,5');
  assert.match(f.stdout, /^burn-up \(derived from the created and resolved dates of 2 Jira work items, with today's points; the daily scope snapshots replace it once there are 2\): scope 2 to 4 pts, done 0 to 2 pts \(2026-11-01 to \d{4}-\d{2}-\d{2}\)$/m, f.stdout + f.stderr);
  assert.doesNotMatch(f.stdout, /needs 2 daily scope snapshots/);
});

test('writeScopeSnapshot writes today\'s row from the tracker tier (history only), replaces it the same day, and writes nothing without Jira configured', () => {
  const run = world(), B = path.join(run.repo, '.plangraph');
  assert.equal(snap(run), false, 'no Jira in the configuration');
  assert.deepEqual(readScope(B), []);
  const cfg = JSON.parse(fs.readFileSync(path.join(B, 'config.json'), 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(path.join(B, 'config.json'), `${JSON.stringify({ ...cfg, sources: { jira: { site_url: 'https://tracker.example' } } })}\n`);
  assert.equal(snap(run), true);
  const rows = readScope(B);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]?.src, rows[0]?.done_pts, rows[0]?.open_pts, rows[0]?.total_pts, rows[0]?.done_n], ['jira', 2, 4, 6, 1]);
  assert.equal(run('maintain', 'build').status, 0); // a snapshot is a graph file: the index is rebuilt before the next command, as after any write
  assert.equal(snap(run), true);
  assert.equal(readScope(B).length, 1, 'the same day: replaced, not added');
  cfg.jira = { tenant: 'acme' }; fs.writeFileSync(path.join(B, 'config.json'), `${JSON.stringify(cfg)}\n`);
  assert.equal(run('maintain', 'build').status, 0);
  assert.equal(snap(run), true);
  assert.equal(readScope(B)[0]?.src, 'jira:acme', 'a configured tenant names the snapshot');
});

test('writeScopeSnapshot refuses to write through a file or a symlink in place of runs/scope', () => {
  const run = world(), B = path.join(run.repo, '.plangraph');
  const cfg = JSON.parse(fs.readFileSync(path.join(B, 'config.json'), 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(path.join(B, 'config.json'), `${JSON.stringify({ ...cfg, jira: { tenant: 'acme' } })}\n`);
  fs.mkdirSync(path.join(B, 'runs'), { recursive: true });
  const target = path.join(B, 'runs', 'scope');
  fs.writeFileSync(target, 'not a directory\n');
  assert.equal(snap(run), false, 'a file');
  fs.rmSync(target); fs.symlinkSync(os.tmpdir(), target, 'dir');
  try {
    assert.equal(snap(run), false, 'a symlink');
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => /^[0-9a-f]{8}\.jsonl$/.test(f)), []);
  } finally { try { fs.unlinkSync(target); } catch { fs.rmdirSync(target); } } // the link goes first: a recursive cleanup must not meet a directory link to the temp directory (EPERM on Windows)
});

test('historyDatedItems reads created, resolved and points of the Jira tasks; an epic is left out and an unsized item has no points; the answer is read once per context', () => {
  const run = world(), B = path.join(run.repo, '.plangraph');
  writeHistoryRows(B, 'work_item', [
    { ...workItem('ST', 1), created: '2026-11-01T10:00:00.000Z', resolved: '2026-11-03T09:00:00.000Z', points: 2 },
    { ...workItem('ST', 2), created: '2026-11-02T10:00:00.000Z' },
    { ...workItem('ST', 3), created: '2026-11-02T11:00:00.000Z', type: 'Epic', hierarchy: 1, points: 40 },
  ], { seen: SEEN });
  using ctx = ctxOf(run);
  const got = historyDatedItems(ctx);
  assert.deepEqual(got.map((i) => [i.created.slice(0, 10), i.resolved?.slice(0, 10) ?? null, i.points]).sort(), [['2026-11-01', '2026-11-03', 2], ['2026-11-02', null, null]]);
  assert.equal(historyDatedItems(ctx), got, 'the same array: memoized');
});
