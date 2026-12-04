// `ingest links` and `record link repo --auto` say new and already linked; a tracker key in a commit links to the plan task that tracks it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commands } from '../src/commands/ingest.ts';
import { commands as repoCommands } from '../src/commands/repo.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { makeRepo, ANA, T0 } from './helpers/gitrepo.ts';
import type { Repo } from './helpers/gitrepo.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { openStore } from '../lib/planstore.ts';

const keep: Repo[] = [];
after(() => { for (const r of keep) r.cleanup(); });
const jl = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
function fixture(opts: { messages: string[]; tickets: string[]; xrefs?: Array<[string, string]>; config?: object; refs?: object[]; repos?: object[]; links?: object[] }) {
  const r = makeRepo(); keep.push(r);
  for (const m of opts.messages) r.commit({ files: { [`f${Math.random()}.txt`]: 'x\n' }, who: ANA, message: m });
  const dir = path.join(r.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tickets.jsonl'), jl(opts.tickets.map((key) => ({ key, sp: 1 }))));
  fs.writeFileSync(path.join(dir, 'repos.jsonl'), jl(opts.repos ?? [{ id: 'repo:web', name: 'web' }]));
  if (opts.xrefs) fs.writeFileSync(path.join(dir, 'xrefs.jsonl'), jl(opts.xrefs.map(([id, xid]) => ({ type: 'ticket', id, sys: 'jira', xid }))));
  if (opts.refs) fs.writeFileSync(path.join(dir, 'refs.jsonl'), jl(opts.refs));
  if (opts.links) fs.writeFileSync(path.join(dir, 'links.jsonl'), jl(opts.links));
  adoptPlanDir(dir);
  const out: string[] = [];
  const ctx = { root: r.dir, cwd: r.dir, dir, flags: {}, env: {}, git: makeGit(r.dir), now: () => new Date((T0 + 400 * 3600) * 1000), config: () => opts.config ?? { project_keys: ['ABC'] },
    io: { out: (s: string) => out.push(s), err: () => undefined, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  const links = () => (openStore({ dir, root: r.dir }).readKind('link') as { from: string; to: string }[]);
  return { ctx, out, links };
}
const run = (ctx: never, positionals: string[], values: object = {}) => (commands.ingest as { run: (c: never, a: never) => unknown }).run(ctx, { values, positionals } as never);

test('a second run says 0 new, N already linked', async () => {
  const f = fixture({ messages: ['ABC-12 fix'], tickets: ['ABC-12'] });
  await run(f.ctx, ['links']);
  assert.match(f.out.join('\n'), /^linked 1 new, 0 already linked to repo:web/m);
  f.out.length = 0;
  await run(f.ctx, ['links']);
  assert.match(f.out.join('\n'), /^linked 0 new, 1 already linked to repo:web/m);
});

test('the count of commits that cite a ticket key is printed', async () => {
  const f = fixture({ messages: ['ABC-12 fix', 'ABC-12 again', 'no key here'], tickets: ['ABC-12'] });
  await run(f.ctx, ['links']);
  assert.match(f.out.join('\n'), /^2 of 3 commits cite a ticket key$/m);
});

test('a commit citing a tracker key links to the plan task that tracks it, and the key prefix comes from the xref', async () => {
  const f = fixture({ messages: ['ECO-123 fix the thing', 'ECO-999 untracked'], tickets: ['sp:plan/1'], xrefs: [['sp:plan/1', 'ECO-123']] });
  await run(f.ctx, ['links']);
  assert.deepEqual(f.links().map((l) => [l.from, l.to]), [['sp:plan/1', 'repo:web']]);
  const o = f.out.join('\n');
  assert.match(o, /^linked 1 new, 0 already linked/m);
  assert.match(o, /^1 key\(s\) not in the plan skipped$/m);
  f.out.length = 0;
  await run(f.ctx, ['links']);
  assert.match(f.out.join('\n'), /^linked 0 new, 1 already linked/m);
  assert.equal(f.links().length, 1);
});

test('a plan task cited by its tracker key twice is linked once', async () => {
  const f = fixture({ messages: ['ECO-1 a', 'ECO-2 b'], tickets: ['sp:plan/1'], xrefs: [['sp:plan/1', 'ECO-1'], ['sp:plan/1', 'ECO-2']] });
  await run(f.ctx, ['links']);
  assert.equal(f.links().length, 1);
});

test('record link repo --auto: a second run says 0 new, M already linked', async () => {
  const f = fixture({ messages: [], tickets: ['T-1'], repos: [{ id: 'repo:api', name: 'api', paths: [{ glob: 'src/api/**', sub: 'api' }] }], refs: [{ key: 'T-1', plans: [], files: { 'src/api/x.ts': '' } }] });
  const go = () => (repoCommands.repo as { run: (c: never, a: never) => unknown }).run(f.ctx, { values: { auto: true }, positionals: ['link'] } as never);
  assert.equal(await go(), 0);
  assert.equal(f.links().length, 1);
  f.out.length = 0;
  assert.equal(await go(), 0);
  assert.deepEqual(f.out, ['0 new, 1 already linked']);
});
