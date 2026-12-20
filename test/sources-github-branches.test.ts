// lib/sources/github/api.ts branches: the client with offline fakes only (an injected fetch, or a replaced globalThis.fetch that never leaves the process).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GhError, makeGithubGet, nextLink } from '../lib/sources/github/api.ts';

const PATH = '/repos/Acme/api/pulls?state=all&per_page=100&page=1';
const TOKEN = `unit-${randomUUID()}`;
type Init = { headers: Record<string, string>; method: string; redirect: string; signal: AbortSignal };
const fake = (res: Response | (() => Response | Promise<Response>), seen: { url?: string; init?: Init }[] = []) => async (url: string, init?: unknown) => {
  seen.push({ url, init: init as Init });
  return typeof res === 'function' ? res() : res;
};
const code = async (p: Promise<unknown>): Promise<GhError> => { try { await p; } catch (e) { assert.ok(e instanceof GhError, String(e)); return e; } throw new Error('no error'); };

test('a path that is not a repository pulls list is refused before the token is read', async () => {
  let read = 0;
  const get = makeGithubGet({ token: () => { read++; return TOKEN; }, tokenName: 'X', fetch: fake(new Response('[]')) });
  for (const p of ['/user', '/repos/Acme/api/issues?page=1', '/repos/Acme/api/pulls', 'https://evil.example/repos/a/b/pulls?x=1', '/repos/Acme/api/pulls?q=a b']) assert.equal((await code(get(p))).code, 'bad_path', p);
  assert.equal(read, 0);
});
test('no token, an empty token: no request is made and only the variable name is told', async () => {
  const seen: unknown[] = [];
  for (const t of [undefined, '']) {
    const e = await code(makeGithubGet({ token: () => t, tokenName: 'ACME_PR_READER', fetch: fake(new Response('[]'), seen as never) })(PATH));
    assert.equal(e.code, 'no_token');
    assert.match(e.message, /ACME_PR_READER is not set or is empty/);
  }
  assert.equal(seen.length, 0);
});
test('a good request sends the token only in the Authorization header, GET, no redirect following; headers are lower-cased', async () => {
  const seen: { url?: string; init?: Init }[] = [];
  const get = makeGithubGet({ token: () => TOKEN, tokenName: 'X', timeoutMs: 5000, fetch: fake(new Response('[{"number":1}]', { status: 200, headers: { 'X-RateLimit-Remaining': '7', Link: '<https://api.github.com/repos/Acme/api/pulls?page=2>; rel="next"' } }), seen) });
  const r = await get(PATH);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, [{ number: 1 }]);
  assert.equal(r.headers['x-ratelimit-remaining'], '7');
  assert.equal(nextLink(r.headers.link), '/repos/Acme/api/pulls?page=2');
  assert.equal(seen[0]?.url, `https://api.github.com${PATH}`);
  assert.equal(seen[0]?.init?.method, 'GET');
  assert.equal(seen[0]?.init?.redirect, 'manual');
  assert.equal(seen[0]?.init?.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(JSON.stringify({ ...seen[0]?.init?.headers, Authorization: '' }).includes(TOKEN), false);
});
test('the default fetch is the global one; a rate-limit and other error statuses come back as replies with their bodies', async () => {
  const real = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async () => { n++; return new Response('{"message":"rate limited"}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '30' } }); }) as typeof fetch;
  try {
    const r = await makeGithubGet({ token: () => TOKEN, tokenName: 'X' })(PATH);
    assert.equal(n, 1);
    assert.equal(r.status, 403);
    assert.equal(r.headers['x-ratelimit-remaining'], '0');
    assert.equal(r.headers['retry-after'], '30');
    assert.deepEqual(r.body, { message: 'rate limited' });
  } finally { globalThis.fetch = real; }
  for (const s of [401, 404, 429, 500, 502]) assert.equal((await makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: fake(new Response('{"message":"m"}', { status: s })) })(PATH)).status, s);
});
test('a fetch that throws is a network error without the token; a non-Error throw is told too', async () => {
  const boom = await code(makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: async () => { throw new Error(`connect failed for ${TOKEN}`); } })(PATH));
  assert.equal(boom.code, 'network');
  assert.doesNotMatch(boom.message, new RegExp(TOKEN));
  const weird = await code(makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: async () => { throw undefined; } })(PATH));
  assert.equal(weird.code, 'network');
});
test('a redirect is not followed', async () => {
  for (const s of [301, 302, 307]) assert.equal((await code(makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: fake(new Response(null, { status: s, headers: { location: 'https://evil.example/' } })) })(PATH))).code, 'redirect');
});
test('malformed bodies: success with bad JSON is an error; an error status with bad JSON or an empty body gives a null body', async () => {
  const get = (res: Response) => makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: fake(res) })(PATH);
  assert.equal((await code(get(new Response('<html>', { status: 200 })))).code, 'bad_json');
  const e = await get(new Response('<html>oops', { status: 502 }));
  assert.equal(e.status, 502);
  assert.equal(e.body, null);
  assert.equal((await get(new Response('', { status: 200 }))).body, null);
  assert.equal((await get(new Response(null, { status: 204 }))).body, null);
});
test('an unreadable body is read as empty; an oversized body is refused', async () => {
  const unreadable = { status: 200, headers: new Headers(), text: async () => { throw new Error('stream broke'); } } as unknown as Response;
  assert.equal((await makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: fake(unreadable) })(PATH)).body, null);
  const big = { status: 200, headers: new Headers(), text: async () => 'x'.repeat(32 * 1024 * 1024 + 1) } as unknown as Response;
  assert.equal((await code(makeGithubGet({ token: () => TOKEN, tokenName: 'X', fetch: fake(big) })(PATH))).code, 'too_large');
});
test('nextLink: next among several links, quoted or bare rel, relative and absolute targets, host dropped, junk ignored', () => {
  assert.equal(nextLink(undefined), undefined);
  assert.equal(nextLink(''), undefined);
  assert.equal(nextLink('<https://api.github.com/x?page=1>; rel="prev"'), undefined);
  assert.equal(nextLink('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=3>; rel="next", <https://api.github.com/x?page=9>; rel="last"'), '/x?page=3');
  assert.equal(nextLink('</repos/Acme/api/pulls?page=2>;rel=next'), '/repos/Acme/api/pulls?page=2');
  assert.equal(nextLink('<https://other.example/repos/a/b/pulls?page=2>; rel="next"'), '/repos/a/b/pulls?page=2');
  assert.equal(nextLink('<http://[bad>; rel="next"'), undefined);
});
