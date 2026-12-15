// Fetched Jira issues and the graph (docs/research/2026-12-01-fetch-to-graph.md): a 2-task superpowers plan (task 1 tracks ABC-1 and is
// assigned to ana) and a tracker of 3 issues (ABC-1 assigned to "Person One", ABC-2, ABC-3) served by an injected runner (ctx.fetchDeps).
// No network, no gh. A fetch writes observations only: the plan keeps its tickets, the fetch says how many issues match a plan ticket and
// what to run next, `check --drift` reaches the tracked ticket through its `jira` xref, and the assignee surfaces as a people candidate.
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContext } from '../src/context.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import { trust } from '../lib/fetch/trust.ts';
import { openStore } from '../lib/planstore.ts';
import { commands as fetchCmds } from '../src/commands/sync-fetch.ts';
import { commands as planCmds } from '../src/commands/plan.ts';
import { commands as integrationCmds } from '../src/commands/integrations.ts';
import { commands as mapCmds } from '../src/commands/map.ts';
import { commands as syncCmds } from '../src/commands/sync.ts';
import { commands as idCmds } from '../src/commands/identity.ts';
import { commands as idMapCmds } from '../src/commands/identity-map.ts';
import { commands as queryCmds } from '../src/commands/queries.ts';
import { commands as takeoverCmds } from '../src/commands/takeover.ts';
import type { CommandMap } from '../src/registry.ts';
import type { Runner } from '../lib/fetch/gh.ts';

const bases: string[] = [], open: Array<{ release?: () => void }> = [];
after(() => { for (const c of open) c.release?.(); for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); }); // Windows cannot remove an index file a context still holds open
const fx = (n: string): string => fs.readFileSync(new URL(`./fixtures/fetch/${n}`, import.meta.url), 'utf8');
const PLAN = [
  '# Two Task Plan', '', '**Goal:** Two tasks.', '', '---', '',
  '### Task 1: Parser', '', '**Ticket:** ABC-1', '**Assignee:** ana', '**Sprint:** 1', '', '- [ ] **Step 1: Write it**', '',
  '### Task 2: Printer', '', '- [ ] **Step 1: Write it**', '',
].join('\n');
const PLAN_FILE = 'docs/superpowers/plans/2026-12-01-two.md';

function project() {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fetchgraph-'))); bases.push(parent);
  const root = path.join(parent, 'widgets');
  makeRepo({ dir: root }).commit({ files: { 'README.md': '# widgets\n', [PLAN_FILE]: PLAN } });
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ jira: { tenant: 'acme', jql: 'project = ABC' } }));
  const cfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-fg-cfg-')); bases.push(cfgHome);
  const managed = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-fg-managed-')); bases.push(managed);
  const env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: cfgHome, PLANGRAPH_MANAGED_DIR: managed };
  trust('jira:cloud-1234', env);
  const pages = ['jira-p1.http', 'jira-p2.http'].map(fx); let i = 0;
  const runner: Runner = async (argv) => (String(argv.at(-1)).startsWith('/rest/api/3/field') ? { code: 0, out: 'HTTP/2.0 200 OK\n\n[]', err: '' } : { code: 0, out: pages[Math.min(i++, pages.length - 1)] as string, err: '' }); // the sprint field lookup answers a site with no Sprint field
  const out: string[] = [], data: unknown[] = [];
  const fetchDeps = { github: () => runner, atlassian: { tenant: () => 'cloud-1234', runner: async () => runner } };
  const ctx = { ...makeContext({ cwd: root, env, now: () => new Date('2026-11-26T00:00:00Z'), io: { out: (l: string) => out.push(l), err: () => {}, data: (d: unknown) => data.push(d), outBlock: (l: string[]) => out.push(...l) } as never }), fetchDeps } as never;
  open.push(ctx);
  const call = async (cmds: CommandMap, name: string, positionals: string[] = [], values: object = {}, want = 0): Promise<string[]> => {
    out.length = 0; data.length = 0;
    const code = await (cmds[name] as unknown as { run: (c: never, a: never) => number | Promise<number> }).run(ctx, { values, positionals } as never);
    assert.equal(code ?? 0, want, `${name}: ${out.join('\n')}`);
    return [...out];
  };
  const counts = () => { const st = openStore(ctx); return { tickets: st.readKind('ticket', { defaults: false }).length, people: st.readKind('person', { defaults: false }).length }; };
  const statusLine = async () => (await call(mapCmds, 'map')).find((l) => l.startsWith('plangraph status |'));
  return { root, dir, ctx, out, data, call, counts, statusLine };
}

test('reproduction: a fetch of 3 issues leaves the 2-task plan as it was; the build does not add tickets or people from the tracker', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  await p.call(planCmds, 'maintain build');
  const before = { ...p.counts(), status: await p.statusLine() };
  assert.deepEqual(before, { tickets: 3, people: 0, status: 'plangraph status | 3 tickets (2 tasks, 1 epic), 0 repos, 1 person' }); // the epic and the two tasks; ana (the schedule owner) is counted, no person file
  await p.call(fetchCmds, 'ingest fetch');
  const afterFetch = { ...p.counts(), status: await p.statusLine() };
  await p.call(planCmds, 'maintain build');
  const afterBuild = { ...p.counts(), status: await p.statusLine() };
  assert.deepEqual(afterFetch, before);
  assert.deepEqual(afterBuild, before);
  const rows = fs.readFileSync(path.join(p.dir, 'cache', 'jira.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { xid: string });
  assert.deepEqual(rows.map((r) => r.xid), ['ABC-1', 'ABC-2', 'ABC-3']); // the three issues are observations in the cache
});

test('ingest fetch says how many issues match a plan ticket, how many are not in the plan, that the plan did not change, and what to run next', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  const out = await p.call(fetchCmds, 'ingest fetch');
  assert.ok(out.includes('jira:cloud-1234: 3 item(s) (ok)'), out.join('\n'));
  assert.ok(out.includes('jira:acme: 3 fetched, 1 match a plan ticket, 2 not in the plan; the plan did not change (fetched issues are observations); next: plangraph maintain build, then plangraph check --drift'), out.join('\n'));
  assert.deepEqual((p.data[0] as { jira?: unknown }).jira, { fetched: 3, matched: 1, unmatched: 2 });
});

test('a fetch that finds nothing new says since when and how many observations the cache holds, not a bare "0 item(s)"', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(fetchCmds, 'ingest fetch');
  const wm = fs.readFileSync(path.join(p.dir, 'cache', 'jira_acme.cursor'), 'utf8').match(/"watermark":\s*"([^"]+)"/)?.[1];
  assert.ok(wm, 'the first fetch wrote a watermark');
  const empty: Runner = async () => ({ code: 0, out: 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"issues":[],"isLast":true}', err: '' });
  (p.ctx as { fetchDeps: unknown }).fetchDeps = { github: () => empty, atlassian: { tenant: () => 'cloud-1234', runner: async () => empty } };
  const out = await p.call(fetchCmds, 'ingest fetch');
  assert.ok(out.includes(`jira:cloud-1234: 0 new since ${wm}; cache holds 3 (ok)`), out.join('\n'));
  assert.ok(!out.some((l) => l.includes('0 item(s)')), out.join('\n'));
});

test('an issue whose key is a plan ticket key matches it directly', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  openStore(p.ctx).writeKind('ticket', [{ key: 'ABC-3', summary: 'docs', epic: '', sp: 1, jira_status: '', verdict: '' }]);
  const out = await p.call(fetchCmds, 'ingest fetch');
  assert.ok(out.some((l) => l.startsWith('jira:acme: 3 fetched, 1 match a plan ticket, 2 not in the plan;')), out.join('\n'));
});

test('an issue whose key is a ref node key (a known key, as `ingest links` reads them) matches too', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  openStore(p.ctx).writeKind('ref', [{ key: 'ABC-2', plans: [], files: {}, fp_files: '', jira_updated: '', audited_at: '' }]);
  await p.call(fetchCmds, 'ingest fetch');
  assert.deepEqual((p.data[0] as { jira?: unknown }).jira, { fetched: 3, matched: 1, unmatched: 2 });
});

test('after the build, check --drift reaches the plan ticket that tracks the fetched issue through its jira xref', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  await p.call(fetchCmds, 'ingest fetch');
  await p.call(planCmds, 'maintain build');
  await p.call(syncCmds, 'sync', [], { plan: true }, 1); // drift found: exit 1
  const f = (p.data[0] as { findings: { code: string; key: string; xid: string }[] }).findings;
  assert.ok(f.some((x) => x.key === 'sp:2026-12-01-two/1' && x.xid === 'ABC-1' && x.code === 'UNMAPPED_ASSIGNEE'), JSON.stringify(f));
});

test('the assignee of a fetched issue that matches no plan person surfaces as a people candidate', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  await p.call(fetchCmds, 'ingest fetch');
  await p.call(planCmds, 'maintain build');
  const out = await p.call(idCmds, 'identity', ['propose']);
  assert.equal(out[0], '0 proposed, 0 ambiguous, 1 unmatched');
  assert.ok(out.includes('jira:acme:Person One no match'), out.join('\n'));
  assert.ok(out.includes('add the person (plangraph record link person REF ID --name NAME), or map it: plangraph record link person REF PERSON'), out.join('\n'));
});

test('takeover reports the fetch with the plan-match counts on its fetch line', async () => {
  const p = project();
  await (takeoverCmds['setup takeover'] as unknown as { run: (c: never, a: never) => Promise<number> }).run(p.ctx, { values: {}, positionals: [] } as never);
  const line = p.out.find((l) => l.startsWith('fetch: '));
  assert.equal(line, 'fetch: ok (jira 3 fetched, 1 match a plan ticket, 2 not in the plan; the plan did not change; drift: plangraph check --drift)');
});

test('drift: a bare `jira` xref (what a plan writes) matches the `jira:<alias>` observation, and is an orphan when that cache lacks its key', async () => {
  const { drift } = await import('../lib/graph/drift.ts');
  const ob = (xid: string, fields: object) => ({ sys: 'jira:acme', xid, type: 'ticket', fields: JSON.stringify(fields), links: '[]', seen: '2026-11-22' });
  const base = { tickets: [{ key: 'sp:a/1' }], schedule: [{ key: 'sp:a/1', owner: 'Ana', sprint: 1 }], edges: [], closed: new Set(['Done']), staleDays: 14, today: '2026-11-26' };
  const x = { type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ABC-1' };
  assert.deepEqual(drift({ ...base, xrefs: [x], obs: [ob('ABC-1', { assignee: 'Ben' })] }).map((f) => `${f.code} ${f.key}`), ['DRIFT_ASSIGNEE sp:a/1']);
  assert.deepEqual(drift({ ...base, xrefs: [x], obs: [ob('ABC-2', {})] }).map((f) => `${f.code} ${f.key}`), ['XREF_ORPHAN sp:a/1']);
  assert.deepEqual(drift({ ...base, xrefs: [x], obs: [] }), []); // no jira cache: nothing to compare
});

test('the ticket view of a tracked plan task shows the tracker key, status and assignee, and the person the assignee is mapped to', async () => {
  const p = project();
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  await p.call(fetchCmds, 'ingest fetch');
  await p.call(planCmds, 'maintain build');
  let text = (await p.call(queryCmds, 'ticket', ['sp:2026-12-01-two/1'])).join('\n');
  assert.match(text, /tracker ABC-1 [^|\n]*Person One/, text);
  assert.doesNotMatch(text, /Person One \(/, 'not mapped yet');
  await p.call(idMapCmds, 'record link person', ['jira:acme:Person One', 'pone'], { name: 'Person One' });
  text = (await p.call(queryCmds, 'ticket', ['sp:2026-12-01-two/1'])).join('\n');
  assert.match(text, /Person One \(pone\)/, text);
  assert.doesNotMatch((await p.call(queryCmds, 'ticket', ['sp:2026-12-01-two/2'])).join('\n'), /tracker /, 'an untracked task shows no tracker fragment');
});

test('a fetch that finds the Sprint field stores the sprint, and the ticket view shows it beside the assignee', async () => {
  const p = project();
  const SPRINT = 'com.pyxis.greenhopper.jira:gh-sprint';
  const search = { issues: [{ key: 'ABC-1', fields: { summary: 'Parser', status: { name: 'In Progress' }, assignee: { displayName: 'Person One' }, updated: '2026-11-01T10:00:00.000+0000', customfield_10020: [{ id: 50, name: 'Sprint 2', state: 'closed' }, { id: 51, name: 'Sprint 3', state: 'active' }], issuelinks: [] } }], isLast: true };
  const http = (b: unknown) => ({ code: 0, out: `HTTP/2.0 200 OK\nContent-Type: application/json\n\n${JSON.stringify(b)}`, err: '' });
  const runner: Runner = async (argv) => (String(argv.at(-1)).startsWith('/rest/api/3/field') ? http([{ id: 'customfield_10020', name: 'Sprint', custom: true, schema: { type: 'array', custom: SPRINT } }]) : http(search));
  (p.ctx as unknown as { fetchDeps: { atlassian: { runner: () => Promise<Runner> } } }).fetchDeps.atlassian.runner = async () => runner;
  await p.call(planCmds, 'setup init');
  await p.call(integrationCmds, 'ingest plan', [PLAN_FILE]);
  await p.call(fetchCmds, 'ingest fetch');
  await p.call(planCmds, 'maintain build');
  const text = (await p.call(queryCmds, 'ticket', ['sp:2026-12-01-two/1'])).join('\n');
  assert.match(text, /tracker ABC-1 In Progress, Person One, Sprint 3 \(active\)/, text);
});

test('2.7.7: a whole read of the query drops the cached issues it no longer returns', async () => {
  const p = project();
  await p.call(fetchCmds, 'ingest fetch');
  const file = path.join(p.dir, 'cache', 'jira.jsonl');
  const stray = { ...JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0] as string), xid: 'ZZ-9' }; // an issue another query once fetched
  fs.appendFileSync(file, `${JSON.stringify(stray)}\n`);
  const keys = (): string[] => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { xid: string }).xid).sort();
  assert.ok(keys().includes('ZZ-9'));
  const out = await p.call(fetchCmds, 'ingest fetch', [], { full: true });
  assert.ok(!keys().includes('ZZ-9') && keys().length >= 2, keys().join(' ')); // the runner serves its next page on a second call: the issues it returns are the cache
  assert.ok(out.some((l) => /dropped \d+ cached issue\(s\) the query no longer returns/.test(l)), out.join('\n'));
});
