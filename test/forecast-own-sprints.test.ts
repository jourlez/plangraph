// SE-933, criterion 4: the finish forecast counts only finished sprints of the plan's own sprint numbering. A tracker whose sprints are numbered apart
// (`ST Sprint 1070` beside a plan that runs S7 to S13) gives no pace and no finish sprint: the card, `forecast`, `check --pace`, `record history` and the
// company roadmap say there is no forecast, and why. `record history --tracker-sprint ID` stays the owner's own choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apartNote, ownSprints } from '../lib/sprint-history.ts';
import { progressLine } from '../lib/card-progress.ts';
import type { CardProgress } from '../lib/card-progress.ts';
import { makeWorld } from './helpers/world.ts';
import { run } from './helpers/cli-fixture.ts';
import type { World, WorldTicket } from './helpers/world.ts';

const PAGE = 'docs/plangraph/company-roadmap.md';
const row = (xid: string, name: string, id: string, pts: number) => ({ sys: 'jira:t', xid, type: 'ticket', seen: '2026-12-01', fields: { status: 'Done', summary: xid, sprint_name: name, sprint: id, sprint_state: 'closed', story_points: pts }, links: [], fp: '0123456789abcdef' });
/** Two finished tickets per closed sprint of a board: `ST Sprint 1070` to `ST Sprint 1075` (300 points each), `SE Sprint 1` to `SE Sprint 6` (30 to 40 points each). */
const other = [1070, 1071, 1072, 1073, 1074, 1075].flatMap((n, i) => [row(`ST-${n}1`, `ST Sprint ${n}`, String(1500 + i), 300), row(`ST-${n}2`, `ST Sprint ${n}`, String(1500 + i), 300)]);
const own = [1, 2, 3, 4, 5, 6].flatMap((n) => [row(`SE-${n}1`, `SE Sprint ${n}`, String(1400 + n), 28 + 2 * n), row(`SE-${n}2`, `SE Sprint ${n}`, String(1400 + n), 28 + 2 * n)]);

/** A plan of seven open tasks of 40 points in sprints 7 to 13, with the tracker cache given. */
async function world(cache: object[]): Promise<World> {
  const w = await makeWorld({
    epics: ['sp:pay'], config: { docs: { areas: [{ name: 'Area One', projects: ['T'] }] } },
    tickets: [1, 2, 3, 4, 5, 6, 7].map((i) => ({ key: `sp:pay/${i}`, epic: 'sp:pay', sp: 40, sprint: 6 + i, tracker: { xid: `T-${i}`, status: 'To Do', story_points: 40 } })),
  });
  const file = path.join(w.dir, 'cache', 'jira.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + cache.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  return w;
}
const card = async (w: World): Promise<{ stored: CardProgress; line: string }> => {
  assert.equal((await w.run(['maintain', 'refresh', '--fast', '--quiet'])).code, 0);
  const stored = JSON.parse(fs.readFileSync(path.join(w.dir, 'cache', 'card-progress.json'), 'utf8')) as CardProgress;
  const out = (await run(w.root, ['maintain', 'card', '--if-present'], { PLANGRAPH_CARD: 'on' })).out;
  return { stored, line: out.join('\n').split('\n').find((l) => l.startsWith('progress:')) ?? '' };
};
const page = async (w: World): Promise<string> => { assert.equal((await w.run(['maintain', 'build'])).code, 0); const b = await w.run(['docs', 'build']); assert.equal(b.code, 0, b.err.join(' ')); return fs.readFileSync(path.join(w.root, PAGE), 'utf8'); };
const APART = /^6 finished sprints \(S1070 to S1075\) are numbered apart from this plan's sprints \(its schedule ends at S13\): not counted as its pace; `plangraph status --velocity` lists them, `plangraph record history --tracker-sprint ID` counts the ones you choose$/m;

test('ownSprints: a sprint counts up to the last sprint of the schedule, and after it only while the known sprints run on without a gap', () => {
  assert.deepEqual(ownSprints([1, 2, 6, 1070, 1071], [7, 13]), { own: new Set([1, 2, 6]), other: [1070, 1071], last: 13 });
  // a plan that is late: its schedule ends at S3, the team closed S4 and S5 after it
  assert.deepEqual(ownSprints([1, 2, 3, 4, 5], [1, 3]), { own: new Set([1, 2, 3, 4, 5]), other: [], last: 3 });
  // S5 is known as a sprint row (nothing was finished in it), so S6 still runs on from the schedule; S9 does not
  assert.deepEqual(ownSprints([4, 6, 9], [3], [5]), { own: new Set([4, 6]), other: [9], last: 3 });
  assert.deepEqual(ownSprints([4, 6], [3]), { own: new Set([4]), other: [6], last: 3 });
  // a plan with no placed sprint has no numbering to compare with: nothing is left out
  assert.deepEqual(ownSprints([1070, 1071], []), { own: new Set([1070, 1071]), other: [], last: null });
  assert.deepEqual(ownSprints([1070], [Number.NaN, 0, -2, 1.5]), { own: new Set([1070]), other: [], last: null });
  assert.deepEqual(ownSprints([], [7]), { own: new Set(), other: [], last: 7 });
  assert.equal(apartNote([1070], 13), 'S1070 is a finished sprint numbered apart from this plan\'s sprints (its schedule ends at S13): not counted as its pace; `plangraph status --velocity` lists them, `plangraph record history --tracker-sprint ID` counts the ones you choose');
  assert.match(apartNote([1070, 1071, 1075], 13), /^3 finished sprints \(S1070 to S1075\) are numbered apart/);
});

test('progressLine: without a finish it says no forecast and names the command', () => {
  const base: CardProgress = { fp: 'a1', at: '2026-12-01', pctPts: 12, pctCount: 12, finish: { p50: null, p85: null }, modules: 0, behind: null };
  assert.equal(progressLine(base, 'a1'), 'progress: 12% pts done, no forecast (needs 3 finished sprints of this plan: plangraph record history)');
  assert.equal(progressLine({ ...base, pace: { sprints: 2, ratio: null } }, 'a1'), 'progress: 12% pts done, no forecast (needs 3 finished sprints of this plan: plangraph record history), unreliable: prior only (from 2 sprints)');
});

test('a tracker numbered apart from the plan gives no pace: no finish sprint on the card, in forecast, in check --pace, in record history or on the roadmap', async () => {
  const w = await world(other);
  const c = await card(w);
  assert.deepEqual(c.stored.finish, { p50: null, p85: null });
  assert.equal(c.stored.pace, undefined);
  assert.equal(c.stored.finished, 0);
  assert.equal(c.line, 'progress: 0% pts done, no forecast (needs 3 finished sprints of this plan: plangraph record history)');
  const f = await w.run(['forecast']), ft = f.out.join('\n');
  assert.equal(f.code, 4);
  assert.match(ft, /^FORECAST \[REFUSED n=0\]/);
  assert.match(ft, APART);
  assert.doesNotMatch(ft, /can be derived|S1\d{3} \|/);
  const p = await w.run(['check', '--pace']), pt = p.out.join('\n');
  assert.equal(p.code, 0);
  assert.match(pt, /^no finished sprint is recorded/);
  assert.match(pt, APART);
  // record history writes none of them, on request or after a tracker refresh, and says why
  const h = await w.run(['record', 'history', '--write']), ht = h.out.join('\n');
  assert.equal(h.code, 1);
  assert.match(ht, /^no completed sprint to derive/m);
  assert.match(ht, APART);
  assert.doesNotMatch(ht, /^S1\d{3}:/m);
  assert.equal(fs.existsSync(path.join(w.dir, 'history.jsonl')), false);
  const text = await page(w);
  assert.match(text, /^Forecast finish: none \(insufficient history\)\. `plangraph forecast` says what is missing\.$/m);
  assert.match(text, /Forecast finish: no forecast\./);
  assert.doesNotMatch(text, /S1\d{3}/);
});

test('record history --tracker-sprint ID is the owner\'s choice: the chosen sprint is written, and forecast says the row is numbered apart', async () => {
  const w = await world(other);
  const h = await w.run(['record', 'history', '--tracker-sprint', '1500', '--tracker-sprint', '1501', '--write']), ht = h.out.join('\n');
  assert.equal(h.code, 0, ht);
  assert.match(ht, /^S1070: planned 600, done 600 \(tracker\)$/m);
  assert.match(ht, /^wrote 2 row\(s\) to history\.jsonl$/m);
  assert.doesNotMatch(ht, /numbered apart/);
  const ft = (await w.run(['forecast'])).out.join('\n');
  assert.match(ft, /^history\.jsonl holds 2 rows \(S1070 to S1071\) numbered apart from this plan's sprints \(its schedule ends at S13\): they are counted, because the file is yours; the sprint numbers of a forecast continue from them\. Delete those lines when they are not sprints of this plan$/m);
});

test('the sprints of the plan\'s own numbering are counted and the others are not: the finish is a sprint of the plan', async () => {
  const w = await world([...own, ...other]);
  const c = await card(w);
  assert.deepEqual(c.stored.pace, { sprints: 6, ratio: c.stored.pace?.ratio ?? null });
  assert.equal(c.stored.finished, 6);
  assert.ok(c.stored.finish.p50 !== null && c.stored.finish.p50 > 6 && c.stored.finish.p50 < 30, JSON.stringify(c.stored));
  assert.match(c.line, /^progress: 0% pts done, finish S\d{1,2}(-S\d{1,2})? \(from 6 sprints\)$/);
  const pt = (await w.run(['check', '--pace'])).out.join('\n');
  assert.match(pt, /over 6 finished sprints/);
  const h = await w.run(['record', 'history', '--write']), ht = h.out.join('\n');
  assert.equal(h.code, 0, ht);
  assert.match(ht, /^S1: planned 60, done 60 \(tracker\)$/m);
  assert.match(ht, /^S6: planned 80, done 80 \(tracker\)$/m);
  assert.match(ht, APART);
  assert.doesNotMatch(ht, /^S1\d{3}:/m);
  assert.deepEqual(fs.readFileSync(path.join(w.dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { sprint: number }).sprint), [1, 2, 3, 4, 5, 6]);
  const f = await w.run(['forecast']), ft = f.out.join('\n');
  assert.equal(f.code, 0, ft);
  assert.match(ft, /^FORECAST \[[A-Z-]+ n=6[,\]]/);
  assert.doesNotMatch(ft, /S1\d{3}|holds \d+ row|numbered apart/);
  const text = await page(w);
  assert.match(text, /^Forecast finish \[[A-Z-]+, 6 finished sprints, model-conditional, not a prediction\]: the whole plan P50 S\d{1,2}, P80 S\d{1,2}\./m);
  assert.doesNotMatch(text, /S1\d{3}/);
});

// ---- per module: the same rule for the pace of each product module (`forecast --by module`, the card's finish, the portfolio, the `progress` document)

const WEB = 'apps/web/a.ts', CORE = 'packages/core/b.ts';
/** A finished task of the plan, of 40 points, closed in `<board> Sprint n` of the tracker. */
const closedIn = (board: string, n: number, file: string): WorldTicket => ({ key: `sp:done/${n}`, sp: 40, sprint: 7, jira_status: 'Done', files: [file], tracker: { xid: `${board}-${n}`, status: 'Done', sprint_state: 'closed', sprint_name: `${board} Sprint ${n}`, sprint_id: String(2000 + n), story_points: 40 } });
const span = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);
/** Open work of both modules in S7 to S13 beside the finished tasks given, with modules.jsonl and the module links derived. */
async function moduleWorld(done: WorldTicket[], history: object[] = []): Promise<World> {
  const w = await makeWorld({
    commits: [{ subject: 'feat: base', files: [WEB, 'apps/web/package.json', CORE, 'packages/core/package.json'] }],
    tickets: [...done, ...span(7, 7).map((n) => ({ key: `sp:open/${n}`, sp: 40, sprint: n, files: [n % 2 ? WEB : CORE] }))],
  });
  if (history.length) fs.writeFileSync(path.join(w.dir, 'history.jsonl'), history.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  assert.ok(fs.existsSync(path.join(w.dir, 'modules.jsonl')));
  return w;
}

test('modules: with no finished sprint of its own the plan has no module forecast, however many sprints the other board closed', async () => {
  const w = await moduleWorld(span(1070, 8).map((n) => closedIn('ST', n, WEB)));
  const f = await w.run(['forecast', '--by', 'module']), ft = f.out.join('\n');
  assert.equal(f.code, 4, ft);
  assert.match(ft, /^mod:apps-web \[PROJECT-PACE n=0\] .*REFUSED/m);
  assert.match(ft, /^mod:packages-core \[PROJECT-PACE n=0\] .*REFUSED/m);
  assert.match(ft, /^project: REFUSED/m);
  assert.doesNotMatch(ft, /P50|S1\d{3}/);
  assert.deepEqual((await card(w)).stored.finish, { p50: null, p85: null });
});

test('modules: a module that holds only the other board\'s tickets runs at the project pace, and the finish is a sprint of the plan', async () => {
  const w = await moduleWorld([...span(1, 6).map((n) => closedIn('SE', n, CORE)), ...span(1070, 8).map((n) => closedIn('ST', n, WEB))]);
  const f = await w.run(['forecast', '--by', 'module']), ft = f.out.join('\n');
  assert.equal(f.code, 0, ft);
  assert.match(ft, /^mod:apps-web \[PROJECT-PACE n=0\]/m);
  assert.match(ft, /^mod:packages-core \[THIN n=6\]/m);
  assert.doesNotMatch(ft, /S1\d{3}/);
  const c = await card(w);
  assert.equal(c.stored.finished, 6);
  assert.ok(c.stored.finish.p50 !== null && c.stored.finish.p50 > 6 && c.stored.finish.p50 < 30, JSON.stringify(c.stored));
});

test('modules: a module with tickets of both boards counts its sprints of the plan only', async () => {
  const w = await moduleWorld([...span(1, 6).map((n) => closedIn('SE', n, WEB)), ...span(1070, 8).map((n) => closedIn('ST', n, WEB))]);
  const ft = (await w.run(['forecast', '--by', 'module'])).out.join('\n');
  assert.match(ft, /^mod:apps-web \[THIN n=6\]/m);
  assert.doesNotMatch(ft, /S1\d{3}/);
});

test('rows of the other numbering kept in history.jsonl are counted in the project pace, never stretch a module\'s own periods, and check --pace says they are there', async () => {
  const kept = [1070, 1071, 1072].map((sprint) => ({ sprint, planned: 40, done: 40, source: 'tracker' }));
  const w = await moduleWorld(span(1, 6).map((n) => closedIn('SE', n, WEB)), kept);
  const ft = (await w.run(['forecast', '--by', 'module'])).out.join('\n');
  assert.match(ft, /^mod:apps-web \[THIN n=6\]/m);
  const HELD = /^history\.jsonl holds 3 rows \(S1070 to S1072\) numbered apart from this plan's sprints \(its schedule ends at S13\): they are counted, because the file is yours;/m;
  const p = (await w.run(['check', '--pace'])).out.join('\n');
  assert.match(p, /^no open points are planned after the last finished sprint.*\(9 finished sprints\)$/m);
  assert.match(p, HELD);
  assert.match((await w.run(['forecast'])).out.join('\n'), HELD);
  // the cleanup docs/FORECAST.md names: delete those lines, then derive the plan's own sprints
  fs.writeFileSync(path.join(w.dir, 'history.jsonl'), '');
  assert.equal((await w.run(['record', 'history', '--write'])).code, 0);
  assert.deepEqual(fs.readFileSync(path.join(w.dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { sprint: number }).sprint), [1, 2, 3, 4, 5, 6]);
  assert.doesNotMatch((await w.run(['check', '--pace'])).out.join('\n'), /numbered apart/);
});

test('a documented limit: one open ticket the tracker places in a far sprint makes that sprint the schedule\'s last one, and the other board counts again', async () => {
  const w = await world(other), file = path.join(w.dir, 'cache', 'jira.jsonl');
  const moved = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { xid: string; fields: object }).map((r) => (r.xid === 'T-1' ? { ...r, fields: { ...r.fields, sprint_name: 'ST Sprint 1080', sprint: '2080', sprint_state: 'future' } } : r));
  fs.writeFileSync(file, `${moved.map((r) => JSON.stringify(r)).join('\n')}\n`);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const pace = async (): Promise<string> => (await w.run(['check', '--pace'])).out.join('\n');
  assert.match(await pace(), /^no finished sprint is recorded/);
  // the plan's own placement is kept unless the owner asks for the tracker's
  assert.equal((await w.run(['record', 'schedule', 'tracker', '--write'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await pace(), /^no finished sprint is recorded/);
  const r = await w.run(['record', 'schedule', 'tracker', '--overwrite-sprint', '--write']);
  assert.match(r.out.join('\n'), /^wrote 1 schedule row\(s\)/m);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const after = await pace();
  assert.match(after, /over 6 finished sprints: ratio/);
  assert.doesNotMatch(after, /numbered apart/);
});
