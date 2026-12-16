// The pure parts of the git source: remote -> repo id, ticket keys, log and tree parsing, manifests. No git process, no file system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { repoIdentity } from '../lib/sources/git/remote.ts';
import { isSha, parseAgg, parseBatch, parseLog, parseRefs, parseTree, ticketKeys, LOG_FORMAT, isoOf } from '../lib/sources/git/parse.ts';
import { isLockfile, isManifest, scanManifests } from '../lib/sources/git/manifests.ts';
import { baseName, extOf, isSecretFile, isSettingsFile, isVendored } from '../lib/sources/git/paths.ts';
import { capBytes } from '../lib/sources/git/source.ts';

// ---------- remote ----------
test('remote: Azure DevOps urls of every shape give azure-devops/<org>/<project>/<repo>, lower case, credentials dropped', () => {
  const want = 'azure-devops/acme/platform team/billing api';
  for (const u of [
    'https://dev.azure.com/Acme/Platform%20Team/_git/Billing%20API',
    'https://Acme@dev.azure.com/Acme/Platform%20Team/_git/Billing%20API',
    'https://user:s3cret@dev.azure.com/Acme/Platform%20Team/_git/Billing%20API',
    'git@ssh.dev.azure.com:v3/Acme/Platform%20Team/Billing%20API',
    'https://acme.visualstudio.com/DefaultCollection/Platform%20Team/_git/Billing%20API',
    'https://acme.visualstudio.com/Platform%20Team/_git/Billing%20API.git',
  ]) { const r = repoIdentity(u, 'x'); assert.equal(r.id, want, u); assert.equal(r.host, 'azure-devops'); assert.equal(r.org, 'Acme'.toLowerCase() === r.org?.toLowerCase() ? r.org : 'x'); assert.ok(!/s3cret|@/.test(JSON.stringify(r)), `no credential in ${u}`); }
  const r = repoIdentity('https://dev.azure.com/Acme/Platform%20Team/_git/Billing%20API', 'x');
  assert.deepEqual([r.org, r.project, r.name], ['Acme', 'Platform Team', 'Billing API'], 'name keeps the spelling of the remote');
  assert.equal(r.url, 'https://dev.azure.com/Acme/Platform%20Team/_git/Billing%20API');
});
test('remote: a project-less Azure DevOps url uses the repo name as the project', () => {
  assert.equal(repoIdentity('https://dev.azure.com/acme/_git/solo', 'x').id, 'azure-devops/acme/solo/solo');
});
test('remote: GitHub, GitLab with groups, other hosts, scp form', () => {
  assert.deepEqual([repoIdentity('https://github.com/Acme/Widgets.git', 'x').id, repoIdentity('git@github.com:Acme/Widgets.git', 'x').id, repoIdentity('ssh://git@github.com/Acme/Widgets', 'x').id], ['github/acme/widgets', 'github/acme/widgets', 'github/acme/widgets']);
  const g = repoIdentity('https://gitlab.com/acme/group/sub/tool.git', 'x');
  assert.deepEqual([g.id, g.host, g.org, g.name], ['gitlab/acme/group/sub/tool', 'gitlab', 'acme/group/sub', 'tool']);
  const o = repoIdentity('https://git.example.org:8443/team/tool.git', 'x');
  assert.deepEqual([o.id, o.host], ['git.example.org/team/tool', 'git.example.org']);
  assert.ok(o.id.startsWith(`${o.host}/`));
});
test('remote: no remote, a local path or garbage give local/<folder>', () => {
  for (const u of [undefined, '', '   ', 'C:\\work\\repo', '/srv/git/repo.git', '../other', 'file:///x/y', 'nonsense', 'https://dev.azure.com/only-org']) {
    const r = repoIdentity(u, 'My Repo');
    assert.deepEqual([r.id, r.host, r.name], ['local/my repo', 'local', 'My Repo'], String(u));
  }
});

// ---------- ticket keys ----------
test('ticket keys: found in subject text and branch names, sorted, deduplicated', () => {
  assert.deepEqual(ticketKeys('ACME-12: fix; also WEB-3 and ACME-12 again'), ['ACME-12', 'WEB-3']);
  assert.deepEqual(ticketKeys('feature/ACME-5-encryption-v3'), ['ACME-5']);
  assert.deepEqual(ticketKeys('Refs: ACME-5.\nThanks'), ['ACME-5']);
  assert.deepEqual(ticketKeys('[SE-495] done (ST-5469)'), ['SE-495', 'ST-5469']);
});
test('ticket keys: look-alikes are not keys', () => {
  assert.deepEqual(ticketKeys('UTF-8 and SHA-256, CVE-2024-1234, ISO-8601, HTTP-2, x86-64, acme-12, ACME-0, ACME-12345678, ABCDEFGHIJKL-1, ACME-12abc, v2-3'), []);
  assert.deepEqual(ticketKeys('ACME-12abc'), []);
});
test('ticket keys: a project list restricts keys and accepts lower case', () => {
  const p = new Set(['ACME']);
  assert.deepEqual(ticketKeys('feature/acme-12-x and WEB-3 and ACME-7', { projects: p }), ['ACME-12', 'ACME-7']);
  assert.deepEqual(ticketKeys('UTF-8', { projects: p }), []);
});
test('ticket keys: at most max keys', () => {
  const t = Array.from({ length: 50 }, (_, i) => `ACME-${i + 1}`).join(' ');
  assert.equal(ticketKeys(t, {}, 20).length, 20);
});

// ---------- log ----------
const SHA = (n: number): string => n.toString(16).padStart(40, '0');
const rec = (n: number, parents: number[], body: string, num = ''): string => `\x01${SHA(n)}\x1f${parents.map(SHA).join(' ')}\x1fAna Torres\x1fana@acme.example\x1fCI Bot\x1fci@acme.example\x1f1780000000\x1f1780000100\x1f${body}\x1e\n\n${num}`;
test('parseLog: header fields, merge without files, numstat totals including binary files and renames', () => {
  const text = rec(2, [1], 'ACME-1: subject\n\nbody\n', '3\t1\ta.cs\n-\t-\timg.png\n0\t0\told.cs => new.cs\n') + rec(3, [1, 2], "Merge branch 'x'\n") + rec(1, [], 'first\n');
  const [c2, c3, c1] = [...parseLog(text, 'lines')];
  assert.deepEqual([c2!.sha, c2!.parents, c2!.authorName, c2!.authorEmail, c2!.committerName, c2!.at, c2!.ct], [SHA(2), [SHA(1)], 'Ana Torres', 'ana@acme.example', 'CI Bot', 1780000000, 1780000100]);
  assert.deepEqual([c2!.files, c2!.insertions, c2!.deletions], [3, 3, 1]);
  assert.equal(c2!.body, 'ACME-1: subject\n\nbody\n');
  assert.equal(c3!.files, undefined, 'a merge lists no files');
  assert.deepEqual([c1!.parents, c1!.files], [[], 0]);
  assert.deepEqual([...parseLog(text, 'none')].map((c) => c.files), [undefined, undefined, undefined]);
  const names = rec(2, [1], 'x\n', 'a.cs\nb/c.cs\n') + rec(3, [1, 2], 'merge\n') + rec(1, [], 'first\n');
  assert.deepEqual([...parseLog(names, 'files')].map((c) => [c.files, c.insertions]), [[2, undefined], [undefined, undefined], [0, undefined]], '`files` counts names; a merge has none');
});
test('parseLog: a body with the field separator survives; a damaged record is skipped', () => {
  const t = `\x01${SHA(1)}\x1f\x1fA\x1fa@x\x1fA\x1fa@x\x1f1\x1f1\x1fone\x1ftwo\n\x1e\n` + '\x01nothex\x1fjunk\n\x1e\n' + rec(2, [1], 'ok\n');
  const all = [...parseLog(t, 'none')];
  assert.deepEqual(all.map((c) => c.sha), [SHA(1), SHA(2)]);
  assert.equal(all[0]!.body, 'one\x1ftwo\n');
});
test('parseAgg and isoOf', () => {
  assert.deepEqual([...parseAgg(`\x01${SHA(1)}\x1fAna\x1fa@x\x1f1780000000\n\x01bad\x1fx`)], [{ sha: SHA(1), name: 'Ana', email: 'a@x', at: 1780000000 }]);
  assert.equal(isoOf(1780000000), '2026-05-28T20:26:40.000Z');
  assert.ok(isSha(SHA(7)) && !isSha('abc'));
  assert.ok(LOG_FORMAT.startsWith('%x01'));
});

// ---------- refs, tree, batch ----------
test('parseRefs: branches, remote branches, peeled tags; stash and notes are left out', () => {
  const l = (name: string, obj: string, star: string, type: string, sym: string, head: string, d: number, starType = ''): string => [name, obj, star, type, sym, head, String(d), starType].join('\x1f');
  const text = [
    l('refs/heads/main', SHA(1), '', 'commit', '', '*', 10), l('refs/remotes/origin/HEAD', SHA(1), '', 'commit', 'refs/remotes/origin/main', ' ', 10), l('refs/remotes/origin/feature/x', SHA(2), '', 'commit', '', ' ', 20),
    l('refs/tags/v1', SHA(9), SHA(3), 'tag', '', ' ', 30, 'commit'), l('refs/tags/light', SHA(4), '', 'commit', '', ' ', 40), l('refs/stash', SHA(5), '', 'commit', '', ' ', 5), l('refs/notes/x', SHA(6), '', 'commit', '', ' ', 5), l('refs/tags/tree-tag', SHA(8), SHA(7), 'tag', '', ' ', 1, 'tree'), l('refs/tags/blob', SHA(6), '', 'blob', '', ' ', 1),
  ].join('\n');
  const refs = parseRefs(text);
  assert.deepEqual(refs.map((r) => [r.kind, r.short, r.tip]), [['branch', 'main', SHA(1)], ['remote', 'HEAD', SHA(1)], ['remote', 'feature/x', SHA(2)], ['tag', 'light', SHA(4)], ['tag', 'v1', SHA(3)]].sort((a, b) => (`refs/${a[0] === 'branch' ? 'heads' : a[0] === 'remote' ? 'remotes/origin' : 'tags'}/${a[1]}` < `refs/${b[0] === 'branch' ? 'heads' : b[0] === 'remote' ? 'remotes/origin' : 'tags'}/${b[1]}` ? -1 : 1)));
  assert.equal(refs.find((r) => r.short === 'main')!.head, true);
});
test('parseTree reads sizes, tabs in names are kept; parseBatch pairs objects with content and skips missing ones', () => {
  const t = [`100644 blob ${SHA(1)}     12\ta b.md`, `160000 commit ${SHA(2)}      -\tsub`, `100644 blob ${SHA(3)}      0\tdir/x\ty.txt`, 'garbage'].join('\0');
  assert.deepEqual(parseTree(t).map((e) => [e.path, e.type, e.size]), [['a b.md', 'blob', 12], ['sub', 'commit', 0], ['dir/x\ty.txt', 'blob', 0]]);
  const body = Buffer.from('héllo');
  const buf = Buffer.concat([Buffer.from(`${SHA(1)} blob ${body.length}\n`), body, Buffer.from('\n'), Buffer.from(`${SHA(2)} missing\n`), Buffer.from(`${SHA(3)} blob 3\nabc\n`)]);
  const m = parseBatch(buf);
  assert.deepEqual([...m.keys()], [SHA(1), SHA(3)]);
  assert.equal(m.get(SHA(1))!.toString(), 'héllo');
});

// ---------- paths ----------
test('paths: secrets are never readable, settings files are named only, vendored folders are skipped', () => {
  for (const p of ['.env', '.env.production', 'a/b/.env.local', 'cert.pfx', 'key.pem', 'id_rsa', '.npmrc', 'secrets.json', 'x/server.key']) assert.ok(isSecretFile(p), p);
  for (const p of ['README.md', 'envelope.md', 'src/environment.ts', 'appsettings.json']) assert.ok(!isSecretFile(p), p);
  for (const p of ['appsettings.json', 'src/Api/appsettings.Production.json', 'local.settings.json', 'web.config', 'Properties/launchSettings.json']) assert.ok(isSettingsFile(p), p);
  assert.ok(!isSettingsFile('node_modules/x/appsettings.json') && !isSettingsFile('package.json'));
  assert.ok(isVendored('a/node_modules/b/c.md') && isVendored('bin/Debug/x.dll') && !isVendored('src/bin.md') && !isVendored('README.md'));
  assert.deepEqual([extOf('a/B.CSPROJ'), extOf('Makefile'), extOf('.gitignore'), baseName('a/b/c.txt')], ['csproj', '', '', 'c.txt']);
});
test('capBytes cuts at a character boundary and says so', () => {
  assert.deepEqual(capBytes('abc', 10), { text: 'abc', cut: false });
  const r = capBytes('ééé', 5);
  assert.deepEqual([r.text, r.cut], ['éé', true]);
  assert.ok(Buffer.byteLength(r.text) <= 5);
});

// ---------- manifests ----------
const files = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));
test('manifests: csproj targets, package references (attribute and child Version), Update, conditions', () => {
  const cs = `<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net6.0</TargetFramework></PropertyGroup><ItemGroup>
<PackageReference Include="Acme.Core" Version="2.4.1" />
<PackageReference Include="Newtonsoft.Json"><Version>13.0.3</Version></PackageReference>
<PackageReference Update="Microsoft.SourceLink.GitHub" Version="8.0.0" PrivateAssets="All" />
<PackageReference Include="Central.Managed" />
<PackageReference Include="bad name" Version="1" /></ItemGroup></Project>`;
  const f = scanManifests(files({ 'src/A/A.csproj': cs }));
  assert.deepEqual(f.build.frameworks, ['net6.0']);
  assert.deepEqual(f.build.package_managers, ['nuget']);
  assert.deepEqual(f.packages.map((p) => [p.name, p.spec ?? null, p.scope]), [['Acme.Core', '2.4.1', 'prod'], ['Central.Managed', null, 'prod'], ['Microsoft.SourceLink.GitHub', '8.0.0', 'prod'], ['Newtonsoft.Json', '13.0.3', 'prod']]);
  assert.ok(f.packages.every((p) => p.ecosystem === 'nuget' && p.file === 'src/A/A.csproj'));
});
test('manifests: several targets, an old-style project, packages.config, central versions, global.json', () => {
  const f = scanManifests(files({
    'a/Multi.csproj': '<Project><PropertyGroup><TargetFrameworks>net8.0;netstandard2.0;$(Custom)</TargetFrameworks></PropertyGroup></Project>',
    'b/Old.csproj': '<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>',
    'b/packages.config': '<packages><package id="Log4net" version="2.0.8" targetFramework="net461" /></packages>',
    'Directory.Packages.props': '<Project><ItemGroup><PackageVersion Include="Central.Managed" Version="1.0.0" /></ItemGroup></Project>',
    'global.json': '{"sdk":{"version":"8.0.100"}}',
    '.nvmrc': 'v20.11.0\n',
  }));
  assert.deepEqual(f.build.frameworks, ['net461', 'net48', 'net8.0', 'netstandard2.0']);
  assert.deepEqual(f.build.sdk_versions, ['dotnet:8.0.100', 'node:20.11.0']);
  assert.deepEqual(f.packages.map((p) => [p.name, p.spec, p.scope]), [['Central.Managed', '1.0.0', 'central'], ['Log4net', '2.0.8', 'prod']]);
});
test('manifests: package.json dependencies by scope, frameworks, engines, package manager, lockfiles', () => {
  const pj = JSON.stringify({ name: 'x', packageManager: 'pnpm@9.1.0', engines: { node: '>=20' }, dependencies: { react: '18.3.1', '@acme/ui-kit': '^1.4.0', 'Bad Name': '1' }, devDependencies: { vitest: '^2.0.0' }, peerDependencies: { vue: '^3' } });
  const f = scanManifests(files({ 'package.json': pj }), ['pnpm-lock.yaml', 'packages/a/yarn.lock']);
  assert.deepEqual(f.packages.map((p) => [p.name, p.spec, p.scope]), [['@acme/ui-kit', '^1.4.0', 'prod'], ['react', '18.3.1', 'prod'], ['vitest', '^2.0.0', 'dev'], ['vue', '^3', 'peer']]);
  assert.deepEqual(f.build, { frameworks: ['react'], sdk_versions: ['node:>=20'], package_managers: ['pnpm', 'yarn'], lockfiles: ['packages/a/yarn.lock', 'pnpm-lock.yaml'] });
});
test('manifests: python (pyproject PEP 621 and poetry, requirements), rust, go, maven', () => {
  const py = `[project]\nname = "x"\nrequires-python = ">=3.10"\ndependencies = [\n  "fastapi>=0.110",\n  "requests[socks] (>=2.31) ; python_version > '3.8'",\n]\n[project.optional-dependencies]\ntest = ["pytest==8.0.0"]\n`;
  const poetry = `[tool.poetry]\nname = "y"\n[tool.poetry.dependencies]\npython = "^3.11"\ndjango = "^5.0"\nboto3 = { version = "^1.34", optional = true }\n[tool.poetry.group.dev.dependencies]\nblack = "24.1.0"\n`;
  const f = scanManifests(files({ 'a/pyproject.toml': py, 'b/pyproject.toml': poetry, 'requirements.txt': '# c\nflask==3.0.0\n-r other.txt\ngit+https://x/y.git\nnumpy>=1.26  # inline\n', 'requirements-dev.txt': 'pytest\n' }));
  const by = (n: string, file: string) => f.packages.find((p) => p.name === n && p.file === file);
  assert.deepEqual([by('fastapi', 'a/pyproject.toml')?.spec, by('requests', 'a/pyproject.toml')?.spec, by('pytest', 'a/pyproject.toml')?.scope], ['>=0.110', '>=2.31', 'test']);
  assert.deepEqual([by('django', 'b/pyproject.toml')?.spec, by('boto3', 'b/pyproject.toml')?.spec, by('black', 'b/pyproject.toml')?.scope], ['^5.0', '^1.34', 'dev']);
  assert.deepEqual([by('flask', 'requirements.txt')?.spec, by('numpy', 'requirements.txt')?.spec, by('pytest', 'requirements-dev.txt')?.scope], ['==3.0.0', '>=1.26', 'dev']);
  assert.equal(f.packages.filter((p) => p.file === 'requirements.txt').length, 2, 'options and urls are not packages');
  assert.deepEqual(f.build.frameworks, ['django', 'fastapi', 'flask']);
  assert.deepEqual(f.build.sdk_versions, ['python:>=3.10', 'python:^3.11']);
  assert.deepEqual(f.build.package_managers, ['pip', 'poetry']);
});
test('manifests: cargo, go.mod (indirect left out), maven', () => {
  const f = scanManifests(files({
    'Cargo.toml': '[package]\nname = "x"\n[dependencies]\nserde = "1.0"\ntokio = { version = "1.35", features = ["full"] }\n[dev-dependencies]\ncriterion = "0.5"\n',
    'go.mod': 'module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.1.0 // indirect\n)\nrequire github.com/e/f v2.0.0\n',
    'pom.xml': '<project><properties><java.version>17</java.version></properties><dependencies><dependency><groupId>org.x</groupId><artifactId>lib</artifactId><version>1.0</version></dependency><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13</version><scope>test</scope></dependency></dependencies></project>',
  }));
  const names = f.packages.map((p) => `${p.ecosystem}:${p.name}@${p.spec}/${p.scope}`);
  assert.deepEqual(names, ['cargo:criterion@0.5/dev', 'cargo:serde@1.0/prod', 'cargo:tokio@1.35/prod', 'go:github.com/a/b@v1.2.3/prod', 'go:github.com/e/f@v2.0.0/prod', 'maven:junit:junit@4.13/dev', 'maven:org.x:lib@1.0/prod']);
  assert.deepEqual(f.build.sdk_versions, ['go:1.22', 'java:17']);
});
test('manifests: hostile text gives no facts and no throw; the same files in any order give the same facts', () => {
  const junk = files({ 'package.json': '{not json', 'a.csproj': '<PackageReference Include="' + 'x'.repeat(5000), 'pyproject.toml': '[[[\n=\n', 'go.mod': '\0\0', 'global.json': '[]' });
  assert.doesNotThrow(() => scanManifests(junk));
  const a = files({ 'x/A.csproj': '<PackageReference Include="B" Version="1"/>', 'y/package.json': '{"dependencies":{"a":"1"}}' });
  const b = files({ 'y/package.json': '{"dependencies":{"a":"1"}}', 'x/A.csproj': '<PackageReference Include="B" Version="1"/>' });
  assert.deepEqual(scanManifests(a), scanManifests(b));
});
test('manifest and lockfile name rules', () => {
  for (const p of ['a/B.csproj', 'package.json', 'x/go.mod', 'requirements-dev.txt', 'Directory.Packages.props', '.nvmrc']) assert.ok(isManifest(p), p);
  for (const p of ['README.md', 'package-lock.json', 'tsconfig.json']) assert.ok(!isManifest(p), p);
  assert.ok(isLockfile('a/yarn.lock') && isLockfile('Cargo.lock') && !isLockfile('package.json'));
});
