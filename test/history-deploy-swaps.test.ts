// Slot swaps in the deployment list of an app (lib/history/query-deploy.ts, src/commands/history-deploy.ts): a subscription with one app and its slot is
// loaded through the real Azure source, the real sink and the real index, with a fake read-only client that answers the deployment history and the
// activity log; then `trace` is asked. A swap line names the slot the content came from and the caller, and is told apart from a deployment record by its tool.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex, openIndex, INDEX_FILE } from '../src/db.ts';
import { deployments } from '../lib/history/query-deploy.ts';
import { find } from '../lib/history/query-find.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { azureAccountId, azureResourceId, azureSource } from '../lib/sources/azure/index.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import type { SourceContext } from '../lib/sources/port.ts';
import { ACME_ASOF } from './helpers/acme.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import { SWAP_PRINCIPAL, SWAP_SUB, newestFirst, swapArm, swapEvents } from './helpers/azure-swap-events.ts';
import './helpers/account-home.ts';

const SHOP = azureResourceId(SWAP_SUB, 'shop'), STAGING = azureResourceId(SWAP_SUB, 'shop/staging');
const C1 = 'aaaa0001-0000-4000-8000-000000000001', C2 = 'aaaa0002-0000-4000-8000-000000000002', C4 = 'aaaa0004-0000-4000-8000-000000000004';
const record = (arm: string, id: string, at: string, deployer: string): unknown => ({ id: `${arm}/deployments/${id}`, properties: { start_time: at, end_time: at, deployer, message: deployer, author: 'N/A', provisioningState: 'Succeeded', active: false } });
let dir: string;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-swaps-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const app = swapArm('shop'), slot = swapArm('shop', 'staging');
  const fake = fakeArm({
    override: {
      [`/subscriptions/${SWAP_SUB}/resources`]: { value: [{ id: app, name: 'shop', type: 'Microsoft.Web/sites', kind: 'app' }, { id: slot, name: 'shop/staging', type: 'Microsoft.Web/sites/slots', kind: 'app' }] },
      [app.toLowerCase()]: { properties: { state: 'Running' } },
      [`${app.toLowerCase()}/deployments`]: { value: [record(app, 'd1', '2026-05-30T11:00:00Z', 'OneDeploy')] },
      [`${slot.toLowerCase()}/deployments`]: { value: [record(slot, 'd2', '2026-06-03T09:00:00Z', 'ZipDeploy')] },
    },
    activity: () => ({ value: newestFirst([
      ...swapEvents(C4, '2026-05-20T16:45:00.000Z', 'shop', 'canary', 'staging', SWAP_PRINCIPAL),
      ...swapEvents(C1, '2026-06-03T09:08:00.000Z', 'shop', 'staging', 'production', SWAP_PRINCIPAL),
      ...swapEvents(C2, '2026-06-09T14:02:00.000Z', 'shop', 'staging', 'production', 'ben@acme.example'),
    ]) }),
  });
  const ctx: SourceContext = { now: () => new Date(ACME_ASOF), person: (o) => `person:${String(o.name ?? o.email).split('@')[0]}` };
  const src = azureSource({ subscriptions: async () => [SWAP_SUB], client: () => fake });
  const run = await src.load({ id: SWAP_SUB, label: SWAP_SUB }, historySink(dir), ctx);
  assert.deepEqual(run.errors, []);
  buildIndex({ dir });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function cli(...argv: string[]): Promise<{ code: number; out: string[]; data: Record<string, any> }> {
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: () => {}, raw: (s: string) => out.push(...String(s).split('\n')) };
  const code = await main([...argv, '--dir', dir], { io, env: { ...process.env }, cwd: dir } as never);
  return { code, out: out.flatMap((l) => l.split('\n')), data: argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, any> }).data : {} };
}

test('AC-1: trace of an app lists each swap into it among its deployments, newest first: the time, the tool SlotSwap with the slot it came from, and the caller', async () => {
  const r = await cli('trace', SHOP);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.slice(r.out.findIndex((l) => l.startsWith('deployments of '))), [
    'deployments of shop: 3 recorded: 0 pipeline, 3 manual, 0 unknown',
    '  2026-06-09T14:03Z SlotSwap from staging by person:ben: manual (no build id, no commit, and no pipeline of this app was running) [Succeeded]',
    `  2026-06-03T09:09Z SlotSwap from staging by principal ${SWAP_PRINCIPAL}: manual (no build id, no commit, and no pipeline of this app was running) [Succeeded]`,
    '  2026-05-30T11:00Z OneDeploy by nobody named: manual (no build id, no commit, and no pipeline of this app was running) [Succeeded]',
  ], 'the swap of 3 June put into production what was deployed to the slot at 09:00, which the list of the app alone did not show');
  const j = await cli('trace', SHOP, '--json');
  assert.deepEqual(j.data.deployments.items.map((i: Record<string, unknown>) => [i.tool, i.swapFrom, i.who, i.caller]), [['SlotSwap', 'staging', 'person:ben', null], ['SlotSwap', 'staging', null, SWAP_PRINCIPAL], ['OneDeploy', null, null, null]]);
});

test('a swap into a slot is a deployment of that slot, next to the records of the slot itself', async () => {
  const r = await cli('trace', STAGING);
  assert.deepEqual(r.out.filter((l) => /^ {2}2026/.test(l)).map((l) => l.slice(2, l.indexOf(':', 18))), ['2026-06-03T09:00Z ZipDeploy by nobody named', `2026-05-20T16:46Z SlotSwap from canary by principal ${SWAP_PRINCIPAL}`]);
  using db = openIndex(path.join(dir, INDEX_FILE));
  assert.deepEqual(find(db, 'swapped in from slot canary', { kinds: ['deployment'] }).hits.map((h) => [h.label, h.state]), [['SlotSwap', 'Succeeded']], 'find reaches a swap by its message');
  assert.deepEqual(deployments(db, SHOP).items.filter((i) => i.swapFrom !== null).map((i) => i.id), [`${SHOP}@swap-${C2}`, `${SHOP}@swap-${C1}`]);
});

test('AC-2: the trace of an app names the gap when the swaps of its subscription, or its own, could not be read', async () => {
  const open = (id: string, cls: string, subject: string, text: string, needs: string) => ({ v: 1, kind: 'open_item', id, src: { system: 'plangraph' }, class: cls, text, needs, subject, opened: ACME_ASOF, status: 'open' });
  writeHistoryRows(dir, 'open_item', [
    open('open:swaps-sub', 'access', `${azureAccountId(SWAP_SUB)}:swaps`, 'slot swaps of subscription acme-prod are not readable: AuthorizationFailed on the activity log, needs Reader', 'Reader on subscription x (Microsoft.Insights/eventtypes/values/read)'),
    open('open:swaps-app', 'gap', `${SHOP}:swaps`, 'slot swaps of shop could not be read (http)', 'run the load again'),
    open('open:limit', 'limit', azureAccountId(SWAP_SUB), 'app setting names not collectable by read-only GET (web apps in acme-prod: 1)', 'nothing'),
  ], { seen: ACME_ASOF });
  buildIndex({ dir });
  const gaps = (await cli('trace', SHOP)).out.filter((l) => l.startsWith('deployment history gap'));
  assert.deepEqual(gaps, [
    'deployment history gap [gap]: slot swaps of shop could not be read (http); needs run the load again',
    'deployment history gap [access]: slot swaps of subscription acme-prod are not readable: AuthorizationFailed on the activity log, needs Reader; needs Reader on subscription x (Microsoft.Insights/eventtypes/values/read)',
  ], 'another open item of the subscription is not a gap of the deployment list');
  assert.deepEqual((await cli('trace', STAGING)).out.filter((l) => l.startsWith('deployment history gap')), [gaps[1]], 'the gap of the subscription shows on every app and slot of it');
});
