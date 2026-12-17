// lib/sources/catalog/source.ts: the refusals and limits of the catalog source on real temporary repositories and files: files that are missing, links, too big or damaged,
// descriptors declared twice, owners GitHub would not accept, git that fails part of the way, SBOM duplicates and caps, and edge files that merge, truncate or are partly refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCatalogSource } from '../lib/sources/catalog/index.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import type { GitExec } from '../lib/sources/git/exec.ts';
import type { HistoryRowDraft, Source, SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { makeCtx, newRepo, tmp } from './sources-git-kit.ts';

const ctx = makeCtx();
async function runAll(source: Source, sink: MemorySink = memorySink()): Promise<{ runs: SourceRun[]; sink: MemorySink }> {
  const runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { runs, sink };
}
const unitRun = (runs: SourceRun[], unit: string): SourceRun => runs.find((r) => r.unit === unit) as SourceRun;
const gaps = (r: SourceRun): string[] => r.openItems.map((i) => `${i.class}: ${i.text}`);
const put = (p: string, text: string): string => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const COMPONENT = (name: string, extra = ''): string => `apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: ${name}\nspec:\n  type: service\n  owner: team-a\n${extra}`;
const bom = (components: unknown[], extra: object = {}): string => JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components, ...extra });
const lib = (name: string, version?: string) => ({ type: 'library', name, ...(version ? { version } : {}), purl: `pkg:npm/${name}${version ? `@${version}` : ''}` });
const row = (id: string, system: string): HistoryRowDraft => ({ v: 1, kind: 'edge', id, src: { system, tenant: 'local', native_id: 'x' } } as never);

test('descriptor files: a missing path, a folder, a link and a too-big file each leave an open item and block the sweep; a readable one still loads', async () => {
  const d = tmp(), good = put(path.join(d, 'good.yaml'), COMPONENT('svc-a', '  system: shop\n  subcomponentOf: component:parent\n'));
  fs.mkdirSync(path.join(d, 'folder'));
  fs.symlinkSync(good, path.join(d, 'link.yaml'));
  const big = put(path.join(d, 'big.yaml'), `# ${'x'.repeat(1024 * 1024 + 1)}\n`);
  const sink = memorySink();
  await sink.put('edge', [{ ...row('uses|a|b', 'catalog'), src: { system: 'catalog', tenant: 'local', native_id: 'files' } } as never], { seen: 'x', source: 'catalog', unit: 'local/files', complete: false });
  const { runs } = await runAll(createCatalogSource({ roots: [], files: [good, path.join(d, 'missing.yaml'), path.join(d, 'folder'), path.join(d, 'link.yaml'), big, good] }), sink);
  const r = unitRun(runs, 'local/files');
  assert.equal(r.openItems.filter((i) => i.class === 'gap').length, 4);
  assert.match(gaps(r).join('\n'), /does not exist or cannot be read/);
  assert.match(gaps(r).join('\n'), /Not a regular file, or over 1 MiB/);
  assert.ok(sink.rows('edge').some((e) => e.id.startsWith('in|catalog:component:default/svc-a|catalog:system:default/shop')));
  assert.deepEqual(sink.gone('edge'), []);
});
test('an unreadable descriptor file is reported, not thrown', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const d = tmp(), f = put(path.join(d, 'locked.yaml'), COMPONENT('svc-a'));
  fs.chmodSync(f, 0);
  const { runs } = await runAll(createCatalogSource({ roots: [], files: [f] }));
  fs.chmodSync(f, 0o644);
  assert.match(gaps(unitRun(runs, 'local/files')).join(), /cannot be read/);
});
test('a damaged descriptor is a gap with its file; the same entity in a clone and in a file is a conflict and both relations are kept', async () => {
  const root = tmp(), d = tmp();
  newRepo(root, 'orders', { 'README.md': '# a\n', 'catalog-info.yaml': COMPONENT('twin') });
  const b = put(path.join(d, 'b.yaml'), COMPONENT('twin', '  system: shop\n')), bad = put(path.join(d, 'c.yaml'), 'kind: [unterminated\n  - : :\n');
  const { runs, sink } = await runAll(createCatalogSource({ roots: [root], files: [b, bad] }));
  const r = unitRun(runs, 'local/files');
  assert.ok(r.openItems.some((i) => i.class === 'conflict' && /declared in more than one place/.test(i.text)));
  assert.ok(sink.rows('edge').some((e) => e.id.startsWith('in|catalog:component:default/twin|catalog:system')));
  assert.ok(r.openItems.some((i) => i.class === 'gap' && i.text.includes('c.yaml')));
});
test('a descriptor inside a clone ties to that clone and its row names the repository path', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# a\n' });
  const f = put(path.join(repo, 'extra', 'catalog.yaml'), COMPONENT('inside'));
  const { runs, sink } = await runAll(createCatalogSource({ roots: [root], files: [f], sbom: [put(path.join(repo, 'docs', 'my.sbom'), bom([lib('left-pad', '1.0.0')]))] }));
  const id = runs[0]?.unit as string;
  assert.ok(sink.rows('edge').some((e) => e.id === `in|catalog:component:default/inside|${id}`));
  assert.ok(sink.rows('edge').some((e) => e.id === `pins|${id}|npm:left-pad`));
  assert.match(JSON.stringify(sink.rows('edge').find((e) => e.id.startsWith('in|catalog:component:default/inside'))?.evidence), /orders:extra\/catalog\.yaml|extra\/catalog\.yaml/);
});
test('a clone: a descriptor over 1 MiB is skipped with a limit item, more than 50 descriptors are capped, CODEOWNERS over 1 MiB is not read', async () => {
  const root = tmp(), files: Record<string, string> = { 'README.md': '# a\n', 'big/catalog-info.yaml': `# ${'x'.repeat(1024 * 1024 + 1)}\n`, '.github/CODEOWNERS': `# ${'y'.repeat(1024 * 1024 + 1)}\n* @acme/team\n` };
  for (let i = 0; i < 52; i++) files[`svc${String(i).padStart(2, '0')}/catalog-info.yaml`] = COMPONENT(`svc-${i}`);
  newRepo(root, 'orders', files);
  const { runs } = await runAll(createCatalogSource({ roots: [root] }));
  const t = gaps(runs[0] as SourceRun).join('\n');
  assert.match(t, /1 descriptor file\(s\) over 1 MiB were not read \(first: big\/catalog-info\.yaml\)/);
  assert.match(t, /53|52 descriptor files; the first 50/);
  assert.match(t, /\.github\/CODEOWNERS is over 1 MiB and was not read/);
});
test('CODEOWNERS: an owner GitHub would not accept is a gap; edges the git source already keeps are not written twice', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# a\n', 'CODEOWNERS': '* notanowner @acme/platform\n/docs/ @acme/docs\n', 'docs/a.md': 'x' });
  const probe = await runAll(createCatalogSource({ roots: [root] }));
  const id = probe.runs[0]?.unit as string;
  assert.match(gaps(probe.runs[0] as SourceRun).join(), /"notanowner" is not an owner GitHub accepts/);
  const sink = memorySink();
  await sink.put('edge', [row(`owns|owner:@acme/platform|${id}`, 'git')], { seen: 'x', source: 'git', unit: id, complete: false });
  const { sink: out } = await runAll(createCatalogSource({ roots: [root] }), sink);
  assert.equal(out.rows('edge').filter((e) => e.src.system === 'catalog' && e.id === `owns|owner:@acme/platform|${id}`).length, 0);
  assert.ok(out.rows('edge').some((e) => e.id === `owns|owner:@acme/docs|${id}`));
  assert.ok(repo);
});
test('a clone whose git fails part of the way reports it and sweeps nothing', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# a\n', 'catalog-info.yaml': COMPONENT('svc-a') });
  const off = new Set<string>();
  const exec: GitExec = async (cwd, args, o) => { const sub = args.find((a) => !a.startsWith('-') && !a.startsWith('core.') && !a.startsWith('commit.')) as string; if (off.has(sub)) throw new Error(`git ${sub} failed`); return nodeGitExec(cwd, args, o); };
  const source = createCatalogSource({ roots: [root], exec });
  const sink = memorySink();
  const units = await source.plan(ctx);
  const repoUnit = units.find((u) => u.id !== 'sbom') as { id: string; label: string };
  off.add('cat-file');
  const noBlobs = await source.load(repoUnit, sink, ctx);
  assert.match(noBlobs.errors.join(), /files: git cat-file failed/);
  const sbomA = await source.load({ id: 'sbom', label: 's' }, sink, ctx);
  assert.deepEqual(sbomA.errors, []);
  off.delete('cat-file'); off.add('ls-tree');
  const noTree = await source.load(repoUnit, sink, ctx);
  assert.match(noTree.errors.join(), /tree: the file list/);
  const sbomB = await source.load({ id: 'sbom', label: 's' }, sink, ctx);
  assert.match(sbomB.errors.join(), /the file list of the default branch could not be read/);
  off.delete('ls-tree'); off.add('for-each-ref');
  assert.equal((await source.load(repoUnit, sink, ctx)).fetched, 0);
  assert.deepEqual((await source.load({ id: 'sbom', label: 's' }, sink, ctx)).errors, []);
  off.clear();
  await assert.rejects(source.load({ id: 'not/planned', label: 'x' }, sink, ctx), /not in the plan/);
  assert.ok(repo);
});
test('SBOM: unreadable and damaged files are gaps; a tree file that is not CycloneDX is ignored; the same file named twice is read once; services and missing purls are noted', async () => {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# a\n', 'bom.json': bom([lib('a', '1.0.0')]), 'x.cdx.json': '{"not":"cyclonedx"}', 'y.bom.json': '{broken' });
  const d = tmp(), outside = put(path.join(d, 'ext.json'), bom([lib('ext'), { type: 'library', name: 'nopurl' }], { services: [{ name: 's1' }, { name: 's2' }] }));
  const notBom = put(path.join(d, 'plain.json'), '{"hello":1}');
  const { runs } = await runAll(createCatalogSource({ roots: [root], sbom: [path.join(repo, 'bom.json'), path.join(repo, 'bom.json'), path.join(d, 'gone.json'), notBom, outside] }));
  const r = unitRun(runs, 'sbom');
  const text = gaps(r).join('\n');
  assert.match(text, /gone\.json|does not exist/);
  assert.match(text, /plain\.json: not read: not a CycloneDX/);
  assert.match(text, /y\.bom\.json: not read: invalid JSON/);
  assert.doesNotMatch(text, /x\.cdx\.json/);
  assert.ok(r.excluded.some((x) => /1 component\(s\) without a package URL/.test(x)));
  assert.ok(r.excluded.some((x) => /2 service entries noted/.test(x)));
});
test('SBOM: more than 5 SBOM-like files in a clone are capped; what the git source already pins or knows as a package is not written again; a component without a version still pins', async () => {
  const root = tmp(), files: Record<string, string> = { 'README.md': '# a\n', 'bom.json': bom([lib('shared', '2.0.0'), lib('fresh')]) };
  for (let i = 0; i < 6; i++) files[`m${i}/bom.json`] = bom([lib(`dep${i}`, '1.0.0')]);
  newRepo(root, 'orders', files);
  const first = await runAll(createCatalogSource({ roots: [root] }));
  const id = first.runs[0]?.unit as string;
  assert.match(gaps(unitRun(first.runs, 'sbom')).join(), /7 SBOM-like files; the first 5 by path were read/);
  const sink = memorySink();
  await sink.put('edge', [row(`pins|${id}|npm:shared`, 'git')], { seen: 'x', source: 'git', unit: id, complete: false });
  await sink.put('package', [{ ...row('npm:shared', 'git'), kind: 'package' } as never], { seen: 'x', source: 'git', unit: id, complete: false });
  const second = await runAll(createCatalogSource({ roots: [root] }), sink);
  assert.equal(second.sink.rows('edge').some((e) => e.id === `pins|${id}|npm:shared` && e.src.system === 'catalog'), false);
  assert.equal(second.sink.rows('package').filter((p) => p.id === 'npm:shared' && p.src.system === 'catalog').length, 0);
  assert.ok(second.sink.rows('edge').some((e) => e.id === `pins|${id}|npm:fresh` && JSON.stringify(e.evidence).includes('bom.json@')));
});
test('SBOM: a document over the component limit says it was cut', async () => {
  const d = tmp(), f = put(path.join(d, 'huge.json'), bom(Array.from({ length: 50_001 }, (_, i) => ({ type: 'library', name: `p${i}`, purl: `pkg:npm/p${i}@1` }))));
  const { runs } = await runAll(createCatalogSource({ roots: [], sbom: [f] }));
  assert.match(gaps(unitRun(runs, 'sbom')).join(), /over the component or dependency limit/);
});
test('edge files: refused lines are listed, a missing file blocks the sweep, over 20000 edges are cut, and the same edge from two sources merges evidence and keeps the stronger confidence', async () => {
  const d = tmp(), line = (o: object) => JSON.stringify({ v: 1, type: 'uses', confidence: 'inferred', source: 'otel', ...o });
  const a = put(path.join(d, 'a.jsonl'), [line({ from: 'svc:a', to: 'svc:b', evidence: 'trace 1' }), line({ from: 'svc:a', to: 'svc:b', evidence: 'trace 1', source: 'otel' }), line({ from: 'svc:a', to: 'svc:b', confidence: 'declared', source: 'appmap' }), 'not json', line({ from: 'svc:a', to: 'svc:a' })].join('\n'));
  const e2 = [1, 2, 3, 4, 5, 6, 7].map((n) => line({ from: 'svc:m', to: 'svc:n', evidence: `e${n}` })).join('\n');
  const b = put(path.join(d, 'b.jsonl'), e2);
  const { runs, sink } = await runAll(createCatalogSource({ roots: [], edgeFiles: [a, b, path.join(d, 'none.jsonl')] }));
  const r = unitRun(runs, 'edge_files');
  assert.match(gaps(r).join('\n'), /2 line\(s\) of the edge file were refused/);
  const merged = sink.rows('edge').find((e) => e.id === 'uses|svc:a|svc:b');
  assert.equal(merged?.confidence, 'declared');
  assert.equal(((merged?.evidence ?? []) as unknown[]).length, 2);
  assert.equal(((sink.rows('edge').find((e) => e.id === 'uses|svc:m|svc:n')?.evidence ?? []) as unknown[]).length, 5);
  const huge = put(path.join(d, 'huge.jsonl'), Array.from({ length: 20_001 }, (_, i) => line({ from: `n${i}`, to: 'hub' })).join('\n'));
  const cut = await runAll(createCatalogSource({ roots: [], edgeFiles: [huge] }));
  assert.match(gaps(unitRun(cut.runs, 'edge_files')).join(), /More than 20000 edges/);
});
