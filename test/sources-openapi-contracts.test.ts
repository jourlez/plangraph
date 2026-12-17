// The AsyncAPI, protobuf and GraphQL readers (lib/sources/openapi/contracts.ts) on real documents and on hostile input, and the source writing api_operation rows from them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectFormat, isHttpMethod, parseAsyncApi, parseContract, parseGraphql, parseProto } from '../lib/sources/openapi/contracts.ts';
import { createOpenapiSource } from '../lib/sources/openapi/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

const ops = (r: ReturnType<typeof parseProto>): string[] => (r.ok ? r.spec.ops.map((o) => `${o.method} ${o.path}`) : [`ERROR ${r.error}`]);

const PROTO = `// orders API
syntax = "proto3";
package acme.orders.v1;
import "google/protobuf/empty.proto";
option go_package = "acme.example/orders;orders"; // a ; inside a string
/* service Fake { rpc Nope(A) returns (B); } */
message GetRequest { string id = 1; message Inner { string x = 1; } map<string, string> m = 2; }
enum State { UNKNOWN = 0; }
service Orders {
  option (acme.opt) = { a: 1 b: [1, 2] };
  rpc Get(GetRequest) returns (Order);
  rpc Watch(GetRequest) returns (stream Order) { option deprecated = true; }
  rpc Upload(stream Chunk) returns (Receipt) { option (google.api.http) = { post: "/v1/up" body: "*" }; }
  rpc Chat(stream Msg) returns (stream Msg);
}
service Health { rpc Check(.google.protobuf.Empty) returns (.google.protobuf.Empty); }
`;

test('protobuf: services and rpc methods, comments and strings, streaming, deprecated, package', () => {
  const r = parseProto(PROTO);
  assert.deepEqual(ops(r), ['RPC /acme.orders.v1.Health/Check', 'RPC /acme.orders.v1.Orders/Chat', 'RPC /acme.orders.v1.Orders/Get', 'RPC /acme.orders.v1.Orders/Upload', 'RPC /acme.orders.v1.Orders/Watch'].map((x) => x.replace('RPC', 'rpc')));
  if (!r.ok) return;
  const by = Object.fromEntries(r.spec.ops.map((o) => [o.path.split('/')[2], o]));
  assert.deepEqual(by.Chat?.tags, ['Orders', 'client-streaming', 'server-streaming']);
  assert.deepEqual(by.Watch?.tags, ['Orders', 'server-streaming']);
  assert.equal(by.Watch?.deprecated, true);
  assert.equal(by.Get?.deprecated, undefined);
  assert.equal(by.Get?.operationId, 'acme.orders.v1.Orders.Get');
  assert.equal(by.Get?.summary, 'GetRequest -> Order');
});

test('protobuf: no package gives /Service/Method; an empty service gives no operation; a message named stream is not streaming', () => {
  assert.deepEqual(ops(parseProto('service S { rpc A(stream) returns (X); }')), ['rpc /S/A']);
  assert.deepEqual(ops(parseProto('syntax = "proto3"; service S {}')), []);
});

test('protobuf: hostile or broken input is refused with a reason, never half read', () => {
  const bad = ['service S { rpc A(X) returns (Y) ', 'service S { rpc A(X) returns Y; }', 'service S { foo bar; }', 'service S.T { }', '/* open', 'service S { rpc A(X) returns (Y); } \u0007', 'package a-b; service S {}', 'rpc A(X) returns (Y);', 'message M { '.repeat(3), `message M ${'{'.repeat(MAX_NEST)} ${'}'.repeat(MAX_NEST)}`, `service S { option x = "${'a'.repeat(5000)}"; }`];
  for (const b of bad) { const r = parseProto(b); assert.equal(r.ok, false, b.slice(0, 40)); }
  assert.match((parseProto(`message M ${'{'.repeat(MAX_NEST)}`) as { error: string }).error, /nesting|ends/);
});
const MAX_NEST = 70;

test('protobuf: a large file stays fast and capped at 5000 operations', () => {
  const rpcs = Array.from({ length: 5200 }, (_, i) => `rpc M${i}(A) returns (B);`).join('\n');
  const t0 = Date.now(), r = parseProto(`package p; service S { ${rpcs} }`);
  assert.ok(r.ok && r.spec.ops.length === 5000 && r.spec.truncated);
  assert.ok(Date.now() - t0 < 5000);
});

const GQL = `"""The schema"""
schema { query: Root mutation: Mutation }
directive @auth(role: String) repeatable on FIELD_DEFINITION | OBJECT
scalar Date @specifiedBy(url: "https://x.example")
union Result = Order | Error
enum Status { OPEN CLOSED }
interface Node { id: ID! }
input OrderFilter { status: Status = OPEN, tags: [String!] }
type Order implements Node & Other @key(fields: "id") { id: ID! total(currency: String = "EUR"): Float }
# a comment, with "quotes"
type Root {
  "One order"
  order(id: ID!): Order
  """All
  orders"""
  orders(filter: OrderFilter, first: Int = 10): [Order!]! @auth(role: "x")
  outdated: String @deprecated(reason: "use orders")
  __typename: String
}
extend type Root { extra: Int }
type Mutation { placeOrder(input: [OrderFilter!]!): Order! }
type Subscription { tick: Int }
type Query { notRoot: Int }
`;

test('graphql: root fields by the schema block, extend type, descriptions, deprecated; other types are skipped', () => {
  const r = parseGraphql(GQL);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.spec.ops.map((o) => `${o.method} ${o.path}`), ['mutation Mutation.placeOrder', 'query Root.extra', 'query Root.order', 'query Root.orders', 'query Root.outdated']);
  const by = Object.fromEntries(r.spec.ops.map((o) => [o.operationId, o]));
  assert.equal(by.order?.summary, 'One order');
  assert.equal(by.orders?.summary, 'All orders');
  assert.equal(by.outdated?.deprecated, true);
});

test('graphql: default root names without a schema block', () => {
  const r = parseGraphql('type Query { a: Int b(x: Int): [Int] }\ntype Mutation { m: Int }\ntype Subscription { s: Int }\ntype Other { z: Int }');
  assert.deepEqual(r.ok && r.spec.ops.map((o) => `${o.method} ${o.path}`), ['mutation Mutation.m', 'query Query.a', 'query Query.b', 'subscription Subscription.s']);
});

test('graphql: broken or hostile input is refused', () => {
  for (const b of ['type Query { a: }', 'type Query { a: Int', 'type Query { a(x: Int: Int }', '{ "openapi": "3.0.0" }', 'hello', 'type Query { a: Int } \u0001', '"""never closed', 'schema { foo: X }', `type Query { a(x: ${'['.repeat(100)}Int${']'.repeat(100)}): Int }`, 'schema { query: A } schema { query: B }', '"only a description"']) {
    assert.equal(parseGraphql(b).ok, false, b.slice(0, 40));
  }
  assert.equal(parseGraphql(`type Query { f(${'('.repeat(MAX_NEST)} ${')'.repeat(MAX_NEST)}): Int }`).ok, false);
});

const ASYNC3 = JSON.stringify({
  asyncapi: '3.0.0', info: { title: 'Events', version: '1.2' }, servers: { prod: { host: 'broker.acme.test:5672', protocol: 'amqp' } },
  channels: { orderCreated: { address: 'orders.created' }, 'a/b': {} },
  operations: { publishOrderCreated: { action: 'send', channel: { $ref: '#/channels/orderCreated' }, summary: 'An order was created', tags: [{ name: 'orders' }] }, onOrderCreated: { action: 'receive', channel: { $ref: '#/channels/orderCreated' } }, viaSlash: { action: 'send', channel: { $ref: '#/channels/a~1b' } }, outside: { action: 'send', channel: { $ref: 'other.json#/channels/x' } }, bad: { action: 'noop', channel: { $ref: '#/channels/orderCreated' } }, again: { action: 'send', channel: { $ref: '#/channels/orderCreated' } } },
});
const ASYNC2 = JSON.stringify({ asyncapi: '2.6.0', info: { title: 'Legacy', version: '1' }, servers: { a: { url: 'kafka.acme.test:9092', protocol: 'kafka' } }, channels: { 'user/signedup': { publish: { operationId: 'onSignedUp', summary: 'x' }, subscribe: { operationId: 'sendSignedUp', deprecated: true } } } });

test('asyncapi 3: send and receive by the channel address, operation key as id, duplicates counted, outside refs skipped', () => {
  const r = parseAsyncApi(ASYNC3);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.spec.ops.map((o) => `${o.method} ${o.path} ${o.operationId}`), ['send a/b viaSlash', 'receive orders.created onOrderCreated', 'send orders.created again']);
  assert.equal(r.spec.duplicates, 1);
  assert.equal(r.spec.title, 'Events');
  assert.deepEqual(r.spec.servers, ['amqp://broker.acme.test:5672']);
});

test('asyncapi 2: publish is receive and subscribe is send, from the application point of view', () => {
  const r = parseAsyncApi(ASYNC2);
  assert.deepEqual(r.ok && r.spec.ops.map((o) => `${o.method} ${o.path} ${o.operationId} ${o.deprecated ?? ''}`), ['receive user/signedup onSignedUp ', 'send user/signedup sendSignedUp true']);
});

test('asyncapi: not JSON, not AsyncAPI, an unknown version are refused', () => {
  assert.equal(parseAsyncApi('asyncapi: 2.0.0').ok, false);
  assert.equal(parseAsyncApi('{"openapi":"3"}').ok, false);
  assert.equal(parseAsyncApi('{"asyncapi":"1.2.0"}').ok, false);
  assert.equal(parseAsyncApi('[1]').ok, false);
  assert.equal(parseAsyncApi('{"asyncapi":"3.0.0","channels":[],"operations":{"__proto__":{"action":"send"}}}').ok, true);
});

test('detection: by extension, then by content; the openapi reader keeps its refusals', () => {
  assert.equal(detectFormat('a.proto', ''), 'protobuf');
  assert.equal(detectFormat('a.graphqls', ''), 'graphql');
  assert.equal(detectFormat('x.json', ASYNC3), 'asyncapi');
  assert.equal(detectFormat('x.json', '{"openapi":"3.0.0","paths":{}}'), 'openapi');
  assert.equal(detectFormat('noext', '// c\nsyntax = "proto3";'), 'protobuf');
  assert.equal(detectFormat('noext', '# c\ntype Query { a: Int }'), 'graphql');
  assert.equal(detectFormat('a.yaml', 'openapi: 3.0.0\npaths: {}\n'), 'openapi');
  assert.match((parseContract('a.yaml', 'openapi: 3.0.0\n').result as { error: string }).error, /JSON/);
  assert.equal(isHttpMethod('get'), true);
  assert.equal(isHttpMethod('rpc'), false);
});

test('the source writes api_operation rows for the four formats; consumers only for HTTP; rows validate', async () => {
  const root = tmp(), repo = newRepo(root, 'orders-api', { 'README.md': '# a\n', 'api/orders.proto': PROTO, 'api/schema.graphql': GQL, 'api/events.json': ASYNC3, 'api/openapi.json': JSON.stringify({ openapi: '3.1.0', paths: { '/api/orders': { get: {} } } }), 'src/x.ts': 'fetch("/api/orders"); const x = "orders.created"; const g = "/acme.orders.v1.Orders/Get";' });
  newRepo(root, 'portal', { 'README.md': '# p\n', 'Client/kiota-lock.json': JSON.stringify({ descriptionHash: 'AB', includePatterns: [], excludePatterns: [] }) });
  const files = ['orders.proto', 'schema.graphql', 'events.json', 'openapi.json'].map((f) => path.join(repo, 'api', f));
  const source = createOpenapiSource({ roots: [root], specs: files, scanClients: true }), ctx = makeCtx(), sink = memorySink();
  for (const u of await source.plan(ctx)) await source.load(u, sink, ctx);
  assert.deepEqual(problems(sink), []);
  const rows = sink.rows('api_operation');
  assert.deepEqual([...new Set(rows.map((r) => r.method as string))].sort(), ['GET', 'MUTATION', 'QUERY', 'RECEIVE', 'RPC', 'SEND']);
  assert.equal(rows.filter((r) => r.method === 'RPC').length, 5);
  assert.ok(rows.every((r) => typeof r.repo === 'string'));
  const uses = sink.rows('edge').filter((e) => e.type === 'uses').map((e) => `${(e.from as string).split('/').pop()}>${(e.to as string).split('#')[1]}`).sort();
  assert.deepEqual(uses, ['orders-api>GET /api/orders', 'portal>GET /api/orders'], 'the Kiota lock with no include pattern keeps the HTTP operations only');
});

test('a contract that does not read is an open item naming the reason; the others still load', async () => {
  const root = tmp(), bad = path.join(root, 'bad.proto'), ok = path.join(root, 'ok.graphql');
  fs.writeFileSync(bad, 'service S { rpc A(X) returns }'); fs.writeFileSync(ok, 'type Query { a: Int }');
  const source = createOpenapiSource({ roots: [], specs: [bad, ok] }), ctx = makeCtx(), sink = memorySink();
  const runs = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  assert.equal(sink.rows('api_operation').length, 1);
  assert.match(runs[0]?.openItems.map((i) => i.text).join(' ') ?? '', /not a readable protobuf/);
});
