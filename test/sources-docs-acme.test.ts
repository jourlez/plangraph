// The docs source against the acme repositories (real git in temp folders, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createDocsSource } from '../lib/sources/docs/index.ts';
import type { DocsSourceOptions } from '../lib/sources/docs/index.ts';
import { memoryWatermarks } from '../lib/sources/git/index.ts';
import { MAX_ROW_BYTES } from '../lib/history/kinds.ts';
import { simulateRepo } from './helpers/acme.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { acme, commit, dump, git, makeCtx, newRepo, problems, recordingExec, tmp } from './sources-git-kit.ts';

async function loadAll(opts: DocsSourceOptions, sink = memorySink()): Promise<{ sink: ReturnType<typeof memorySink>; runs: SourceRun[] }> {
  const source = createDocsSource(opts), ctx = makeCtx(), runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, runs };
}
const day = (n: number): string => new Date(Date.UTC(2026, 2, 2, 9, 0, 0) + n * 86400000).toISOString();

test('acme: the documents of both repositories with kind, title, headings, size, last change, ticket keys', async () => {
  const c = acme();
  const { sink, runs } = await loadAll({ roots: [c.root] });
  assert.deepEqual(problems(sink), []);
  assert.deepEqual(runs.map((r) => [r.fetched, r.expected, r.errors, r.openItems]), [[8, 8, [], []], [2, 2, [], []]]);
  assert.deepEqual(sink.rows('doc').map((d) => [d.id, d.doc_kind]), [
    ['local/acme-api:README.md', 'readme'], ['local/acme-api:docs/adr/0001-record-decisions.md', 'adr'], ['local/acme-api:docs/adr/0002-templates-in-api.md', 'adr'], ['local/acme-api:docs/adr/0003-server-side-session-tokens.md', 'adr'],
    ['local/acme-api:docs/adr/0004-pin-encryption-service.md', 'adr'], ['local/acme-api:docs/runbook.md', 'runbook'], ['local/acme-api:docs/setup.md', 'other'], ['local/acme-api:docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md', 'plan'],
    ['local/acme-web:README.md', 'readme'], ['local/acme-web:docs/tokens.md', 'other'],
  ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
  const adr = sink.rows('doc').find((d) => d.path === 'docs/adr/0004-pin-encryption-service.md')!;
  assert.equal(adr.title, '4. Pin the encryption service at 2.4.1');
  assert.deepEqual(adr.headings, ['4. Pin the encryption service at 2.4.1']);
  assert.deepEqual(adr.refs, { work_items: ['jira:ACME-5'] });
  assert.equal(adr.repo, 'local/acme-api');
  const text = git(c.api, 'show', 'main:docs/adr/0004-pin-encryption-service.md');
  assert.equal(adr.text, text);
  assert.equal(adr.size, Buffer.byteLength(text));
  assert.equal(adr.h_content, `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`);
  const sim = simulateRepo('acme-api'), added = sim.commits.find((x) => x.subject === 'docs: plan and ADR 0004 for ACME-5')!;
  assert.equal(adr.last_modified, new Date(added.unix * 1000).toISOString());
  assert.equal(sink.rows('doc').find((d) => d.path === 'docs/setup.md')!.last_modified, new Date(sim.commits.find((x) => x.subject === 'docs: describe local setup')!.unix * 1000).toISOString());
  assert.equal(sink.rows('doc').find((d) => d.path === 'docs/setup.md')!.refs, undefined, 'no refs field when there are none');
  const plan = sink.rows('doc').find((d) => d.doc_kind === 'plan')!;
  assert.deepEqual((plan.refs as { work_items: string[] }).work_items, ['jira:ACME-5', 'jira:ACME-6', 'jira:ACME-7']);
  assert.deepEqual(plan.headings, ['Plan: upgrade the encryption service', 'Tasks']);
  assert.ok(day(0) < String(adr.last_modified));
});

test('ticket edges: documents -> work item, deterministic, evidence names the document path', async () => {
  const c = acme();
  const { sink } = await loadAll({ roots: [c.root] });
  const edges = sink.rows('edge');
  assert.deepEqual(edges.map((e) => e.id), [
    'documents|local/acme-api:docs/adr/0002-templates-in-api.md|jira:ACME-2', 'documents|local/acme-api:docs/adr/0003-server-side-session-tokens.md|jira:WEB-3', 'documents|local/acme-api:docs/adr/0004-pin-encryption-service.md|jira:ACME-5',
    'documents|local/acme-api:docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md|jira:ACME-5', 'documents|local/acme-api:docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md|jira:ACME-6',
    'documents|local/acme-api:docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md|jira:ACME-7', 'documents|local/acme-web:docs/tokens.md|jira:ACME-5',
  ]);
  assert.ok(edges.every((e) => e.confidence === 'deterministic' && (e.evidence as Array<{ kind: string }>)[0]!.kind === 'doc_text'));
  assert.deepEqual(edges[0]!.evidence, [{ kind: 'doc_text', ref: 'docs/adr/0002-templates-in-api.md', weight: 1 }]);
});

test('documents name other repositories by url (Azure DevOps and GitHub), never their own', async () => {
  const root = tmp();
  newRepo(root, 'linker', { 'README.md': '# L\n\nSee https://dev.azure.com/Acme/Platform/_git/Billing%20API and https://github.com/Acme/Widgets/issues/4 and https://dev.azure.com/Acme/Platform/_git/linker.\nAlso https://example.org/x.\n' });
  git(path.join(root, 'linker'), 'remote', 'add', 'origin', 'https://dev.azure.com/Acme/Platform/_git/linker');
  const { sink } = await loadAll({ roots: [root] });
  assert.deepEqual(sink.rows('doc')[0]!.refs, { repos: ['azure-devops/acme/platform/billing api', 'github/acme/widgets'] });
});

test('text is capped by bytes and marked; kinds outside textKinds keep title, headings and refs but no text', async () => {
  const c = acme();
  const { sink } = await loadAll({ roots: [c.api], maxTextBytes: 40 });
  for (const d of sink.rows('doc')) { assert.ok(Buffer.byteLength(String(d.text)) <= 40, String(d.path)); assert.equal((d.x as { 'docs.truncated'?: boolean } | undefined)?.['docs.truncated'], Buffer.byteLength(git(c.api, 'show', `main:${d.path}`)) > 40 ? true : undefined); }
  const only = await loadAll({ roots: [c.api], textKinds: ['readme'] });
  assert.deepEqual(only.sink.rows('doc').filter((d) => d.text !== undefined).map((d) => d.path), ['README.md']);
  assert.ok(only.sink.rows('doc').every((d) => d.title && d.h_content));
  assert.deepEqual(problems(only.sink), []);
});

test('rows stay under the row cap: a document whose escaped text is too large is shortened; one over 4 MiB has a row without text', async () => {
  const root = tmp();
  newRepo(root, 'huge', { 'README.md': '# r\n', 'docs/wild.md': `# wild\n${'\u0001'.repeat(1_000_000)}\n`, 'docs/giant.md': `# giant\n${'g'.repeat(5 * 1024 * 1024)}\n` });
  const { sink, runs } = await loadAll({ roots: [root], maxTextBytes: 3_000_000 });
  const wild = sink.rows('doc').find((d) => d.path === 'docs/wild.md')!, giant = sink.rows('doc').find((d) => d.path === 'docs/giant.md')!;
  assert.ok(Buffer.byteLength(JSON.stringify(wild)) <= MAX_ROW_BYTES);
  assert.ok(String(wild.text).length > 100_000 && String(wild.text).length < 1_000_000);
  assert.equal(giant.text, undefined);
  assert.equal(giant.size, 5 * 1024 * 1024 + 9);
  assert.deepEqual((giant.x as Record<string, unknown>), { 'docs.truncated': true });
  assert.ok(runs[0]!.openItems.some((o) => o.class === 'limit' && o.subject.endsWith('docs/giant.md')));
  assert.deepEqual(problems(sink), []);
});

test('secret-looking text is reported as an open item and removed before storing; secret-named files are never documents', async () => {
  const root = tmp();
  const dir = newRepo(root, 'leaky', { 'README.md': '# l\n', 'docs/setup.md': '# setup\n\nServer=x;Password=hunter2hunter2;\n', '.env.md': 'TOKEN=abc', 'docs/ok.md': '# fine\n' });
  const exec = recordingExec(root);
  const { sink, runs } = await loadAll({ roots: [root], exec });
  assert.deepEqual(sink.rows('doc').map((d) => d.path), ['README.md', 'docs/ok.md', 'docs/setup.md']);
  const d = sink.rows('doc').find((x) => x.path === 'docs/setup.md')!;
  assert.equal(d.text, '# setup\n\nServer=x;Password=[secret removed: connection password];\n');
  assert.ok(!JSON.stringify([sink.rows('doc'), sink.rows('edge')]).includes('hunter2'));
  assert.deepEqual((d.x as Record<string, unknown>)['docs.secret_hints'], ['connection password']);
  assert.deepEqual(runs[0]!.openItems.map((o) => [o.class, o.subject, o.needs !== undefined]), [['unverified', 'local/leaky:docs/setup.md', true]]);
  assert.ok(!JSON.stringify(runs[0]!.openItems).includes('hunter2'));
  const asked = new Set(exec.calls.filter((k) => k.args.includes('cat-file')).flatMap((k) => (k.input ?? '').split('\n')));
  assert.ok(!asked.has(git(dir, 'rev-parse', 'HEAD:.env.md').trim()));
});

test('reconcile: a full load marks deleted documents and their edges gone; a document that is only unread never is', async () => {
  const c = acme();
  const sink = memorySink();
  await loadAll({ roots: [c.api] }, sink);
  commit(c.api, 'remove the ADR and the runbook', { 'docs/adr/0004-pin-encryption-service.md': null, 'docs/runbook.md': null });
  await loadAll({ roots: [c.api] }, sink);
  assert.deepEqual(sink.gone('doc'), ['local/acme-api:docs/adr/0004-pin-encryption-service.md', 'local/acme-api:docs/runbook.md']);
  assert.deepEqual(sink.gone('edge'), ['documents|local/acme-api:docs/adr/0004-pin-encryption-service.md|jira:ACME-5']);
  assert.equal(sink.rows('doc').length, 8, 'rows stay (gone is a mark, not a delete)');
});

test('partial never deletes: with a document cap smaller than the tree, nothing is marked gone and a limit item says so', async () => {
  const c = acme();
  const sink = memorySink();
  await loadAll({ roots: [c.api] }, sink);
  commit(c.api, 'drop a doc', { 'docs/setup.md': null });
  const r = await loadAll({ roots: [c.api], maxDocs: 3 }, sink);
  assert.deepEqual(sink.gone('doc'), []);
  assert.equal(r.runs[0]!.fetched, 3);
  assert.deepEqual(r.runs[0]!.openItems.map((o) => o.class), ['limit']);
  assert.match(r.runs[0]!.openItems[0]!.text, /the first 3 by path were loaded, \d+ left out, starting at /);
  assert.match(r.runs[0]!.openItems[0]!.needs!, /sources\.docs\.max_docs/);
});

test('documents whose text was cut are named in one limit item of the repository', async () => {
  const c = acme();
  commit(c.api, 'a long doc', { 'docs/long.md': `# Long\n\n${'word '.repeat(4000)}\n` });
  const r = await loadAll({ roots: [c.api], maxTextBytes: 4096 }, memorySink());
  const item = r.runs[0]!.openItems.find((o) => o.subject.startsWith('docs-text:'))!;
  assert.equal(item.class, 'limit');
  assert.match(item.text, /docs\/long\.md/);
  assert.match(item.needs!, /sources\.docs\.max_text_bytes/);
});

test('watermark: an unchanged default branch reads nothing; a new commit reads again; a failed read leaves the watermark', async () => {
  const c = acme();
  const wm = memoryWatermarks(), sink = memorySink();
  const first = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.equal(first.runs[0]!.fetched, 8);
  const batches = sink.batches.length;
  const idle = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.deepEqual([idle.runs[0]!.fetched, idle.runs[0]!.written], [0, { added: 0, changed: 0, same: 0 }]);
  assert.equal(sink.batches.length, batches);
  commit(c.api, 'a new doc', { 'docs/new.md': '# New\n\nACME-50\n' });
  const next = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.equal(next.runs[0]!.fetched, 9);
  assert.deepEqual(next.runs[0]!.written, { added: 2, changed: 0, same: 14 }, 'the new document and its edge are added, the other 8 documents and 6 edges are the same');
  const forced = await loadAll({ roots: [c.api], watermarks: wm, full: true }, sink);
  assert.equal(forced.runs[0]!.fetched, 9);
});

test('a clone whose refs cannot be listed reads nothing and marks nothing gone', async () => {
  const c = acme();
  const sink = memorySink();
  await loadAll({ roots: [c.api] }, sink);
  const real = recordingExec(c.root), before = dump(sink);
  const r = await loadAll({ roots: [c.api], full: true, exec: async (cwd, args, o) => { if (args.includes('for-each-ref')) throw new Error('corrupt'); return real(cwd, args, o); } }, sink);
  assert.deepEqual(r.runs[0]!.errors, ['refs: git could not list the refs of the clone']);
  assert.equal(dump(sink), before);
  assert.deepEqual(sink.gone('doc'), []);
});

test('lastModified can be switched off; an exec that cannot run the log leaves last_modified out and says so', async () => {
  const c = acme();
  const off = await loadAll({ roots: [c.api], lastModified: false });
  assert.ok(off.sink.rows('doc').every((d) => d.last_modified === undefined));
  const real = recordingExec(c.root);
  const failing = async (cwd: string, args: readonly string[], o?: Parameters<typeof real>[2]) => { if (args.includes('--name-only')) throw new Error('no log'); return real(cwd, args, o); };
  const r = await loadAll({ roots: [c.api], exec: failing });
  assert.ok(r.sink.rows('doc').every((d) => d.last_modified === undefined));
  assert.deepEqual(r.runs[0]!.openItems.map((o) => o.class), ['gap']);
  assert.equal(r.runs[0]!.fetched, 8);
});

test('read-only and any folder: every git call is a local read under the given folder; determinism across two loads', async () => {
  const c = acme();
  const exec = recordingExec(c.root);
  const a = await loadAll({ roots: [c.root], exec }), b = await loadAll({ roots: [c.root] });
  assert.equal(dump(a.sink), dump(b.sink));
  assert.ok(exec.calls.length > 5 && exec.calls.every((k) => k.cwd.startsWith(c.root)));
  const again = await loadAll({ roots: [c.root] }, a.sink);
  assert.ok(again.runs.every((r) => r.written.added === 0 && r.written.changed === 0));
});

test('an empty repository and a repository without documents load without error and mark previous documents gone', async () => {
  const root = tmp(), empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q', '-b', 'main');
  const sink = memorySink();
  await sink.put('doc', [{ v: 1, kind: 'doc', id: 'local/empty:old.md', src: { system: 'docs' }, repo: 'local/empty', path: 'old.md', doc_kind: 'other' }], { seen: '2026-01-01T00:00:00.000Z', source: 'docs', unit: 'local/empty', complete: false });
  const r = await loadAll({ roots: [root] }, sink);
  assert.deepEqual([r.runs[0]!.fetched, r.runs[0]!.errors], [0, []]);
  assert.deepEqual(sink.gone('doc'), ['local/empty:old.md']);
});
