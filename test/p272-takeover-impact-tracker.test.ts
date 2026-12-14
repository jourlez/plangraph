// 2.7.2: after `setup takeover` every ticket carries the requirement baseline (`record fingerprints --reqs`: the criteria stamp alone, audit
// freshness untouched), and `check --stale --impact` without any stamp exits 1 and names that command; a takeover that prunes a superseded
// run file says so; `setup doctor` and `ingest fetch` read one Jira decision and the one that cannot fetch names the fix; `ingest saved
// --sys jira` reads the snapshot `ingest jira pull --out` writes, and the pull says where sprint and story points come from.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { made } from './helpers/cli-fixture.ts';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import type { Exec, FetchLike } from '../lib/jira.ts';
import { trust } from '../lib/fetch/trust.ts';
import { openStore } from '../lib/planstore.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '', n = 0;
const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), PLANGRAPH_CONFIG_DIR: path.join(BASE, 'cfg'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', ...extra });
const run = (cwd: string, args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(extra), encoding: 'utf8', timeout: 300000 });
const ok = (cwd: string, args: string[]) => { const r = run(cwd, args); assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}${r.stderr}`); return r.stdout; };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const refsOf = (root: string): Array<Record<string, unknown>> => openStore({ dir: path.join(root, '.plangraph'), root }).readKind('ref', { defaults: false }) as Array<Record<string, unknown>>;
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-p272x-'))); for (const d of ['home', 'data', 'cfg']) fs.mkdirSync(path.join(BASE, d), { mode: 0o700 }); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** A style-b project ingested by hand (requirements, plan, trace), with no `record fingerprints`: refs rows without any stamp. */
function unstamped(): string {
  const p = styleProject('b'), d = p.root;
  ok(d, ['setup', 'init']);
  writeStyleConfig(d, p.config);
  ok(d, ['ingest', 'requirements', ...p.specs]);
  for (const pl of p.plans) ok(d, ['ingest', 'plan', pl, '--ledger', 'none']);
  ok(d, ['maintain', 'build']); ok(d, ['ingest', 'trace']); ok(d, ['maintain', 'build']);
  return d;
}

test('item 1: check --stale --impact with no criteria stamp exits 1 and names record fingerprints --reqs', () => {
  const d = unstamped();
  const r = run(d, ['check', '--stale', '--impact']);
  assert.equal(r.status, 1, `no stamp: the question cannot be answered, never an all-clear\n${r.stdout}${r.stderr}`);
  assert.ok(r.stdout.includes('impact: no ticket has a criteria stamp yet, so changed requirements cannot be told apart: run plangraph record fingerprints --reqs first (it stamps the requirement baseline only; audit freshness is unchanged)'), r.stdout);
});

test('item 1: record fingerprints --reqs stamps only fp_reqs on rows without one, idempotent, audit freshness unchanged', () => {
  const d = unstamped();
  const staleBefore = ok(d, ['check', '--stale']).split('\n')[0] as string, before = refsOf(d);
  assert.ok(before.length > 0 && before.every((r) => r.fp_reqs === undefined), 'the fixture has refs rows without a criteria stamp');
  const out = ok(d, ['record', 'fingerprints', '--reqs']);
  assert.match(out, new RegExp(`^criteria stamp added to ${before.length} ticket\\(s\\) at [0-9a-f]{7,40} \\(ref HEAD\\), 0 already stamped; audit freshness unchanged; run \`plangraph maintain build\`$`, 'm'));
  const afterRows = refsOf(d);
  assert.ok(afterRows.every((r) => r.fp_reqs !== undefined), 'every row has its criteria stamp');
  const strip = (rows: Array<Record<string, unknown>>) => rows.map(({ fp_reqs: _x, ...rest }) => rest);
  assert.deepEqual(strip(afterRows), strip(before), 'nothing but the stamp changed (no audited_at, no fingerprint of the audit inputs)');
  ok(d, ['maintain', 'build']);
  assert.equal(ok(d, ['check', '--stale']).split('\n')[0], staleBefore, 'the tickets that needed re-audit still do');
  const again = ok(d, ['record', 'fingerprints', '--reqs']);
  assert.match(again, /^criteria stamp added to 0 ticket\(s\) at [0-9a-f]{7,40} \(ref HEAD\), \d+ already stamped; audit freshness unchanged$/m);
  assert.deepEqual(refsOf(d), afterRows, 'a second run changes nothing: an existing stamp is never overwritten');
  const imp = run(d, ['check', '--stale', '--impact']);
  assert.equal(imp.status, 0, imp.stdout + imp.stderr);
  assert.ok(imp.stdout.includes('impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'), imp.stdout);
});

test('item 1 and 2: takeover stamps the requirement baseline before build, and names the run files it pruned', () => {
  const p = styleProject('b'), d = p.root, plan = path.join(d, p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('---\n', '## Global Constraints\n\n- Every export is UTF-8.\n- No export holds a password.\n\n---\n'));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'constraints');
  const first = run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /^baseline: ok \(requirement baseline by record fingerprints --reqs: criteria stamp added to [1-9]\d* ticket\(s\), 0 already stamped; audit freshness unchanged\)$/m);
  assert.ok(first.stderr.indexOf(': baseline') < first.stderr.indexOf(': build'), 'the stamps are written before the index is built');
  const imp = run(d, ['check', '--stale', '--impact']);
  assert.equal(imp.status, 0, imp.stdout + imp.stderr);
  assert.ok(imp.stdout.includes('impact: no requirement changed since the tickets were last stamped'), imp.stdout);
  // the committed findings run file is replaced by one named after the new content when the plan's constraints change
  const runFiles = (): string[] => { const r = path.join(d, '.plangraph', 'runs', 'findings'); return fs.readdirSync(r).flatMap((m) => fs.readdirSync(path.join(r, m)).map((f) => `${m}/${f}`)); };
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'takeover');
  const [old] = runFiles(); assert.equal(runFiles().length, 1);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('- No export holds a password.\n', '- No export holds a password.\n- An export names its owner.\n'));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'one more constraint');
  const again = run(d, ['setup', 'takeover', '--no-fetch', '--redo']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /^plans: ok \(pruned 1 finding file\(s\), superseded: every row is in the current file\)$/m);
  assert.ok(!runFiles().includes(old as string));
  assert.ok(git(d, 'status', '--short').includes(` D .plangraph/runs/findings/${old}`), 'the deletion the line explains');
  assert.match(again.stdout, /^baseline: ok \(requirement baseline by record fingerprints --reqs: criteria stamp added to 0 ticket\(s\), [1-9]\d* already stamped; audit freshness unchanged\)$/m, 'a rerun never overwrites the baseline');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'takeover again');
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('- An export names its owner.\n', ''));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'one constraint less');
  const third = run(d, ['setup', 'takeover', '--no-fetch', '--redo']);
  assert.match(third.stdout, /^plans: ok \(pruned 1 finding file\(s\), 1 row\(s\) dropped\)$/m, 'a row the new file does not hold is counted, never called superseded');
});

/** A git repository with an empty committed jira block and a committed site and query (no jira.tenant alias named), plus an alias approved here. */
function jiraRepo(): string {
  const d = path.join(BASE, `j${++n}`); fs.mkdirSync(d); git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', 'init');
  ok(d, ['setup', 'init']);
  const cfgFile = path.join(d, '.plangraph', 'config.json'), cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
  const site = { base_url: 'https://example.atlassian.net', auth: { mode: 'site-token' }, jql: 'project = X' };
  fs.writeFileSync(cfgFile, `${JSON.stringify({ ...cfg, jira: site }, null, 2)}\n`);
  const common = fs.realpathSync.native(path.resolve(d, git(d, 'rev-parse', '--git-common-dir').trim())), key = crypto.createHash('sha256').update(common).digest('hex');
  fs.writeFileSync(path.join(BASE, 'cfg', 'jira-sites.json'), JSON.stringify({ sites: { 'example.atlassian.net': { token_env: 'JIRA_TOKEN_T', email_env: 'JIRA_EMAIL_T' } }, aliases: { work: { ...site, repos: [key] } } }), { mode: 0o600 });
  return d;
}

test('item 3: setup doctor and ingest fetch read one decision; both name the command that makes the fetch read the site', () => {
  const d = jiraRepo();
  const fix = 'plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias work';
  const doc = run(d, ['setup', 'doctor']);
  assert.match(doc.stdout, /^jira: site-token, tenant example\.atlassian\.net, jql set, bound by registry/m);
  assert.ok(doc.stdout.includes(`jira fetch: off: config.json names no jira.tenant alias: a Jira site is set for this repository (\`ingest jira pull\` and \`setup doctor\` use it), but \`ingest fetch\` reads only the site of the alias config.json names in jira.tenant (alias work is approved for this repository); run: ${fix}`), doc.stdout);
  const f = run(d, ['ingest', 'fetch', '--strict']);
  assert.equal(f.status, 1, f.stdout + f.stderr);
  assert.ok(!f.stdout.includes('nothing to fetch'), f.stdout);
  const lines = f.stdout.split('\n'), at = lines.findIndex((l) => l.startsWith('jira: not connected for this repository: config.json names no jira.tenant alias'));
  assert.ok(at >= 0, f.stdout);
  assert.equal(lines[at + 1], fix, 'the next line is the exact command (the one takeover relays)');
});

test('item 4: ingest saved --sys jira reads the snapshot jira import/pull --out writes, the same observations as the export', () => {
  const d = path.join(BASE, `s${++n}`); fs.mkdirSync(d); git(d, 'init', '-q'); ok(d, ['setup', 'init']);
  const raw = { issues: [
    { key: 'ABC-1', fields: { summary: 'one', status: { name: 'To Do' }, updated: '2026-12-01T10:00:00.000+0000', issuelinks: [{ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'ABC-2' } }] } },
    { key: 'ABC-2', fields: { summary: 'two', status: { name: 'Done' }, updated: '2026-12-02T10:00:00.000+0000', issuelinks: [] } },
  ] };
  fs.writeFileSync(path.join(d, 'raw.json'), JSON.stringify(raw));
  ok(d, ['ingest', 'jira', 'import', 'raw.json', '--out', 'snap.jsonl']); // the writer `ingest jira pull --out` uses (snapshotToJsonl)
  const cache = path.join(d, '.plangraph', 'cache', 'jira.jsonl');
  const s = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'work']);
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.match(s.stdout, /^imported 2 observation\(s\) from 1 file\(s\) into cache\/jira\.jsonl \(changed 2, dropped 0\); cache now 2$/m);
  const fromSnap = fs.readFileSync(cache, 'utf8'); fs.rmSync(cache);
  ok(d, ['ingest', 'saved', '--sys', 'jira', 'raw.json', '--tenant', 'work']);
  assert.equal(fs.readFileSync(cache, 'utf8'), fromSnap, 'the snapshot and the export give the same cache bytes');
  const c = run(d, ['ingest', 'saved', '--sys', 'jira', '.plangraph/cache/jira.jsonl', '--tenant', 'work']);
  assert.equal(c.status, 2);
  assert.ok(c.stderr.includes('is the fetch cache (one observation per line): it already is what ingest saved writes'), c.stderr);
  fs.writeFileSync(path.join(d, 'junk.jsonl'), '{"a":1}\n{"b":2}\n');
  const j = run(d, ['ingest', 'saved', '--sys', 'jira', 'junk.jsonl', '--tenant', 'work']);
  assert.equal(j.status, 2);
  assert.ok(j.stderr.includes('the snapshot written by `plangraph ingest jira pull --out FILE`'), j.stderr);
});

test('item 4: ingest jira pull says which fields its snapshot keeps and that sprint and story points come from ingest fetch', async () => {
  const d = path.join(BASE, `p${++n}`); fs.mkdirSync(d); git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', 'init'); ok(d, ['setup', 'init']);
  const cfgFile = path.join(d, '.plangraph', 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), jira: { tenant: 'work' } }));
  const cfg = path.join(BASE, `pcfg${n}`); fs.mkdirSync(cfg, { mode: 0o700 });
  const common = fs.realpathSync.native(path.resolve(d, git(d, 'rev-parse', '--git-common-dir').trim()));
  fs.writeFileSync(path.join(cfg, 'jira-sites.json'), JSON.stringify({ aliases: { work: { cloud_id: 'work-cloud-0001', jql: 'project = WORK', credentials: { email_env: 'WORK_MAIL', token_env: 'WORK_TOKEN' }, repos: [crypto.createHash('sha256').update(common).digest('hex')] } } }), { mode: 0o600 });
  const e: Record<string, string> = { ...env(), PLANGRAPH_CONFIG_DIR: cfg, WORK_MAIL: 'me@example.invalid', WORK_TOKEN: 'synthetic-token', SOURCE_DATE_EPOCH: '1795305600' };
  trust('jira:work-cloud-0001', e);
  const issue = { key: 'WORK-1', fields: { summary: 's', status: { name: 'To Do' }, updated: '2026-11-20T10:00:00.000+0000', issuelinks: [] } };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch: FetchLike = async (url, init) => { const u = new URL(url), m = String(init.method || 'GET'); return u.pathname.endsWith('/myself') ? json({ accountId: 'acct-1', timeZone: 'UTC' }) : m === 'POST' && /\/search\/jql$/.test(u.pathname) ? json({ issues: [issue], isLast: true }) : m === 'POST' && /approximate-count$/.test(u.pathname) ? json({ count: 1 }) : json({}, 404); };
  const noExec: Exec = async () => { throw new Error('no helper'); };
  const out: string[] = [], err: string[] = [], prev = process.cwd();
  process.chdir(d);
  let code: number;
  try { code = await main(['ingest', 'jira', 'pull', '--out', path.join(d, 'snap.jsonl')], { io: { out: (x: string) => out.push(x), err: (x: string) => err.push(x), raw: (x: string) => out.push(x) }, env: e, cwd: d, makeContext: (o: ContextOptions) => makeContext({ ...o, exec: noExec, fetch }) } as never); } finally { process.chdir(prev); }
  assert.equal(code, 0, [...out, ...err].join('\n'));
  const fieldsLine = out.flatMap((l) => l.split('\n')).find((l) => l.startsWith('snapshot fields:')) ?? '';
  assert.ok(fieldsLine.startsWith('snapshot fields: key, summary, status, assignee, updated, resolutiondate, issuelinks; sprint and story points come from plangraph ingest fetch (cache/jira.jsonl); plangraph ingest saved --sys jira '), fieldsLine);
  assert.match(fieldsLine, /snap\.jsonl --tenant work merges this snapshot into that cache: .* the sprint and story points it does not hold stay as ingest fetch stored them \(jira\.tenant names work/);
  const s = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl']);
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.match(s.stdout, /^imported 1 observation\(s\)/m);
});
