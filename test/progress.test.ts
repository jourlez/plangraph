// Task 5 of the modules/progress plan: percent done per product module (lib/progress.ts) and `status --modules`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { progressByModule, leafOf, behindModules } from '../lib/progress.ts';
import { buildModel } from '../lib/model.ts';
import { makeWorld } from './helpers/world.ts';
import type { ProgressTicket } from '../lib/progress.ts';
import type { Ticket } from '../lib/model.ts';

const row = (key: string, module: string, sp: number | null, done: boolean, extra: Partial<ProgressTicket> = {}): ProgressTicket => ({ key, module, sp, done, leaf: true, ...extra });

test('per module: percent by count and by points, unsized share, open points; the total adds the modules up', () => {
  const p = progressByModule([row('A', 'web', 3, true), row('B', 'web', 5, false), row('C', 'web', null, false), row('D', 'core', 2, true)]);
  const web = p.modules.find((m) => m.module === 'web');
  assert.deepEqual(web, { module: 'web', tickets: 3, done: 1, pctCount: 33.3, pts: 8, donePts: 3, pctPts: 37.5, unsized: 1, unsizedPct: 33.3, open: 2, openPts: 5 });
  assert.equal(p.modules.find((m) => m.module === 'core')?.pctPts, 100);
  assert.equal(p.total.tickets, 4);
  assert.deepEqual(p.modules.map((m) => m.module), ['web', 'core']); // open points, most first
  assert.equal(p.unmapped, null);
});

test('a module with no sized ticket has no percent by points (never 0%)', () => {
  const p = progressByModule([row('A', 'web', null, true), row('B', 'web', null, false)]);
  assert.equal(p.modules[0]?.pctPts, null);
  assert.equal(p.modules[0]?.pctCount, 50);
});

test('an epic or a tracker parent is never a leaf and its children count once', () => {
  const t = (key: string, epic = ''): Ticket => ({ key, summary: key, epic, sp: 1, jira_status: '', verdict: '', verdict_source: '', first_verdict: '' } as unknown as Ticket);
  const model = buildModel({ tickets: [t('sp:E'), t('sp:E/1', 'sp:E'), t('sp:E/2', 'sp:E'), t('T-9')], config: {} });
  const leaf = leafOf(model, new Set(['T-9']));
  assert.equal(leaf('sp:E'), false); assert.equal(leaf('sp:E/1'), true); assert.equal(leaf('T-9'), false);
  const p = progressByModule(['sp:E', 'sp:E/1', 'sp:E/2', 'T-9'].map((k) => row(k, 'web', 1, k === 'sp:E/1', { leaf: leaf(k) })));
  assert.equal(p.total.tickets, 2);
});

test('an unknown module goes to unmapped, not to the modules', () => {
  const p = progressByModule([row('A', 'web', 1, true), row('B', '', 2, false)]);
  assert.deepEqual(p.modules.map((m) => m.module), ['web']);
  assert.equal(p.unmapped?.tickets, 1);
  assert.equal(p.total.tickets, 2);
});

test('behindModules: done points more than 10 points of the module below the points scheduled before the current sprint', () => {
  const rows = [row('A', 'web', 5, false, { sprint: 1 }), row('B', 'web', 5, true, { sprint: 1 }), row('C', 'web', 10, false, { sprint: 3 }), row('D', 'core', 5, true, { sprint: 1 })];
  assert.deepEqual(behindModules(rows, 2), ['web']); // due 10, done 5, 5/20 = 25%
  assert.deepEqual(behindModules(rows, 1), []);
});

const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];
const tickets = [
  { key: 'sp:p/0', sp: 3, files: ['apps/web/a.ts'], tracker: { xid: 'T-1', status: 'Done' } },
  { key: 'sp:p/1', sp: 5, files: ['apps/web/a.ts'] },
  { key: 'sp:p/2', files: ['apps/web/a.ts'] },
  { key: 'sp:p/3', sp: 2, files: ['packages/core/b.ts'], tracker: { xid: 'T-2', status: 'Done' } },
];

test('status --modules: header, one line per module with both percents, tracker-only done, --json, limit', async () => {
  const w = await makeWorld({ commits, tickets });
  const none = await w.run(['status', '--modules']);
  assert.equal(none.code, 1);
  assert.match(none.out.join('\n'), /no modules: run plangraph ingest modules/);
  await w.run(['ingest', 'modules']);
  const r = await w.run(['status', '--modules']);
  assert.equal(r.code, 0, r.err.join(' '));
  const out = r.out.join('\n');
  assert.match(out.split('\n')[0] as string, /^modules: 2, \d+% mapped at any confidence \(\d+ of \d+ tickets\), unsized \d+%$/);
  assert.match(out, /mod:apps-web .*37\.5% pts \(3\/8\)/);
  assert.match(out, /33\.3% count \(1\/3\)/);
  assert.match(out, /mod:packages-core .*100% pts \(2\/2\)/);
  assert.match(out, /% pts/); assert.match(out, /% count/);
  const j = JSON.parse((await w.run(['status', '--modules', '--json'])).out.join('\n')) as { data: { modules: Array<{ pctPts: number }>; total: { tickets: number }; unmapped: unknown; coverage: { pct: number } } };
  assert.equal(typeof j.data.modules[0]?.pctPts, 'number');
  assert.equal(j.data.total.tickets, 4);
  const lim = await w.run(['status', '--modules', '--limit', '1']);
  assert.match(lim.out.join('\n'), /\.\.\. 1 more/);
});

test('status --modules refuses links older than modules.jsonl and options of another view', async () => {
  const w = await makeWorld({ commits, tickets });
  await w.run(['ingest', 'modules']);
  const links = path.join(w.dir, 'cache', 'module-links.jsonl');
  fs.utimesSync(links, new Date(1_000_000_000_000), new Date(1_000_000_000_000));
  const r = await w.run(['status', '--modules']);
  assert.equal(r.code, 1);
  assert.match(r.out.join('\n'), /run plangraph ingest modules/);
  assert.equal((await w.run(['status', '--modules', '--sprint', '2'])).code, 2);
});

test('status --modules never lets a module id forge a line', async () => {
  const w = await makeWorld({ commits, tickets, modulesJsonl: [{ id: 'mod:apps-web', name: 'Web\n## x', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: [] }] });
  await w.run(['ingest', 'modules']);
  const r = await w.run(['status', '--modules']);
  assert.ok(!r.out.join('\n').includes('## x'));
});
