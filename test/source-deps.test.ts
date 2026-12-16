// defaultSourceDeps(ctx).jira(): the Jira client of `ingest source`, decided by the same tenant resolution and trust proof as `ingest fetch`.
// A Ctx stand-in with an injected fetch and a throwaway config directory: no network, no real credential, no real trust file.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defaultSourceDeps } from '../src/source-deps.ts';
import { trust } from '../lib/fetch/trust.ts';
import { repoKey } from '../src/jira-tenant.ts';
import type { Ctx } from '../src/context.ts';
import './helpers/account-home.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'srcdeps-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const CLOUD = 'abcdef12-0000-4000-8000-000000000001';
const HOST = 'example-site.atlassian.net';
const secret = ['t', 'k', 'n'].join('') + 'x'.repeat(12); // built at runtime: not a literal that looks like a token
const noHelper = async (): Promise<string> => { throw new Error('no credential helper in a test'); }; // the keychain and op helpers find nothing
type Seen = { url: string; auth: string };
function world(jira: Record<string, unknown> | undefined, extraEnv: Record<string, string> = {}) {
  const root = tmp(), cfg = tmp(), home = tmp(), seen: Seen[] = [];
  const env: Record<string, string> = { HOME: home, PLANGRAPH_CONFIG_DIR: cfg, JIRA_EMAIL: 'dev@example.invalid', JIRA_API_TOKEN: secret, ...extraEnv };
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(url), auth: String(((init?.headers ?? {}) as Record<string, string>).Authorization) });
    return new Response(JSON.stringify({ accountId: 'acct-1', timeZone: 'UTC' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ctx = { root, env, config: () => (jira === undefined ? {} : { jira }), now: () => new Date('2026-06-15T00:00:00.000Z'), fetch, exec: noHelper } as unknown as Ctx;
  return { root, cfg, env, seen, ctx };
}
const refusal = async (p: Promise<unknown>, code: string, re: RegExp): Promise<void> => {
  await assert.rejects(p, (e: Error & { code?: string }) => { assert.equal(e.code, code); assert.match(e.message, re); return true; });
};

test('a committed tenant alias that the registry does not define is a bad_config refusal before any credential is read', async () => {
  const w = world({ tenant: 'work' });
  await refusal(defaultSourceDeps(w.ctx).jira!(), 'bad_config', /alias work/);
  assert.equal(w.seen.length, 0);
});

test('no tenant configured: the scoped default asks for a cloud id, and no request is made', async () => {
  const w = world(undefined);
  await refusal(defaultSourceDeps(w.ctx).jira!(), 'bad_config', /cloud_id/);
  assert.equal(w.seen.length, 0);
});

test('a site the user has not trusted is refused with the exact trust line, before the credential or the network', async () => {
  const w = world({ base_url: `https://${HOST}`, auth: { mode: 'site-token' } }, { PLANGRAPH_JIRA_SITES: HOST });
  await refusal(defaultSourceDeps(w.ctx).jira!(), 'not_trusted', /no credential was read/);
  assert.equal(w.seen.length, 0);
});

test('a trusted scoped site: the tenant is the cloud id, there is no site url, and the client reads through the gateway with Basic auth', async () => {
  const w = world({ cloud_id: CLOUD });
  trust(`jira:${CLOUD}`, w.env);
  const r = await defaultSourceDeps(w.ctx).jira!();
  assert.equal(r.tenant, CLOUD);
  assert.equal('siteUrl' in r, false);
  assert.deepEqual(await r.client.verify(), { timeZone: 'UTC' });
  assert.equal(w.seen.length, 1);
  assert.equal(w.seen[0]?.url, `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/myself`);
  assert.equal(w.seen[0]?.auth, `Basic ${Buffer.from(`dev@example.invalid:${secret}`).toString('base64')}`);
});

test('a trusted site-token site: the tenant is its host and the result carries the site url', async () => {
  const w = world({ base_url: `https://${HOST}`, auth: { mode: 'site-token' } }, { PLANGRAPH_JIRA_SITES: HOST });
  trust(`jira:${HOST}`, w.env);
  const r = await defaultSourceDeps(w.ctx).jira!();
  assert.equal(r.tenant, HOST);
  assert.equal(r.siteUrl, `https://${HOST}`);
  await r.client.verify();
  assert.equal(w.seen[0]?.url, `https://${HOST}/rest/api/3/myself`);
});

test('a scoped site with a base url set still reports no site url (only a named site does)', async () => {
  const w = world({ cloud_id: CLOUD, base_url: 'https://api.atlassian.com' });
  trust(`jira:${CLOUD}`, w.env);
  const r = await defaultSourceDeps(w.ctx).jira!();
  assert.equal(r.tenant, CLOUD);
  assert.equal('siteUrl' in r, false);
});

test('a site-token config with no usable base url is refused as a bad host', async () => {
  const w = world({ cloud_id: CLOUD, auth: { mode: 'site-token' }, base_url: '' });
  await refusal(defaultSourceDeps(w.ctx).jira!(), 'bad_host', /./);
  assert.equal(w.seen.length, 0);
});

test('an approved alias that names no site leaves the committed tenant in force and reports the alias name', async () => {
  const w = world({ cloud_id: CLOUD, tenant: 'work' });
  execFileSync('git', ['init', '-q'], { cwd: w.root, stdio: 'ignore' });
  const key = repoKey(w.root);
  assert.notEqual(key, null);
  fs.mkdirSync(w.cfg, { recursive: true, mode: 0o700 });
  fs.chmodSync(w.cfg, 0o700);
  fs.writeFileSync(path.join(w.cfg, 'jira-sites.json'), JSON.stringify({ aliases: { work: { jql: 'project = X', repos: [key] } } }), { mode: 0o600 });
  trust(`jira:${CLOUD}`, w.env);
  const r = await defaultSourceDeps(w.ctx).jira!();
  assert.equal(r.tenant, 'work');
  assert.equal('siteUrl' in r, false);
});

test('the trust proof of the deps is minted only for a trusted target', () => {
  const w = world(undefined);
  const deps = defaultSourceDeps(w.ctx);
  assert.equal(deps.proof(`jira:${HOST}`), null);
  trust(`jira:${HOST}`, w.env);
  assert.equal(deps.proof(`jira:${HOST}`)?.target, `jira:${HOST}`);
  assert.equal(deps.proof('jira:..'), null, 'a malformed target is never proven');
});
