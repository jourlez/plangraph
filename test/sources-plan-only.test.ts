// A plan that is told which units will load (`Source.plan(ctx, only)`, what `ingest source --unit` passes): the Azure DevOps source asks for the projects named and never for the
// list of every project, the git and docs sources name only the clones they remember for those repositories, and each of them falls back to the whole plan when it cannot be sure.
// The counts are requests (through the real read-only client over a fake fetch) and git processes (through a counting runner over real clones in a temp folder). No network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { adoSource } from '../lib/sources/ado/index.ts';
import type { AdoOptions } from '../lib/sources/ado/index.ts';
import { createDocsSource } from '../lib/sources/docs/source.ts';
import { planClones } from '../lib/sources/git/access.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import type { GitExec } from '../lib/sources/git/exec.ts';
import { createGitSource, memoryWatermarks } from '../lib/sources/git/index.ts';
import { ORG, adoWorld, ctxFor } from './helpers/ado-world.ts';
import type { World } from './helpers/ado-world.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { git, makeCtx, newRepo, tmp } from './sources-git-kit.ts';

// ---------------------------------------------------------------- Azure DevOps
const PROJECTS = 40;
const pad = (n: number): string => String(n).padStart(2, '0');
/** An organization of 40 projects (`p00`..`p39`) with two repositories each (`r1`, and `r2` which is disabled in `p07`), beside the fixture's `platform`. */
function bigOrg(): World {
  const w = adoWorld();
  const names = Array.from({ length: PROJECTS }, (_, i) => `p${pad(i)}`);
  w.override((u) => {
    const p = decodeURIComponent(u.pathname).replace(/^\/acme\//, '');
    if (p === '_apis/projects') { const top = Number(u.searchParams.get('$top') ?? 100), skip = Number(u.searchParams.get('$skip') ?? 0); return { count: names.length, value: names.map((name) => ({ id: `id-${name}`, name })).slice(skip, skip + top) }; }
    const one = /^_apis\/projects\/(.+)$/.exec(p);
    if (one) { const hit = names.find((n) => n.toLowerCase() === one[1]!.toLowerCase()); return hit === undefined ? { __status: 404 } : { id: `id-${hit}`, name: hit }; }
    const list = /^([^/]+)\/_apis\/git\/repositories$/.exec(p);
    if (list && list[1] !== 'platform') {
      const hit = names.find((n) => n.toLowerCase() === list[1]!.toLowerCase());
      if (hit === undefined) return { __status: 404 };
      return { count: 2, value: ['r1', 'r2'].map((name) => ({ id: `guid-${hit}-${name}`, name, project: { id: `id-${hit}`, name: hit }, defaultBranch: 'refs/heads/main', isDisabled: hit === 'p07' && name === 'r2' })) };
    }
    if (/^p\d\d\/_apis\/git\/repositories\/[^/]+\/pullrequests$/.test(p)) return { count: 0, value: [] };
    return undefined;
  });
  return w;
}
const make = (w: World, extra: Partial<AdoOptions> = {}) => adoSource({ org: ORG, get: w.get, ...extra });
const paths = (w: World): string[] => w.calls.map((c) => decodeURIComponent(new URL(c).pathname).replace(/^\/acme\//, ''));
const ids = (units: Array<{ id: string }>): string[] => units.map((u) => u.id);

test('ado, measured: a whole plan asks for the project list and the repository list of every project; a plan for one repository asks for one list', async () => {
  const whole = bigOrg();
  const units = await make(whole).plan(ctxFor());
  assert.equal(units.length, PROJECTS * 3 - 1);
  assert.equal(whole.calls.length, 1 + PROJECTS, 'one page of projects, then the repositories of each of the 40');

  const one = bigOrg(), src = make(one);
  assert.deepEqual(ids(await src.plan(ctxFor(), ['prs:p07/r1'])), ['prs:p07/r1']);
  assert.deepEqual(paths(one), ['p07/_apis/git/repositories']);
  assert.equal(one.calls.some((c) => new URL(c).pathname === '/acme/_apis/projects'), false, 'the list of every project is never asked for');
  // the load reads the same repository list from memory: only the pull requests are new requests
  const run = await src.load({ id: 'prs:p07/r1', label: '' }, memorySink(), ctxFor());
  assert.deepEqual(run.errors, []);
  assert.equal(paths(one).filter((p) => p === 'p07/_apis/git/repositories').length, 1);
});

test('ado: the units named come back in the order of a whole plan, one request per project named', async () => {
  const w = bigOrg();
  const got = await make(w).plan(ctxFor(), ['prs:p09/r2', 'project:p09', 'prs:p03/r1', 'prs:p09/r1', 'prs:p03/r1']);
  assert.deepEqual(ids(got), ['prs:p03/r1', 'project:p09', 'prs:p09/r1', 'prs:p09/r2']);
  assert.deepEqual(got.map((u) => u.label), ['acme/p03/r1 pull requests', 'acme/p09', 'acme/p09/r1 pull requests', 'acme/p09/r2 pull requests']);
  assert.deepEqual(paths(w), ['p03/_apis/git/repositories', '_apis/projects/p09', 'p09/_apis/git/repositories']);
  const all = ids(await make(bigOrg()).plan(ctxFor()));
  assert.deepEqual(ids(got), all.filter((id) => ids(got).includes(id)), 'the same order as the whole plan');
});

test('ado: what is not there has no unit: an unknown project or repository, a disabled repository, another spelling, a project outside sources.ado.projects, an id of another source', async () => {
  const w = bigOrg(), src = make(w);
  assert.deepEqual(ids(await src.plan(ctxFor(), ['project:nope', 'prs:nope/r1'])), []);
  assert.deepEqual(ids(await src.plan(ctxFor(), ['prs:p07/r9', 'prs:p07/r2'])), [], 'r9 does not exist and r2 is disabled');
  // Azure DevOps answers a name in any case; the row ids are built from the name, so only the organization's own spelling is a unit
  assert.deepEqual(ids(await src.plan(ctxFor(), ['project:P07', 'prs:P07/r1'])), []);
  w.calls.length = 0;
  assert.deepEqual(ids(await make(w, { projects: ['p01'] }).plan(ctxFor(), ['prs:p07/r1', 'project:p07', 'prs:p01/r1'])), ['prs:p01/r1']);
  assert.deepEqual(paths(w), ['p01/_apis/git/repositories'], 'a project that is not configured costs no request');
  w.calls.length = 0;
  assert.deepEqual(ids(await src.plan(ctxFor(), ['local/acme-api', 'prs:', 'prs:p07', 'project:', 'catalog'])), []);
  assert.equal(w.calls.length, 0);
});

test('ado: a project that cannot be looked up fails its own units and no other; an empty list of units is the whole plan', async () => {
  const w = bigOrg();
  w.fail(/\/p07\/_apis\/git\/repositories/, 403);
  w.fail(/\/_apis\/projects\/p05/, 500);
  const got = await make(w).plan(ctxFor(), ['prs:p07/r1', 'project:p07', 'project:p05', 'prs:p05/r1', 'prs:p03/r1', 'project:nope']);
  assert.deepEqual(got.map((u) => [u.id, u.error?.replace(/:.*/, '')]), [['prs:p03/r1', undefined], ['project:p05', 'the project'], ['prs:p05/r1', undefined], ['project:p07', undefined], ['prs:p07/r1', 'the repository list']]);
  assert.match(got.at(-1)?.error ?? '', /^the repository list: forbidden 403: /);
  const whole = bigOrg();
  assert.equal((await make(whole).plan(ctxFor(), [])).length, PROJECTS * 3 - 1);
});

test('ado: the acme project unit and a pull request unit load from a plan that named them, with the rows of a whole plan', async () => {
  const a = adoWorld(), b = adoWorld(), sa = memorySink(), sb = memorySink(), srcA = make(a), srcB = make(b);
  const wanted = ['project:platform', 'prs:platform/acme-api'];
  for (const u of (await srcA.plan(ctxFor())).filter((x) => wanted.includes(x.id))) await srcA.load(u, sa, ctxFor());
  const named = await srcB.plan(ctxFor(), wanted);
  assert.deepEqual(ids(named), wanted);
  for (const u of named) await srcB.load(u, sb, ctxFor());
  for (const k of sa.kinds()) assert.deepEqual(sb.rows(k), sa.rows(k), k);
  assert.equal(b.calls.some((c) => new URL(c).pathname === '/acme/_apis/projects'), false);
});

// ---------------------------------------------------------------- git and docs
const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const CLONES = 12;
function clones(n = CLONES): { root: string; dirs: string[] } {
  const root = fs.realpathSync.native(tmp());
  made.push(root);
  return { root, dirs: Array.from({ length: n }, (_, i) => newRepo(root, `clone-${pad(i)}`)) };
}
function counting(): { exec: GitExec; calls: Array<{ dir: string; args: readonly string[] }> } {
  const calls: Array<{ dir: string; args: readonly string[] }> = [];
  return { calls, exec: (dir, args, o) => { calls.push({ dir, args }); return nodeGitExec(dir, args, o); } };
}

test('git, measured: a whole plan starts one git process per clone; a plan for repositories it has seen starts one per repository named', async () => {
  const c = clones(), wm = memoryWatermarks(), first = counting();
  const whole = await planClones({ roots: [c.root] }, first.exec, { marks: wm, prefix: 'git-clone:' });
  assert.equal(whole.repos.length, CLONES);
  assert.equal(first.calls.length, CLONES * 2, 'a clone without a remote is asked twice: origin, then any remote');
  assert.deepEqual(wm.entries().map(([k]) => k), whole.repos.map((r) => `git-clone:${r.identity.id}`));
  assert.equal(wm.get('git-clone:local/clone-07'), path.join(c.root, 'clone-07'));

  const next = counting();
  const some = await planClones({ roots: [c.root] }, next.exec, { only: ['local/clone-07', 'local/clone-02', 'local/clone-07'], marks: wm, prefix: 'git-clone:' });
  assert.deepEqual(some.repos.map((r) => r.identity.id), ['local/clone-02', 'local/clone-07']);
  assert.deepEqual(some.repos.map((r) => r.dir), [path.join(c.root, 'clone-02'), path.join(c.root, 'clone-07')]);
  assert.deepEqual([...new Set(next.calls.map((x) => path.basename(x.dir)))].sort(), ['clone-02', 'clone-07'], 'no other clone is asked');
  assert.equal(next.calls.length, 4);
});

test('git: when it cannot be sure the plan names every clone as before: an id never seen, no memory, a folder that is gone, moved out of the roots, or that became another repository', async () => {
  const c = clones(4), wm = memoryWatermarks();
  const whole = async (only: string[] | undefined, marks: typeof wm | null = wm, roots = [c.root]) => { const k = counting(); const p = await planClones({ roots }, k.exec, { only, marks: marks ?? undefined, prefix: 'git-clone:' }); return { ids: p.repos.map((r) => r.identity.id), asked: new Set(k.calls.map((x) => x.dir)).size }; };
  assert.equal((await whole(['local/clone-01'])).asked, 4, 'nothing is remembered yet');
  assert.equal((await whole(['local/clone-01'])).asked, 1);
  assert.deepEqual(await whole(['local/clone-01', 'local/nope']), { ids: ['local/clone-00', 'local/clone-01', 'local/clone-02', 'local/clone-03'], asked: 4 });
  assert.equal((await whole(['local/clone-01'], null)).asked, 4, 'no store: no memory');
  assert.equal((await whole(undefined)).asked, 4);
  assert.equal((await whole([])).asked, 4);
  // the folder is under another root now: what is remembered is not among the clones found
  const other = clones(1);
  assert.equal((await whole(['local/clone-01'], wm, [other.root])).asked, 1);
  assert.equal(wm.get('git-clone:local/clone-01'), path.join(c.root, 'clone-01'), 'a plan of other roots does not forget this one');
  // the clone got a remote: it is another repository now, and the whole plan says where each one is
  git(path.join(c.root, 'clone-01'), 'remote', 'add', 'origin', 'https://dev.azure.com/acme/platform/_git/acme-api');
  const moved = await whole(['local/clone-01']);
  assert.equal(moved.asked, 4);
  assert.equal(moved.ids.includes('local/clone-01'), false);
  assert.equal((await whole(['azure-devops/acme/platform/acme-api'])).asked, 1);
  fs.rmSync(path.join(c.root, 'clone-02'), { recursive: true, force: true });
  assert.deepEqual(await whole(['local/clone-02']), { ids: ['azure-devops/acme/platform/acme-api', 'local/clone-00', 'local/clone-03'], asked: 3 });
});

test('git: of two clones of one repository the one remembered is the first by path, as in a whole plan', async () => {
  const root = fs.realpathSync.native(tmp());
  made.push(root);
  for (const name of ['a-first', 'b-second']) git(newRepo(root, name), 'remote', 'add', 'origin', 'https://github.com/acme/twice.git');
  const wm = memoryWatermarks(), k = counting();
  const whole = await planClones({ roots: [root] }, k.exec, { marks: wm, prefix: 'git-clone:' });
  assert.deepEqual(whole.duplicates, [path.join(root, 'b-second')]);
  const one = await planClones({ roots: [root] }, k.exec, { only: ['github/acme/twice'], marks: wm, prefix: 'git-clone:' });
  assert.deepEqual(one.repos.map((r) => r.dir), [path.join(root, 'a-first')]);
});

test('git and docs sources: a plan with unit ids loads those repositories with the rows of a whole plan, and each source keeps its own memory', async () => {
  const c = clones(3), wm = memoryWatermarks(), ctx = makeCtx();
  const a = createGitSource({ roots: [c.root], watermarks: wm }), sa = memorySink();
  for (const u of await a.plan(ctx)) await a.load(u, sa, ctx);
  const k = counting(), b = createGitSource({ roots: [c.root], watermarks: memoryWatermarks(wm.entries().filter(([key]) => key.startsWith('git-clone:'))), exec: k.exec }), sb = memorySink();
  const units = await b.plan(ctx, ['local/clone-01']);
  assert.deepEqual(units, [{ id: 'local/clone-01', label: 'clone-01' }]);
  assert.equal(new Set(k.calls.map((x) => x.dir)).size, 1);
  await b.load(units[0]!, sb, ctx);
  assert.deepEqual(sb.rows('commit_ref'), sa.rows('commit_ref').filter((r) => r.repo === 'local/clone-01'));
  assert.deepEqual(sb.rows('repo'), sa.rows('repo').filter((r) => r.id === 'local/clone-01'));

  const extra = path.join(c.root, 'notes.md');
  fs.writeFileSync(extra, '# notes\n');
  const dk = counting(), docs = createDocsSource({ roots: [c.root], watermarks: wm, exec: dk.exec, files: [extra] });
  assert.deepEqual(ids(await docs.plan(ctx, ['local/files'])), ['local/files']);
  assert.equal(dk.calls.length, 0, 'the extra files are not a clone: no clone is named');
  assert.equal((await docs.plan(ctx, ['local/clone-01', 'local/files'])).length, 4, 'docs has its own memory: the git plan did not fill it');
  assert.equal(new Set(dk.calls.map((x) => x.dir)).size, 3);
  dk.calls.length = 0;
  assert.deepEqual(ids(await docs.plan(ctx, ['local/clone-01', 'local/files'])), ['local/clone-01', 'local/files']);
  assert.equal(new Set(dk.calls.map((x) => x.dir)).size, 1);
  assert.deepEqual(wm.entries().map(([key]) => key).filter((key) => key.includes('-clone:')).sort(), ['docs-clone:local/clone-00', 'docs-clone:local/clone-01', 'docs-clone:local/clone-02', 'git-clone:local/clone-00', 'git-clone:local/clone-01', 'git-clone:local/clone-02']);
});
