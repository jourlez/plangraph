// The history tier core: the kind registry, the envelope and content hash, the per-kind validators, and the shard writer (merge, gone, size, order, atomicity).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KINDS, KIND_NAMES, MAX_ROW_BYTES, MAX_SHARD_BYTES, HISTORY_VERSION, HistoryError, canonicalRow, contentHash, listHistoryFiles, readHistory, shardOfRow, validateRow, writeHistoryRows } from '../lib/history/index.ts';
import type { HistoryCtx, HistoryFile, Row, WriteOpts, WriteResult } from '../lib/history/index.ts';
import { slugOf } from '../lib/history/kinds.ts';
import { shardText } from '../lib/history/envelope.ts';
import { isTime } from '../lib/history/validate.ts';
import { isShardName } from '../lib/history/shards.ts';
import { SAMPLES, SEEN, commit, workItem, workItemDetail, repoId } from './helpers/history-gen.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-history-'));
const read = (d: string, rel: string): string => fs.readFileSync(path.join(d, rel), 'utf8');
const walk = (d: string, base = d): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name)).split(path.sep).join('/')])).sort();

test('the registry has 31 kinds: the 18 of schema v1.1 and the 13 added to it', () => {
  assert.equal(KIND_NAMES.length, 31);
  assert.deepEqual([...KIND_NAMES].slice(0, 18), ['work_item', 'work_item_detail', 'sprint', 'board', 'release', 'person', 'repo', 'commit_ref', 'pull_request', 'pipeline', 'package', 'resource', 'account', 'doc', 'decision', 'edge', 'open_item', 'source_run']);
  assert.deepEqual([...KIND_NAMES].slice(18), ['directory', 'app_registration', 'user_flow', 'access_policy', 'project', 'workflow', 'field', 'api_operation', 'symbol', 'data_object', 'deployment', 'pipeline_run', 'setting']);
  for (const k of KIND_NAMES) assert.equal(KINDS.get(k)?.name, k);
});

test('a valid sample of every kind passes as a draft, and its shard is a safe name inside history/<kind>/', () => {
  for (const k of KIND_NAMES) {
    const row = SAMPLES[k] as Record<string, unknown>;
    assert.equal(validateRow(k, row, { draft: true }), null, k);
    const rel = shardOfRow(k, row);
    assert.match(rel, new RegExp(`^history/${k}/[a-z0-9][a-z0-9._~/-]*\\.jsonl$`), k);
    assert.ok(isShardName(rel.slice(`history/${k}/`.length, -'.jsonl'.length)), rel);
  }
});

test('slugOf: plain lower-case names stay, everything else becomes slug~hash so two spellings never share a file', () => {
  assert.equal(slugOf('st'), 'st');
  assert.equal(slugOf('ST'), `st~${slugOf('ST').split('~')[1]}`);
  assert.notEqual(slugOf('ST'), slugOf('St'));
  assert.match(slugOf('azure-devops/acme/p/r'), /^azure-devops_acme_p_r~[0-9a-f]{8}$/);
  assert.match(slugOf('con'), /^con~[0-9a-f]{8}$/, 'a Windows device name is never a file name');
  assert.match(slugOf('..'), /^x~[0-9a-f]{8}$/);
  assert.ok(slugOf('a'.repeat(200)).length < 60);
});

test('shard functions: tickets by project and thousand, details by project and 250, commits by repo and year, edges by type', () => {
  assert.equal(shardOfRow('work_item', workItem('ST', 5469)), `history/work_item/${slugOf('ST')}/5.jsonl`);
  assert.equal(shardOfRow('work_item_detail', SAMPLES.work_item_detail as Record<string, unknown>), `history/work_item_detail/${slugOf('ST')}/109.jsonl`);
  assert.match(shardOfRow('commit_ref', commit(1, 1)), /^history\/commit_ref\/[^/]+\/2020-01-[0-7]\.jsonl$/);
  assert.equal(shardOfRow('edge', SAMPLES.edge as Record<string, unknown>), `history/edge/${(SAMPLES.edge as { type: string }).type}/${shardOfRow('edge', SAMPLES.edge as Record<string, unknown>).slice(-8, -6)}.jsonl`);
  assert.equal(shardOfRow('person', SAMPLES.person as Record<string, unknown>), 'history/person/all.jsonl');
});

test('canonical row: keys sorted at every depth, no spaces, no newline; the hash leaves out seen, first_seen and h only', () => {
  assert.equal(canonicalRow({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
  const row = { v: 1, kind: 'person', id: 'person:a', a: 1 };
  assert.equal(contentHash(row), `sha256:${crypto.createHash('sha256').update('{"a":1,"id":"person:a","kind":"person","v":1}').digest('hex')}`);
  const base = contentHash({ ...row, seen: SEEN, first_seen: SEEN, h: 'sha256:x' });
  assert.equal(base, contentHash(row), 'seen, first_seen and h do not count');
  assert.notEqual(contentHash({ ...row, gone: SEEN }), base, 'gone counts');
  assert.notEqual(contentHash({ ...row, a: 2 }), base);
  assert.match(base, /^sha256:[0-9a-f]{64}$/);
});

test('shard text: rows sorted by id, LF, one trailing newline, empty for no rows', () => {
  assert.equal(shardText([]), '');
  assert.equal(shardText([{ id: 'b', n: 1 }, { id: 'a', n: 2 }]), '{"id":"a","n":2}\n{"id":"b","n":1}\n');
});

test('isTime accepts only real ISO 8601 UTC instants with Z', () => {
  for (const ok of ['2026-11-04T15:20:02Z', '2026-11-04T15:20:02.282Z', '2024-02-29T00:00:00.000000001Z']) assert.equal(isTime(ok), true, ok);
  for (const bad of ['2026-11-04', '2026-11-04T15:20:02', '2026-11-04T15:20:02+01:00', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-11-04T24:00:00Z', 5, null, '']) assert.equal(isTime(bad), false, String(bad));
});

const base = (k: string): Record<string, unknown> => structuredClone(SAMPLES[k]) as Record<string, unknown>;
const bad = (k: string, mut: (r: Record<string, unknown>) => void, opts?: { draft?: boolean }): string | null => { const r = base(k); mut(r); return validateRow(k, r, opts ?? { draft: true }); };

test('validators: exact messages', () => {
  assert.equal(validateRow('nope', {}), 'unknown kind "nope"');
  assert.equal(validateRow('person', []), 'a row must be a JSON object');
  assert.equal(bad('person', (r) => { r.v = 2; }), `"v" must be ${HISTORY_VERSION}`);
  assert.equal(bad('person', (r) => { r.kind = 'repo'; }), '"kind" must be "person"');
  assert.equal(bad('person', (r) => { r.id = ''; }), '"id" must be a non-empty string without control characters');
  assert.equal(bad('person', (r) => { delete r.src; }), '"src" is required');
  assert.equal(bad('person', (r) => { r.src = { tenant: 'x' }; }), '"src.system" is required');
  assert.equal(bad('person', (r) => { r.src = 'x'; }), '"src" must be an object');
  assert.equal(bad('person', (r) => { delete r.display_name; }), '"display_name" is required');
  assert.equal(bad('person', (r) => { r.display_name = null; }), '"display_name" is required');
  assert.equal(bad('person', (r) => { r.display_name = ''; }), '"display_name" must not be an empty string (leave it out or use null)');
  assert.equal(bad('person', (r) => { r.team = 5; }), '"team" must be a string');
  assert.equal(bad('person', (r) => { r.active = 'yes'; }), '"active" must be true or false');
  assert.equal(bad('person', (r) => { r.aliases = 'a'; }), '"aliases" must be a list');
  assert.equal(bad('person', (r) => { r.aliases = ['a', 3]; }), '"aliases[1]" must be a string');
  assert.equal(bad('person', (r) => { r.id = 'jane'; }), 'id must be "person:<slug>" (lower-case letters, digits, dot, dash, underscore)');
  assert.equal(bad('person', (r) => { r.extra = 1; }), 'unknown field "extra" (an extension goes under "x" as "<namespace>.<name>")');
  assert.equal(bad('person', (r) => { r.x = { 'acme.flag': 1 }; }), null);
  assert.equal(bad('person', (r) => { r.x = { flag: 1 }; }), '"x.flag" must be named <namespace>.<name>');
  assert.equal(bad('person', (r) => { r.x = []; }), '"x" must be an object');
  assert.equal(bad('person', (r) => { r.gone = 'yesterday'; }), '"gone" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z');
  assert.equal(bad('work_item', (r) => { r.status_category = 'open'; }), '"status_category" must be one of new, indeterminate, done');
  assert.equal(bad('work_item', (r) => { r.created = '2026-11-04'; }), '"created" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z');
  assert.equal(bad('work_item', (r) => { r.assignee = 'jane'; }), '"assignee" must be a person id such as person:jane-doe');
  assert.equal(bad('work_item', (r) => { r.links = [{ type: 'Relates', direction: 'sideways', to: 'jira:X-1' }]; }), '"links[0].direction" must be one of out, in');
  assert.equal(bad('work_item', (r) => { r.counts = { comments: 1 }; }), '"counts.changes" is required');
  assert.equal(bad('work_item', (r) => { (r.counts as Record<string, unknown>).comments = 1.5; }), '"counts.comments" must be a whole number');
  assert.equal(bad('work_item', (r) => { r.custom = []; }), '"custom" must be an object');
  assert.equal(bad('work_item', (r) => { r.key = 'ST-1'; }), 'id must be "<tracker>:<key>" (here "jira:ST-1")');
  assert.equal(bad('work_item', (r) => { r.points = Number.NaN; }), '"points" must be a number');
  assert.equal(bad('work_item_detail', (r) => { r.comments = [{ id: '1', created: '2026-11-04T15:20:02Z' }]; }), '"comments[0].body" is required');
  assert.equal(bad('work_item_detail', (r) => { r.attachments = [{ id: '1', filename: 'a', class: 'audio' }]; }), '"attachments[0].class" must be one of image, video, text, other');
  assert.equal(bad('edge', (r) => { r.type = 'likes'; }), `"type" must be one of ${['relates', 'blocks', 'duplicates', 'parent_of', 'touches', 'implements', 'deployed_as', 'pins', 'owns', 'in_sprint', 'fixed_in', 'decided_by', 'supersedes', 'documents', 'references', 'in', 'attached_to', 'uses', 'mentions', 'declares', 'reads'].join(', ')}`);
  assert.equal(bad('edge', (r) => { r.to = 'x'; }), 'id must be "<type>|<from>|<to>" (here "' + `${(SAMPLES.edge as { type: string }).type}|${(SAMPLES.edge as { from: string }).from}|x` + '")');
  assert.equal(bad('commit_ref', (r) => { r.sha = 'abc'; }), `id must be "<repo>@<sha>" (here "${repoId(1)}@abc")`);
  assert.equal(bad('pull_request', (r) => { r.id = `${repoId(1)}#x`; }), 'id must be "<repo>#<number>"');
  assert.equal(bad('repo', (r) => { r.host = 'github'; }), 'id must be "<host>/<path>" and start with the host field');
  assert.equal(bad('resource', (r) => { r.env = 'staging'; }), '"env" must be one of prod, nonprod, unknown');
  assert.equal(bad('resource', (r) => { r.metrics = { last_active: 'soon' }; }), '"metrics.last_active" must be an ISO 8601 UTC time or a date such as 2026-11-04');
  assert.equal(bad('resource', (r) => { r.metrics = { last_active: '2026-12-14' }; }), null, 'a date is allowed where the schema shows one');
  assert.equal(bad('resource', (r) => { r.kind = 'x'; }), '"kind" must be "resource"', 'the envelope kind is not a field: resource_kind is');
  assert.equal(bad('directory', (r) => { r.directory_kind = 'guest'; }), '"directory_kind" must be one of workforce, customer');
  assert.equal(bad('app_registration', (r) => { r.redirect_uris = [{ uri: 'https://x', host_kind: 'cdn' }]; }), '"redirect_uris[0].host_kind" must be one of front-door, custom-domain, preview, other');
  assert.equal(bad('open_item', (r) => { r.class = 'todo'; }), '"class" must be one of access, unverified, conflict, gap, limit');
});

test('a draft must not carry seen, first_seen or h; a stored row must carry them', () => {
  assert.equal(bad('person', (r) => { r.seen = SEEN; }), '"seen" is set by the writer: leave it out');
  assert.equal(bad('person', (r) => { r.h = 'sha256:' + '0'.repeat(64); }), '"h" is set by the writer: leave it out');
  assert.equal(bad('person', () => {}, { draft: false }), '"seen" is required');
  const stored = { ...base('person'), seen: SEEN, first_seen: SEEN };
  assert.equal(validateRow('person', { ...stored, h: contentHash(stored) }), null);
  assert.equal(validateRow('person', { ...stored, h: 'sha256:zz' }), '"h" must be sha256: followed by 64 hex digits');
  assert.equal(validateRow('person', { ...stored, h: contentHash(stored), first_seen: 'x' }), '"first_seen" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z');
});

test('writeHistoryRows: a new row gets first_seen and seen = the run time, the hash and a sorted canonical file', () => {
  const d = tmp();
  const a = { ...base('person'), id: 'person:b', display_name: 'B' }, b = { ...base('person'), id: 'person:a', display_name: 'A' };
  const r = writeHistoryRows(d, 'person', [a, b], { seen: SEEN });
  assert.deepEqual([r.added, r.changed, r.unchanged, r.gone, r.missing, r.shards], [2, 0, 0, 0, 0, ['history/person/all.jsonl']]);
  const text = read(d, 'history/person/all.jsonl');
  assert.deepEqual(text.trimEnd().split('\n').map((l) => (JSON.parse(l) as { id: string }).id), ['person:a', 'person:b']);
  assert.ok(text.endsWith('}\n') && !text.includes('\r'));
  const rows = readHistory({ dir: d }, 'person');
  for (const row of rows) { assert.equal(row.seen, SEEN); assert.equal(row.first_seen, SEEN); assert.equal(validateRow('person', row), null); const { seen: _s, first_seen: _f, h: _h, ...rest } = row; assert.equal(row.h, contentHash(rest)); }
});

test('writeHistoryRows: an unchanged row leaves its shard byte for byte; a changed row keeps first_seen and moves seen; touch forces seen', () => {
  const d = tmp(), p = base('person');
  writeHistoryRows(d, 'person', [p], { seen: SEEN });
  const before = read(d, 'history/person/all.jsonl'), mtime = fs.statSync(path.join(d, 'history/person/all.jsonl')).mtimeMs;
  const same = writeHistoryRows(d, 'person', [p], { seen: '2026-12-16T00:00:00.000Z' });
  assert.deepEqual([same.unchanged, same.changed, same.shards], [1, 0, []]);
  assert.equal(read(d, 'history/person/all.jsonl'), before);
  assert.equal(fs.statSync(path.join(d, 'history/person/all.jsonl')).mtimeMs, mtime);
  const later = '2026-12-17T00:00:00.000Z';
  const ch = writeHistoryRows(d, 'person', [{ ...p, display_name: 'Jane D' }], { seen: later });
  assert.deepEqual([ch.changed, ch.added], [1, 0]);
  const row = readHistory(d, 'person')[0] as Record<string, unknown>;
  assert.deepEqual([row.display_name, row.first_seen, row.seen], ['Jane D', SEEN, later]);
  const t = writeHistoryRows(d, 'person', [{ ...p, display_name: 'Jane D' }], { seen: '2026-12-18T00:00:00.000Z', touch: true });
  assert.equal(t.changed, 1);
  assert.equal((readHistory(d, 'person')[0] as Record<string, unknown>).seen, '2026-12-18T00:00:00.000Z');
});

test('writeHistoryRows: gone marks a row with the run date and keeps it; a row that comes back loses gone; an earlier gone date stays', () => {
  const d = tmp(), a = base('person'), b = { ...base('person'), id: 'person:b' };
  writeHistoryRows(d, 'person', [a, b], { seen: SEEN });
  const t1 = '2026-12-16T00:00:00.000Z', t2 = '2026-12-17T00:00:00.000Z';
  const g = writeHistoryRows(d, 'person', [a], { seen: t1, gone: ['person:b', 'person:zzz'] });
  assert.deepEqual([g.gone, g.missing, g.unchanged], [1, 1, 1]);
  let rows = readHistory(d, 'person');
  assert.equal(rows.length, 2, 'never deleted');
  const gb = rows.find((r) => r.id === 'person:b') as Record<string, unknown>;
  assert.deepEqual([gb.gone, gb.first_seen, gb.seen], [t1, SEEN, t1]);
  assert.equal(validateRow('person', gb), null, 'the hash was recomputed');
  const again = writeHistoryRows(d, 'person', [], { seen: t2, gone: ['person:b'] });
  assert.equal(again.gone, 0);
  assert.equal((readHistory(d, 'person').find((r) => r.id === 'person:b') as Record<string, unknown>).gone, t1);
  writeHistoryRows(d, 'person', [b], { seen: t2 });
  rows = readHistory(d, 'person');
  const back = rows.find((r) => r.id === 'person:b') as Record<string, unknown>;
  assert.deepEqual([back.gone, back.first_seen, back.seen], [undefined, SEEN, t2]);
});

test('writeHistoryRows: a refresh rewrites only the shards that changed', () => {
  const d = tmp(), rows = [workItem('ST', 1), workItem('ST', 2), workItem('ST', 1500), workItem('SE', 3)];
  const first = writeHistoryRows(d, 'work_item', rows, { seen: SEEN });
  assert.equal(first.shards.length, 3);
  const second = writeHistoryRows(d, 'work_item', [...rows.slice(0, 3), { ...(rows[3] as Record<string, unknown>), status: 'Blocked' }], { seen: '2026-12-16T00:00:00.000Z' });
  assert.deepEqual([second.unchanged, second.changed], [3, 1]);
  assert.deepEqual(second.shards, [`history/work_item/${slugOf('SE')}/0.jsonl`]);
});

test('writeHistoryRows refuses, and writes nothing, for an invalid row, a repeated id, a bad time, an unknown kind or a missing directory', () => {
  const d = tmp();
  assert.throws(() => writeHistoryRows(d, 'person', [base('person'), { ...base('person'), display_name: '' }], { seen: SEEN }), (e: Error) => e instanceof HistoryError && (e as HistoryError).code === 'BAD_ROW' && e.message === 'row 2: "display_name" must not be an empty string (leave it out or use null)');
  assert.throws(() => writeHistoryRows(d, 'person', [base('person'), base('person')], { seen: SEEN }), /row 2: the id appears twice in this load/);
  assert.throws(() => writeHistoryRows(d, 'person', [base('person')], { seen: 'now' }), /"seen" must be an ISO 8601 UTC time/);
  assert.throws(() => writeHistoryRows(d, 'nope', [], { seen: SEEN }), /unknown history kind "nope"/);
  assert.throws(() => writeHistoryRows(path.join(d, 'absent'), 'person', [], { seen: SEEN }), (e: Error) => (e as HistoryError).code === 'NO_DIR');
  assert.deepEqual(fs.readdirSync(d).filter((n) => n !== '.txn'), [], 'no history/ directory was made');
});

test('writeHistoryRows: a shard over the size limit is refused as a whole, and the other shards of the same call are not written either', () => {
  const d = tmp(), det = (project: string, n: number, size: number): Record<string, unknown> => ({ ...workItemDetail(project, n, 800), description: 'x'.repeat(size) });
  const small = det('SE', 1, 100), big = [det('ST', 1, MAX_ROW_BYTES - 1000), det('ST', 2, MAX_ROW_BYTES - 1000), det('ST', 3, MAX_ROW_BYTES - 1000)];
  assert.ok(shardOfRow('work_item_detail', small) < shardOfRow('work_item_detail', big[0] as Record<string, unknown>), 'the small shard is staged first');
  assert.throws(() => writeHistoryRows(d, 'work_item_detail', [small, ...big], { seen: SEEN }), (e: Error) => (e as HistoryError).code === 'OVERSIZE' && /^history\/work_item_detail\/st~[0-9a-f]{8}\/0\.jsonl: the shard would be \d+ bytes, over the 8388608 byte limit$/.test(e.message));
  assert.equal(fs.existsSync(path.join(d, 'history')), false, 'nothing was written, not even the small shard');
  assert.equal(MAX_SHARD_BYTES, 8 * 1024 * 1024);
  const huge = { ...base('decision'), text: 'x'.repeat(MAX_ROW_BYTES + 10) };
  assert.throws(() => writeHistoryRows(d, 'decision', [huge], { seen: SEEN }), /one row is larger than 4194304 bytes/);
});

test('writeHistoryRows is atomic: a failure after one shard was staged leaves every shard as it was', () => {
  const d = tmp();
  const ok = workItem('ST', 1), other = workItem('SE', 1);
  writeHistoryRows(d, 'work_item', [ok], { seen: SEEN });
  const before = walk(d).filter((p) => p.startsWith('history/')).map((p) => [p, read(d, p)]);
  fs.mkdirSync(path.join(d, 'history/work_item', slugOf('SE')), { recursive: true });
  fs.mkdirSync(path.join(d, 'history/work_item', slugOf('SE'), '0.jsonl')); // a directory where the second shard file must go: that rename fails after the first
  assert.throws(() => writeHistoryRows(d, 'work_item', [{ ...ok, status: 'Blocked' }, other], { seen: '2026-12-16T00:00:00.000Z' }));
  const after = walk(d).filter((p) => p.startsWith('history/work_item/' + slugOf('ST')));
  assert.deepEqual(after.map((p) => [p, read(d, p)]), before.filter(([p]) => (p as string).includes(slugOf('ST'))).map((x) => x), 'rolled back or never applied: the stored shard is unchanged');
});

test('listHistoryFiles lists regular shard files only, sorted; readHistory returns every row sorted by id', () => {
  const d = tmp();
  writeHistoryRows(d, 'work_item', [workItem('ST', 1500), workItem('ST', 1)], { seen: SEEN });
  fs.writeFileSync(path.join(d, 'history/work_item/notes.txt'), 'x');
  fs.mkdirSync(path.join(d, 'history/unknown_kind'), { recursive: true }); fs.writeFileSync(path.join(d, 'history/unknown_kind/a.jsonl'), '{}\n');
  const files = listHistoryFiles(d);
  assert.deepEqual(files.map((f) => f.rel), [`history/work_item/${slugOf('ST')}/0.jsonl`, `history/work_item/${slugOf('ST')}/1.jsonl`]);
  assert.deepEqual(files.map((f) => f.shard), [`${slugOf('ST')}/0`, `${slugOf('ST')}/1`]);
  assert.deepEqual(readHistory(d, 'work_item').map((r) => r.id), ['jira:ST-1', 'jira:ST-1500']);
  assert.deepEqual(listHistoryFiles(d, 'person'), []);
  assert.throws(() => listHistoryFiles(d, 'nope'), /unknown history kind/);
});

test('readHistory names file and line, never the row text, for a damaged shard', () => {
  const d = tmp();
  writeHistoryRows(d, 'person', [base('person')], { seen: SEEN });
  const f = path.join(d, 'history/person/all.jsonl'), good = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, `${good}{"secret": nope\n`);
  assert.throws(() => readHistory(d, 'person'), (e: Error) => (e as HistoryError).code === 'BAD_LINE' && e.message === 'history/person/all.jsonl:2: not valid JSON' && !e.message.includes('secret'));
  fs.writeFileSync(f, `${good}${good}`);
  assert.throws(() => readHistory(d, 'person'), (e: Error) => (e as HistoryError).code === 'DUPLICATE_ID');
  fs.writeFileSync(f, good.replace('"kind":"person"', '"kind":"repo"'));
  assert.throws(() => readHistory(d, 'person'), (e: Error) => (e as HistoryError).code === 'WRONG_KIND');
});

test('determinism: the same rows in any order and in any number of calls give byte-identical files', () => {
  const rows = Array.from({ length: 60 }, (_, i) => workItem(i % 2 ? 'ST' : 'SE', i * 40 + 1));
  const a = tmp(), b = tmp(), c = tmp();
  writeHistoryRows(a, 'work_item', rows, { seen: SEEN });
  writeHistoryRows(b, 'work_item', [...rows].reverse(), { seen: SEEN });
  for (let i = 0; i < rows.length; i += 7) writeHistoryRows(c, 'work_item', rows.slice(i, i + 7), { seen: SEEN });
  const snap = (d: string): unknown => walk(d).filter((p) => p.startsWith('history/')).map((p) => [p, read(d, p)]);
  assert.deepEqual(snap(b), snap(a));
  assert.deepEqual(snap(c), snap(a));
});

test('a shard is never written outside history/: every kind and shard name stays under history/<kind>/', () => {
  const d = tmp();
  for (const k of KIND_NAMES) writeHistoryRows(d, k, [SAMPLES[k] as Record<string, unknown>], { seen: SEEN });
  for (const p of walk(d)) assert.ok(p.startsWith('history/') || p.startsWith('.txn/'), p);
  assert.equal(walk(d).filter((p) => p.startsWith('history/')).length, 31);
  assert.equal(isShardName('../x'), false);
  assert.equal(isShardName('a//b'), false);
  assert.equal(isShardName('A'), false);
  assert.equal(isShardName('a/..'), false);
});

test('the public API types: a context is a directory or {dir}, WriteOpts and WriteResult are what writeHistoryRows takes and returns', () => {
  const d = tmp(), ctx: HistoryCtx = { dir: d }, opts: WriteOpts = { seen: SEEN, gone: [], touch: false }, row: Row = base('person');
  const r: WriteResult = writeHistoryRows(ctx, 'person', [row], opts);
  assert.equal(r.added, 1);
  const files: HistoryFile[] = listHistoryFiles(d, 'person');
  assert.deepEqual(files.map((f) => f.rel), ['history/person/all.jsonl']);
  assert.equal(readHistory(d, 'person').length, 1);
});

test('commit rows that would overfill their shard lose the file paths of the largest ones, and the write says how many', () => {
  const d = tmp(), paths = Array.from({ length: 200 }, (_, i) => `${'d'.repeat(290)}/${i}`), base = commit(1, 1) as Record<string, unknown>;
  const rows: Row[] = [];
  for (let i = 0; rows.length < 150; i++) {
    const sha = crypto.createHash('sha1').update(String(i)).digest('hex');
    const row = { ...base, id: `${repoId(1)}@${sha}`, sha, date: '2026-03-05T00:00:00Z', paths } as unknown as Row;
    if (shardOfRow('commit_ref', row).endsWith('-0.jsonl')) rows.push(row);
  }
  const res = writeHistoryRows(d, 'commit_ref', rows, { seen: SEEN });
  assert.equal(res.added, 150);
  assert.ok(res.trimmed > 0 && res.trimmed < 150, `trimmed ${res.trimmed}`);
  const stored = readHistory(d, 'commit_ref');
  assert.equal(stored.length, 150);
  assert.equal(stored.filter((r) => r.paths === undefined).length, res.trimmed);
  assert.ok(fs.statSync(path.join(d, res.shards[0] as string)).size <= MAX_SHARD_BYTES);
  const again = writeHistoryRows(d, 'commit_ref', rows, { seen: SEEN });
  assert.deepEqual(again.shards, [], 'the same rows write nothing');
  const later = writeHistoryRows(d, 'commit_ref', rows, { seen: '2027-01-01T00:00:00.000Z' });
  assert.deepEqual([later.shards, later.changed, later.unchanged, later.trimmed], [[], 0, 150, res.trimmed], 'a later read of the same commits changes nothing and still says what is trimmed');
});

test('pull request rows that would overfill their shard lose the comment threads of the largest ones, and keep the rest of the row', () => {
  const d = tmp(), threads = Array.from({ length: 40 }, (_, i) => ({ id: i, comments: [{ id: 1, text: 'x'.repeat(1500) }] }));
  const rows = Array.from({ length: 200 }, (_, i) => ({ ...base('pull_request'), id: `${repoId(1)}#${i + 1}`, repo: repoId(1), threads, comment_count: 40 }) as unknown as Row);
  const res = writeHistoryRows(d, 'pull_request', rows, { seen: SEEN });
  assert.ok(res.trimmed > 0 && res.trimmed < 200, `trimmed ${res.trimmed}`);
  const stored = readHistory(d, 'pull_request');
  assert.equal(stored.length, 200);
  assert.equal(stored.filter((r) => r.threads === undefined).length, res.trimmed);
  assert.ok(stored.every((r) => r.comment_count === 40), 'the count of comments stays');
  assert.ok(fs.statSync(path.join(d, res.shards[0] as string)).size <= MAX_SHARD_BYTES);
  assert.deepEqual(writeHistoryRows(d, 'pull_request', rows, { seen: SEEN }).shards, [], 'the same rows write nothing');
});
