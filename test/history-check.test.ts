// Format 4 and the history tier in the store commands: the refusal of older data, the format.json marker, plangraph check, maintain fmt, maintain compact and setup reset.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkFormat, FormatError, FORMAT_VERSION, readFormat, writeFormat } from '../lib/store.ts';
import { checkHistory, fmtHistory } from '../lib/history/check.ts';
import { TOOL_VERSION } from '../lib/version.ts';
import { storeProblems } from '../lib/store2/check.ts';
import { contentHash } from '../lib/history/envelope.ts';
import { MAX_SHARD_BYTES } from '../lib/history/kinds.ts';
import { listHistoryFiles, writeHistoryRows } from '../lib/history/shards.ts';
import { fixture, git, made, run, tmp as repoTmp } from './helpers/cli-fixture.ts';
import { SEEN, commit, workItem } from './helpers/history-gen.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hcheck-'));
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const person = (n: number): Record<string, unknown> => ({ v: 1, kind: 'person', id: `person:p${n}`, src: { system: 'plangraph' }, display_name: `P ${n}`, aliases: [] });
const PERSON = 'history/person/all.jsonl';
const lines = (d: string, rel: string): string[] => fs.readFileSync(path.join(d, rel), 'utf8').trimEnd().split('\n');
const put = (d: string, rel: string, ls: string[]): void => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), `${ls.join('\n')}\n`); };
/** An initialised graph over an empty plan: plangraph check is clean, so its exit code says what the history tier adds. */
async function emptyGraph(): Promise<string> {
  const d = repoTmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'x');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  return d;
}
const codes = (d: string): string[] => checkHistory(d).map((v) => `${v.code}:${v.path}:${v.line}`);

test('format 6: the tool writes format 6; formats 3 to 5 are told to migrate (kept), format 1 and 2 are refused with the rebuild instruction', () => {
  assert.equal(FORMAT_VERSION, 6);
  for (const v of [1, 2, 3, 4, 5]) {
    const d = tmp(); fs.writeFileSync(path.join(d, 'format.json'), `{"format_version":${v},"min_reader":${v},"storage":"entity"}\n`);
    for (const mode of ['write', 'read'] as const) {
      const remedy = v >= 3 ? 'run plangraph maintain migrate (it keeps every file)' : 'rebuild it from its sources with plangraph setup takeover';
      assert.throws(() => checkFormat(d, undefined, { mode }), (e: Error) => e instanceof FormatError && e.code === 'TOO_OLD' && e.message.includes(remedy) && e.message.includes(`data format ${v} is older than the format 6`), `${v} ${mode}`);
    }
  }
  const none = tmp();
  assert.equal(checkFormat(none).status, 'ok', 'a directory without format.json is a new one');
  fs.writeFileSync(path.join(none, 'format.json'), '{"format_version":6,"min_reader":6}\n');
  assert.equal(checkFormat(none).status, 'ok');
});

test('format.json of a new graph is stamped 6 and holds the history marker and the writer; the marker survives a rewrite and unknown fields', () => {
  const d = tmp();
  writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  assert.equal(fs.readFileSync(path.join(d, 'format.json'), 'utf8'), `{"format_version":6,"min_reader":6,"storage":"entity","history":1,"written_by":"${TOOL_VERSION}"}\n`);
  assert.equal(readFormat(d).history, 1);
  fs.writeFileSync(path.join(d, 'format.json'), '{"format_version":6,"min_reader":6,"note":"x","written_by":"0.0.1"}\n');
  writeFormat(d, { format_version: 6, min_reader: 6, storage: 'entity' });
  assert.equal(fs.readFileSync(path.join(d, 'format.json'), 'utf8'), `{"format_version":6,"min_reader":6,"storage":"entity","history":1,"written_by":"${TOOL_VERSION}","note":"x"}\n`, 'the writer is the tool that wrote the file last');
  writeFormat(d, { format_version: 3, min_reader: 3 });
  assert.equal(readFormat(d).history, 1, 'a rewrite never drops a field it did not set (the marker stays)');
});

test('a format 2 graph is refused by a command, with the data error and the rebuild line; a format 3 graph is migrated by maintain migrate and the command then runs', async () => {
  const d = await fixture(), f = path.join(d, '.plangraph', 'format.json');
  fs.writeFileSync(f, '{"format_version":2,"min_reader":2,"storage":"entity"}\n');
  const r = await run(d, ['status']);
  assert.notEqual(r.code, 0);
  assert.match(out(r), /data format 2 is older than the format 6 this plangraph reads/);
  assert.match(out(r), /rebuild it from its sources with plangraph setup takeover/);
  assert.match(out(r), /\.plangraph/);
  fs.writeFileSync(f, '{"format_version":3,"min_reader":3,"storage":"entity"}\n');
  const refused = await run(d, ['status']);
  assert.notEqual(refused.code, 0);
  assert.match(out(refused), /never run automatically: run plangraph maintain migrate --dry-run/);
  const bk = path.join(d, '..', `restore-${path.basename(d)}`);
  assert.equal((await run(d, ['maintain', 'migrate', '--backup', bk])).code, 0);
  fs.rmSync(bk, { recursive: true, force: true });
  const ok = await run(d, ['status']);
  assert.equal(ok.code, 0, out(ok));
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).format_version, 6);
});

test('a new graph made by setup init is format 6 with the marker, and plangraph check is clean with an empty history', async () => {
  const d = await emptyGraph();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, '.plangraph', 'format.json'), 'utf8')), { format_version: 6, min_reader: 6, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  const r = await run(d, ['check']);
  assert.equal(r.code, 0, out(r));
});

test('checkHistory: a clean tier has no problem, and every problem has a code, a path and a line', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1), person(2)], { seen: SEEN });
  writeHistoryRows(d, 'work_item', [workItem('ST', 1), workItem('ST', 2)], { seen: SEEN });
  assert.deepEqual(checkHistory(d), []);
  assert.deepEqual(storeProblems(d).filter((p) => p.path.startsWith('history/')), []);
});

test('checkHistory: BAD_LINE, WRONG_KIND, BAD_SCHEMA, UNSORTED_SHARD, BAD_HASH, DUPLICATE_ID, WRONG_SHARD, NOT_CANONICAL, CONFLICT_MARKERS, OVERSIZE', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1), person(2)], { seen: SEEN });
  const [a, b] = lines(d, PERSON) as [string, string];
  const orig = [a, b];
  put(d, PERSON, [a, '{"not json']); assert.deepEqual(codes(d), [`BAD_LINE:${PERSON}:2`]);
  put(d, PERSON, [a, '[1,2]']); assert.deepEqual(codes(d), [`BAD_LINE:${PERSON}:2`]);
  put(d, PERSON, [a, b.replace('"kind":"person"', '"kind":"repo"')]); assert.deepEqual(codes(d), [`WRONG_KIND:${PERSON}:2`]);
  put(d, PERSON, [a, b.replace('"display_name":"P 2"', '"display_name":""')]); assert.deepEqual(codes(d), [`BAD_SCHEMA:${PERSON}:2`]);
  put(d, PERSON, [b, a]); assert.deepEqual(codes(d), [`UNSORTED_SHARD:${PERSON}:2`]);
  put(d, PERSON, [a, b.replace('P 2', 'P 3')]); assert.deepEqual(codes(d), [`BAD_HASH:${PERSON}:2`]);
  put(d, PERSON, [a, a]); assert.deepEqual(codes(d), [`DUPLICATE_ID:${PERSON}:2`]);
  put(d, PERSON, [a, '<<<<<<< HEAD', b, '>>>>>>> x']); assert.ok(codes(d).includes(`CONFLICT_MARKERS:${PERSON}:2`));
  put(d, PERSON, orig); assert.deepEqual(codes(d), []);
  fs.writeFileSync(path.join(d, PERSON), `${a.replace('{"aliases"', '{ "aliases"')}\n${b}\n`); // valid JSON, not the canonical bytes
  assert.deepEqual(codes(d), [`NOT_CANONICAL:${PERSON}:1`]);
  // a row in the wrong shard: a person row in a file named for another shard
  fs.rmSync(path.join(d, 'history/person'), { recursive: true });
  put(d, 'history/person/other.jsonl', orig); assert.deepEqual(codes(d), ['WRONG_SHARD:history/person/other.jsonl:1', 'WRONG_SHARD:history/person/other.jsonl:2'].slice(0, 1));
  fs.rmSync(path.join(d, 'history/person'), { recursive: true });
  fs.mkdirSync(path.join(d, 'history/person'), { recursive: true });
  fs.writeFileSync(path.join(d, PERSON), 'x'.repeat(MAX_SHARD_BYTES + 1));
  assert.deepEqual(codes(d), [`OVERSIZE:${PERSON}:0`]);
});

test('checkHistory: misplaced files and unknown kind directories are WRONG_KIND; a BOM and CRLF are NOT_CANONICAL, not a crash', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1)], { seen: SEEN });
  fs.writeFileSync(path.join(d, 'history/readme.txt'), 'x');
  fs.mkdirSync(path.join(d, 'history/bogus')); fs.writeFileSync(path.join(d, 'history/bogus/a.jsonl'), '{}\n');
  fs.writeFileSync(path.join(d, 'history/person/notes.txt'), 'x');
  assert.deepEqual(codes(d), ['WRONG_KIND:history/bogus:0', 'WRONG_KIND:history/person/notes.txt:0', 'WRONG_KIND:history/readme.txt:0']);
  fs.rmSync(path.join(d, 'history/readme.txt')); fs.rmSync(path.join(d, 'history/bogus'), { recursive: true }); fs.rmSync(path.join(d, 'history/person/notes.txt'));
  fs.writeFileSync(path.join(d, PERSON), `\uFEFF${lines(d, PERSON).join('\r\n')}\r\n`);
  assert.deepEqual(codes(d), [`NOT_CANONICAL:${PERSON}:1`]);
});

test('check output lines: the problem codes of the history tier fail check (errors) except NOT_CANONICAL (warning)', async () => {
  const d = await emptyGraph(), g = path.join(d, '.plangraph');
  writeHistoryRows(g, 'person', [person(1), person(2)], { seen: SEEN });
  assert.equal((await run(d, ['check'])).code, 4, 'the index is stale until it is built: the shards are part of its fingerprint');
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.equal((await run(d, ['check'])).code, 0);
  const [a, b] = lines(g, PERSON) as [string, string];
  put(g, PERSON, [b, a]);
  await run(d, ['maintain', 'build']); // the row order is not a build error: the index loads, check says what is wrong
  let r = await run(d, ['check']);
  assert.notEqual(r.code, 0);
  assert.match(out(r), /error: UNSORTED_SHARD history\/person\/all\.jsonl:2: rows must be sorted by id: run plangraph maintain fmt/);
  const fmt = await run(d, ['maintain', 'fmt']);
  assert.equal(fmt.code, 0, out(fmt));
  assert.match(out(fmt), /rewrote .*history[\\/]person[\\/]all\.jsonl/);
  assert.deepEqual(lines(g, PERSON), [a, b]);
  await run(d, ['maintain', 'build']);
  assert.equal((await run(d, ['check'])).code, 0);
  fs.writeFileSync(path.join(g, PERSON), `${a.replace('{"aliases"', '{ "aliases"')}\n${b}\n`);
  await run(d, ['maintain', 'build']);
  r = await run(d, ['check']);
  assert.equal(r.code, 0, 'NOT_CANONICAL is a warning');
  assert.match(out(r), /warning: NOT_CANONICAL/);
});

test('maintain fmt rewrites shards canonically (sorted, canonical lines, LF) and leaves a damaged shard and the hashes alone', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [person(1), person(2), person(3)], { seen: SEEN });
  const ls = lines(d, PERSON);
  fs.writeFileSync(path.join(d, PERSON), `\uFEFF${[ls[2], ls[0].replace('{"aliases"', '{ "aliases"'), ls[1]].join('\r\n')}\r\n`);
  assert.deepEqual(fmtHistory(d), [PERSON]);
  assert.deepEqual(lines(d, PERSON), ls);
  assert.deepEqual(fmtHistory(d), [], 'a second run rewrites nothing');
  assert.deepEqual(checkHistory(d), []);
  const damaged = [ls[1], '{"broken', ls[0]].join('\n') + '\n';
  fs.writeFileSync(path.join(d, PERSON), damaged);
  assert.deepEqual(fmtHistory(d), []);
  assert.equal(fs.readFileSync(path.join(d, PERSON), 'utf8'), damaged, 'a shard with a bad line is left alone');
  const dup = [ls[0], ls[0]].join('\n') + '\n';
  fs.writeFileSync(path.join(d, PERSON), dup);
  assert.deepEqual(fmtHistory(d), []);
  const row = JSON.parse(ls[0] as string) as Record<string, unknown>, h = row.h;
  fs.writeFileSync(path.join(d, PERSON), `${(ls[0] as string).replace('P 1', 'P 9')}\n`);
  fmtHistory(d);
  assert.equal((JSON.parse(lines(d, PERSON)[0] as string) as Record<string, unknown>).h, h, 'fmt never recomputes a hash: a hand edit stays visible to check');
  assert.deepEqual(codes(d), [`BAD_HASH:${PERSON}:1`]);
  assert.equal(contentHash({ ...row, display_name: 'P 9' }) === h, false);
});

test('maintain compact leaves history/ byte for byte (it merges events and runs only)', async () => {
  const d = await fixture(), g = path.join(d, '.plangraph');
  writeHistoryRows(g, 'work_item', [workItem('ST', 1), workItem('SE', 2)], { seen: SEEN });
  writeHistoryRows(g, 'commit_ref', [commit(1, 1), commit(1, 2)], { seen: SEEN });
  const snap = (): string => JSON.stringify(listHistoryFiles(g).map((f) => [f.rel, fs.readFileSync(path.join(g, f.rel), 'utf8')]));
  const before = snap();
  const r = await run(d, ['maintain', 'compact', '--ci']);
  assert.equal(r.code, 0, out(r));
  assert.equal(snap(), before);
  assert.equal(listHistoryFiles(g).length, (JSON.parse(before) as unknown[]).length, 'no history file was added or removed');
  assert.ok(listHistoryFiles(g).length >= 3);
  assert.doesNotMatch(out(await run(d, ['check'])), /history[\\/]/, 'check names no history file');
});

test('setup reset removes history/ with the rest of the graph and keeps format.json', async () => {
  const d = await fixture(), g = path.join(d, '.plangraph');
  writeHistoryRows(g, 'person', [person(1)], { seen: SEEN });
  assert.ok(fs.existsSync(path.join(g, 'history')));
  const r = await run(d, ['setup', 'reset', '--yes']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /removed \.plangraph[\\/]history/);
  assert.equal(fs.existsSync(path.join(g, 'history')), false);
  assert.ok(fs.existsSync(path.join(g, 'format.json')));
});
