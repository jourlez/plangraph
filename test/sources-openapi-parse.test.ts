// The openapi source's pure parsers: a spec to operations, path folding, literal matches in client code, Kiota locks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeMatcher } from '../lib/sources/openapi/match.ts';
import { kiotaOps, normalizePath, parseKiotaLock, parseSpec, specificEnough } from '../lib/sources/openapi/parse.ts';

const SPEC = JSON.stringify({ openapi: '3.1.0', info: { title: 'Orders', version: '2.3' }, servers: [{ url: 'https://api.acme.test' }], paths: {
  '/api/orders': { get: { operationId: 'listOrders', summary: 'List', tags: ['orders'] }, post: { operationId: 'createOrder' } },
  '/api/orders/{id}': { get: { operationId: 'getOrder' }, delete: { deprecated: true } },
  '/health': { get: {} },
  'bad': { get: {} }, '/x': { parameters: [] },
} });

test('parseSpec: operations with method, path, id, summary, tags, deprecated; servers, title, version', () => {
  const r = parseSpec(SPEC);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.spec.title, 'Orders'); assert.equal(r.spec.version, '2.3'); assert.deepEqual(r.spec.servers, ['https://api.acme.test']);
  assert.deepEqual(r.spec.ops.map((o) => `${o.method} ${o.path}`), ['get /api/orders', 'post /api/orders', 'get /api/orders/{id}', 'delete /api/orders/{id}', 'get /health']);
  assert.equal(r.spec.ops[0]?.operationId, 'listOrders'); assert.deepEqual(r.spec.ops[0]?.tags, ['orders']);
  assert.equal(r.spec.ops[3]?.deprecated, true);
});

test('parseSpec: YAML, invalid JSON, non-OpenAPI and no paths are refused with a reason', () => {
  for (const bad of ['openapi: 3.0.0\npaths: {}', '{', '{"a":1}', '{"openapi":"3.0.0"}']) assert.equal(parseSpec(bad).ok, false, bad);
  assert.match((parseSpec('openapi: 3.0.0') as { error: string }).error, /YAML/);
});

test('normalizePath folds parameters, drops host, query and the trailing slash', () => {
  assert.equal(normalizePath('/api/orders/{id}/'), '/api/orders/{}');
  assert.equal(normalizePath('https://h.test/api/orders/${orderId}?x=1'), '/api/orders/{}');
  assert.equal(normalizePath('/api/orders/:id/items'), '/api/orders/{}/items');
  assert.equal(normalizePath('/api/orders/{0}'), '/api/orders/{}');
});

test('specificEnough: a bare root or a lone parameter is too generic to match', () => {
  assert.equal(specificEnough('/'), false); assert.equal(specificEnough('/{id}'), false); assert.equal(specificEnough('/a'), false);
  assert.equal(specificEnough('/api/orders'), true); assert.equal(specificEnough('/health'), true);
});

test('routeMatcher: a literal under a base URL or prefix matches, an interpolated id matches, an unrelated string does not', () => {
  const r = parseSpec(SPEC); if (!r.ok) return assert.fail('spec');
  const ops = r.spec.ops, literalMatches = routeMatcher(ops);
  const cs = 'var a = client.GetAsync("api/orders"); var b = $"/api/orders/{id}"; var c = "https://x.test/v1/api/orders/" + id; var n = "/api/other";';
  assert.deepEqual(literalMatches(cs).map((i) => `${ops[i]?.method} ${ops[i]?.path}`), ['get /api/orders', 'post /api/orders', 'get /api/orders/{id}', 'delete /api/orders/{id}']);
  const ts = "fetch(`${base}/api/orders/${id}`); fetch('/api/orders'); const h = '/health';";
  assert.deepEqual(literalMatches(ts).length, 4);
  assert.deepEqual(literalMatches('const s = "just text"; const u = "/nothing/here"'), []);
});

test('parseKiotaLock and kiotaOps: include and exclude patterns pick the operations', () => {
  const lock = parseKiotaLock(JSON.stringify({ descriptionHash: 'AB', descriptionLocation: '../a.yaml', clientClassName: 'Cl', includePatterns: ['/api/orders*'], excludePatterns: ['*/{id}'] }));
  assert.equal(lock?.clientClassName, 'Cl');
  const r = parseSpec(SPEC); if (!r.ok || !lock) return assert.fail('lock');
  assert.deepEqual(kiotaOps(lock, r.spec.ops).map((i) => `${r.spec.ops[i]?.method} ${r.spec.ops[i]?.path}`), ['get /api/orders', 'post /api/orders']);
  assert.equal(parseKiotaLock('{"x":1}'), null); assert.equal(parseKiotaLock('nope'), null);
  assert.equal(kiotaOps({ includePatterns: [], excludePatterns: [] }, r.spec.ops).length, 5);
});
