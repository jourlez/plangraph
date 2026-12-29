// The real sink: drafts get the envelope, two lanes merge into one repo row, edge history survives an unchanged confidence, gone marks keep the row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHistory } from '../lib/history/index.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { SAMPLES } from './helpers/history-gen.ts';

const T1 = '2026-12-15T10:00:00.000Z', T2 = '2026-12-15T11:00:00.000Z';
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sink-')); fs.writeFileSync(path.join(d, 'format.json'), '{}'); return d; };
const draft = (kind: string, over: Record<string, unknown> = {}): never => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as Record<string, unknown>; return { ...rest, ...over } as never; };

test('put writes the envelope and counts added, changed and same', async () => {
  const dir = graph(), sink = historySink(dir);
  const w = draft('work_item');
  assert.deepEqual(await sink.put('work_item', [w], { seen: T1, source: 'jira', unit: 'p', complete: true }), { added: 1, changed: 0, same: 0 });
  assert.deepEqual(await sink.put('work_item', [w], { seen: T2, source: 'jira', unit: 'p', complete: true }), { added: 0, changed: 0, same: 1 });
  const [row] = readHistory(dir, 'work_item');
  assert.equal(row?.first_seen, T1);
  assert.equal(row?.seen, T1);
});

test('two lanes merge into one repo row; x keys merge, other fields stay', async () => {
  const dir = graph(), sink = historySink(dir);
  const r = draft('repo') as Record<string, unknown>;
  await sink.put('repo', [{ ...r, x: { 'git.a': 1 } } as never], { seen: T1, source: 'git', unit: 'r', complete: false });
  await sink.put('repo', [{ kind: 'repo', id: r.id, src: r.src, x: { 'ado.b': 2 } } as never], { seen: T2, source: 'ado', unit: 'r', complete: false });
  const [row] = readHistory(dir, 'repo');
  assert.deepEqual((row as Record<string, unknown>).x, { 'git.a': 1, 'ado.b': 2 });
  assert.equal(row?.name, r.name);
});

test('markGone keeps the row and existingIds stops listing it', async () => {
  const dir = graph(), sink = historySink(dir);
  const w = draft('work_item') as Record<string, unknown>;
  await sink.put('work_item', [w as never], { seen: T1, source: 'jira', unit: 'p', complete: true });
  assert.deepEqual(await sink.existingIds('work_item', 'jira:'), [w.id]);
  assert.equal(await sink.markGone('work_item', [w.id as string], T2), 1);
  assert.deepEqual(await sink.existingIds('work_item', 'jira:'), []);
  assert.equal(readHistory(dir, 'work_item')[0]?.gone, T2);
});

test('an edge keeps its confidence_history while the confidence is unchanged', async () => {
  const dir = graph(), sink = historySink(dir);
  const e = draft('edge') as Record<string, unknown>;
  const hist = [{ at: T1, to: e.confidence }];
  await sink.put('edge', [{ ...e, confidence_history: hist } as never], { seen: T1, source: 's', unit: 'u', complete: false });
  await sink.put('edge', [{ ...e, confidence_history: [{ at: T2, to: e.confidence }] } as never], { seen: T2, source: 's', unit: 'u', complete: false });
  assert.deepEqual((readHistory(dir, 'edge')[0] as Record<string, unknown>).confidence_history, hist);
});

test('two lanes that state the same facts about a repository: the server lane owns the contested fields in either order, and a rerun of either lane changes nothing', async () => {
  const ado = { v: 1, kind: 'repo', id: 'azure-devops/acme/p/r', src: { system: 'azure-devops', tenant: 'acme' }, host: 'azure-devops', org: 'acme', project: 'p', name: 'r', url: 'https://dev.azure.com/acme/p/_git/r', branches: { count: 2 }, last_commit: { sha: 'server', date: T1 }, pipelines: ['ci'] };
  const gitLane = { v: 1, kind: 'repo', id: 'azure-devops/acme/p/r', src: { system: 'git', tenant: 'Acme' }, host: 'azure-devops', org: 'Acme', project: 'P', name: 'r', url: 'https://dev.azure.com/Acme/P/_git/r', branches: { count: 5 }, last_commit: { sha: 'clone', date: T1 }, commit_count: 7, languages: { ts: 3 } };
  const put = (sink: ReturnType<typeof historySink>, row: object, source: string, at: string) => sink.put('repo', [row as never], { seen: at, source, unit: 'r', complete: false });
  const finals: unknown[] = [];
  for (const order of [['git', 'ado'], ['ado', 'git']] as const) {
    const dir = graph(), sink = historySink(dir);
    for (const [i, lane] of order.entries()) await put(sink, lane === 'ado' ? ado : gitLane, lane === 'ado' ? 'azure-devops' : 'git', i === 0 ? T1 : T2);
    const [row] = readHistory(dir, 'repo') as Array<Record<string, any>>;
    assert.equal(row?.src.system, 'azure-devops', order.join('>'));
    assert.equal(row?.org, 'acme');
    assert.deepEqual(row?.branches, { count: 2 });
    assert.equal(row?.last_commit.sha, 'server');
    assert.equal(row?.commit_count, 7, 'a fact only the git lane states is kept');
    assert.deepEqual(row?.pipelines, ['ci'], 'a fact only the server lane states is kept');
    assert.deepEqual(await put(sink, gitLane, 'git', '2026-12-16T00:00:00.000Z'), { added: 0, changed: 0, same: 1 }, 'a rerun of the weaker lane changes nothing');
    assert.deepEqual(await put(sink, ado, 'azure-devops', '2026-12-16T00:00:00.000Z'), { added: 0, changed: 0, same: 1 }, 'a rerun of the stronger lane changes nothing');
    const { seen: _s, first_seen: _f, ...rest } = row as Record<string, unknown>;
    finals.push(rest);
  }
  assert.deepEqual(finals[0], finals[1], 'the same row whichever lane ran first');
  // a fact only the git lane states still follows the clone
  const dir = graph(), sink = historySink(dir);
  await put(sink, ado, 'azure-devops', T1);
  await put(sink, gitLane, 'git', T1);
  assert.deepEqual(await put(sink, { ...gitLane, commit_count: 9 }, 'git', T2), { added: 0, changed: 1, same: 0 });
  assert.equal((readHistory(dir, 'repo')[0] as Record<string, unknown>).commit_count, 9);
});

test('lanes the options name decide who owns the contested fields; with no merge kind a draft replaces the row', async () => {
  const base = { v: 1, kind: 'repo', id: 'h/o/r', src: { system: 'a' }, host: 'h', name: 'from-a' }, other = { ...base, src: { system: 'b' }, name: 'from-b' };
  const dir = graph(), sink = historySink(dir, { priority: ['b', 'a'], contested: { repo: ['name', 'src'] } });
  await sink.put('repo', [base as never], { seen: T1, source: 'a', unit: 'r', complete: false });
  await sink.put('repo', [other as never], { seen: T2, source: 'b', unit: 'r', complete: false });
  await sink.put('repo', [base as never], { seen: T2, source: 'a', unit: 'r', complete: false });
  assert.equal((readHistory(dir, 'repo')[0] as Record<string, unknown>).name, 'from-b');
  const plain = graph(), replace = historySink(plain, { mergeKinds: [] });
  await replace.put('repo', [{ ...base, branches: { count: 1 } } as never], { seen: T1, source: 'a', unit: 'r', complete: false });
  await replace.put('repo', [base as never], { seen: T2, source: 'a', unit: 'r', complete: false });
  assert.equal((readHistory(plain, 'repo')[0] as Record<string, unknown>).branches, undefined);
});

test('a draft from a lane that is not listed, or that names none, never overwrites a contested field a listed lane wrote; kinds with no contested fields are plain merges', async () => {
  const dir = graph(), sink = historySink(dir);
  const base = { v: 1, kind: 'repo', id: 'h/o/r', src: { system: 'azure-devops' }, host: 'h', name: 'server-name', pipelines: ['ci'] };
  const put = (row: object, at: string) => sink.put('repo', [row as never], { seen: at, source: 's', unit: 'r', complete: false });
  await put(base, T1);
  await put({ ...base, src: { system: 'unlisted-lane' }, name: 'other-name', commit_count: 4 }, T2);
  await put({ v: 1, kind: 'repo', id: 'h/o/r', name: 'nameless-lane', languages: { ts: 1 } }, T2);
  const [repo] = readHistory(dir, 'repo') as Array<Record<string, any>>;
  assert.equal(repo?.name, 'server-name', 'the lane that ranks first keeps what it wrote');
  assert.equal(repo?.src.system, 'azure-devops');
  assert.equal(repo?.commit_count, 4, 'a fact the stronger lane does not state is taken');
  assert.deepEqual(repo?.languages, { ts: 1 });
  // a kind with no contested fields: the later draft wins field by field
  const person = { v: 1, kind: 'person', id: 'person:ana', src: { system: 'azure-devops' }, display_name: 'Ana', aliases: [], bot: false };
  await sink.put('person', [person as never], { seen: T1, source: 's', unit: 'u', complete: false });
  await sink.put('person', [{ ...person, src: { system: 'plangraph' }, display_name: 'Ana T.' } as never], { seen: T2, source: 's', unit: 'u', complete: false });
  assert.equal((readHistory(dir, 'person')[0] as Record<string, unknown>).display_name, 'Ana T.');
});

test('stored answers the rows of the ids by id as drafts that can be put again, a row marked gone included and an unknown id left out', async () => {
  const dir = graph(), sink = historySink(dir), w = draft('work_item') as Record<string, unknown>, id = w.id as string;
  await sink.put('work_item', [w as never], { seen: T1, source: 'jira', unit: 'p', complete: true });
  const was = await sink.stored('work_item', [id, 'jira:NONE-1']);
  assert.deepEqual([...was.keys()], [id]);
  assert.deepEqual(was.get(id), w, 'none of the fields the sink adds');
  assert.deepEqual(await sink.put('work_item', [was.get(id) as never], { seen: T2, source: 'jira', unit: 'p', complete: false }), { added: 0, changed: 0, same: 1 });
  await sink.markGone('work_item', [id], T2);
  assert.deepEqual((await sink.stored('work_item', [id])).get(id), w);
});
