// Calls between apps (docs/sources/OPENAPI.md, "Who calls an endpoint"): a document that names its provider, literals with a prefix left out, .html and any letter case,
// the provider's own repository skipped, and the static ASP.NET route reader. Synthetic repositories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { createOpenapiSource } from '../lib/sources/openapi/index.ts';
import './helpers/account-home.ts';
import type { OpenapiSourceOptions } from '../lib/sources/openapi/source.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { commit, makeCtx, newRepo, problems, tmp } from './sources-git-kit.ts';

type Sink = ReturnType<typeof memorySink>;
const spec = (...routes: string[]): string => JSON.stringify({ openapi: '3.1.0', info: { title: 'Orders', version: '1' }, paths: Object.fromEntries(routes.map((r) => [r, { get: {} }])) });
const SPEC = spec('/api/orders/list', '/api/orders/{id}/lines', '/api/settings', '/health');

async function run(o: OpenapiSourceOptions, sink: Sink = memorySink()): Promise<{ sink: Sink; runs: SourceRun[] }> {
  const source = createOpenapiSource(o), ctx = makeCtx(), runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, runs };
}
const calls = (sink: Sink): string[] => sink.rows('edge').map((e) => `${(e.from as string).split('/').pop()} ${(e.to as string).split('#')[1]}`).sort();
const items = (runs: SourceRun[]): string => runs.flatMap((r) => r.openItems.map((i) => `${i.subject}: ${i.text}`)).join('\n');

/** A provider `orders-api`, and `portal`, which holds the provider's document and calls it. */
function world(portal: Record<string, string>, api: Record<string, string> = { 'README.md': '# api\n' }): { root: string; doc: string } {
  const root = tmp();
  newRepo(root, 'orders-api', api);
  const dir = newRepo(root, 'portal', { 'specs/orders.json': SPEC, ...portal });
  return { root, doc: path.join(dir, 'specs/orders.json') };
}

test('a document that names its provider belongs to the provider, not to the repository that holds the file', async () => {
  const { root, doc } = world({ 'src/a.ts': "get('/api/orders/list');" });
  const { sink, runs } = await run({ roots: [root], specs: [{ path: doc, provider: 'Orders-API' }], scanClients: true });
  assert.deepEqual([...new Set(sink.rows('api_operation').map((r) => r.repo))], ['local/orders-api']);
  assert.ok(sink.rows('api_operation').every((r) => (r.spec as string) === 'local/portal:specs/orders.json'), 'the key still says where the file is');
  assert.deepEqual(calls(sink), ['portal GET /api/orders/list']);
  assert.deepEqual(problems(sink), []);
  assert.equal(items(runs), '');
});

test('a provider that is no clone is an open item, and no repository is claimed to own the operations', async () => {
  const { root, doc } = world({});
  const { sink, runs } = await run({ roots: [root], specs: [{ path: doc, provider: 'no-such-api' }] });
  assert.ok(sink.rows('api_operation').length === 4 && sink.rows('api_operation').every((r) => r.repo === undefined));
  assert.match(items(runs), /no-such-api: .*not a clone/);
});

test('strip_prefix: a client that leaves the prefix out is found, from the start of its literal only and with two fixed segments', async () => {
  const { root, doc } = world({
    'src/a.js': "apiGet('/orders/list?x=' + x); apiGet(`${BASE}/orders/${id}/lines`); apiGet('/settings'); go('/pages/orders/list/edit'); open('/admin/orders/list');",
  });
  const on = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api', stripPrefix: '/api' }], scanClients: true });
  assert.deepEqual(calls(on.sink), ['portal GET /api/orders/list', 'portal GET /api/orders/{id}/lines']);
  const off = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(off.sink), []);
});

test('letter case does not matter, a query string joined by interpolation is dropped, and .html is read', async () => {
  const { root, doc } = world({
    'pages/orders.html': "<p>don't stop</p><script>const u = '/API/Orders/List'; fetch(`${API}/Api/Orders/${row.id}/Lines${qs}`);</script>",
  });
  const { sink } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/orders/list', 'portal GET /api/orders/{id}/lines']);
  assert.deepEqual((sink.rows('edge')[0]?.evidence as Array<{ ref: string }> | undefined)?.map((e) => e.ref), ['pages/orders.html']);
});

test('a path with one fixed segment is not matched by a literal', async () => {
  const { root, doc } = world({ 'src/a.ts': "go('/health'); go('/api/settings');" });
  const { sink } = await run({ roots: [root], specs: [doc], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/settings']);
});

test('the provider is not a caller of itself', async () => {
  const { root, doc } = world({}, { 'test/smoke.ts': "get('/api/orders/list');" });
  const { sink } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), []);
});

test('a large page is read; a code file over the limit is named, not silently skipped', async () => {
  const filler = (n: number): string => '// filler\n'.repeat(n / 10);
  const { root, doc } = world({
    'big.html': `<script>${filler(600 * 1024)}\nfetch('/api/orders/list');</script>`,
    'huge.js': `fetch('/api/orders/{id}/lines');\n${filler(3 * 1024 * 1024)}`,
  });
  const { sink, runs } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/orders/list']);
  assert.match(items(runs), /local\/portal: 1 code file\(s\) over 2 MiB.*huge\.js/);
});

test('a link another source wrote from the same repository is left alone', async () => {
  const { root, doc } = world({ 'src/a.ts': "get('/api/orders/list');" });
  const sink = memorySink(), other = { v: 1, kind: 'edge', id: 'uses|local/portal|data_object:x', src: { system: 'sql', tenant: 'local', native_id: 'x' }, type: 'uses', from: 'local/portal', to: 'data_object:x' };
  await sink.put('edge', [other], { seen: '2026-06-15T00:00:00.000Z', source: 'sql', unit: 'x', complete: false });
  await run({ roots: [root], specs: [doc], scanClients: true }, sink);
  assert.deepEqual(sink.gone('edge'), []);
});

const CONTROLLERS = `using Microsoft.AspNetCore.Mvc;
namespace Acme.Api.Controllers;
/* [Route("api/commented-out")] */
public static class Paths { public const string Root = "api"; public const string Shipping = Root + "/shipping"; }
public abstract class BaseController : ControllerBase
{
    [HttpGet("ping/all")] public IActionResult Ping() => Ok();
}
[ApiController]
[Route("api/[controller]")]
public class RestockController(IService service) : BaseController
{
    private const string One = "{id:int}";
    // [HttpGet("line-commented")]
    [HttpGet("list"), Authorize(Roles = "a,b")]
    public async Task<IActionResult> GetList([FromQuery] int[] ids) { var s = "}[HttpGet(\\"in-a-string\\")]"; var t = $"{(ids.Length > 0 ? "}" : "{")}"; return Ok(); }
    [HttpPost]
    [Route("track-item")]
    public Task<ActionResult<(int, string)>> TrackAsync([FromBody] Body body) => null;
    [HttpGet(One + "/lines", Name = "Lines")] public IActionResult Lines(int id) => Ok();
    [HttpDelete("~/api/archive/stock/{**rest}")] public IActionResult Archive(string rest) => Ok();
    [HttpPut("[action]")] public Task<IActionResult> ReorderAsync() => null;
    [HttpGet(Unknown.Value)] public IActionResult Nope() => Ok();
    public IActionResult NotAnEndpoint() => Ok();
}
[Route(Paths.Shipping)]
public class ShipController : Controller
{
    [HttpPatch($"{Paths.Root}/x")] public IActionResult A() => Ok();
    [HttpGet(@"rates/{code?}")] public IActionResult B() => Ok();
}
`;
const PROGRAM = `var app = builder.Build();
app.MapGet("/health", () => Results.Ok());
var group = app.MapGroup("/api/hooks").RequireAuthorization();
group.MapPost("/sendgrid", () => Results.Ok());
static void Extra(RouteGroupBuilder g) { g.MapPost("/nowhere", () => Results.Ok()); }
`;
const API = { 'src/Controllers.cs': CONTROLLERS, 'Program.cs': PROGRAM, 'Acme.Api.Tests/FakeController.cs': '[Route("api/fake")] public class FakeController : ControllerBase { [HttpGet("one")] public int One() => 1; }' };

test('aspnet_routes reads the routes of a provider from its controllers and direct Map calls; off when not configured', async () => {
  const root = tmp();
  newRepo(root, 'billing-api', API);
  const off = await run({ roots: [root], specs: [] });
  assert.deepEqual(off.sink.rows('api_operation'), []);
  const { sink, runs } = await run({ roots: [root], specs: [], aspnetRoutes: [{ provider: 'billing-api' }] });
  assert.deepEqual(sink.rows('api_operation').map((r) => `${r.method} ${r.path}`).sort(), [
    'DELETE /api/archive/stock/{rest}', 'GET /api/Restock/list', 'GET /api/Restock/ping/all', 'GET /api/Restock/{id}/lines',
    'GET /api/shipping/rates/{code}', 'GET /health', 'PATCH /api/shipping/api/x', 'POST /api/Restock/track-item', 'POST /api/hooks/sendgrid', 'PUT /api/Restock/Reorder',
  ]);
  const one = sink.rows('api_operation').find((r) => r.path === '/api/Restock/list');
  assert.deepEqual([one?.repo, one?.spec, one?.operation_id, one?.tags], ['local/billing-api', 'local/billing-api:aspnet-routes', 'Restock.GetList', ['Restock']]);
  assert.match(items(runs), /local\/billing-api: 2 route\(s\) could not be read/);
  assert.deepEqual(problems(sink), []);
});

test('aspnet routes have callers, a document of the same provider wins, and switching the reader off removes its rows', async () => {
  const root = tmp();
  newRepo(root, 'billing-api', API);
  const web = newRepo(root, 'desk', { 'restock.html': "<script>apiPost('/restock/track-item'); apiGet('/restock/list');</script>" });
  const sink = memorySink(), routes = [{ provider: 'billing-api', stripPrefix: '/api' }];
  await run({ roots: [root], specs: [], aspnetRoutes: routes, scanClients: true }, sink);
  assert.deepEqual(calls(sink), ['desk GET /api/Restock/list', 'desk POST /api/Restock/track-item']);
  commit(web, 'add the document', { 'billing.json': JSON.stringify({ openapi: '3.1.0', paths: { '/api/restock/list': { get: {} } } }) });
  const both = await run({ roots: [root], specs: [{ path: path.join(web, 'billing.json'), provider: 'billing-api', stripPrefix: '/api' }], aspnetRoutes: routes, scanClients: true });
  assert.equal(both.sink.rows('api_operation').filter((r) => /list$/i.test(r.path as string)).length, 1);
  await run({ roots: [root], specs: [] }, sink);
  assert.equal(sink.gone('api_operation').length, 10);
});

test('an aspnet_routes provider that is no clone is an open item', async () => {
  const root = tmp();
  newRepo(root, 'desk', { 'README.md': '# x\n' });
  const { runs } = await run({ roots: [root], specs: [], aspnetRoutes: [{ provider: 'gone-api' }] });
  assert.match(items(runs), /gone-api: .*not a clone/);
});

test('a document in a temp folder outside the clones keeps working with a provider', async () => {
  const root = tmp(), dir = tmp(), file = path.join(dir, 'o.json');
  newRepo(root, 'orders-api');
  fs.writeFileSync(file, SPEC);
  const { sink } = await run({ roots: [root], specs: [{ path: file, provider: 'local/orders-api' }] });
  assert.deepEqual([...new Set(sink.rows('api_operation').map((r) => r.repo))], ['local/orders-api']);
});

test('test files and documentation call nothing', async () => {
  const call = "get('/api/orders/list');";
  const { root, doc } = world({
    'src/a.test.ts': call, 'src/a.spec.js': call, 'e2e/flow.ts': call, 'tests/smoke.py': call, 'Acme.Web.Tests/Client.cs': 'var x = "/api/orders/list";', '__tests__/x.js': call,
    'docs/prototype.html': `<script>${call}</script>`, '.tools/x.js': call,
    'src/latest.ts': "get('/api/orders/{id}/lines');",
  });
  const { sink } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/orders/{id}/lines']);
});

test('an app that serves a path itself is not taken to call the same path of another one (with aspnet_routes)', async () => {
  const { root, doc } = world({
    'server/OrdersController.cs': '[Route("api/orders")] public class OrdersController : ControllerBase { [HttpGet("list")] public int List() => 1; }',
    'web/a.ts': "get('/api/orders/list'); get('/api/orders/42/lines'); get(`/api/orders/${id}/lines`);",
  }, { 'src/C.cs': '[Route("api/pings")] public class PingController : ControllerBase { [HttpGet("one")] public int One() => 1; }' });
  const { sink } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], aspnetRoutes: [{ provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/orders/{id}/lines']);
});

test('a partial controller in several files has one route prefix; two controllers with one name in different namespaces stay apart', async () => {
  const { aspnetRoutes } = await import('../lib/sources/openapi/aspnet.ts');
  const r = aspnetRoutes([
    'namespace A; [Route("api/wallet")] public partial class WalletController : ControllerBase { [HttpGet("list")] public int L() => 1; }',
    'namespace A; public sealed partial class WalletController { [HttpGet("perks")] public int R() => 1; }',
    'namespace B { [Route("api/admin-wallet")] public class WalletController : ControllerBase { [HttpGet("all")] public int All() => 1; } }',
  ]);
  assert.deepEqual(r.ops.map((o) => o.path), ['/api/admin-wallet/all', '/api/wallet/list', '/api/wallet/perks']);
});

test('constants behind a using alias, a using static and nested classes of the same name are resolved', async () => {
  const { aspnetRoutes } = await import('../lib/sources/openapi/aspnet.ts');
  const r = aspnetRoutes([
    'namespace R; public static class Crates { public static class Routes { public const string Base = "api/crates"; public const string List = Base + "/list"; } }',
    'namespace R; public static class Parcels { public static class Routes { public const string Base = "api/parcels"; } }',
    'namespace R; public static class Shared { public const string Extra = "extra/all"; }',
    'using R = My.R.Crates.Routes; namespace C; [Route(R.Base)] public class CratesController : ControllerBase { [HttpGet("one")] public int A() => 1; [HttpGet("~/" + R.List)] public int B() => 1; }',
    'using static My.R.Shared; namespace C { [Route(Parcels.Routes.Base)] public class ParcelsController : ControllerBase { [HttpGet(Extra)] public int A() => 1; } }',
  ]);
  assert.deepEqual([r.ops.map((o) => o.path), r.unknown], [['/api/crates/list', '/api/crates/one', '/api/parcels/extra/all'], 0]);
});

test('a path an app serves a part of is its own too', async () => {
  const { root, doc } = world({
    'server/OrdersController.cs': '[Route("api/orders")] public class OrdersController : ControllerBase { [HttpGet("list/export")] public int E() => 1; }',
    'web/a.ts': "const prefix = '/api/orders/list'; get(`/api/orders/${id}/lines`);",
  });
  const { sink } = await run({ roots: [root], specs: [{ path: doc, provider: 'orders-api' }], aspnetRoutes: [{ provider: 'orders-api' }], scanClients: true });
  assert.deepEqual(calls(sink), ['portal GET /api/orders/{id}/lines']);
});

test('hostile C# ends in bounded time: constants that multiply, and a very long call chain', async () => {
  const { aspnetRoutes } = await import('../lib/sources/openapi/aspnet.ts');
  const levels = Array.from({ length: 7 }, (_, i) => `public const string C${i + 1} = ${Array(12).fill(`C${i}`).join(' + ')};`).join(' ');
  const bomb = `public static class K { public const string C0 = ""; ${levels} } [Route("api")] public class AController : ControllerBase { [HttpGet(K.C7)] public int A() => 1; }`;
  const chain = `app${'.With()'.repeat(40_000)}${'.MapGet("/a/b", x)'.repeat(2000)};`;
  const started = Date.now(), r = aspnetRoutes([bomb, chain]);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  assert.ok(r.unknown >= 1);
  assert.equal(r.ops.some((o) => o.path === '/api'), false);
});

test('end to end: configured, loaded into a graph, and impact of the endpoint lists the caller', async () => {
  const ws = tmp(), env = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: tmp(), PLANGRAPH_CONFIG_DIR: tmp(), PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  newRepo(ws, 'billing-api', API);
  newRepo(ws, 'desk', { 'restock.html': "<script>apiGet('/restock/list');</script>" });
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: (s: string) => out.push(s) };
  const plangraph = async (...argv: string[]): Promise<void> => {
    out.length = 0;
    const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => makeContext({ stdin: { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' }, ...c }) } as never);
    assert.equal(code, 0, out.join('\n'));
  };
  await plangraph('setup', 'init');
  const cfg = path.join(ws, '.plangraph', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), sources: { openapi: { specs: [], roots: ['.'], aspnet_routes: [{ provider: 'billing-api', strip_prefix: '/api' }], scan_clients: true } } }));
  await plangraph('ingest', 'source', 'openapi');
  await plangraph('impact', 'local/billing-api:aspnet-routes#GET /api/Restock/list', '--json');
  const nodes = (JSON.parse(out.join('\n')) as { data: { nodes: Array<{ id: string; side: string }> } }).data.nodes;
  assert.deepEqual(nodes.filter((n) => n.side === 'downstream').map((n) => n.id), ['local/desk']);
});
