// `takeover` on a scripted project: git history, CODEOWNERS, an ADR folder, a requirements document, one superpowers plan and recorded fetch fixtures
// served by an injected runner (ctx.fetchDeps). No network, no gh, no process but git.
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContext as makeContextRaw } from '../src/context.ts';
import { commands } from '../src/commands/takeover.ts';
import { makeRepo, ANA, BEN } from './helpers/gitrepo.ts';
import { trust } from '../lib/fetch/trust.ts';
import { readNodeKind } from '../lib/ingest/write.ts';
import { openStore } from '../lib/planstore.ts';
import { loadExtras } from '../lib/extras.ts';
import { DatabaseSync } from 'node:sqlite';
import type { Runner } from '../lib/fetch/gh.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

// every context a test makes is released when the file ends: Windows cannot remove an index file a context still holds open
const openContexts: Array<{ release?: () => void }> = [];
const makeContext: typeof makeContextRaw = (o) => { const c = makeContextRaw(o); openContexts.push(c); return c; };
after(() => { for (const c of openContexts) c.release?.(); });

const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const fx = (...p: string[]): string => fs.readFileSync(new URL(`./fixtures/${p.join('/')}`, import.meta.url), 'utf8');
const STEP_ORDER = ['detect', 'scan', 'census', 'history', 'docs', 'plans', 'fetch', 'links', 'rules', 'trace', 'history-reqs', 'identities', 'baseline', 'build', 'check', 'map', 'docs-build', 'report'];
const NOW = new Date('2023-12-20T00:00:00Z');

const jiraPages = (): Runner => {
  const pages = ['jira-p1.http', 'jira-p2.http'].map((n) => fx('fetch', n)); let i = 0;
  return async () => ({ code: 0, out: pages[Math.min(i++, pages.length - 1)] as string, err: '' });
};
const offline: Runner = async () => ({ code: 1, out: '', err: 'network unreachable' });
/** A tracker of `n` tickets served 100 per page (the shape of the recorded jira fixtures). */
const bigTracker = (n: number): Runner => async (argv) => {
  const q = new URLSearchParams((argv.at(-1) ?? '').split('?')[1] ?? ''), at = Number((q.get('nextPageToken') ?? 'p0').slice(1)), from = at * 100;
  const issues = Array.from({ length: Math.min(100, n - from) }, (_, k) => ({ key: `BIG-${from + k + 1}`, fields: { summary: `Issue ${from + k + 1}`, status: { name: 'To Do' }, updated: '2026-11-01T10:00:00.000+0000', issuelinks: [] } }));
  const last = from + 100 >= n;
  return { code: 0, out: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ issues, ...(last ? {} : { nextPageToken: `p${at + 1}` }), isLast: last })}`, err: '' };
};

interface Opts { runner?: Runner; config?: object; shallow?: boolean; files?: Record<string, string> }
function project({ runner = jiraPages(), config = {}, shallow = false, files = {} }: Opts = {}) {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-takeover-'))); bases.push(parent);
  const root = path.join(parent, 'widgets');
  const repo = makeRepo({ dir: root });
  repo.commit({ who: ANA, message: 'ABC-1 add api', files: {
    'package.json': JSON.stringify({ name: 'widgets', scripts: { test: 'node --test' }, dependencies: { express: '^4.0.0' } }, null, 2),
    'CODEOWNERS': 'src/api/ @team-api\n',
    'src/api/handler.ts': 'export const a = 1;\n', 'src/core/store.ts': 'export const s = 1;\n',
    'docs/adr/0001-use-postgres.md': '---\nstatus: accepted\ndate: 2024-03-02\naffects: [src/api/**, gone/**]\n---\n# 1. Use PostgreSQL\n\n## Decision\n\nWe use PostgreSQL.\n',
    'docs/requirements.md': fx('ingest', 'requirements.md'),
    'docs/superpowers/plans/2026-11-20-widget-export.md': fx('superpowers', 'plans', '2026-11-20-widget-export.md'),
    ...files,
  } });
  for (let i = 0; i < 6; i++) repo.commit({ who: i % 2 ? BEN : ANA, message: `ABC-${(i % 3) + 1} change ${i}`, files: { 'src/api/handler.ts': `export const a = ${i + 2};\n`, 'src/core/store.ts': `export const s = ${i + 2};\n` } });
  if (shallow) { // a clone with its history cut off: .git/shallow names the cut commit
    const head = repo.git('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(root, '.git', 'shallow'), `${head}\n`);
  }
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ jira: { tenant: 'acme', jql: 'project = ABC' }, decisions: { id_pattern: '[KD]\\d+' }, ...config }));
  const cfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tk-cfg-')), env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: cfgHome, PLANGRAPH_MANAGED_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pg-managed-')) };
  trust('jira:cloud-1234', env);
  const out: string[] = [], err: string[] = [], data: unknown[] = [];
  const hooks: { afterStep?: (s: string) => void } = {};
  const fetchDeps = { github: () => offline, atlassian: { tenant: () => 'cloud-1234', jql: () => 'project = ABC', runner: async () => runner } }; // jql: the query of the resolved alias (what the user's registry holds after `setup connect`)
  const ctx = { ...makeContext({ cwd: root, env, now: () => NOW, io: { out: (l) => out.push(l), err: (l) => err.push(l), data: (d) => data.push(d) } }), fetchDeps, takeoverHooks: hooks } as never;
  const go = (values: object = {}) => (commands['setup takeover'] as { run: (c: never, a: never) => Promise<number> }).run(ctx, { values, positionals: [] } as never);
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'takeover.json'), 'utf8')) as { done: string[]; failed: { step: string; reason: string }[]; questions: { id: string; text: string }[]; skipped?: { step: string; reason: string }[]; capped?: boolean };
  return { root, dir, ctx, out, err, data, hooks, go, state, repo };
}

/** The rows of every table of the index, sorted, without the file-stat columns (mtime, ctime, ino): the file's bytes carry page layout and times, its content is what a re-run must keep. */
const dumpDb = (file: string): string => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    return tables.map((t) => `${t}\n${(db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]).map((r) => JSON.stringify(r, (k, v) => (k === 'mtime' || k === 'ctime' || k === 'ino' ? undefined : v))).sort().join('\n')}`).join('\n--\n');
  } finally { db.close(); }
};
const snapshot = (root: string): Map<string, string> => {
  const m = new Map<string, string>();
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(d, e.name), rel = path.relative(root, p).split(path.sep).join('/');
    if (rel === '.git' || rel.startsWith('.plangraph/.txn')) continue;
    if (e.isDirectory()) walk(p); else m.set(rel, crypto.createHash('sha256').update(rel.endsWith('.sqlite') ? dumpDb(p) : fs.readFileSync(p)).digest('hex'));
  } };
  walk(root); return m;
};

test('takeover is a writer command named takeover with no positionals', () => {
  assert.equal(commands['setup takeover']?.writes, 'text');
  assert.equal(commands['setup takeover']?.guard, 'none'); // it rebuilds a graph of an older format, which a strict guard would refuse first
  assert.deepEqual(commands['setup takeover']?.positionals, [0, 0]);
});

test('a full run: stack facts, module facts, decisions, requirements, a plan with links and a map under its bound', async () => {
  const p = project();
  assert.equal(await p.go(), 0, p.out.join('\n'));
  const s = p.state();
  assert.deepEqual(s.failed, [], p.out.join('\n'));
  assert.deepEqual(s.done, STEP_ORDER);
  assertMode(path.join(p.dir, 'cache', 'takeover.json'), 0o600);
  const x = loadExtras(p.ctx);
  const repo = x.repos.find((r) => r.id === 'repo:widgets');
  assert.ok(repo, 'a repo row with the stack facts');
  assert.ok(repo.stack.length > 0 || repo.pm, JSON.stringify(repo));
  assert.ok(x.modules.some((m) => m.path === 'src/api/handler.ts'), 'module facts');
  assert.equal(readNodeKind(p.ctx, 'decision').length, 1);
  assert.ok(readNodeKind(p.ctx, 'requirement').length >= 4);
  assert.ok(openStore(p.ctx).readKind('ticket', { defaults: false }).length > 0, 'the plan became tickets');
  assert.ok(fs.existsSync(path.join(p.root, 'docs', 'plangraph')), 'docs.out written');
  assert.ok(fs.existsSync(path.join(p.dir, 'cache', 'jira.jsonl')), 'tracker history stays in cache/');
  const d = p.data.at(-1) as { gaps: string[]; questions: { id: string }[] };
  assert.ok(d.gaps.some((g) => g.startsWith('requirements without tasks')), d.gaps.join('|'));
  assert.ok(d.gaps.some((g) => g.startsWith('decisions with dangling affects')), d.gaps.join('|'));
  assert.ok(!d.gaps.includes('no CODEOWNERS'));
  assert.ok(d.questions.some((q) => q.id.startsWith('identity:')), 'the tracker assignee needs an owner confirmation');
});

test('a plan document with no task headings is skipped and named: the plans step succeeds, the other plan still becomes tickets and the rules step runs', async () => {
  const p = project({ files: { 'docs/superpowers/plans/2026-11-21-program-overview.md': '# Program overview\n\nThis document describes the program. It is not a task list.\n\n## Background\n\nSome text.\n' } });
  assert.equal(await p.go(), 0, p.out.join('\n'));
  const s = p.state();
  assert.deepEqual(s.failed, [], p.out.join('\n'));
  assert.ok(s.done.includes('plans') && s.done.includes('rules'), JSON.stringify(s.done));
  assert.ok(s.skipped?.some((x) => x.step === 'plans' && /program-overview/.test(x.reason) && /no Task headings/.test(x.reason)), JSON.stringify(s.skipped));
  assert.ok(openStore(p.ctx).readKind('ticket', { defaults: false }).length > 0, 'the valid plan still became tickets');
});

test('a re-run changes nothing: every file is byte-equal', async () => {
  const p = project();
  await p.go();
  const before = snapshot(p.root);
  assert.equal(await p.go(), 0);
  assert.deepEqual([...snapshot(p.root)], [...before]);
  // every step again, from the first: still byte-equal (no random names, no build timestamps)
  assert.equal(await p.go({ from: 'detect' }), 0);
  const after = snapshot(p.root);
  for (const [f, h] of before) assert.equal(after.get(f), h, f);
  assert.deepEqual([...after.keys()], [...before.keys()]);
});

test('a run killed after history resumes at the next step', async () => {
  const p = project();
  p.hooks.afterStep = (s) => { if (s === 'history') throw new Error('killed'); };
  await assert.rejects(p.go(), /killed/);
  assert.deepEqual(p.state().done, ['detect', 'scan', 'census', 'history']);
  assert.ok(fs.existsSync(path.join(p.dir, 'cache', 'git.jsonl')));
  p.hooks.afterStep = (s) => { p.out.push(`ran ${s}`); };
  p.out.length = 0;
  assert.equal(await p.go(), 0);
  const ran = p.out.filter((l) => l.startsWith('ran ')).map((l) => l.slice(4));
  assert.equal(ran[0], 'docs');
  assert.ok(!ran.includes('detect') && !ran.includes('scan') && !ran.includes('history'));
  assert.equal(p.state().done.at(-1), 'report');
});

test('--from reruns from the named step; --skip leaves a step out', async () => {
  const p = project();
  await p.go({ skip: ['docs-build'] });
  // the refresh after the fetch step also writes the git-ignored live documents, so the directory may exist; the step itself is what --skip leaves out
  assert.ok(!p.state().done.includes('docs-build'));
  p.out.length = 0;
  await p.go({ from: 'docs-build' });
  assert.ok(p.state().done.includes('docs-build'));
});

test('with no network fetch is recorded as skipped and the rest completes', async () => {
  const p = project({ runner: offline });
  assert.equal(await p.go(), 0);
  const s = p.state();
  assert.deepEqual(s.failed, [], p.out.join('\n'));
  assert.ok(s.skipped?.some((x) => x.step === 'fetch'));
  assert.ok(s.done.includes('map') && s.done.includes('report'));
  assert.ok(!fs.existsSync(path.join(p.dir, 'cache', 'jira.jsonl')));
  const d = p.data.at(-1) as { gaps: string[]; questions: { id: string }[] };
  assert.ok(d.gaps.includes('no tracker access'));
  assert.ok(d.questions.some((q) => q.id === 'tracker-access'));
});

test('a tenant-only jira block (what `setup connect` commits: the query lives in the alias) with a fetch that worked is not reported as no tracker access', async () => {
  const p = project({ config: { jira: { tenant: 'acme' } } });
  assert.equal(await p.go(), 0);
  assert.ok(p.state().done.includes('fetch'), p.out.join('\n'));
  assert.ok(fs.existsSync(path.join(p.dir, 'cache', 'jira.jsonl')));
  const d = p.data.at(-1) as { gaps: string[]; questions: { id: string }[] };
  assert.ok(!d.gaps.some((g) => g.startsWith('no tracker access')), d.gaps.join('|'));
  assert.ok(!d.questions.some((q) => q.id === 'tracker-access'));
});

test('--no-fetch skips the tracker without a request', async () => {
  let calls = 0;
  const p = project({ runner: async () => { calls++; return { code: 1, out: '', err: '' }; } });
  await p.go({ 'no-fetch': true });
  assert.equal(calls, 0);
  assert.ok(p.state().skipped?.some((x) => x.step === 'fetch' && x.reason === 'no-fetch'));
});

test('check findings from an unreadable file are the step finding, not a failure; the later steps run and a retry resumes there', { skip: NO_POSIX }, async () => {
  const p = project();
  fs.chmodSync(path.join(p.root, 'docs', 'requirements.md'), 0o000); // unreadable: ingest requirements fails
  await p.go();
  const s = p.state();
  assert.deepEqual(s.failed, [], JSON.stringify(s.failed)); // the unreadable file is unaccounted in the census: check exits 1, which is its answer about the plan, not a failed step
  assert.ok(p.out.some((l) => /^check: ok \(.*census file\(s\) unaccounted/.test(l)), p.out.join('\n'));
  assert.ok(s.done.includes('build') && s.done.includes('map'));
  assert.ok(s.done.includes('plans'));
  assert.ok(s.skipped?.some((x) => x.step === 'docs' && /unaccounted/.test(x.reason)), JSON.stringify(s.skipped));
  fs.chmodSync(path.join(p.root, 'docs', 'requirements.md'), 0o644);
  fs.writeFileSync(path.join(p.root, 'docs', 'requirements.md'), fx('ingest', 'requirements.md'));
  p.out.length = 0;
  await p.go({ from: 'census' });
  assert.deepEqual(p.state().failed, []);
  assert.ok(readNodeKind(p.ctx, 'requirement').length >= 4);
});

test('a shallow clone ends with the gap `shallow clone` and no module facts', async () => {
  const p = project({ shallow: true });
  assert.equal(await p.go(), 0);
  const d = p.data.at(-1) as { gaps: string[] };
  assert.ok(d.gaps.includes('shallow clone'), d.gaps.join('|'));
  assert.equal(loadExtras(p.ctx).modules.length, 0);
  assert.ok(p.state().skipped?.some((x) => x.step === 'history'));
  assert.ok(p.state().done.includes('report'));
});

test('a schedule owner with no person node is a gap that names the fix', async () => {
  const p = project();
  await p.go();
  const st = openStore(p.ctx); st.writeKind('schedule', [...st.readKind('schedule', { defaults: false }), { key: 'ZZ-1', owner: 'zoe-nobody', sprint: 1 }], { precheck: false });
  await p.go();
  const gaps = (p.data.at(-1) as { gaps: string[] }).gaps;
  assert.ok(gaps.includes('schedule owners without a person node: 1; plangraph record link person --from-owners adds them'), gaps.join('|'));
});

test('the gap report is deterministic, sorted and lists the unknowns', async () => {
  const a = project(), b = project();
  await a.go(); await b.go();
  assert.deepEqual((a.data.at(-1) as { gaps: string[] }).gaps, (b.data.at(-1) as { gaps: string[] }).gaps);
  const gaps = (a.data.at(-1) as { gaps: string[] }).gaps;
  assert.deepEqual(gaps, [...gaps].sort());
  assert.deepEqual(a.out.filter((l) => l.startsWith('- ')), gaps.map((g) => `- ${g}`));
  assert.ok(gaps.some((g) => g.startsWith('unmapped authors')), gaps.join('|'));
  const noOwners = project(); fs.rmSync(path.join(noOwners.root, 'CODEOWNERS')); noOwners.repo.git('add', '-A');
  await noOwners.go();
  assert.ok((noOwners.data.at(-1) as { gaps: string[] }).gaps.includes('no CODEOWNERS'));
});

test('the run writes only inside the graph directory, cache/ and docs.out (plus the docs.out ignore line)', async () => {
  const p = project();
  const before = snapshot(p.root);
  await p.go();
  const after = snapshot(p.root);
  for (const [f, h] of after) {
    if (before.get(f) === h) continue;
    assert.ok(f.startsWith('.plangraph/') || f.startsWith('docs/plangraph/') || f === '.gitignore', `unexpected write: ${f}`);
  }
  for (const f of before.keys()) assert.ok(after.has(f), `removed: ${f}`);
  assert.deepEqual(fs.readdirSync(path.join(p.root, '.plangraph', '.txn')).filter((n) => n !== 'lock'), [], 'no transaction left behind');
});

test('a tracker larger than the fetch caps is capped, reported, and the run completes', async () => {
  const p = project({ runner: bigTracker(1200), config: { fetch: { max_items: 300 } } });
  assert.equal(await p.go(), 0, p.out.join('\n'));
  assert.equal(p.state().capped, true);
  assert.ok((p.data.at(-1) as { gaps: string[] }).gaps.includes('tracker history beyond the fetch caps'));
  assert.ok(p.state().done.includes('report'));
  assert.equal(openStore(p.ctx).readKind('ticket', { defaults: false }).some((t) => String(t.key).startsWith('BIG-')), false, 'tracker history never becomes committed nodes');
});

test('a 20,000-ticket tracker is capped, reported and still completes', { skip: !process.env.CI_SLOW }, async () => {
  const p = project({ runner: bigTracker(20000), config: { fetch: { max_items: 5000 } } });
  assert.equal(await p.go(), 0);
  assert.equal(p.state().capped, true);
  assert.ok((p.data.at(-1) as { gaps: string[] }).gaps.includes('tracker history beyond the fetch caps'));
  assert.ok(p.state().done.includes('report'));
});

const SPEC_TABLE = (id: string): string => `# ${id} spec\n\n## 8. Criterios de aceptación\n\n| Id | Criterio | Historia |\n| --- | --- | --- |\n| CA1 | El sistema guarda el registro. | H1 |\n| CA2 | El sistema avisa al usuario. | H1 |\n`;
const TINY_PLAN = (n: number): string => `# Tiny ${n} Implementation Plan\n\n### Task 1: Work ${n}\n\n**Files:**\n- Create: \`src/t${n}.ts\`\n`;

test('takeover ingests every markdown file of docs/specs as a requirements document', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/specs/beta.md': SPEC_TABLE('beta') } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  const refs = readNodeKind(p.ctx, 'requirement').filter((n) => typeof n.ref === 'string');
  assert.equal(refs.length, 4, 'two specs, two criteria each, no collision between the two CA1');
  assert.deepEqual(p.state().failed, []);
});

test('a spec file with no criteria adds no criterion', async () => {
  const p = project({ files: { 'docs/specs/README.md': '# Specs\n\nThis folder holds the specs.\n', 'docs/specs/alpha.md': SPEC_TABLE('alpha') } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.equal(readNodeKind(p.ctx, 'requirement').filter((n) => typeof n.ref === 'string').length, 2);
});

test('takeover ingests more than 50 plans', async () => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 55; i++) files[`docs/superpowers/plans/2026-11-2${i % 10}-tiny-${String(i).padStart(2, '0')}.md`] = TINY_PLAN(i);
  const p = project({ files });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  const epics = openStore(p.ctx).readKind('ticket', { defaults: false }).filter((t) => /^sp:[^/]*tiny-/.test(String(t.key)) && !String(t.key).includes('/'));
  assert.equal(epics.length, 55);
});

test('a cap on plans and on requirement documents is reported, never silent', async () => {
  const files: Record<string, string> = { 'docs/specs/a.md': SPEC_TABLE('a'), 'docs/specs/b.md': SPEC_TABLE('b'), 'docs/specs/c.md': SPEC_TABLE('c') };
  for (let i = 1; i <= 5; i++) files[`docs/superpowers/plans/2026-11-2${i}-tiny-${i}.md`] = TINY_PLAN(i);
  const p = project({ files });
  (p.hooks as { caps?: object }).caps = { docs: 2, plans: 3 };
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  const sk = p.state().skipped ?? [];
  assert.ok(sk.some((x) => x.step === 'plans' && /3 more plan\(s\) not read \(cap 3\)/.test(x.reason)), JSON.stringify(sk));
  assert.ok(sk.some((x) => x.step === 'docs' && /2 more requirement document\(s\) not read \(cap 2\)/.test(x.reason)), JSON.stringify(sk));
});

const COVER_PLAN = '# Cover Implementation Plan\n\n**Spec:** docs/specs/alpha.md\n\n### Task 1: Save\n\n**Spec coverage:** CA1\n\n### Task 2: Notify\n\n**Covers:** CA2\n\n**Files:**\n- Create: `src/n.ts`\n';

test('a full run links plan tasks to criteria and prints the trace summary', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/superpowers/plans/2026-11-25-cover.md': COVER_PLAN } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.ok(p.out.some((l) => /^trace: ok \(traced 2 link\(s\), 0 unresolved, 0 ambiguous; covered 2 of 2 requirement\(s\)\)$/.test(l)), p.out.join('\n'));
  const links = openStore(p.ctx).readKind('link', { defaults: false }).filter((l) => l.rel === 'satisfies');
  assert.equal(links.length, 2);
});

test('trace is skipped when there are no criteria', async () => {
  const p = project();
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.ok((p.state().done as string[]).includes('trace'));
  assert.equal(openStore(p.ctx).readKind('link', { defaults: false }).filter((l) => l.rel === 'satisfies').length, 0);
});

test('a checkpoint written before the trace step existed resumes and runs it', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/superpowers/plans/2026-11-25-cover.md': COVER_PLAN } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  const f = path.join(p.dir, 'cache', 'takeover.json'), j = JSON.parse(fs.readFileSync(f, 'utf8')) as { done: string[] };
  j.done = j.done.filter((s) => s !== 'trace' && s !== 'history-reqs' && s !== 'identities' && s !== 'build' && s !== 'check' && s !== 'map' && s !== 'docs-build' && s !== 'report');
  fs.writeFileSync(f, JSON.stringify(j));
  p.out.length = 0;
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.ok(p.out.some((l) => l.startsWith('trace: ok')), p.out.join('\n'));
});

test('--skip trace leaves no coverage links', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/superpowers/plans/2026-11-25-cover.md': COVER_PLAN } });
  assert.equal(await p.go({ 'no-fetch': true, skip: ['trace'] }), 0, p.out.join('\n'));
  assert.equal(openStore(p.ctx).readKind('link', { defaults: false }).filter((l) => l.rel === 'satisfies').length, 0);
});

// ---- the document readers wired into takeover (census, classifier kinds, history-reqs) ----
const REGISTER = '# Decisiones pendientes\n\n| Id | Pendiente | Estado |\n| --- | --- | --- |\n| TES-01 | Definir el plazo de retención | OPEN-OWNER |\n| TES-02 | Elegir el proveedor de correo | RESOLVED |\n';
const ERRATA_DOC = '# Fe de erratas\n\n| ID | Línea de la especificación | Corrección |\n|---|---|---|\n| E1 | alpha.md:7 | CA1 dice "guarda el registro"; debe decir "guarda el registro y lo confirma" |\n';
const RULES_DOC = '# Reglas de implementación\n\n- Todo contenido público debe estar en español neutro.\n- Every new tool needs its entry in `src/core/store.ts` (the test fails if missing).\n';
const DECISIONS_MADE = '# Decisiones tomadas\n\n## Decisión\n\nLa lista de abajo es el registro.\n\n| ID | Decisión | Estado | Fuente |\n|---|---|---|---|\n| K1 | Retener el registro | Aceptada | alpha.md:7 CA1 |\n';
const RULE_PLAN = '# Rule Implementation Plan\n\n### Task 1: Store\n\n**Files:**\n- Modify: `src/core/store.ts`\n';
const WIRED = { 'docs/superpowers/plans/2026-11-26-rules.md': RULE_PLAN, 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/decisiones-pendientes.md': REGISTER, 'docs/errata.md': ERRATA_DOC, 'AGENTS.md': RULES_DOC, 'docs/decisions-made.md': DECISIONS_MADE };
const cfgOf = (dir: string): { documents?: { path: string; kind: string }[] } => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));

test('the classifier kinds reach their readers: requirements, decisions, registers, errata and rules', async () => {
  const p = project({ files: WIRED });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.deepEqual(p.state().failed, [], p.out.join('\n'));
  assert.deepEqual(p.state().done, STEP_ORDER);
  assert.ok(readNodeKind(p.ctx, 'requirement').some((n) => n.ref === 'CA1'), 'requirements');
  assert.ok(readNodeKind(p.ctx, 'decision').some((n) => n.ref === 'K1'), 'decisions-made list');
  assert.ok(readNodeKind(p.ctx, 'decision').length >= 2, 'the ADR and the decisions-made list');
  assert.deepEqual(openStore(p.ctx).readKind('openitem', { defaults: false }).filter((r) => r.kind === 'register').map((r) => r.key).sort(), ['TES-01', 'TES-02'], 'register');
  assert.ok(readNodeKind(p.ctx, 'finding').some((n) => n.kind === 'conflict'), 'errata');
  assert.ok(readNodeKind(p.ctx, 'requirement').some((n) => n.scope === 'cross-cutting'), 'rules');
  assert.ok(fs.existsSync(path.join(p.dir, 'cache', 'req-history.json')), 'history-reqs');
  assert.ok(p.out.includes('unaccounted: 0'), p.out.join('\n'));
  assert.ok(p.out.some((l) => /^census: \d+ file\(s\)/.test(l)), 'the census table is printed');
  const d = p.data.at(-1) as { gaps: string[]; questions: { id: string; text: string }[] };
  assert.ok(d.gaps.some((g) => /^errata corrections open: \d+$/.test(g)), d.gaps.join('|'));
  assert.ok(d.gaps.includes('open register items: 1'), d.gaps.join('|'));
  assert.equal(d.questions.filter((q) => q.id === 'conflicts').length, 1);
  assert.match(d.questions.find((q) => q.id === 'conflicts')?.text ?? '', /possible conflict\(s\) to review \(leads, not facts\): plangraph status --findings conflict$/);
});

test('the documents key is written on the first takeover only and never overwritten', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const first = cfgOf(p.dir);
  assert.ok(first.documents?.some((e) => e.path === 'docs/decisiones-pendientes.md' && e.kind === 'openitems'), JSON.stringify(first.documents));
  assert.ok(first.documents?.some((e) => e.path === 'AGENTS.md' && e.kind === 'rules'));
  const owner = [{ path: 'docs/decisiones-pendientes.md', kind: 'openitems' }];
  fs.writeFileSync(path.join(p.dir, 'config.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(p.dir, 'config.json'), 'utf8')), documents: owner }));
  assert.equal(await p.go({ 'no-fetch': true, from: 'detect' }), 0, p.out.join('\n'));
  assert.deepEqual(cfgOf(p.dir).documents, owner, 'the owner correction survives a second run');
});

test('a second takeover leaves the whole graph identical', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const before = snapshot(p.root);
  assert.equal(await p.go({ 'no-fetch': true, from: 'detect' }), 0, p.out.join('\n'));
  const after = snapshot(p.root);
  for (const [f, h] of before) assert.equal(after.get(f), h, f);
  assert.deepEqual([...after.keys()], [...before.keys()]);
});

test('a checkpoint with the old step list resumes and reads the decisions, registers, errata and rules it never read', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true, skip: ['census', 'docs', 'rules', 'history-reqs'] }); // the old build: those readers did not exist
  assert.equal(readNodeKind(p.ctx, 'finding').length, 0);
  const f = path.join(p.dir, 'cache', 'takeover.json'), j = JSON.parse(fs.readFileSync(f, 'utf8')) as { done: string[]; steps?: string; failed: { step: string; reason: string }[] };
  delete j.steps; // an old checkpoint has no signature, and says docs is done
  j.done = ['detect', 'scan', 'history', 'docs', 'plans', 'fetch', 'links', 'trace', 'identities', 'build', 'check', 'map', 'docs-build', 'report', 'registers-old'];
  j.failed.push({ step: 'retired-step', reason: 'x' });
  fs.writeFileSync(f, JSON.stringify(j));
  p.out.length = 0;
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.ok(p.out.some((l) => l === 'census: ok'), p.out.join('\n'));
  assert.deepEqual(p.state().done, STEP_ORDER);
  assert.deepEqual(p.state().failed, []);
  assert.ok(readNodeKind(p.ctx, 'decision').some((n) => n.ref === 'K1'), 'decision');
  assert.equal(openStore(p.ctx).readKind('openitem', { defaults: false }).filter((r) => r.kind === 'register').length, 2, 'register');
  assert.ok(readNodeKind(p.ctx, 'finding').some((n) => n.origin === 'erratum'), 'errata');
  assert.ok(readNodeKind(p.ctx, 'requirement').some((n) => n.scope === 'cross-cutting'), 'rule');
});

test('rules link to the tasks that touch their files on the first takeover, and a second takeover changes nothing', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const links = (): number => readNodeKind(p.ctx, 'requirement').filter((n) => n.scope === 'cross-cutting').reduce((n, r) => n + (Array.isArray(r.links) ? (r.links as { rel: string; to_type?: string }[]).filter((l) => l.rel === 'affects' && l.to_type === 'ticket').length : 0), 0);
  assert.ok(links() > 0, 'a rule to task affects link after the first run');
  const first = links(), before = snapshot(p.root);
  await p.go({ 'no-fetch': true, from: 'detect' });
  assert.equal(links(), first);
  const after = snapshot(p.root);
  for (const [f, h] of before) assert.equal(after.get(f), h, f);
});

test('after a full takeover `maintain build` and `check` exit 0: no link without its types', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const { commands: planCmds } = await import('../src/commands/plan.ts'), { commands: queryCmds } = await import('../src/commands/queries.ts');
  const fresh = () => { const lines: string[] = []; return { lines, ctx: makeContext({ cwd: p.root, env: (p.ctx as { env: Record<string, string | undefined> }).env, now: () => NOW, io: { out: (l) => lines.push(l), err: (l) => lines.push(l), data: () => {} } }) }; };
  for (const [cmds, name] of [[planCmds, 'maintain build'], [queryCmds, 'check']] as const) {
    const f = fresh();
    assert.equal(await (cmds[name] as unknown as { run: (c: never, a: never) => Promise<number> }).run(f.ctx as never, { values: {}, positionals: [] } as never), 0, `${name}: ${f.lines.join('\n')}`);
  }
});

test('census marks decisions, errata and rules as mined: no false gap, and a failed census is not trusted by docs', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const rows = (JSON.parse(fs.readFileSync(path.join(p.dir, 'cache', 'census.json'), 'utf8')) as { rows: { path: string; role: string; mined: boolean }[] }).rows;
  for (const role of ['decision', 'errata', 'rule', 'register', 'spec']) assert.ok(rows.filter((r) => r.role === role).every((r) => r.mined) && rows.some((r) => r.role === role), role);
  const gaps = (p.data.at(-1) as { gaps: string[] }).gaps;
  assert.ok(!gaps.some((g) => /^documents indexed but not mined: .*\b(decision|errata|rule|register|spec)\b/.test(g)), gaps.join('|'));
  const q = project({ files: WIRED });
  await q.go({ 'no-fetch': true, skip: ['census'] });
  assert.ok(q.state().skipped?.some((x) => x.step === 'docs' && /^no census/.test(x.reason)), JSON.stringify(q.state().skipped));
  assert.ok((q.data.at(-1) as { gaps: string[] }).gaps.some((g) => g.startsWith('docs: no census')));
});

test('the report counts errata corrections and possible conflicts apart and never calls a lead a decision', async () => {
  const p = project({ files: WIRED });
  await p.go({ 'no-fetch': true });
  const d = p.data.at(-1) as { gaps: string[]; questions: { id: string; text: string }[] };
  assert.ok(d.gaps.some((g) => /^errata corrections open: [1-9]/.test(g)), d.gaps.join('|'));
  const q = d.questions.find((x) => x.id === 'conflicts');
  assert.match(q?.text ?? '', /^\d+ errata correction\(s\) to apply to the plan and \d+ possible conflict\(s\) to review \(leads, not facts\): plangraph status --findings conflict$/);
  assert.ok(!/decision/.test(q?.text ?? ''));
});

test('a failed command prints its step and exit code in the reason, and its output only fenced', async () => {
  const p = project();
  fs.chmodSync(path.join(p.root, 'docs', 'requirements.md'), 0o000);
  await p.go({ 'no-fetch': true });
  fs.chmodSync(path.join(p.root, 'docs', 'requirements.md'), 0o644);
  for (const f of p.state().failed) assert.match(f.reason, /^[\w -]+ exited \d+$/);
});

test('history-reqs is skipped with a plain reason when no criteria exist and on a shallow clone', async () => {
  const a = project();
  await a.go({ 'no-fetch': true });
  assert.ok(a.state().skipped?.some((x) => x.step === 'history-reqs' && x.reason === 'no criteria'), JSON.stringify(a.state().skipped));
  const b = project({ shallow: true, files: WIRED });
  await b.go({ 'no-fetch': true });
  assert.ok(b.state().skipped?.some((x) => x.step === 'history-reqs' && x.reason === 'shallow clone'), JSON.stringify(b.state().skipped));
});

// ---- real document shapes: a generated decisions-made list, an errata table inside a register, rule rows that are not "requirements without tasks" ----
const GEN_DECISIONS = '# Decisiones tomadas\n\nGenerado por `scripts/decisions.mjs`; no se edita a mano.\nTotal: 2.\n\n## alpha (2)\n\n- [L40](specs/alpha.md#L40) **Retención.** ¿Cuánto? **Decisión tomada K7 (alpha):** treinta días, ver CA1.\n- [L52](specs/alpha.md#L52) **Aviso.** ¿Quién avisa? **Decisión tomada:** el sistema.\n';
const MIXED_REGISTER = '# Decisiones pendientes: registro\n\n| Id | Pendiente | Estado |\n| --- | --- | --- |\n| R-Q1 | Definir el plazo de retención | OPEN-OWNER |\n| TES-02 | Elegir el proveedor de correo | RESOLVED |\n\n## Errors found\n\n| # | Where | Wrong | Correct (source) |\n|---|---|---|---|\n| E1 | **Built code** `src/core/rules.ts:12`, alpha CA2 | texto malo | texto bueno (fuente) |\n| E2 | K7 (decisions doc), alpha-spec | otro malo | otro bueno |\n\nCA1 de alpha contradice la decisión K7.\n';
const REAL = { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/decisiones-tomadas.md': GEN_DECISIONS, 'docs/decisiones-pendientes.md': MIXED_REGISTER, 'AGENTS.md': RULES_DOC };

test('real shapes: a generated list gives one decision per entry, a register holds an errata table, rules are not gaps', async () => {
  const p = project({ files: REAL });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.deepEqual(p.state().failed, [], p.out.join('\n'));
  const ds = readNodeKind(p.ctx, 'decision').filter((d) => d.source === 'docs/decisiones-tomadas.md');
  assert.equal(ds.length, 2, 'one per bullet, although the file header says generated');
  assert.deepEqual(ds.map((d) => d.ref ?? 'none').sort(), ['K7', 'none']);
  const reqs = readNodeKind(p.ctx, 'requirement'), ca1 = reqs.find((r) => r.ref === 'CA1' && String(r.source).includes('alpha'));
  assert.deepEqual(((ds.find((d) => d.ref === 'K7') as { links?: Array<{ to: string }> }).links ?? []).map((l) => l.to), [String(ca1?.id)]);
  assert.deepEqual(openStore(p.ctx).readKind('openitem', { defaults: false }).filter((r) => r.kind === 'register').map((r) => r.key).sort(), ['R-Q1', 'TES-02']);
  const fs2 = readNodeKind(p.ctx, 'finding');
  assert.deepEqual(fs2.map((n) => `${n.ref}:${n.origin}:${n.state}`).sort(), ['E1:erratum:open', 'E2:erratum:open'], 'tables only from the register: no heuristic lead from its prose');
  const e2 = fs2.find((n) => n.ref === 'E2') as { links?: Array<{ to: string; to_type: string }> };
  assert.deepEqual((e2.links ?? []).map((l) => [l.to_type, l.to]), [['decision', String(ds.find((d) => d.ref === 'K7')?.id)]]);
  const d = p.data.at(-1) as { gaps: string[] };
  assert.ok(d.gaps.includes('errata corrections open: 2'), d.gaps.join('|'));
  const rules = new Set(reqs.filter((r) => r.scope === 'cross-cutting').map((r) => r.id)), want = (await import('../lib/extras.ts')).loadExtras(p.ctx).requirements.filter((q) => q.status !== 'dropped' && q.satisfiedBy.length === 0 && !rules.has(q.id)).length;
  assert.ok(rules.size > 0 && want > 0);
  assert.ok(d.gaps.includes(`requirements without tasks: ${want}`), `the criteria, not the ${rules.size} rule(s): ${d.gaps.join('|')}`);
  const before = snapshot(p.root);
  assert.equal(await p.go({ 'no-fetch': true, from: 'detect' }), 0, p.out.join('\n'));
  const after = snapshot(p.root);
  for (const [f, h] of before) assert.equal(after.get(f), h, f);
});

// ---- config shapes: takeover runs the readers as commands, so config.json `decisions` reaches each of them ----
const CFG_LIST = '# Decisiones tomadas\n\n1. [x](specs/alpha.md#sec-a) **Retención.** ¿Cuánto? **Resuelto DR.3 (beta):** treinta días, ver CA1.\n';
test('takeover: a decisions.id_pattern, entry_pattern and answer_marker override changes what is read; without it the list is not read as one', async () => {
  const files = { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/decisiones-tomadas.md': CFG_LIST };
  const on = project({ files, config: { decisions: { id_pattern: 'DR\\.\\d+', entry_pattern: '^\\d+\\.\\s+\\[[^\\]]+\\]\\(([^)\\s]{1,300})\\)', answer_marker: ['Resuelto'] } } });
  assert.equal(await on.go({ 'no-fetch': true }), 0, on.out.join('\n'));
  assert.deepEqual(on.state().failed, [], on.out.join('\n'));
  const d = readNodeKind(on.ctx, 'decision').find((n) => n.ref === 'DR.3') as { status?: string; spec_line?: string; links?: Array<{ to: string }> } | undefined;
  assert.equal(d?.status, 'accepted'); assert.equal(d?.spec_line, 'docs/specs/alpha.md#sec-a');
  assert.equal(d?.links?.length, 1);
  const off = project({ files, config: { decisions: {} } });
  assert.equal(await off.go({ 'no-fetch': true }), 0, off.out.join('\n'));
  const mine = (q: typeof on) => readNodeKind(q.ctx, 'decision').filter((n) => n.source === 'docs/decisiones-tomadas.md');
  // the file is not a list for the defaults, so it goes to the ADR reader: one ADR-shaped node at most, never a list entry (no id, no cite, no link)
  assert.equal(mine(off).filter((n) => n.ref !== undefined || n.spec_line !== undefined || n.links !== undefined).length, 0, 'the defaults read no list entry from the numbered list');
  assert.equal(mine(on).filter((n) => n.ref === 'DR.3' && Array.isArray(n.links)).length, 1, 'with the override it reads the entry');
});

test('takeover: a plain index of links in a file the classifier calls decisions is not read as a decisions list', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/decisiones-tomadas.md': '# Decisiones tomadas\n\n- [Alpha](specs/alpha.md) el spec alpha\n- [Beta](specs/beta.md) el spec beta\n' }, config: { decisions: {} } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.ok(!readNodeKind(p.ctx, 'decision').some((n) => typeof n.spec_line === 'string' && n.source === 'docs/decisiones-tomadas.md'), 'no list entries');
});
test('takeover: a bad decisions.id_pattern is named once, however many commands read it', async () => {
  const p = project({ files: { 'docs/specs/alpha.md': SPEC_TABLE('alpha'), 'docs/decisiones-tomadas.md': CFG_LIST, 'docs/errata.md': '# Errata\n\n| ID | Dónde | Incorrecto | Correcto |\n|---|---|---|---|\n| E1 | alpha CA1 | x | y |\n' }, config: { decisions: { id_pattern: 7 } } });
  assert.equal(await p.go({ 'no-fetch': true }), 0, p.out.join('\n'));
  assert.equal(p.out.filter((l) => l === 'BAD_CONFIG decisions.id_pattern').length, 1, p.out.join('\n'));
});
