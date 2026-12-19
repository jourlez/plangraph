// `ticket` files line and `impact --file PATH`: code to tickets and tickets to code, from the paths of commit_ref rows. Small hand-built graph, no network.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';
import { writePlanFile } from './helpers/plan-dir.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const RA = 'github/acme/api';
const sha = (c: string): string => c.repeat(40);
const cid = (c: string): string => `${RA}@${sha(c)}`;
const commit = (c: string, day: number, author: string, wi: string[], paths?: string[]): R => draft('commit_ref', { id: cid(c), repo: RA, sha: sha(c), date: `2026-02-${String(day).padStart(2, '0')}T00:00:00.000Z`, author, subject: `subject ${c}`, work_items: wi, ...(paths ? { paths } : { paths: undefined }) });
const ref = (to: string, c: string, confidence = 'deterministic'): R => draft('edge', { id: `references|${cid(c)}|${to}`, type: 'references', from: cid(c), to, confidence, evidence: [{ kind: 'test', ref: c }], confidence_history: [] });
const wi = (key: string): R => draft('work_item', { id: `jira:${key}`, key, project: 'ACME', summary: `Summary ${key}`, links: [], sprints: [], parent: null, created: '2026-01-01T00:00:00.000Z' });
const ROWS: Array<[string, R[]]> = [
  ['work_item', [wi('ACME-1'), wi('ACME-2'), wi('ACME-3')]],
  ['person', [draft('person', { id: 'person:ana', display_name: 'Ana', aliases: [] }), draft('person', { id: 'person:bo', display_name: 'Bo', aliases: [] })]],
  ['commit_ref', [
    commit('a', 1, 'person:ana', ['jira:ACME-1'], ['src/a.ts', 'src/b.ts']), commit('b', 2, 'person:ana', ['jira:ACME-1'], ['src/a.ts']), commit('c', 3, 'person:bo', [], ['src/a.ts', 'README.md']),
    commit('d', 4, 'person:bo', ['jira:ACME-3'], undefined),
  ]],
  ['edge', [ref('jira:ACME-1', 'a'), ref('jira:ACME-1', 'b', 'inferred'), ref('jira:ACME-2', 'c', 'declared'), ref('jira:ACME-3', 'd')]],
];
let dir = '';
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hfiles-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  for (const [kind, rows] of ROWS) writeHistoryRows(dir, kind, rows as never, { seen: SEEN });
  writePlanFile(dir, 'refs.jsonl', `${JSON.stringify({ key: 'T-9', plans: [], files: { 'src/a.ts': 'x' }, fp_files: '', jira_updated: '', audited_at: '' })}\n`);
  const jl = (rows: R[]): string => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  writePlanFile(dir, 'tickets.jsonl', jl([{ key: 'sp:acme/1', sp: 3, jira_status: 'In Progress', impl_status: 'todo', summary: 'Plan task' }]));
  writePlanFile(dir, 'schedule.jsonl', jl([{ version: 'current', key: 'sp:acme/1', owner: 'Ana', sprint: 2 }]));
  writePlanFile(dir, 'xrefs.jsonl', jl([{ type: 'ticket', id: 'sp:acme/1', sys: 'jira:acme', xid: 'ACME-1' }]));
  writePlanFile(dir, 'links.jsonl', jl([{ from: 'sp:acme/1', from_type: 'ticket', rel: 'satisfies', to: 'R-7', to_type: 'requirement' }]));
  buildIndex({ dir });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
async function run(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const code = await main([...argv, '--dir', dir], { io, env: { ...process.env }, cwd: dir } as never);
  return { code, out: out.flatMap((l) => l.split('\n')), err };
}

test('ticket: one files line from the paths of its commits', async () => {
  const r = await run('ticket', 'ACME-1');
  assert.ok(r.out.includes('  files: 2 distinct paths changed by 2 commits; most touched: src/a.ts (2 commits), src/b.ts (1 commits)'), r.out.join('\n'));
});

test('ticket: commits without paths say they were not recorded; no commits, no line', async () => {
  const r = await run('ticket', 'ACME-3');
  assert.ok(r.out.includes('  files: not recorded (re-run ingest source git)'), r.out.join('\n'));
  assert.ok(!(await run('ticket', 'ACME-1', '-v')).out.some((l) => l.includes('not recorded')));
});

test('impact --file: tickets by commits then key, authors by name, confidence, plan tasks', async () => {
  const r = await run('impact', '--file', 'src/a.ts');
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.equal(r.out[0], 'src/a.ts: 2 tickets from 3 commits');
  assert.match(r.out[1] as string, /^ACME-1 2 commits newest 2026-02-02 \[inferred\] by Ana 2( \| plan .*)?$/);
  assert.equal(r.out[2], 'ACME-2 1 commit newest 2026-02-03 [declared] by Bo 1');
  assert.ok(r.out.includes('plan task T-9 lists it'));
  const j = await run('impact', '--file', 'src/a.ts', '--json');
  assert.equal(j.code, 0);
});

test('impact --file: a path nobody touched is one honest line; ID and --file together are refused', async () => {
  const r = await run('impact', '--file', 'nope/zzz.ts');
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, ['no commit changed nope/zzz.ts: paths may not be recorded (re-run ingest source git)']);
  assert.equal((await run('impact', 'jira:ACME-1', '--file', 'src/a.ts')).code, 2);
  assert.equal((await run('impact')).code, 2);
  assert.equal((await run('impact', '--file', 'src/a.ts', '--side', 'up')).code, 2);
});

test('impact --file: output stays bounded', async () => {
  const r = await run('impact', '--file', 'src/a.ts', '-v');
  assert.ok(r.out.length <= 10, r.out.join('\n'));
});

test('impact --file: each ticket carries its plan task, owner, status and requirement', async () => {
  const r = await run('impact', '--file', 'src/a.ts');
  assert.match(r.out[1] as string, /^ACME-1 .* \| plan sp:acme\/1 owner Ana todo satisfies R-7$/, r.out.join('\n'));
  assert.ok(!(r.out[2] as string).includes('| plan'));
});

test('trace and impact resolve a plan key or a bare tracker key to the history id and say so', async () => {
  for (const cmd of ['trace', 'impact']) {
    for (const id of ['sp:acme/1', 'ACME-1']) {
      const r = await run(cmd, id);
      assert.equal(r.code, 0, `${cmd} ${id}: ${r.out.join('\n')}`);
      assert.equal(r.out[0], `resolved ${id} -> jira:ACME-1`);
    }
    assert.equal((await run(cmd, 'jira:ACME-1')).out.some((l) => l.startsWith('resolved')), false);
    assert.equal((await run(cmd, 'NOPE-404')).code, 1);
  }
});

test('trace prints the node an edge was followed from, so edges that share one end are not identical lines', async () => {
  const r = await run('trace', 'jira:ACME-1', '--depth', '2');
  const edge = r.out.filter((l) => /^\s*(<-|->) /.test(l));
  assert.ok(edge.length > 1 && new Set(edge).size === edge.length, r.out.join('\n'));
  assert.ok(edge.filter((l) => l.startsWith('    ')).every((l) => /\((from|to) \S+\)/.test(l)));
});
