// The index header stamp (docs/FORMAT.md section 5): PRAGMA application_id and user_version are written by every build; a different value is a STALE refusal
// that names `plangraph maintain build` (the index is derived data), and the build rebuilds it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openIndex, INDEX_FILE, INDEX_APPLICATION_ID, INDEX_SCHEMA_VERSION } from '../src/db.ts';
import type { PlangraphError } from '../src/errors.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
function repo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-stamp-')); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return { d, file: path.join(d, '.plangraph', INDEX_FILE) };
}
const pragma = (file: string, name: string): number => { const db = new DatabaseSync(file, { readOnly: true }); try { return (db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name] as number; } finally { db.close(); } };
const set = (file: string, sql: string): void => { const db = new DatabaseSync(file); try { db.exec(sql); } finally { db.close(); } };

test('a build stamps application_id and user_version, and an index with that stamp opens', () => {
  const { file } = repo();
  assert.equal(INDEX_APPLICATION_ID, 0x504C4752);
  assert.equal(pragma(file, 'application_id'), INDEX_APPLICATION_ID);
  assert.equal(pragma(file, 'user_version'), INDEX_SCHEMA_VERSION);
  using h = openIndex(file);
  assert.equal(h.stale, null);
});

test('a different user_version or a missing stamp is a STALE refusal that says to run maintain build, and the build repairs it', () => {
  const { d, file } = repo();
  for (const sql of [`PRAGMA user_version = ${INDEX_SCHEMA_VERSION + 1}`, 'PRAGMA application_id = 0']) {
    set(file, sql);
    assert.throws(() => openIndex(file), (e: PlangraphError) => e.code === 'STALE' && /maintain build/.test(e.hint ?? '') && /derived/.test(e.message));
    const r = run(d, ['status']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /maintain build/);
    assert.equal(run(d, ['maintain', 'build']).status, 0);
    assert.equal(pragma(file, 'user_version'), INDEX_SCHEMA_VERSION);
    assert.equal(pragma(file, 'application_id'), INDEX_APPLICATION_ID);
    { using h = openIndex(file); assert.equal(h.stale, null); } // disposed: an open handle locks the file on Windows, and the next build could not replace it
  }
});

test('a foreign SQLite file keeps the existing refusal (it is not an index of this tool)', () => {
  const { file } = repo();
  fs.rmSync(file);
  set(file, 'CREATE TABLE x(a)');
  assert.throws(() => openIndex(file), (e: PlangraphError) => e.code === 'DATA' && /different plangraph/.test(e.message));
});
