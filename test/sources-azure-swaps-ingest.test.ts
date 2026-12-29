// Slot swaps through a whole run (lib/sources/run.ts): the Azure source with a fake read-only client, the real sink, the real identity store and the real watermark store.
// What one load cannot show: the person ids that end up in committed rows, the open item register after a second load, and what `trace` reads back from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, openIndex, INDEX_FILE } from '../src/db.ts';
import { AzError } from '../lib/fetch/az.ts';
import { readHistory, writeHistoryRows } from '../lib/history/index.ts';
import { deployments } from '../lib/history/query-deploy.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { azureAccountId, azureResourceId, azureSource, azureSwapsMark } from '../lib/sources/azure/index.ts';
import type { AzureRun } from '../lib/sources/azure/index.ts';
import { emptyIdentityState, identityStore, readIdentityState } from '../lib/sources/identity-store.ts';
import type { IdentityState } from '../lib/sources/identity-store.ts';
import { runIngest } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import { SWAP_SUB, newestFirst, swapArm, swapEvents } from './helpers/azure-swap-events.ts';
import './helpers/account-home.ts';

type Json = Record<string, any>;
const C1 = 'aaaa0001-0000-4000-8000-000000000001', C2 = 'aaaa0002-0000-4000-8000-000000000002';
const BEN = 'ben@acme.example', SHOP = azureResourceId(SWAP_SUB, 'shop'), HASHED = /^person:directory-[0-9a-f]{8}$/, LEGACY = 'person:directory-ben-acme-example';
const POLICY = { storeIdentifiers: false, config: {}, overrides: {} };
type Events = ReturnType<typeof swapEvents>;
interface World { events: Events; slots: string[]; override?: Record<string, unknown>; log?: () => unknown }

/** A graph and what a run keeps between runs. The fake log answers only the events since the start the request names, as the service does. */
function rig(w: World) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-swap-run-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const kept: { identity: IdentityState; marks: unknown } = { identity: emptyIdentityState(), marks: null }, lines: string[] = [], sinces: string[] = [];
  const app = swapArm('shop');
  return {
    dir, kept, lines, sinces, w,
    async go(at: string, full = false) {
      const site = (id: string, name: string, type: string): Json => ({ id, name, type, kind: 'app' });
      const fake = fakeArm({
        override: { [`/subscriptions/${SWAP_SUB}/resources`]: { value: [site(app, 'shop', 'Microsoft.Web/sites'), ...w.slots.map((s) => site(swapArm('shop', s), `shop/${s}`, 'Microsoft.Web/sites/slots'))] }, [app.toLowerCase()]: { properties: { state: 'Running' } }, ...w.override },
        activity: (u) => { const since = /ge '([^']+)'/.exec(u.searchParams.get('$filter') ?? '')?.[1] as string; sinces.push(since); return w.log?.() ?? { value: newestFirst(w.events.filter((e) => e.eventTimestamp >= since)) }; },
      });
      const marks = watermarkStore(kept.marks, { full }), identity = identityStore(readIdentityState(JSON.parse(JSON.stringify(kept.identity))));
      const source = azureSource({ subscriptions: async () => [SWAP_SUB], client: () => fake, swapsSince: (k) => marks.peek(k) });
      const res = await runIngest({
        dir, now: () => new Date(at), dryRun: false, identity, policy: POLICY, version: '9.9.9', allSources: true, writeCoverage: () => 'coverage.md', finish() {}, say: (l) => lines.push(l),
        steps: [{ id: 'azure', prepare: async () => ({ id: 'azure', source, isDelta: () => false, after: (_u, run) => { for (const [k, v] of Object.entries((run as AzureRun).watermarks)) marks.set(k, v); } }) }],
      });
      assert.equal(res.failed, 0, JSON.stringify(res.sources[0]?.errors));
      kept.identity = identity.state(); kept.marks = marks.changed() ?? kept.marks;
      return res;
    },
    rows: (kind: string): Json[] => readHistory(dir, kind) as Json[],
    people: (): string[] => (readHistory(dir, 'person') as Json[]).filter((p) => p.gone === undefined).map((p) => p.id),
    swapItems: (): Json[] => (readHistory(dir, 'open_item') as Json[]).filter((o) => /slot swap/.test(o.text)),
    committed(): string { const out: string[] = []; const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(f, fs.readFileSync(f, 'utf8')); } }; walk(dir); return out.join('\n'); },
  };
}
const byBen = (): World => ({ events: swapEvents(C1, '2026-06-09T14:02:00.000Z', 'shop', 'staging', 'production', BEN), slots: ['staging'] });

test('a caller known only by an address is a person whose id is a hash: no file of the graph holds the address in any spelling, and the id is the same on the next load and without the cache', async () => {
  const r = rig(byBen());
  await r.go('2026-06-15T00:00:00.000Z');
  const [id] = r.people();
  assert.match(id as string, HASHED);
  assert.equal(r.rows('deployment')[0]?.author, id);
  assert.doesNotMatch(r.committed(), /ben.acme/i);
  await r.go('2026-06-16T00:00:00.000Z');
  assert.deepEqual([r.people(), r.rows('deployment')[0]?.author], [[id], id]);
  r.kept.identity = emptyIdentityState(); r.kept.marks = null;
  await r.go('2026-06-17T00:00:00.000Z');
  assert.deepEqual([r.people(), r.rows('deployment')[0]?.author], [[id], id], 'the cache was deleted: still one person');
});

test('a person an earlier version named after the address keeps that id, with the cache and without it, and is not duplicated', async () => {
  for (const cache of [true, false]) {
    const r = rig(byBen());
    writeHistoryRows(r.dir, 'person', [{ v: 1, kind: 'person', id: LEGACY, src: { system: 'plangraph' }, display_name: 'directory:#00000000', aliases: [], bot: false }], { seen: '2026-06-01T00:00:00.000Z' });
    if (cache) r.kept.identity = { v: 1, observations: [{ system: 'directory', email: BEN }], resolved: { [`directory:${BEN}`]: LEGACY.slice('person:'.length) } };
    await r.go('2026-06-15T00:00:00.000Z');
    assert.deepEqual([r.rows('person').map((p) => [p.id, p.gone]), r.rows('deployment')[0]?.author], [[[LEGACY, undefined]], LEGACY], `cache ${cache}`);
  }
});

test('a swap that names no slot of the resource list is read again on every load until it can be placed or is 90 days old: its open item stays', async () => {
  const r = rig({ events: swapEvents(C1, '2026-05-02T10:00:00.000Z', 'shop', 'staging', 'blue', BEN), slots: ['staging'] }), key = azureSwapsMark(SHOP);
  const marks = (): Json => (r.kept.marks as { marks: Json }).marks;
  await r.go('2026-06-15T00:00:00.000Z');
  await r.go('2026-06-25T00:00:00.000Z');
  assert.deepEqual(r.swapItems().map((o) => [o.class, o.subject, o.status, o.opened]), [['unverified', `${SHOP}:swaps`, 'open', '2026-06-15T00:00:00.000Z']]);
  assert.equal(marks()[key], '2026-05-02T10:01:02.000Z', 'the mark is held at the oldest swap that was not placed');
  assert.equal(r.sinces.at(-1), '2026-05-01T10:01:02.000Z');
  // the slot is listed again: the swap is recorded and the mark moves on
  r.w.slots = ['staging', 'blue'];
  await r.go('2026-06-26T00:00:00.000Z');
  assert.deepEqual([r.rows('deployment').map((d) => d.resource), r.swapItems().map((o) => o.status), marks()[key]], [[`${SHOP}/blue`], ['closed'], '2026-06-26T00:00:00.000Z']);
  // the other end: it leaves the log, the item closes, and the log was read all along, so nothing is said to be missing
  const old = rig({ events: swapEvents(C1, '2026-05-02T10:00:00.000Z', 'shop', 'staging', 'blue', BEN), slots: ['staging'] });
  await old.go('2026-07-30T00:00:00.000Z');
  assert.deepEqual(old.swapItems().map((o) => o.status), ['open']);
  await old.go('2026-08-10T00:00:00.000Z');
  assert.deepEqual([old.swapItems().map((o) => [o.class, o.status]), (old.kept.marks as { marks: Json }).marks[key]], [[['unverified', 'closed']], '2026-08-10T00:00:00.000Z']);
});

test('an item about swaps and another item of the same class and app are both in the register, and trace prints both', async () => {
  const app = swapArm('shop').toLowerCase(), down = (): AzError => new AzError('http', 'the service answered 503', 503);
  const r = rig({ ...byBen(), override: { [`${app}/deployments`]: down() }, log: down });
  await r.go('2026-06-15T00:00:00.000Z');
  const gaps = r.rows('open_item').filter((o) => o.class === 'gap').map((o) => [o.subject, o.text]).sort();
  assert.deepEqual(gaps, [[SHOP, 'deployment history of shop could not be read (http)'], [`${SHOP}:swaps`, 'slot swaps of shop could not be read (http)']]);
  buildIndex({ dir: r.dir });
  { using db = openIndex(path.join(r.dir, INDEX_FILE)); assert.deepEqual(deployments(db, SHOP).unreadable.map((u) => u.text).sort(), gaps.map((g) => g[1])); }
  // `unverified`: a tag that names an unknown repository and a swap that was not placed
  const u = rig({ events: swapEvents(C2, '2026-06-09T14:02:00.000Z', 'shop', 'staging', 'blue', BEN), slots: ['staging'], override: { [`/subscriptions/${SWAP_SUB}/resources`]: { value: [{ id: swapArm('shop'), name: 'shop', type: 'Microsoft.Web/sites', kind: 'app', tags: { repo: 'nowhere' } }, { id: swapArm('shop', 'staging'), name: 'shop/staging', type: 'Microsoft.Web/sites/slots', kind: 'app' }] } } });
  await u.go('2026-06-15T00:00:00.000Z');
  assert.deepEqual(u.rows('open_item').filter((o) => o.class === 'unverified').map((o) => o.subject).sort(), [SHOP, `${SHOP}:swaps`]);
  buildIndex({ dir: u.dir });
  { using db = openIndex(path.join(u.dir, INDEX_FILE)); assert.deepEqual(deployments(db, SHOP).unreadable.map((x) => x.text), ['1 slot swap of shop names no target slot that the resource list holds; it is not recorded'], 'the list of deployments lacks that swap, so trace says so'); }
  // the refusal of the whole subscription, beside nothing else of its subject
  const d = rig({ ...byBen(), log: () => new AzError('forbidden', 'the service answered 403', 403) });
  await d.go('2026-06-15T00:00:00.000Z');
  assert.deepEqual(d.swapItems().map((o) => [o.class, o.subject]), [['access', `${azureAccountId(SWAP_SUB)}:swaps`]]);
  buildIndex({ dir: d.dir });
  { using db = openIndex(path.join(d.dir, INDEX_FILE)); for (const id of [SHOP, `${SHOP}/staging`]) assert.equal(deployments(db, id).unreadable.length, 1, id); }
});

test('a lost identity cache with the watermarks still there: the caller of an older swap is not marked gone; with --full the log is read whole and the state settles', async () => {
  const r = rig({ events: [...swapEvents(C1, '2026-05-02T10:00:00.000Z', 'shop', 'staging', 'production', BEN)], slots: ['staging'] });
  await r.go('2026-06-15T00:00:00.000Z');
  const people = r.people();
  await r.go('2026-06-16T00:00:00.000Z');
  assert.deepEqual([r.lines, r.people()], [[], people], 'with the cache a load that reads one day is as before');
  r.kept.identity = emptyIdentityState();
  await r.go('2026-06-17T00:00:00.000Z');
  assert.deepEqual(r.people(), people);
  assert.match(r.lines.join('\n'), /nobody is marked gone.*azure .*not read completely/);
  r.lines.length = 0;
  await r.go('2026-06-18T00:00:00.000Z', true);
  assert.deepEqual([r.people(), r.lines], [people, []]);
});

test('a log that could not be read resolves nothing: the item of a swap that was not placed stays open, whether one app, the whole log or the resource list was refused; the next good read decides', async () => {
  const fail = (codeOf: 'http' | 'forbidden', status: number): AzError => new AzError(codeOf, `the service answered ${status}`, status);
  const state = (r: ReturnType<typeof rig>): string[] => r.rows('open_item').filter((o) => /swap/.test(o.text)).map((o) => `${o.class} ${o.subject === `${SHOP}:swaps` ? 'app' : 'account'} ${o.status}`).sort();
  const lists = `/subscriptions/${SWAP_SUB}/resources`;
  for (const [name, broken, during] of [
    ['one app', { log: () => fail('http', 503) }, ['gap app open', 'unverified app open']],
    ['the log of the subscription', { log: () => fail('forbidden', 403) }, ['access account open', 'unverified app open']],
    ['the resource list', { override: { [lists]: fail('forbidden', 403) } }, ['unverified app open']],
  ] as const) {
    const r = rig({ events: swapEvents(C1, '2026-06-02T10:00:00.000Z', 'shop', 'staging', 'blue', BEN), slots: ['staging'] });
    await r.go('2026-06-15T00:00:00.000Z');
    assert.deepEqual(state(r), ['unverified app open'], name);
    Object.assign(r.w, broken);
    await r.go('2026-06-16T00:00:00.000Z');
    assert.deepEqual(state(r), during, `${name}: nothing was read, so nothing is resolved`);
    delete r.w.log; delete r.w.override;
    r.w.slots = ['staging', 'blue'];
    await r.go('2026-06-17T00:00:00.000Z');
    assert.deepEqual(state(r).filter((x) => x.endsWith('open')), [], `${name}: the swap is placed now, and the log was read`);
  }
});

test('without the cache, a full read keeps a person only an older deployment row names, and no row is left naming a person who is gone', async () => {
  const r = rig(byBen());
  await r.go('2026-06-15T00:00:00.000Z');
  const [id] = r.people();
  r.w.events = []; // the service keeps its records for a while only; the row stays in the graph
  r.kept.identity = emptyIdentityState(); r.kept.marks = null;
  await r.go('2026-10-01T00:00:00.000Z', true);
  await r.go('2026-10-02T00:00:00.000Z', true);
  assert.equal(r.rows('deployment')[0]?.author, id);
  assert.deepEqual(r.people(), [id]);
});
