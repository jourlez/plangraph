// The openapi source on real fixtures: a spec in a clone gives api_operation rows with the repo, a Kiota lock gives declared `uses` edges, a string literal in client code
// gives inferred ones (only when scan_clients is on), and a spec that is YAML or missing is an open item, not a crash.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOpenapiSource } from '../lib/sources/openapi/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

const SPEC = JSON.stringify({ openapi: '3.1.0', info: { title: 'Orders', version: '2.3' }, paths: { '/api/orders': { get: { operationId: 'listOrders' } }, '/api/orders/{id}': { get: { operationId: 'getOrder' } }, '/api/refunds': { post: {} } } });

async function run(roots: string[], specs: string[], scanClients: boolean): Promise<{ sink: ReturnType<typeof memorySink>; runs: Awaited<ReturnType<ReturnType<typeof createOpenapiSource>['load']>>[] }> {
  const source = createOpenapiSource({ roots, specs, scanClients }), ctx = makeCtx(), sink = memorySink(), runs = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, runs };
}

test('provider side: a spec inside a clone gives api_operation rows tied to that repo', async () => {
  const root = tmp(), api = newRepo(root, 'orders-api', { 'README.md': '# api\n', 'docs/openapi.json': SPEC });
  const { sink, runs } = await run([root], [path.join(api, 'docs/openapi.json')], false);
  assert.deepEqual(problems(sink), []);
  const ops = sink.rows('api_operation');
  assert.deepEqual(ops.map((o) => `${o.method} ${o.path}`).sort(), ['GET /api/orders', 'GET /api/orders/{id}', 'POST /api/refunds']);
  assert.ok(ops.every((o) => typeof o.repo === 'string' && (o.spec as string).endsWith(':docs/openapi.json') && o.spec_title === 'Orders' && o.spec_version === '2.3'));
  assert.equal(runs[0]?.fetched, 3);
});

test('consumer side: a Kiota lock is declared, a route literal is inferred and only with scan_clients', async () => {
  const root = tmp(), api = newRepo(root, 'orders-api', { 'README.md': '# api\n', 'docs/openapi.json': SPEC });
  newRepo(root, 'portal', { 'README.md': '# portal\n', 'src/Orders.cs': 'var r = await http.GetAsync($"/api/orders/{id}");\nvar x = "/api/unknown";', 'Client/kiota-lock.json': JSON.stringify({ descriptionHash: 'AB', includePatterns: ['/api/refunds'], excludePatterns: [] }) });
  const spec = path.join(api, 'docs/openapi.json');
  const off = await run([root], [spec], false), on = await run([root], [spec], true);
  const edges = (r: typeof on): string[] => r.sink.rows('edge').filter((e) => e.type === 'uses').map((e) => `${(e.from as string).split('/').pop()} ${(e.to as string).split('#')[1]} ${e.confidence}`).sort();
  assert.deepEqual(edges(off), ['portal POST /api/refunds declared']);
  assert.deepEqual(edges(on), ['portal GET /api/orders/{id} inferred', 'portal POST /api/refunds declared']);
  const lit = on.sink.rows('edge').find((e) => (e.to as string).endsWith('GET /api/orders/{id}'));
  assert.deepEqual(((lit?.evidence ?? []) as Array<{ kind: string; ref: string }>).map((v) => [v.kind, v.ref]), [['route_literal', 'src/Orders.cs']]);
  assert.deepEqual(problems(on.sink), []);
});

test('a YAML spec, a missing spec and a link are open items; the run still ends cleanly', async () => {
  const root = tmp(), y = path.join(root, 'a.yaml'), m = path.join(root, 'missing.json');
  fs.writeFileSync(y, 'openapi: 3.0.0\npaths: {}\n');
  const { runs } = await run([], [y, m], false);
  assert.equal(runs[0]?.fetched, 0);
  assert.equal(runs[0]?.openItems.length, 2);
  assert.match(runs[0]?.openItems.map((i) => i.text).join(' ') ?? '', /JSON/);
});

test('a spec change between runs marks removed operations gone', async () => {
  const root = tmp(), f = path.join(root, 's.json'); fs.writeFileSync(f, SPEC);
  const sink = memorySink(), step = async (): Promise<void> => { const s = createOpenapiSource({ roots: [], specs: [f] }), ctx = makeCtx(); for (const u of await s.plan(ctx)) await s.load(u, sink, ctx); };
  await step();
  fs.writeFileSync(f, JSON.stringify({ openapi: '3.1.0', paths: { '/api/orders': { get: {} } } }));
  await step();
  assert.deepEqual(sink.gone('api_operation').sort(), [`local/specs:${f}#GET /api/orders/{id}`, `local/specs:${f}#POST /api/refunds`].sort());
});
