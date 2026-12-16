// Edge cases of the Azure client, its token source, paging and the process runner that the other az tests do not reach (lib/fetch/az.ts,
// lib/fetch/az-exec.ts): undecodable paths, bodies that fail or refuse to close, defaults of the injected seams, error-body shapes, the
// trust binding with every dependency given. Fake fetch and fake exec only; no network, no process.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AzError, azPages, azRunner, azTokenSource, makeAzClient } from '../lib/fetch/az.ts';
import type { AzClientOptions, AzExec, AzTokenSource } from '../lib/fetch/az.ts';
import { type AzExecRefusal, azCommand, findOnPath, nodeAzExec } from '../lib/fetch/az-exec.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'FAKE-more-token-0123456789abcdef.aaa.bbb';
const tokens: AzTokenSource = { get: async () => TOKEN, forget: () => {} };
const codeOf = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'ok'; } catch (e) { return e instanceof AzError ? e.code : `other:${(e as Error).message}`; } };
const client = (reply: () => Response | Promise<Response>, extra: Partial<AzClientOptions> = {}) => makeAzClient({ tokens, fetchImpl: async () => reply(), sleep: async () => {}, ...extra });
const URL1 = 'https://dev.azure.com/o/_apis/projects';
/** A response whose body is a stream the test controls. */
const streamed = (start: (c: ReadableStreamDefaultController<Uint8Array>) => void, cancel?: () => void, status = 200): Response =>
  new Response(new ReadableStream<Uint8Array>({ start, ...(cancel ? { cancel } : {}) }), { status });

test('a path that does not decode is refused before a token is asked for', async () => {
  let asked = 0;
  const c = makeAzClient({ tokens: { get: async () => { asked++; return TOKEN; }, forget: () => {} }, fetchImpl: async () => new Response('{}') });
  assert.equal(await codeOf(c.get('https://dev.azure.com/o/%zz/_apis')), 'secret_path');
  assert.equal(asked, 0);
});

test('a host-only URL is the root path; a Graph applications list with a harmless $select is allowed, one without or with a secret field is not', async () => {
  const seen: string[] = [];
  const c = client(() => new Response('{}'), { fetchImpl: async (u) => { seen.push(u); return new Response('{}'); } });
  await c.get('https://graph.microsoft.com');
  assert.deepEqual(seen, ['https://graph.microsoft.com/']);
  assert.equal((await c.get('https://graph.microsoft.com/v1.0/applications?$select=id,displayName')).status, 200);
  assert.equal(await codeOf(c.get('https://graph.microsoft.com/v1.0/applications')), 'secret_path');
  assert.equal(await codeOf(c.get('https://graph.microsoft.com/v1.0/servicePrincipals?$select=id,passwordCredentials')), 'secret_path');
  assert.equal((await c.get('https://graph.microsoft.com/v1.0/applications/$count')).status, 200);
});

test('a bad tenant is refused when the client is built', () => {
  assert.throws(() => makeAzClient({ tokens, tenant: 'contoso' }), { code: 'bad_url' });
  assert.ok(makeAzClient({ tokens, tenant: TENANT.toUpperCase() }));
});

test('ConsistencyLevel: only `eventual`, only for Graph, and it is sent as a header', async () => {
  const heads: Array<Record<string, string>> = [];
  const c = client(() => new Response('{}'), { fetchImpl: async (_u, init) => { heads.push(init.headers as Record<string, string>); return new Response('{}'); } });
  await c.get('https://graph.microsoft.com/v1.0/users?$count=true', { consistencyLevel: 'eventual' });
  assert.equal(heads[0]?.ConsistencyLevel, 'eventual');
  assert.equal(await codeOf(c.get(URL1, { consistencyLevel: 'eventual' })), 'bad_url');
  assert.equal(await codeOf(c.get('https://graph.microsoft.com/v1.0/users', { consistencyLevel: 'strong' as never })), 'bad_url');
});

test('the defaults of fetch, sleep and random are used when none is injected: a 429 waits for real, then succeeds', async (t) => {
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => (n++ === 0 ? new Response('', { status: 429 }) : new Response('{"a":1}')));
  const c = makeAzClient({ tokens, backoffMs: 1 });
  assert.deepEqual((await c.get(URL1)).json, { a: 1 });
  assert.equal(n, 2);
});

test('a Retry-After that is not a number is ignored, and a body-less answer with a header-only 429 still backs off', async () => {
  const sleeps: number[] = [];
  let n = 0;
  const c = makeAzClient({ tokens, backoffMs: 100, random: () => 0.5, sleep: async (ms) => { sleeps.push(ms); }, fetchImpl: async () => (n++ < 2 ? new Response('', { status: 429, headers: { 'retry-after': 'soon' } }) : new Response('{}')) });
  await c.get(URL1);
  assert.deepEqual(sleeps, [100, 200]);
});

test('a body that will not close does not hide the redirect or the 401 retry', async () => {
  const stuck = (status: number) => (): Response => streamed(() => {}, () => { throw new Error('cannot cancel'); }, status === 302 ? 302 : status);
  assert.equal(await codeOf(client(stuck(302)).get(URL1)), 'redirect');
  let n = 0;
  const c = client(() => (n++ === 0 ? streamed(() => {}, () => { throw new Error('cannot cancel'); }, 401) : new Response('{"ok":true}')));
  assert.deepEqual((await c.get(URL1)).json, { ok: true });
});

test('a response without a readable body stream is read as text and still capped', async () => {
  const noStream = (text: string) => ({ status: 200, ok: true, type: 'basic', headers: new Headers(), body: null, text: async () => text, }) as unknown as Response;
  assert.deepEqual((await client(() => noStream('{"a":2}')).get(URL1)).json, { a: 2 });
  assert.equal(await codeOf(client(() => noStream('x'.repeat(50)), { maxBodyBytes: 10 }).get(URL1)), 'too_large');
});

test('a streamed body over the cap is abandoned even when the stream cannot be cancelled', async () => {
  const big = (): Response => streamed((c) => { c.enqueue(new TextEncoder().encode('x'.repeat(40))); }, () => { throw new Error('cannot cancel'); });
  assert.equal(await codeOf(client(big, { maxBodyBytes: 10 }).get(URL1)), 'too_large');
});

test('an empty 200 body is null; a non-JSON body is bad_json', async () => {
  assert.equal((await client(() => new Response('  ')).get(URL1)).json, null);
  assert.equal(await codeOf(client(() => new Response('<html>')).get(URL1)), 'bad_json');
});

test('a stream that fails while it is read is a network error: a timeout by name, anything else by its redacted message', async () => {
  const failing = (e: Error) => (): Response => streamed((c) => { c.error(e); });
  const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' });
  await assert.rejects(client(failing(timeout)).get(URL1), (e: AzError) => e.code === 'network' && /reading the answer.*: timeout/.test(e.message));
  await assert.rejects(client(failing(new Error('connection reset'))).get(URL1), (e: AzError) => e.code === 'network' && /connection reset/.test(e.message));
});

test('a failed fetch is a network error: a timeout by name, anything else by its message, and a non-Error throw has no message', async () => {
  const throwing = (e: unknown) => makeAzClient({ tokens, fetchImpl: async () => { throw e; } });
  await assert.rejects(throwing(Object.assign(new Error('x'), { name: 'TimeoutError' })).get(URL1), /: timeout/);
  await assert.rejects(throwing(new Error('socket hang up')).get(URL1), /socket hang up/);
  assert.equal(await codeOf(throwing(undefined).get(URL1)), 'network');
});

test('the detail of a 400, 403 or 404 comes from error.message or message, one line and capped; other bodies add nothing', async () => {
  const err = (status: number, body: string) => client(() => new Response(body, { status }));
  await assert.rejects(err(403, '{"error":{"message":"no access\\nto this"}}').get(URL1), (e: AzError) => e.code === 'forbidden' && e.status === 403 && /: no access to this$/.test(e.message));
  await assert.rejects(err(404, '{"message":"gone"}').get(URL1), (e: AzError) => e.code === 'not_found' && /: gone$/.test(e.message));
  await assert.rejects(err(400, '{"error":{"message":5}}').get(URL1), (e: AzError) => e.code === 'bad_request' && e.message.endsWith('/_apis/projects'));
  await assert.rejects(err(400, 'not json').get(URL1), (e: AzError) => e.code === 'bad_request' && e.message.endsWith('/_apis/projects'));
  await assert.rejects(err(500, '{"message":"secret detail"}').get(URL1), (e: AzError) => e.code === 'http' && !e.message.includes('secret detail'));
  await assert.rejects(err(401, '{}').get(URL1), (e: AzError) => e.code === 'auth');
});

test('only GET is allowed through request()', async () => {
  assert.equal(await codeOf(client(() => new Response('{}')).request('POST', URL1)), 'read_only');
});

test('the token source: an answer that is not text counts as empty; a failure without a code or stderr is still a clear error', async () => {
  const exec = (r: unknown): AzExec => (async () => r as never);
  await assert.rejects(azTokenSource(exec(undefined)).get(undefined, 'https://management.azure.com/'), /no token; run az login/);
  await assert.rejects(azTokenSource(exec({ stdout: 5, stderr: '' })).get(undefined, 'https://management.azure.com/'), /no token/);
  const boom: AzExec = async () => { throw 'plain failure'; };
  await assert.rejects(azTokenSource(boom).get(undefined, 'https://management.azure.com/'), (e: AzError) => /failed\): ; run az login$/.test(e.message));
  const boomT: AzExec = async () => { throw Object.assign(new Error('x'), { code: 3, stderr: 'bad' }); };
  await assert.rejects(azTokenSource(boomT).get(TENANT, 'https://management.azure.com/'), /exit 3\): bad; run az login --tenant /);
});

test('azPages: a list may be the body itself or a `value`; nothing else is a list; a non-object link source is no link', async () => {
  const run = async (style: 'arm' | 'graph' | 'ado-skip' | 'ado-token', replies: unknown[], opts = {}): Promise<unknown[][]> => {
    let i = 0; const out: unknown[][] = [];
    const get = async (): Promise<{ status: number; headers: Record<string, string>; json: unknown }> => ({ status: 200, headers: {}, json: replies[i++] });
    for await (const p of azPages(get, URL1, style, opts)) out.push(p.items);
    return out;
  };
  assert.deepEqual(await run('arm', [[1, 2]]), [[1, 2]]);
  assert.deepEqual(await run('arm', [null]), [[]]);
  assert.deepEqual(await run('graph', [{ value: 'no' }]), [[]]);
  assert.deepEqual(await run('ado-skip', [[1], [2], []], { pageSize: 1 }), [[1], [2], []]);
});

test('azPages: the accept option is passed on, and a repeated or foreign next link is refused', async () => {
  const seen: unknown[] = [];
  const get = async (_u: string, o?: unknown) => { seen.push(o); return { status: 200, headers: {}, json: { value: [1], nextLink: 'https://management.azure.com/subscriptions/x?p=2' } }; };
  await assert.rejects(async () => { for await (const _p of azPages(get, 'https://management.azure.com/subscriptions/x?p=2', 'arm', { accept: 'application/json' })) { /* drain */ } }, /the page just read/);
  assert.deepEqual(seen, [{ accept: 'application/json' }]);
  const other = async () => ({ status: 200, headers: {}, json: { value: [], nextLink: 'https://graph.microsoft.com/v1.0/x' } });
  await assert.rejects(async () => { for await (const _p of azPages(other, 'https://management.azure.com/subscriptions/x', 'arm')) { /* drain */ } }, /another host/);
});

test('azRunner with every dependency given: the injected env, clock and random reach the token source and the client', async (t2) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-more-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    trust('ado:ExampleOrg', env);
    let execs = 0, t = 0, replies = 0;
    const U = 'https://dev.azure.com/ExampleOrg/_apis/projects', sleeps: number[] = [];
    const exec: AzExec = async () => { execs++; return { stdout: TOKEN, stderr: '' }; };
    const r = azRunner(proveTrusted('ado:ExampleOrg', env), { exec, env, now: () => t, random: () => 0, sleep: async (ms) => { sleeps.push(ms); }, fetchImpl: async () => (replies++ === 0 ? new Response('', { status: 429 }) : new Response('{}')) });
    await r.get(U); await r.get(U);
    assert.deepEqual(sleeps, [700], 'the injected random and sleep reached the client (1000 ms * 0.7)');
    assert.equal(execs, 1, 'cached');
    t += 16 * 60_000;
    await r.get(U);
    assert.equal(execs, 2, 'the injected clock expired the cache');
    const bare = azRunner(proveTrusted('ado:ExampleOrg', env), { exec, fetchImpl: async () => new Response('{}') });
    await bare.get(U);
    const viaGlobal: string[] = [];
    t2.mock.method(globalThis, 'fetch', async (u: string) => { viaGlobal.push(u); return new Response('{}'); });
    await azRunner(proveTrusted('ado:ExampleOrg', env), { exec }).get(U);
    assert.deepEqual(viaGlobal, [U], 'without an injected fetch the global one is used');
    assert.equal(await codeOf(azRunner(null, { exec }).request('GET', URL1)), 'not_trusted');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- az-exec
test('findOnPath: its default file test is the real file system; a variable that exists without a value finds nothing', () => {
  assert.equal(findOnPath('az.exe', { PATH: 'C:\\no-such-folder-for-plangraph-tests' }), null);
  assert.equal(findOnPath('az.exe', { Path: undefined }), null);
  assert.equal(findOnPath('az.exe', {}), null);
  if (process.platform === 'win32') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'az-path-'));
    try { fs.writeFileSync(path.join(dir, 'az.exe'), ''); assert.equal(findOnPath('az.exe', { PATH: dir }), `${dir.replace(/\//g, '\\')}\\az.exe`); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('azCommand: a non-string argument is refused; the Windows shell is found from SystemRoot, SYSTEMROOT, windir or WINDIR, else the default, and a root that is not plain is ignored', () => {
  assert.throws(() => azCommand([5 as never], {}, 'linux'), (e: AzExecRefusal) => e.code === 'EREFUSED');
  const cmd = 'C:\\tools\\az.cmd', isFile = (p: string): boolean => p === cmd;
  const shellOf = (env: Record<string, string>): string => azCommand(['account'], { PATH: 'C:\\tools', ...env }, 'win32', isFile).file;
  assert.equal(shellOf({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\cmd.exe');
  assert.equal(shellOf({ SYSTEMROOT: 'D:\\Win2\\' }), 'D:\\Win2\\System32\\cmd.exe');
  assert.equal(shellOf({ windir: 'E:\\W3' }), 'E:\\W3\\System32\\cmd.exe');
  assert.equal(shellOf({ WINDIR: 'F:\\W4' }), 'F:\\W4\\System32\\cmd.exe');
  assert.equal(shellOf({}), 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(shellOf({ SystemRoot: 'D:\\Win&calc' }), 'C:\\Windows\\System32\\cmd.exe');
});

test('nodeAzExec: the default platform and the default process runner are used when no seam is given', async () => {
  const calls: string[] = [];
  const run = nodeAzExec({ exec: async (file, args) => { calls.push(`${file} ${args[0]}`); return { stdout: 'out', stderr: '' }; } });
  const opts = { env: { PATH: '/bin' }, shell: false as const, maxBuffer: 1024, timeout: 1000, windowsHide: true as const };
  if (process.platform === 'win32') await assert.rejects(run('az', ['account'], opts), (e: AzExecRefusal) => e.code === 'ENOENT');
  else assert.deepEqual(await run('az', ['account'], opts), { stdout: 'out', stderr: '' });
  const real = nodeAzExec({ platform: 'win32' });
  await assert.rejects(real('az', ['account'], { ...opts, env: {} }), (e: AzExecRefusal) => e.code === 'ENOENT');
  await assert.rejects(real('sh', ['-c', 'x'], opts), (e: AzExecRefusal) => e.code === 'EREFUSED');
});
