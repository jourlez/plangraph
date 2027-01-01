// The git and docs sources against a scripted git runner: the paths a real repository makes slow or impossible to reach (limits, failed commands,
// a rewritten history, damaged output, odd authors). The runner answers by the git sub-command; no process, no file system, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocsSource } from '../lib/sources/docs/index.ts';
import type { DocsSourceOptions } from '../lib/sources/docs/index.ts';
import { createGitSource, memoryWatermarks } from '../lib/sources/git/index.ts';
import type { GitExec } from '../lib/sources/git/index.ts';
import { AGG_FORMAT } from '../lib/sources/git/parse.ts';
import { MAX_ROW_BYTES } from '../lib/history/kinds.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { makeCtx, problems } from './sources-git-kit.ts';

const SHA = (n: number): string => n.toString(16).padStart(40, '0');
const OID = (n: number): string => (n + 0xabc000).toString(16).padStart(40, '0');
interface FakeCommit { n: number; an?: string; ae?: string; cn?: string; ce?: string; at?: number; ct?: number; body?: string; parents?: number[]; stat?: string }
interface FakeFile { path: string; content?: string; size?: number }
interface Fake {
  origin?: string | null; shallow?: boolean; refs?: string[] | Error; commits?: FakeCommit[]; files?: FakeFile[];
  expected?: string; branchLog?: string | Error; mdLog?: string | Error; failWhen?: (args: readonly string[], input: string) => Error | undefined;
}
const ref = (name: string, tip: string, o: { head?: boolean; sym?: string; date?: number } = {}): string => `${name}\x1f${tip}\x1f\x1fcommit\x1f${o.sym ?? ''}\x1f${o.head ? '*' : ' '}\x1f${o.date ?? 1_700_000_000}\x1f`;
const MAIN_REFS = (tip = SHA(1)): string[] => [ref('refs/heads/main', tip, { head: true })];
const logOf = (cs: FakeCommit[]): string => cs.map((c) => `\x01${SHA(c.n)}\x1f${(c.parents ?? []).map(SHA).join(' ')}\x1f${c.an ?? 'Ann'}\x1f${c.ae ?? 'ann@x.test'}\x1f${c.cn ?? c.an ?? 'Ann'}\x1f${c.ce ?? c.ae ?? 'ann@x.test'}\x1f${c.at ?? 1_700_000_000}\x1f${c.ct ?? c.at ?? 1_700_000_000}\x1f${c.body ?? 'work'}\x1e\n${c.stat ?? '1\t0\tf.txt\n'}`).join('');
const aggOf = (cs: FakeCommit[]): string => cs.map((c) => `\x01${SHA(c.n)}\x1f${c.an ?? 'Ann'}\x1f${c.ae ?? 'ann@x.test'}\x1f${c.at ?? 1_700_000_000}`).join('');

function fake(f: Fake): GitExec & { calls: string[][] } {
  const blobs = new Map<string, string>(), files = f.files ?? [{ path: 'notes.txt', content: 'x' }];
  files.forEach((x, i) => { if (x.content !== undefined) blobs.set(OID(i), x.content); });
  const calls: string[][] = [];
  const exec: GitExec = async (_cwd, args, opts) => {
    calls.push([...args]);
    const input = opts?.input ?? '', sub = args.filter((a) => a !== '-c' && a !== 'core.quotepath=false')[0] as string;
    const failed = f.failWhen?.(args, input);
    if (failed) throw failed;
    if (sub === 'config') { if (args.includes('--get')) { if (f.origin) return Buffer.from(`${f.origin}\n`); throw new Error('no origin'); } throw new Error('no remotes'); }
    if (sub === 'rev-parse') return Buffer.from(f.shallow ? 'true\n' : 'false\n');
    if (sub === 'for-each-ref') { if (f.refs instanceof Error) throw f.refs; return Buffer.from((f.refs ?? MAIN_REFS()).join('\n')); }
    if (sub === 'rev-list') return Buffer.from(f.expected ?? `${(f.commits ?? []).length}\n`);
    if (sub === 'ls-tree') return Buffer.from(files.map((x, i) => `100644 blob ${OID(i)} ${String(x.size ?? Buffer.byteLength(x.content ?? '')).padStart(7)}\t${x.path}`).join('\0'));
    if (sub === 'cat-file') return Buffer.concat(input.split('\n').filter(Boolean).map((oid) => { const t = blobs.get(oid); return t === undefined ? Buffer.from(`${oid} missing\n`) : Buffer.concat([Buffer.from(`${oid} blob ${Buffer.byteLength(t)}\n`), Buffer.from(t), Buffer.from('\n')]); }));
    if (sub === 'log') {
      if (args.includes('--source')) { if (f.branchLog instanceof Error) throw f.branchLog; return Buffer.from(f.branchLog ?? ''); }
      if (args.includes('--format=%x01%ct')) { if (f.mdLog instanceof Error) throw f.mdLog; return Buffer.from(f.mdLog ?? ''); }
      if (args.includes(`--format=${AGG_FORMAT}`)) return Buffer.from(aggOf(f.commits ?? []));
      return Buffer.from(logOf(f.commits ?? []));
    }
    throw new Error(`unscripted: ${args.join(' ')}`);
  };
  return Object.assign(exec, { calls });
}
async function runGit(f: Fake, o: Partial<Parameters<typeof createGitSource>[0]> = {}, sink = memorySink()) {
  const exec = fake(f), ctx = makeCtx(), source = createGitSource({ roots: ['/clone'], discover: () => ['/clone'], exec, ...o });
  const runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, run: runs[0] as SourceRun, exec, ctx, source };
}
async function runDocs(f: Fake, o: Partial<DocsSourceOptions> = {}, sink = memorySink()) {
  const exec = fake(f), ctx = makeCtx(), source = createDocsSource({ roots: ['/clone'], discover: () => ['/clone'], exec, ...o });
  const runs: SourceRun[] = [];
  for (const u of await source.plan(ctx)) runs.push(await source.load(u, sink, ctx));
  return { sink, run: runs[0] as SourceRun, exec, ctx, source };
}
const repoRow = (s: ReturnType<typeof memorySink>): Record<string, unknown> => s.rows('repo')[0] as unknown as Record<string, unknown>;
const seedRow = async (sink: ReturnType<typeof memorySink>, kind: string, id: string, system = 'git'): Promise<void> => {
  await sink.put(kind, [{ v: 1, kind, id, src: { system, native_id: id } } as never], { seen: 'x', source: system, unit: 'u', complete: false });
};

test('a load of a unit that was never planned is an error, for both sources', async () => {
  const source = createGitSource({ roots: [], exec: fake({}) });
  await assert.rejects(source.load({ id: 'nope', label: 'nope' }, memorySink(), makeCtx()), /not in the plan/);
  const docs = createDocsSource({ roots: [], exec: fake({}) });
  await assert.rejects(docs.load({ id: 'nope', label: 'nope' }, memorySink(), makeCtx()), /not in the plan/);
});

test('git: a committer who is not the author, a different commit time and a merge are kept on the row; an anonymous author is still a person', async () => {
  const commits: FakeCommit[] = [
    { n: 1, an: 'Ann', ae: 'ann@x.test', cn: 'Bot', ce: 'bot@x.test', at: 1_700_000_000, ct: 1_700_000_500, body: 'subject line\n\nbody\n', parents: [2, 3] },
    { n: 2, an: '', ae: '', at: 1_600_000_000 }, { n: 3, an: 'Ann', ae: 'ann@x.test', at: 1_650_000_000, ct: 1_650_000_000 },
  ];
  const { sink, run, ctx } = await runGit({ commits });
  assert.deepEqual([run.errors, problems(sink)], [[], []]);
  const rows = sink.rows('commit_ref');
  const merge = rows.find((r) => r.sha === SHA(1))!;
  assert.deepEqual(merge.x, { 'git.committer': 'person:bot-x-test', 'git.committed': '2023-11-14T22:21:40.000Z', 'git.parents': [SHA(2), SHA(3)] });
  assert.equal(merge.subject, 'subject line');
  assert.equal(merge.files_changed, undefined, 'a merge has no statistics');
  assert.equal(rows.find((r) => r.sha === SHA(3))!.x, undefined, 'author = committer and same time: no extras');
  assert.ok(ctx.observed.some((o) => o.name === undefined && o.email === undefined), 'an anonymous author is observed without name or email');
});

test('git: repository aggregates: first and last commit, contributors with counts and spans, commits per year; the tip of the default branch is the last commit', async () => {
  const commits: FakeCommit[] = [{ n: 1, at: 1_600_000_000 }, { n: 2, at: 1_500_000_000 }, { n: 3, an: 'Bob', ae: 'bob@x.test', at: 1_600_000_000 }, { n: 4, at: 1_700_000_000 }];
  const { sink } = await runGit({ commits, refs: [ref('refs/heads/main', SHA(3), { head: true })] });
  const r = repoRow(sink) as { commit_count: number; first_commit: string; last_commit: { sha: string }; contributors: Array<{ person: string; commits: number; first: string; last: string }>; commits_by_year: Record<string, number> };
  assert.equal(r.commit_count, 4);
  assert.equal(r.first_commit, '2017-07-14T02:40:00.000Z');
  assert.equal(r.last_commit.sha, SHA(3), 'the tip of the default branch, not the newest by date');
  assert.deepEqual(r.contributors.map((c) => [c.person, c.commits, c.first, c.last]), [['person:ann-x-test', 3, '2017-07-14T02:40:00.000Z', '2023-11-14T22:13:20.000Z'], ['person:bob-x-test', 1, '2020-09-13T12:26:40.000Z', '2020-09-13T12:26:40.000Z']]);
  assert.deepEqual(r.commits_by_year, { 2017: 1, 2020: 2, 2023: 1 });
  const noTip = await runGit({ commits, refs: [ref('refs/heads/main', SHA(99), { head: true })] });
  assert.equal((repoRow(noTip.sink) as { last_commit: { sha: string } }).last_commit.sha, SHA(4), 'without the tip in the log the newest commit wins; on a tie the larger sha');
});

test('git: more contributors than the repo row holds are cut and reported', async () => {
  const commits = Array.from({ length: 502 }, (_, i) => ({ n: i + 1, an: `P${i}`, ae: `p${i}@x.test`, at: 1_700_000_000 + i }));
  const { sink, run } = await runGit({ commits, refs: MAIN_REFS(SHA(1)) });
  assert.equal((repoRow(sink).contributors as unknown[]).length, 500);
  assert.ok(run.openItems.some((i) => i.class === 'limit' && /502 contributors; the repo row lists the 500/.test(i.text)));
});

test('git: a failed statistics log falls back to no statistics and says so; when that fails too the unit has an error and no repository aggregates', async () => {
  const commits: FakeCommit[] = [{ n: 1 }];
  const a = await runGit({ commits, failWhen: (args) => (args.includes('--numstat') ? new Error('numstat exploded') : undefined) });
  assert.equal(a.sink.rows('commit_ref')[0]!.files_changed, undefined);
  assert.ok(a.run.openItems.some((i) => /file statistics could not be read \(numstat exploded\)/.test(i.text)));
  const b = await runGit({ commits, failWhen: (args) => (args.includes('log') && !args.includes('--source') ? new Error('log exploded') : undefined) });
  assert.deepEqual(b.run.errors, ['commit log: log exploded']);
  assert.equal(b.sink.rows('commit_ref').length, 0);
  assert.equal(repoRow(b.sink).commit_count, undefined, 'no counts when the log could not be read');
  assert.deepEqual(b.sink.gone('commit_ref'), [], 'a partial unit marks nothing gone');
});

test('git: stats=none and stats=files choose the git options; a count git did not give is not a number', async () => {
  const none = await runGit({ commits: [{ n: 1 }] }, { stats: 'none' });
  assert.ok(none.exec.calls.some((c) => c[0] === 'log' && !c.includes('--numstat') && !c.includes('--name-only')));
  assert.equal(none.sink.rows('commit_ref')[0]!.files_changed, undefined);
  const files = await runGit({ commits: [{ n: 1, stat: 'a\nb\n' }] }, { stats: 'files' });
  assert.equal(files.sink.rows('commit_ref')[0]!.files_changed, 2);
  const unknown = await runGit({ commits: [{ n: 1 }], expected: 'many\n' });
  assert.equal(unknown.run.expected, undefined);
});

test('git: an incremental load reads from the old tips; when they are gone it reads everything again and says history was rewritten; if that fails too the unit is partial', async () => {
  const commits: FakeCommit[] = [{ n: 1 }, { n: 2 }];
  const wm = memoryWatermarks([['git:local/clone', SHA(9)]]);
  // an old mark is trusted only with the rows it stands for
  const held = async () => { const sink = memorySink(); await seedRow(sink, 'commit_ref', 'local/clone@old'); return sink; };
  const inc = await runGit({ commits }, { watermarks: wm }, await held());
  assert.equal(inc.run.fetched, 2);
  assert.deepEqual(inc.sink.gone('commit_ref'), [], 'an incremental read never marks commits gone');
  assert.equal(String(wm.get('git:local/clone')).replace(/,#.*/, ''), SHA(1), 'the watermark moves to the tips');
  const gone = await runGit({ commits, failWhen: (_a, input) => (input.includes(`^${SHA(9)}`) ? new Error('bad object') : undefined) }, { watermarks: memoryWatermarks([['git:local/clone', SHA(9)]]) }, await held());
  assert.ok(gone.run.openItems.some((i) => i.class === 'gap' && /history was rewritten/.test(i.text)));
  assert.equal(gone.run.fetched, 2);
  const both = await runGit({ commits, failWhen: (args) => (args.includes('log') ? new Error('always') : undefined) }, { watermarks: memoryWatermarks([['git:local/clone', SHA(9)]]) }, await held());
  assert.deepEqual(both.run.errors, ['commit log: always']);
  const aggFail = await runGit({ commits, failWhen: (args) => (args.includes(`--format=${AGG_FORMAT}`) ? new Error('agg broke') : undefined) }, { watermarks: memoryWatermarks([['git:local/clone', SHA(9)]]) }, await held());
  assert.deepEqual(aggFail.run.errors, ['aggregate log: agg broke']);
});

test('git: a shallow clone is reported; an empty repository marks its old commits gone; unreadable refs write nothing', async () => {
  const sh = await runGit({ commits: [{ n: 1 }], shallow: true });
  assert.ok(sh.run.openItems.some((i) => /clone is shallow/.test(i.text) && i.needs === 'git fetch --unshallow in the clone'));
  const sink = memorySink();
  await seedRow(sink, 'commit_ref', 'local/clone@old');
  const empty = await runGit({ refs: [], commits: [] }, {}, sink);
  assert.deepEqual(sink.gone('commit_ref'), ['local/clone@old']);
  assert.deepEqual(empty.run.errors, []);
  const bad = await runGit({ refs: new Error('damaged') });
  assert.deepEqual([bad.run.errors, bad.sink.kinds()], [['refs: git could not list the refs of the clone'], []]);
});

test('git: tags without a branch are a gap, not a failure', async () => {
  const { run, sink } = await runGit({ refs: [ref('refs/tags/v1', SHA(1))], commits: [{ n: 1 }] });
  assert.ok(run.openItems.some((i) => /tags but no branch/.test(i.text)));
  assert.equal(sink.rows('repo').length, 1);
  assert.deepEqual(repoRow(sink).tags, ['v1']);
});

test('git: tickets named only by a branch come from the branch log; an unreadable branch log is an error; no branch with a key means no question asked', async () => {
  const refs = [ref('refs/heads/main', SHA(1), { head: true }), ref('refs/remotes/origin/feature/acme-7-fix', SHA(2)), ref('refs/heads/plain', SHA(3))];
  const commits: FakeCommit[] = [{ n: 1 }, { n: 2, body: 'no key here' }];
  const ok = await runGit({ commits, refs, branchLog: `${SHA(2)}\x1frefs/remotes/origin/feature/acme-7-fix\n${SHA(9)}\x1funknown\n\n` }, { projects: ['ACME'] });
  assert.deepEqual(ok.sink.rows('commit_ref').find((r) => r.sha === SHA(2))!.work_items, ['jira:ACME-7']);
  assert.deepEqual(ok.sink.rows('edge').find((e) => e.id === `references|local/clone@${SHA(2)}|jira:ACME-7`)!.evidence, [{ kind: 'branch_name', ref: 'feature/acme-7-fix', weight: 1 }]);
  const bad = await runGit({ commits, refs, branchLog: new Error('x') }, { projects: ['ACME'] });
  assert.deepEqual(bad.run.errors, ['branch tickets: the branch log could not be read']);
  const none = await runGit({ commits, refs: [refs[0] as string, refs[2] as string] }, { projects: ['ACME'] });
  assert.ok(!none.exec.calls.some((c) => c.includes('--source')));
});

test('git: the tree: languages, top folders, settings files named but never read, documents, manifests, CODEOWNERS owners, submodules without credentials, README', async () => {
  const files: FakeFile[] = [
    { path: 'src/app.cs', content: 'x' }, { path: 'src/util.cs', content: 'y' }, { path: 'web/a.ts', content: '' }, { path: 'node_modules/p/x.js', content: '' },
    { path: 'appsettings.Production.json', content: '{"secret":"never read"}' }, { path: 'README.md', content: '# Title\nhello' },
    { path: 'src/App.csproj', content: '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Lib.One" Version="1.2.3"/></ItemGroup></Project>' },
    { path: 'CODEOWNERS', content: '* @ann @acme/team bob@x.test not-an-owner\n/docs/ @ann\n' },
    { path: '.gitmodules', content: '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://user:pw@example.test/org/lib.git\n[submodule "ssh"]\n\turl = git@example.test:org/ssh.git\n\tbranch = x\nstray = line\n' },
    { path: 'package-lock.json', content: '{}' }, { path: 'app/Bare.csproj', content: '<Project><ItemGroup><PackageReference Include="NoVersion"/></ItemGroup></Project>' },
  ];
  const { sink, run } = await runGit({ files, commits: [{ n: 1 }] });
  assert.deepEqual([run.errors, problems(sink)], [[], []]);
  const r = repoRow(sink) as Record<string, unknown>;
  assert.deepEqual(r.top_level_dirs, ['app', 'src', 'web']);
  assert.deepEqual((r.x as Record<string, unknown>)['git.settings_files'], ['appsettings.Production.json']);
  assert.equal((r.x as Record<string, unknown>)['git.codeowners_file'], 'CODEOWNERS');
  assert.equal(r.readme_text, '# Title\nhello');
  assert.deepEqual(r.docs, ['local/clone:README.md']);
  assert.deepEqual(r.submodules, [{ name: 'lib', path: 'vendor/lib', url: 'https://example.test/org/lib.git' }, { name: 'ssh', url: 'git@example.test:org/ssh.git' }]);
  assert.deepEqual((r.build as { package_managers: string[] }).package_managers, ['npm', 'nuget']);
  assert.ok(!JSON.stringify(sink.rows('repo')).includes('never read'));
  assert.deepEqual(sink.rows('edge').filter((e) => e.type === 'owns').map((e) => e.from).sort(), ['person:ann', 'person:bob-x-test']);
  assert.deepEqual(sink.rows('edge').filter((e) => e.type === 'pins').map((e) => e.to), ['nuget:Lib.One', 'nuget:NoVersion']);
});

test('git: limits: documents, manifests, packages and oversized manifests are cut and reported, and the unit still loads', async () => {
  const docs: FakeFile[] = Array.from({ length: 2002 }, (_, i) => ({ path: `docs/d${i}.md`, size: 10 }));
  const many: FakeFile[] = Array.from({ length: 402 }, (_, i) => ({ path: `p${i}/package.json`, content: '{}' }));
  const big: FakeFile = { path: 'big/package.json', size: 300 * 1024 };
  const deps = Object.fromEntries(Array.from({ length: 3002 }, (_, i) => [`dep-${i}`, '1.0.0']));
  const { sink, run } = await runGit({ files: [...docs, ...many, big, { path: 'package.json', content: JSON.stringify({ dependencies: deps }) }], commits: [{ n: 1 }] });
  const text = run.openItems.map((i) => i.text).join('\n');
  assert.match(text, /2002 documents; the repo row lists 2000/);
  assert.match(text, /1 manifest file\(s\) over 256 KB were not read \(first: big\/package.json\)/);
  assert.match(text, /403 manifest files; the 400 nearest the root were read/);
  assert.match(text, /3002 direct dependencies; the repo row lists 3000/);
  assert.equal((repoRow(sink).docs as string[]).length, 2000);
  assert.equal((repoRow(sink).packages as unknown[]).length, 3000);
});

test('git: a repo row over the size cap drops the README and says so; a failed blob read and an empty tree are errors of the unit', async () => {
  const readme = 'a'.repeat(MAX_ROW_BYTES - 10); // the largest README that is read; the rest of the row pushes it over the cap
  const { sink, run } = await runGit({ files: [{ path: 'README.md', content: readme }], commits: [{ n: 1 }] }, { readmeBytes: MAX_ROW_BYTES * 2 });
  assert.equal(repoRow(sink).readme_text, undefined);
  assert.ok(run.openItems.some((i) => /over the row size cap; the README text was left out/.test(i.text)));
  const blobFail = await runGit({ files: [{ path: 'package.json', content: '{}' }], commits: [{ n: 1 }], failWhen: (args) => (args[0] === 'cat-file' ? new Error('blob store offline') : undefined) });
  assert.deepEqual(blobFail.run.errors, ['files: blob store offline']);
  const noTree = await runGit({ files: [], commits: [{ n: 1 }] });
  assert.deepEqual(noTree.run.errors, ['tree: the file list of the default branch could not be read']);
});

test('git: what a source no longer has is marked gone: pins, owners, and on a full read commits and their edges; a partial unit marks nothing', async () => {
  const sink = memorySink();
  await seedRow(sink, 'edge', 'pins|local/clone|npm:old'); await seedRow(sink, 'edge', 'owns|person:old|local/clone'); await seedRow(sink, 'edge', 'owns|person:old|local/other');
  await seedRow(sink, 'commit_ref', `local/clone@${SHA(77)}`); await seedRow(sink, 'edge', `references|local/clone@${SHA(77)}|jira:A-1`);
  await runGit({ commits: [{ n: 1 }] }, {}, sink);
  assert.deepEqual(sink.gone('edge'), ['owns|person:old|local/clone', 'pins|local/clone|npm:old', `references|local/clone@${SHA(77)}|jira:A-1`]);
  assert.deepEqual(sink.gone('commit_ref'), [`local/clone@${SHA(77)}`]);
  const partial = memorySink();
  await seedRow(partial, 'edge', 'pins|local/clone|npm:old');
  await runGit({ commits: [{ n: 1 }], failWhen: (args) => (args[0] === 'ls-tree' ? new Error('x') : undefined) }, {}, partial);
  assert.deepEqual(partial.gone('edge'), []);
});

test('git: rows are written in batches of the size asked for', async () => {
  const { sink } = await runGit({ commits: Array.from({ length: 5 }, (_, i) => ({ n: i + 1 })) }, { batchSize: 2 });
  assert.deepEqual(sink.batches.filter((b) => b.kind === 'commit_ref').map((b) => b.count), [2, 2, 1]);
});

// ---------------------------------------------------------------- docs
test('docs: tags without a branch are a gap; unreadable refs are an error; an unchanged default branch reads nothing; a full read ignores the watermark', async () => {
  const gap = await runDocs({ refs: [ref('refs/tags/v1', SHA(1))] });
  assert.ok(gap.run.openItems.some((i) => /tags but no branch/.test(i.text)));
  const bad = await runDocs({ refs: new Error('x') });
  assert.deepEqual(bad.run.errors, ['refs: git could not list the refs of the clone']);
  const wm = memoryWatermarks([['docs:local/clone', SHA(1)]]);
  const same = await runDocs({ files: [{ path: 'a.md', content: '# A' }] }, { watermarks: wm });
  assert.equal(same.exec.calls.some((c) => c[0] === 'ls-tree'), false);
  const full = await runDocs({ files: [{ path: 'a.md', content: '# A' }] }, { watermarks: wm, full: true });
  assert.equal(full.sink.rows('doc').length, 1);
});

test('docs: an empty tree is an error; a document over the read limit has a title from its name and a limit item; more documents than allowed are cut', async () => {
  const empty = await runDocs({ files: [] });
  assert.deepEqual(empty.run.errors, ['tree: the file list of the default branch could not be read']);
  const big = await runDocs({ files: [{ path: 'docs/huge.md', size: 5 * 1024 * 1024 }, { path: 'docs/Notes.markdown', content: 'plain' }] });
  const h = big.sink.rows('doc').find((d) => d.path === 'docs/huge.md')!;
  assert.deepEqual([h.title, h.x, h.text], ['huge', { 'docs.truncated': true }, undefined]);
  assert.equal(big.sink.rows('doc').find((d) => d.path === 'docs/Notes.markdown')!.title, 'Notes');
  assert.ok(big.run.openItems.some((i) => /over 4194304; its text was not read/.test(i.text)));
  const cut = await runDocs({ files: [{ path: 'c.md', content: '#c' }, { path: 'a.md', content: '#a' }, { path: 'b.md', content: '#b' }] }, { maxDocs: 2 });
  assert.deepEqual(cut.sink.rows('doc').map((d) => d.path), ['a.md', 'b.md']);
  assert.ok(cut.run.openItems.some((i) => /3 documents; the first 2 by path were loaded/.test(i.text)));
  assert.deepEqual(cut.sink.gone('doc'), [], 'a partial unit marks nothing gone');
});

test('docs: a blob read that fails keeps the rows (title from the name) and is an error; the log of last changes may fail, be damaged or be switched off', async () => {
  const f = [{ path: 'a.md', content: '# A' }];
  const fail = await runDocs({ files: f, failWhen: (args) => (args[0] === 'cat-file' ? new Error('store down') : undefined) });
  assert.deepEqual(fail.run.errors, ['files: store down']);
  assert.equal(fail.sink.rows('doc')[0]!.title, 'a');
  const noLog = await runDocs({ files: f, mdLog: new Error('x') });
  assert.ok(noLog.run.openItems.some((i) => /last change of the documents could not be read/.test(i.text)));
  assert.equal(noLog.sink.rows('doc')[0]!.last_modified, undefined);
  const odd = await runDocs({ files: [{ path: 'a.md', content: '# A' }, { path: 'b.md', content: '# B' }], mdLog: '\x01notanumber\na.md\n\x011700000000\na.md\nb.md\n\n\x011600000000\nb.md\n' });
  assert.deepEqual(odd.sink.rows('doc').map((d) => d.last_modified), ['2023-11-14T22:13:20.000Z', '2023-11-14T22:13:20.000Z'], 'the newest change wins, a bad time is ignored');
  const off = await runDocs({ files: f }, { lastModified: false });
  assert.equal(off.exec.calls.some((c) => c.includes('--name-only')), false);
});

test('docs: references to other repositories, ticket keys with a tracker, text kinds, secret hints and edges', async () => {
  const body = [
    '# Plan', 'See https://github.com/acme/other-repo. and https://dev.azure.com/Org/Proj/_git/Repo2, https://github.com/acme/clone-self ACME-5 ACME-6 and zz-9.',
    ...Array.from({ length: 25 }, (_, i) => `https://github.com/org${i}/r${i}`), 'Password=hunter22secret',
  ].join('\n');
  const files: FakeFile[] = [{ path: 'docs/plans/p.md', content: body }, { path: 'docs/notes.md', content: '# N\nACME-5' }];
  const { sink, run } = await runDocs({ files, origin: 'https://github.com/acme/clone-self.git' }, { tracker: 'trk', projects: ['acme'], textKinds: ['plan'] });
  assert.deepEqual(problems(sink), []);
  const plan = sink.rows('doc').find((d) => d.path === 'docs/plans/p.md')!, notes = sink.rows('doc').find((d) => d.path === 'docs/notes.md')!;
  const repos = (plan.refs as { repos: string[] }).repos;
  assert.equal(repos.length, 20, 'at most 20 repositories');
  assert.ok(repos.includes('github/acme/other-repo') && !repos.includes('github/acme/clone-self'), 'itself is not a reference');
  assert.deepEqual((plan.refs as { work_items: string[] }).work_items, ['trk:ACME-5', 'trk:ACME-6']);
  assert.equal(plan.text, body.replace('hunter22secret', '[secret removed: connection password]'));
  assert.equal(notes.text, undefined, 'the text of other kinds is not stored');
  assert.deepEqual(notes.refs, { work_items: ['trk:ACME-5'] });
  assert.deepEqual((plan.x as Record<string, unknown>)['docs.secret_hints'], ['connection password']);
  assert.ok(run.openItems.some((i) => i.class === 'unverified' && i.subject === plan.id));
  assert.ok(sink.rows('edge').every((e) => e.type === 'documents'));
});

test('docs: a long text is cut to the cap and marked; a row over the size cap halves its text until it fits', async () => {
  const long = `# T\n${'x'.repeat(500)}`;
  const a = await runDocs({ files: [{ path: 'a.md', content: long }] }, { maxTextBytes: 100 });
  const row = a.sink.rows('doc')[0]!;
  assert.deepEqual([Buffer.byteLength(row.text as string), (row.x as Record<string, unknown>)['docs.truncated']], [100, true]);
  const huge = 'y'.repeat(MAX_ROW_BYTES * 2);
  const b = await runDocs({ files: [{ path: 'b.md', content: `# B\n${huge}` }] }, { maxTextBytes: MAX_ROW_BYTES * 4 });
  const r = b.sink.rows('doc')[0]!;
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= MAX_ROW_BYTES);
  assert.equal((r.x as Record<string, unknown>)['docs.truncated'], true);
});

test('docs: documents that went away are marked gone with their edges; duplicates() lists skipped clones', async () => {
  const sink = memorySink();
  await seedRow(sink, 'doc', 'local/clone:old.md', 'docs');
  await seedRow(sink, 'edge', 'documents|local/clone:old.md|jira:A-1', 'docs');
  const { sink: s, source } = await runDocs({ files: [{ path: 'new.md', content: '# N' }] }, {}, sink);
  assert.deepEqual([s.gone('doc'), s.gone('edge')], [['local/clone:old.md'], ['documents|local/clone:old.md|jira:A-1']]);
  assert.deepEqual(source.duplicates(), []);
  const dup = createDocsSource({ roots: ['/a', '/b'], discover: (r) => [r === '/a' ? '/a/x' : '/b/x'], exec: fake({ origin: 'https://github.com/o/r.git' }) });
  await dup.plan(makeCtx());
  assert.equal(dup.duplicates().length, 1);
});
