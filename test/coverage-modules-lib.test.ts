// Branch coverage of the product-module libraries with asserted behaviour: the brief lines, the modules.jsonl row checks and merge, the per-module forecast edge cases,
// the portfolio list and summary order, the scope snapshots, the code-drift findings and the quiet io. Pure functions and temporary directories; no clock, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBrief, type BriefInput } from '../lib/brief.ts';
import { readModules, writeModules, mergeModules, fingerprint } from '../lib/modules/store.ts';
import { forecastByModule } from '../lib/module-forecast.ts';
import { readPortfolioConfig, summarize, type RawProject } from '../lib/portfolio.ts';
import { addedBySprint, growthSeries, readScope, snapshotRow, upsertScope, writeScope, scopeLine, burnUpLine } from '../lib/scope.ts';
import { codeDrift } from '../lib/code-drift.ts';
import { quietIo } from '../src/commands/shared.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-covmod-'));
const BASE: BriefInput = {
  id: 'mod:web', paths: ['apps/web'], ownerRows: [], progress: null, coveragePct: null, ticketOwners: [], next: [], trustPct: null, prs: [], decisions: [], documents: [],
  knowledge: { sources: 0, newest: null, stale: 0 } as never, staleDays: 30,
};

test('brief: an empty module says what is missing, one line per fact', () => {
  const b = buildBrief(BASE);
  assert.equal(b.lines[0], 'mod:web (apps/web), no tickets, coverage n/a');
  assert.deepEqual(b.lines.slice(1), ['owners: none known', 'open: nothing', 'trust: no done tickets yet', 'recent pull requests: none cached', 'decisions: none', 'documents: none', 'knowledge: no saved sources']);
});

test('brief: a module with work, owners, pull requests, decisions, documents and knowledge prints each of them', () => {
  const b = buildBrief({
    ...BASE, paths: [], ownerRows: [{ person: 'ana', via: 'CODEOWNERS' }], ticketOwners: [{ person: 'ben', pct: 60 }],
    progress: { pctPts: null, donePts: 2, pts: 8.25, pctCount: 50, done: 1, tickets: 2, open: 1, openPts: 6.25 }, coveragePct: 80,
    next: [{ key: 'T-1', sprint: 3 }, { key: 'T-2', sprint: null }], trustPct: 'none',
    prs: [{ number: 7, mergedAt: '2026-11-02T10:00:00Z' }, { number: 8, mergedAt: 'soon' }], decisions: [{ id: 'D-1', status: '' }],
    documents: [{ sys: 'confluence:acme', xid: 'P1', title: 'Design', fetched: '2026-11-03' }],
    knowledge: { sources: 2, newest: null, stale: 1 } as never,
  });
  assert.match(b.lines[0] as string, /^mod:web \(no paths\), n\/a pts \(2\/8\.3\), coverage 80%$/);
  assert.equal(b.lines[1], 'owners: ana (CODEOWNERS), ben (60% of tickets)');
  assert.equal(b.lines[2], 'open: 6.3 pts in 1 tickets; next: T-1 S3, T-2');
  assert.match(b.lines[3] as string, /^trust: no code evidence/);
  assert.equal(b.lines[4], 'recent pull requests: #7 merged 2026-11-02, #8 merged ?');
  assert.equal(b.lines[5], 'decisions: D-1 proposed');
  assert.match(b.lines[6] as string, /^documents: confluence P1 "Design" fetched 2026-11-03$/);
  assert.equal(b.lines[7], 'knowledge: 2 saved sources, newest ? (stale after 30 days; 1 stale)');
  const placed = buildBrief({ ...BASE, progress: { pctPts: 40, donePts: 4, pts: 10, pctCount: 40, done: 2, tickets: 5, open: 3, openPts: 6 }, trustPct: 75 });
  assert.equal(placed.lines[2], 'open: 6 pts in 3 tickets; next: none placed');
  assert.equal(placed.lines[3], 'trust: 75% of done tickets have merged code');
});

test('modules.jsonl: every malformed row is refused with its reason, a good row round-trips and a merge keeps the owner edits', () => {
  const dir = tmp();
  const good = { id: 'mod:web', name: 'Web', source: 'directory', conf: 'medium', paths: ['apps/web'], owners: ['ana'] };
  const refuse = (row: Record<string, unknown>, re: RegExp): void => {
    fs.writeFileSync(path.join(dir, 'modules.jsonl'), `${JSON.stringify(row)}\n`);
    assert.throws(() => readModules(dir), re);
  };
  refuse({ ...good, id: 'web' }, /not a module id/);
  refuse({ ...good, name: 5 }, /"name" is not a short text/);
  refuse({ ...good, paths: 'apps' }, /"paths" is not a list of paths/);
  refuse({ ...good, source: 'guess' }, /"source" is not a module source/);
  refuse({ ...good, conf: 'sure' }, /"conf" is not high, medium or low/);
  refuse({ ...good, owners: [1] }, /"owners" is not a list of person ids/);
  refuse({ ...good, tickets: 'T-1' }, /"tickets" is not a list of ids/);
  assert.deepEqual(readModules(path.join(dir, 'missing')), []);
  const rows = [{ ...good, derived: undefined }] as never[];
  writeModules(dir, rows);
  assert.equal(readModules(dir).length, 1);
  const derived = { ...good, name: 'Web app' } as never;
  const first = mergeModules([], [derived]);
  assert.equal(first[0]?.derived, fingerprint(derived));
  assert.deepEqual(mergeModules(first, [derived]), first, 'an unchanged derivation changes nothing');
  assert.equal(mergeModules(first, [])[0]?.stale, true, 'a module that is no longer derived is marked stale');
  const edited = [{ ...first[0], owners: ['zed'] }] as never[];
  const kept = mergeModules(edited, [derived]);
  assert.equal(kept[0]?.source, 'owner');
  assert.deepEqual(kept[0]?.owners, ['zed']);
});

test('forecast by module: no modules, one thin module, a module on project pace and a refused module', () => {
  const empty = forecastByModule({ remaining: new Map(), throughput: new Map(), projectPace: [], lastDone: null, seed: 1 });
  assert.deepEqual(empty.modules, []);
  const r = forecastByModule({
    remaining: new Map([['mod:a', 30], ['mod:b', 10], ['mod:c', 0]]),
    throughput: new Map([['mod:a', [5, 6, 7, 5, 6, 7, 5, 6]], ['mod:b', [2, 3]]]),
    projectPace: [8, 9, 10, 8, 9, 10], lastDone: 10, seed: 7,
  });
  const by = new Map(r.modules.map((m) => [m.module, m]));
  assert.equal(by.get('mod:a')?.basis, 'MODULE');
  assert.equal(by.get('mod:b')?.basis, 'PROJECT-PACE');
  assert.equal(by.get('mod:b')?.n, 2);
  assert.ok((by.get('mod:a')?.p50 ?? 0) > 0);
  assert.equal(r.project.bottleneck.startsWith('mod:'), true);
  const none = forecastByModule({ remaining: new Map([['mod:x', 12]]), throughput: new Map(), projectPace: [], lastDone: null, seed: 1 });
  assert.equal(none.modules[0]?.refused, true);
  assert.equal(none.project.p50, null);
  const again = forecastByModule({ remaining: new Map([['mod:a', 30]]), throughput: new Map([['mod:a', [5, 6, 7, 5, 6, Number.NaN, -1]]]), projectPace: [Number.NaN, 8], lastDone: 3, seed: 7, growth: [2, 0, 4] });
  assert.equal(again.modules[0]?.n, 5, 'a NaN or negative period is not history');
});

test('portfolio: the list file is checked, the summary puts the least done first and the unreadable last', () => {
  const dir = tmp(), f = path.join(dir, 'portfolio.json');
  assert.throws(() => readPortfolioConfig(f), /^Error: missing$/);
  fs.writeFileSync(f, 'not json');
  assert.throws(() => readPortfolioConfig(f), /not valid JSON/);
  fs.writeFileSync(f, '[]');
  assert.throws(() => readPortfolioConfig(f), /needs \{"projects"/);
  fs.writeFileSync(f, JSON.stringify({ projects: [{ alias: 'a', dir: '/x' }, { alias: 'b', dir: '/y' }, { alias: 'c', dir: '/z' }, { alias: 'd', dir: '/w' }] }));
  const entries = readPortfolioConfig(f);
  assert.equal(entries.length, 4);
  fs.writeFileSync(f, JSON.stringify({ projects: [null] }));
  assert.throws(() => readPortfolioConfig(f), Error);
  const raw = (pct: number | null, scope: RawProject['scope'] = []): RawProject => ({ tasks: 10, done: 3, pctPts: pct, pctCount: 30, openPts: 40, lastPlanSprint: 5, etaP50: 4, etaP85: 6, etaBasis: 'MODULE', scope, overCap: 0, drift: 0, staleDays: 1 });
  const rows = summarize(entries, [], (d) => { if (d === '/x') return raw(60); if (d === '/y') return raw(null); if (d === '/z') throw new Error('gone'); return raw(60, [{ at: '2026-11-01', totalPts: 50 }, { at: '2026-11-11', totalPts: 60 }]); });
  assert.deepEqual(rows.map((r) => r.alias), ['a', 'd', 'b', 'c'], 'least done first (a tie by alias, no figure after the figures), unreadable last');
  assert.equal(rows.at(-1)?.alias, 'c');
  assert.equal(rows.at(-1)?.risk, 'unreadable');
  assert.deepEqual(rows.find((r) => r.alias === 'd')?.scope, { days: 10, netPts: 10 });
  assert.deepEqual(rows.find((r) => r.alias === 'a')?.scope, { days: null, netPts: null });
  assert.deepEqual(summarize(entries, ['a'], () => raw(10)).map((r) => r.alias), ['a']);
});

test('scope: snapshots, replacement of a day, growth between sprint windows and the stored file', () => {
  const s1 = snapshotRow('2026-11-01', 'jira', [{ sp: 3, done: true }, { sp: 2, done: false }, { sp: null, done: false }]);
  assert.deepEqual([s1.done_pts, s1.open_pts, s1.total_pts, s1.unsized_n], [3, 2, 5, 1]);
  const s2 = { ...s1, at: '2026-11-08', total_pts: 9 }, s3 = { ...s1, at: '2026-11-15', total_pts: 7 };
  const rows = upsertScope(upsertScope(upsertScope([], s2), s1), s3);
  assert.deepEqual(rows.map((r) => r.at), ['2026-11-01', '2026-11-08', '2026-11-15']);
  assert.equal(upsertScope(rows, { ...s2, total_pts: 11 }).find((r) => r.at === '2026-11-08')?.total_pts, 11);
  const win = [{ n: 1, start: '2026-11-01', end: '2026-11-08' }, { n: 2, start: '2026-11-08', end: '2026-11-15' }, { n: 3, start: '2026-10-01', end: '2026-10-08' }, { n: 4, start: 'x', end: 'y' }];
  assert.deepEqual([...addedBySprint(rows, win)], [[1, 4], [2, -2]]);
  assert.deepEqual(growthSeries(rows, win), [4, 0], 'a net shrink counts as zero growth');
  assert.match(scopeLine([4, 0]), /scope/);
  assert.match(burnUpLine(rows), /burn-up/);
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'cache'));
  writeScope(dir, dir, rows);
  assert.deepEqual(readScope(dir).map((r) => r.at), ['2026-11-01', '2026-11-08', '2026-11-15']);
  fs.mkdirSync(path.join(dir, 'runs', 'scope', '2026-11'), { recursive: true }); fs.writeFileSync(path.join(dir, 'runs', 'scope', '2026-11', 'bbbbbbbb.jsonl'), `${JSON.stringify({ ...s1, at: 'yesterday' })}\n`);
  assert.throws(() => readScope(dir), /at must be YYYY-MM-DD/);
});

test('code drift: done without code, merged but open, a merge commit is no evidence', () => {
  const r = codeDrift({
    tickets: [{ key: 'a', xid: 'P-1', done: true, module: 'mod:web' }, { key: 'b', xid: 'P-2', done: true, module: '' }, { key: 'c', xid: 'P-3', done: false, module: 'mod:web' }, { key: 'd', xid: '', done: true, module: 'mod:web' }],
    commits: [{ subject: 'Merge branch x', keys: ['P-2'] }, { subject: 'fix P-1', keys: ['P-1'] }] as never,
    prs: [{ number: 5, title: 'P-3 work', merged: true, mergedAt: '2026-11-02', keys: ['P-3'] }, { number: 6, title: 'no key', merged: true, mergedAt: '2026-11-03', keys: [] }, { number: 7, title: 'open', merged: false, mergedAt: '', keys: ['P-9'] }],
    windowDays: 30, today: '2026-11-10',
  });
  const codes = r.findings.map((f) => `${f.code}:${f.key ?? f.pr}`).sort();
  assert.ok(codes.includes('DONE_NO_CODE:b') && codes.includes('DONE_NO_CODE:d') && codes.includes('MERGED_OPEN:c') && codes.includes('PR_NO_KEY:6'), codes.join(','));
  assert.ok(!codes.includes('DONE_NO_CODE:a'));
  const web = r.trust.find((t) => t.module === 'mod:web');
  assert.deepEqual([web?.done, web?.backed], [2, 1]);
  assert.equal(r.trust.at(-1)?.module, 'unmapped');
});

test('quietIo drops every kind of output and returns nothing', () => {
  const io = quietIo();
  assert.deepEqual([io.out('x'), io.err('x'), io.raw?.('x'), io.outBlock?.(['x']), io.data?.({}, { next: [] })], [undefined, undefined, undefined, undefined, undefined]);
});
