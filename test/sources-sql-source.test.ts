// The sql source on real clones: objects and database links from a .sqlproj, what another repository's code uses, the branch setting, gone marks that touch only this source's rows,
// and the open items for what cannot be known.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSqlSource } from '../lib/sources/sql/source.ts';
import type { SqlSourceOptions } from '../lib/sources/sql/source.ts';
import { createOpenapiSource } from '../lib/sources/openapi/index.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { commit, git, makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

const PROJ = '<Project><ItemGroup><Build Include="Tables\\Orders.sql"/><Build Include="Tables\\Application.sql"/><Build Include="Procs\\usp_Place.sql"/><Build Include="Missing.sql"/></ItemGroup></Project>';
const DB = {
  'db/Shop.sqlproj': PROJ,
  'db/Tables/Orders.sql': '\ufeffCREATE TABLE [dbo].[Shop_Orders] (id int)',
  'db/Tables/Application.sql': 'CREATE TABLE dbo.Application (id int)',
  'db/Procs/usp_Place.sql': 'CREATE PROCEDURE dbo.usp_Place AS BEGIN INSERT dbo.Shop_Orders DEFAULT VALUES; SELECT * FROM dbo.Nowhere; EXEC(@q) END',
  'db/Scripts/loose.sql': 'CREATE TABLE dbo.NotBuilt (id int)',
};
const APP = {
  'src/Place.cs': 'var x = "usp_Place"; var y = "Application";',
  'src/Context.cs': 'b.ToTable("Application");',
  'src/Report.cs': 'var q = "select id from dbo.Shop_Orders";',
  'src/PlaceTests.cs': 'var t = "DELETE FROM dbo.Shop_Orders";',
};

function world(): { root: string; db: string; app: string; project: string } {
  const root = tmp(), db = newRepo(root, 'shop-db', DB), app = newRepo(root, 'shop-app', APP);
  return { root, db, app, project: path.join(db, 'db/Shop.sqlproj') };
}
async function run(o: SqlSourceOptions, sink: MemorySink = memorySink()) {
  const source = createSqlSource(o), ctx = makeCtx(), runs = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, runs, items: runs.flatMap((r) => r.openItems) };
}
const short = (id: string): string => (id.includes('#') ? id.slice(id.indexOf('#') + 1) : id.slice(id.lastIndexOf('/') + 1));
const edges = (sink: MemorySink): string[] => sink.rows('edge').map((e) => `${short(e.from as string)} ${short(e.to as string)} ${(e.evidence as Array<{ kind: string }>).map((v) => v.kind).join('+')} ${e.confidence}`).sort();

test('objects of the listed files only, database links, and what the other repository uses', async () => {
  const w = world(), { sink, items } = await run({ roots: [w.root], projects: [w.project], scanClients: true });
  assert.deepEqual(problems(sink), []);
  assert.deepEqual(sink.rows('data_object').map((r) => `${r.object_kind} ${r.full_name} ${r.file}`).sort(), ['procedure dbo.usp_Place db/Procs/usp_Place.sql', 'table dbo.Application db/Tables/Application.sql', 'table dbo.Shop_Orders db/Tables/Orders.sql']);
  assert.match(sink.rows('data_object')[0]?.id ?? '', /shop-db:db\/Shop\.sqlproj#dbo\./);
  assert.deepEqual(edges(sink), [
    'dbo.usp_place dbo.shop_orders sql_write deterministic',
    'shop-app dbo.application ef_mapping declared',
    'shop-app dbo.shop_orders sql_read inferred',
    'shop-app dbo.usp_place name_literal inferred',
  ]);
  const text = items.map((i) => `${i.class} ${i.text}`).join('\n');
  assert.match(text, /unverified 1 module\(s\) run dynamic SQL.*dbo\.usp_Place/);
  assert.match(text, /gap 1 name\(s\) used by modules are not objects of the project: dbo\.Nowhere \(1\)/);
  assert.match(text, /gap The project lists 1 file\(s\) that are not there: Missing\.sql/);
  assert.match(text, /too common to link from a bare string: Application/);
});

test('without scan_clients no code is read', async () => {
  const w = world(), { sink } = await run({ roots: [w.root], projects: [w.project] });
  assert.deepEqual(edges(sink), ['dbo.usp_place dbo.shop_orders sql_write deterministic']);
});

test('the branch setting reads that branch of one repository, by id or name; a branch that is not there reads nothing and marks nothing gone', async () => {
  const w = world(), sink = memorySink();
  await run({ roots: [w.root], projects: [w.project], scanClients: true }, sink);
  git(w.app, 'checkout', '-q', '-b', 'next');
  commit(w.app, 'next', { 'src/Place.cs': null, 'src/Report.cs': 'var q = "DELETE FROM dbo.Shop_Orders";' });
  git(w.app, 'checkout', '-q', 'main');
  const before = await run({ roots: [w.root], projects: [w.project], scanClients: true }, memorySink());
  assert.ok(edges(before.sink).includes('shop-app dbo.shop_orders sql_read inferred'), 'the default branch without the setting');
  const bad = await run({ roots: [w.root], projects: [w.project], scanClients: true, branches: { 'shop-app': 'nope', other: 'main' } }, sink);
  assert.deepEqual(sink.gone('edge'), []);
  assert.match(bad.items.map((i) => i.text).join('\n'), /code was not scanned for database use: the branch nope of sources\.sql\.branches is not in the clone/);
  assert.equal(bad.runs.find((r) => r.unit.endsWith('shop-app'))?.complete, false);
  assert.ok(bad.items.some((i) => i.subject === 'sources.sql.branches:other'));
  const next = await run({ roots: [w.root], projects: [w.project], scanClients: true, branches: { 'SHOP-APP': 'next' } }, sink);
  assert.ok(edges(next.sink).includes('shop-app dbo.shop_orders sql_write inferred'));
  assert.deepEqual(sink.gone('edge').map(short), ['dbo.usp_place'], 'what the branch no longer uses');
});

test('a dropped object and its links are marked gone; a project that cannot be read marks nothing gone', async () => {
  const w = world(), sink = memorySink(), o = { roots: [w.root], projects: [w.project], scanClients: true };
  await run(o, sink);
  commit(w.db, 'drop', { 'db/Shop.sqlproj': PROJ.replace('<Build Include="Procs\\usp_Place.sql"/>', '') });
  await run(o, sink);
  assert.deepEqual(sink.gone('data_object').map(short), ['dbo.usp_place']);
  assert.deepEqual(sink.gone('edge').map((id) => id.split('|').slice(1).map(short).join(' ')).sort(), ['dbo.usp_place dbo.shop_orders', 'shop-app dbo.usp_place']);
  const again = memorySink();
  await run(o, again);
  const missing = await run({ ...o, branches: { 'shop-db': 'nope' } }, again);
  assert.deepEqual([...again.gone('data_object'), ...again.gone('edge')], []);
  assert.equal(missing.runs.find((r) => r.unit.startsWith('project:'))?.complete, false);
  assert.match(missing.items.map((i) => i.text).join('\n'), /database project was not read: the branch nope/);
  const outside = await run({ roots: [w.root], projects: [path.join(tmp(), 'x/Y.sqlproj')] });
  assert.match(outside.items[0]?.text ?? '', /not inside a clone/);
  assert.equal(outside.items[0]?.subject, 'x/Y.sqlproj', 'no folder of the machine in the subject');
});

test('the openapi source leaves the edges of the sql source alone', async () => {
  const w = world(), sink = memorySink();
  await run({ roots: [w.root], projects: [w.project], scanClients: true }, sink);
  commit(w.db, 'spec', { 'openapi.json': JSON.stringify({ openapi: '3.1.0', paths: { '/api/orders': { get: {} } } }) });
  const source = createOpenapiSource({ roots: [w.root], specs: [path.join(w.db, 'openapi.json')], scanClients: true }), ctx = makeCtx(), units = await source.plan(ctx);
  assert.ok(units.some((u) => u.label === 'shop-app'));
  for (const u of units) await source.load(u, sink, ctx);
  assert.deepEqual(sink.gone('edge'), []);
});

test('config: sources.sql is checked, and a branch name is a branch name', () => {
  const ok = parseSourcesConfig({ sources: { sql: { projects: ['a/B.sqlproj'], default_schema: 'dbo', scan_clients: true, max_scan_files: 5, max_file_bytes: 2048, branches: { api: 'chore/next' }, roots: ['r'] } } });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.sources.sql, { projects: ['a/B.sqlproj'], defaultSchema: 'dbo', scanClients: true, maxScanFiles: 5, maxFileBytes: 2048, branches: { api: 'chore/next' }, roots: ['r'] });
  for (const bad of [{}, { projects: [] }, { projects: ['x.sql'] }, { projects: ['a.sqlproj'], branches: { a: '--upload-pack=x' } }, { projects: ['a.sqlproj'], branches: ['x'] }, { projects: ['a.sqlproj'], default_schema: 'a b' }, { projects: ['a.sqlproj'], extra: 1 }])
    assert.ok(parseSourcesConfig({ sources: { sql: bad } }).problems.length > 0, JSON.stringify(bad));
});
