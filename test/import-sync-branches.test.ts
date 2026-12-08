// Branch coverage for `plangraph ingest saved` and `plangraph check --drift`: tenant sources, .gitignore variants, cache path problems, sp input paths,
// empty input, --json, and the sync report caps, staleness config, empty and drifting cases.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { contentDigest, TABLES } from '../src/db.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 60000 });
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const repo = (tickets: readonly object[] = [{ key: 'T-1', sp: 1 }]): string => {
  const d = path.join(BASE, `r-${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', jl(tickets));
  adoptPlanDir(path.join(d, '.plangraph'));
  return d;
};
const batch = (...xids: string[]) => JSON.stringify({ schema: 'plangraph-ext-batch@1', sys: 'x-demo', observations: xids.map((xid) => ({ xid, type: 'x-demo.item', fields: { state: 'open' }, links: [] })) });
const gi = (d: string) => path.join(d, '.plangraph/.gitignore');
const JIRA = JSON.stringify({ issues: [{ key: 'ABC-1', fields: { summary: 'S', status: { name: 'Done' } } }] });

before(() => { BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-isb-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('ingest saved: the tenant comes from --tenant, else config.json jira.tenant; a non-string config tenant counts as none', () => {
  const d = repo(); put(d, 'i.json', JIRA);
  put(d, '.plangraph/config.json', JSON.stringify({ jira: { tenant: 'cfgco' } }));
  const ok = run(d, ['ingest', 'saved', '--sys', 'jira', 'i.json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8'), /"sys":"jira:cfgco"/);
  const over = run(d, ['ingest', 'saved', '--sys', 'jira', 'i.json', '--tenant', 'other', '--allow-duplicate']);
  assert.equal(over.status, 0, over.stderr);
  assert.match(fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8'), /"sys":"jira:other"/);
  const e = repo(); put(e, 'i.json', JIRA);
  put(e, '.plangraph/config.json', JSON.stringify({ jira: { tenant: 7 } }));
  const bad = run(e, ['ingest', 'saved', '--sys', 'jira', 'i.json']);
  assert.notEqual(bad.status, 0);
  assert.equal(fs.existsSync(path.join(e, '.plangraph/cache')), false);
});

test('ingest saved --json prints the summary object', () => {
  const d = repo(); put(d, 'b.json', batch('a', 'b'));
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.cmd, 'ingest saved'); assert.deepEqual(j.data, { sys: 'generic', imported: 2, changed: 2, dropped: 0, cache: 2 });
});

test('ingest saved: several files merge into one cache; a second import with new items keeps the old rows', () => {
  const d = repo(); put(d, 'a.json', batch('a')); put(d, 'b.json', batch('b')); put(d, 'c.json', batch('c'));
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'a.json', 'b.json']);
  assert.match(r.stdout, /imported 2 observation\(s\) from 2 file\(s\)/);
  const r2 = run(d, ['ingest', 'saved', '--sys', 'generic', 'c.json']);
  assert.match(r2.stdout, /imported 1 observation\(s\) from 1 file\(s\).*cache now 3/);
});

test('ingest saved: input with no usable observation is a data error and writes nothing', () => {
  const d = repo(); put(d, 'e.json', batch());
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'e.json']);
  assert.equal(r.status, 2); assert.match(r.stderr, /no observation could be read/);
  assert.equal(fs.existsSync(path.join(d, '.plangraph/cache')), false);
});

test('ingest saved: a --sys flag without a file, and a file without --sys, are usage errors; an unknown provider names the known ones', () => {
  const d = repo(); put(d, 'b.json', batch('a'));
  const a = run(d, ['ingest', 'saved', '--sys', 'generic']); assert.equal(a.status, 2); assert.match(a.stderr, /usage: plangraph ingest saved/);
  const b = run(d, ['ingest', 'saved', 'b.json']); assert.equal(b.status, 2); assert.match(b.stderr, /usage: plangraph ingest saved/);
  const c = run(d, ['ingest', 'saved', '--sys', 'nope', 'b.json']); assert.equal(c.status, 2); assert.match(c.stderr, /unknown provider nope; known: generic, github, jira, sp/);
  const e = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json', 'b.json', '--ledger', 'x']); assert.equal(e.status, 2); assert.match(e.stderr, /--ledger goes with --sys sp/);
});

test('ingest saved: .gitignore variants keep every user line and gain one cache/ line', () => {
  const cases: [string, string, string][] = [
    ['no trailing newline', 'node_modules', 'node_modules\ncache/\n'],
    ['empty file', '', 'cache/\n'],
    ['CRLF file', 'a\r\nb', 'a\r\nb\r\ncache/\r\n'],
    ['CRLF with trailing newline', 'a\r\n', 'a\r\ncache/\r\n'],
    ['already ignored (cache/)', 'x\ncache/\n', 'x\ncache/\n'],
    ['already ignored (/cache/)', '/cache/\n', '/cache/\n'],
    ['already ignored (cache)', 'cache\n', 'cache\n'],
  ];
  for (const [name, before_, after_] of cases) {
    const d = repo(); put(d, 'b.json', batch('a')); put(d, '.plangraph/.gitignore', before_);
    const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(fs.readFileSync(gi(d), 'utf8'), after_, name);
  }
});

test('ingest saved: an unreadable .gitignore (a directory) is a data error and no cache is written', () => {
  const d = repo(); put(d, 'b.json', batch('a'));
  fs.rmSync(gi(d), { force: true }); fs.mkdirSync(gi(d));
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /\.gitignore/);
  assert.equal(fs.existsSync(path.join(d, '.plangraph/cache/generic.jsonl')), false);
});

test('ingest saved: a cache path that is a file is a data error; a symlinked .gitignore is refused', () => {
  const d = repo(); put(d, 'b.json', batch('a')); put(d, '.plangraph/cache', 'not a directory');
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /cache/);
  const e = repo(); put(e, 'b.json', batch('a')); put(e, 'elsewhere', 'x\n');
  fs.rmSync(gi(e), { force: true }); fs.symlinkSync(path.join(e, 'elsewhere'), gi(e));
  assert.notEqual(run(e, ['ingest', 'saved', '--sys', 'generic', 'b.json']).status, 0);
  assert.equal(fs.readFileSync(path.join(e, 'elsewhere'), 'utf8'), 'x\n');
  assert.equal(fs.existsSync(path.join(e, '.plangraph/cache/generic.jsonl')), false);
});

test('ingest saved sp: a plan with a ledger, a missing ledger, a missing plan, a plan outside the repo', () => {
  const d = repo(); put(d, 'docs/plan.md', '# P\n\n### Task 1: one\n- [x] a\n');
  put(d, 'ledger.md', '# ledger\n');
  const ok = run(d, ['ingest', 'saved', '--sys', 'sp', 'docs/plan.md', '--ledger', 'ledger.md']);
  assert.equal(ok.status, 0, ok.stderr);
  const noL = run(d, ['ingest', 'saved', '--sys', 'sp', 'docs/plan.md', '--ledger', 'missing.md']);
  assert.equal(noL.status, 2); assert.match(noL.stderr, /cannot read input file plan\.md/);
  const noP = run(d, ['ingest', 'saved', '--sys', 'sp', 'docs/missing.md']);
  assert.equal(noP.status, 2); assert.match(noP.stderr, /cannot read input file missing\.md/);
  const out = path.join(BASE, 'outside-plan.md'); fs.writeFileSync(out, '# P\n\n### Task 1: one\n- [ ] a\n');
  const o = run(d, ['ingest', 'saved', '--sys', 'sp', out]);
  assert.equal(o.status, 0, o.stderr);
  assert.match(fs.readFileSync(path.join(d, '.plangraph/cache/sp.jsonl'), 'utf8'), /outside-plan\.md/);
  assert.doesNotMatch(fs.readFileSync(path.join(d, '.plangraph/cache/sp.jsonl'), 'utf8'), new RegExp(BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('ingest saved: a plan directory that does not exist is refused', () => {
  const d = fs.mkdtempSync(path.join(BASE, 'nobrain-')); put(d, 'b.json', batch('a'));
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
  assert.notEqual(r.status, 0);
});

test('ingest saved github: no tenant gives a warning on stderr (never input text) and still imports; with a tenant the PR links the ticket', () => {
  const d = repo(); put(d, 'g.json', JSON.stringify({ repo: 'acme/app', prs: [{ number: 3, title: 'fix ABC-12', headRefName: 'abc-12-fix', state: 'open' }] }));
  const r = run(d, ['ingest', 'saved', '--sys', 'github', 'g.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^warning: no tenant alias/m); assert.doesNotMatch(r.stderr, /ABC-12/);
  const t = run(d, ['ingest', 'saved', '--sys', 'github', 'g.json', '--tenant', 'acme']);
  assert.equal(t.status, 0, t.stderr); assert.equal(t.stderr, '');
  assert.match(fs.readFileSync(path.join(d, '.plangraph/cache/github.jsonl'), 'utf8'), /"xid":"ABC-12"/);
});

test('ingest saved: more than 50000 observations in the input, or in the merged cache, is a data error', () => {
  const many = (from: number, count: number) => JSON.stringify({ schema: 'plangraph-ext-batch@1', sys: 'x-demo', observations: Array.from({ length: count }, (_, i) => ({ xid: `i${from + i}`, type: 'x-demo.item' })) });
  const d = repo(); put(d, 'big1.json', many(0, 30000)); put(d, 'big2.json', many(30000, 30000));
  const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'big1.json', 'big2.json']);
  assert.equal(r.status, 2); assert.match(r.stderr, /more than 50000 observations/);
  assert.equal(fs.existsSync(path.join(d, '.plangraph/cache')), false);
  put(d, 'full.json', many(0, 50000)); put(d, 'one.json', many(90000, 1));
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'generic', 'full.json']).status, 0);
  const m = run(d, ['ingest', 'saved', '--sys', 'generic', 'one.json']);
  assert.equal(m.status, 2); assert.match(m.stderr, /the cache would hold more than 50000/); assert.match(m.stderr, /delete the cache file/);
});

test('ingest saved: an unwritable plan directory or cache directory fails with nothing half written', { skip: process.getuid?.() === 0 }, () => {
  const d = repo(); put(d, 'b.json', batch('a')); const b = path.join(d, '.plangraph');
  fs.rmSync(gi(d), { force: true }); fs.chmodSync(b, 0o500);
  try { const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']); assert.notEqual(r.status, 0); } finally { fs.chmodSync(b, 0o700); }
  assert.equal(fs.existsSync(path.join(b, 'cache/generic.jsonl')), false);
  put(d, '.plangraph/.gitignore', 'cache/\n'); fs.mkdirSync(path.join(b, 'cache')); fs.chmodSync(path.join(b, 'cache'), 0o500);
  try { const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']); assert.notEqual(r.status, 0); } finally { fs.chmodSync(path.join(b, 'cache'), 0o700); }
  assert.equal(fs.existsSync(path.join(b, 'cache/generic.jsonl')), false);
});

// ---- check --drift

const row = (xid: string, fields: object, seen = '2026-11-22', sys = 'jira:acme') => ({ sys, xid, type: 'ticket', fields, links: [], fp: '0123456789abcdef', seen });
const mapIds = (d: string, byRef: Record<string, string>) => { put(d, '.plangraph/cache/identities.json', JSON.stringify({ version: 1, byRef })); assert.equal(run(d, ['maintain', 'build']).status, 0); }; // the map is an index source: rebuild, or every reader refuses the stale index
function syncRepo(tickets: readonly object[], sched: readonly object[], obs: readonly object[], config?: object): string {
  const d = repo(tickets); const b = path.join(d, '.plangraph');
  put(d, '.plangraph/schedule.jsonl', jl(sched));
  for (const f of ['jira', 'sp']) { const mine = obs.filter((o) => String((o as { sys: string }).sys).split(':')[0] === f); if (mine.length) put(d, `.plangraph/cache/${f}.jsonl`, jl(mine)); }
  if (config) put(d, '.plangraph/config.json', JSON.stringify(config));
  adoptPlanDir(b);
  assert.equal(run(d, ['maintain', 'build']).status, 0); void b;
  return d;
}

test('check --drift: with a positional, or without an index it refuses; an empty cache and no drift say so in text and JSON', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }], []);
  assert.equal(run(d, ['check', '--drift', 'extra']).status, 2);
  const t = run(d, ['check', '--drift']); assert.equal(t.status, 0, t.stderr); assert.equal(t.stdout, 'no drift\n');
  const j = JSON.parse(run(d, ['check', '--drift', '--json']).stdout);
  assert.deepEqual([j.data.findings, j.data.counts, j.data.truncated, j.data.push], [[], {}, 0, []]);
  const same = syncRepo([{ key: 'T-1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }], [row('T-1', { assignee: 'ana', sprint: '2' })]);
  assert.equal(run(same, ['check', '--drift']).stdout.split('\n')[0], 'no drift');
});

test('check --drift: prints what the fetch holds against the plan (fetched, linked, fetched only, statuses fenced) in text and JSON', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }, { key: 'sp:p/1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }],
    [row('T-1', { assignee: 'Ana', status: 'Done' }), row('PRJ-7', { status: 'To Do' }), row('PRJ-8', { status: 'To Do' })]);
  const r = run(d, ['check', '--drift']); assert.equal(r.status, 1, r.stderr); // T-1 is Done in the tracker and open in the plan: drift exits 1
  assert.match(r.stdout, /^DRIFT_DONE T-1 T-1 tracker Done plan open$/m);
  assert.match(r.stdout, /^TRACKER_ONLY jira:acme: 2 tracker issues have no plan task, e\.g\. PRJ-7, PRJ-8$/m);
  assert.match(r.stdout, /^jira:acme: 3 fetched, 1 linked to a plan ticket, 2 fetched only, 0 plan xref\(s\) not fetched; 1 plan task\(s\) with no Jira key$/m);
  assert.match(r.stdout, /<untrusted[^>]*>[^<]*To Do 2[^<]*Done 1|<untrusted[^>]*>[^<]*Done 1[^<]*To Do 2/);
  const j = JSON.parse(run(d, ['check', '--drift', '--json']).stdout);
  assert.deepEqual(j.data.coverage, [{ sys: 'jira:acme', fetched: 3, byStatus: { 'To Do': 2, Done: 1 }, linked: 1, fetchedOnly: 2, fetchedOnlyKeys: ['PRJ-7', 'PRJ-8'], linkedNotFetched: 0, tasksWithoutKey: 1 }]);
});

test('ticket KEY: a key that is fetched but linked to no plan task says so; a key nobody knows still says "not in the plan"', () => {
  const d = syncRepo([{ key: 'sp:p/1', sp: 1 }], [], [row('PRJ-1000', { status: 'To Do' })]);
  const t = run(d, ['ticket', 'PRJ-1000']); assert.equal(t.status, 1, t.stderr); // an unknown key exits 1
  assert.match(t.stdout, /^not in the plan; PRJ-1000 is fetched \(jira:acme\) but not linked to a plan task/);
  const j = JSON.parse(run(d, ['ticket', 'PRJ-1000', '--json']).stdout);
  assert.deepEqual([j.data.found, j.data.fetched], [false, ['jira:acme']]);
  assert.equal(run(d, ['ticket', 'ZZ-1']).stdout, 'not in the plan\n');
});

test('check --drift: findings without a plan value or a push (DRIFT_DONE, stale) print bare lines; a non-jira system gets no push line', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }, { key: 'T-2', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }],
    [row('T-2', { status: 'Done' }), row('T-1', { assignee: 'Eve' }, '2026-11-22', 'sp')]);
  mapIds(d, { 'sp:Eve': 'Eve' });
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^DRIFT_DONE T-2 T-2 tracker Done plan open$/m);
  assert.match(r.stdout, /^DRIFT_ASSIGNEE T-1 T-1 tracker Eve plan Ana$/m);
  assert.doesNotMatch(r.stdout, /^push /m);
  const j = JSON.parse(run(d, ['check', '--drift', '--json']).stdout);
  assert.deepEqual(j.data.push, []);
  const done = j.data.findings.find((f: { code: string }) => f.code === 'DRIFT_DONE');
  assert.equal(done.plan, 'open');
});

test('check --drift: config graph.stale_days is honoured, a bad value falls back to 14 days', () => {
  const mk = (cfg?: object) => syncRepo([{ key: 'T-1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }], [row('T-1', { assignee: 'Ana' }, '2026-11-12')], cfg);
  assert.equal(run(mk(), ['check', '--drift']).stdout.split('\n')[0], 'no drift');
  assert.match(run(mk({ graph: { stale_days: 3 } }), ['check', '--drift']).stdout, /^XREF_STALE T-1/m);
  assert.equal(run(mk({ graph: { stale_days: 'x' } }), ['check', '--drift']).stdout.split('\n')[0], 'no drift');
  assert.equal(run(mk({ graph: { stale_days: -1 } }), ['check', '--drift']).stdout.split('\n')[0], 'no drift');
});

test('check --drift: long reports are capped at 40 lines and 20 push lines; -v lifts the line cap; JSON keeps every finding', () => {
  const keys = Array.from({ length: 60 }, (_, i) => `T-${i + 1}`);
  const d = syncRepo(keys.map((key) => ({ key, sp: 1 })), keys.map((key) => ({ version: 'current', key, owner: 'Ana', sprint: 2 })), keys.map((k) => row(k, { assignee: 'Ben' })));
  mapIds(d, { 'jira:acme:Ben': 'Ben' });
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout.split('\n')[0], '60 drift finding(s): DRIFT_ASSIGNEE 60; listing 40, -v lifts the cap, --json lists all', 'the first line says how many findings there are and that the list is cut: the output cap hides everything after line 40');
  // derivation: the bound keeps 40 lines. Ahead of the findings sit 1 summary line, 1 coverage line (jira:acme), the 3-line fenced status block, and the sprint hint
  // (the cached rows carry no sprint field): 6 lines. No TRACKER_ONLY line (all 60 issues are linked) and no unmapped hint (Ben is mapped). 40 - 6 = 34 findings.
  assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('DRIFT_ASSIGNEE')).length, 34, 'the report stops at 40 lines, the 6 summary lines included');
  assert.match(r.stdout, /^\.\.\. \d+ more$/m, 'the output cap marks the cut');
  const v = run(d, ['check', '--drift', '-v']);
  assert.equal(v.status, 1, v.stderr);
  assert.equal(v.stdout.split('\n')[0], '60 drift finding(s): DRIFT_ASSIGNEE 60');
  assert.doesNotMatch(v.stdout, /lifts the cap/);
  assert.equal(v.stdout.split('\n').filter((l) => l.startsWith('DRIFT_ASSIGNEE')).length, 60);
  assert.match(v.stdout, /^push list \(apply after approval\):$/m);
  assert.equal(v.stdout.split('\n').filter((l) => l.startsWith('push T-')).length, 20);
  assert.match(v.stdout, /^truncated 40 push line\(s\)$/m);
  const j = JSON.parse(run(d, ['check', '--drift', '--json']).stdout);
  assert.equal(j.data.findings.length, 60); assert.equal(j.data.push.length, 60); assert.equal(j.data.truncated, 0);
});

test('check --drift: an orphaned xref prints a bare line (no plan value, no observed text) and a null observed in JSON', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }], [row('ABC-2', {})]);
  put(d, '.plangraph/xrefs.jsonl', jl([{ type: 'ticket', id: 'T-1', sys: 'jira:acme', xid: 'ABC-9', src: 'hand', seen: '2026-11-22' }]));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /^XREF_ORPHAN T-1 ABC-9$/m);
  assert.doesNotMatch(r.stdout.split('\njira:acme:')[0] as string, /<untrusted/); // the finding lines; the coverage block after them fences status words
  const f = JSON.parse(run(d, ['check', '--drift', '--json']).stdout).data.findings.find((x: { code: string }) => x.code === 'XREF_ORPHAN');
  assert.deepEqual([f.plan, f.observed, f.xid], [null, null, 'ABC-9']);
});

test('check --drift: an index built by an older plangraph (no obs table) is refused with STALE and the build hint', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }], [], []);
  const file = path.join(d, '.plangraph/plangraph.sqlite');
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE obs');
  const h = { prepare: (q: string) => db.prepare(q) } as unknown as Parameters<typeof contentDigest>[0];
  db.prepare('UPDATE index_meta SET v = ? WHERE k = ?').run(contentDigest(h, [...TABLES.values()].filter((t) => t.name !== 'obs')), 'content_digest');
  db.close();
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 4); assert.match(r.stderr, /index is stale/); assert.match(r.stderr, /plangraph maintain build/);
});

test('ingest saved: an unreadable .gitignore file and a cache path that is a symlink are data errors', { skip: process.getuid?.() === 0 }, () => {
  const d = repo(); put(d, 'b.json', batch('a')); put(d, '.plangraph/.gitignore', 'x\n'); fs.chmodSync(gi(d), 0);
  try {
    const r = run(d, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
    assert.equal(r.status, 2); assert.match(r.stderr, /cannot read the plan directory \.gitignore/);
  } finally { fs.chmodSync(gi(d), 0o600); }
  assert.equal(fs.existsSync(path.join(d, '.plangraph/cache')), false);
  const e = repo(); put(e, 'b.json', batch('a')); fs.mkdirSync(path.join(e, '.plangraph/real'));
  fs.symlinkSync(path.join(e, '.plangraph/real'), path.join(e, '.plangraph/cache'));
  const s = run(e, ['ingest', 'saved', '--sys', 'generic', 'b.json']);
  assert.notEqual(s.status, 0);
  assert.deepEqual(fs.readdirSync(path.join(e, '.plangraph/real')), []);
});

test('check --drift reads the identity map: unmapped is UNMAPPED_ASSIGNEE (no push), a mapped other person is DRIFT_ASSIGNEE, the same person is no drift, a malformed map exits 2', () => {
  const d = syncRepo([{ key: 'T-1', sp: 1 }], [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 2 }], [row('T-1', { assignee: 'acct-77' })]);
  const out = () => run(d, ['check', '--drift']);
  assert.match(out().stdout, /^UNMAPPED_ASSIGNEE T-1 T-1 tracker acct-77 plan Ana$/m);
  assert.doesNotMatch(out().stdout, /^push /m);
  mapIds(d, { 'jira:acme:acct-77': 'Ben' });
  assert.match(out().stdout, /^DRIFT_ASSIGNEE T-1 T-1 tracker acct-77 plan Ana$/m);
  assert.match(out().stdout, /^push T-1 assignee Ana$/m);
  mapIds(d, { 'jira:acme:acct-77': 'Ana' });
  assert.equal(out().stdout.split('\n')[0], 'no drift');
  put(d, '.plangraph/cache/identities.json', '{not json');
  const bad = out(); assert.equal(bad.status, 4, 'the map is an index source: the index is stale before the map is even read'); assert.match(bad.stderr, /index is stale/);
  const built = run(d, ['maintain', 'build']); assert.equal(built.status, 2); assert.match(built.stderr, /identities\.json/, 'the build names the malformed map');
});
