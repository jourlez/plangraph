// find returns the text around a text match (description, comment), and `ticket -v` prints a comment in full where the plain form cuts it.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex } from '../src/db.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const wi = (key: string, summary: string): R => draft('work_item', { id: `jira:${key}`, key, project: 'C', summary, links: [], sprints: [], parent: null });
const LONG = `${'lead '.repeat(120)}NEEDLE-WORD ${'tail '.repeat(120)}END-MARK`;
const dirs: string[] = [];
let dir = '';
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-find-ex-')); dirs.push(dir);
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  writeHistoryRows(dir, 'work_item', [wi('X-1', 'Excerpt ticket')] as never, { seen: SEEN });
  writeHistoryRows(dir, 'work_item_detail', [draft('work_item_detail', { id: 'jira:X-1', description: 'short description', comments: [{ id: '7', created: '2026-03-04T00:00:00.000Z', body: LONG }], changelog: [] })] as never, { seen: SEEN });
  const RP = 'azure-devops/acme/p/alpha', SHA = 'a'.repeat(40);
  writeHistoryRows(dir, 'commit_ref', [draft('commit_ref', { id: `${RP}@${SHA}`, repo: RP, sha: SHA, date: '2026-03-01T00:00:00.000Z', subject: 'touch files', work_items: ['jira:X-1'], paths: ['src/orders/OrderService.cs', 'src/orders/OrderRepo.cs', 'docs/readme.md'] })] as never, { seen: SEEN });
  buildIndex({ dir });
});
async function run(...argv: string[]): Promise<{ code: number; text: string; data: Record<string, unknown> }> {
  const out: string[] = [];
  const io = { out: (x: string) => out.push(x), err: (x: string) => out.push(x), raw: (x: string) => out.push(...String(x).split('\n')) };
  const code = await main([...argv, '--dir', dir], { io, env: { ...process.env }, cwd: dir } as never);
  return { code, text: out.join('\n'), data: argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, unknown> }).data : {} };
}
test('find: a comment hit carries a window of the comment around the match, not the whole comment', async () => {
  const r = await run('find', 'needle-word');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /comment:7: \.\.\..*NEEDLE-WORD.*\.\.\./);
  assert.equal(r.text.includes('END-MARK'), false);
  const j = await run('find', 'needle-word', '--json');
  const hit = (j.data.hits as Array<{ excerpts?: Record<string, string> }>)[0];
  assert.ok(hit?.excerpts?.['comment:7']?.includes('NEEDLE-WORD'));
  assert.ok((hit?.excerpts?.['comment:7'] ?? '').length < 300);
});
test('find: a description hit has an excerpt, and a key hit has none', async () => {
  const d = await run('find', 'short description', '--json');
  assert.equal(((d.data.hits as Array<{ excerpts?: Record<string, string> }>)[0])?.excerpts?.description, 'short description');
  const k = await run('find', 'X-1', '--json');
  assert.equal((k.data.hits as Array<{ excerpts?: unknown }>)[0]?.excerpts, undefined);
});
test('ticket: the plain form cuts a long comment, -v prints it up to 2,000 characters', async () => {
  const plain = await run('ticket', 'X-1');
  assert.equal(plain.text.includes('END-MARK'), false);
  const long = await run('ticket', 'X-1', '-v');
  assert.ok(long.text.includes('END-MARK'));
});
test('find: a changed path returns the commits that touched it, with the matching paths', async () => {
  const r = await run('find', 'orders/Order', '--json');
  const hit = (r.data.hits as Array<{ kind: string; where: string[]; excerpts?: Record<string, string> }>).find((h) => h.kind === 'commit_ref');
  assert.deepEqual(hit?.where, ['paths']);
  assert.equal(hit?.excerpts?.paths, 'src/orders/OrderService.cs src/orders/OrderRepo.cs');
  const none = await run('find', 'no/such/path.cs');
  assert.equal(none.code, 1);
});
