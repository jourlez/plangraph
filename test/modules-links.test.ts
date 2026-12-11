// lib/modules/links.ts: a ticket maps to one primary module through ranked evidence, with a confidence; an unknown ticket is never forced into a module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkTickets } from '../lib/modules/links.ts';
import type { ProductModule } from '../lib/modules/derive.ts';

const mod = (id: string, paths: string[], extra: Partial<ProductModule> = {}): ProductModule => ({ id, name: id, paths, source: 'manifest', conf: 'high', owners: [], ...extra });
const WEB = mod('mod:web', ['apps/web/**']), CORE = mod('mod:core', ['packages/core/**']);
const one = (t: Parameters<typeof linkTickets>[0]['tickets'][number], modules: ProductModule[] = [WEB, CORE], componentMap?: Record<string, string>) =>
  linkTickets({ modules, tickets: [t], ...(componentMap ? { componentMap } : {}) }).links[0];

test('declared files: the module with most of them, medium below 80 percent, spans and also', () => {
  const l = one({ key: 'T-1', files: ['apps/web/a.ts', 'apps/web/b.ts', 'packages/core/c.ts'] });
  assert.deepEqual([l?.module, l?.conf, l?.why, l?.spans, l?.also], ['mod:web', 'medium', 'declared files', 2, ['mod:core']]);
  assert.equal(one({ key: 'T-1', files: ['apps/web/a.ts', 'apps/web/b.ts'] })?.conf, 'high');
});

test('the owner link beats declared files; PR files beat declared files; commits beat declared files', () => {
  const owned = mod('mod:core', ['packages/core/**'], { tickets: ['T-1'] });
  const l = one({ key: 'T-1', files: ['apps/web/a.ts'] }, [WEB, owned]);
  assert.deepEqual([l?.module, l?.conf, l?.why], ['mod:core', 'high', 'owner']);
  const e = one({ key: 'T-2', epic: 'E-1', files: ['apps/web/a.ts'] }, [WEB, mod('mod:core', ['packages/core/**'], { epics: ['E-1'] })]);
  assert.deepEqual([e?.module, e?.why], ['mod:core', 'owner epic']);
  const pr = one({ key: 'T-3', files: ['apps/web/a.ts'], prFiles: ['packages/core/x.ts'], commitFiles: ['apps/web/z.ts'] });
  assert.deepEqual([pr?.module, pr?.conf, pr?.why], ['mod:core', 'high', 'PR files']);
  const c = one({ key: 'T-4', files: ['apps/web/a.ts'], commitFiles: ['packages/core/x.ts'] });
  assert.deepEqual([c?.module, c?.conf, c?.why], ['mod:core', 'high', 'commits']);
});

test('a Jira component maps through the component map, medium', () => {
  const l = one({ key: 'T-1', components: ['Billing'] }, [WEB, CORE], { Billing: 'mod:core' });
  assert.deepEqual([l?.module, l?.conf, l?.why], ['mod:core', 'medium', 'Jira component']);
  assert.equal(one({ key: 'T-1', components: ['Billing'] })?.conf, 'unknown');
  assert.equal(one({ key: 'T-1', components: ['Billing'] }, [WEB, CORE], { Billing: 'mod:nope' })?.conf, 'unknown');
});

test('epic siblings: low, needs two mapped siblings with one module over half', () => {
  const web = (key: string) => ({ key, epic: 'E', files: ['apps/web/a.ts'] });
  const three = linkTickets({ modules: [WEB, CORE], tickets: [web('T-1'), web('T-2'), web('T-3'), { key: 'T-9', epic: 'E' }] });
  const t9 = three.links.find((l) => l.key === 'T-9');
  assert.deepEqual([t9?.module, t9?.conf, t9?.why], ['mod:web', 'low', 'epic siblings']);
  const solo = linkTickets({ modules: [WEB, CORE], tickets: [web('T-1'), { key: 'T-9', epic: 'E' }] });
  assert.deepEqual([solo.links.find((l) => l.key === 'T-9')?.module, solo.links.find((l) => l.key === 'T-9')?.conf], ['', 'unknown']);
  const split = linkTickets({ modules: [WEB, CORE], tickets: [web('T-1'), { key: 'T-2', epic: 'E', files: ['packages/core/a.ts'] }, { key: 'T-9', epic: 'E' }] });
  assert.equal(split.links.find((l) => l.key === 'T-9')?.conf, 'unknown');
});

test('coverage counts medium or better as mapped; a low guess never inflates it', () => {
  const r = linkTickets({ modules: [WEB, CORE], tickets: [
    { key: 'A-1', epic: 'E', files: ['apps/web/a.ts'] }, { key: 'A-2', epic: 'E', files: ['apps/web/b.ts'] },
    { key: 'A-3', epic: 'E' }, { key: 'A-4' }] });
  assert.equal(r.coverage.tickets, 4);
  assert.equal(r.coverage.mapped, 2);
  assert.equal(r.coverage.pct, 50);
  assert.equal(r.coverage.low, 1);
  assert.equal(r.coverage.unknown, 1);
  assert.deepEqual(r.byModule.get('mod:web'), ['A-1', 'A-2', 'A-3']);
});

test('ties go to the lexically smaller module; a path outside every module is unknown; hostile paths never match or throw', () => {
  const tie = one({ key: 'T-1', files: ['apps/web/a.ts', 'packages/core/b.ts'] });
  assert.deepEqual([tie?.module, tie?.spans], ['mod:core', 2]);
  assert.equal(one({ key: 'T-2', files: ['scripts/x.sh'] })?.module, '');
  const bad = one({ key: 'T-3', files: ['../apps/web/x', '/apps/web/x', 'apps/web/../x\n', 'a\u0000b'] });
  assert.deepEqual([bad?.module, bad?.conf], ['', 'unknown']);
});

test('the longest matching glob wins and the result does not depend on input order', () => {
  const deep = mod('mod:web-admin', ['apps/web/admin/**']);
  assert.equal(one({ key: 'T-1', files: ['apps/web/admin/a.ts'] }, [WEB, deep])?.module, 'mod:web-admin');
  const tickets = [{ key: 'B-2', files: ['apps/web/a.ts'] }, { key: 'A-1', files: ['packages/core/a.ts'] }, { key: 'C-3', epic: 'E' }];
  const a = linkTickets({ modules: [WEB, CORE], tickets });
  const b = linkTickets({ modules: [CORE, WEB], tickets: [...tickets].reverse() });
  assert.equal(JSON.stringify(a.links), JSON.stringify(b.links));
});
