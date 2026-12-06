// End to end, through the real command line (node src/entry.js in a subprocess), over a synthetic Jira project of 1500 tickets: the session an
// external tester ran against a real Jira-backed project of 1518 tickets, replayed on generated data (test/helpers/real-project.ts), with no private
// data and no network (the subprocess loads test/helpers/fake-jira-preload.ts, a Jira Cloud stand-in behind globalThis.fetch: the real client,
// allowlist, credentials, paging and fetcher all run). Each repository is a temporary git repository with a temporary account home.
//   world A  the session: fetch, velocity, pull and `ingest saved`, alias rename, identities, stale index, flow writes, counts
//   world B  forecast history from fetched sprints as they grow (REFUSED, PRIOR-ONLY, PROVISIONAL)
//   world C  forecast history from `flow done` events
//   world D  small edge cases that must not disturb the big ones
// The odd shapes of a real project are in the data: tickets with no sprint, in two sprints (listed in either order), with no story points,
// unassigned, assigned in two casings, and a key held under two aliases. The expected numbers are computed from the raw tracker issues in the
// test (expectedVelocity), never read back from the tool. The performance bound on the same project is test/e2e-real-project-timing.test.ts.
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ECO_JQL, BETA_JQL, PEOPLE, POINTS_FIELD, SPRINT_FIELD, connectAlias, expectedVelocity, generate, makeWorld, personId, sprintNumber, sprintWindow, touch, velocityLines, writePlan, addRows,
} from './helpers/real-project.ts';
import type { Issue, Model, PlanFacts, RunResult, World } from './helpers/real-project.ts';

const N = 1500;
const text = (r: RunResult): string => `${r.out}${r.err}`;
/** the result, asserted to have the exit code (default 0), with the whole output in the message */
const must = (r: RunResult, code = 0): RunResult => { assert.equal(r.code, code, `exit ${r.code}, wanted ${code}\n${text(r)}`); return r; };
const lines = (r: RunResult): string[] => r.out.split('\n');
const fieldOf = (it: Issue, k: string): unknown => it.fields[k];
const statusOf = (it: Issue): string => (it.fields.status as { name: string }).name;
const lastSprint = (it: Issue): { id: number; name: string; state: string } | null => { const s = (fieldOf(it, SPRINT_FIELD) as Array<{ id: number; name: string; state: string }> | null) ?? []; return s.length ? s.reduce((a, b) => (b.id > a.id ? b : a)) : null; };
const cacheFile = (w: World): string => path.join(w.repo, '.plangraph', 'cache', 'jira.jsonl');
interface Obs { sys: string; xid: string; fields: Record<string, string>; seen: string }
const cacheRows = (w: World): Obs[] => fs.readFileSync(cacheFile(w), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Obs);
/** sys|key -> what the cache says about the ticket, without the day it was seen */
const cacheState = (w: World): Map<string, string> => new Map(cacheRows(w).map((o) => [`${o.sys}|${o.xid}`, JSON.stringify(o.fields)]));
const velocityOut = (w: World): string[] => lines(must(w.cli(['status', '--velocity']))).filter((l) => /^S\d+: /.test(l));
/** every file of the plan store a writing command may change, by path and content (the index and the fetch cache are not plan state) */
function planFiles(w: World): Map<string, string> {
  const root = path.join(w.repo, '.plangraph'), out = new Map<string, string>();
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'cache') walk(p); } else if (!/\.sqlite/.test(e.name)) out.set(path.relative(root, p), fs.readFileSync(p, 'utf8')); } };
  walk(root);
  return out;
}
const keysWhere = (issues: readonly Issue[], pred: (it: Issue, i: number) => boolean): string[] => issues.filter(pred).map((i) => i.key);

describe('world A: the tester session on a 1500 ticket project', () => {
  let model: Model, A: World, issues: Issue[], plan: PlanFacts;
  const touched = new Set<string>(); // keys changed in Jira after the plan was written: the only keys that may drift
  const change = (keys: string[], patch: Parameters<typeof touch>[2], at: string): void => { for (const k of keys) touched.add(k); issues = touch(issues, keys, patch, at); };
  before(async () => { model = generate(N); issues = model.issues; A = await makeWorld(model); });
  after(() => A?.cleanup());

  test('the generated project has the odd shapes of a real one, so every assertion below sees them', () => {
    assert.equal(issues.length, N);
    const o = model.odd;
    for (const [what, keys] of Object.entries(o)) assert.ok(keys.length >= 20, `${what}: ${keys.length}`);
    assert.ok(o.twoSprints.some((k) => { const s = fieldOf(issues.find((i) => i.key === k) as Issue, SPRINT_FIELD) as Array<{ id: number }>; return (s[0] as { id: number }).id > (s[1] as { id: number }).id; }), 'a ticket lists its newer sprint first');
    assert.ok(issues.some((i) => /accénted/.test(i.fields.summary as string)), 'text with quotes and accents');
  });

  test('setup connect took the query with its quotes byte for byte, and the repository holds only the alias name', () => {
    const reg = JSON.parse(fs.readFileSync(path.join(A.env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json'), 'utf8')) as { aliases: Record<string, { jql: string; repos: string[] }> };
    assert.equal(reg.aliases.alpha?.jql, ECO_JQL);
    assert.equal(reg.aliases.alpha?.repos.length, 1);
    assert.deepEqual(A.readConfig().jira, { tenant: 'alpha' });
    assert.equal(fs.statSync(path.join(A.env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json')).mode & 0o777, 0o600);
  });

  test('a) ingest fetch fills the cache and status --velocity prints the known per-sprint numbers', () => {
    const r = must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
    assert.match(r.out, new RegExp(`jira:alpha: ${N} fetched`));
    assert.equal(A.cacheRows(), N);
    assert.ok(A.requests().some((q) => q.jql?.startsWith(ECO_JQL)), 'the query of the alias, quotes included, reached Jira');
    const want = expectedVelocity(issues);
    assert.equal(want.size, 12);
    assert.deepEqual(velocityOut(A), velocityLines(want));
    const j = must(A.cli(['status', '--velocity', '--json'])).json as { data: { sprints: Array<{ sprint: number; done: number; points: number; withoutPoints: number }> } };
    assert.deepEqual(j.data.sprints.map((s) => [s.sprint, s.done, s.points, s.withoutPoints]), [...want].sort(([a], [b]) => a - b).map(([n, v]) => [n, v.done, v.pts, v.unsized]));
  });

  test('the odd tickets are in the cache as the tracker holds them: last sprint by id, no sprint, no points, assignee as written', () => {
    const rows = new Map(cacheRows(A).map((o) => [o.xid, o.fields]));
    assert.equal(rows.size, N);
    for (const it of issues) {
      const f = rows.get(it.key) as Record<string, string>, last = lastSprint(it), pts = fieldOf(it, POINTS_FIELD) as number | null, who = it.fields.assignee as { displayName: string } | null;
      assert.equal(f.sprint_name ?? '', last?.name ?? '', `${it.key} sprint`);
      assert.equal(f.sprint_state ?? '', last?.state ?? '', `${it.key} sprint state`);
      assert.equal(f.story_points ?? '', pts === null ? '' : String(pts), `${it.key} points`);
      assert.equal(f.assignee ?? '', who?.displayName ?? '', `${it.key} assignee`);
      assert.equal(f.status, statusOf(it), `${it.key} status`);
    }
  });

  test('fetching again changes nothing; a change made in Jira (status, points, a move to another sprint) arrives at the next fetch without doubling', () => {
    const before = cacheState(A);
    must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
    assert.equal(A.cacheRows(), N);
    assert.deepEqual(cacheState(A), before);
    const reopened = keysWhere(issues, (it, i) => statusOf(it) === 'Done' && lastSprint(it)?.state === 'closed' && i % 40 === 0);
    const moved = keysWhere(issues, (it, i) => lastSprint(it)?.state === 'closed' && statusOf(it) === 'Done' && i % 53 === 1);
    const resized = keysWhere(issues, (it, i) => fieldOf(it, POINTS_FIELD) !== null && i % 61 === 2);
    assert.ok(reopened.length >= 20 && moved.length >= 15 && resized.length >= 15, `${reopened.length} ${moved.length} ${resized.length}`);
    change(reopened, () => ({ status: { name: 'In Progress' }, resolutiondate: null }), '2026-09-01T10:00:00.000+0000');
    change(moved, () => ({ [SPRINT_FIELD]: [{ id: 112, name: 'PRJ Sprint 12', state: 'closed', boardId: 7 }] }), '2026-09-02T10:00:00.000+0000');
    change(resized, (f) => ({ [POINTS_FIELD]: (f[POINTS_FIELD] as number) + 1 }), '2026-09-03T10:00:00.000+0000');
    A.serve({ ...model, issues });
    must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
    assert.equal(A.cacheRows(), N, 'the cache is keyed by ticket, the rows are replaced, not added');
    assert.deepEqual(velocityOut(A), velocityLines(expectedVelocity(issues)));
  });

  test('a) pull, then the exact `ingest saved` command pull prints: velocity identical, cache rows unchanged, nothing doubled', () => {
    const want = velocityOut(A), before = cacheState(A), snap = path.join(A.repo, 'snap.jsonl');
    const pull = must(A.cli(['ingest', 'jira', 'pull', '--out', snap]));
    assert.match(pull.out, new RegExp(`pulled ${N} issues`));
    const printed = /plangraph (ingest saved --sys jira \S+ --tenant \S+) merges/.exec(pull.out);
    assert.ok(printed, pull.out);
    const saved = must(A.cli(String(printed?.[1]).split(' ')));
    assert.match(saved.out, /changed 0, dropped 0\); cache now 1500/);
    assert.equal(A.cacheRows(), N);
    assert.deepEqual(velocityOut(A), want, 'sprints and story points the snapshot does not hold stay as ingest fetch stored them');
    assert.deepEqual(cacheState(A), before);
    // the command as the tester typed it (no --tenant): the tenant is the one config.json names, so it files under the same label
    const bare = must(A.cli(['ingest', 'saved', '--sys', 'jira', snap]));
    assert.match(bare.out, /cache now 1500/);
    assert.equal(A.cacheRows(), N);
    assert.deepEqual(velocityOut(A), want);
    assert.deepEqual(cacheState(A), before);
  });

  test('a) a status that changed in Jira since the fetch comes in through the snapshot; the sprint and points of the same rows are kept', () => {
    const before = cacheState(A), rows = new Map(cacheRows(A).map((o) => [o.xid, o.fields]));
    const flip = keysWhere(issues, (it, i) => statusOf(it) === 'Done' && lastSprint(it)?.state === 'closed' && i % 31 === 3);
    assert.ok(flip.length >= 30, `${flip.length}`);
    change(flip, () => ({ status: { name: 'To Do' }, resolutiondate: null }), '2026-09-10T10:00:00.000+0000');
    A.serve({ ...model, issues });
    const snap = path.join(A.repo, 'snap2.jsonl'), pull = must(A.cli(['ingest', 'jira', 'pull', '--out', snap]));
    const saved = must(A.cli(String(/plangraph (ingest saved --sys jira \S+ --tenant \S+) merges/.exec(pull.out)?.[1]).split(' ')));
    assert.match(saved.out, new RegExp(`changed ${flip.length}, dropped 0\\); cache now ${N}`));
    assert.equal(A.cacheRows(), N);
    const after = cacheState(A);
    for (const [k, v] of before) {
      const key = k.split('|')[1] as string, now = JSON.parse(after.get(k) as string) as Record<string, string>, was = JSON.parse(v) as Record<string, string>;
      if (flip.includes(key)) { assert.equal(now.status, 'To Do', key); assert.deepEqual({ ...now, status: was.status, updated: was.updated, resolved: was.resolved }, { ...was, resolved: was.resolved }, `${key}: only the snapshot's fields changed`); } else assert.equal(v, after.get(k), key);
      assert.equal(now.sprint_name, was.sprint_name, `${key} sprint kept`);
      assert.equal(now.story_points, was.story_points, `${key} points kept`);
    }
    assert.deepEqual(velocityOut(A), velocityLines(expectedVelocity(issues)));
    assert.equal(rows.size, N);
  });

  test('a snapshot file named .json holds JSONL, and `ingest jira import` reads it', () => {
    const snap = path.join(A.repo, 'x.json');
    must(A.cli(['ingest', 'jira', 'pull', '--out', snap]));
    const r = must(A.cli(['ingest', 'jira', 'import', snap, '--out', path.join(A.repo, 'merged.jsonl')]));
    assert.match(r.out, new RegExp(`imported ${N} issue`));
  });

  test('a tenant label that is not the fetch label is refused, and says it would double the cache when --allow-duplicate asks for it', async (t) => {
    const w = await makeWorld(generate(60));
    t.after(() => w.cleanup());
    must(w.cli(['ingest', 'fetch', '--sys', 'jira']));
    const snap = path.join(w.repo, 's.jsonl');
    must(w.cli(['ingest', 'jira', 'pull', '--out', snap]));
    const refused = must(w.cli(['ingest', 'saved', '--sys', 'jira', snap, '--tenant', 'other']), 4);
    void refused; // 2.7.7: a tenant of another site is refused, not filed twice
    const r = must(w.cli(['ingest', 'saved', '--sys', 'jira', snap, '--tenant', 'other', '--allow-duplicate']));
    assert.match(r.out, /60 of 60 issue\(s\) are already in the cache under jira:alpha; this import filed them under jira:other \(--tenant\), so the cache now holds them twice/);
    assert.match(r.out, /plangraph ingest saved --sys jira FILE --tenant alpha/);
  });

  describe('b) the alias is renamed', () => {
    before(() => { // the plan of the project as first fetched; the changes made in Jira since are drift
      plan = writePlan(A, model);
      must(A.cli(['maintain', 'build']));
    });

    test('before any mapping every assigned ticket is UNMAPPED_ASSIGNEE, once, and unassigned tickets are not; the text caps the list and -v lifts the cap', () => {
      const assigned = issues.filter((i) => i.fields.assignee !== null).length;
      const r = must(A.cli(['check', '--drift', '--json']), 1), d = (r.json as { data: { counts: Record<string, number>; findings: Array<{ code: string; key: string }> } }).data;
      assert.equal(d.counts.UNMAPPED_ASSIGNEE, assigned);
      const un = d.findings.filter((f) => f.code === 'UNMAPPED_ASSIGNEE');
      assert.equal(un.length, assigned);
      assert.equal(new Set(un.map((f) => f.key)).size, assigned, 'one finding per ticket');
      const unassigned = new Set(model.odd.unassigned);
      assert.ok(!un.some((f) => unassigned.has(f.key)), 'a ticket with no assignee has nothing to map');
      const text1 = lines(must(A.cli(['check', '--drift']), 1)), total = d.findings.length;
      assert.match(text1[0] as string, new RegExp(`^${total} drift finding\\(s\\): .*UNMAPPED_ASSIGNEE ${assigned}.*; listing 40, -v lifts the cap, --json lists all$`), 'the first line, which the 40 line cap cannot hide, counts every finding');
      const v = lines(must(A.cli(['check', '--drift', '-v']), 1));
      assert.equal(v.filter((l) => /^[A-Z_]+ /.test(l)).length, 500, '-v lists up to 500 and the first line says so');
      assert.match(v[0] as string, /; listing 500, the most -v lists, --json lists all$/);
    });

    test('record link person maps every person the plan schedules, with the casing the tracker uses, and rejects one nobody knows', () => {
      for (const p of PEOPLE) {
        const r = must(A.cli(['record', 'link', 'person', `jira:alpha:${p}`, personId(p)]));
        assert.match(r.out, new RegExp(`mapped jira:alpha:${p} to ${personId(p)}`));
      }
      const bad = must(A.cli(['record', 'link', 'person', 'jira:alpha:Nobody Here', 'nobody']), 2);
      assert.match(text(bad), /unknown person nobody/);
      const ids = must(A.cli(['status', '--identities']));
      assert.match(ids.out, /^8 mapped$/m);
      must(A.cli(['maintain', 'build']));
      const drift = (A.cli(['check', '--drift', '--json']).json as { data: { counts: Record<string, number>; findings: Array<{ code: string; key: string }> } }).data;
      assert.equal(drift.counts.UNMAPPED_ASSIGNEE, undefined, 'the upper-case copies of a name resolve through the same mapping');
      assert.ok(drift.findings.every((f) => touched.has(f.key)), 'what is left is drift of tickets changed in Jira since the plan, nothing else');
    });

    test('the second alias is approved for the same repository and config.json names it; connect says which is in force and which is not', async () => {
      const c = await connectAlias(A, 'beta', 'alpha.atlassian.net', BETA_JQL);
      assert.equal(c.code, 0, c.text);
      assert.match(c.text, /jira source: alias beta \(named by jira\.tenant in config\.json, approved for this repository; its site and query are in force\); other aliases approved for this repository are not used: alpha \(config\.json jira\.tenant names beta\)/);
      assert.deepEqual(A.readConfig().jira, { tenant: 'beta' });
      const reg = JSON.parse(fs.readFileSync(path.join(A.env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json'), 'utf8')) as { aliases: Record<string, { jql: string; repos: string[] }> };
      assert.equal(reg.aliases.beta?.jql, BETA_JQL);
      assert.deepEqual(reg.aliases.beta?.repos, reg.aliases.alpha?.repos, 'both approved for this checkout');
    });

    test('a legacy "projects" entry of the registry does not override the alias: pull asks Jira with the alias query and says the entry is not read', () => {
      const file = path.join(A.env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json'), reg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(file, `${JSON.stringify({ ...reg, projects: { [A.repo]: { jql: 'project = LEGACY', base_url: 'https://legacy.atlassian.net' } } }, null, 2)}\n`, { mode: 0o600 });
      fs.writeFileSync(A.logFile, '');
      const r = must(A.cli(['ingest', 'jira', 'pull', '--out', path.join(A.repo, 'legacy.jsonl')]));
      assert.match(r.out, /jira source: alias beta .*other aliases approved for this repository are not used: alpha/);
      assert.match(r.out, /jira registry: the "projects" entry for this checkout in .*jira-sites\.json is no longer read .*--alias beta, then delete the entry/);
      const sent = A.requests().filter((q) => q.jql !== null).map((q) => q.jql as string);
      assert.ok(sent.length > 0 && sent.every((q) => q.startsWith(BETA_JQL)), sent.join(' | '));
      assert.ok(!sent.some((q) => q.includes('LEGACY')));
      fs.writeFileSync(file, `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
    });

    test('a key held under two aliases: both are in the cache, velocity counts each ticket once, and the mapping made under alpha still holds for beta', () => {
      must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
      const sys = new Map<string, number>();
      for (const o of cacheRows(A)) sys.set(o.sys, (sys.get(o.sys) ?? 0) + 1);
      assert.deepEqual([...sys].sort(), [['jira:alpha', N], ['jira:beta', N]]);
      assert.deepEqual(velocityOut(A), velocityLines(expectedVelocity(issues)), 'every key is in the cache twice and counts once');
      must(A.cli(['maintain', 'build']));
      const drift = A.cli(['check', '--drift']);
      assert.doesNotMatch(drift.out, /UNMAPPED_ASSIGNEE/);
      const cov = (A.cli(['check', '--drift', '--json']).json as { data: { coverage: Array<{ sys: string; fetched: number; linked: number }> } }).data.coverage;
      assert.deepEqual(cov.map((c) => [c.sys, c.fetched, c.linked]).sort(), [['jira:alpha', N, N], ['jira:beta', N, N]]);
    });

    test('record link person accepts a person the schedule names without a people row, under the new alias too', () => {
      const r = must(A.cli(['record', 'link', 'person', 'jira:beta:Felix Rossi', 'felix']));
      assert.match(r.out, /mapped jira:beta:Felix Rossi to felix/);
    });

    test('check --drift still finds real drift: the keys whose Jira status differs from the plan, each named once per alias that saw it', () => {
      const keys = keysWhere(issues, (it, i) => statusOf(it) === 'Done' && i % 211 === 5), seen = new Set(keys);
      change(keys, () => ({ status: { name: 'In Progress' } }), '2026-10-01T10:00:00.000+0000');
      A.serve({ ...model, issues });
      must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
      must(A.cli(['maintain', 'build']));
      const r = must(A.cli(['check', '--drift', '--json']), 1);
      const found = (r.json as { data: { findings: Array<{ code: string; key: string }> } }).data.findings;
      for (const k of keys) assert.ok(found.some((f) => f.code === 'DRIFT_OPEN' && f.key === k), `${k} is drift`);
      assert.ok(found.every((f) => touched.has(f.key)), 'no drift is reported for a ticket nobody changed');
      assert.ok(seen.size > 0 && plan.sprintOf.size === N);
    });
  });

  describe('d) writes, repeats, a stale index, a closed pipe, help', () => {
    let free: string[]; // tickets nobody depends on, not yet done: tasks to claim
    before(() => {
      must(A.cli(['maintain', 'build']));
      const linked = new Set(issues.flatMap((i) => (i.fields.issuelinks as Array<{ outwardIssue: { key: string } }>).flatMap((l) => [i.key, l.outwardIssue.key])));
      free = keysWhere(issues, (it) => statusOf(it) !== 'Done' && !linked.has(it.key));
      assert.ok(free.length > 30);
    });

    test('after a write that changes the tracker cache the index is stale: every command that reads it refuses with exit 4 and the rebuild command, and prints no result', () => {
      change([free[2] as string, free[3] as string], () => ({ status: { name: 'In Progress' } }), '2026-10-05T10:00:00.000+0000');
      A.serve({ ...model, issues });
      must(A.cli(['ingest', 'fetch', '--sys', 'jira']));
      const k = free[0] as string;
      for (const argv of [['status'], ['status', '--ready'], ['status', '--sprint', '3'], ['ticket', k], ['graph', k], ['flow', 'next'], ['flow', 'status'], ['flow', 'brief', k], ['forecast'], ['forecast', '--risk'], ['check', '--drift'], ['record', 'history'], ['flow', 'claim', k, '--by', 'x']]) {
        const r = A.cli(argv);
        assert.equal(r.code, 4, `${argv.join(' ')}: ${text(r)}`);
        assert.equal(r.out, '', `${argv.join(' ')} printed a result from a stale index`);
        assert.match(r.err, /the index is stale/);
        assert.match(r.err, /try: plangraph maintain build/);
      }
      const json = A.cli(['status', '--json']);
      assert.equal(json.code, 4); assert.equal((json.json as { ok: boolean; exit: number }).ok, false);
      assert.equal(must(A.cli(['status', '--velocity'])).code, 0, 'a command that reads the cache and not the index still answers');
      must(A.cli(['maintain', 'build']));
      must(A.cli(['status']));
    });

    test('flow: claim, progress, done; done again is a no-op that writes nothing; reopening a done task needs --force', () => {
      const k = free[0] as string, by = ['--by', 'felix'];
      must(A.cli(['flow', 'claim', k, ...by]));
      must(A.cli(['flow', 'progress', k, '--to', 'in_progress', ...by]));
      const first = must(A.cli(['flow', 'done', k, '--evidence', 'test:suite', ...by]));
      assert.match(first.out, /in_progress -> done by felix/);
      const files = planFiles(A);
      const again = must(A.cli(['flow', 'done', k, '--evidence', 'test:suite', ...by]));
      assert.match(again.out, /already done \(nothing written/);
      assert.deepEqual(planFiles(A), files, 'a repeated done writes no event');
      const reopen = must(A.cli(['flow', 'progress', k, '--to', 'in_progress', ...by]), 2);
      assert.match(reopen.err, /REOPEN .*already done/);
      assert.match(reopen.err, /--force/);
      assert.doesNotMatch(reopen.err, /BAD_TRANSITION/);
      assert.deepEqual(planFiles(A), files, 'a refused reopen writes nothing');
      must(A.cli(['flow', 'progress', k, '--to', 'in_progress', '--force', ...by]));
      assert.notDeepEqual(planFiles(A), files);
    });

    test('flow writes do not make the index stale (flow state is read from the events), and the flow views say the task moved', () => {
      const k = free[1] as string;
      must(A.cli(['flow', 'claim', k, '--by', 'giulia']));
      must(A.cli(['flow', 'done', k, '--evidence', 'test:suite', '--by', 'giulia']));
      const t = must(A.cli(['ticket', k]));
      assert.match(t.out, /done \(flow\)/);
      assert.ok(!lines(must(A.cli(['flow', 'next', '--limit', '200']))).some((l) => l.startsWith(`${k} `)), 'a done task is not offered');
    });

    test('record open-item --close twice is clean, and an unknown item is a plain refusal that names no internal function', () => {
      addRows(A, 'openitem', Array.from({ length: 8 }, (_, i) => ({ key: `ACU-${i + 1}`, kind: 'register', owner: 'felix', due_sprint: null, status: 'open', text: `acceptance criterion ${i + 1}`, source: 'manual' })));
      must(A.cli(['maintain', 'build']));
      const first = must(A.cli(['record', 'open-item', '--close', 'ACU-1', 'register']));
      assert.match(first.out, /written \(7 open\)/);
      const again = must(A.cli(['record', 'open-item', '--close', 'ACU-1', 'register']));
      assert.match(again.out, /ACU-1\|register is already closed \(nothing written\)/);
      const none = must(A.cli(['record', 'open-item', '--close', 'ACU-99', 'register']), 2);
      assert.match(none.err, /no open item ACU-99\|register to close/);
      for (const r of [first, again, none]) assert.doesNotMatch(text(r), /closeItem|reconcile|at .*\.ts/);
      must(A.cli(['record', 'open-item', '--reopen', 'ACU-1', 'register']));
      assert.match(must(A.cli(['record', 'open-item', '--reopen', 'ACU-1', 'register'])).out, /already open \(nothing written\)/);
    });

    test('a reader that closes the pipe at once is no error: no stack trace, and the exit code is the command\'s own', () => {
      must(A.cli(['maintain', 'build']));
      for (const [argv, code] of [[['flow', 'status'], 0], [['status', '--ready', '--limit', '200', '-v'], 0], [['check'], 1], [['forecast'], 4], [['record', 'open-item'], 0], [['status', '--velocity'], 0]] as const) {
        const r = A.piped([...argv]);
        assert.equal(r.stderr, '', `${argv.join(' ')}: ${r.stderr}`);
        assert.equal(r.code, code, argv.join(' '));
      }
    });

    test('--help of a subcommand prints the help of that subcommand, not its parent', () => {
      for (const [argv, head] of [[['flow', 'status'], 'flow status:'], [['flow', 'claim'], 'flow claim:'], [['flow', 'done'], 'flow done:'], [['ingest', 'jira', 'pull'], 'ingest jira pull:'], [['ingest', 'fetch'], 'ingest fetch:'], [['record', 'history'], 'record history:'], [['record', 'link', 'person'], 'record link person:'], [['setup', 'connect'], 'setup connect:']] as const) {
        const r = must(A.cli([...argv, '--help']));
        assert.ok(r.out.startsWith(head), `${argv.join(' ')}: ${r.out.split('\n')[0]}`);
        assert.match(r.out, new RegExp(`usage: plangraph ${argv.join(' ')}`));
      }
      assert.doesNotMatch(must(A.cli(['flow', 'status', '--help'])).out, /next \[--by/, 'not the text of `flow`');
    });

    test('explain ready names where ready went instead of refusing', () => {
      const r = must(A.cli(['explain', 'ready']));
      assert.match(r.out, /^renamed: ready is part of ticket: plangraph ticket KEY \(many tickets: plangraph status --ready\)/);
    });

    test('a Jira 404 is a data error (exit 2) that names the issue, not "environment missing"', () => {
      const r = must(A.cli(['ingest', 'jira', 'text', 'NOPE-1', '--out', path.join(A.base, 'text')]), 2);
      assert.match(r.err, /issue NOPE-1 not found: Jira answered 404/);
    });

    test('check says what it counts: -v lists every strict-rule violation the summary counts, and a refused option is not in the options list', () => {
      const s = must(A.cli(['check']), 1), n = Number(/strict-rule violations (\d+)/.exec(s.out)?.[1]);
      assert.ok(n > 0);
      const v = must(A.cli(['check', '-v']), 1);
      assert.equal(lines(v).filter((l) => l.startsWith('STRICT_RULE ')).length, n);
      for (const flag of ['--list', '--strict']) {
        const r = must(A.cli(['check', flag]), 2);
        assert.match(r.err, new RegExp(`check does not take ${flag} here; it goes with --`), r.err);
      }
    });

    test('status --ready -v lifts the 20 line cap by itself, and the cap line says so', () => {
      const capped = lines(must(A.cli(['status', '--ready']))).filter(Boolean), all = lines(must(A.cli(['status', '--ready', '-v']))).filter(Boolean);
      assert.ok(all.length > capped.length, `${all.length} vs ${capped.length}`);
      const limited = lines(must(A.cli(['status', '--ready', '--limit', '200']))).filter(Boolean);
      assert.ok(limited.length <= 201 && all.length >= limited.length, `${all.length} vs ${limited.length}`);
      assert.deepEqual(all.slice(0, limited.length - 1), limited.slice(0, limited.length - 1), 'the same list, longer');
    });
  });

  describe('e) the same number everywhere', () => {
    test('orphan requirements: status and flow status print the same line, and the number is the requirements no ticket satisfies', () => {
      const status = must(A.cli(['status'])), flow = must(A.cli(['flow', 'status']));
      const sLine = lines(status).find((l) => l.startsWith('requirements: ')), fLine = lines(flow).find((l) => l.startsWith('requirements: '));
      assert.ok(sLine, status.out);
      assert.equal(fLine, sLine);
      assert.match(sLine as string, new RegExp(`^requirements: ${plan.requirements} \\(accepted ${plan.requirements}\\); orphan ${plan.requirements - plan.satisfied}\\b`));
      const matrix = (must(A.cli(['flow', 'status', '--json'])).json as { data: { requirements: Array<{ tasks: unknown[] }> } }).data.requirements;
      assert.equal(matrix.filter((r) => r.tasks.length === 0).length, plan.requirements - plan.satisfied, 'the matrix has as many orphan rows as the summary counts');
      const js = must(A.cli(['status', '--json'])).json as { data: Record<string, unknown> };
      assert.match(JSON.stringify(js.data), new RegExp(`"orphan":${plan.requirements - plan.satisfied}\\b`));
    });

    test('open items: record open-item counts register items by their label, the takeover gap list says the same register number', () => {
      addRows(A, 'openitem', [...Array.from({ length: 120 }, (_, i) => ({ key: `REG-${i + 1}`, kind: 'register', owner: 'felix', due_sprint: null, status: 'open', text: `register item ${i + 1}`, source: 'manual' })), ...Array.from({ length: 10 }, (_, i) => ({ key: `REG-D${i + 1}`, kind: 'register', owner: 'felix', due_sprint: null, status: 'done', text: 'done', source: 'manual' }))]);
      addRows(A, 'finding', Array.from({ length: 20 }, (_, i) => ({ key: `PRJ-${i + 1}`, kind: i % 2 ? 'risk' : 'question', text: `finding ${i + 1}` })));
      must(A.cli(['maintain', 'build']));
      const oi = must(A.cli(['record', 'open-item'])), head = lines(oi)[0] as string;
      assert.match(head, /^open items: 140 \(120 from register documents, /, head);
      const take = must(A.cli(['setup', 'takeover', '--no-fetch']));
      assert.match(take.out, /^- open register items: 120$/m, 'the takeover names what it counts: the register items, the same number');
      assert.doesNotMatch(take.out, /open items: 120/);
    });
  });
});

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

  for (const [closed, state, code, prevN, prevState, prevCode] of [[4, 'REFUSED', 4, 0, 'REFUSED', 4], [7, 'PRIOR-ONLY', 0, 4, 'REFUSED', 4], [12, 'PROVISIONAL', 0, 7, 'PRIOR-ONLY', 0]] as const) {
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
