// setup reset at its edges: the confirmation on a terminal (typed y, typed anything else, a terminal that cannot be read, the three ways a line can be read), a repository with no graph,
// the wipe that `setup takeover` runs before it rebuilds, and a graph file that is a symbolic link (refused before anything is removed).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions, Stdin } from '../src/context.ts';
import { wipeForRebuild } from '../src/commands/reset.ts';
import { HOME, fixture, git, made, tmp } from './helpers/cli-fixture.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { PATH: process.env.PATH, HOME, CLAUDE_PLUGIN_DATA: path.join(HOME, 'data'), PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_STRICT_OUT: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

async function runWith(cwd: string, argv: string[], stdin: Stdin): Promise<{ code: number | string; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const prev = process.cwd();
  process.chdir(cwd);
  try { const code = await main(argv, { io, env: ENV, cwd, makeContext: (o: ContextOptions) => makeContext({ stdin, ...o }) } as unknown as NonNullable<Parameters<typeof main>[1]>); return { code, out: out.flatMap((l) => l.split('\n')), err }; } finally { process.chdir(prev); }
}
const tty = (over: Partial<Stdin>): Stdin => ({ isTTY: true, read: () => '', ...over });
const left = (d: string): string[] => fs.readdirSync(path.join(d, '.plangraph')).filter((n) => ['nodes', 'events', 'meta.jsonl'].includes(n));

test('on a terminal, typing y (in any case, with spaces) wipes the graph after printing the question', async () => {
  const d = await fixture();
  const r = await runWith(d, ['setup', 'reset'], tty({ readTty: () => ' Y \n' }));
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.match(r.out[0] as string, /^this removes every node, event, run, schedule and history row of the graph; type y to confirm/);
  assert.ok(r.out.some((l) => /^removed \.plangraph[\\/]nodes$/.test(l)), r.out.join('\n'));
  assert.deepEqual(left(d), []);
});

test('on a terminal, anything but y keeps the graph and says how to wipe it', async () => {
  for (const typed of ['n', '', 'yes please', 'yy']) {
    const d = await fixture();
    const r = await runWith(d, ['setup', 'reset'], tty({ readTty: () => typed }));
    assert.equal(r.code, 0);
    assert.match(r.out.at(-1) as string, /^kept .*\(pass --yes to wipe the graph\)$/, typed);
    assert.ok(left(d).includes('nodes'), `${typed}: the graph is still there`);
  }
});

test('a terminal that cannot be read keeps the graph', async () => {
  const d = await fixture();
  const r = await runWith(d, ['setup', 'reset'], tty({ readTty: () => { throw new Error('no controlling terminal'); } }));
  assert.equal(r.code, 0);
  assert.match(r.out.at(-1) as string, /^kept /);
  assert.ok(left(d).includes('nodes'));
});

test('the answer is read from the terminal, else one line of standard input, else the input itself', async () => {
  const seen: string[] = [];
  const d1 = await fixture(), d2 = await fixture(), d3 = await fixture();
  assert.equal((await runWith(d1, ['setup', 'reset'], tty({ readLine: (n) => { seen.push(`line${n}`); return 'y'; } }))).code, 0);
  assert.equal((await runWith(d2, ['setup', 'reset'], tty({ read: (n) => { seen.push(`read${n}`); return 'y\n'; } }))).code, 0);
  assert.deepEqual(seen, ['line16', 'read16'], 'at most 16 bytes are read');
  assert.deepEqual([left(d1), left(d2)], [[], []]);
  const both = tty({ readTty: () => 'n', readLine: () => { seen.push('unused'); return 'y'; } });
  assert.match((await runWith(d3, ['setup', 'reset'], both)).out.at(-1) as string, /^kept /, 'the terminal wins over standard input');
  assert.equal(seen.includes('unused'), false);
});

test('a repository with no graph has nothing to remove', async () => {
  const d = tmp();
  git(d, 'init', '-q');
  const r = await runWith(d, ['setup', 'reset', '--yes'], tty({}));
  assert.equal(r.code, 0, r.out.concat(r.err).join('\n'));
  assert.deepEqual(r.out, ['nothing to remove in .plangraph']);
});

test('wipeForRebuild removes plan content and derived files in silence and keeps format.json and config.json', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  assert.ok(fs.existsSync(path.join(dir, 'nodes')));
  const out: string[] = [];
  const prev = process.cwd();
  process.chdir(d);
  try { wipeForRebuild(makeContext({ cwd: d, env: ENV, io: { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: (s: string) => out.push(s) } })); } finally { process.chdir(prev); }
  assert.deepEqual(out, [], 'nothing is printed');
  assert.deepEqual(left(d), []);
  assert.ok(fs.existsSync(path.join(dir, 'format.json')) && fs.existsSync(path.join(dir, 'config.json')));
});

test('a graph file that is a symbolic link stops the wipe before anything is removed', async (t) => {
  const d = await fixture(), dir = path.join(d, '.plangraph'), real = path.join(d, 'elsewhere');
  fs.mkdirSync(real);
  fs.cpSync(path.join(dir, 'nodes'), real, { recursive: true });
  fs.rmSync(path.join(dir, 'nodes'), { recursive: true });
  try { fs.symlinkSync(real, path.join(dir, 'nodes'), 'junction'); } catch { t.skip('this system does not let this user make symbolic links'); return; }
  const r = await runWith(d, ['setup', 'reset', '--yes'], tty({}));
  assert.notEqual(r.code, 0);
  assert.match(r.err.concat(r.out).join('\n'), /nodes is a symlink/);
  assert.ok(fs.existsSync(path.join(dir, 'events')) || fs.existsSync(path.join(dir, 'meta.jsonl')), 'nothing else was removed either');
  assert.ok(fs.existsSync(real), 'the link target is untouched');
});
