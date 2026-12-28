// Slot swaps of the Azure source (lib/sources/azure): the pure mapper from activity log events to swaps, and loads with the fake read-only client:
// one deployment row per finished swap on the slot it swapped into, what is asked (one app at a time, only apps that have a slot, only the skip token
// of a next link), the watermark of each app, and the open items of a log that cannot be read. The events are built by test/helpers/azure-swap-events.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AzError, azRunner } from '../lib/fetch/az.ts';
import type { AzExec } from '../lib/fetch/az.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import { validateRow } from '../lib/history/validate.ts';
import { azureAccountId, azureResourceId, azureSource, azureSwapsMark } from '../lib/sources/azure/index.ts';
import type { AzureRun, AzureSourceDeps } from '../lib/sources/azure/index.ts';
import { swapFacts } from '../lib/sources/azure/facts.ts';
import type { HistoryRowDraft, IdentityObservation, SourceContext } from '../lib/sources/port.ts';
import { ACME_ASOF } from './helpers/acme.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import type { FakeArm } from './helpers/azure-arm-fake.ts';
import { SWAP_PRINCIPAL, SWAP_SUB, newestFirst, settingsRead, swapArm, swapEvents } from './helpers/azure-swap-events.ts';
import { memorySink } from './helpers/memory-sink.ts';
import './helpers/account-home.ts';

type Row = HistoryRowDraft & Record<string, any>;
const C1 = 'aaaa0001-0000-4000-8000-000000000001', C2 = 'aaaa0002-0000-4000-8000-000000000002', C3 = 'aaaa0003-0000-4000-8000-000000000003', C4 = 'aaaa0004-0000-4000-8000-000000000004';
const BEN = 'ben@acme.example';
const RES = (name: string): string => azureResourceId(SWAP_SUB, name);
/** shop: a pipeline's service principal swaps staging into production, a person does it again, a third swap fails, and canary is swapped into staging. */
const SHOP = newestFirst([
  ...swapEvents(C4, '2026-05-20T16:45:00.000Z', 'shop', 'canary', 'staging', SWAP_PRINCIPAL),
  settingsRead('2026-06-03T09:07:30.000Z', 'shop', 'staging'),
  ...swapEvents(C1, '2026-06-03T09:08:00.000Z', 'shop', 'staging', 'production', SWAP_PRINCIPAL),
  ...swapEvents(C2, '2026-06-09T14:02:00.000Z', 'shop', 'staging', 'production', BEN),
  ...swapEvents(C3, '2026-06-10T08:30:00.000Z', 'shop', 'staging', 'production', BEN, false),
]);
const LOG = `https://management.azure.com/subscriptions/${SWAP_SUB}/providers/Microsoft.Insights/eventtypes/management/values`;
const SELECT = '&$select=eventTimestamp,operationName,caller,resourceId,status,correlationId,properties';
/** The one request form of the activity log: the events of one app and of what is under it since a time. Written out, so a change of the request is seen here. */
const logUrl = (app: string, since: string): string => `${LOG}?api-version=2015-04-01&$filter=eventTimestamp%20ge%20'${since.replace(/:/g, '%3A')}'%20and%20resourceUri%20eq%20'%2Fsubscriptions%2F${SWAP_SUB}%2FresourceGroups%2Frg-x%2Fproviders%2FMicrosoft.Web%2Fsites%2F${app}'${SELECT}`;
const FLOOR = '2026-03-17T01:00:00.000Z'; // 90 days before ACME_ASOF, less one hour
const TOKEN = '2026-06-03T09:09:00;p~2:ab-1';

const site = (name: string): Record<string, unknown> => ({ id: swapArm(name), name, type: 'Microsoft.Web/sites', kind: 'app' });
const slot = (name: string, s: string): Record<string, unknown> => ({ id: swapArm(name, s), name: `${name}/${s}`, type: 'Microsoft.Web/sites/slots', kind: 'app' });
type Activity = (app: string, url: URL) => unknown;
/** A subscription with shop (slots staging and canary), cart (slot staging) and solo (no slot). `activity` answers the log of one app. */
function world(activity: Activity = (app) => ({ value: app === 'shop' ? SHOP : [] })): FakeArm {
  const override: Record<string, unknown> = { [`/subscriptions/${SWAP_SUB}/resources`]: { value: [site('shop'), slot('shop', 'staging'), slot('shop', 'canary'), site('cart'), slot('cart', 'staging'), site('solo')] } };
  for (const n of ['shop', 'cart', 'solo']) override[swapArm(n).toLowerCase()] = { properties: { state: 'Running' } };
  return fakeArm({ override, activity: (u) => activity(/sites\/([a-z]+)'$/.exec(u.searchParams.get('$filter') ?? '')?.[1] ?? '?', u) });
}
function setup(opts: { fake?: FakeArm; deps?: Partial<AzureSourceDeps> } = {}) {
  const fake = opts.fake ?? world(), sink = memorySink(), seen: IdentityObservation[] = [];
  const ctx: SourceContext = { now: () => new Date(ACME_ASOF), person: (o) => { seen.push(o); return `person:${String(o.name ?? o.email).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`; } };
  const src = azureSource({ subscriptions: async () => [SWAP_SUB], client: () => fake, deployments: false, ...opts.deps });
  const load = async (): Promise<AzureRun> => (await src.load({ id: SWAP_SUB, label: SWAP_SUB }, sink, ctx)) as AzureRun;
  const asked = (): string[] => fake.urls.filter((u) => u.includes('/eventtypes/'));
  return { fake, sink, seen, load, asked };
}

test('swapFacts: the events of one swap give one swap: when it finished, the app, the slot it came from, the slot it went into and the caller; the second copy the service logs is not counted', () => {
  const one = swapEvents(C1, '2026-06-03T09:08:00.000Z', 'shop', 'staging', 'production', SWAP_PRINCIPAL);
  assert.equal(one.length, 9);
  const fact = { native: C1, at: '2026-06-03T09:09:02.000Z', finished: '2026-06-03T09:09:04.000Z', site: swapArm('shop').toLowerCase(), source: 'staging', target: 'production', caller: { id: SWAP_PRINCIPAL } };
  assert.deepEqual(swapFacts(one), [fact], 'at: the service finished swapping; finished: the request ended');
  assert.deepEqual(swapFacts(newestFirst(one)), [fact], 'the order of the events does not matter');
  assert.deepEqual(swapFacts([...one, ...one]), [fact], 'an event read twice changes nothing');
  assert.deepEqual(swapFacts(one.filter((e) => (e.operationName as { value: string }).value === 'SwapWebSite')), [], 'the copy alone (SwapWebSite, another correlation id, no caller) is no swap');
  assert.deepEqual(swapFacts(swapEvents(C2, '2026-06-09T14:02:00.000Z', 'shop', 'staging', 'production', BEN)).map((f) => f.caller), [{ email: BEN }], 'a user is named by the address the log gives');
  assert.deepEqual(swapFacts(swapEvents(C4, '2026-05-20T16:45:00.000Z', 'shop', 'canary', 'staging', SWAP_PRINCIPAL)).map((f) => [f.source, f.target]), [['canary', 'staging']]);
  assert.deepEqual(swapFacts(SHOP).map((f) => f.native), [C4, C1, C2], 'oldest first; the failed swap is not there');
});

test('swapFacts: a swap that failed or has not finished is no swap; one whose events name no target has none; anything that is not an event is skipped', () => {
  const one = swapEvents(C1, '2026-06-03T09:08:00.000Z', 'shop', 'staging', 'production', BEN);
  assert.deepEqual(swapFacts(swapEvents(C3, '2026-06-10T08:30:00.000Z', 'shop', 'staging', 'production', BEN, false)), []);
  assert.deepEqual(swapFacts(one.slice(0, 6)), [], 'started, accepted and warming: not swapped yet');
  const op = (e: Record<string, unknown>): string => (e.operationName as { value: string }).value;
  const asked = one.filter((e) => op(e) === 'Microsoft.Web/sites/slots/slotsswap/action');
  assert.deepEqual(swapFacts(asked), [{ native: C1, at: '2026-06-03T09:09:04.000Z', site: swapArm('shop').toLowerCase(), source: 'staging', caller: { email: BEN } }], 'without the messages of the service the source is the slot the request names and the target is not known');
  const own = one.filter((e) => /Slot(Warmup|Config|sSwap)\/action$/.test(op(e)));
  assert.deepEqual(swapFacts(own), [{ native: C1, at: '2026-06-03T09:09:02.000Z', site: swapArm('shop').toLowerCase(), source: 'staging', target: 'production' }], 'a swap with no request event has no caller: the name the service gives itself is not one');
  const onApp = asked.map((e) => ({ ...e, operationName: { value: 'Microsoft.Web/sites/slotsswap/action' }, resourceId: swapArm('shop') }));
  assert.deepEqual(swapFacts(onApp).map((f) => [f.source, f.target]), [['production', undefined]], 'a swap asked on the app itself starts from production');
  const odd = (over: Record<string, unknown>): unknown[] => asked.map((e) => ({ ...e, ...over }));
  for (const bad of [odd({ correlationId: undefined }), odd({ correlationId: 'x y' }), odd({ resourceId: '/subscriptions/x/other' }), odd({ resourceId: `${swapArm('shop', 'staging')}/config/web` }), odd({ eventTimestamp: 'soon' }), odd({ status: 'Succeeded' }), odd({ operationName: 'Microsoft.Web/sites/slots/slotsswap/action' })]) assert.deepEqual(swapFacts(bad), []);
  assert.deepEqual(swapFacts([null, 'text', 7, [], {}]), []);
  assert.deepEqual(swapFacts(odd({ caller: 'x'.repeat(201) })).map((f) => f.caller), [undefined]);
  const named = (message: string): unknown[] => [...asked, { correlationId: C1, properties: { message } }];
  assert.deepEqual(swapFacts(named("(Source slot: 'Staging-2', DeploymentId:'d') (TargetSlot: 'Production', DeploymentId:'e')")).map((f) => [f.source, f.target]), [['Staging-2', 'production']], 'production is one spelling');
  assert.deepEqual(swapFacts(named("(Source slot: 'a b', DeploymentId:'d') (TargetSlot: 'production', DeploymentId:'e')")).map((f) => [f.source, f.target]), [['staging', undefined]], 'a name that is not a slot name is not taken');
});

test('AC-1: a load writes one deployment row per finished swap, on the slot it swapped into, with the time and the caller; every draft is valid and none is ever marked gone', async () => {
  const { sink, load, seen } = setup(), run = await load();
  assert.deepEqual([run.errors, run.openItems.filter((o) => /swap/.test(o.text))], [[], []]);
  const rows = sink.rows('deployment') as Row[];
  for (const r of rows) assert.equal(validateRow('deployment', r, { draft: true }), null, r.id);
  assert.deepEqual(rows.map((r) => r.id), [`${RES('shop/staging')}@swap-${C4}`, `${RES('shop')}@swap-${C1}`, `${RES('shop')}@swap-${C2}`], 'the failed swap and the events that are not swaps give no row');
  const [intoSlot, bySp, byBen] = rows as [Row, Row, Row];
  assert.deepEqual({ ...bySp }, {
    v: 1, kind: 'deployment', id: `${RES('shop')}@swap-${C1}`, src: { system: 'azure', tenant: '6b904e01-f8b2-4b6d-a2e2-8ad9e57935d4', native_id: C1 },
    resource: RES('shop'), at: '2026-06-03T09:09:02.000Z', finished: '2026-06-03T09:09:04.000Z', tool: 'SlotSwap', state: 'Succeeded', message: 'swapped in from slot staging',
    x: { 'azure.swap_source': 'staging', 'azure.caller_id': SWAP_PRINCIPAL },
  }, 'a service principal is not a person: its object id is kept apart from the author');
  assert.deepEqual([byBen.author, byBen.x, byBen.at], ['person:ben-acme-example', { 'azure.swap_source': 'staging' }, '2026-06-09T14:03:02.000Z']);
  assert.deepEqual([intoSlot.resource, intoSlot.x['azure.swap_source'], intoSlot.message], [RES('shop/staging'), 'canary', 'swapped in from slot canary'], 'a swap between two slots is a deployment of the slot it went into');
  assert.deepEqual(seen, [{ system: 'directory', email: BEN }], 'only a user goes through the identity pass');
  assert.equal(JSON.stringify(rows).includes(BEN), false, 'a person is named by person id only');
  assert.deepEqual(sink.batches.filter((b) => b.kind === 'deployment').map((b) => [b.count, b.complete]), [[3, false]]);
  await sink.put('deployment', [{ v: 1, kind: 'deployment', id: `${RES('shop')}@swap-older-than-the-log`, src: { system: 'azure' } }], { seen: ACME_ASOF, source: 'azure', unit: SWAP_SUB, complete: false });
  const again = await load();
  assert.deepEqual(sink.gone('deployment'), [], 'a swap that has left the 90 days of the log stays');
  assert.deepEqual(again.written, { added: 0, changed: 0, same: sink.rows('account').length + sink.rows('resource').length + 3 + sink.rows('edge').length }, 'reading the same events again changes nothing');
});

test('AC-3: the log is asked once per app that has a slot, GET only, in one written form: the events of the app since 90 days less one hour; an app without a slot is not asked; swaps: false asks nothing', async () => {
  const { fake, load, asked, sink } = setup();
  await load();
  assert.deepEqual(asked(), [logUrl('shop', FLOOR), logUrl('cart', FLOOR)], 'in the order of the resource list, one after the other');
  assert.deepEqual([...new Set(fake.methods)], ['GET']);
  assert.deepEqual(fake.secretRequests, []);
  assert.equal(sink.rows('resource').length, 6);
  const off = setup({ deps: { swaps: false } });
  const run = await off.load();
  assert.deepEqual([off.asked(), off.sink.rows('deployment'), run.watermarks], [[], [], {}]);
});

test('a log in several pages is read to its end; of a next link only the skip token is used, so an answer never chooses the host, the path or the filter of the next request', async () => {
  const cut = SHOP.findIndex((e) => e.eventTimestamp < '2026-06-09');
  const pages = (app: string, u: URL): unknown => (app !== 'shop' ? { value: [] } : u.searchParams.get('$skipToken') === TOKEN ? { value: SHOP.slice(cut) } : { value: SHOP.slice(0, cut), nextLink: `https://evil.example/subscriptions/other/providers/x?api-version=1&$filter=all&$skipToken=${TOKEN}` });
  const { load, asked, sink } = setup({ fake: world(pages) }), run = await load();
  assert.deepEqual(asked(), [logUrl('shop', FLOOR), `${logUrl('shop', FLOOR)}&$skipToken=2026-06-03T09%3A09%3A00%3Bp~2%3Aab-1`, logUrl('cart', FLOOR)]);
  assert.deepEqual([run.errors, sink.rows('deployment').length], [[], 3], 'the swap whose events lie on both pages is whole');
  const lower = setup({ fake: world((app, u) => (app !== 'shop' || u.searchParams.has('$skipToken') ? { value: [] } : { value: [], nextLink: `${LOG}?$skiptoken=abc` })) });
  await lower.load();
  assert.equal(lower.asked()[1], `${logUrl('shop', FLOOR)}&$skipToken=abc`, 'an empty page with a next link is not the end, and the token is found in either spelling');
});

test('the watermark: each app read to its end answers the time of the read, and the next read of that app starts one day before it, never more than 90 days back', async () => {
  const first = setup(), run = await first.load();
  assert.deepEqual(run.watermarks, { [azureSwapsMark(RES('cart'))]: ACME_ASOF, [azureSwapsMark(RES('shop'))]: ACME_ASOF });
  assert.equal(azureSwapsMark(RES('shop')), `azure:${SWAP_SUB}/shop:swaps`);
  const marks: Record<string, string> = { [azureSwapsMark(RES('shop'))]: '2026-06-14T06:00:00.000Z', [azureSwapsMark(RES('cart'))]: '2026-01-01T00:00:00.000Z' };
  const next = setup({ deps: { swapsSince: (k) => marks[k] } });
  await next.load();
  assert.deepEqual(next.asked(), [logUrl('shop', '2026-06-13T06:00:00.000Z'), logUrl('cart', FLOOR)], 'a mark older than the log keeps is the 90 days again');
  const odd = setup({ deps: { swapsSince: () => 'yesterday' } });
  await odd.load();
  assert.deepEqual(odd.asked(), [logUrl('shop', FLOOR), logUrl('cart', FLOOR)], 'a mark that is not a time is no mark');
});

test('a swap cut by the start of the window is left to the read that held it whole; one that names no slot of the resource list is an open item, never a guess', async () => {
  const req = (corr: string, t0: string, app: string): unknown[] => swapEvents(corr, t0, app, 'staging', 'production', BEN).filter((e) => (e.operationName as { value: string }).value === 'Microsoft.Web/sites/slots/slotsswap/action' && (e.status as { value: string }).value === 'Succeeded');
  const events: Record<string, unknown[]> = {
    shop: [...req(C1, '2026-03-17T01:10:00.000Z', 'shop'), ...req(C2, '2026-05-01T10:00:00.000Z', 'shop'), ...swapEvents(C3, '2026-05-02T10:00:00.000Z', 'shop', 'staging', 'gone-slot', BEN), ...swapEvents(C4, '2026-05-03T10:00:00.000Z', 'cart', 'staging', 'production', BEN)],
    cart: req(C1, '2026-05-01T10:00:00.000Z', 'cart'),
  };
  const { load, sink } = setup({ fake: world((app) => ({ value: events[app] ?? [] })) }), run = await load();
  assert.deepEqual(sink.rows('deployment'), [], 'the event of another app in an answer is not a swap of this app');
  assert.deepEqual(run.openItems.filter((o) => /slot swap/.test(o.text)).map((o) => [o.class, o.subject, o.text]), [
    ['unverified', `${RES('shop')}:swaps`, '2 slot swaps of shop name no target slot that the resource list holds; they are not recorded'],
    ['unverified', `${RES('cart')}:swaps`, '1 slot swap of cart names no target slot that the resource list holds; it is not recorded'],
  ]);
  assert.deepEqual([run.watermarks[azureSwapsMark(RES('shop'))], run.watermarks[azureSwapsMark(RES('cart'))]], ['2026-05-01T10:01:04.000Z', '2026-05-01T10:01:04.000Z'], 'the mark is held at the oldest swap that was not placed, so the next read covers it');
});

test('AC-2: a subscription whose activity log is refused is one access open item of the subscription with the reason, and no other app is asked; the load does not fail and stores no watermark', async () => {
  const denied = new AzError('forbidden', 'the service answered 403', 403);
  const { load, asked, sink } = setup({ fake: world(() => denied) }), run = await load();
  assert.deepEqual(run.openItems.filter((o) => /slot swaps/.test(o.text)), [{ class: 'access', subject: `${azureAccountId(SWAP_SUB)}:swaps`, text: 'slot swaps of subscription acme-prod are not readable: AuthorizationFailed on the activity log, needs Reader', needs: `Reader on subscription ${SWAP_SUB} for the signed-in Azure CLI identity (Microsoft.Insights/eventtypes/values/read)` }]);
  assert.deepEqual([asked().length, run.errors, run.watermarks, sink.rows('resource').length], [1, [], {}, 6], 'the resources are stored; the permission is one of the subscription, so one refusal is enough');
  assert.equal(run.complete, false, 'callers may not have been seen, so the identity pass takes nobody for gone');
});

test('any other failure of one app is a gap open item of that app, the other apps are still read, and only an app read to its end gets a watermark', async () => {
  const fails: Record<string, (u: URL) => unknown> = {
    cart: () => new AzError('http', 'the service answered 503', 503),
    shop: (u) => (u.searchParams.has('$skipToken') ? { value: [] } : { value: SHOP, nextLink: `${LOG}?api-version=2015-04-01` }),
  };
  const a = setup({ fake: world((app, u) => fails[app]?.(u)) }), run = await a.load();
  assert.deepEqual(run.openItems.filter((o) => /slot swaps/.test(o.text)), [
    { class: 'gap', subject: `${RES('shop')}:swaps`, text: 'slot swaps of shop could not be read (bad_page)', needs: 'run the load again' },
    { class: 'gap', subject: `${RES('cart')}:swaps`, text: 'slot swaps of cart could not be read (http)', needs: 'run the load again' },
  ]);
  assert.deepEqual([run.errors, run.watermarks, a.sink.rows('deployment')], [[], {}, []], 'a list that was not read to its end stores nothing of that app: a next link without a skip token is not an end');
  assert.equal(run.complete, false, 'callers may not have been seen, so the identity pass takes nobody for gone');
  let n = 0;
  const endless = setup({ fake: world((app) => (app === 'shop' ? { value: [], nextLink: `${LOG}?$skipToken=t${n++}` } : { value: [] })) }), r2 = await endless.load();
  assert.deepEqual([endless.asked().length, r2.openItems.filter((o) => /slot swaps/.test(o.text)).map((o) => o.text), Object.keys(r2.watermarks)], [401, ['slot swaps of shop could not be read (bad_page)'], [azureSwapsMark(RES('cart'))]], 'a log that never ends stops after 400 pages');
  const same = setup({ fake: world((app) => (app === 'shop' ? { value: [], nextLink: `${LOG}?$skipToken=again` } : { value: [] })) });
  assert.deepEqual([(await same.load()).openItems.filter((o) => /slot swaps/.test(o.text)).length, same.asked().length], [1, 3], 'a skip token that does not change is not followed');
});

test('an answer without a list of events is a failed read, on the first page and on a later one: nothing is stored of that app and its mark does not move', async () => {
  for (const bad of [{}, [], { value: null }, { error: { code: 'X' } }]) {
    const { load, sink } = setup({ fake: world((app, u) => (app === 'cart' ? bad : u.searchParams.has('$skipToken') ? bad : { value: SHOP, nextLink: `${LOG}?$skipToken=abc` })) }), run = await load();
    assert.deepEqual([run.openItems.filter((o) => /slot swaps/.test(o.text)).map((o) => o.text), run.watermarks, sink.rows('deployment'), run.complete], [['slot swaps of shop could not be read (bad_page)', 'slot swaps of cart could not be read (bad_page)'], {}, [], false], JSON.stringify(bad));
  }
});

test('a last read older than the log keeps is said: the swaps between the two are lost; a mark held back for a swap that was not placed is not an old read', async () => {
  const key = azureSwapsMark(RES('shop')), said = async (marks: Record<string, string>): Promise<unknown[]> => { const run = await setup({ deps: { swapsSince: (k) => marks[k] } }).load(); return run.openItems.filter((o) => /slot swaps/.test(o.text)).map((o) => [o.class, o.subject, o.text]); };
  assert.deepEqual(await said({ [key]: '2026-01-01T00:00:00.000Z' }), [['limit', `${RES('shop')}:swaps`, 'slot swaps of shop between 2026-01-01 and 2026-03-17 were not read: the last read is older than the 90 days the activity log keeps']]);
  assert.deepEqual(await said({ [key]: '2026-01-01T00:00:00.000Z', [`${key}-read`]: '2026-06-14T00:00:00.000Z' }), []);
  assert.deepEqual(await said({ [key]: '2026-03-17T01:00:00.000Z' }), []);
  assert.deepEqual(await said({}), [], 'a first read is not a late one');
});

test('a load that reads the log from a mark did not see the callers before it, so it says the unit was not read whole; a read of the 90 days does not', async () => {
  const of = async (mark?: string): Promise<boolean | undefined> => (await setup({ deps: { swapsSince: () => mark } }).load()).complete;
  assert.deepEqual([await of(), await of('2026-06-14T06:00:00.000Z'), await of('2026-01-01T00:00:00.000Z')], [undefined, false, undefined]);
});

test('an unreadable subscription has no resource list, so no log is asked: its one access open item says that nothing of it was read', async () => {
  const fake = fakeArm({ override: { [`/subscriptions/${SWAP_SUB}/resources`]: new AzError('forbidden', 'the service answered 403', 403) } });
  const { load, asked } = setup({ fake }), run = await load();
  assert.deepEqual([asked(), run.openItems.map((o) => [o.class, o.subject]), run.watermarks], [[], [['access', azureAccountId(SWAP_SUB)]], {}]);
  assert.match(run.openItems[0]?.text ?? '', /is unreadable: AuthorizationFailed, needs Reader/);
});

test('through the real azRunner rules (trust binding, GET only, plain URL, scope = the subscription) the request and its next page are not refused', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'az-swaps-')));
  const env = { HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg'), PATH: process.env.PATH ?? '' };
  try {
    trust(`azure:${SWAP_SUB}`, env);
    const cut = SHOP.findIndex((e) => e.eventTimestamp < '2026-06-09'), seen: string[] = [];
    const fake = world((app, u) => (app !== 'shop' ? { value: [] } : u.searchParams.get('$skipToken') === TOKEN ? { value: SHOP.slice(cut) } : { value: SHOP.slice(0, cut), nextLink: `${LOG}?$skipToken=${TOKEN}` }));
    const exec: AzExec = async () => ({ stdout: 'FAKE-client-token-0123456789abcdef.aaa.bbb', stderr: '' });
    const fetchImpl = async (u: string): Promise<Response> => {
      seen.push(u);
      try { return new Response(JSON.stringify((await fake.get(u)).json), { status: 200 }); } catch (e) { return new Response(JSON.stringify({ error: { message: 'x' } }), { status: (e as AzError).status ?? 500 }); }
    };
    const runner = azRunner(proveTrusted(`azure:${SWAP_SUB}`, env), { exec, env, fetchImpl, sleep: async () => {} });
    const { sink, load } = setup({ deps: { client: () => runner } }), run = await load();
    assert.deepEqual(run.errors, []);
    assert.equal(run.openItems.some((o) => /slot swaps/.test(o.text)), false);
    assert.equal(sink.rows('deployment').length, 3);
    assert.equal(seen.filter((u) => u.includes('/eventtypes/')).length, 3);
    assert.ok(seen.every((u) => u.startsWith(`https://management.azure.com/subscriptions/${SWAP_SUB}`)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
