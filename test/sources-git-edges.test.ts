// Edge cases of the pure and file-system parts of the git and docs sources: log and ref parsing of damaged input, manifest shapes, remote urls,
// clone discovery and the identity of a clone, refs and tree reading through a scripted git runner, watermarks, document kinds.
// Temporary folders and in-process fakes only: no network, no git process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverClones, planClones, readBlobs, readRefs, readTree } from '../lib/sources/git/access.ts';
import type { GitExec } from '../lib/sources/git/exec.ts';
import { tryText } from '../lib/sources/git/exec.ts';
import { scanManifests } from '../lib/sources/git/manifests.ts';
import { parseBatch, parseLog, parseRefs, ticketKeys } from '../lib/sources/git/parse.ts';
import { repoIdentity } from '../lib/sources/git/remote.ts';
import { memoryWatermarks } from '../lib/sources/git/watermark.ts';
import { docFacts, docIds, docKindOf, isDocPath, secretHints } from '../lib/sources/docs/classify.ts';

const SHA = (n: number): string => n.toString(16).padStart(40, '0');
const text = (s: string): Buffer => Buffer.from(s, 'utf8');
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-edges-')); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------- parse
const rec = (sha: string, fields: Partial<Record<'parents' | 'an' | 'ae' | 'cn' | 'ce' | 'at' | 'ct' | 'body', string>> = {}, tail = ''): string =>
  `\x01${sha}\x1f${fields.parents ?? ''}\x1f${fields.an ?? 'A'}\x1f${fields.ae ?? 'a@x.test'}\x1f${fields.cn ?? 'A'}\x1f${fields.ce ?? 'a@x.test'}\x1f${fields.at ?? '100'}\x1f${fields.ct ?? '100'}\x1f${fields.body ?? 'msg'}\x1e${tail}`;

test('parseLog: a record without its end mark, with too few fields or with a bad sha is skipped; a bad or huge time is 0', () => {
  const t = rec(SHA(1), { at: 'soon', ct: '99999999999999' }) + '\x01' + SHA(2) + '\x1fno end mark' + `\x01${SHA(3)}\x1fshort\x1e` + rec('zz', {}) + rec(SHA(4), { at: '-5' });
  const got = [...parseLog(t, 'none')];
  assert.deepEqual(got.map((c) => [c.sha, c.at, c.ct]), [[SHA(1), 0, 0], [SHA(4), 0, 100]]);
});

test('parseLog: lines mode counts files and sums numbers, `-` (binary) adds nothing; a merge has no statistics; files mode counts names', () => {
  const t = rec(SHA(1), {}, '\n3\t1\ta.txt\n-\t-\timg.png\n\nnot a stat line\n') + rec(SHA(2), { parents: `${SHA(1)} ${SHA(3)}` }, '\n9\t9\tx\n');
  const [one, merge] = [...parseLog(t, 'lines')];
  assert.deepEqual([one?.files, one?.insertions, one?.deletions], [2, 3, 1]);
  assert.deepEqual([merge?.files, merge?.parents.length], [undefined, 2]);
  const f = [...parseLog(rec(SHA(5), {}, '\na.txt\nb.txt\n\n   \n'), 'files')];
  assert.equal(f[0]?.files, 2);
  assert.equal([...parseLog(rec(SHA(6), {}, '\n1\t1\ta\n'), 'none')][0]?.files, undefined);
});

test('parseRefs: sorted by name whatever the input order; stash, notes, pull refs and tags on trees are left out; a remote without a slash keeps its name', () => {
  const line = (name: string, tip: string, type = 'commit', peeled = '', sym = ''): string => `${name}\x1f${tip}\x1f${peeled}\x1f${type}\x1f${sym}\x1f \x1f1700000000\x1f${peeled ? 'commit' : ''}`;
  const out = parseRefs([line('refs/tags/v1', SHA(9), 'tag', SHA(8)), line('refs/stash', SHA(7)), line('refs/heads/zeta', SHA(1)), line('refs/heads/alpha', SHA(2)), line('refs/remotes/solo', SHA(3)), line('refs/tags/tree', SHA(4), 'tree'), 'short\x1fline'].join('\n'));
  assert.deepEqual(out.map((r) => [r.name, r.short, r.kind]), [['refs/heads/alpha', 'alpha', 'branch'], ['refs/heads/zeta', 'zeta', 'branch'], ['refs/remotes/solo', 'solo', 'remote'], ['refs/tags/v1', 'v1', 'tag']]);
  assert.equal(out.find((r) => r.kind === 'tag')?.tip, SHA(8), 'a tag is peeled to its commit');
});

test('parseRefs: duplicate names keep their input order (the sort is stable)', () => {
  const line = (tip: number): string => `refs/heads/a\x1f${SHA(tip)}\x1f\x1fcommit\x1f\x1f \x1f1\x1f`;
  assert.deepEqual(parseRefs([line(2), line(1)].join('\n')).map((r) => r.tip), [SHA(2), SHA(1)]);
});

test('parseBatch: a header without a newline, a bad size or a short body stop the read; missing objects are skipped', () => {
  const ok = Buffer.concat([text(`${SHA(1)} blob 3\nabc\n`), text(`${SHA(2)} missing\n`), text(`${SHA(3)} blob 2\nhi\n`)]);
  assert.deepEqual([...parseBatch(ok)].map(([k, v]) => [k, v.toString()]), [[SHA(1), 'abc'], [SHA(3), 'hi']]);
  assert.equal(parseBatch(text(`${SHA(1)} blob 3`)).size, 0, 'no newline');
  assert.equal(parseBatch(text(`${SHA(1)} blob x\nabc\n`)).size, 0, 'size is not a number');
  assert.equal(parseBatch(text(`${SHA(1)} blob -1\nabc\n`)).size, 0, 'negative size');
  assert.equal(parseBatch(text(`${SHA(1)} blob 50\nabc\n`)).size, 0, 'size past the end');
  assert.equal(parseBatch(Buffer.alloc(0)).size, 0);
});

test('ticketKeys: a project list accepts lower-case branch names and drops others; the cap stops the scan', () => {
  assert.deepEqual(ticketKeys('acme-12-fix and ZED-4 and NODE-1', { projects: new Set(['ACME', 'NODE']) }), ['ACME-12', 'NODE-1']);
  assert.deepEqual(ticketKeys('acme-12'), [], 'lower case needs a project list');
  assert.deepEqual(ticketKeys('UTF-8 SHA-256 ABC-1'), ['ABC-1']);
  assert.deepEqual(ticketKeys('ABC-1 ABC-2 ABC-3', {}, 2), ['ABC-1', 'ABC-2']);
});

// ---------------------------------------------------------------- manifests
test('manifests: odd shapes are ignored without failing; every ecosystem leaves its facts; the output does not depend on the input order', () => {
  const files = new Map<string, string>([
    ['Directory.Build.props', '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Ignored" Version="1"/></ItemGroup></Project>'],
    ['old/app.csproj', '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>'],
    ['old2/app.vbproj', '<Project><PropertyGroup><TargetFrameworkVersion>banana</TargetFrameworkVersion></PropertyGroup></Project>'],
    ['pkg/array.json', '[]'],
    ['package.json', '[1,2]'],
    ['web/package.json', JSON.stringify({ packageManager: 'pnpm@9.0.0', dependencies: { zed: '1', alpha: '2', aaa: '3', Upper: '4', bad: 5 }, engines: { node: '>=20' } })],
    ['broken/package.json', '{'],
    ['py/pyproject.toml', ['[project]', 'requires-python = ">=3.11"', 'classifiers = ["x"]', 'dependencies = ["!!bad", "requests>=2", "pydantic[email]>=2; python_version>\'3\'"]', '', '[tool.uv]', ''].join('\n')],
    ['poet/pyproject.toml', ['[tool.poetry]', '[tool.poetry.dependencies]', 'python = "^3.10"', 'flask = { version = "^3", extras = ["x"] }', '[tool.poetry.group.test.dependencies]', 'pytest = "^8"'].join('\n')],
    ['plain/pyproject.toml', '[build-system]\nrequires = ["setuptools"]\n'],
    ['rust/Cargo.toml', '[package]\nname = "x"\n[dependencies]\nserde = "1"\n[dev-dependencies]\ntempfile = { version = "3" }\n[build-dependencies]\ncc = "1"\n[features]\nfoo = "bar"\n'],
    ['go/go.mod', 'module m\ngo 1.22\nrequire (\n\texample.test/a v1.0.0\n\texample.test/b v2.0.0 // indirect\n)\nrequire example.test/c v3.0.0\n'],
    ['global.json', '[1]'],
    ['sub/global.json', JSON.stringify({ sdk: { version: '8.0.100' } })],
    ['bad/global.json', '{{'],
    ['other/global.json', JSON.stringify({ sdk: { version: 'latest' } })],
    ['requirements-dev.txt', 'pytest==8\n-r base.txt\n# c\nhttps://x.test/p.whl\nrequests>=2 # why\nname @ git+https://x.test/r.git\n'],
    ['.nvmrc', 'v20.11.0\n'],
    ['.python-version', '3.12\n'],
    ['.node-version', 'lts/iron'],
  ]);
  const locks = ['pnpm-lock.yaml', 'a/yarn.lock', 'package-lock.json', 'poetry.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum'];
  const a = scanManifests(files, locks), b = scanManifests(new Map([...files].reverse()), [...locks].reverse());
  assert.deepEqual(a, b);
  assert.deepEqual(a.build.frameworks, ['flask', 'net48', 'net8.0']);
  assert.deepEqual(a.build.package_managers, ['cargo', 'go', 'nuget', 'npm', 'pip', 'pipenv', 'pnpm', 'poetry', 'uv', 'yarn'].sort());
  assert.deepEqual(a.build.sdk_versions, ['dotnet:8.0.100', 'go:1.22', 'node:20.11.0', 'node:>=20', 'python:3.12', 'python:>=3.11', 'python:^3.10']);
  assert.deepEqual(a.build.lockfiles, [...locks].sort());
  const names = a.packages.map((p) => `${p.ecosystem}:${p.name}`);
  assert.deepEqual(names.filter((n) => n.startsWith('npm:')), ['npm:aaa', 'npm:alpha', 'npm:zed'], 'ordered by name; an upper-case npm name is not valid');
  assert.ok(!names.includes('nuget:Ignored'), 'Directory.Build.props carries no packages');
  assert.ok(!names.includes('npm:bad'), 'a non-string spec is not a package');
  assert.ok(!names.some((n) => n.includes('!!bad')));
  assert.deepEqual(a.packages.filter((p) => p.ecosystem === 'cargo').map((p) => [p.name, p.scope, p.spec]), [['cc', 'build', '1'], ['serde', 'prod', '1'], ['tempfile', 'dev', '3']]);
  assert.deepEqual(a.packages.filter((p) => p.ecosystem === 'go').map((p) => p.name), ['example.test/a', 'example.test/c']);
  assert.deepEqual(a.packages.filter((p) => p.file === 'py/pyproject.toml').map((p) => [p.name, p.spec ?? null]), [['pydantic', '>=2'], ['requests', '>=2']]);
});

test('manifests: one package named twice in a file with two versions keeps both, ordered by version', () => {
  const r = scanManifests(new Map([['a.csproj', '<Project><ItemGroup><PackageReference Include="Lib" Version="2.0"/><PackageReference Include="Lib" Version="1.0"/><PackageReference Include="Bare"/></ItemGroup></Project>']]));
  assert.deepEqual(r.packages.map((p) => [p.name, p.spec]), [['Bare', undefined], ['Lib', '1.0'], ['Lib', '2.0']]);
});

test('manifests: the same package from two files, two specs and two scopes stays distinct and sorts by ecosystem, name, file, spec', () => {
  const j = (spec: string, field = 'dependencies'): string => JSON.stringify({ [field]: { left: spec, right: spec } });
  const r = scanManifests(new Map([['b/package.json', j('1')], ['a/package.json', j('1')], ['c/package.json', j('2')], ['d/package.json', j('1', 'devDependencies')], ['e/package.json', j('1')]]));
  assert.deepEqual(r.packages.map((p) => `${p.name}@${p.file}:${p.spec}:${p.scope}`), ['left@a/package.json:1:prod', 'left@b/package.json:1:prod', 'left@c/package.json:2:prod', 'left@d/package.json:1:dev', 'left@e/package.json:1:prod', 'right@a/package.json:1:prod', 'right@b/package.json:1:prod', 'right@c/package.json:2:prod', 'right@d/package.json:1:dev', 'right@e/package.json:1:prod']);
});

// ---------------------------------------------------------------- remote
test('remote: a bad percent escape is kept as written; a single-segment path has no org; an empty folder name is `repo`', () => {
  assert.equal(repoIdentity('https://dev.azure.com/acme/proj/_git/100%', 'x').name, '100%');
  const solo = repoIdentity('https://git.example.org/solo.git', 'x');
  assert.deepEqual([solo.id, solo.org, solo.name, solo.url], ['git.example.org/solo', undefined, 'solo', 'https://git.example.org/solo']);
  assert.deepEqual([repoIdentity(undefined, '').id, repoIdentity(undefined, '  ').name], ['local/repo', 'repo']);
  assert.equal(repoIdentity('https://dev.azure.com/acme/_git', 'f').host, 'local', 'no repository after _git');
  assert.equal(repoIdentity('git@ssh.dev.azure.com:v3/acme/proj', 'f').host, 'local');
  assert.equal(repoIdentity('https://acme.visualstudio.com/nothing', 'f').host, 'local');
});

// ---------------------------------------------------------------- clone discovery
test('discoverClones: a working copy, a bare repository and a nested one are found; a clone is not entered; depth, tool folders and unreadable folders are respected', () => {
  const root = tmp();
  const mk = (p: string, ...children: string[]): void => { fs.mkdirSync(path.join(root, p), { recursive: true }); for (const c of children) fs.mkdirSync(path.join(root, p, c), { recursive: true }); };
  mk('work/.git'); mk('bare', 'objects', 'refs'); fs.writeFileSync(path.join(root, 'bare', 'HEAD'), 'ref: refs/heads/main\n');
  mk('half'); fs.writeFileSync(path.join(root, 'half', 'HEAD'), 'x'); mk('half/objects');
  mk('work/inner/.git'); mk('group/deep/er/est/deepest/.git'); mk('node_modules/pkg/.git'); mk('a/b/c/d/.git');
  fs.writeFileSync(path.join(root, 'plain-file'), 'x');
  const found = discoverClones(root).map((p) => path.relative(root, p).replace(/\\/g, '/'));
  assert.deepEqual(found, ['a/b/c/d', 'bare', 'work']);
  assert.deepEqual(discoverClones(root, 1).map((p) => path.relative(root, p).replace(/\\/g, '/')), ['bare', 'work']);
  assert.deepEqual(discoverClones(root, 0), []);
  assert.deepEqual(discoverClones(path.join(root, 'work')), [path.join(root, 'work')], 'the root itself may be a clone');
  assert.deepEqual(discoverClones(path.join(root, 'does-not-exist')), []);
});

// ---------------------------------------------------------------- identity of a clone
const script = (answers: Record<string, string | Error>): GitExec => async (_cwd, args) => {
  const a = answers[args.join(' ')];
  if (a === undefined || a instanceof Error) throw a ?? new Error(`unexpected: ${args.join(' ')}`);
  return text(a);
};

test('planClones: origin wins; without it the first remote with a url is used; a clone listed twice or reached by two roots counts once; ids sort', async () => {
  const root = tmp(), mkdir = (n: string): string => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
  const [zed, alpha, up, dup, bare] = ['zed', 'alpha', 'up', 'dup', 'bare'].map(mkdir) as [string, string, string, string, string];
  const exec: GitExec = async (cwd, args) => {
    const sub = args.join(' ');
    if (sub === 'config --get remote.origin.url') {
      if (cwd === zed) return text('https://example.test/team/zed.git\n');
      if (cwd === alpha) return text('https://example.test/team/alpha.git\n');
      if (cwd === dup) return text('https://example.test/team/zed.git\n');
      throw new Error('no origin');
    }
    if (cwd === up) return text('remote.upstream.url https://example.test/team/up.git\nremote.other.url https://example.test/team/other.git\n');
    if (cwd === bare) return text('\n  \nremote.x.url\n');
    throw new Error('no remotes');
  };
  const p = await planClones({ roots: [root, root], discover: () => [zed, alpha, up, dup, bare, zed, alpha] }, exec);
  assert.deepEqual(p.repos.map((r) => r.identity.id), ['example.test/team/alpha', 'example.test/team/up', 'example.test/team/zed', 'local/bare']);
  assert.deepEqual(p.duplicates, [dup]);
});

// ---------------------------------------------------------------- refs, tree, blobs
const refLine = (name: string, tip: string, o: { type?: string; sym?: string; head?: boolean; date?: string } = {}): string => `${name}\x1f${tip}\x1f\x1f${o.type ?? 'commit'}\x1f${o.sym ?? ''}\x1f${o.head ? '*' : ' '}\x1f${o.date ?? '1700000000'}\x1f`;
const refsExec = (lines: string[] | Error): GitExec => async () => { if (lines instanceof Error) throw lines; return text(lines.join('\n')); };

test('readRefs: origin/HEAD names the default; else the checked-out branch; else main, master, develop, trunk; else the first branch tip is still the tree ref but there is no default', async () => {
  const viaSym = await readRefs(refsExec([refLine('refs/remotes/origin/HEAD', SHA(1), { sym: 'refs/remotes/origin/trunk' }), refLine('refs/remotes/origin/trunk', SHA(2)), refLine('refs/heads/feature', SHA(3), { head: true })]), '.');
  assert.deepEqual([viaSym.defaultBranch, viaSym.treeRef, viaSym.ok], ['trunk', SHA(2), true]);
  const viaHead = await readRefs(refsExec([refLine('refs/heads/work', SHA(4), { head: true }), refLine('refs/heads/main', SHA(5))]), '.');
  assert.deepEqual([viaHead.defaultBranch, viaHead.treeRef], ['work', SHA(4)]);
  const viaName = await readRefs(refsExec([refLine('refs/heads/zeta', SHA(6)), refLine('refs/heads/develop', SHA(7))]), '.');
  assert.deepEqual([viaName.defaultBranch, viaName.treeRef], ['develop', SHA(7)]);
  const staleSym = await readRefs(refsExec([refLine('refs/remotes/origin/HEAD', SHA(1), { sym: 'refs/remotes/origin/gone' }), refLine('refs/heads/master', SHA(8))]), '.');
  assert.equal(staleSym.defaultBranch, 'master');
  const none = await readRefs(refsExec([refLine('refs/heads/zeta', SHA(9)), refLine('refs/heads/alpha', SHA(10))]), '.');
  assert.deepEqual([none.defaultBranch, none.treeRef], [undefined, SHA(10)], 'no default, but a tree can still be read from the first branch');
  const tagsOnly = await readRefs(refsExec([refLine('refs/tags/v1', SHA(11))]), '.');
  assert.deepEqual([tagsOnly.defaultBranch, tagsOnly.treeRef, tagsOnly.refs.length], [undefined, undefined, 1]);
  const broken = await readRefs(refsExec(new Error('not a repository')), '.');
  assert.deepEqual([broken.ok, broken.refs, broken.treeRef], [false, [], undefined]);
});

test('readTree: a failed listing is empty; folders, submodules and names with control characters are left out', async () => {
  const entry = (mode: string, type: string, oid: number, size: string, p: string): string => `${mode} ${type} ${SHA(oid)} ${size.padStart(7)}\t${p}`;
  const listing = [entry('100644', 'blob', 1, '10', 'a.md'), entry('160000', 'commit', 2, '-', 'sub'), entry('100644', 'blob', 3, '5', 'bad\nname.md'), entry('100644', 'blob', 4, '7', 'dir/b.md')].join('\0');
  assert.deepEqual((await readTree(script({ 'ls-tree -r -z -l HEAD': listing }), '.', 'HEAD')).map((e) => e.path), ['a.md', 'dir/b.md']);
  assert.deepEqual(await readTree(script({}), '.', 'HEAD'), []);
});

test('readBlobs: nothing to ask is no call; a secret file is never asked for; one object is asked once; a binary blob is left out', async () => {
  const calls: string[] = [];
  const exec: GitExec = async (_c, _a, o) => { calls.push(o?.input ?? ''); return Buffer.concat([text(`${SHA(1)} blob 2\nhi\n`), Buffer.concat([text(`${SHA(2)} blob 3\n`), Buffer.from([65, 0, 66]), text('\n')])]); };
  const e = (oid: number, p: string) => ({ path: p, oid: SHA(oid), size: 1, mode: '100644', type: 'blob' });
  assert.equal((await readBlobs(exec, '.', [])).size, 0);
  assert.equal((await readBlobs(exec, '.', [e(9, '.env')])).size, 0);
  assert.equal(calls.length, 0);
  const got = await readBlobs(exec, '.', [e(1, 'a.txt'), e(1, 'copy.txt'), e(2, 'bin.dat'), e(9, 'id_rsa')]);
  assert.deepEqual([...got], [[SHA(1), 'hi']]);
  assert.equal(calls[0], `${SHA(1)}\n${SHA(2)}\n`);
});

test('tryText: a failing git command is null, not an error', async () => {
  assert.equal(await tryText(script({}), '.', ['x']), null);
  assert.equal(await tryText(script({ x: 'ok' }), '.', ['x']), 'ok');
});

// ---------------------------------------------------------------- watermarks
test('memoryWatermarks: starts from the given entries, overwrites, lists sorted by key', async () => {
  const w = memoryWatermarks([['b', '2'], ['a', '1']]);
  assert.equal(await w.get('a'), '1');
  assert.equal(w.get('zz'), undefined);
  await w.set('c', '3'); await w.set('a', 'one');
  assert.deepEqual(w.entries(), [['a', 'one'], ['b', '2'], ['c', '3']]);
  assert.deepEqual(memoryWatermarks().entries(), []);
});

// ---------------------------------------------------------------- docs classification
test('docKindOf and isDocPath: the folder or the name decides the kind; vendored, secret, control-character and over-long paths are not documents', () => {
  const k = docKindOf;
  assert.deepEqual([k('README'), k('docs/readme.en.md'), k('CLAUDE.md'), k('.github/copilot-instructions.md'), k('sub/.claude/x.md'), k('.claude/x.md')], Array(6).fill('readme').fill('agent_instructions', 2));
  assert.deepEqual([k('docs/decisions/a.md'), k('adr-0001.md'), k('x/plan/a.md'), k('rfcs/a.md'), k('design/a.md'), k('ops/playbooks/a.md'), k('docs/db-runbook.md'), k('registry/a.md'), k('register-of-risks.md'), k('misc/a.md')], ['adr', 'adr', 'plan', 'spec', 'spec', 'runbook', 'runbook', 'register', 'register', 'other']);
  assert.equal(isDocPath('docs/a.md'), true);
  assert.equal(isDocPath('docs/a.txt'), false);
  assert.equal(isDocPath('node_modules/x/a.md'), false);
  assert.equal(isDocPath('docs/a\nb.md'), false);
  assert.equal(isDocPath(`${'d/'.repeat(260)}a.md`), false);
  assert.deepEqual(docIds('r', ['z.md', 'a.md', 'a.txt']), ['r:a.md', 'r:z.md']);
});

test('docFacts: front matter title wins, an unclosed front matter is plain text, fenced headings and a cap are respected', () => {
  assert.deepEqual(docFacts('---\ntitle: "Front"\nauthor: x\n---\n# Body\n## Two\n```\n# not a heading\n```\n~~~\n# nor this\n~~~\n### Three ###\n'), { title: 'Front', headings: ['Body', 'Two', 'Three'] });
  assert.deepEqual(docFacts('---\nno end\n# Real title'), { title: 'Real title', headings: ['Real title'] });
  assert.deepEqual(docFacts('---\nauthor: x\n---\nplain\n'), { headings: [] });
  assert.deepEqual(docFacts('# A\n# B\n# C\n', 2), { title: 'A', headings: ['A', 'B'] });
  assert.equal(docFacts(`# ${'x'.repeat(500)}`).title?.length, 200);
});

test('secretHints names the pattern, never the match', () => {
  const key = ['gh', 'p_'].join('') + 'A'.repeat(24);
  const hints = secretHints(`${"-----BEGIN RSA PRIVATE"} KEY-----\nAccountKey=${'a'.repeat(30)}\nPassword=hunter22\n${'AK' + 'IA'}${'A'.repeat(16)}\n${key}`);
  assert.deepEqual(hints, ['private key block', 'storage or service bus key', 'password in a connection string', 'cloud access key id', 'access token']);
  assert.deepEqual(secretHints('nothing here'), []);
});

test('discoverClones: the result is sorted even when the file system lists folders in another order', (ctx) => {
  const root = tmp();
  for (const n of ['b', 'a', 'c']) fs.mkdirSync(path.join(root, n, '.git'), { recursive: true });
  const real = fs.readdirSync.bind(fs);
  ctx.mock.method(fs, 'readdirSync', (p: fs.PathLike, o: never) => (real(p, o) as unknown as fs.Dirent[]).reverse());
  assert.deepEqual(discoverClones(root).map((p) => path.basename(p)), ['a', 'b', 'c']);
});
