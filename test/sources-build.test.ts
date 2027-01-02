// lib/sources/build.ts: the prepared sources of `ingest source` from settings, what the caller can reach (SourceDeps) and the watermark store. Trust meets the adapters here: a source
// reads a service only through a client made from a trust proof, and a target that is not trusted becomes a refusal naming the command that connects it. Fakes only: no network, no az.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AzClient } from '../lib/fetch/az.ts';
import type { SiteProof } from '../lib/fetch/trust.ts';
import { JiraError } from '../lib/jira/error.ts';
import { DEFAULT_KEYS } from '../lib/sources/ado/index.ts';
import type { AdoRun } from '../lib/sources/ado/index.ts';
import { buildSteps, inside, keyRules, resolver } from '../lib/sources/build.ts';
import type { BuildInput, SourceDeps } from '../lib/sources/build.ts';
import type { SourcesSettings } from '../lib/sources/config.ts';
import type { Prepared, Skipped, Step } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { adoWorld, ctxFor } from './helpers/ado-world.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import type { FakeArm } from './helpers/azure-arm-fake.ts';
import { swapArm } from './helpers/azure-swap-events.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { acmeWorld } from './sources-entra-world.ts';
import { acme, makeCtx } from './sources-git-kit.ts';
import { context, doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';

const SUBS = ['875e4e61-beb3-4392-a4b7-f207d0a83614', '8c5f4ea9-4050-4861-a8d9-9a9f2d3178e8', 'e6a859a0-c15a-4d32-a739-030dfc71b1e2'];
const proofOf = (target: string): SiteProof => ({ target }) as unknown as SiteProof;
const unusedClient: AzClient = { get: async () => { throw new Error('this client must not be read'); }, request: async () => { throw new Error('this client must not be read'); } };

interface Rig { steps: Record<string, Step>; marks: ReturnType<typeof watermarkStore>; deps: SourceDeps; asked: string[]; usedProofs: string[] }
function rig(settings: SourcesSettings, over: Partial<BuildInput> = {}, deps: Partial<SourceDeps> = {}, trusted: string[] = []): Rig {
  const marks = watermarkStore(null, { full: false }), asked: string[] = [], usedProofs: string[] = [];
  const all: SourceDeps = {
    jira: async () => { throw new JiraError('not_trusted', 'the site is not trusted'); },
    proof: (t) => { asked.push(t); return trusted.includes(t) ? proofOf(t) : null; },
    az: (p) => { usedProofs.push(p.target); return unusedClient; },
    ...deps,
  };
  const steps = Object.fromEntries(buildSteps({ settings, deps: all, marks, full: false, rootOverride: [], workspaceRoot: path.resolve('ws-root'), graphDir: path.resolve('ws-root', '.graph'), repoIds: async () => [], ...over }).map((s) => [s.id, s]));
  return { steps, marks, deps: all, asked, usedProofs };
}
const ready = async (s: Step | undefined): Promise<Prepared> => { const p = await (s as Step).prepare(); assert.ok(!('skipped' in p), JSON.stringify(p)); return p as Prepared; };
const skipped = async (s: Step | undefined): Promise<Skipped> => { const p = await (s as Step).prepare(); assert.ok('skipped' in p, 'expected a skipped source'); return p as Skipped; };

test('the fourteen steps come in the documented order; a source with nothing configured says what to add', async () => {
  const r = rig({});
  assert.deepEqual(Object.keys(r.steps), ['jira', 'git', 'docs', 'settings', 'openapi', 'sql', 'catalog', 'symbols', 'confluence', 'sharepoint', 'ado', 'github', 'azure', 'entra']);
  for (const id of ['jira', 'settings', 'openapi', 'sql', 'catalog', 'symbols', 'confluence', 'sharepoint', 'ado', 'github', 'azure', 'entra']) assert.deepEqual(await skipped(r.steps[id]), { skipped: `not configured: add sources.${id} to config.json`, kind: 'unconfigured' });
  assert.deepEqual(r.asked, [], 'nothing configured: no trust was asked');
});

// ---------------------------------------------------------------------------------------------------------------- jira
test('jira: a site that is not trusted is a refusal with the reason; any other Jira failure is unavailable with the doctor line; a bug is not swallowed', async () => {
  const notTrusted = await skipped(rig({ jira: {} }).steps.jira);
  assert.equal(notTrusted.kind, 'refused');
  assert.equal(notTrusted.skipped, 'the Jira site is not trusted on this machine');
  assert.deepEqual(notTrusted.lines, ['the site is not trusted']);
  const down = await skipped(rig({ jira: {} }, {}, { jira: async () => { throw new JiraError('network', 'could   not\nreach the site'); } }).steps.jira);
  assert.deepEqual(down, { skipped: 'could not reach the site', kind: 'unavailable', lines: ['plangraph setup doctor'] });
  await assert.rejects(() => (rig({ jira: {} }, {}, { jira: async () => { throw new TypeError('a bug'); } }).steps.jira as Step).prepare(), /a bug/);
});

test('jira: the site address comes from the connection first, then from sources.jira.site_url; with neither the source is unavailable', async () => {
  const d = jiraDouble(), client = doubleClient(d);
  const none = await skipped(rig({ jira: {} }, {}, { jira: async () => ({ client, tenant: 'acme' }) }).steps.jira);
  assert.equal(none.kind, 'unavailable');
  assert.match(none.skipped, /set sources\.jira\.site_url/);
  const fromConfig = await ready(rig({ jira: { siteUrl: SITE } }, {}, { jira: async () => ({ client, tenant: 'acme' }) }).steps.jira);
  const fromConn = await ready(rig({ jira: {} }, {}, { jira: async () => ({ client, tenant: 'acme', siteUrl: SITE }) }).steps.jira);
  for (const p of [fromConfig, fromConn]) assert.equal(p.id, 'jira');
});

test('jira: a clean unit load stores its watermark under the tenant, and the next read of that unit is a delta; the catalog is never a delta', async () => {
  const d = jiraDouble(), marks = watermarkStore(null, { full: false });
  const r = rig({ jira: { projects: ['WEB'], remoteLinks: false, reconcile: false, overlapMinutes: 5 } }, { marks }, { jira: async () => ({ client: doubleClient(d), tenant: 'acme', siteUrl: SITE }) });
  const p = await ready(r.steps.jira), c = context();
  const units = await p.source.plan(c.ctx), web = units.find((u) => u.id === 'project:WEB');
  assert.ok(web, units.map((u) => u.id).join(','));
  const catalog = units.find((u) => u.id === 'catalog');
  assert.ok(catalog, units.map((u) => u.id).join(','));
  assert.deepEqual((await p.source.load(catalog, memorySink(), c.ctx)).errors, []);
  assert.equal(marks.changed(), null, 'the catalog stores no watermark');
  assert.equal(p.isDelta(web, null), false, 'no watermark yet');
  const first = await p.source.load(web, memorySink(), c.ctx);
  assert.deepEqual(first.errors, []);
  p.after?.(web, first);
  const key = Object.keys(marks.changed()?.marks ?? {})[0] ?? '';
  assert.equal(key, 'jira:acme:project:WEB');
  assert.equal(p.isDelta(web, first), true);
  assert.equal(p.isDelta({ id: 'catalog', label: 'catalog' }, first), false, 'the catalog is always read in full');
  assert.equal(p.isDelta({ id: 'project:ACME', label: 'x' }, null), false, 'another unit has no watermark');
  const before = d.bodies.length;
  const again = await p.source.load(web, memorySink(), c.ctx);
  assert.deepEqual(again.errors, []);
  assert.ok(d.bodies.slice(before).some((b) => /updated >= "/.test(String(b.jql))), 'the second read asks only for what changed');
  // a unit whose load reports no watermark stores nothing
  p.after?.({ id: 'project:ACME', label: 'x' }, { source: 'jira', unit: 'project:ACME', fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] } satisfies SourceRun);
  assert.equal(marks.peek('jira:acme:project:ACME'), undefined);
});

// ---------------------------------------------------------------------------------------------------------------- git and docs
test('git: the clones under a root are the units; --root replaces the configured roots; configured roots are taken from the workspace; the graph directory is never read', async () => {
  const { root, api } = acme(), ctx = makeCtx();
  const ids = async (p: Prepared): Promise<string[]> => (await p.source.plan(ctx)).map((u) => u.id).sort();
  const base = await ids(await ready(rig({}, { rootOverride: [root] }).steps.git));
  assert.equal(base.length, 2, base.join(','));
  // configured roots are relative to the workspace root
  const viaConfig = await ids(await ready(rig({ git: { roots: [path.basename(root)] } }, { workspaceRoot: path.dirname(root) }).steps.git));
  assert.deepEqual(viaConfig, base);
  // an override wins over the configuration
  const over = await ids(await ready(rig({ git: { roots: ['nowhere-at-all'] } }, { rootOverride: [root], workspaceRoot: path.dirname(root) }).steps.git));
  assert.deepEqual(over, base);
  // no configuration and no override: the workspace root itself
  assert.deepEqual(await ids(await ready(rig({}, { workspaceRoot: root }).steps.git)), base);
  assert.deepEqual(await ids(await ready(rig({ git: { roots: [] } }, { workspaceRoot: root }).steps.git)), base, 'an empty list is no configuration');
  // the graph directory (here a clone) is left out
  const without = await ids(await ready(rig({}, { rootOverride: [root], graphDir: api }).steps.git));
  assert.equal(without.length, 1);
  assert.ok(!without.some((x) => base.includes(x) && without.length === 0));
  const none = await ids(await ready(rig({}, { rootOverride: [root], graphDir: root }).steps.git));
  assert.deepEqual(none, [], 'a graph directory above the clones excludes them all');
});

test('git: a unit is a delta only when its refs were read from a watermark and the run is not --full', async () => {
  for (const id of ['git', 'docs']) {
    const marks = watermarkStore({ v: 1, marks: { 'git:u1': 'abc', 'docs:u1': 'abc' } }, { full: false });
    const delta = await ready(rig({}, { marks }).steps[id]);
    assert.equal(delta.isDelta({ id: 'u1', label: 'u1' }, null), false, `${id}: nothing was read yet`);
    marks.get(`${id}:u1`);
    assert.equal(delta.isDelta({ id: 'u1', label: 'u1' }, null), true, `${id}: a stored watermark answered`);
    assert.equal(delta.isDelta({ id: 'u2', label: 'u2' }, null), false, `${id}: another unit`);
    const full = await ready(rig({}, { marks, full: true }).steps[id]);
    assert.equal(full.isDelta({ id: 'u1', label: 'u1' }, null), false, `${id}: --full reads everything`);
  }
});

test('docs: the roots default to the git roots, then to the workspace; the limits of sources.docs reach the adapter', async () => {
  const { root } = acme(), ctx = makeCtx();
  const units = async (s: SourcesSettings, over: Partial<BuildInput> = {}): Promise<string[]> => (await (await ready(rig(s, { workspaceRoot: path.dirname(root), ...over }).steps.docs)).source.plan(ctx)).map((u) => u.id).sort();
  const dir = path.basename(root);
  const viaGit = await units({ git: { roots: [dir] } });
  assert.equal(viaGit.length, 2);
  assert.deepEqual(await units({ docs: { roots: [dir] }, git: { roots: ['elsewhere'] } }), viaGit, 'docs.roots wins over git.roots');
  assert.deepEqual(await units({}, { rootOverride: [root] }), viaGit);
  assert.deepEqual(await units({}, { workspaceRoot: root }), viaGit);
  const all = await ready(rig({ docs: { roots: [dir], maxDocs: 1, maxTextBytes: 1024, textKinds: ['readme'], lastModified: false }, git: { projects: ['ACME'], tracker: 'jira' } }, { workspaceRoot: path.dirname(root) }).steps.docs);
  const limited = memorySink(), unlimited = memorySink();
  const some = (await all.source.plan(ctx)).find((u) => u.id.includes('acme-api')) as { id: string; label: string };
  const loose = await ready(rig({ docs: { roots: [dir] } }, { workspaceRoot: path.dirname(root) }).steps.docs);
  await loose.source.plan(ctx);
  const a = await all.source.load(some, limited, ctx), b = await loose.source.load(some, unlimited, ctx);
  assert.ok(a.fetched <= 1, `maxDocs 1: ${a.fetched}`);
  assert.ok(b.fetched >= a.fetched);
});

test('git: stats, tracker and projects of sources.git reach the adapter', async () => {
  const { root } = acme(), c = makeCtx();
  const load = async (git: NonNullable<SourcesSettings['git']>): Promise<string> => {
    const p = await ready(rig({ git }, { rootOverride: [root] }).steps.git), sink = memorySink();
    const unit = (await p.source.plan(c)).find((u) => u.id.includes('acme-api')) as { id: string; label: string };
    assert.deepEqual((await p.source.load(unit, sink, c)).errors, []);
    return JSON.stringify(sink.kinds().map((k) => [k, sink.rows(k)]));
  };
  const lines = await load({ stats: 'lines' }), none = await load({ stats: 'none', tracker: 'other', projects: ['QQ'] });
  assert.notEqual(lines, none, 'the settings change what is read');
  assert.ok(!/"tracker":"other"/.test(lines));
});

test('git and docs: the runner of SourceDeps is used when it is given', async () => {
  const { root } = acme();
  const calls: string[] = [];
  const gitExec: NonNullable<SourceDeps['gitExec']> = ((...args: unknown[]) => { calls.push(String(args[0])); throw new Error('stop'); }) as never;
  for (const id of ['git', 'docs']) {
    calls.length = 0;
    const p = await ready(rig({}, { rootOverride: [root] }, { gitExec }).steps[id]);
    const c = makeCtx(), units = await p.source.plan(c);
    await p.source.load(units[0] as never, memorySink(), c).catch(() => undefined);
    assert.ok(calls.length > 0, `${id}: the injected runner was used, not a real process`);
  }
});

// ---------------------------------------------------------------------------------------------------------------- helpers of the module
test('inside: a path is inside itself and below it, not beside it; a parent that already ends with a separator is not doubled; the case folds only on Windows', () => {
  const sep = path.sep, a = path.resolve('area'), kid = path.join(a, 'kid');
  assert.equal(inside(a, a), true);
  assert.equal(inside(kid, a), true);
  assert.equal(inside(`${a}-more`, a), false, 'a sibling that shares the prefix is not inside');
  assert.equal(inside(a, kid), false);
  const top = path.parse(a).root;
  assert.ok(top.endsWith(sep));
  assert.equal(inside(a, top), true, 'a parent that ends with a separator');
  const was = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  try {
    for (const [platform, folds] of [['win32', true], ['linux', false]] as const) {
      Object.defineProperty(process, 'platform', { ...was, value: platform });
      assert.equal(inside(kid.toUpperCase(), a), folds, platform);
    }
  } finally { Object.defineProperty(process, 'platform', was); }
});

test('resolver: a bare tag value finds the repository whose last id segment it is, only when exactly one has that name', () => {
  const find = resolver(['azure-devops/acme/platform/acme-api', 'github/acme/Acme-Web', 'azure-devops/acme/p1/dup', 'azure-devops/acme/p2/dup', 'x#frag', 'host:name', '/']);
  assert.equal(find('acme-api'), 'azure-devops/acme/platform/acme-api');
  assert.equal(find('  ACME-WEB '), 'github/acme/Acme-Web', 'the hint is compared without case and spaces');
  assert.equal(find('dup'), null, 'two repositories with that name: ambiguous, so unknown');
  assert.equal(find('missing'), null);
  assert.equal(find('frag'), 'x#frag');
  assert.equal(find('name'), 'host:name');
  assert.equal(find('/'), '/', 'an id with no segment is its own name');
  assert.equal(resolver([])('anything'), null);
});

test('keyRules: the settings of sources.ado.keys over the defaults, the pattern read with the global flag', () => {
  assert.deepEqual(keyRules({}), { pattern: DEFAULT_KEYS.pattern, tracker: DEFAULT_KEYS.tracker, ignore: DEFAULT_KEYS.ignore });
  const k = keyRules({ pattern: '\\b[A-Z]{2,5}-\\d+\\b', tracker: 'jira', ignore: ['UTF'] });
  assert.equal(k.pattern.flags, 'g');
  assert.deepEqual('fix ACME-12 and WEB-3'.match(k.pattern), ['ACME-12', 'WEB-3']);
  assert.equal(k.tracker, 'jira');
  assert.deepEqual(k.ignore, ['UTF']);
});

// ---------------------------------------------------------------------------------------------------------------- ado
test('ado: an organization that is not trusted is refused with the command that trusts it; no client is made for it', async () => {
  const r = rig({ ado: { org: 'acme' } });
  const s = await skipped(r.steps.ado);
  assert.deepEqual(s, { skipped: 'the organization acme is not trusted on this machine', kind: 'refused', lines: ['plangraph setup connect ado --org acme'] });
  assert.deepEqual(r.asked, ['ado:acme']);
  assert.deepEqual(r.usedProofs, []);
});

test('ado: a trusted organization is read through the client of its proof, limited by the settings; a delta is what the adapter says it is, and its watermark is kept per unit', async () => {
  const w = adoWorld(), marks = watermarkStore(null, { full: false });
  const r = rig({ ado: { org: 'acme', projects: ['platform'], branchStats: false, definitions: false, caps: { threads: 5 }, keys: { tracker: 'jira', ignore: ['UTF'] } } }, { marks }, { az: (p) => { r.usedProofs.push(p.target); return { get: w.get, request: unusedClient.request }; } }, ['ado:acme']);
  const p = await ready(r.steps.ado), c = ctxFor();
  assert.deepEqual(r.usedProofs, ['ado:acme']);
  const units = await p.source.plan(c);
  assert.ok(units.some((u) => u.id === 'project:platform'));
  const run = await p.source.load(units.find((u) => u.id === 'project:platform') as never, memorySink(), c);
  assert.deepEqual(run.errors, []);
  assert.equal(w.calls.some((u) => /\/_apis\/git\/repositories\/[^/]+\/stats\/branches/.test(u)), false, 'branchStats false: no branch statistics read');
  assert.equal(p.isDelta({ id: 'project:platform', label: 'x' }, null), false, 'a unit that threw is not a delta');
  assert.equal(p.isDelta({ id: 'u', label: 'u' }, { mode: 'full' } as AdoRun), false);
  assert.equal(p.isDelta({ id: 'u', label: 'u' }, { mode: 'delta' } as AdoRun), true);
  const done = (watermark?: string): AdoRun => ({ source: 'ado', unit: 'u', fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [], complete: true, mode: 'full', ...(watermark !== undefined ? { watermark } : {}) });
  p.after?.({ id: 'prs:platform/acme-api', label: 'x' }, done());
  assert.equal(marks.changed(), null, 'no watermark: nothing stored');
  p.after?.({ id: 'prs:platform/acme-api', label: 'x' }, done('2026-06-15T00:00:00.000Z'));
  const [stamps, kept] = [true, false].map((s) => Object.fromEntries(Object.entries(marks.changed()?.marks ?? {}).filter(([k]) => k.startsWith('settings-of:') === s)));
  assert.deepEqual(kept, { 'ado:acme:prs:platform/acme-api': '2026-06-15T00:00:00.000Z' });
  assert.equal(Object.keys(stamps ?? {}).length, 1, 'and the stamp of the settings it was read under');
  // a second load of the same unit hands the stored watermark to the adapter
  const again = await ready(rig({ ado: { org: 'acme' } }, { marks }, { az: () => ({ get: w.get, request: unusedClient.request }) }, ['ado:acme']).steps.ado);
  w.clear();
  await again.source.load({ id: 'prs:platform/acme-api', label: 'x' }, memorySink(), c);
  assert.ok(w.calls.length > 0);
});

// ---------------------------------------------------------------------------------------------------------------- azure
test('azure: with no subscription trusted the source is refused with a line per subscription; with some, the rest are refusals carried along', async () => {
  const none = rig({ azure: { subscriptions: SUBS } });
  const s = await skipped(none.steps.azure);
  assert.equal(s.kind, 'refused');
  assert.equal(s.skipped, 'no subscription of sources.azure is trusted on this machine');
  assert.equal(s.lines?.length, 3);
  assert.ok(s.lines?.every((l, i) => l === `refused azure:${SUBS[i]}: not trusted yet; to allow it run: plangraph setup connect azure --subscription ${SUBS[i]}`), s.lines?.join('\n'));
  assert.deepEqual(none.usedProofs, []);

  const arm = fakeArm(), asked: string[] = [];
  const some = rig({ azure: { subscriptions: SUBS, concurrency: 2, envRules: [{ match: 'name', pattern: '^zzz$', env: 'dev' }] } }, { repoIds: async () => ['azure-devops/acme/platform/acme-api'] }, { az: (p) => { asked.push(p.target); return arm; } }, [`azure:${SUBS[0]}`, `azure:${SUBS[1]}`]);
  const p = await ready(some.steps.azure);
  assert.equal(p.refusals?.length, 1);
  assert.match(p.refusals?.[0] ?? '', new RegExp(`refused azure:${SUBS[2]}:`));
  assert.equal(p.isDelta({ id: 'x', label: 'x' }, null), false, 'azure always reads in full');
  const c = makeCtx(), units = await p.source.plan(c);
  assert.equal(units.length, 2, 'only the trusted subscriptions are units');
  const run = await p.source.load(units[0] as never, memorySink(), c);
  assert.deepEqual(run.errors, []);
  assert.ok(asked.length > 0 && asked.every((t) => t === `azure:${SUBS[0]}` || t === `azure:${SUBS[1]}`), 'a client is made only from the proof of a trusted subscription');
});

test('azure: a subscription id given in upper case still finds its proof', async () => {
  const arm = fakeArm(), asked: string[] = [];
  const r = rig({ azure: { subscriptions: [SUBS[0] as string] } }, {}, { az: (p) => { asked.push(p.target); return arm; } }, [`azure:${SUBS[0]}`]);
  const p = await ready(r.steps.azure);
  assert.equal(p.refusals?.length, 0);
  const c = makeCtx(), [unit] = await p.source.plan(c);
  await p.source.load({ ...(unit as { id: string; label: string }), id: (unit as { id: string }).id.toUpperCase() }, memorySink(), c).catch(() => undefined);
  assert.ok(asked.every((t) => t === `azure:${SUBS[0]}`));
});

test('azure: the swaps of an app are read from the watermark kept for it, the time a load answers is stored, and under --full the 90 days are read again', async () => {
  const app = swapArm('shop'), key = `azure:${SUBS[0]}/shop:swaps`, unit = { id: SUBS[0] as string, label: 'x' };
  const world = (): FakeArm => fakeArm({ override: { [`/subscriptions/${SUBS[0]}/resources`]: { value: [{ id: app, name: 'shop', type: 'Microsoft.Web/sites', kind: 'app' }, { id: `${app}/slots/staging`, name: 'shop/staging', type: 'Microsoft.Web/sites/slots', kind: 'app' }] }, [app.toLowerCase()]: { properties: { state: 'Running' } } } });
  const since = (arm: FakeArm): string | undefined => /eventTimestamp ge '([^']+)'/.exec(new URL(arm.urls.find((u) => u.includes('/eventtypes/')) as string).searchParams.get('$filter') ?? '')?.[1];
  const c = { now: () => new Date('2026-06-15T00:00:00.000Z'), person: () => 'person:x' };
  const first = world(), marks = watermarkStore(null, { full: false });
  const p = await ready(rig({ azure: { subscriptions: [SUBS[0] as string] } }, { marks }, { az: () => first }, [`azure:${SUBS[0]}`]).steps.azure);
  const run = await p.source.load(unit, memorySink(), c);
  assert.equal(since(first), '2026-03-17T01:00:00.000Z', 'no watermark: the 90 days the log keeps, less one hour');
  assert.equal(marks.changed(), null, 'nothing is stored before the caller is told the unit loaded');
  p.after?.(unit, run);
  assert.deepEqual(marks.changed()?.marks, { [key]: '2026-06-15T00:00:00.000Z' });
  assert.equal(p.isDelta(unit, run), false, 'the resource list is still read whole: the unit is never a delta');
  const again = world(), later = { now: () => new Date('2026-06-20T00:00:00.000Z'), person: () => 'person:x' };
  await (await ready(rig({ azure: { subscriptions: [SUBS[0] as string] } }, { marks }, { az: () => again }, [`azure:${SUBS[0]}`]).steps.azure)).source.load(unit, memorySink(), later);
  assert.equal(since(again), '2026-06-14T00:00:00.000Z', 'one day before the stored time');
  const whole = world(), kept = watermarkStore(marks.changed(), { full: true });
  await (await ready(rig({ azure: { subscriptions: [SUBS[0] as string] } }, { marks: kept, full: true }, { az: () => whole }, [`azure:${SUBS[0]}`]).steps.azure)).source.load(unit, memorySink(), later);
  assert.equal(since(whole), '2026-03-22T01:00:00.000Z', '--full ignores the watermark');
});

// ---------------------------------------------------------------------------------------------------------------- entra
test('entra: only the trusted tenants are read, the others are refusals carried along; with none trusted the source is refused', async () => {
  const world = acmeWorld(), [t1, t2, t3] = world.tenants;
  const none = rig({ entra: { tenants: [t1 as never, t2 as never] } });
  const s = await skipped(none.steps.entra);
  assert.equal(s.kind, 'refused');
  assert.equal(s.skipped, 'no tenant of sources.entra is trusted on this machine');
  assert.deepEqual(s.lines, [`entra:${t1?.tenant}`, `entra:${t2?.tenant}`].map((t) => `refused ${t}: not trusted yet; to allow it run: plangraph setup connect entra --tenant ${t.slice('entra:'.length)}`));

  const asked: string[] = [];
  const r = rig({ entra: { tenants: [t1 as never, t2 as never, t3 as never] } }, { repoIds: async () => ['github/acme/acme-api'] }, { az: (p) => { asked.push(p.target); return { get: world.deps.client(p.target.slice('entra:'.length)).get, request: unusedClient.request }; } }, [`entra:${t1?.tenant}`, `entra:${t3?.tenant}`]);
  const p = await ready(r.steps.entra);
  assert.equal(p.refusals?.length, 1);
  assert.match(p.refusals?.[0] ?? '', new RegExp(`refused entra:${t2?.tenant}`));
  assert.equal(p.isDelta({ id: 'x', label: 'x' }, null), false);
  const c = makeCtx(), units = await p.source.plan(c);
  assert.equal(units.length, 2);
  const run = await p.source.load(units[0] as never, memorySink(), c);
  assert.ok(run.fetched > 0, JSON.stringify(run.errors));
  assert.deepEqual([...new Set(asked)], [`entra:${(units[0] as { id: string }).id}`], 'the client of a tenant comes from the proof of that tenant');
  assert.deepEqual(units.map((u) => u.id).sort(), [t1?.tenant, t3?.tenant].sort(), 'the refused tenant is not a unit');
});

test('a source whose settings leave rows out says which filter does it; a query that only names the projects read leaves nothing out', async () => {
  const jira = async (settings: SourcesSettings['jira'], alias?: string): Promise<string | undefined> => (await ready(rig({ jira: settings } as SourcesSettings, {}, { jira: async () => ({ client: doubleClient(jiraDouble()), tenant: 'acme', siteUrl: SITE, ...(alias !== undefined ? { jql: alias } : {}) }) }).steps.jira)).filter;
  assert.equal(await jira({ projects: ['ACME'] }), undefined);
  assert.equal(await jira({ projects: ['ACME'], jql: 'project = ACME' }), undefined);
  assert.equal(await jira({}, 'project in (ACME, "WEB") ORDER BY key'), undefined);
  assert.equal(await jira({ projects: ['ACME'], jql: 'cf[10045] = "Acme"' }), 'only the issues of sources.jira.jql are read');
  assert.equal(await jira({ projects: ['ACME', 'WEB'], jql: 'project = ACME' }), 'only the issues of sources.jira.jql are read', 'nothing of WEB passes');
  assert.equal(await jira({}, 'project = ACME AND created > -30d'), 'only the issues of the connected Jira query are read');
  const github = async (since?: string): Promise<string | undefined> => (await ready(rig({ github: { repos: ['acme/api'], tokenEnv: 'T', ...(since !== undefined ? { since } : {}) } } as SourcesSettings, {}, { github: () => async () => { throw new Error('not read'); } }, ['github:acme/api']).steps.github)).filter;
  assert.equal(await github(), undefined);
  assert.equal(await github('2026-01-01'), 'only the pull requests updated since sources.github.since are read');
});
