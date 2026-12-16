// The history tier's registry, validators, shard reader and index loader at their edges (the happy paths are in history-core.test.ts and history-check.test.ts):
// a registry that disagrees with itself, ids and shard names that fall back, unreadable and oversized shard files, a damaged tier that check and fmt must name or leave alone.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EDGE_TYPES, KINDS, MAX_ROW_BYTES, MAX_SHARD_BYTES, checkRegistry, slugOf } from '../lib/history/kinds.ts';
import type { KindDef } from '../lib/history/kinds.ts';
import { shardText } from '../lib/history/envelope.ts';
import { isTime, validateRow } from '../lib/history/validate.ts';
import { HistoryError, listHistoryFiles, readHistory, shardOfRow, streamShard, writeHistoryRows } from '../lib/history/shards.ts';
import { checkHistory, fmtHistory } from '../lib/history/check.ts';
import { HistoryLoadError, loadHistoryShard } from '../lib/history/tables.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const dirs: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hreg-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const person = (n: number): R => draft('person', { id: `person:p${n}`, display_name: `P ${n}` });
const kind = (name: string): KindDef => KINDS.get(name) as KindDef;
const write = (file: string, text: string | Buffer): string => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const collect = (file: string): Array<[string, number]> => { const got: Array<[string, number]> = []; streamShard(file, (l, n) => got.push([l, n])); return got; };

// ---------- the registry ----------
test('checkRegistry accepts the real registry and names each way a kind can disagree with itself', () => {
  assert.doesNotThrow(() => checkRegistry([...KINDS.values()]));
  const base = kind('sprint');
  const bad = (over: Partial<KindDef>): KindDef => ({ ...base, ...over });
  assert.throws(() => checkRegistry([bad({ name: 'Bad-Name' })]), /bad kind name Bad-Name/);
  assert.throws(() => checkRegistry([bad({ fields: [...base.fields, { name: 'name', ty: 'string' }] })]), /sprint: duplicate field/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 'seen', ty: 'string' }], columns: [], indexes: [] })]), /sprint: field seen collides with the envelope/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 'kind', ty: 'string' }], columns: [], indexes: [] })]), /field kind collides with the envelope/);
  assert.throws(() => checkRegistry([bad({ columns: [{ name: 'nothing', sql: 'TEXT' }], indexes: [] })]), /column nothing is not a scalar field/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 'bag', ty: 'map' }], columns: [{ name: 'bag', sql: 'TEXT' }], indexes: [] })]), /column bag is not a scalar field/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 'items', ty: { list: 'string' } }], columns: [{ name: 'items', sql: 'TEXT' }], indexes: [] })]), /column items is not a scalar field/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 'n', ty: 'integer' }], columns: [{ name: 'n', sql: 'TEXT' }], indexes: [] })]), /column n has the wrong SQL type/);
  assert.throws(() => checkRegistry([bad({ fields: [{ name: 't', ty: 'string' }], columns: [{ name: 't', sql: 'INTEGER' }], indexes: [] })]), /column t has the wrong SQL type/);
  assert.throws(() => checkRegistry([bad({ indexes: [['name', 'missing']] })]), /index column missing is not a column/);
  assert.doesNotThrow(() => checkRegistry([bad({ indexes: [['gone', 'seen', 'name']] })]), 'the envelope columns gone and seen may be indexed');
  assert.doesNotThrow(() => checkRegistry([bad({ fields: [{ name: 'on', ty: 'boolean' }, { name: 'state', ty: { enum: ['a', 'b'] } }], columns: [{ name: 'on', sql: 'INTEGER' }, { name: 'state', sql: 'TEXT' }], indexes: [] })]));
});

test('the edge kind takes its types from the one list that the queries also read', () => {
  const ty = kind('edge').fields.find((f) => f.name === 'type')?.ty;
  assert.deepEqual(ty, { enum: [...EDGE_TYPES] });
});

test('a ticket shard comes from the key after the first colon: tracker and project fall back to none, a number-less key has number 0', () => {
  const shard = (id: string): string => kind('work_item').shard({ id });
  assert.equal(shard('jira:ST-1500'), `${slugOf('ST')}/1`);
  assert.equal(shard('jira:ST#42'), `${slugOf('ST')}/0`, 'a # separates like a dash');
  assert.equal(shard('jira:123'), 'none/0', 'a bare number has no project');
  assert.equal(shard('jira:'), 'none/0', 'an empty key has none');
  assert.equal(shard('jira:ST'), `${slugOf('ST')}/0`, 'a key without a number is its own project');
  assert.equal(kind('work_item_detail').shard({ id: 'jira:ST-251' }), `${slugOf('ST')}/1`);
  assert.equal(kind('work_item_detail').shard({}), 'none/0', 'a row without an id still gets a safe shard');
});

test('shard functions that fall back: a pipeline without a project, a release by project, a package by ecosystem, resources by account', () => {
  assert.match(kind('pipeline').shard({ id: 'ado:1' }), /^none\/[0-9a-f]$/);
  assert.match(kind('pipeline').shard({ id: 'ado:1', project: 'Proj One' }), new RegExp(`^${slugOf('Proj One')}/[0-9a-f]$`));
  assert.equal(kind('release').shard({ project: 'ST' }), slugOf('ST'));
  assert.equal(kind('package').shard({ ecosystem: 'nuget' }), 'nuget');
  assert.equal(kind('resource').shard({ account: 'sub1' }), 'sub1');
  assert.equal(kind('source_run').shard({ source: 'jira', started: '2026-11-04T00:00:00Z' }), 'jira/2026');
});

test('id rules: every rule that reads the id says what the id must be; a row without a string id never passes', () => {
  assert.match(kind('board').checkId({ id: 'jira' }) as string, /id must be "<system>:<native id>" for a board/);
  assert.equal(kind('board').checkId({ id: 'jira:12' }), null);
  assert.match(kind('board').checkId({}) as string, /for a board/, 'no id is not an id');
  assert.match(kind('board').checkId({ id: 12 }) as string, /for a board/);
  assert.match(kind('person').checkId({ id: 'person:A' }) as string, /person:<slug>/);
  assert.equal(kind('person').checkId({ id: 'person:a.b-c_d' }), null);
  assert.equal(kind('decision').checkId({ id: 'anything' }), null);
  assert.equal(kind('open_item').checkId({}), null);
  assert.match(kind('repo').checkId({ id: 'host/', host: 'host' }) as string, /start with the host field/);
  assert.match(kind('repo').checkId({ id: 'other/x', host: 'host' }) as string, /start with the host field/);
  assert.equal(kind('repo').checkId({ id: 'host/x', host: 'host' }), null);
  assert.match(kind('resource').checkId({ id: 'azure:a/', provider: 'azure', account: 'a' }) as string, /"<provider>:<account>\/<name>"/);
  assert.match(kind('resource').checkId({ id: 'azure:b/x', provider: 'azure', account: 'a' }) as string, /"<provider>:<account>\/<name>"/);
  assert.equal(kind('resource').checkId({ id: 'azure:a/x', provider: 'azure', account: 'a' }), null);
  assert.match(kind('account').checkId({ id: 'azure:', provider: 'azure' }) as string, /start with the provider field/);
  assert.match(kind('account').checkId({ id: 'gcp:x', provider: 'azure' }) as string, /start with the provider field/);
  assert.equal(kind('account').checkId({ id: 'azure:x', provider: 'azure' }), null);
  assert.match(kind('pull_request').checkId({ id: 'a.b/c#1x', repo: 'a.b/c' }) as string, /"<repo>#<number>"/);
  assert.equal(kind('pull_request').checkId({ id: 'a.b/c#12', repo: 'a.b/c' }), null);
  assert.match(kind('pull_request').checkId({ id: 'aXb/c#12', repo: 'a.b/c' }) as string, /"<repo>#<number>"/, 'a dot in the repo is a dot, not a wildcard');
});

// ---------- the time check ----------
test('isTime refuses a minute or second of 60 even though the clock would roll over into a real instant', () => {
  assert.equal(isTime('2026-11-04T10:59:59Z'), true);
  assert.equal(isTime('2026-11-04T10:60:00Z'), false);
  assert.equal(isTime('2026-11-04T10:00:60Z'), false);
  assert.equal(isTime('2026-11-04T25:00:00Z'), false);
});

test('a field that may be a date or a time refuses what is neither, and a value that is not text', () => {
  const row = (last_active: unknown): R => draft('resource', { metrics: { last_active } });
  assert.equal(validateRow('resource', row('2026-12-14'), { draft: true }), null);
  assert.match(validateRow('resource', row(20261214), { draft: true }) as string, /"metrics.last_active" must be an ISO 8601 UTC time or a date/);
  assert.match(validateRow('resource', row('2026-02-30'), { draft: true }) as string, /must be an ISO 8601 UTC time or a date/);
  assert.match(validateRow('resource', row('2026-13-01'), { draft: true }) as string, /must be an ISO 8601 UTC time or a date/);
});

// ---------- the canonical text of a shard ----------
test('shardText keeps the order of two rows that have the same id and sorts the rest', () => {
  assert.equal(shardText([{ id: 'b', n: 1 }, { id: 'a', n: 1 }, { id: 'a', n: 2 }]), '{"id":"a","n":1}\n{"id":"a","n":2}\n{"id":"b","n":1}\n');
});

// ---------- shard names ----------
test('shardOfRow refuses a row whose shard would not be a safe file name', () => {
  assert.throws(() => shardOfRow('pull_request', { id: 'repo#abc' }), (e: Error) => e instanceof HistoryError && e.code === 'BAD_SHARD' && /not a safe file name/.test(e.message));
  assert.equal(shardOfRow('pull_request', { id: 'repo#7' }), 'history/pull_request/repo/0.jsonl');
  assert.throws(() => shardOfRow('nope', {}), (e: Error) => e instanceof HistoryError && e.code === 'BAD_KIND');
});

// ---------- streaming a shard ----------
test('streamShard numbers lines from 1 across blank lines, drops a BOM and every CR, and reads a last line without its newline', () => {
  const d = tmp();
  assert.deepEqual(collect(write(path.join(d, 'a.jsonl'), '﻿one\r\n\r\ntwo\nthree')), [['one', 1], ['two', 3], ['three', 4]]);
  assert.deepEqual(collect(write(path.join(d, 'b.jsonl'), 'x\n\r')), [['x', 1]], 'a last piece that is only a CR is no line');
  assert.deepEqual(collect(write(path.join(d, 'c.jsonl'), '')), []);
});

test('streamShard reads a multi-byte character that is split by a read boundary as one character', () => {
  const d = tmp(), chunk = 1 << 20, line = `${'a'.repeat(chunk - 1)}é`; // é is two bytes: the first read ends in the middle of it
  const got = collect(write(path.join(d, 'a.jsonl'), `${line}\nnext\n`));
  assert.deepEqual(got.map(([l, n]) => [l.length, n]), [[chunk, 1], [4, 2]]);
  assert.equal(got[0]?.[0].endsWith('é'), true);
});

test('streamShard refuses a row longer than the row cap, with a newline or without one', () => {
  const d = tmp(), long = 'x'.repeat(MAX_ROW_BYTES + 1);
  assert.throws(() => collect(write(path.join(d, 'a.jsonl'), `ok\n${long}\n`)), (e: Error) => e instanceof HistoryError && e.code === 'OVERSIZE' && /^line 2: a row is longer than/.test(e.message));
  assert.throws(() => collect(write(path.join(d, 'b.jsonl'), `ok\n${long}`)), (e: Error) => e instanceof HistoryError && e.code === 'OVERSIZE' && /^line 2: a row is longer than/.test(e.message));
  assert.deepEqual(collect(write(path.join(d, 'c.jsonl'), `${'y'.repeat(MAX_ROW_BYTES)}\n`)).map(([l]) => l.length), [MAX_ROW_BYTES], 'a row of exactly the cap is read');
});

test('streamShard refuses a path that is not a regular file', () => {
  const d = tmp(), dir = path.join(d, 'dir.jsonl');
  fs.mkdirSync(dir);
  assert.throws(() => collect(dir), (e: Error) => ['NOT_A_FILE', 'EISDIR', 'EPERM', 'EACCES'].includes((e as { code?: string }).code ?? ''), 'a directory is not read as a shard');
  assert.throws(() => collect(path.join(d, 'missing.jsonl')), (e: Error) => (e as { code?: string }).code === 'ENOENT');
});

// ---------- listing and reading ----------
test('listHistoryFiles ignores files that are not shards and a directory that is not a kind, and sorts nested shards by path', () => {
  const d = tmp();
  write(path.join(d, 'history/person/all.jsonl'), '');
  write(path.join(d, 'history/work_item/a~1/0.jsonl'), '');
  write(path.join(d, 'history/work_item/a~1/notes.txt'), 'x');
  write(path.join(d, 'history/bogus/all.jsonl'), '');
  write(path.join(d, 'history/readme.jsonl'), '');
  assert.deepEqual(listHistoryFiles(d).map((f) => [f.kind, f.shard]), [['person', 'all'], ['work_item', 'a~1/0']]);
  assert.deepEqual(listHistoryFiles({ dir: d }, 'work_item').map((f) => f.rel), ['history/work_item/a~1/0.jsonl']);
  assert.deepEqual(listHistoryFiles(path.join(d, 'nowhere')), []);
  assert.throws(() => listHistoryFiles(d, 'bogus'), (e: Error) => e instanceof HistoryError && e.code === 'BAD_KIND');
});

test('listHistoryFiles sorts by path, not by the order the directories were walked in', () => {
  const d = tmp();
  write(path.join(d, 'history/person/a/z.jsonl'), ''); // the directory a is walked before the file a.jsonl, but its files sort after it
  write(path.join(d, 'history/person/a.jsonl'), '');
  assert.deepEqual(listHistoryFiles(d).map((f) => f.shard), ['a', 'a/z']);
});

test('readHistory returns one list of a kind sorted by id even when the same id is in two shards', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1), person(2)], { seen: SEEN });
  const text = fs.readFileSync(path.join(d, 'history/person/all.jsonl'), 'utf8');
  write(path.join(d, 'history/person/copy.jsonl'), text);
  assert.deepEqual(readHistory(d, 'person').map((r) => r.id), ['person:p1', 'person:p1', 'person:p2', 'person:p2']);
});

test('a shard file that is already over the size cap stops a write into it, and nothing is changed', () => {
  const d = tmp(), file = path.join(d, 'history/person/all.jsonl');
  write(file, Buffer.alloc(MAX_SHARD_BYTES + 1, 0x78));
  assert.throws(() => writeHistoryRows(d, 'person', [person(1)], { seen: SEEN }), (e: Error) => e instanceof HistoryError && e.code === 'OVERSIZE' && /already larger than/.test(e.message));
  assert.equal(fs.statSync(file).size, MAX_SHARD_BYTES + 1);
});

// ---------- check and fmt on a damaged tier ----------
test('checkHistory sorts what it finds by path, then line, then code, and names a shard whose file name is not a shard name', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1), person(2)], { seen: SEEN });
  const ls = fs.readFileSync(path.join(d, 'history/person/all.jsonl'), 'utf8').trimEnd().split('\n');
  // line 1: valid JSON, wrong hash and not canonical bytes (two codes on one line; each code is named once per file); line 2: blank; lines 3 and 4: a row that repeats an id
  write(path.join(d, 'history/person/all.jsonl'), `${(ls[0] as string).replace('P 1', 'P 9').replace('{"active"', '{ "active"')}\n\n${ls[1] as string}\n${ls[1] as string}\n`);
  write(path.join(d, 'history/person/Bad Name.jsonl'), `${ls[0] as string}\n`);
  write(path.join(d, 'history/person/notes.txt'), 'x'); // a misplaced file is found while the directories are walked, before any shard is read
  write(path.join(d, 'history/person/other.jsonl'), `${(ls[0] as string).replace('P 1', 'P 8').replace('{"active"', '{ "active"')}\n`); // three codes on one line: BAD_HASH, WRONG_SHARD, NOT_CANONICAL
  const got = checkHistory(d).map((v) => `${v.path.slice('history/person/'.length)}:${v.line}:${v.code}`);
  assert.deepEqual(got.filter((g) => g.startsWith('all')), ['all.jsonl:1:BAD_HASH', 'all.jsonl:1:NOT_CANONICAL', 'all.jsonl:4:DUPLICATE_ID']);
  assert.ok(got.includes('Bad Name.jsonl:0:WRONG_SHARD'), got.join(' '));
  assert.deepEqual(got, ['Bad Name.jsonl:0:WRONG_SHARD', 'Bad Name.jsonl:1:WRONG_SHARD', 'all.jsonl:1:BAD_HASH', 'all.jsonl:1:NOT_CANONICAL', 'all.jsonl:4:DUPLICATE_ID', 'notes.txt:0:WRONG_KIND', 'other.jsonl:1:BAD_HASH', 'other.jsonl:1:NOT_CANONICAL', 'other.jsonl:1:WRONG_SHARD'], 'sorted by path, line and code');
});

test('checkHistory reports a last line that has no newline, and a symbolic link inside or in place of a kind directory', (t) => {
  const d = tmp(), file = path.join(d, 'history/person/all.jsonl');
  writeHistoryRows(d, 'person', [person(1)], { seen: SEEN });
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trimEnd());
  assert.deepEqual(checkHistory(d).map((v) => `${v.code}:${v.line}`), ['NOT_CANONICAL:1']);
  fs.writeFileSync(file, '');
  assert.deepEqual(checkHistory(d), [], 'an empty shard is clean');
  const target = path.join(d, 'elsewhere'); fs.mkdirSync(target);
  // a directory link (a junction on Windows, which needs no privilege) inside a kind directory, and one in place of a kind directory
  try { fs.symlinkSync(target, path.join(d, 'history/person/sub'), 'junction'); fs.symlinkSync(target, path.join(d, 'history/work_item'), 'junction'); } catch { t.skip('this system does not let this user make symbolic links'); return; }
  assert.deepEqual(checkHistory(d).map((v) => `${v.code}:${v.path}`), ['SYMLINK:history/person/sub', 'SYMLINK:history/work_item']);
});

test('fmtHistory leaves a shard with a row over the row cap and a shard over the size cap alone', () => {
  const d = tmp(), small = path.join(d, 'history/person/all.jsonl');
  writeHistoryRows(d, 'person', [person(2), person(1)], { seen: SEEN });
  const sorted = fs.readFileSync(small, 'utf8'), [a, b] = sorted.trimEnd().split('\n') as [string, string];
  write(small, `${b}\n${a}\n`);
  const big = write(path.join(d, 'history/person/big.jsonl'), `${'x'.repeat(MAX_ROW_BYTES + 1)}\n`);
  const huge = write(path.join(d, 'history/person/huge.jsonl'), Buffer.alloc(MAX_SHARD_BYTES + 1, 0x0a));
  const bigText = fs.readFileSync(big, 'utf8');
  assert.deepEqual(fmtHistory(d), ['history/person/all.jsonl']);
  assert.equal(fs.readFileSync(small, 'utf8'), sorted);
  assert.equal(fs.readFileSync(big, 'utf8'), bigText, 'a row that cannot be read is not rewritten');
  assert.equal(fs.statSync(huge).size, MAX_SHARD_BYTES + 1, 'a shard over the cap is left to check');
});

// ---------- the index loader ----------
test('loadHistoryShard refuses a kind it has no table for and a file that is not under the kind\'s directory', () => {
  const d = tmp();
  const file = write(path.join(d, 'history/person/all.jsonl'), '');
  const insert = (): void => { throw new Error('must not insert'); };
  assert.throws(() => loadHistoryShard('nope', 'history/nope/all.jsonl', file, insert), (e: Error) => e instanceof HistoryLoadError && e.message === 'history/nope/all.jsonl: not a shard of the kind nope');
  assert.throws(() => loadHistoryShard('person', 'history/repo/all.jsonl', file, insert), (e: Error) => e instanceof HistoryLoadError && /not a shard of the kind person/.test(e.message));
  assert.throws(() => loadHistoryShard('person', 'elsewhere/all.jsonl', file, insert), HistoryLoadError);
  assert.equal(loadHistoryShard('person', 'history/person/all.jsonl', file, insert), 0, 'an empty shard has no rows');
});
