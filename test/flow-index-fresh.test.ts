// A flow write (claim, progress, done) appends to events/, which is not an index source: the next read prints no STALE banner, the --json
// fresh fingerprint equals the built one, and maintain export after a claim exits 0. flow link edits a ticket node file, so it still stales the
// index. An index built by 2.6.x carries an event table (and events/ rows in source_file): it opens without error and is rebuilt once, without it.
// Through the real CLI (bin/plangraph) in an isolated environment.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../lib/planstore.ts';
import { INDEX_FILE } from '../src/db.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'ana', GIT_AUTHOR_EMAIL: 'ana@example.invalid', GIT_COMMITTER_NAME: 'ana', GIT_COMMITTER_EMAIL: 'ana@example.invalid' };
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), PLANGRAPH_CONFIG_DIR: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 300000 });
const ok = (cwd: string, args: string[]) => { const r = run(cwd, args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r; };
const tk = (key: string) => ({ key, summary: key, epic: '', sp: 1, jira_status: 'To Do', verdict: 'READY' });
before(() => { BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-flowfresh-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

/** A built plan directory in a git repository: two tickets, two people, a schedule. Returns the repo root. */
function plan(): string {
  const d = path.join(BASE, `p-${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  ok(d, ['setup', 'init']);
  const st = openStore({ dir: path.join(d, '.plangraph'), root: d });
  st.writeKind('ticket', [tk('T-1'), tk('T-2')]);
  st.writeKind('schedule', [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'T-2', owner: 'Ben', sprint: 1 }]);
  st.writeKind('person', [{ id: 'Ana' }, { id: 'Ben' }]);
  ok(d, ['maintain', 'build']);
  return d;
}
const fresh = (d: string): { fp: string; built: string | null } => {
  const r = ok(d, ['status', '--json']);
  assert.doesNotMatch(r.stderr, /STALE/);
  return (JSON.parse(r.stdout) as { fresh: { fp: string; built: string | null } }).fresh;
};

test('flow claim, progress and done do not stale the index: no STALE banner, the fresh fingerprint equals the built one', () => {
  const d = plan();
  ok(d, ['flow', 'claim', 'T-1', '--by', 'ana']);
  const s = ok(d, ['status']);
  assert.doesNotMatch(s.stderr, /STALE/, 'a claim is not a text change of an index source');
  const f = fresh(d);
  assert.equal(f.fp, f.built);
  ok(d, ['flow', 'progress', 'T-1', '--to', 'in_progress', '--by', 'ana', '--note', 'half way']);
  ok(d, ['flow', 'done', 'T-1', '--by', 'ana', '--evidence', 'test:unit']);
  assert.doesNotMatch(ok(d, ['status']).stderr, /STALE/);
  assert.ok(fs.readdirSync(path.join(d, '.plangraph', 'events')).length > 0, 'the writes went to events/');
  const next = ok(d, ['flow', 'next']).stdout.split('\n').map((l) => l.split(' ')[0]);
  assert.ok(next.includes('T-2') && !next.includes('T-1'), 'flow state is still read from the event text: T-1 is done');
});

test('maintain export after a flow claim exits 0', () => {
  const d = plan();
  ok(d, ['flow', 'claim', 'T-2', '--by', 'ben']);
  const r = run(d, ['maintain', 'export']);
  assert.equal(r.status, 0, r.stderr);
});

test('a text edit to a node file after a claim still stales the index', () => {
  const d = plan();
  ok(d, ['flow', 'claim', 'T-1', '--by', 'ana']);
  openStore({ dir: path.join(d, '.plangraph'), root: d }).writeKind('ticket', [{ ...tk('T-1'), summary: 'changed' }, tk('T-2')]);
  const r = run(d, ['status']);
  assert.equal(r.status, 4); assert.match(r.stderr, /index is stale/); assert.equal(r.stdout, '');
});

test('an index from the previous version, with an event table and events/ rows in source_file, opens and is rebuilt once without it', () => {
  const d = plan(), dir = path.join(d, '.plangraph'), idx = path.join(dir, INDEX_FILE);
  ok(d, ['flow', 'claim', 'T-1', '--by', 'ana']);
  const ev = fs.readdirSync(path.join(dir, 'events'), { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl'));
  assert.ok(ev.length > 0);
  { // what 2.6.x wrote: the event table (advisory, outside the content digest) and the events files in source_file
    const db = new DatabaseSync(idx);
    db.exec('CREATE TABLE IF NOT EXISTS event("at" TEXT, "seq" INTEGER, "actor" TEXT, "bh8" TEXT, "task" TEXT, "to" TEXT, "by" TEXT, "evidence" TEXT, "note" TEXT, "extra" TEXT)');
    db.exec("INSERT INTO event(\"at\", \"seq\", \"task\", \"to\") VALUES('2026-11-01T00:00:00Z', 1, 'T-1', 'claimed')");
    for (const f of ev) db.prepare("INSERT INTO source_file(path, size, mtime, hash, ino, ctime) VALUES(?, 1, 1, 'x', 1, 1)").run(`events/${f}`);
    db.close();
  }
  const s = run(d, ['status']);
  assert.equal(s.status, 0, s.stderr);
  ok(d, ['maintain', 'build']);
  const db = new DatabaseSync(idx, { readOnly: true });
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  const srcEvents = (db.prepare("SELECT COUNT(*) c FROM source_file WHERE path LIKE 'events/%'").get() as { c: number }).c;
  db.close();
  assert.ok(!tables.includes('event'), 'the rebuild drops the event table');
  assert.equal(srcEvents, 0, 'events/ is no index source');
  const f = fresh(d);
  assert.equal(f.fp, f.built);
});
