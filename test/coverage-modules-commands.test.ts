// The module commands on temporary projects, for the paths the happy-path tests of each task do not reach: a module nobody owns, a repository that is not listed,
// co-change, a CODEOWNERS file, the row limit, forecast history, a portfolio entry that is a link or not a plan. Every test asserts what the command printed or exit code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { run } from './helpers/cli-fixture.ts';

const manifests = ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts', 'packages/ui/package.json', 'packages/ui/c.ts'];
const text = (r: { out: string[]; err: string[] }): string => [...r.out, ...r.err].join('\n');

test('status --module: a module with no ticket and no code evidence says so; a module with tickets lists owners and the next ones', async () => {
  const w = await makeWorld({
    commits: [{ subject: 'layout', files: manifests }],
    tickets: [
      { key: 'sp:p/0', sp: 3, owner: 'Ana', sprint: 2, files: ['apps/web/a.ts'], tracker: { xid: 'ECO-1', status: 'Done' } },
      { key: 'sp:p/1', sp: 5, owner: 'Ana', sprint: 3, files: ['apps/web/a.ts'] },
      { key: 'sp:p/2', sp: 2, owner: 'Ana', sprint: 4, files: ['apps/web/a.ts'], tracker: { xid: 'ECO-3', status: 'To Do' } },
    ],
  });
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  const web = await w.run(['status', '--module', 'apps-web']);
  assert.equal(web.code, 0, text(web));
  const out = web.out.join('\n');
  assert.match(out, /^open: 7 pts in 2 tickets; next: sp:p\/1 S3, sp:p\/2 S4$/m);
  assert.match(out, /^owners: .*Ana \(\d+% of tickets\)/m);
  assert.match(out, /^trust: /m);
  const ui = await w.run(['status', '--module', 'ui']);
  assert.equal(ui.code, 0, text(ui));
  assert.match(ui.out.join('\n'), /, no tickets, coverage n\/a$/m);
  assert.match(ui.out.join('\n'), /^open: nothing$/m);
  assert.match(ui.out.join('\n'), /^trust: no code evidence|^trust: no done tickets yet/m);
});

test('ingest modules: a repository that is not listed, CODEOWNERS owners, co-change and a component map', async () => {
  const w = await makeWorld({
    commits: [{ subject: 'layout', files: [...manifests, '.github/CODEOWNERS'] }, { subject: 'ECO-9 touch both', files: ['apps/web/a.ts', 'packages/core/b.ts'] }, { subject: 'ECO-9 again', files: ['apps/web/a.ts', 'packages/core/b.ts'] }],
    tickets: [{ key: 'sp:p/0', files: ['apps/web/a.ts'] }, { key: 'sp:p/1', tracker: { xid: 'ECO-9', status: 'To Do', components: ['Core'] } }],
    config: { modules: { components: { Core: 'mod:packages-core', Broken: 7 } } },
  });
  const bad = await w.run(['ingest', 'modules', '--repo', 'repo:nope']);
  assert.equal(bad.code, 2);
  assert.match(text(bad), /unknown repository repo:nope/);
  const plain = await w.run(['ingest', 'modules', '--dry-run']);
  assert.equal(plain.code, 0, text(plain));
  const co = await w.run(['ingest', 'modules', '--cochange', '--dry-run']);
  assert.equal(co.code, 0, text(co));
  assert.match(co.out.join('\n'), /^modules: \d+ derived/m);
  const links = await w.run(['ingest', 'modules']);
  assert.equal(links.code, 0, text(links));
  const linkText = fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8');
  assert.match(linkText, /"key":"sp:p\/1","module":"mod:apps-web","conf":"high","why":"commits","spans":2,"also":\["mod:packages-core"\]/, 'commits that touch two modules map the ticket to the first and name the other');
});

test('ingest modules outside a git repository is a usage error and writes nothing', async () => {
  const w = await makeWorld({ commits: [{ subject: 'layout', files: manifests }], tickets: [{ key: 'sp:p/0' }] });
  fs.rmSync(path.join(w.root, '.git'), { recursive: true, force: true });
  const r = await w.run(['ingest', 'modules']);
  assert.equal(r.code, 2);
  assert.match(text(r), /not a git repository/);
  assert.equal(fs.existsSync(path.join(w.dir, 'modules.jsonl')), false);
});

test('status --modules: the row limit prints how many rows are not shown; forecast --by module refuses with no history and names the fix', async () => {
  const done = (i: number, sprint: number, mod: string) => ({ key: `sp:p/${mod.length}-${i}-${sprint}`, sp: 2, sprint, files: [`${mod}/a.ts`], tracker: { xid: `E-${mod.length}${i}${sprint}`, status: 'Done', sprint_state: 'closed' as const, sprint_name: `Sprint ${sprint}`, sprint_id: String(sprint) } });
  const tickets = [1, 2, 3, 4, 5, 6].flatMap((s) => [done(0, s, 'apps/web'), done(1, s, 'packages/core')]);
  const open = [{ key: 'sp:p/o1', sp: 8, sprint: 9, files: ['apps/web/a.ts'] }, { key: 'sp:p/o2', sp: 3, sprint: 9, files: ['packages/core/b.ts'] }, { key: 'sp:p/o3', sp: 3, sprint: 9, files: ['packages/ui/c.ts'] }];
  const w = await makeWorld({ commits: [{ subject: 'layout', files: manifests }], tickets: [...tickets, ...open] });
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  const limited = await w.run(['status', '--modules', '--limit', '1']);
  assert.equal(limited.code, 0, text(limited));
  assert.match(limited.out.join('\n'), /^\.\.\. 2 more$/m);
  const f = await w.run(['forecast', '--by', 'module']);
  assert.equal(f.code, 4, text(f)); // no module has a finished sprint to resample: refused, and the output says what to run
  const out = f.out.join('\n');
  assert.match(out, /^FORECAST BY MODULE \(project ETA = slowest module, not the sum\)$/m);
  assert.match(out, /^mod:apps-web \[.*REFUSED, no finished sprint to resample/m);
  assert.match(out, /^project: REFUSED, no module has a pace to resample$/m);
  const bad = await w.run(['forecast', '--by', 'sprint']);
  assert.equal(bad.code, 2);
});

test('status --portfolio: a listed directory that is not a project, a link and a missing list are reported without reading further', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:p/0', sp: 1 }] });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-'));
  const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-'));
  fs.symlinkSync(w.dir, path.join(linked, '.plangraph'));
  const list = path.join(other, 'list.json');
  fs.writeFileSync(list, JSON.stringify({ projects: [{ alias: 'real', dir: w.root }, { alias: 'empty', dir: other }, { alias: 'linked', dir: linked }] }));
  const r = await run(w.root, ['status', '--portfolio'], { PLANGRAPH_PORTFOLIO: list });
  assert.equal(r.code, 1, text(r)); // exit 1: a listed project could not be read
  const lines = r.out.join('\n').split('\n').filter(Boolean);
  assert.equal(lines.length, 3);
  assert.match(lines.at(-1) as string, /unreadable/);
  assert.equal(lines.filter((l) => /unreadable/.test(l)).length, 2);
  const only = await run(w.root, ['status', '--portfolio', 'real'], { PLANGRAPH_PORTFOLIO: list });
  assert.equal(only.out.join('\n').split('\n').filter(Boolean).length, 1);
  const missing = await run(w.root, ['status', '--portfolio'], { PLANGRAPH_PORTFOLIO: path.join(other, 'nope.json') });
  assert.equal(missing.code, 2);
  assert.match(text(missing), /portfolio\.json/);
});
