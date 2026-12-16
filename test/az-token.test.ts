// The Azure CLI token source (lib/fetch/az.ts azTokenSource): the argv, the child environment, the token kept in memory only and
// kept out of every message. A fake exec stands in for `az`; nothing is run and no network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADO_RESOURCE, ARM_RESOURCE, AzError, GRAPH_RESOURCE, azTokenSource } from '../lib/fetch/az.ts';
import type { AzExec } from '../lib/fetch/az.ts';
import { redact } from '../lib/jira/redact.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'FAKE-az-token-0123456789abcdefABCDEF.part2-xyz.part3-uvw';
type Call = { file: string; args: string[]; env: Record<string, string> };
const fake = (out: string | Error): { exec: AzExec; calls: Call[] } => {
  const calls: Call[] = [];
  return { calls, exec: async (file, args, o) => { calls.push({ file, args, env: o.env }); if (out instanceof Error) throw out; return { stdout: out, stderr: '' }; } };
};

test('the token comes from `az account get-access-token` with the exact argv, no shell and the allowlisted environment', async () => {
  const f = fake(`${TOKEN}\n`);
  const src = azTokenSource(f.exec, { PATH: '/bin', HOME: '/h', GH_TOKEN: 'ghp_nope', AZURE_CLIENT_SECRET: 'nope', JIRA_API_TOKEN: 'nope', NODE_OPTIONS: '--evil' });
  assert.equal(await src.get(TENANT, ADO_RESOURCE), TOKEN);
  assert.deepEqual(f.calls[0]?.args, ['account', 'get-access-token', '--tenant', TENANT, '--resource', ADO_RESOURCE, '--query', 'accessToken', '-o', 'tsv']);
  assert.equal(f.calls[0]?.file, 'az');
  assert.deepEqual(Object.keys(f.calls[0]?.env ?? {}).sort(), ['HOME', 'PATH'], 'only the base names: no GH_TOKEN, no AZURE_CLIENT_SECRET, no NODE_OPTIONS');
});

test('without a tenant the Azure CLI default is used (no --tenant); the tenant must be a GUID', async () => {
  const f = fake(TOKEN), src = azTokenSource(f.exec, {});
  await src.get(undefined, ARM_RESOURCE);
  assert.deepEqual(f.calls[0]?.args, ['account', 'get-access-token', '--resource', ARM_RESOURCE, '--query', 'accessToken', '-o', 'tsv']);
  for (const bad of ['--resource', 'contoso.onmicrosoft.com', '', 'x; rm -rf /', `${TENANT}\n`]) await assert.rejects(azTokenSource(fake(TOKEN).exec, {}).get(bad, GRAPH_RESOURCE), /GUID/, JSON.stringify(bad));
});

test('only the three resources are ever asked for', async () => {
  const f = fake(TOKEN), src = azTokenSource(f.exec, {});
  for (const r of ['https://vault.azure.net', 'https://evil.example/', '--query', '', ADO_RESOURCE.toUpperCase()]) await assert.rejects(src.get(TENANT, r), { code: 'no_token' }, r);
  assert.equal(f.calls.length, 0, 'no process started');
  for (const r of [ADO_RESOURCE, ARM_RESOURCE, GRAPH_RESOURCE]) await src.get(TENANT, r);
  assert.equal(f.calls.length, 3);
});

test('an empty answer, a malformed answer and a failed az are errors that never carry the answer', async () => {
  await assert.rejects(azTokenSource(fake('  \n').exec, {}).get(TENANT, ADO_RESOURCE), /no token; run az login/);
  const odd = 'WARNING: secret value here with spaces';
  await assert.rejects(azTokenSource(fake(odd).exec, {}).get(TENANT, ADO_RESOURCE), (e: Error) => /not an access token/.test(e.message) && !e.message.includes('secret value'));
  const gone = Object.assign(new Error('spawn az ENOENT'), { code: 'ENOENT' });
  await assert.rejects(azTokenSource(fake(gone).exec, {}).get(TENANT, ADO_RESOURCE), /not installed/);
  const failed = Object.assign(new Error(`Command failed: az ... ${TOKEN}`), { code: 1, stderr: `ERROR: Please run 'az login'\nnext line ${TOKEN}` });
  await azTokenSource(fake(TOKEN).exec, {}).get(TENANT, ADO_RESOURCE); // registers the token for redaction, as a real call does
  await assert.rejects(azTokenSource(fake(failed).exec, {}).get(TENANT, ADO_RESOURCE), (e: Error) => e instanceof AzError && /exit 1/.test(e.message) && /az login/.test(e.message) && !e.message.includes(TOKEN) && !e.message.includes('\n'));
});

test('a token that was handed out is redacted from any text, and AzError messages are redacted when built', async () => {
  const tok = 'FAKE-redaction-token-AAAA0000bbbb1111.cccc2222.dddd3333';
  await azTokenSource(fake(tok).exec, {}).get(TENANT, GRAPH_RESOURCE);
  assert.ok(!redact(`Authorization: Bearer ${tok}`).includes(tok));
  assert.ok(!redact(`x ${tok} y`).includes(tok));
  assert.ok(!new AzError('http', `boom ${tok}`).message.includes(tok));
});

test('a token is cached for 15 minutes per tenant and resource, then asked for again; forget drops it', async () => {
  let t = 1_000_000;
  const f = fake(TOKEN), src = azTokenSource(f.exec, {}, () => t);
  await src.get(TENANT, ADO_RESOURCE); await src.get(TENANT, ADO_RESOURCE);
  assert.equal(f.calls.length, 1);
  await src.get(TENANT, ARM_RESOURCE); assert.equal(f.calls.length, 2, 'another resource');
  t += 14 * 60_000; await src.get(TENANT, ADO_RESOURCE); assert.equal(f.calls.length, 2);
  t += 2 * 60_000; await src.get(TENANT, ADO_RESOURCE); assert.equal(f.calls.length, 3, 'expired');
  src.forget(TENANT, ADO_RESOURCE); await src.get(TENANT, ADO_RESOURCE); assert.equal(f.calls.length, 4);
});

test('inside Claude Code a proxy or certificate variable stops the token request before az runs', async () => {
  const f = fake(TOKEN);
  await assert.rejects(azTokenSource(f.exec, { CLAUDECODE: '1', HTTPS_PROXY: 'http://proxy.invalid' }).get(TENANT, ADO_RESOURCE), { code: 'no_token' });
  assert.equal(f.calls.length, 0);
});

test('the token is never written: this module and the callers touch no file system and no console', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../lib/fetch/az.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(src, /node:fs|node:child_process|console\.|process\.stdout|process\.stderr|writeFile/);
  assert.equal(src.match(/get-access-token/g)?.length, 1, 'one place asks az for a token');
});
