// lib/fetch/gh.ts: the changed files of a merged pull request that carries a ticket key, through the injected runner (no network, no gh).
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchGithub } from '../../lib/fetch/gh.ts';
import { readGithub } from '../../lib/graph/github.ts';
import { obsProblem } from '../../lib/graph/obs.ts';
import type { Runner } from '../../lib/fetch/gh.ts';

const http = (status: number, body: unknown, extra = ''): string => `HTTP/2.0 ${status} X\r\n${extra}\r\n${JSON.stringify(body)}`;
const repo = 'example/widgets';
const pull = (number: number, title: string, merged: boolean) => ({ number, title, head: { ref: `b${number}` }, state: merged ? 'closed' : 'open', merged_at: merged ? '2026-12-01T00:00:00Z' : null, updated_at: `2026-12-0${number}T00:00:00Z` });
function stub(files: Record<string, unknown>, refuse = false): { run: Runner; calls: string[] } {
  const calls: string[] = [];
  const run: Runner = async (argv) => {
    const p = argv.at(-1) ?? ''; calls.push(p);
    if (p.includes('/files')) return refuse ? { code: 1, out: '', err: 'refused' } : { code: 0, out: http(200, files[p] ?? []), err: '' };
    return { code: 0, out: http(200, [pull(7, 'ECO-7 add x', true), pull(8, 'no key here', true), pull(9, 'ECO-9 still open', false)]), err: '' };
  };
  return { run, calls };
}
const FILES = { [`repos/${repo}/pulls/7/files?per_page=100`]: [{ filename: 'apps/web/a.ts' }, { filename: 'packages/core/b.ts' }] };

test('a merged pull request with a key gets its files; one without a key, or not merged, costs no request', async () => {
  const { run, calls } = stub(FILES);
  const r = await fetchGithub(run, { repo });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.rows.find((x) => x.number === 7)?.files, ['apps/web/a.ts', 'packages/core/b.ts']);
  assert.equal(r.rows.find((x) => x.number === 7)?.mergedAt, '2026-12-01T00:00:00Z');
  assert.equal(r.rows.find((x) => x.number === 8)?.files, undefined);
  assert.equal(r.rows.find((x) => x.number === 9)?.files, undefined);
  assert.deepEqual(calls.filter((c) => c.includes('/files')), [`repos/${repo}/pulls/7/files?per_page=100`]);
  for (const c of calls) assert.ok(c.startsWith(`repos/${repo}/`), c);
});

test('a refused files request keeps the row without files and the fetch still succeeds', async () => {
  const { run } = stub(FILES, true);
  const r = await fetchGithub(run, { repo });
  assert.equal(r.status, 'ok');
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows.find((x) => x.number === 7)?.files, undefined);
});

test('a hostile file name in the answer is dropped, the list is capped at 100', async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ filename: `src/f${i}.ts` }));
  const { run } = stub({ [`repos/${repo}/pulls/7/files?per_page=100`]: [...many, { filename: 'a\nb' }, { filename: 7 }, { filename: '../x' }] });
  const r = await fetchGithub(run, { repo });
  assert.equal(r.rows.find((x) => x.number === 7)?.files?.length, 100);
  assert.ok(r.rows.find((x) => x.number === 7)?.files?.every((f) => !f.includes('\n') && !f.includes('..')));
});

test('the observation holds the files as text, split over fields that stay within the cache row limits', () => {
  const files = Array.from({ length: 100 }, (_, i) => `packages/some-package/src/feature/module-${i}/index.ts`);
  const read = readGithub({ repo, prs: [{ number: 7, title: 'ECO-7 add x', headRefName: 'b7', state: 'merged', files, mergedAt: '2026-12-01T00:00:00Z' }, { number: 8, title: 'plain', headRefName: 'b8', state: 'open' }] }, 'work');
  const [a, b] = read.observations;
  assert.equal(obsProblem({ sys: read.sys, xid: a?.xid, type: a?.type, fields: a?.fields, links: [], fp: '0123456789abcdef', seen: '2026-12-01' }), null);
  const f = a?.fields as Record<string, string>;
  const joined = Object.keys(f).filter((k) => k === 'files' || /^files_\d+$/.test(k)).sort((x, y) => (Number(x.slice(6)) || 1) - (Number(y.slice(6)) || 1)).map((k) => f[k]).join('\n');
  assert.equal(joined, files.join('\n'));
  assert.equal(f.merged_at, '2026-12-01T00:00:00Z');
  assert.equal(f.keys, 'ECO-7');
  assert.equal('files' in (b?.fields ?? {}), false);
});
