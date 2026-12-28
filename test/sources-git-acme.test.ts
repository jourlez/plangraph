// The git source against the acme repositories (real git in temp folders, no network): units, every row validates, commit headers equal the plan,
// ticket edges, packages, CODEOWNERS, determinism, incremental reads, reconciliation, secrets, failure handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createGitSource, memoryWatermarks } from '../lib/sources/git/index.ts';
import type { GitExec } from '../lib/sources/git/index.ts';
import { simulateRepo } from './helpers/acme.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { MAX_ROW_BYTES } from '../lib/history/kinds.ts';
import { acme, commit, dump, git, gitInput, makeCtx, newRepo, personOf, problems, recordingExec, tmp } from './sources-git-kit.ts';

async function loadAll(opts: Parameters<typeof createGitSource>[0], sink = memorySink(), ctx = makeCtx()): Promise<{ sink: ReturnType<typeof memorySink>; runs: SourceRun[]; ctx: ReturnType<typeof makeCtx>; source: ReturnType<typeof createGitSource> }> {
  const source = createGitSource(opts), runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, runs, ctx, source };
}
const addRemotes = (c: { api: string; web: string }): void => {
  git(c.api, 'remote', 'add', 'origin', 'https://dev.azure.com/Acme/Platform/_git/acme-api');
  git(c.web, 'remote', 'add', 'origin', 'https://dev.azure.com/Acme/Platform/_git/acme-web');
};

test('plan: one unit per clone found under a folder that is not the working directory; ids come from the remote', async () => {
  const c = acme();
  const local = await createGitSource({ roots: [c.root] }).plan(makeCtx());
  assert.deepEqual(local.map((u) => u.id), ['local/acme-api', 'local/acme-web']);
  addRemotes(c);
  const units = await createGitSource({ roots: [c.root] }).plan(makeCtx());
  assert.deepEqual(units.map((u) => [u.id, u.label]), [['azure-devops/acme/platform/acme-api', 'acme-api'], ['azure-devops/acme/platform/acme-web', 'acme-web']]);
  assert.deepEqual((await createGitSource({ roots: [c.api, c.web] }).plan(makeCtx())).length, 2, 'clone folders themselves are accepted');
  assert.deepEqual(await createGitSource({ roots: [path.join(c.root, 'nothing-here')] }).plan(makeCtx()), []);
});

test('plan: a second clone of the same repository is reported and skipped', async () => {
  const c = acme();
  addRemotes(c);
  fs.cpSync(c.api, path.join(c.root, 'copy-of-api'), { recursive: true });
  const s = createGitSource({ roots: [c.root] });
  assert.equal((await s.plan(makeCtx())).length, 2);
  assert.equal(s.duplicates().length, 1);
  assert.ok(s.duplicates()[0]!.endsWith('copy-of-api') || s.duplicates()[0]!.endsWith('acme-api'));
});

test('load: every draft validates, the run reconciles with git, nothing is flagged', async () => {
  const c = acme();
  addRemotes(c);
  const { sink, runs } = await loadAll({ roots: [c.root] });
  assert.deepEqual(problems(sink), []);
  assert.deepEqual(sink.kinds(), ['commit_ref', 'edge', 'package', 'repo']);
  for (const r of runs) { assert.deepEqual([r.errors, r.openItems], [[], []]); assert.equal(r.fetched, r.expected); assert.equal(r.source, 'git'); }
  assert.deepEqual(runs.map((r) => r.fetched), [simulateRepo('acme-api').commits.length, simulateRepo('acme-web').commits.length]);
  assert.equal(sink.rows('commit_ref').length, 62);
  assert.ok(sink.batches.filter((b) => b.kind === 'commit_ref').every((b) => !b.complete), 'commit batches are never complete (the adapter reconciles itself)');
});

test('commit rows equal the plan: sha, author through ctx.person, date, subject, ticket keys, files changed', async () => {
  const c = acme();
  addRemotes(c);
  const { sink } = await loadAll({ roots: [c.root] });
  for (const name of ['acme-api', 'acme-web'] as const) {
    const repoId = `azure-devops/acme/platform/${name}`, rows = new Map(sink.rows('commit_ref').filter((r) => r.repo === repoId).map((r) => [`${r.subject}|${r.date}`, r]));
    const sim = simulateRepo(name);
    const shas = git(path.join(c.root, name), 'log', '--all', '--format=%H%x1f%s').trim().split('\n').map((l) => l.split('\x1f') as [string, string]);
    assert.equal(shas.length, sim.commits.length);
    for (const s of sim.commits) {
      const row = rows.get(`${s.subject}|${new Date(s.unix * 1000).toISOString()}`)!;
      assert.ok(row, `${name} #${s.n} ${s.subject}`);
      assert.equal(row.id, `${repoId}@${row.sha}`);
      assert.equal(row.author, personOf(s.email), `${name} #${s.n} author`);
      assert.equal(row.date, new Date(s.unix * 1000).toISOString());
      const keys = [...new Set(`${s.subject}\n${s.body}`.match(/\b[A-Z]{2,5}-\d+\b/g) ?? [])].sort();
      assert.deepEqual(row.work_items, keys.map((k) => `jira:${k}`), `${name} #${s.n} work items`);
      if (s.parents.length < 2) assert.equal(row.files_changed, s.ops.length, `${name} #${s.n} files`); else assert.equal(row.files_changed, undefined);
    }
    for (const [sha] of shas) assert.ok(sink.rows('commit_ref').some((r) => r.sha === sha), `${name} ${sha} is a row`);
  }
  const merge = sink.rows('commit_ref').find((r) => String(r.subject).startsWith("Merge branch 'feature/ACME-12"))!;
  assert.equal((merge.x as { 'git.parents': string[] })['git.parents'].length, 2);
  assert.deepEqual(merge.work_items, ['jira:ACME-12']);
  assert.deepEqual(sink.rows('commit_ref').find((r) => String(r.subject) === 'Bump acme.Services.Encryption to 2.4.1')!.work_items, ['jira:ACME-5'], 'the key in the body counts');
});

test('identities: every git author and committer goes through ctx.person with name and email, none is called undefined', async () => {
  const c = acme();
  const { ctx, sink } = await loadAll({ roots: [c.root] });
  assert.ok(ctx.observed.length > 0);
  for (const o of ctx.observed) assert.equal(o.system, 'git');
  for (const o of ctx.observed.filter((x) => x.name !== undefined)) assert.ok(o.name !== 'undefined' && o.email && o.email !== 'undefined', JSON.stringify(o));
  assert.ok(ctx.observed.some((o) => o.name === 'Ben Okafor'), 'commit authors carry name and email');
  assert.ok(!dump(sink).includes('undefined'));
  const emails = new Set(ctx.observed.map((o) => o.email));
  for (const e of ['ana.torres@acme.example', 'atorres@acme-mail.example', 'ben.okafor@acme.example', 'ci-bot@acme.example', 'pat@vendor-corp.example']) assert.ok(emails.has(e), e);
});

test('repo row: facts of acme-api', async () => {
  const c = acme();
  addRemotes(c);
  const { sink } = await loadAll({ roots: [c.root] });
  const r = sink.rows('repo').find((x) => x.name === 'acme-api')!;
  assert.deepEqual([r.id, r.host, r.org, r.project, r.default_branch], ['azure-devops/acme/platform/acme-api', 'azure-devops', 'Acme', 'Platform', 'main']);
  assert.equal(r.url, 'https://dev.azure.com/Acme/Platform/_git/acme-api');
  assert.equal(r.commit_count, 38);
  assert.equal(r.first_commit, '2026-03-02T09:00:00.000Z');
  assert.deepEqual(r.tags, ['v1.0.0', 'v2.0.0', 'v2.4.1']);
  assert.deepEqual(r.branches, { count: 5, stale_90d: 0 });
  assert.deepEqual(r.commits_by_year, { 2026: 38 });
  assert.deepEqual(r.top_level_dirs, ['docs', 'src']);
  const contribs = r.contributors as Array<{ person: string; commits: number }>;
  assert.equal(contribs.reduce((n, x) => n + x.commits, 0), 38);
  assert.equal(contribs[0]!.person, personOf('ana.torres@acme.example'));
  const last = r.last_commit as { sha: string; author: string };
  assert.equal(last.sha, git(c.api, 'rev-parse', 'main').trim());
  assert.match(String(r.readme_text), /^# acme-api/);
  assert.equal((r.docs as string[]).length, 8);
  assert.equal((r.docs as string[])[0], 'azure-devops/acme/platform/acme-api:README.md');
  assert.deepEqual(r.codeowners, [{ pattern: '*', owners: ['ana.torres@acme.example'] }, { pattern: '/src/Acme.Api/Crypto/', owners: ['ben.okafor@acme.example'] }, { pattern: '/docs/', owners: ['dara.novak@acme.example'] }]);
  assert.deepEqual(r.x, { 'git.codeowners_file': 'CODEOWNERS', 'git.settings_files': ['src/Acme.Api/appsettings.json'] });
});

test('manifests: build facts and direct packages of both repositories; pins edges are declared', async () => {
  const c = acme();
  const { sink } = await loadAll({ roots: [c.root] });
  const api = sink.rows('repo').find((x) => x.name === 'acme-api')!, web = sink.rows('repo').find((x) => x.name === 'acme-web')!;
  assert.deepEqual(api.build, { frameworks: ['net6.0'], sdk_versions: [], package_managers: ['nuget'], lockfiles: [] });
  assert.deepEqual(api.packages, [{ ecosystem: 'nuget', name: 'acme.Services.Encryption', spec: '2.4.1', scope: 'prod', file: 'src/Acme.Api/Acme.Api.csproj' }, { ecosystem: 'nuget', name: 'acme.Services.Logging', spec: '1.2.0', scope: 'prod', file: 'src/Acme.Api/Acme.Api.csproj' }]);
  assert.deepEqual(web.build, { frameworks: ['react'], sdk_versions: ['node:>=20'], package_managers: ['npm'], lockfiles: ['package-lock.json'] });
  assert.deepEqual((web.packages as Array<{ name: string; spec: string }>).map((p) => [p.name, p.spec]), [['@acme/ui-kit', '1.4.0'], ['react', '18.3.1']]);
  assert.deepEqual(sink.rows('package').map((p) => p.id), ['npm:@acme/ui-kit', 'npm:react', 'nuget:acme.Services.Encryption', 'nuget:acme.Services.Logging']);
  const pin = sink.rows('edge').find((e) => e.id === 'pins|local/acme-api|nuget:acme.Services.Encryption')!;
  assert.deepEqual([pin.confidence, pin.evidence], ['declared', [{ kind: 'declared', ref: 'src/Acme.Api/Acme.Api.csproj@2.4.1', weight: 1 }]]);
});

test('CODEOWNERS: person owns repo edges, declared, with the pattern as evidence; teams are not people', async () => {
  const c = acme();
  const root = tmp();
  const dir = newRepo(root, 'owned', { 'README.md': '# o\n', '.github/CODEOWNERS': '# c\n* @alice @acme/platform-team a@acme.example\n/docs/ @alice\nbad-line\n' });
  const { sink } = await loadAll({ roots: [c.root, dir] });
  const owns = sink.rows('edge').filter((e) => String(e.id).startsWith('owns|') && e.to === 'local/owned');
  assert.deepEqual(owns.map((e) => e.from).sort(), ['person:a-acme-example', 'person:alice']);
  const alice = owns.find((e) => e.from === 'person:alice')!;
  assert.deepEqual(alice.evidence, [{ kind: 'declared', ref: '.github/CODEOWNERS:*', weight: 1 }, { kind: 'declared', ref: '.github/CODEOWNERS:/docs/', weight: 1 }]);
  assert.equal(alice.confidence, 'declared');
  assert.deepEqual(problems(sink), []);
});

test('ticket edges: references from commit to work item, deterministic, evidence is the commit key', async () => {
  const c = acme();
  const { sink } = await loadAll({ roots: [c.root] });
  const edges = sink.rows('edge').filter((e) => e.type === 'references');
  assert.ok(edges.length >= 40);
  const e = edges.find((x) => x.to === 'jira:ACME-5' && String(x.from).includes('acme-api@'))!;
  assert.equal(e.confidence, 'deterministic');
  assert.deepEqual((e.evidence as Array<{ kind: string; ref: string }>).map((x) => x.kind), ['commit_key']);
  assert.equal((e.evidence as Array<{ ref: string }>)[0]!.ref, String(e.from).split('@')[1]);
  for (const x of edges) assert.ok(sink.rows('commit_ref').some((r) => r.id === x.from), String(x.from));
});

test('branch tickets: a commit only on a branch named for a ticket references it even when its message has no key', async () => {
  const c = acme();
  git(c.api, 'checkout', '-q', '-b', 'feature/ACME-99-new-thing');
  const sha = commit(c.api, 'wip: spike without a key', { 'src/spike.cs': '// spike\n' });
  const sha2 = commit(c.api, 'ACME-100: has its own key', { 'src/b.cs': '// b\n' });
  git(c.api, 'checkout', '-q', 'main');
  const { sink } = await loadAll({ roots: [c.api] });
  const row = sink.rows('commit_ref').find((r) => r.sha === sha)!;
  assert.deepEqual(row.work_items, ['jira:ACME-99']);
  const e = sink.rows('edge').find((x) => x.id === `references|local/acme-api@${sha}|jira:ACME-99`)!;
  assert.deepEqual([e.confidence, e.evidence], ['deterministic', [{ kind: 'branch_name', ref: 'feature/ACME-99-new-thing', weight: 1 }]]);
  const both = sink.rows('commit_ref').find((r) => r.sha === sha2)!;
  assert.deepEqual(both.work_items, ['jira:ACME-100', 'jira:ACME-99']);
  assert.deepEqual((sink.rows('edge').find((x) => x.id === `references|local/acme-api@${sha2}|jira:ACME-99`)!.evidence as Array<{ kind: string }>).map((v) => v.kind), ['branch_name']);
  assert.deepEqual(problems(sink), []);
  // commits already on the default branch are never given the branch's ticket
  assert.ok(sink.rows('commit_ref').filter((r) => (r.work_items as string[]).includes('jira:ACME-99')).length === 2);
});

test('determinism: two loads into two sinks are identical; a second load into the same sink changes nothing', async () => {
  const c = acme();
  const a = await loadAll({ roots: [c.root] }), b = await loadAll({ roots: [c.root] });
  assert.equal(dump(a.sink), dump(b.sink));
  const again = await loadAll({ roots: [c.root] }, a.sink);
  assert.ok(again.runs.every((r) => r.written.added === 0 && r.written.changed === 0 && r.written.same > 0));
  assert.deepEqual(a.sink.gone('commit_ref'), []);
});

test('incremental: a load with a watermark reads only new commits, never deletes, and the repo row stays complete', async () => {
  const c = acme();
  const wm = memoryWatermarks(), sink = memorySink();
  const first = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.equal(first.runs[0]!.fetched, 38);
  assert.deepEqual(wm.entries().map(([k]) => k), ['git-clone:local/acme-api', 'git:local/acme-api']); // where the clone is, and what was read of it
  const before = sink.batches.length;
  const idle = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.deepEqual([idle.runs[0]!.fetched, idle.runs[0]!.expected, idle.runs[0]!.written.added, idle.runs[0]!.written.changed], [0, 0, 0, 0]);
  assert.ok(sink.batches.slice(before).every((b) => b.kind !== 'commit_ref'), 'no commit batch when nothing is new');
  const s1 = commit(c.api, 'ACME-200: one', { 'src/n1.cs': '// 1\n' });
  git(c.api, 'checkout', '-q', '-b', 'topic');
  const s2 = commit(c.api, 'ACME-201: two', { 'src/n2.cs': '// 2\n' }, { email: 'ben.okafor@acme.example', name: 'Ben Okafor' });
  git(c.api, 'checkout', '-q', 'main');
  const inc = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.deepEqual([inc.runs[0]!.fetched, inc.runs[0]!.expected], [2, 2]);
  assert.deepEqual(inc.runs[0]!.written, { added: 4, changed: 1, same: 7 }, '2 commits and 2 ticket edges are new, the repo row changed, packages, pins and owners are the same');
  assert.equal(sink.rows('commit_ref').length, 40);
  assert.ok(sink.rows('commit_ref').some((r) => r.sha === s1) && sink.rows('commit_ref').some((r) => r.sha === s2));
  assert.equal(sink.rows('repo')[0]!.commit_count, 40);
  assert.deepEqual(sink.gone('commit_ref'), []);
  assert.deepEqual(sink.gone('edge'), []);
  assert.ok(sink.batches.filter((b) => b.kind === 'commit_ref').every((b) => !b.complete));
  assert.deepEqual(problems(sink), []);
});

test('incremental result equals a full load of the same repository', async () => {
  const c = acme();
  const wm = memoryWatermarks(), inc = memorySink();
  await loadAll({ roots: [c.api], watermarks: wm }, inc);
  commit(c.api, 'ACME-300: later', { 'src/later.cs': '// l\n' }, { at: '2026-05-02T10:00:00Z' });
  await loadAll({ roots: [c.api], watermarks: wm }, inc);
  const full = await loadAll({ roots: [c.api] });
  assert.equal(dump(inc), dump(full.sink));
});

test('full reads the whole history even with a watermark; rewritten history is detected and read again', async () => {
  const c = acme();
  const wm = memoryWatermarks(), sink = memorySink();
  await loadAll({ roots: [c.api], watermarks: wm }, sink);
  const full = await loadAll({ roots: [c.api], watermarks: wm, full: true }, sink);
  assert.equal(full.runs[0]!.fetched, 38);
  wm.set('git:local/acme-api', `${'1'.repeat(40)}`);
  const re = await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.equal(re.runs[0]!.fetched, 38);
  assert.deepEqual(re.runs[0]!.openItems.map((o) => o.class), ['gap']);
  assert.deepEqual(re.runs[0]!.errors, []);
});

test('reconcile: a full load marks commits and edges gone when their branch was deleted; an incremental load never does', async () => {
  const c = acme();
  const wm = memoryWatermarks(), sink = memorySink();
  git(c.api, 'checkout', '-q', '-b', 'feature/ACME-77-temp');
  const lost = commit(c.api, 'no key here', { 'src/lost.cs': '// lost\n' });
  git(c.api, 'checkout', '-q', 'main');
  await loadAll({ roots: [c.api], watermarks: wm }, sink);
  const lostId = `local/acme-api@${lost}`, lostEdge = `references|${lostId}|jira:ACME-77`;
  assert.ok(sink.rows('commit_ref').some((r) => r.id === lostId) && sink.rows('edge').some((e) => e.id === lostEdge));
  git(c.api, 'branch', '-D', 'feature/ACME-77-temp');
  await loadAll({ roots: [c.api], watermarks: wm }, sink);
  assert.deepEqual([sink.gone('commit_ref'), sink.gone('edge')], [[], []], 'partial never deletes');
  const full = await loadAll({ roots: [c.api], full: true }, sink);
  assert.deepEqual(sink.gone('commit_ref'), [lostId]);
  assert.deepEqual(sink.gone('edge'), [lostEdge]);
  assert.equal(full.runs[0]!.fetched, 38);
  assert.equal(sink.rows('repo')[0]!.commit_count, 38);
});

test('reconcile: packages and CODEOWNERS owners no longer in the tree are marked gone (every load, they are read whole)', async () => {
  const c = acme();
  const sink = memorySink();
  await loadAll({ roots: [c.api] }, sink);
  assert.ok(sink.rows('edge').some((e) => e.id.startsWith('owns|') && e.from === personOf('dara.novak@acme.example')));
  commit(c.api, 'drop the pin and the docs owner', { CODEOWNERS: '* ana.torres@acme.example\n', 'src/Acme.Api/Acme.Api.csproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n' });
  await loadAll({ roots: [c.api], watermarks: memoryWatermarks([['git:local/acme-api', git(c.api, 'rev-parse', 'HEAD~1').trim()]]) }, sink);
  assert.deepEqual(sink.gone('edge').sort(), [
    'owns|' + personOf('ben.okafor@acme.example') + '|local/acme-api', 'owns|' + personOf('dara.novak@acme.example') + '|local/acme-api',
    'pins|local/acme-api|nuget:acme.Services.Encryption', 'pins|local/acme-api|nuget:acme.Services.Logging',
  ].sort());
});

test('secrets: .env, keys and appsettings are never read; a settings file is recorded by path only', async () => {
  const root = tmp();
  const marker = 'SECRET_MARKER_9f3a';
  const dir = newRepo(root, 'leaky', {
    'README.md': '# leaky\n', '.env': `PASSWORD=${marker}\n`, '.env.production': `TOKEN=${marker}\n`, 'certs/server.pfx': `pfx ${marker}`, 'keys/id_rsa': `-----BEGIN ${marker}`,
    'src/appsettings.json': `{"ConnectionStrings":{"Db":"Server=x;Password=${marker}"}}`, 'src/appsettings.Production.json': `{"Key":"${marker}"}`, 'local.settings.json': `{"Values":{"K":"${marker}"}}`,
    'package.json': JSON.stringify({ name: 'leaky', dependencies: { react: '18.0.0' } }),
  });
  const exec = recordingExec(root);
  const { sink } = await loadAll({ roots: [root], exec });
  assert.ok(!dump(sink).includes(marker), 'no secret value in any row');
  const row = sink.rows('repo')[0]!;
  assert.deepEqual((row.x as { 'git.settings_files': string[] })['git.settings_files'], ['local.settings.json', 'src/appsettings.Production.json', 'src/appsettings.json']);
  const asked = new Set(exec.calls.filter((k) => k.args.includes('cat-file')).flatMap((k) => (k.input ?? '').split('\n')));
  for (const f of ['.env', '.env.production', 'certs/server.pfx', 'keys/id_rsa', 'src/appsettings.json', 'src/appsettings.Production.json', 'local.settings.json']) assert.ok(!asked.has(git(dir, 'rev-parse', `HEAD:${f}`).trim()), `${f} was never requested from the object store`);
  assert.ok(asked.has(git(dir, 'rev-parse', 'HEAD:package.json').trim()));
});

test('read-only: every git call is a read of a clone under the given folder (never a fetch, a checkout or a write)', async () => {
  const c = acme();
  addRemotes(c);
  const exec = recordingExec(c.root);
  await loadAll({ roots: [c.root], exec, watermarks: memoryWatermarks() });
  assert.ok(exec.calls.length > 10);
  const subs = new Set(exec.calls.map((k) => k.args.filter((a, i) => !(a === '-c' || k.args[i - 1] === '-c'))[0]));
  for (const s of subs) assert.ok(['log', 'rev-list', 'for-each-ref', 'ls-tree', 'cat-file', 'config', 'rev-parse'].includes(String(s)), String(s));
  assert.ok(exec.calls.every((k) => k.cwd.startsWith(c.root)));
});

test('an injected exec is all the adapter needs: a repository served from canned output, no clone folder, no process', async () => {
  const SHA = (n: number): string => n.toString(16).padStart(40, '0');
  const log = `\x01${SHA(2)}\x1f${SHA(1)}\x1fAna\x1fana@acme.example\x1fAna\x1fana@acme.example\x1f1780000000\x1f1780000000\x1fACME-9: second\n\x1e\n\n1\t0\ta.txt\n\x01${SHA(1)}\x1f\x1fAna\x1fana@acme.example\x1fAna\x1fana@acme.example\x1f1779990000\x1f1779990000\x1ffirst\n\x1e\n\n2\t0\tb.txt\n`;
  const exec: GitExec = async (_cwd, args) => {
    const sub = args[0];
    if (sub === 'config') return Buffer.from('https://github.com/Acme/Canned.git\n');
    if (sub === 'for-each-ref') return Buffer.from(['refs/heads/main', SHA(2), '', 'commit', '', '*', '1780000000', ''].join('\x1f') + '\n');
    if (sub === 'log') return Buffer.from(log);
    if (sub === 'rev-list') return Buffer.from('2\n');
    if (sub === 'rev-parse') return Buffer.from('false\n');
    if (sub === 'ls-tree') return Buffer.from('');
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const { sink, runs } = await loadAll({ roots: ['/virtual'], exec, discover: () => ['/virtual/canned'] });
  assert.deepEqual(runs[0]!.errors.length, 1, 'an empty tree is reported');
  assert.equal(sink.rows('commit_ref').length, 2);
  assert.equal(sink.rows('repo')[0]!.id, 'github/acme/canned');
  assert.deepEqual(sink.rows('commit_ref').map((r) => r.work_items).sort(), [[], ['jira:ACME-9']]);
});

test('a failing log is an error, not a silent empty load: the repo row keeps no counts, nothing is marked gone, the watermark does not move', async () => {
  const c = acme();
  const wm = memoryWatermarks(), sink = memorySink();
  await loadAll({ roots: [c.api], watermarks: wm }, sink);
  const before = wm.entries();
  const real = recordingExec(c.root);
  const failing: GitExec = async (cwd, args, opts) => { if (args.includes('log') && args.some((a) => a.startsWith('--format=%x01%H'))) throw new Error('boom'); return real(cwd, args, opts); };
  const sink2 = memorySink();
  const r = await loadAll({ roots: [c.api], exec: failing, watermarks: wm, full: true }, sink2);
  assert.match(r.runs[0]!.errors[0]!, /commit log: boom/);
  assert.deepEqual(wm.entries(), before);
  assert.equal(sink2.rows('commit_ref').length, 0);
  assert.equal(sink2.rows('repo')[0]!.commit_count, undefined);
  assert.deepEqual(sink2.gone('commit_ref'), []);
});

test('a clone whose refs cannot be listed is an error, never an empty repository: nothing is written or marked gone', async () => {
  const c = acme();
  const sink = memorySink();
  await loadAll({ roots: [c.api] }, sink);
  const rows = dump(sink), real = recordingExec(c.root);
  const failing: GitExec = async (cwd, args, o) => { if (args.includes('for-each-ref')) throw new Error('corrupt'); return real(cwd, args, o); };
  const r = await loadAll({ roots: [c.api], exec: failing, full: true }, sink);
  assert.deepEqual(r.runs[0]!.errors, ['refs: git could not list the refs of the clone']);
  assert.equal(dump(sink), rows);
  assert.deepEqual([sink.gone('commit_ref'), sink.gone('edge'), sink.gone('repo')], [[], [], []]);
});

test('a clone with tags but no branch reads commits and reports that files were not read', async () => {
  const c = acme();
  git(c.api, 'checkout', '-q', '--detach', 'main');
  git(c.api, 'branch', '-D', 'main', 'feature/ACME-12-export-at-rest', 'hotfix/ACME-27-null-guard', 'feature/ACME-5-encryption-v3', 'release/2.4');
  const { runs, sink } = await loadAll({ roots: [c.api] });
  assert.deepEqual(runs[0]!.openItems.map((o) => o.class), ['gap']);
  assert.ok(sink.rows('commit_ref').length > 0);
  assert.deepEqual(sink.rows('repo')[0]!.packages, []);
});

test('an empty repository loads as a repo row with no commits; a shallow clone is flagged', async () => {
  const root = tmp(), empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q', '-b', 'main');
  const { sink, runs } = await loadAll({ roots: [root] });
  assert.deepEqual([runs[0]!.fetched, runs[0]!.errors], [0, []]);
  assert.deepEqual([sink.rows('repo')[0]!.commit_count, sink.rows('commit_ref').length], [0, 0]);
  const c = acme();
  const shallow = path.join(tmp(), 'shallow');
  git(path.dirname(c.api), 'clone', '-q', '--depth', '3', `file://${c.api.replace(/\\/g, '/')}`, shallow);
  const s = await loadAll({ roots: [shallow] });
  assert.deepEqual(s.runs[0]!.openItems.map((o) => [o.class, o.subject]), [['limit', 'local/shallow']]);
  assert.equal(s.runs[0]!.complete, false, 'the authors before the cut were not seen');
  assert.match(s.runs[0]!.openItems[0]!.text, /shallow/);
});

test('README text is capped (16 KiB by default); a README whose escaped text would pass the row cap is left out with a limit item; many tags are listed up to 500', async () => {
  const root = tmp();
  const dir = newRepo(root, 'big', { 'README.md': `# big\n${'x'.repeat(2_000_000)}\n` });
  gitInput(dir, Array.from({ length: 600 }, (_, i) => `create refs/tags/t${i} HEAD`).join('\n') + '\n', 'update-ref', '--stdin');
  const a = await loadAll({ roots: [root] });
  const row = a.sink.rows('repo')[0]!;
  assert.equal(Buffer.byteLength(String(row.readme_text)), 16384);
  assert.equal((row.tags as string[]).length, 500);
  assert.ok(a.runs[0]!.openItems.some((o) => o.class === 'limit' && /600 tags/.test(o.text)));
  assert.deepEqual(problems(a.sink), []);
  const wild = newRepo(tmp(), 'wild', { 'README.md': `# w\n${'\u0001'.repeat(1_000_000)}\n` });
  const b = await loadAll({ roots: [wild], readmeBytes: 5_000_000 });
  assert.equal(b.sink.rows('repo')[0]!.readme_text, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(b.sink.rows('repo')[0])) <= MAX_ROW_BYTES);
  assert.ok(b.runs[0]!.openItems.some((o) => /row size cap/.test(o.text)));
  assert.deepEqual(problems(b.sink), []);
});

test('stats modes: `files` gives the same files_changed as `lines` and no line counts; `none` gives nothing', async () => {
  const c = acme();
  const lines = await loadAll({ roots: [c.api] }), files = await loadAll({ roots: [c.api], stats: 'files' });
  const key = (r: Record<string, unknown>): string => String(r.sha);
  const byLines = new Map(lines.sink.rows('commit_ref').map((r) => [key(r), r]));
  assert.ok(lines.sink.rows('commit_ref').some((r) => (r.insertions as number) > 0));
  for (const r of files.sink.rows('commit_ref')) { const l = byLines.get(key(r))!; assert.equal(r.files_changed, l.files_changed); assert.equal(r.insertions, undefined); assert.equal(r.deletions, undefined); }
  assert.deepEqual(problems(files.sink), []);
});

test('options: a tracker name and a project list shape the ticket ids; stats can be switched off', async () => {
  const c = acme();
  const { sink } = await loadAll({ roots: [c.web], tracker: 'ado', projects: ['WEB'], stats: 'none' });
  const refs = sink.rows('commit_ref');
  assert.ok(refs.every((r) => r.files_changed === undefined));
  assert.ok(refs.some((r) => (r.work_items as string[]).includes('ado:WEB-3')));
  assert.ok(refs.every((r) => (r.work_items as string[]).every((w) => w.startsWith('ado:WEB-'))), 'ACME keys are not in the project list');
  assert.deepEqual(problems(sink), []);
});
