// End to end, through the real command line, over the synthetic Jira project of 1500 tickets of test/e2e-real-project.test.ts (its header says how the
// worlds are built and what stands in for Jira): the forecast history.
//   world B  forecast history from fetched sprints as they grow (REFUSED, PRIOR-ONLY, PROVISIONAL)
//   world C  forecast history from `flow done` events
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { POINTS_FIELD, SPRINT_FIELD, expectedVelocity, generate, makeWorld, sprintNumber, sprintWindow, writePlan } from './helpers/real-project.ts';
import type { Issue, Model, PlanFacts, RunResult, World } from './helpers/real-project.ts';

const N = 1500;
/** the result, asserted to have the exit code (default 0), with the whole output in the message */
const must = (r: RunResult, code = 0): RunResult => { assert.equal(r.code, code, `exit ${r.code}, wanted ${code}\n${r.out}${r.err}`); return r; };
const fieldOf = (it: Issue, k: string): unknown => it.fields[k];
const statusOf = (it: Issue): string => (it.fields.status as { name: string }).name;

describe('world B: forecast history grows with the fetched sprints', () => {
  let W: World;
  const FULL = generate(N);
  before(async () => { W = await makeWorld(generate(N, { closed: 4 })); writePlan(W, FULL); });
  after(() => W?.cleanup());
  const step = (closed: number): Model => { const m = generate(N, { closed }); W.serve(m); must(W.cli(['ingest', 'fetch', '--sys', 'jira'])); must(W.cli(['maintain', 'build'])); return m; };
  const rows = (): Array<{ sprint: number; planned: number; done: number; source: string }> => fs.readFileSync(path.join(W.repo, '.plangraph', 'history.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  test('no history: REFUSED n=0, exit 4, ok:false in --json, and the way out is named', () => {
    step(0);
    const r = must(W.cli(['forecast']), 4);
    assert.match(r.out, /FORECAST \[REFUSED n=0\]/);
    assert.doesNotMatch(r.out, /can be derived/, 'no sprint is closed: nothing to derive');
    const j = must(W.cli(['forecast', '--json']), 4).json as { ok: boolean; exit: number };
    assert.equal(j.ok, false); assert.equal(j.exit, 4);
  });

  for (const [closed, state, code, prevN, prevState, prevCode] of [[4, 'LOW-CONFIDENCE', 0, 0, 'REFUSED', 4], [7, 'PRIOR-ONLY', 0, 4, 'LOW-CONFIDENCE', 0], [12, 'PROVISIONAL', 0, 7, 'PRIOR-ONLY', 0]] as const) {
    test(`${closed} closed sprints: record history --write derives them from the fetched sprints and the forecast is ${state}`, () => {
      const m = step(closed);
      const hint = must(W.cli(['forecast']), prevCode);
      assert.match(hint.out, new RegExp(`FORECAST \\[${prevState} n=${prevN}\\b`), 'before the write the forecast reads the rows it has and offers the rest');
      assert.match(hint.out, new RegExp(`${closed - prevN} completed sprint\\(s\\) can be derived: run plangraph record history --write`));
      must(W.cli(['record', 'history', '--write']));
      const want = expectedVelocity(m.issues), got = rows();
      assert.deepEqual(got.map((r) => r.sprint), [...want.keys()].sort((a, b) => a - b));
      for (const r of got) {
        assert.equal(r.done, want.get(r.sprint)?.pts, `S${r.sprint} done points`);
        const planned = m.issues.filter((i) => { const s = (i.fields[SPRINT_FIELD] as Array<{ id: number }> | null) ?? []; return s.length > 0 && sprintNumber(Math.max(...s.map((x) => x.id))) === r.sprint; }).reduce((a, i) => a + ((i.fields[POINTS_FIELD] as number | null) ?? 0), 0);
        assert.equal(r.planned, planned, `S${r.sprint} planned points`);
        assert.equal(r.source, 'tracker');
      }
      const f = must(W.cli(['forecast']), code);
      assert.match(f.out, new RegExp(`FORECAST \\[${state} n=${closed}\\b`), f.out);
      const j = must(W.cli(['forecast', '--json']), code).json as { ok: boolean; exit: number };
      assert.equal(j.ok, code === 0); assert.equal(j.exit, code);
      // a second write changes nothing
      const before = fs.readFileSync(path.join(W.repo, '.plangraph', 'history.jsonl'), 'utf8');
      assert.match(must(W.cli(['record', 'history', '--write'])).out, /nothing to write/);
      assert.equal(fs.readFileSync(path.join(W.repo, '.plangraph', 'history.jsonl'), 'utf8'), before);
    });
  }

  test('forecast --risk judges every ticket by the sprint range the plan uses: a limit never lies below a placed sprint', () => {
    const w = W; // end_sprint 12 in config.json, tickets placed up to sprint 14 (the plan of this world was written with 16, so narrow it)
    const cfg = w.readConfig(); w.writeConfig({ ...cfg, end_sprint: 12 });
    must(w.cli(['maintain', 'build']));
    const r = must(w.cli(['forecast', '--risk']));
    const limit = Number(/by the limit (\d+):/.exec(r.out)?.[1]);
    assert.ok(limit >= 14, r.out);
    assert.match(r.out, /placed after end_sprint 12 in config\.json: the limit follows the plan/);
  });
});

describe('world C: forecast history from flow done events', () => {
  let W: World, facts: PlanFacts;
  const FULL = generate(N);
  before(async () => { W = await makeWorld(FULL); facts = writePlan(W, FULL); must(W.cli(['maintain', 'build'])); });
  after(() => W?.cleanup());

  test('30 closed tasks in 6 sprints: n goes from 0 to 6, from the events and not from sprints nobody closed a task in', () => {
    const r0 = must(W.cli(['forecast']), 4);
    assert.match(r0.out, /FORECAST \[REFUSED n=0\]/);
    assert.doesNotMatch(r0.out, /can be derived/, 'sprints that ended with tasks scheduled and none closed are not history');
    const linked = new Set(FULL.issues.flatMap((i) => (i.fields.issuelinks as Array<{ outwardIssue: { key: string } }>).flatMap((l) => [i.key, l.outwardIssue.key])));
    const closedBy = new Map<number, number>(); let total = 0;
    for (let s = 1; s <= 6; s++) {
      const day = Date.parse(`${sprintWindow(s).start}T12:00:00Z`) / 1000 + 3 * 86400, env = { SOURCE_DATE_EPOCH: String(day) };
      const picks = FULL.issues.filter((i) => facts.sprintOf.get(i.key) === s && statusOf(i) !== 'Done' && !linked.has(i.key) && fieldOf(i, POINTS_FIELD) !== null).slice(0, 5);
      assert.equal(picks.length, 5);
      for (const p of picks) {
        const who = facts.ownerOf.get(p.key) as string;
        must(W.cli(['flow', 'claim', p.key, '--by', who], { env }));
        must(W.cli(['flow', 'done', p.key, '--evidence', 'test:suite', '--by', who], { env }));
        closedBy.set(s, (closedBy.get(s) ?? 0) + (fieldOf(p, POINTS_FIELD) as number)); total++;
      }
    }
    assert.equal(total, 30);
    must(W.cli(['maintain', 'build']));
    const hint = must(W.cli(['forecast']), 4);
    assert.match(hint.out, /FORECAST \[REFUSED n=0\]/);
    assert.match(hint.out, /6 completed sprint\(s\) can be derived/);
    const dry = must(W.cli(['record', 'history', '--from', 'flow']));
    assert.match(dry.out, /dry run: nothing written; add --write to write 6 row\(s\)/);
    must(W.cli(['record', 'history', '--from', 'flow', '--write']));
    const rows = fs.readFileSync(path.join(W.repo, '.plangraph', 'history.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { sprint: number; done: number; source: string });
    assert.deepEqual(rows.map((r) => [r.sprint, r.done, r.source]), [...closedBy].map(([s, d]) => [s, d, 'flow']));
    const f = must(W.cli(['forecast']));
    assert.match(f.out, /FORECAST \[PRIOR-ONLY n=6\b/, f.out);
    const j = must(W.cli(['forecast', '--json'])).json as { ok: boolean };
    assert.equal(j.ok, true);
  });
});
