// find, trace, impact and the history lines of `ticket` through main() on a small graph that holds what the acme graph does not (history-query-command.test.ts):
// rows marked gone, a ticket without edges, a chain cut by depth, a repo that is not in the index, a detail row with sparse comments.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex, INDEX_FILE } from '../src/db.ts';
import { oneLine } from '../lib/sanitize.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const RA = 'azure-devops/acme/p/alpha', RG = 'azure-devops/acme/p/ghost', CA = `${RA}@${'a'.repeat(40)}`, CG = `${RG}@${'c'.repeat(40)}`, PG = `${RG}#7`;
const GONE = '2026-12-16T00:00:00.000Z', GONE_SHOWN = oneLine(GONE, 20); // the command shows a gone date cut to 20 characters
const ed = (type: string, from: string, to: string, confidence = 'deterministic'): R => draft('edge', { id: `${type}|${from}|${to}`, type, from, to, confidence, evidence: [], confidence_history: [] });
const wi = (key: string, summary: string): R => draft('work_item', { id: `jira:${key}`, key, project: 'C', summary, links: [], sprints: [], parent: null });

const dirs: string[] = [];
let dir = '';
const mk = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hq-cmd-')); dirs.push(d); writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' }); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
before(() => {
  dir = mk();
  const put = (kind: string, rows: R[]): void => { writeHistoryRows(dir, kind, rows as never, { seen: SEEN }); };
  put('repo', [draft('repo', { id: RA, name: 'alpha', host: 'azure-devops', disabled: false, packages: [], contributors: [] })]);
  put('work_item', [wi('C-1', 'Command ticket'), wi('C-2', 'Second ticket'), wi('C-3', 'Third ticket'), wi('C-9', 'Alone')]);
  put('work_item_detail', [draft('work_item_detail', {
    id: 'jira:C-1', description: 'd',
    comments: [{ id: '1', author: 'person:dev-1', created: '2026-03-04T00:00:00.000Z', body: 'hello there' }, { id: '2', created: '2026-03-05T00:00:00.000Z', body: 'no author here' }],
    changelog: [{ id: '1', created: '2026-03-06T00:00:00.000Z', items: [{ field: 'status', from: 'To Do', to: 'Done' }, { field: 'resolution' }] }, { id: '2', created: '2026-03-07T00:00:00.000Z', items: [] }],
  }), draft('work_item_detail', { id: 'jira:ORPHAN-1', description: 'orphaned words', comments: [], changelog: [] })]);
  put('commit_ref', [draft('commit_ref', { id: CA, repo: RA, sha: 'a'.repeat(40), date: '2026-03-01T00:00:00.000Z', subject: 'alpha commit', work_items: [] }), draft('commit_ref', { id: CG, repo: RG, sha: 'c'.repeat(40), date: '2026-03-02T00:00:00.000Z', subject: 'ghost commit', work_items: [] })]);
  put('pull_request', [draft('pull_request', { id: PG, repo: RG, title: 'ghost pr', state: 'active', work_items: [] })]);
  put('edge', [ed('relates', 'jira:C-1', 'jira:C-2'), ed('relates', 'jira:C-2', 'jira:C-3', 'declared'), ed('references', CA, 'jira:C-1'), ed('references', CG, 'jira:C-1', 'inferred'), ed('references', PG, 'jira:C-1')]);
  writeHistoryRows(dir, 'work_item', [], { seen: GONE, gone: ['jira:C-3'] });
  writeHistoryRows(dir, 'edge', [], { seen: GONE, gone: ['relates|jira:C-2|jira:C-3'] });
  writeHistoryRows(dir, 'commit_ref', [], { seen: GONE, gone: [CA] });
  buildIndex({ dir });
});

async function run(on: string, ...argv: string[]): Promise<{ code: number; out: string[]; err: string[]; data: Record<string, unknown> }> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const code = await main([...argv, '--dir', on], { io, env: { ...process.env }, cwd: on } as never);
  const data = argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, unknown> }).data : {};
  return { code, out: out.flatMap((l) => l.split('\n')), err, data };
}

const GONE_RE = GONE_SHOWN.replace(/[.[\]+]/g, (c) => `\\${c}`);

test('find: a row marked gone is printed with its date, and a page that is full says to raise --limit', async () => {
  const r = await run(dir, 'find', 'jira:C-3');
  assert.equal(r.code, 0);
  assert.match(r.out[0] as string, new RegExp(`^id    work_item jira:C-3 Third ticket \\(.+\\) \\[gone ${GONE_RE}\\] \\[id\\]$`));
  const more = await run(dir, 'find', 'C-', '--kind', 'work_item', '--limit', '2');
  assert.equal(more.code, 0);
  assert.equal(more.out.at(-1), '... more matched: raise --limit');
  const json = await run(dir, 'find', 'C-', '--kind', 'work_item', '--limit', '2', '--json');
  assert.equal(json.data.truncated, true);
  assert.equal((json.data.hits as unknown[]).length, 2);
});

test('find: a hit without a label or a state prints without them', async () => {
  const orphan = await run(dir, 'find', 'orphaned');
  assert.deepEqual(orphan.out, ['text  work_item jira:ORPHAN-1 [description]', '  description: orphaned words']);
  const commit = await run(dir, 'find', 'ghost commit');
  assert.deepEqual(commit.out, [`label commit_ref ${CG} ghost commit [label]`]);
});

test('trace: a ticket with no edge is found with none of anything; a chain cut by depth is marked clipped; a gone edge is marked gone', async () => {
  const alone = await run(dir, 'trace', 'jira:C-9');
  assert.deepEqual([alone.code, alone.out], [0, ['jira:C-9: 0 nodes, 0 edges (none)']]);
  const cut = await run(dir, 'trace', 'jira:C-1', '--type', 'relates', '--depth', '1');
  assert.equal(cut.out[0], 'jira:C-1: 1 nodes, 1 edges (1 deterministic) [clipped]');
  const full = await run(dir, 'trace', 'jira:C-1', '--type', 'relates', '--direction', 'out');
  assert.deepEqual(full.out.slice(1), ['  -> relates jira:C-2 [deterministic]', `    -> relates jira:C-3 (from jira:C-2) [declared] [gone ${GONE_SHOWN}]`]);
  assert.match(full.out[0] as string, /^jira:C-1: 2 nodes, 2 edges \(1 deterministic, 1 declared\)$/);
});

test('trace: an index that fails for a reason other than a bad request is an error that is not usage', async () => {
  const broken = mk();
  writeHistoryRows(broken, 'commit_ref', [draft('commit_ref', { id: CA, repo: RA, sha: 'a'.repeat(40), date: '2026-03-01T00:00:00.000Z', subject: 's', work_items: [] })] as never, { seen: SEEN });
  buildIndex({ dir: broken });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const w = new DatabaseSync(path.join(broken, INDEX_FILE));
  w.exec("UPDATE h_commit_ref SET json = '{'"); // a half-written row: SQLite itself refuses to read the subject out of it
  w.close();
  const r = await run(broken, 'find', CA);
  assert.notEqual(r.code, 0);
  assert.notEqual(r.code, 2, 'a damaged index is not a mistake of the request');
  assert.match(r.err.concat(r.out).join('\n'), /malformed JSON/i, JSON.stringify([r.code, r.out, r.err]));
});

test('impact: up, down and both sides; a gone node is marked; a chain cut by depth is marked clipped', async () => {
  const down = await run(dir, 'impact', 'jira:C-1', '--side', 'down', '--depth', '1');
  assert.equal(down.code, 0);
  assert.match(down.out[0] as string, /^jira:C-1: \d+ nodes \[clipped\]$/);
  assert.ok(down.out.slice(1).every((l) => l.startsWith('down ')), down.out.join('\n'));
  assert.ok(down.out.some((l) => l.includes(`commit_ref ${CA}`) && l.includes(`[gone ${GONE_SHOWN}]`)), down.out.join('\n'));
  const up = await run(dir, 'impact', 'jira:C-1', '--side', 'up', '--json');
  assert.equal(up.code, 0);
  assert.ok((up.data.nodes as Array<{ side: string }>).every((n) => n.side === 'upstream'));
  const both = await run(dir, 'impact', 'jira:C-1', '--json');
  assert.ok((both.data.nodes as Array<{ side: string }>).some((n) => n.side === 'downstream'));
  assert.equal((await run(dir, 'impact', 'jira:C-1', '--depth', '0')).code, 2);
});

test('ticket: the history section lists comments (with and without an author), changes, commits and pull requests of repos the index does not hold, and repos', async () => {
  const r = await run(dir, 'ticket', 'C-1');
  assert.equal(r.code, 0, r.out.join('\n'));
  const at = r.out.indexOf('== history');
  assert.ok(at >= 0, r.out.join('\n'));
  const h = r.out.slice(at + 1);
  assert.match(h[0] as string, /^jira:C-1: 2 commits, 1 pull requests, 2 repos$/);
  assert.ok(h.includes('  comment 2026-03-04 person:dev-1: hello there'));
  assert.ok(h.includes('  comment 2026-03-05 : no author here'), 'a comment without an author has an empty author');
  assert.ok(h.includes('  change 2026-03-06 status: To Do -> Done'));
  assert.ok(h.some((l) => l.startsWith('  change 2026-03-06 resolution:')), `a change item without values still prints: ${h.join(' | ')}`);
  assert.ok(h.some((l) => l.startsWith(`  commit ${RG}@cccccccc 2026-03-02 ghost commit [inferred]`)), 'a repo that is not in the index is shown by its id');
  assert.ok(h.some((l) => l.startsWith('  commit alpha@aaaaaaaa 2026-03-01 alpha commit')));
  assert.ok(h.some((l) => l.startsWith(`  pr ${RG}#7 active ghost pr [deterministic]`)));
  assert.ok(h.includes('  repo alpha (live)') && h.includes(`  repo ${RG} (unknown)`));
  const bareTicket = await run(dir, 'ticket', 'C-2');
  assert.equal(bareTicket.code, 0);
  assert.match(bareTicket.out.slice(bareTicket.out.indexOf('== history') + 1)[0] as string, /^jira:C-2: 0 commits, 0 pull requests, 0 repos$/, 'a ticket without a detail row has no comment or change lines');
});
