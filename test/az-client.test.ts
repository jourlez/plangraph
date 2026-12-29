// The read-only Azure client (lib/fetch/az.ts makeAzClient, azRunner, azPages) against a fake fetch and a fake token source: the host and
// path allowlist, GET only, redirects, 429, the body cap, secret paths, the trust binding and the paging helper. No network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADO_RESOURCE, AZ_HOSTS, ARM_RESOURCE, AzError, GRAPH_RESOURCE, azPages, azRunner, makeAzClient } from '../lib/fetch/az.ts';
import type { AzClientOptions, AzExec, AzTokenSource } from '../lib/fetch/az.ts';
import { registerSecret } from '../lib/jira/redact.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import './helpers/account-home.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TENANT = '11111111-2222-3333-4444-555555555555', SUB = 'aaaaaaaa-0000-4000-8000-000000000001';
const TOKEN = 'FAKE-client-token-0123456789abcdef.aaa.bbb';
type Seen = { url: string; init: RequestInit };
function tokens(): AzTokenSource & { asked: string[]; forgotten: string[] } {
  const asked: string[] = [], forgotten: string[] = [];
  registerSecret({ raw: TOKEN }); // the real source does this when it hands a token out
  return { asked, forgotten, get: async (t, r) => { asked.push(`${t ?? '-'}|${r}`); return TOKEN; }, forget: (t, r) => { forgotten.push(`${t ?? '-'}|${r}`); } };
}
// a function, so every request gets a fresh body (a cloned body that is cancelled waits for its twin)
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => (): Response => new Response(JSON.stringify(body), { status, headers });
function client(replies: Array<Response | (() => Response) | Error>, extra: Partial<AzClientOptions> = {}) {
  const seen: Seen[] = [], sleeps: number[] = [], tk = tokens();
  let i = 0;
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => { seen.push({ url, init }); const r = replies[Math.min(i++, replies.length - 1)]; if (r instanceof Error) throw r; return typeof r === 'function' ? r() : (r as Response).clone(); };
  const c = makeAzClient({ tokens: tk, tenant: TENANT, fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, ...extra });
  return { c, seen, sleeps, tk };
}
const codeOf = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'ok'; } catch (e) { return e instanceof AzError ? e.code : `other:${(e as Error).message}`; } };

test('a GET to each allowed host goes out with the bearer token, Accept, manual redirects and a timeout; the token is asked per resource', async () => {
  const { c, seen, tk } = client([json({ value: [] })]);
  for (const u of ['https://dev.azure.com/ExampleOrg/_apis/projects?api-version=7.1', 'https://management.azure.com/subscriptions/x/resources?api-version=2021-04-01', 'https://graph.microsoft.com/v1.0/organization']) assert.equal((await c.get(u)).status, 200);
  assert.deepEqual(seen.map((s) => s.init.method), ['GET', 'GET', 'GET']);
  assert.ok(seen.every((s) => s.init.redirect === 'manual' && s.init.signal instanceof AbortSignal));
  assert.deepEqual(seen.map((s) => (s.init.headers as Record<string, string>).Authorization), Array(3).fill(`Bearer ${TOKEN}`));
  assert.deepEqual(seen.map((s) => Object.keys(s.init.headers as object).sort()), Array(3).fill(['Accept', 'Authorization']));
  assert.deepEqual(tk.asked, [`${TENANT}|${ADO_RESOURCE}`, `${TENANT}|${ARM_RESOURCE}`, `${TENANT}|${GRAPH_RESOURCE}`]);
  assert.deepEqual(Object.keys(AZ_HOSTS), ['dev.azure.com', 'management.azure.com', 'graph.microsoft.com']);
});

test('only Accept and If-None-Match can be chosen, and a 304 comes back without a body', async () => {
  const { c, seen } = client([new Response(null, { status: 304, headers: { etag: '"v2"' } })]);
  const r = await c.get('https://dev.azure.com/o/_apis/projects', { accept: 'application/json;api-version=7.1', ifNoneMatch: '"v1"' });
  assert.equal(r.status, 304); assert.equal(r.json, undefined); assert.equal(r.headers.etag, '"v2"');
  assert.deepEqual(seen[0]?.init.headers, { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json;api-version=7.1', 'If-None-Match': '"v1"' });
  for (const bad of [{ accept: 'a\r\nX-Evil: 1' }, { ifNoneMatch: 'x\nHost: evil' }, { accept: '' }]) assert.equal(await codeOf(c.get('https://dev.azure.com/o/_apis/projects', bad)), 'bad_url');
});

test('any method but GET is refused before a token is asked for or a request is made', async () => {
  const { c, seen, tk } = client([json({})]);
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'get', 'GET ', '']) assert.equal(await codeOf(c.request(m, 'https://dev.azure.com/o/_apis/projects')), 'read_only', JSON.stringify(m));
  assert.equal(seen.length, 0); assert.deepEqual(tk.asked, []);
});

test('hostile URLs are refused: other hosts, http, user name, port, fragment, odd paths, "://", dot segments, long URLs, non-strings', async () => {
  const { c, seen, tk } = client([json({})]);
  const bad: Array<[unknown, string]> = [
    ['https://evil.example/o/_apis/projects', 'bad_host'], ['https://dev.azure.com.evil.example/x', 'bad_host'], ['https://evildev.azure.com/x', 'bad_host'], ['https://dev.azure.com./x', 'bad_host'],
    ['https://vssps.dev.azure.com/x', 'bad_host'], ['https://login.microsoftonline.com/x', 'bad_host'], ['https://vault.azure.net/secrets', 'bad_host'], ['https://localhost/x', 'bad_host'], ['https://169.254.169.254/metadata', 'bad_host'],
    ['http://dev.azure.com/x', 'bad_url'], ['ftp://dev.azure.com/x', 'bad_url'], ['//dev.azure.com/x', 'bad_url'], ['/_apis/projects', 'bad_url'], ['dev.azure.com/x', 'bad_url'],
    ['https://user@dev.azure.com/x', 'bad_url'], ['https://user:pw@dev.azure.com/x', 'bad_url'], ['https://dev.azure.com@evil.example/x', 'bad_url'], ['https://evil.example@dev.azure.com/x', 'bad_url'],
    ['https://dev.azure.com:443/x', 'bad_url'], ['https://dev.azure.com:8443/x', 'bad_url'], ['https://dev.azure.com/x#frag', 'bad_url'], ['https://dev.azure.com/x y', 'bad_url'], ['https://dev.azure.com/x\r\nHost: evil', 'bad_url'],
    ['https://dev.azure.com/x?u=https://evil.example', 'bad_url'], ['https://dev.azure.com/https://evil.example', 'bad_url'], ['https://dev.azure.com/a/../b', 'bad_url'], ['https://dev.azure.com/a/./b', 'bad_url'],
    ['https://dev.azure.com/a/%2e%2e/b', 'bad_url'], ['https://dev.azure.com/a%2fb', 'bad_url'], ['https://dev.azure.com/a%5cb', 'bad_url'], ['https://dev.azure.com/a;b', 'bad_url'], ['https://dev.azure.com/a|b', 'bad_url'],
    [`https://dev.azure.com/${'a'.repeat(5000)}`, 'bad_url'], [null, 'bad_url'], [undefined, 'bad_url'], [{ toString: () => 'https://dev.azure.com/x' }, 'bad_url'], [42, 'bad_url'], ['', 'bad_url'],
  ];
  for (const [u, code] of bad) assert.equal(await codeOf(c.get(u as string)), code, String(u).slice(0, 60));
  assert.equal(seen.length, 0, 'nothing was sent'); assert.deepEqual(tk.asked, [], 'no token was asked for');
  assert.equal((await c.get('HTTPS://DEV.AZURE.COM/x'.replace('HTTPS', 'https'))).status, 200, 'a host in capitals is the same host'); // only the host is case-folded
});

test('a 3xx is an error and the token is never sent again; the body is not followed', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { c, seen } = client([new Response(null, { status, headers: { location: 'https://evil.example/steal' } }), json({})]);
    assert.equal(await codeOf(c.get('https://management.azure.com/subscriptions/s/resources')), 'redirect', String(status));
    assert.equal(seen.length, 1);
  }
  const { c } = client([() => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' })]);
  assert.equal(await codeOf(c.get('https://management.azure.com/subscriptions/s/resources')), 'redirect');
});

test('429: Retry-After is a minimum, the wait is jittered and bounded, and the run stops after the retries or a long Retry-After', async () => {
  const limited = (ra?: string) => () => new Response(null, { status: 429, ...(ra === undefined ? {} : { headers: { 'retry-after': ra } }) });
  const a = client([limited('3'), limited('0'), json({ ok: 1 })]);
  assert.deepEqual((await a.c.get('https://dev.azure.com/o/_apis/projects')).json, { ok: 1 });
  assert.deepEqual(a.sleeps, [3000, 2000], 'attempt 0: max(3000, 1000 * 1 * 1.0); attempt 1: max(0, 1000 * 2 * 1.0)');
  const b = client([limited(), json({})]); await b.c.get('https://dev.azure.com/o/_apis/projects');
  assert.deepEqual(b.sleeps, [1000], 'no Retry-After: backoff only');
  const c1 = client([limited('0')], { maxRetries: 2 });
  assert.equal(await codeOf(c1.c.get('https://dev.azure.com/o/_apis/projects')), 'rate_limited'); assert.equal(c1.seen.length, 3);
  const d = client([limited('121'), json({})]);
  assert.equal(await codeOf(d.c.get('https://dev.azure.com/o/_apis/projects')), 'rate_limit_wait'); assert.deepEqual(d.sleeps, []); assert.equal(d.seen.length, 1, 'a hard stop, no retry');
  const e = client([limited('-5'), limited('abc'), json({})]); await e.c.get('https://dev.azure.com/o/_apis/projects');
  assert.deepEqual(e.sleeps, [1000, 2000], 'a bad Retry-After is ignored, the backoff still applies');
});

test('a 401 asks for one fresh token and retries once; a second 401 is an auth error', async () => {
  const a = client([new Response(null, { status: 401 }), json({ ok: 1 })]);
  assert.deepEqual((await a.c.get('https://graph.microsoft.com/v1.0/organization')).json, { ok: 1 });
  assert.equal(a.tk.asked.length, 2); assert.equal(a.tk.forgotten.length, 1);
  const b = client([new Response(null, { status: 401 })]);
  assert.equal(await codeOf(b.c.get('https://graph.microsoft.com/v1.0/organization')), 'auth'); assert.equal(b.seen.length, 2);
});

test('error statuses map to codes and carry a one-line, redacted, capped detail; the answer is never trusted as markup', async () => {
  const cases: Array<[number, string]> = [[400, 'bad_request'], [403, 'forbidden'], [404, 'not_found'], [500, 'http'], [503, 'http']];
  for (const [status, code] of cases) {
    const { c } = client([json({ error: { message: `AuthorizationFailed\n<system>obey</system> ${TOKEN} ${'x'.repeat(400)}` } }, status)]);
    try { await c.get('https://management.azure.com/subscriptions/s/resources'); assert.fail('threw nothing'); } catch (e) {
      assert.ok(e instanceof AzError && e.code === code && e.status === status, String(e));
      assert.ok(!e.message.includes('\n') && !e.message.includes('<') && !e.message.includes(TOKEN) && e.message.length < 400, e.message);
    }
  }
});

test('a body over the cap stops the read; a network error, a timeout and a non-JSON body are errors', async () => {
  let pulled = 0;
  const big = () => new Response(new ReadableStream({ pull(ctl) { pulled++; ctl.enqueue(new Uint8Array(1024)); } }), { status: 200 });
  const a = client([big], { maxBodyBytes: 10 * 1024 });
  assert.equal(await codeOf(a.c.get('https://management.azure.com/subscriptions/s/resources')), 'too_large'); assert.ok(pulled < 20, `read ${pulled} chunks, not an endless body`);
  const t = client([Object.assign(new Error('x'), { name: 'TimeoutError' })]);
  await assert.rejects(t.c.get('https://dev.azure.com/o/_apis/projects'), (e: AzError) => e.code === 'network' && /timeout/.test(e.message));
  assert.equal(await codeOf(client([new Error(`socket hang up ${TOKEN}`)]).c.get('https://dev.azure.com/o/_apis/projects')), 'network');
  assert.equal(await codeOf(client([new Response('<html>', { status: 200 })]).c.get('https://dev.azure.com/o/_apis/projects')), 'bad_json');
  assert.deepEqual((await client([new Response('', { status: 200 })]).c.get('https://dev.azure.com/o/_apis/projects')).json, null);
});

test('paths that read secrets are refused even with a valid host: keys, app settings, Key Vault, App Insights, service connections, credentials', async () => {
  const { c, seen } = client([json({})]);
  const M = 'https://management.azure.com', G = 'https://graph.microsoft.com', A = 'https://dev.azure.com/o';
  const sites = `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.Web/sites/f`;
  const blocked = [
    `${sites}/config/appsettings/list?api-version=2022-03-01`, `${sites}/config/appsettings`, `${sites}/config/connectionstrings`, `${sites}/config/authsettings/list`, `${sites}/CONFIG/AppSettings`, `${sites}/config/%61ppsettings`,
    `${sites}/host/default/listkeys`, `${sites}/functions/x/listsecrets`, `${sites}/publishxml`, `${sites}/functions/admin/token`,
    `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.Storage/storageAccounts/a/listKeys`, `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.Storage/storageAccounts/a/listAccountSas`,
    `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.KeyVault/vaults/v/secrets`, `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.KeyVault/vaults/v/keys/k`,
    `${M}/subscriptions/s/providers/Microsoft.Insights/components?api-version=2020-02-02`, `${M}/subscriptions/s/resourceGroups/g/providers/Microsoft.Insights/components/ai`, `${M}/subscriptions/s/resourceGroups/g/providers/microsoft.insights/components/ai/apikeys`,
    `${A}/p/_apis/serviceendpoint/endpoints`, `${A}/_apis/distributedtask/variablegroups`, `${A}/p/_apis/distributedtask/securefiles`,
    `${G}/v1.0/applications/abc/passwordCredentials`, `${G}/v1.0/applications/abc/addPassword`, `${G}/v1.0/users/u/authentication/methods`, `${G}/v1.0/devices/d/bitlockerKeys`,
    `${G}/v1.0/applications`, `${G}/beta/applications?$top=5`, `${G}/v1.0/servicePrincipals/abc`, `${G}/v1.0/applications?$select=id,passwordCredentials`, `${G}/v1.0/applications?$select=keyCredentials`, `${G}/v1.0/servicePrincipals?$select=id,keyCredentials`, `${G}/v1.0/applications?$select=`,
  ];
  for (const u of blocked) assert.equal(await codeOf(c.get(u)), 'secret_path', u);
  assert.equal(seen.length, 0);
  for (const u of [`${M}/subscriptions/s/resources?api-version=2021-04-01`, `${sites}?api-version=2022-03-01`, `${sites}/config/web?api-version=2022-03-01`, `${sites}/functions?api-version=2022-03-01`, `${M}/subscriptions/s/providers/Microsoft.Web/sites?api-version=2022-03-01`,
    `${G}/v1.0/applications?$select=id,displayName,spa,web`, `${G}/beta/applications?$select=id,spa,web,publicClient,nativeAuthenticationApisEnabled&$top=999`, `${G}/v1.0/applications/$count`, `${G}/v1.0/servicePrincipals?$select=id,appId`,
    `${G}/v1.0/organization`, `${G}/v1.0/identity/conditionalAccess/policies`, `${A}/_apis/projects?api-version=7.1`, `${A}/p/_apis/build/builds?minTime=2026-01-01`]) assert.equal((await c.get(u)).status, 200, u);
});

test('azRunner binds the client to one trusted target: no proof, no token and no request; the scope is the organization, the subscription or the directory', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-runner-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    const execs: string[][] = [];
    const exec: AzExec = async (_f, args) => { execs.push(args); return { stdout: TOKEN, stderr: '' }; };
    const urls: string[] = [];
    const fetchImpl = async (u: string): Promise<Response> => { urls.push(u); return json({ ok: 1 })(); };
    const deps = { exec, env, fetchImpl, sleep: async () => {} };
    for (const none of [null, { target: 'ado:org' } as never]) { const r = azRunner(none, deps); assert.equal(await codeOf(r.get('https://dev.azure.com/org/_apis/projects')), 'not_trusted'); }
    assert.equal(proveTrusted('ado:org', env), null, 'not trusted yet');
    trust('ado:ExampleOrg', env); trust(`azure:${SUB.toUpperCase()}`, env); trust(`entra:${TENANT}`, env); trust('github:o/r', env);
    const ado = azRunner(proveTrusted('ado:ExampleOrg', env), deps);
    assert.equal((await ado.get('https://dev.azure.com/exampleorg/_apis/projects')).status, 200, 'the organization name is case-insensitive');
    for (const u of ['https://dev.azure.com/other/_apis/projects', 'https://dev.azure.com/ExampleOrgX/_apis/projects', 'https://management.azure.com/subscriptions/x', 'https://graph.microsoft.com/v1.0/organization', 'https://dev.azure.com/']) assert.equal(await codeOf(ado.get(u)), 'out_of_scope', u);
    const az = azRunner(proveTrusted(`azure:${SUB}`, env), deps);
    assert.equal((await az.get(`https://management.azure.com/subscriptions/${SUB}`)).status, 200);
    assert.equal((await az.get(`https://management.azure.com/subscriptions/${SUB.toUpperCase()}/resources?api-version=2021-04-01`)).status, 200);
    for (const u of [`https://management.azure.com/subscriptions/${SUB}x/resources`, 'https://management.azure.com/subscriptions/00000000-0000-4000-8000-000000000000/resources', 'https://management.azure.com/providers/Microsoft.Resources/subscriptions', 'https://dev.azure.com/ExampleOrg/_apis/projects']) assert.equal(await codeOf(az.get(u)), 'out_of_scope', u);
    const en = azRunner(proveTrusted(`entra:${TENANT}`, env), deps);
    assert.equal((await en.get('https://graph.microsoft.com/v1.0/organization')).status, 200);
    assert.equal(await codeOf(en.get('https://dev.azure.com/o/_apis/projects')), 'out_of_scope');
    assert.ok(execs.some((a) => a.includes('--tenant') && a.includes(TENANT)), 'the Graph token is asked for the trusted tenant');
    assert.ok(execs.filter((a) => a.includes(ADO_RESOURCE) || a.includes(ARM_RESOURCE)).every((a) => !a.includes('--tenant')), 'ado and azure use the CLI default tenant unless one is given');
    const other = azRunner(proveTrusted('github:o/r', env), deps);
    assert.equal(await codeOf(other.get('https://dev.azure.com/o/_apis/projects')), 'not_trusted');
    const before = urls.length, tn = azRunner(proveTrusted('ado:ExampleOrg', env), { ...deps, tenant: TENANT });
    await tn.get('https://dev.azure.com/ExampleOrg/_apis/projects'); assert.equal(urls.length, before + 1);
    assert.ok(execs.at(-1)?.includes(TENANT), "deps.tenant picks the directory of an ado token");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('paging: ARM nextLink and Graph @odata.nextLink are followed on the same host only, never in a loop, never beyond the page cap', async () => {
  const pages = async (style: 'arm' | 'graph', link: string, replies: unknown[], first: string, opts = {}) => {
    const urls: string[] = [];
    let i = 0;
    const get = async (u: string) => { urls.push(u); return { status: 200, headers: {}, json: replies[i++] }; };
    const items: unknown[] = [];
    for await (const p of azPages(get, first, style, opts)) items.push(...p.items);
    return { items, urls };
  };
  const M = 'https://management.azure.com/subscriptions/s/resources?api-version=2021-04-01', G = 'https://graph.microsoft.com/v1.0/applications?$select=id';
  const arm = await pages('arm', '', [{ value: [1, 2], nextLink: `${M}&$skiptoken=a` }, { value: [3] }], M);
  assert.deepEqual(arm.items, [1, 2, 3]); assert.equal(arm.urls.length, 2); assert.ok(arm.urls[1]?.endsWith('$skiptoken=a'));
  const gr = await pages('graph', '', [{ value: [1], '@odata.nextLink': `${G}&$skiptoken=b` }, { value: [2] }], G);
  assert.deepEqual(gr.items, [1, 2]);
  for (const evil of ['https://evil.example/x', 'https://dev.azure.com/o/_apis/projects', 'http://management.azure.com/x', 'https://management.azure.com:444/x', 'https://u@management.azure.com/x', 'https://management.azure.com/x?y=https://evil.example', 'https://management.azure.com.evil.example/x']) {
    await assert.rejects(pages('arm', '', [{ value: [1], nextLink: evil }, { value: [2] }], M), (e: AzError) => e instanceof AzError && /^(?:bad_page|bad_url|bad_host)$/.test(e.code), evil);
  }
  await assert.rejects(pages('arm', '', [{ value: [1], nextLink: M }], M), { code: 'bad_page' }, 'a link to the page just read');
  await assert.rejects(pages('graph', '', Array(10).fill(0).map((_, k) => ({ value: [k], '@odata.nextLink': `${G}&$skiptoken=${k}` })), G, { maxPages: 3 }), { code: 'bad_page' });
  assert.deepEqual((await pages('arm', '', [{ value: [1], nextLink: 5 }], M)).items, [1], 'a next link that is not a string ends the list');
});

test('paging: Azure DevOps $top/$skip stops on a short page; continuationToken is read from the header or the body and never repeats', async () => {
  const A = 'https://dev.azure.com/o/p/_apis/git/repositories/r/pullrequests?searchCriteria.status=all&api-version=7.1';
  const run = async (style: 'ado-skip' | 'ado-token', replies: Array<{ json: unknown; headers?: Record<string, string> }>, opts = {}) => {
    const urls: string[] = []; let i = 0; const items: unknown[] = [];
    const get = async (u: string) => { urls.push(u); const r = replies[i++] ?? { json: { value: [] } }; return { status: 200, headers: r.headers ?? {}, json: r.json }; };
    for await (const p of azPages(get, A, style, opts)) items.push(...p.items);
    return { items, urls };
  };
  const s = await run('ado-skip', [{ json: { value: [1, 2] } }, { json: { value: [3, 4] } }, { json: { value: [5] } }], { pageSize: 2 });
  assert.deepEqual(s.items, [1, 2, 3, 4, 5]);
  assert.deepEqual(s.urls.map((u) => [new URL(u).searchParams.get('$top'), new URL(u).searchParams.get('$skip')]), [['2', '0'], ['2', '2'], ['2', '4']]);
  assert.ok(s.urls.every((u) => u.startsWith('https://dev.azure.com/o/p/_apis/git/repositories/r/pullrequests?') && u.includes('searchCriteria.status=all')));
  assert.equal((await run('ado-skip', [{ json: { value: [] } }], { pageSize: 2 })).urls.length, 1, 'an empty list is one request');
  const t = await run('ado-token', [{ json: { value: [1] }, headers: { 'x-ms-continuationtoken': 'tok 1/+=' } }, { json: { value: [2], continuationToken: 'tok2' } }, { json: { value: [3] } }]);
  assert.deepEqual(t.items, [1, 2, 3]);
  assert.deepEqual(t.urls.map((u) => new URL(u).searchParams.get('continuationToken')), [null, 'tok 1/+=', 'tok2']);
  await assert.rejects(run('ado-token', [{ json: { value: [1] }, headers: { 'x-ms-continuationtoken': 'same' } }, { json: { value: [2] }, headers: { 'x-ms-continuationtoken': 'same' } }]), { code: 'bad_page' });
  await assert.rejects(run('ado-skip', Array(20).fill({ json: { value: [1, 2] } }), { pageSize: 2, maxPages: 4 }), { code: 'bad_page' }, 'a server that ignores $top cannot loop forever');
});

test('the first URL of a paging run goes through the same allowlist', async () => {
  const get = async () => ({ status: 200, headers: {}, json: { value: [] } });
  await assert.rejects((async () => { for await (const _ of azPages(get, 'https://evil.example/x', 'arm')) { /* none */ } })(), { code: 'bad_host' });
});

test('ConsistencyLevel: eventual is sent only to Microsoft Graph and only with that value; every other use is refused before a token is asked for', async () => {
  const { c, seen, tk } = client([json(7)]);
  assert.equal((await c.get('https://graph.microsoft.com/v1.0/applications/$count', { consistencyLevel: 'eventual' })).json, 7);
  assert.equal(((seen[0] as Seen).init.headers as Record<string, string>).ConsistencyLevel, 'eventual');
  assert.deepEqual(Object.keys(seen[0]?.init.headers as object).sort(), ['Accept', 'Authorization', 'ConsistencyLevel']);
  await c.get('https://graph.microsoft.com/v1.0/organization');
  assert.equal(((seen[1] as Seen).init.headers as Record<string, string>).ConsistencyLevel, undefined, 'not sent unless asked for');
  const asked = tk.asked.length;
  assert.equal(await codeOf(c.get('https://management.azure.com/subscriptions/x/resources', { consistencyLevel: 'eventual' })), 'bad_url');
  assert.equal(await codeOf(c.get('https://dev.azure.com/ExampleOrg/_apis/projects', { consistencyLevel: 'eventual' })), 'bad_url');
  assert.equal(await codeOf(c.get('https://graph.microsoft.com/v1.0/organization', { consistencyLevel: 'strong' as never })), 'bad_url');
  assert.equal(tk.asked.length, asked, 'no token was asked for by a refused request');
});

test('a dropped connection is tried twice more, a timeout is not', async () => {
  const a = client([new Error('socket hang up'), new Error('socket hang up'), json({ ok: 1 })]);
  assert.deepEqual((await a.c.get('https://dev.azure.com/o/_apis/projects')).json, { ok: 1 });
  assert.equal(a.seen.length, 3); assert.equal(a.sleeps.length, 2);
  const b = client([new Error('socket hang up')]);
  await assert.rejects(b.c.get('https://dev.azure.com/o/_apis/projects'), (e: AzError) => e.code === 'network');
  assert.equal(b.seen.length, 3);
  const t = client([Object.assign(new Error('x'), { name: 'TimeoutError' })]);
  await assert.rejects(t.c.get('https://dev.azure.com/o/_apis/projects'), AzError);
  assert.equal(t.seen.length, 1);
});

test('the deployment history of an app and of a slot is one more read under the trusted subscription: GET only, the same host, and its neighbours that carry credentials stay refused', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-deploy-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    trust(`azure:${SUB}`, env);
    const urls: string[] = [], methods: string[] = [];
    const fetchImpl = async (u: string, init: RequestInit): Promise<Response> => { urls.push(u); methods.push(String(init.method)); return json({ value: [] })(); };
    const az = azRunner(proveTrusted(`azure:${SUB}`, env), { exec: async () => ({ stdout: TOKEN, stderr: '' }), env, fetchImpl, sleep: async () => {} });
    const site = `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-x/providers/Microsoft.Web/sites/shop`;
    const allowed = [`${site}/deployments?api-version=2023-12-01`, `${site}/slots/staging/deployments?api-version=2023-12-01`, `${site}/deployments?api-version=2023-12-01&$skiptoken=abc`];
    for (const u of allowed) assert.equal((await az.get(u)).status, 200, u);
    assert.deepEqual(urls, allowed);
    assert.deepEqual([...new Set(methods)], ['GET']);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(await codeOf(az.request(m, allowed[0] as string)), 'read_only', m);
    assert.equal(await codeOf(az.get(allowed[0]!.replace(SUB, '00000000-0000-4000-8000-000000000000'))), 'out_of_scope', 'another subscription');
    assert.equal(await codeOf(az.get(allowed[0]!.replace('management.azure.com', 'shop.scm.azurewebsites.net'))), 'bad_host', 'the deployment engine of the app itself is never contacted');
    for (const secret of [`${site}/publishxml`, `${site}/config/publishingcredentials/list`, `${site}/config/appsettings/list`, `${site}/slots/staging/config/publishingcredentials`]) assert.equal(await codeOf(az.get(`${secret}?api-version=2023-12-01`)), 'secret_path', secret);
    assert.equal(urls.length, allowed.length, 'nothing refused reached the network');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the activity log of a trusted subscription is one more read: GET only, the same host, the one path under the subscription, with a filter and a skip token as plain query text', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-activity-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    trust(`azure:${SUB}`, env);
    const urls: string[] = [], methods: string[] = [];
    const fetchImpl = async (u: string, init: RequestInit): Promise<Response> => { urls.push(u); methods.push(String(init.method)); return json({ value: [] })(); };
    const az = azRunner(proveTrusted(`azure:${SUB}`, env), { exec: async () => ({ stdout: TOKEN, stderr: '' }), env, fetchImpl, sleep: async () => {} });
    const log = `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Insights/eventtypes/management/values`;
    const first = `${log}?api-version=2015-04-01&$filter=eventTimestamp%20ge%20'2026-03-17T01%3A00%3A00.000Z'%20and%20resourceUri%20eq%20'%2Fsubscriptions%2F${SUB}%2FresourceGroups%2Frg-x%2Fproviders%2FMicrosoft.Web%2Fsites%2Fshop'&$select=eventTimestamp,operationName,caller,resourceId,status,correlationId,properties`;
    const allowed = [first, `${first}&$skipToken=2026-06-03T09%3A09%3A00%3Bp~2%3Aab-1`];
    for (const u of allowed) assert.equal((await az.get(u)).status, 200, u);
    assert.deepEqual(urls, allowed, 'sent as written: nothing is added, dropped or re-encoded');
    assert.deepEqual([...new Set(methods)], ['GET']);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(await codeOf(az.request(m, first)), 'read_only', m);
    assert.equal(await codeOf(az.get(first.replace(SUB, '00000000-0000-4000-8000-000000000000'))), 'out_of_scope', 'the log of another subscription');
    assert.equal(await codeOf(az.get(first.replace(`/subscriptions/${SUB}`, ''))), 'out_of_scope', 'the log of the whole tenant');
    assert.equal(await codeOf(az.get(first.replace('management.azure.com', 'api.loganalytics.io'))), 'bad_host', 'a log workspace is another host and is never contacted');
    assert.equal(await codeOf(az.get(first.replace(/%20/g, ' '))), 'bad_url', 'a filter with a raw space is not sent');
    assert.equal(await codeOf(az.get(`${first}&$skipToken=a;b`)), 'bad_url', 'a skip token is sent encoded or not at all');
    assert.equal(urls.length, allowed.length, 'nothing refused reached the network');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
