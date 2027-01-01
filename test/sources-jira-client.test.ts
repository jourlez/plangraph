// Tests for the read-only allowlist additions in lib/jira/client.ts that the Jira source needs, and for 429 handling through an injected sleep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeClient } from '../lib/jira/client.ts';
import type { JiraError } from '../lib/jira/error.ts';
import { CLOUD } from './sources-jira-double.ts';

const creds = { email: 'ada.test@example.invalid', token: 'ATATT3xFAKE0123456789abcdefSECRETVALUE' };
const scoped = (fetchImpl: never, extra: Record<string, unknown> = {}) => makeClient({ baseConfig: { mode: 'scoped', cloudId: CLOUD }, creds, fetchImpl, ...extra });
const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

const READS = [
  '/rest/api/3/issue/ACME-1', '/rest/api/3/issue/ACME-1/changelog', '/rest/api/3/issue/ACME-1/comment', '/rest/api/3/issue/ACME-1/remotelink', '/rest/api/3/issue/ACME-1/worklog',
  '/rest/api/3/field', '/rest/api/3/project', '/rest/api/3/project/search', '/rest/api/3/project/ACME/versions', '/rest/api/3/status', '/rest/api/3/workflows/search', '/rest/api/3/user/search',
  '/rest/agile/1.0/board', '/rest/agile/1.0/board/7/sprint',
];

test('every read the Jira source makes is on the Cloud allowlist as a GET', async () => {
  const seen: string[] = [];
  const c = scoped((async (url: string, init: RequestInit) => { seen.push(`${init.method} ${new URL(url).pathname}`); return ok(); }) as never);
  for (const p of READS) await c.request('GET', p, { query: { startAt: '0' } });
  assert.equal(seen.length, READS.length);
  assert.ok(seen.every((s) => s.startsWith('GET ')));
});

test('nothing but a GET reaches those paths, and near misses are refused before the network', async () => {
  const c = scoped((async () => { throw new Error('the network was touched'); }) as never);
  for (const p of READS) for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) await assert.rejects(c.request(m, p), (e: JiraError) => e.code === 'read_only', `${m} ${p}`);
  for (const [m, p] of [['GET', '/rest/api/3/search/jql'], ['PUT', '/rest/api/3/search/jql'], ['DELETE', '/rest/api/3/search/jql'], ['GET', '/rest/api/3/issue/ACME-1/comment/10001'], ['GET', '/rest/api/3/issue/ACME-1/properties'], ['GET', '/rest/api/3/issue/ACME-1/attachment'],
    ['GET', '/rest/api/3/attachment/content/60001'], ['GET', '/rest/api/3/project/ACME'], ['GET', '/rest/api/3/project/acme/versions'], ['GET', '/rest/api/3/project/ACME/../../myself/versions'], ['GET', '/rest/api/3/user/bulk'], ['GET', '/rest/api/3/workflow'], ['GET', '/rest/api/3/workflow/search'], ['GET', '/rest/api/3/status/10000'],
    ['GET', '/rest/agile/1.0/board/7/configuration'], ['GET', '/rest/api/3/issue/ACME-1/comment?x=1'], ['GET', '/rest/api/3/issue/acme-1/worklog']] as const)
    await assert.rejects(c.request(m, p), (e: JiraError) => e.code === 'read_only', `${m} ${p}`);
  const dc = makeClient({ baseConfig: { mode: 'datacenter', baseUrl: 'https://jira.corp.example' }, creds: { token: 'dcpat-FAKE-0123456789-SECRETVALUE' }, dcHosts: ['jira.corp.example'], fetchImpl: (async () => { throw new Error('the network was touched'); }) as never });
  await assert.rejects(dc.request('GET', '/rest/api/3/issue/ACME-1/comment'), { code: 'read_only' });
});

test('a 429 is waited out with at least Retry-After, through the injected sleep, and then the read succeeds', async () => {
  let n = 0;
  const sleeps: number[] = [];
  const c = scoped((async () => (n++ < 2 ? new Response('{}', { status: 429, headers: { 'retry-after': '3' } }) : ok())) as never, { sleep: async (ms: number) => { sleeps.push(ms); }, backoffMs: 1, random: () => 0.5 });
  assert.deepEqual(await c.request('GET', '/rest/api/3/issue/ACME-1/comment'), {});
  assert.equal(n, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((ms) => ms >= 3000), sleeps.join());
});

test('a Retry-After beyond the limit stops the read instead of sleeping', async () => {
  const sleeps: number[] = [];
  const c = scoped((async () => new Response('{}', { status: 429, headers: { 'retry-after': '9999' } })) as never, { sleep: async (ms: number) => { sleeps.push(ms); } });
  await assert.rejects(c.request('GET', '/rest/api/3/issue/ACME-1/worklog'), { code: 'rate_limit_wait' });
  assert.deepEqual(sleeps, []);
});
