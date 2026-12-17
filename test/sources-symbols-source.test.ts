// The symbols source on synthetic SCIP indexes (built in the test by test/helpers/scip-encode.ts) inside a temp git clone: rows, classification without `kind`, in-index implements edges
// and external names, members, caps, incremental reads, gone symbols, damaged files, the settings and the questions find, trace and impact answer over the real history sink.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildIndex, openIndex, INDEX_FILE } from '../src/db.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { find, impact, trace } from '../lib/history/query.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { buildSteps } from '../lib/sources/build.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { memoryWatermarks } from '../lib/sources/git/watermark.ts';
import { createSymbolsSource } from '../lib/sources/symbols/index.ts';
import type { SymbolsSourceOptions } from '../lib/sources/symbols/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { S, doc, index } from './helpers/scip-encode.ts';
import { makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

const EXT = 'scip-test nuget System.Runtime 8.0.0 System/IDisposable#';
const INDEX = index([
  doc('src/Orders/IOrderService.cs', [{ symbol: S('Acme/IOrderService#'), display: 'IOrderService', doc: ['Places orders.\n\n  Second line.'] }, { symbol: S('Acme/IOrderService#Place().') }], 'C#'),
  doc('src/Orders/OrderService.cs', [
    { symbol: S('Acme/OrderService#'), enclosing: S('Acme/'), rels: [{ symbol: S('Acme/IOrderService#'), impl: true }, { symbol: EXT, impl: true }, { symbol: S('Acme/Base#'), ref: true }, { symbol: 'local 3', impl: true }] },
    { symbol: S('Acme/OrderService#Place().'), rels: [{ symbol: S('Acme/IOrderService#Place().'), impl: true }] },
    { symbol: S('Acme/OrderService#Total.') }, { symbol: S('Acme/OrderService#Place().(qty)') }, { symbol: S('Acme/OrderService#[T]') }, { symbol: 'local 7' }, { symbol: S('Acme/') },
    { symbol: S('Acme/Version.') }, { symbol: S('Acme/Helpers/make().') },
  ], 'C#'),
]);
const names = (rows: ReadonlyArray<Record<string, unknown>>): string[] => rows.map((r) => `${r.symbol_kind}:${r.name}`).sort();

function fixture(): { root: string; repo: string; file: string; run(extra?: Partial<SymbolsSourceOptions>, sink?: ReturnType<typeof memorySink>): Promise<{ sink: ReturnType<typeof memorySink>; runs: Awaited<ReturnType<ReturnType<typeof createSymbolsSource>['load']>>[] }> } {
  const root = tmp(), repo = newRepo(root, 'orders', { 'README.md': '# orders\n' }), file = path.join(repo, 'obj', 'index.scip');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, INDEX);
  return {
    root, repo, file,
    async run(extra = {}, sink = memorySink()) {
      const source = createSymbolsSource({ roots: [root], indexes: [file], ...extra }), ctx = makeCtx(), runs = [];
      for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
      return { sink, runs };
    },
  };
}

test('rows: types, methods and terms that are not local, classified by suffix although no kind is set; parameters, type parameters, namespaces, locals and members left out', async () => {
  const f = fixture(), { sink, runs } = await f.run();
  assert.deepEqual(problems(sink), []);
  const rows = sink.rows('symbol');
  assert.deepEqual(names(rows), ['method:make', 'term:Version', 'type:IOrderService', 'type:OrderService']);
  const svc = rows.find((r) => r.name === 'OrderService');
  assert.equal(svc?.repo, 'local/orders');
  assert.equal(svc?.index, 'local/orders:obj/index.scip');
  assert.equal(svc?.id, `local/orders:obj/index.scip#${S('Acme/OrderService#')}`);
  assert.equal(svc?.file, 'src/Orders/OrderService.cs');
  assert.equal(svc?.language, 'C#');
  assert.equal(svc?.enclosing, S('Acme/'));
  assert.equal(rows.find((r) => r.name === 'IOrderService')?.documentation, 'Places orders. Second line.');
  assert.equal(runs.at(-1)?.fetched, 4);
});

test('members: with members on, methods and terms inside a type are kept and flagged', async () => {
  const f = fixture(), { sink } = await f.run({ members: true });
  assert.deepEqual(names(sink.rows('symbol')), ['method:Place', 'method:Place', 'method:make', 'term:Total', 'term:Version', 'type:IOrderService', 'type:OrderService']);
  assert.ok(sink.rows('symbol').filter((r) => r.member === true).length === 3);
  assert.deepEqual(problems(sink), []);
});

test('implements: an in-index target is an edge and a symbol name, an external target is a plain name without a row, a plain reference and a local are ignored', async () => {
  const f = fixture(), { sink } = await f.run();
  const svc = sink.rows('symbol').find((r) => r.name === 'OrderService');
  assert.deepEqual(svc?.implements, [S('Acme/IOrderService#'), 'System.Runtime:System/IDisposable#']);
  const edges = sink.rows('edge');
  assert.deepEqual(edges.map((e) => [e.type, (e.from as string).slice((e.from as string).indexOf('#') + 1), (e.to as string).slice((e.to as string).indexOf('#') + 1), e.confidence]), [['implements', S('Acme/OrderService#'), S('Acme/IOrderService#'), 'deterministic']]);
  assert.deepEqual(sink.rows('symbol').filter((r) => String(r.symbol).includes('IDisposable')), []);
  const withMembers = (await f.run({ members: true })).sink.rows('edge');
  assert.equal(withMembers.length, 2, 'method implements method');
});

test('an index outside every clone is local/indexes and has no repo', async () => {
  const root = tmp(), file = path.join(root, 'a.scip'); fs.writeFileSync(file, INDEX);
  const source = createSymbolsSource({ roots: [], indexes: [file] }), ctx = makeCtx(), sink = memorySink();
  for (const u of await source.plan(ctx)) await source.load(u, sink, ctx);
  const r = sink.rows('symbol')[0];
  assert.ok(String(r?.index).startsWith(`local/indexes:${file}`));
  assert.equal(r?.repo, undefined);
});

test('cap: max_symbols cuts (types first), says so in an open item, and the rows kept are stable', async () => {
  const f = fixture(), { sink, runs } = await f.run({ maxSymbols: 3 });
  assert.deepEqual(names(sink.rows('symbol')), ['method:make', 'type:IOrderService', 'type:OrderService']);
  const run = runs.at(-1);
  assert.equal(run?.expected, 4);
  assert.match(run?.openItems.map((i) => i.text).join(' ') ?? '', /4 symbols; the first 3/);
  assert.equal(run?.openItems[0]?.class, 'limit');
});

test('incremental: an unchanged index is skipped, a changed one is read again, a removed symbol is marked gone, and a second run changes nothing', async () => {
  const f = fixture(), wm = memoryWatermarks(), sink = memorySink();
  const first = await f.run({ watermarks: wm }, sink);
  assert.equal(first.runs.at(-1)?.fetched, 4);
  const source = createSymbolsSource({ roots: [f.root], indexes: [f.file], watermarks: wm }), ctx = makeCtx();
  const second = []; for (const u of await source.plan(ctx)) { second.push(await source.load(u, sink, ctx)); }
  assert.equal(second.at(-1)?.fetched, 0);
  assert.equal(source.unchanged('local/orders:obj/index.scip'), true);
  const full = await f.run({ watermarks: wm, full: true }, sink);
  assert.deepEqual(full.runs.at(-1)?.written, { added: 0, changed: 0, same: 5 }, 'a full read of the same content changes nothing');
  fs.writeFileSync(f.file, index([doc('src/Orders/IOrderService.cs', [{ symbol: S('Acme/IOrderService#') }], 'C#')]));
  const third = await f.run({ watermarks: wm }, sink);
  assert.equal(third.runs.at(-1)?.fetched, 1);
  assert.deepEqual(sink.gone('symbol').map((i) => i.slice(i.indexOf('#') + 1)).sort(), [S('Acme/Helpers/make().'), S('Acme/OrderService#'), S('Acme/Version.')].sort());
  assert.deepEqual(sink.gone('edge').length, 1);
});

test('a changed setting reads the index again even though its bytes did not change', async () => {
  const f = fixture(), wm = memoryWatermarks();
  await f.run({ watermarks: wm });
  const again = await f.run({ watermarks: wm, members: true });
  assert.equal(again.runs.at(-1)?.fetched, 7);
});

test('damaged input changes nothing and is an open item: truncated, empty, not an index, missing, a link, over the size cap', async () => {
  const f = fixture(), sink = memorySink();
  await f.run({}, sink);
  const before = JSON.stringify(sink.rows('symbol')), goneBefore = sink.gone('symbol').length;
  const bad: Array<[string, Buffer]> = [['truncated', INDEX.subarray(0, INDEX.length - 7)], ['empty', Buffer.alloc(0)], ['not an index', Buffer.from('hello, this is not protobuf at all')]];
  for (const [name, b] of bad) {
    fs.writeFileSync(f.file, b);
    const { runs } = await f.run({}, sink);
    const run = runs.at(-1);
    assert.equal(run?.fetched, 0, name);
    assert.equal(run?.openItems[0]?.class, 'gap', name);
    assert.equal(run?.errors.length, 0, name);
    assert.equal(JSON.stringify(sink.rows('symbol')), before, name);
    assert.equal(sink.gone('symbol').length, goneBefore, name);
  }
  fs.writeFileSync(f.file, INDEX);
  fs.symlinkSync(f.file, path.join(f.repo, 'link.scip'));
  const items = (await f.run({ indexes: [path.join(f.repo, 'missing.scip'), path.join(f.repo, 'link.scip'), f.file], maxIndexBytes: 10 })).runs[0]?.openItems.map((i) => i.text).join(' ') ?? '';
  assert.match(items, /does not exist/); assert.match(items, /Not a regular file/); assert.match(items, /over 10/);
});

test('a path with "#" or "|" is refused (it would break ids), and a hostile document path is not stored as file', async () => {
  const root = tmp(), bad = path.join(root, 'a#b.scip'), ok = path.join(root, 'ok.scip');
  fs.writeFileSync(bad, INDEX); fs.writeFileSync(ok, index([doc('../../etc/passwd', [{ symbol: S('Acme/A#') }]), doc('/abs/x.cs', [{ symbol: S('Acme/B#') }]), doc('fine/x.cs', [{ symbol: S('Acme/C#') }])]));
  const source = createSymbolsSource({ roots: [], indexes: [bad, ok] }), ctx = makeCtx(), sink = memorySink(), runs = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  assert.match(runs[0]?.openItems.map((i) => i.text).join(' ') ?? '', /contains "#"/);
  assert.deepEqual(sink.rows('symbol').map((r) => [r.name, r.file ?? null]).sort(), [['A', null], ['B', null], ['C', 'fine/x.cs']]);
  assert.deepEqual(problems(sink), []);
});

test('one symbol declared in two documents is one row: the first path wins and the targets are united', async () => {
  const root = tmp(), file = path.join(root, 'p.scip');
  fs.writeFileSync(file, index([doc('b/Part.cs', [{ symbol: S('Acme/P#'), rels: [{ symbol: S('Acme/I2#'), impl: true }] }]), doc('a/Part.cs', [{ symbol: S('Acme/P#'), rels: [{ symbol: S('Acme/I1#'), impl: true }] }])]));
  const source = createSymbolsSource({ roots: [], indexes: [file] }), ctx = makeCtx(), sink = memorySink();
  for (const u of await source.plan(ctx)) await source.load(u, sink, ctx);
  assert.equal(sink.rows('symbol').length, 1);
  assert.equal(sink.rows('symbol')[0]?.file, 'a/Part.cs');
  assert.deepEqual(sink.rows('symbol')[0]?.implements, ['Acme.Orders:Acme/I1#', 'Acme.Orders:Acme/I2#']);
});

test('settings: indexes is required and checked, keys are checked, the step is unconfigured without the key and reads the index with it', async () => {
  assert.deepEqual(parseSourcesConfig({ sources: { symbols: { indexes: ['a.scip'], roots: ['r'], max_symbols: 10, members: true } } }).sources.symbols, { indexes: ['a.scip'], roots: ['r'], maxSymbols: 10, members: true });
  const p = (v: unknown): string[] => parseSourcesConfig({ sources: { symbols: v } }).problems;
  assert.deepEqual(p({}), ['sources.symbols.indexes: is required: a list of SCIP index file paths']);
  assert.match(p({ indexes: ['a'], max_symbols: 0 })[0] ?? '', /max_symbols: must be a whole number/);
  assert.match(p({ indexes: ['a'], members: 'yes' })[0] ?? '', /members: must be true or false/);
  assert.match(p({ indexes: ['a'], extra: 1 })[0] ?? '', /not a known key/);
  const f = fixture();
  const input = (settings: unknown): Parameters<typeof buildSteps>[0] => ({ settings: parseSourcesConfig({ sources: { symbols: settings } }).sources, deps: {} as never, marks: watermarkStore(null, { full: false }), full: false, rootOverride: [], workspaceRoot: f.root, graphDir: path.join(f.root, '.graph'), repoIds: async () => [] });
  const step = buildSteps(input(undefined)).find((s) => s.id === 'symbols');
  assert.deepEqual(await step?.prepare(), { skipped: 'not configured: add sources.symbols to config.json', kind: 'unconfigured' });
  const prepared = await buildSteps(input({ indexes: ['orders/obj/index.scip'] })).find((s) => s.id === 'symbols')?.prepare();
  assert.ok(prepared && 'source' in prepared);
  const sink = memorySink(), ctx = makeCtx();
  const runs = []; for (const u of await prepared.source.plan(ctx)) runs.push([u.id, await prepared.source.load(u, sink, ctx)] as const);
  assert.equal(sink.rows('symbol').length, 4);
  assert.equal(prepared.isDelta({ id: 'local/orders:obj/index.scip', label: '' }, null), false);
});

test('find, trace and impact work on symbols over the real history sink and index: by name, by symbol text, implementers and what an interface touches', async () => {
  const f = fixture(), dir = tmp();
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const source = createSymbolsSource({ roots: [f.root], indexes: [f.file] }), ctx = makeCtx(), sink = historySink(dir);
  for (const u of await source.plan(ctx)) await source.load(u, sink, ctx);
  buildIndex({ dir });
  const db = openIndex(path.join(dir, INDEX_FILE), { dir });
  try {
    const byName = find(db, 'OrderService').hits.filter((h) => h.kind === 'symbol');
    assert.deepEqual(byName.map((h) => h.label).sort(), ['IOrderService', 'OrderService']);
    assert.equal(find(db, 'OrderService', { kinds: ['symbol'] }).hits[0]?.rank, 'id');
    assert.ok(find(db, 'Acme.Orders 1.0.0 Acme/Helpers', { kinds: ['symbol'] }).hits.some((h) => h.label === 'make'), 'a match inside the symbol string');
    assert.ok(find(db, 'second line', { kinds: ['symbol'] }).hits.some((h) => h.label === 'IOrderService'), 'a match in the documentation');
    const iface = `local/orders:obj/index.scip#${S('Acme/IOrderService#')}`, impl = `local/orders:obj/index.scip#${S('Acme/OrderService#')}`;
    const t = trace(db, iface, { direction: 'in', types: ['implements'], depth: 1 });
    assert.deepEqual(t.nodes.map((n) => n.id).sort(), [iface, impl].sort());
    assert.equal(t.nodes.find((n) => n.id === impl)?.label, 'OrderService');
    const i = impact(db, iface, { depth: 2 });
    assert.ok(i.nodes.some((n) => n.id === impl && n.kind === 'symbol'));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
