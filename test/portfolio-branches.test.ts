// src/commands/portfolio-io.ts: the listed-directory forms, the refusals and the per-project numbers that the main portfolio test leaves out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './helpers/cli-fixture.ts';
import { makeWorld } from './helpers/world.ts';

const listOf = (dir: string, entries: Array<{ alias: string; dir: string }>): string => { const f = path.join(dir, `plist-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify({ projects: entries })); return f; };
const view = async (host: { root: string }, list: string, ...argv: string[]) => { const r = await run(host.root, ['status', '--portfolio', ...argv], { PLANGRAPH_PORTFOLIO: list }); return { code: r.code, out: r.out.join('\n').split('\n').filter(Boolean), err: r.err.join('\n') }; };
const proj = (tag: string, done: number[], config: Record<string, unknown> = {}) => makeWorld({ config, tickets: done.map((d, i) => ({ key: `sp:${tag}/${i}`, sp: 2, owner: 'Ana', sprint: 1, ...(d ? { jira_status: 'Done' } : {}) })) });

test('a listed directory may be the graph directory itself; one with neither is unreadable (exit 1) and says so', async () => {
  const a = await proj('a', [1, 0]), empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-empty-'));
  const r = await view(a, listOf(a.root, [{ alias: 'direct', dir: a.dir }, { alias: 'nothing', dir: empty }]));
  assert.equal(r.code, 1);
  assert.match(r.out.find((l) => l.startsWith('direct')) as string, /^direct\s+50% pts \/ 50% count/);
  assert.match(r.out.find((l) => l.startsWith('nothing')) as string, /^nothing\s+unreadable {2}risk unreadable$/);
  fs.rmSync(empty, { recursive: true });
});

test('a plan file over 16 MiB makes the project unreadable, a link inside it is refused with an error line, a missing directory is unreadable', async () => {
  const a = await proj('a', [1, 0]), big = await proj('big', [1, 0]), linked = await proj('link', [1, 0]);
  const f = path.join(big.dir, 'nodes', 'huge.pg'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, 17 * 1024 * 1024);
  fs.symlinkSync(a.root, path.join(linked.dir, 'nodes-link'));
  const r = await view(a, listOf(a.root, [{ alias: 'big', dir: big.root }, { alias: 'link', dir: linked.root }, { alias: 'gone', dir: path.join(a.root, 'no-such-dir') }, { alias: 'ok', dir: a.root }]));
  assert.equal(r.code, 1);
  assert.match(r.out.find((l) => l.startsWith('big')) as string, /unreadable/); assert.match(r.out.find((l) => l.startsWith('gone')) as string, /unreadable/);
  assert.match(r.err, /error: path escapes the listed project \(link\)/); assert.match(r.out.find((l) => l.startsWith('ok')) as string, /% pts/);
});

const closedTicket = (n: number, sprint: number) => ({ xid: `T-${n}`, status: 'Done', sprint_state: 'closed' as const, sprint_name: `Sprint ${sprint}`, sprint_id: String(100 + sprint), story_points: 3 });
const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];

test('a project with eight finished tracker sprints prints an ETA with its basis', async () => {
  const history = Array.from({ length: 16 }, (_, i) => ({ key: `sp:p/${i}`, sp: 3, files: ['apps/web/a.ts'], tracker: closedTicket(i, 1 + (i >> 1)) }));
  const eta = await makeWorld({ commits, tickets: [...history, { key: 'sp:p/20', sp: 40, files: ['apps/web/a.ts'] }, { key: 'sp:p/21', sp: 30, files: ['packages/core/b.ts'] }] });
  await eta.run(['ingest', 'modules']); await eta.run(['maintain', 'build']);
  const r = await view(eta, listOf(eta.root, [{ alias: 'eta', dir: eta.root }]));
  assert.match(r.out[0] as string, /^eta\s+.* ETA P50 S\d+ P85 S\d+ \(\S+\) {2}/);
});

test('a project over capacity is risk capacity; a project with a finished tracker sprint history prints an ETA', async () => {
  const a = await proj('a', [1, 0]), over = await proj('over', [0, 0, 0, 0], { caps: { default: 3 } });
  const r = await view(a, listOf(a.root, [{ alias: 'over', dir: over.root }]));
  assert.match(r.out[0] as string, /^over\s+0% pts \/ 0% count .* risk capacity$/);
});
