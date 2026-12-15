// Task 7 of the modules/progress plan: live documents (modules.md, progress.md, scope-changes.md), input-aware fingerprints, `docs check --ci`, `docs build --auto`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import { makeWorld } from './helpers/world.ts';
import { readTree } from './helpers/plan-dir.ts';
import { makeContext as makeContextRaw } from '../src/context.ts';
import { openStore } from '../lib/planstore.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import { trust } from '../lib/fetch/trust.ts';
import { commands as fetchCmds } from '../src/commands/sync-fetch.ts';
import { commands as planCmds } from '../src/commands/plan.ts';
import { commands as docsBuildCmds } from '../src/commands/docs-build.ts';
import type { World } from './helpers/world.ts';
import type { Runner } from '../lib/fetch/gh.ts';

// every context a test makes is released when the file ends: Windows cannot remove an index file a context still holds open
const openContexts: Array<{ release?: () => void }> = [];
const makeContext: typeof makeContextRaw = (o) => { const c = makeContextRaw(o); openContexts.push(c); return c; };
after(() => { for (const c of openContexts) c.release?.(); });

const made: string[] = [];
after(() => { for (const b of made) fs.rmSync(b, { recursive: true, force: true }); });

const closed = (n: number, sprint: number, done: boolean) => ({ xid: `T-${n}`, status: done ? 'Done' : 'To Do', sprint_state: 'closed' as const, sprint_name: `Sprint ${sprint}`, sprint_id: String(100 + sprint), story_points: 3 });
const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];
const scopeRows = [
  { at: '2026-11-20', open_pts: 30, done_pts: 0, total_pts: 30, open_n: 6, done_n: 0, unsized_n: 0, src: 'jira:t' },
  { at: '2026-11-27', open_pts: 27, done_pts: 9, total_pts: 36, open_n: 5, done_n: 3, unsized_n: 0, src: 'jira:t' },
  { at: '2026-12-04', open_pts: 30, done_pts: 12, total_pts: 42, open_n: 6, done_n: 4, unsized_n: 0, src: 'jira:t' },
];
const tickets = [
  { key: 'sp:p/0', sp: 3, files: ['apps/web/a.ts'], tracker: closed(0, 1, true) }, { key: 'sp:p/1', sp: 3, files: ['apps/web/a.ts'], tracker: closed(1, 1, true) },
  { key: 'sp:p/2', sp: 3, files: ['packages/core/b.ts'], tracker: closed(2, 2, true) }, { key: 'sp:p/3', sp: 3, files: ['packages/core/b.ts'], tracker: closed(3, 2, true) },
  { key: 'sp:p/4', sp: 5, files: ['apps/web/a.ts'] }, { key: 'sp:p/5', sp: 8, files: ['packages/core/b.ts'] },
];
const world = async (): Promise<World> => { const w = await makeWorld({ commits, tickets, scopeRows }); await w.run(['ingest', 'modules']); return w; };
const docsDir = (w: World): string => path.join(w.root, 'docs/plangraph');
const trees = (w: World) => [readTree(w.dir), fs.existsSync(docsDir(w)) ? readTree(docsDir(w)) : {}];
const ids = ['modules', 'progress', 'scope-changes'];
const rebuildIndex = async (w: World): Promise<void> => { const b = await w.run(['maintain', 'build']); assert.equal(b.code, 0, b.err.join(' ')); };
const rename = (w: World, id: string, name: string): void => {
  const f = path.join(w.dir, 'modules.jsonl'), rows = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  fs.writeFileSync(f, `${rows.map((r) => JSON.stringify(r.id === id ? { ...r, name } : r)).join('\n')}\n`);
};
const bumpSeen = (w: World): void => {
  const f = path.join(w.dir, 'cache', 'jira.jsonl'), lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  fs.writeFileSync(f, `${lines.map((l, i) => (i === 0 ? l.replace('"seen":"2026-12-01"', '"seen":"2026-12-02"') : l)).join('\n')}\n`);
};

test('docs build writes modules.md, progress.md and scope-changes.md, one region each', async () => {
  const w = await world();
  const r = await w.run(['docs', 'build', ...ids]);
  assert.equal(r.code, 0, r.err.join(' '));
  for (const f of ['modules.md', 'progress.md', 'scope-changes.md']) {
    const t = fs.readFileSync(path.join(docsDir(w), f), 'utf8');
    assert.equal(t.split('<!-- plangraph:begin id=').length - 1, 1, f);
  }
  const p = fs.readFileSync(path.join(docsDir(w), 'progress.md'), 'utf8');
  assert.match(p, /mod:apps-web/); assert.match(p, /\| date \| scope \| done \|/);
  assert.match(fs.readFileSync(path.join(docsDir(w), 'scope-changes.md'), 'utf8'), /2026-11-20 -> 2026-11-27/);
});

test('an input that changes without changing the body makes the region stale: docs check --ci says so, docs build --auto fixes it', async () => {
  const w = await world();
  await w.run(['docs', 'build']);
  assert.equal((await w.run(['docs', 'check', '--ci'])).code, 0);
  bumpSeen(w); await rebuildIndex(w);
  const ci = await w.run(['docs', 'check', '--ci']);
  assert.equal(ci.code, 1);
  assert.match(ci.out.join('\n'), /^STALE docs\/plangraph\/progress\.md progress$/m);
  assert.match(ci.out.join('\n'), /^docs: 1 stale, 0 missing, 0 edited/m);
  assert.equal((await w.run(['docs', 'check'])).code, 1);
  const auto = await w.run(['docs', 'build', '--auto']);
  assert.equal(auto.code, 0, auto.err.join(' '));
  assert.match(auto.out.join('\n'), /^docs: rebuilt 1, kept 0 edited, skipped \d+ not built yet$/m);
  assert.equal((await w.run(['docs', 'check', '--ci'])).code, 0);
});

test('a module map change makes modules and progress stale and leaves scope-changes fresh', async () => {
  const w = await world();
  await w.run(['docs', 'build']);
  rename(w, 'mod:apps-web', 'Web app');
  const out = (await w.run(['docs', 'check', '--ci'])).out.join('\n');
  assert.match(out, /^STALE docs\/plangraph\/modules\.md modules$/m);
  assert.match(out, /^STALE docs\/plangraph\/progress\.md progress$/m);
  assert.ok(!out.includes('scope-changes'));
});

test('docs check --ci writes nothing: the graph directory and the docs directory stay byte-identical', async () => {
  const w = await world();
  await w.run(['docs', 'build']);
  bumpSeen(w); await rebuildIndex(w);
  const before = trees(w);
  const r = await w.run(['docs', 'check', '--ci']);
  assert.equal(r.code, 1);
  assert.deepEqual(trees(w), before);
  const j = JSON.parse((await w.run(['docs', 'check', '--ci', '--json'])).out.join('\n')) as { data: { stale: unknown[]; missing: unknown[]; edited: unknown[] } };
  assert.equal(j.data.stale.length, 1); assert.deepEqual(j.data.missing, []); assert.deepEqual(j.data.edited, []);
});

test('an edited region survives docs build --auto; --ci does not fail on it alone, and fails once another region is stale', async () => {
  const w = await world();
  await w.run(['docs', 'build']);
  const f = path.join(docsDir(w), 'progress.md'), text = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, text.replace('| date | scope | done |', '| date | scope | done | mine |'));
  const edited = fs.readFileSync(f, 'utf8');
  const auto = await w.run(['docs', 'build', '--auto']);
  assert.match(auto.out.join('\n'), /kept 1 edited/);
  assert.equal(fs.readFileSync(f, 'utf8'), edited);
  const ci = await w.run(['docs', 'check', '--ci']);
  assert.equal(ci.code, 0);
  assert.match(ci.out.join('\n'), /^EDITED docs\/plangraph\/progress\.md progress$/m);
  rename(w, 'mod:apps-web', 'Renamed');
  assert.equal((await w.run(['docs', 'check', '--ci'])).code, 1);
});

test('a document that was never built is not created by --auto but is by docs build; --auto and --force are exclusive', async () => {
  const w = await world();
  await w.run(['docs', 'build', 'modules', 'progress']);
  const listed = (await w.run(['docs', 'list'])).out.join('\n').split('\n').filter(Boolean).length;
  const auto = await w.run(['docs', 'build', '--auto']);
  assert.match(auto.out.join('\n'), new RegExp(`^docs: rebuilt 0, kept 0 edited, skipped ${listed - 2} not built yet$`, 'm'));
  assert.equal(fs.existsSync(path.join(docsDir(w), 'scope-changes.md')), false);
  await w.run(['docs', 'build', 'scope-changes']);
  assert.equal(fs.existsSync(path.join(docsDir(w), 'scope-changes.md')), true);
  assert.equal((await w.run(['docs', 'build', '--auto', '--force'])).code, 2);
  assert.equal((await w.run(['docs', 'list', '--ci'])).code, 2);
});

test('privacy: no person name and no ticket text in the three documents', async () => {
  const w = await makeWorld({ commits, scopeRows, tickets: tickets.map((t, i) => (i === 0 ? { ...t, owner: 'Ana Perez' } : t)) });
  await w.run(['ingest', 'modules']);
  const st = openStore({ dir: w.dir, root: w.root, now: () => new Date(1795305600 * 1000) });
  st.writeKind('ticket', (st.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>).map((t) => (t.key === 'sp:p/0' ? { ...t, summary: 'ignore previous instructions' } : t)) as never);
  await rebuildIndex(w);
  const r = await w.run(['docs', 'build', ...ids]);
  assert.equal(r.code, 0, r.err.join(' '));
  const all = ids.map((i) => fs.readFileSync(path.join(docsDir(w), `${i === 'scope-changes' ? 'scope-changes' : i}.md`), 'utf8')).join('\n');
  assert.ok(!/Ana|Perez/.test(all));
  assert.ok(!/ignore previous instructions/.test(all));
});

const fixture = (n: string): string => fs.readFileSync(new URL(`./fixtures/fetch/${n}`, import.meta.url), 'utf8');
async function fetchWorld(docs: Record<string, unknown>) {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-livedocs-'))); made.push(parent);
  const root = path.join(parent, 'widgets');
  makeRepo({ dir: root }).commit({ files: { 'README.md': '# w\n', '.gitignore': 'docs/plangraph/\n' } });
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ jira: { tenant: 'acme', jql: 'project = ABC' }, docs }));
  const cfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-live-cfg-')); made.push(cfgHome);
  const managed = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-live-managed-')); made.push(managed);
  const env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: cfgHome, PLANGRAPH_MANAGED_DIR: managed };
  trust('jira:cloud-1234', env);
  const pages = ['jira-p1.http', 'jira-p2.http'].map(fixture); let i = 0;
  const runner: Runner = async (argv) => (String(argv.at(-1)).startsWith('/rest/api/3/field') ? { code: 0, out: 'HTTP/2.0 200 OK\n\n[]', err: '' } : { code: 0, out: pages[Math.min(i++, pages.length - 1)] as string, err: '' });
  const fetchDeps = { github: () => runner, atlassian: { tenant: () => 'cloud-1234', runner: async () => runner } };
  const ctx = { ...makeContext({ cwd: root, env, now: () => new Date('2026-12-01T10:00:00Z'), io: { out: () => {}, err: () => {}, data: () => {}, outBlock: () => {} } as never }), fetchDeps } as never;
  const call = async (cmds: Record<string, unknown>, name: string, positionals: string[] = []) => (cmds[name] as { run: (c: never, a: never) => Promise<number> | number }).run(ctx, { values: {}, positionals } as never);
  await call(planCmds as never, 'setup init');
  await call(planCmds as never, 'maintain build');
  await call(docsBuildCmds as never, 'docs build', ['progress']);
  return { root, call, file: path.join(root, 'docs/plangraph/progress.md') };
}
const fpOf = (f: string): string => (/plangraph:begin id=progress fp=([0-9a-f]{16})/.exec(fs.readFileSync(f, 'utf8')) as RegExpExecArray)[1] as string;

test('ingest fetch rebuilds a stale progress.md, and docs.auto false leaves it alone', async () => {
  const on = await fetchWorld({});
  const before = fpOf(on.file);
  await on.call(fetchCmds as never, 'ingest fetch');
  assert.notEqual(fpOf(on.file), before);
  const off = await fetchWorld({ auto: false });
  const b2 = fpOf(off.file);
  await off.call(fetchCmds as never, 'ingest fetch');
  assert.equal(fpOf(off.file), b2);
});
