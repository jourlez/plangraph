// The catalog source end to end on a temporary git repository: a Backstage descriptor, CODEOWNERS and a CycloneDX SBOM in the default branch, an SBOM and an edge file outside it.
// Idempotent reruns, rows marked gone when the files stop saying it, and the hand-over with the git source (which also writes pins and owns edges).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCatalogSource } from '../lib/sources/catalog/index.ts';
import { createGitSource } from '../lib/sources/git/source.ts';
import type { Source } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { commit, makeCtx, newRepo, personOf, problems, tmp } from './sources-git-kit.ts';

const DESCRIPTOR = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: orders-api
spec:
  type: service
  owner: group:default/team-a
  system: shop
  providesApis: [orders-api]
  consumesApis: [payments-api]
  dependsOn:
    - resource:orders-db
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: orders-api
spec:
  owner: team-a
`;
const CODEOWNERS = `* @acme/platform
/src/ @acme/orders ana@acme.example @ana
/docs/ @acme/docs
`;
const BOM = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [
  { type: 'library', 'bom-ref': 'x', name: 'express', version: '4.18.2', purl: 'pkg:npm/express@4.18.2' },
  { type: 'library', 'bom-ref': 'y', name: 'accepts', version: '1.3.8', purl: 'pkg:npm/accepts@1.3.8' },
  { type: 'library', 'bom-ref': 'z', name: 'Json', version: '13.0.3', purl: 'pkg:nuget/Newtonsoft.Json@13.0.3' },
], dependencies: [{ ref: 'x', dependsOn: ['y'] }], services: [{ name: 'svc' }] });
const FILES = { 'README.md': '# a\n', 'catalog-info.yaml': DESCRIPTOR, '.github/CODEOWNERS': CODEOWNERS, 'src/a.ts': 'x', 'src/b.ts': 'x', 'docs/guide.md': '# g\n', 'bom.json': BOM, 'package.json': '{"name":"a"}' };

async function run(source: Source, sink: MemorySink): Promise<Array<Awaited<ReturnType<Source['load']>>>> {
  const ctx = makeCtx(), out = [];
  for (const u of await source.plan(ctx)) out.push(await source.load(u, sink, ctx));
  return out;
}
const sum = (runs: Array<{ written: { added: number; changed: number; same: number } }>, k: 'added' | 'changed' | 'same'): number => runs.reduce((n, r) => n + r.written[k], 0);
const edges = (sink: MemorySink, type: string): string[] => sink.rows('edge').filter((e) => e.type === type).map((e) => `${e.id as string} ${e.confidence as string}`).sort();

test('descriptor, CODEOWNERS and SBOM of a clone become declared edges, package rows and pins', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', FILES);
  const sink = memorySink(), runs = await run(createCatalogSource({ roots: [root] }), sink);
  assert.deepEqual(problems(sink), []);
  assert.deepEqual(runs.map((r) => r.unit.split('/').pop()), ['orders', 'sbom']);
  const id = runs[0]?.unit as string;
  assert.ok(id.endsWith('orders'), id);
  const ent = (k: string, n: string): string => `catalog:${k}:default/${n}`;
  assert.deepEqual(edges(sink, 'in'), [
    `in|${ent('api', 'orders-api')}|${id} declared`, `in|${ent('api', 'orders-api')}|${ent('component', 'orders-api')} declared`,
    `in|${ent('component', 'orders-api')}|${ent('system', 'shop')} declared`, `in|${ent('component', 'orders-api')}|${id} declared`,
  ].sort());
  assert.deepEqual(edges(sink, 'uses'), [
    `uses|${ent('component', 'orders-api')}|${ent('api', 'payments-api')} declared`, `uses|${ent('component', 'orders-api')}|${ent('resource', 'orders-db')} declared`, 'uses|npm:express|npm:accepts declared',
  ].sort());
  const owns = edges(sink, 'owns');
  assert.ok(owns.includes(`owns|owner:group:default/team-a|${ent('component', 'orders-api')} declared`));
  assert.ok(owns.includes(`owns|owner:group:default/team-a|${ent('api', 'orders-api')} declared`));
  assert.ok(owns.includes(`owns|owner:@acme/orders|${id} declared`) && owns.includes(`owns|owner:@acme/platform|${id} declared`) && owns.includes(`owns|owner:@acme/docs|${id} declared`));
  assert.ok(owns.includes(`owns|${personOf('ana@acme.example')}|${id} declared`) && owns.includes(`owns|${personOf('@ana'.slice(1))}|${id} declared`));
  const team = sink.rows('edge').find((e) => e.id === `owns|owner:@acme/orders|${id}`);
  assert.deepEqual(team?.evidence, [{ kind: 'codeowners', ref: '.github/CODEOWNERS:/src/', weight: 2 }]);
  assert.deepEqual(edges(sink, 'pins'), [`pins|${id}|npm:accepts declared`, `pins|${id}|npm:express declared`, `pins|${id}|nuget:Newtonsoft.Json declared`]);
  assert.deepEqual(sink.rows('package').map((p) => p.id), ['npm:accepts', 'npm:express', 'nuget:Newtonsoft.Json']);
  const pin = sink.rows('edge').find((e) => e.id === `pins|${id}|npm:express`);
  assert.deepEqual(pin?.evidence, [{ kind: 'sbom', ref: 'bom.json@4.18.2', weight: 1 }]);
  assert.ok(runs[1]?.excluded.some((x) => /1 service entry noted/.test(x)));
  assert.ok(repo);
});

test('a second run changes nothing; a removed descriptor, CODEOWNERS rule and dependency mark their edges gone', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', FILES), sink = memorySink();
  const first = await run(createCatalogSource({ roots: [root] }), sink), again = await run(createCatalogSource({ roots: [root] }), sink);
  assert.ok(sum(first, 'added') > 10);
  assert.equal(sum(again, 'added') + sum(again, 'changed'), 0);
  assert.equal(sum(again, 'same'), sum(first, 'added'));
  assert.deepEqual(sink.gone('edge'), []);
  commit(repo, 'drop', { 'catalog-info.yaml': null, '.github/CODEOWNERS': '* @acme/platform\n', 'bom.json': JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [{ type: 'library', name: 'express', purl: 'pkg:npm/express@4.18.2' }] }) });
  const third = await run(createCatalogSource({ roots: [root] }), sink);
  assert.equal(sum(third, 'added'), 0);
  const gone = sink.gone('edge');
  const id = third[0]?.unit as string;
  for (const g of [`in|catalog:component:default/orders-api|${id}`, 'uses|npm:express|npm:accepts', `pins|${id}|npm:accepts`, `pins|${id}|nuget:Newtonsoft.Json`, `owns|owner:@acme/orders|${id}`, `owns|owner:@acme/docs|${id}`, `owns|owner:group:default/team-a|catalog:api:default/orders-api`]) assert.ok(gone.includes(g), g);
  assert.ok(!gone.includes(`pins|${id}|npm:express`) && !gone.includes(`owns|owner:@acme/platform|${id}`));
  const fourth = await run(createCatalogSource({ roots: [root] }), sink);
  assert.equal(sum(fourth, 'added') + sum(fourth, 'changed'), 0);
});

test('settings files, sbom and edge_files: outside the clones; an SBOM outside has packages but nothing to pin; an edge file is read as written; a vanished edge goes gone', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# a\n' }), out = tmp();
  const desc = path.join(out, 'catalog-info.yml'), bom = path.join(out, 'sbom.json'), ef = path.join(out, 'runtime.jsonl'), inRepoBom = path.join(repo, 'build', 'orders.cdx.json');
  fs.writeFileSync(desc, DESCRIPTOR); fs.writeFileSync(bom, BOM);
  fs.mkdirSync(path.dirname(inRepoBom), { recursive: true }); fs.writeFileSync(inRepoBom, BOM);
  const line = (from: string, to: string, extra: object = {}): string => JSON.stringify({ v: 1, from, to, type: 'uses', evidence: 'calls seen', confidence: 'inferred', source: 'otel', ...extra });
  fs.writeFileSync(ef, `${line('azure:0000aaaa/web', 'azure:0000aaaa/api')}\n${line('azure:0000aaaa/web', 'azure:0000aaaa/db', { confidence: 'declared', source: 'appmap', evidence: '' })}\nnot json\n`);
  const sink = memorySink(), opts = { roots: [root], files: [desc], sbom: [bom, inRepoBom], edgeFiles: [ef] };
  const runs = await run(createCatalogSource(opts), sink);
  assert.deepEqual(problems(sink), []);
  assert.deepEqual(runs.map((r) => r.unit.split('/').pop()), ['orders', 'files', 'sbom', 'edge_files']);
  assert.deepEqual(edges(sink, 'uses').filter((e) => e.includes('azure:')), ['uses|azure:0000aaaa/web|azure:0000aaaa/api inferred', 'uses|azure:0000aaaa/web|azure:0000aaaa/db declared']);
  const api = sink.rows('edge').find((e) => e.id === 'uses|azure:0000aaaa/web|azure:0000aaaa/api');
  assert.deepEqual(api?.evidence, [{ kind: 'otel', ref: 'calls seen', weight: 1 }]);
  assert.deepEqual((sink.rows('edge').find((e) => e.id === 'uses|azure:0000aaaa/web|azure:0000aaaa/db')?.evidence), [{ kind: 'appmap', ref: 'edge_file', weight: 1 }]);
  assert.match(runs[3]?.openItems[0]?.text ?? '', /1 line\(s\) of the edge file were refused: line 3: not JSON/);
  const repoId = runs[0]?.unit as string;
  assert.deepEqual(edges(sink, 'pins').map((e) => e.split(' ')[0]), [`pins|${repoId}|npm:accepts`, `pins|${repoId}|npm:express`, `pins|${repoId}|nuget:Newtonsoft.Json`], 'only the SBOM inside the clone can pin');
  assert.ok(sink.rows('edge').some((e) => e.id === `owns|owner:group:default/team-a|catalog:component:default/orders-api`));
  // the second run is quiet
  const again = await run(createCatalogSource(opts), sink);
  assert.equal(sum(again, 'added') + sum(again, 'changed'), 0);
  // one edge leaves the file: gone; a missing file sweeps nothing
  fs.writeFileSync(ef, `${line('azure:0000aaaa/web', 'azure:0000aaaa/api')}\n`);
  await run(createCatalogSource(opts), sink);
  assert.deepEqual(sink.gone('edge').filter((e) => e.includes('azure:')), ['uses|azure:0000aaaa/web|azure:0000aaaa/db']);
  fs.rmSync(ef);
  const missing = await run(createCatalogSource(opts), sink);
  assert.match(missing[3]?.openItems[0]?.text ?? '', /does not exist/);
  assert.deepEqual(sink.gone('edge').filter((e) => e.includes('azure:')), ['uses|azure:0000aaaa/web|azure:0000aaaa/db'], 'an unreadable edge file does not wipe the edges it gave');
});

test('hostile and broken files are open items, not failures: an anchor in a descriptor, a link as the SBOM, an unknown CODEOWNERS handle, a bom.json that is not an SBOM', async () => {
  const root = tmp(), out = tmp();
  newRepo(root, 'bad', { 'catalog-info.yaml': 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: &a x\n', 'CODEOWNERS': '* nobody @ok/team\n', 'bom.json': '{"hello":1}', 'tools/other.cdx.json': 'not json' });
  const target = path.join(out, 'real.json'), link = path.join(out, 'link.json');
  fs.writeFileSync(target, BOM); fs.symlinkSync(target, link);
  const sink = memorySink(), runs = await run(createCatalogSource({ roots: [root], sbom: [link] }), sink);
  assert.deepEqual(problems(sink), []);
  const text = runs.flatMap((r) => r.openItems).map((i) => i.text).join(' | ');
  assert.match(text, /anchors and aliases/);
  assert.match(text, /"nobody" is not an owner/);
  assert.match(text, /Not a regular file/);
  assert.match(text, /not read: invalid JSON/);
  assert.ok(!/hello|bom\.json: not read/.test(text), 'a bom.json that is not CycloneDX is silently not an SBOM');
  assert.ok(sink.rows('edge').some((e) => e.id.startsWith('owns|owner:@ok/team|')));
  assert.equal(sink.rows('package').length, 0);
});

test('with the git source: the pins and owns edges the git source writes are not rewritten or swept by the catalog, and the catalog edges survive the git source sweep', async () => {
  const root = tmp();
  newRepo(root, 'orders', { 'README.md': '# a\n', 'CODEOWNERS': '* @acme/platform ana@acme.example\n', 'package.json': JSON.stringify({ name: 'orders', dependencies: { express: '^4.18.0' } }), 'bom.json': BOM });
  const sink = memorySink();
  const both = async (): Promise<{ git: number; cat: number }> => {
    const g = await run(createGitSource({ roots: [root] }), sink), c = await run(createCatalogSource({ roots: [root] }), sink);
    return { git: sum(g, 'added') + sum(g, 'changed'), cat: sum(c, 'added') + sum(c, 'changed') };
  };
  const first = await both(), second = await both();
  assert.ok(first.git > 0 && first.cat > 0);
  assert.deepEqual(second, { git: 0, cat: 0 }, 'a second full pass changes nothing in either source');
  assert.deepEqual(sink.gone('edge'), []);
  const id = (await sink.existingIds('edge', 'pins|')).find((e) => e.endsWith('|npm:express'))?.split('|')[1] as string;
  const pin = sink.rows('edge').find((e) => e.id === `pins|${id}|npm:express`);
  assert.equal(String(pin?.src?.system), 'git', 'a pin the manifests declare stays the git source\'s');
  assert.equal(String(sink.rows('edge').find((e) => e.id === `pins|${id}|npm:accepts`)?.src?.system), 'catalog');
  assert.ok(sink.rows('edge').some((e) => e.id === `owns|owner:@acme/platform|${id}`));
  assert.equal(sink.rows('edge').filter((e) => e.id === `owns|${personOf('ana@acme.example')}|${id}`).length, 1);
});

test('an empty repository and a repository without any catalog file write nothing and do not fail', async () => {
  const root = tmp(), empty = path.join(root, 'empty');
  fs.mkdirSync(empty); (await import('./sources-git-kit.ts')).git(empty, 'init', '-q', '-b', 'main');
  newRepo(root, 'plain', { 'README.md': '# p\n' });
  const sink = memorySink(), runs = await run(createCatalogSource({ roots: [root] }), sink);
  assert.deepEqual(runs.flatMap((r) => r.errors), []);
  assert.equal(sink.kinds().length, 0);
});
