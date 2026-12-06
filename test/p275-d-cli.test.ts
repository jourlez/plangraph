// 2.7.5, the process and flow edges: a closed pipe is no error (one handler for every command), `<command> <subcommand> --help` answers for the
// subcommand, `flow done` repeated is a no-op, leaving `done` needs --force, and a double claim names who holds the task.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { partOf } from '../src/commands/explain.ts';
import { commands as claim } from '../src/commands/flow-claim.ts';
import { commands as progress } from '../src/commands/flow-progress.ts';
import { commands as done } from '../src/commands/flow-done.ts';
import { genPlan } from './fixtures/gen.ts';
import { readEvents } from '../lib/store2/batches.ts';
import { flowFixture, run, cleanup } from './helpers/flow-ctx.ts';

after(cleanup);
const ENTRY = path.resolve(import.meta.dirname, '../src/entry.js');

test('a reader that closes the pipe early gets no EPIPE stack trace, from any command', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-epipe-'));
  try {
    const err = path.join(tmp, 'err.txt');
    const r = spawnSync('sh', ['-c', `"${process.execPath}" "${ENTRY}" explain --json 2>"${err}" | true`], { cwd: tmp, env: { PATH: process.env.PATH, HOME: tmp }, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(fs.readFileSync(err, 'utf8'), '', 'no EPIPE, no stack on stderr');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

const helpOf = async (argv: string[]) => { const out: string[] = []; const code = await main(argv, { io: { out: (s: string) => out.push(s), err: () => undefined }, cwd: os.tmpdir() }); return { code, text: out.join('\n') }; };

test('<command> <subcommand> --help answers for the subcommand, not the parent text', async () => {
  const next = await helpOf(['flow', 'next', '--help']);
  assert.equal(next.code, 0);
  assert.match(next.text, /^flow next: \[--by PERSON \| --for PERSON\] \[--limit N \(default 20\)\]\nusage: plangraph flow next /);
  assert.doesNotMatch(next.text, /brief KEY/, 'the other subcommands of flow are not in it');
  assert.match(next.text, /part of: plangraph flow /);
  const check = await helpOf(['docs', 'check', '--help']);
  assert.match(check.text, /^docs check: prints one line per generator/);
  assert.equal((await helpOf(['flow', 'done', '--help'])).text.split('\n')[0]?.startsWith('flow done: KEY --evidence'), true, 'a registered subcommand is unchanged');
  assert.match((await helpOf(['flow', 'nosuch', '--help'])).text, /^flow: next /, 'no part of that name: the whole command');
  assert.match((await helpOf(['ticket', 'T-1', '--help'])).text, /^ticket: KEY /, 'an argument is not a subcommand');
});

test('partOf splits a summary at its top-level separators only', () => {
  const s = 'next [--by A | --for B] [--limit N (a | b)] | brief KEY [-v] | status [--req ID] | actions: tracker actions (read-only); more text';
  assert.equal(partOf(s, 'next'), '[--by A | --for B] [--limit N (a | b)]');
  assert.equal(partOf(s, 'brief'), 'KEY [-v]');
  assert.equal(partOf(s, 'actions'), 'tracker actions (read-only)');
  assert.equal(partOf(s, 'nope'), null);
  assert.equal(partOf('flow: next [x] | brief', 'next'), '[x]', 'the command name before the first part is not part of it');
});

function started() {
  const f = flowFixture({ plan: genPlan({ n: 3, people: 2, density: 0, seed: 3 }) });
  return f;
}

test('flow done repeated is a no-op: exit 0, nothing written, the first evidence stands', async () => {
  const f = started();
  assert.equal(await run(f, claim, 'flow claim', ['T-1'], { by: 'ana' }), 0);
  assert.equal(await run(f, done, 'flow done', ['T-1'], { by: 'ana', evidence: ['test:a'] }), 0);
  const n = readEvents(f.dir).length;
  f.out.length = 0; f.err.length = 0;
  assert.equal(await run(f, done, 'flow done', ['T-1'], { by: 'ana', evidence: ['test:b'] }), 0);
  assert.match(f.out.join('\n'), /^T-1 already done \(nothing written/);
  assert.equal(f.err.length, 0);
  assert.equal(readEvents(f.dir).length, n, 'no second done event, so no BAD_TRANSITION finding');
  assert.equal(await run(f, done, 'flow done', ['T-1'], { by: 'ben', evidence: ['test:c'], force: true }), 0, 'another actor, forced: still a no-op');
  assert.equal(readEvents(f.dir).length, n);
});

test('leaving done needs --force: progress to in_progress on a done task is refused and writes nothing', async () => {
  const f = started();
  await run(f, claim, 'flow claim', ['T-1'], { by: 'ana' });
  await run(f, done, 'flow done', ['T-1'], { by: 'ana', evidence: ['test:a'] });
  const n = readEvents(f.dir).length;
  for (const to of ['in_progress', 'in_review', 'removed']) {
    f.err.length = 0;
    assert.equal(await run(f, progress, 'flow progress', ['T-1'], { to, by: 'ana' }), 2, to);
    assert.match(f.err.join('\n'), /REOPEN T-1: already done; moving it to .* reopens it/);
  }
  assert.equal(readEvents(f.dir).length, n);
  f.out.length = 0;
  assert.equal(await run(f, progress, 'flow progress', ['T-1'], { to: 'in_progress', by: 'ana', force: true }), 0);
  assert.match(f.out.join('\n'), /^T-1 done -> in_progress by ana/);
});

test('a double claim names who cannot claim and who holds the task (no "claimed at now")', async () => {
  const f = started();
  await run(f, claim, 'flow claim', ['T-1'], { by: 'ana' });
  assert.equal(await run(f, claim, 'flow claim', ['T-1'], { by: 'bob' }), 2);
  const msg = f.err.join('\n');
  assert.match(msg, /DOUBLE_CLAIM T-1: bob cannot claim it: ana holds it \(pass --force to take it over\)/);
  assert.doesNotMatch(msg, /at now/);
});

test('flow link, the one flow writer that changes index sources, says the index is stale; a repeat (unchanged) does not', async () => {
  const f = started();
  const { commands: link } = await import('../src/commands/flow-link.ts');
  assert.equal(await run(f, link, 'flow link', ['T-1', 'jira', 'X-1']), 0);
  assert.match(f.err.join('\n'), /^STALE: the text files changed since the index was built; run `plangraph maintain build`$/m);
  f.err.length = 0;
  assert.equal(await run(f, link, 'flow link', ['T-1', 'jira', 'X-1']), 0);
  assert.equal(f.err.length, 0);
});

// Every command that reads the index opens it through ctx.db(), the one place that applies the staleness policy (refuse: exit 4, one line, the rebuild command).
// A table over the readers keeps a command from ever reading the index another way and answering from stale text.
test('every index-reading command refuses a stale index after a text edit, prints nothing, and names the rebuild; check (rules) alone answers, with a STALE line', async () => {
  const { execFileSync } = await import('node:child_process');
  const { openStore } = await import('../lib/planstore.ts');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-stale-'))), BRAIN = path.resolve(import.meta.dirname, '../bin/plangraph');
  try {
    const env = { PATH: process.env.PATH as string, HOME: base, CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const d = path.join(base, 'repo'); fs.mkdirSync(d); fs.mkdirSync(path.join(base, 'data'));
    execFileSync('git', ['init', '-q'], { cwd: d, env });
    const pg = (args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd: d, env, encoding: 'utf8' });
    assert.equal(pg(['setup', 'init']).status, 0);
    const tk = (key: string) => ({ key, summary: key, epic: '', sp: 1, jira_status: 'To Do', verdict: 'READY' });
    const st = openStore({ dir: path.join(d, '.plangraph'), root: d });
    st.writeKind('ticket', [tk('T-1'), tk('T-2')]);
    st.writeKind('schedule', [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'T-2', owner: 'Ben', sprint: 1 }]);
    st.writeKind('person', [{ id: 'Ana' }, { id: 'Ben' }]);
    assert.equal(pg(['maintain', 'build']).status, 0);
    st.writeKind('ticket', [{ ...tk('T-1'), summary: 'edited' }, tk('T-2')]);
    for (const argv of [['status'], ['status', '--ready'], ['status', '--blockers'], ['ticket', 'T-1'], ['check'], ['forecast'], ['graph', 'T-1'], ['try', 'T-1', '--sprint', '2'], ['flow', 'next'], ['flow', 'status'], ['flow', 'brief', 'T-1'], ['record', 'open-item'], ['docs', 'list'], ['check', '--drift']]) {
      const r = pg(argv);
      if (argv.join(' ') === 'check') { assert.match(r.stderr, /^STALE: /m, 'check'); assert.ok(r.stdout.length > 0); continue; } // the rules check names damaged text: it still runs
      assert.equal(r.status, 4, argv.join(' ')); assert.equal(r.stdout, '', `${argv.join(' ')}: nothing is printed from a stale index`);
      assert.equal(r.stderr, 'error: the index is stale: the text files changed since it was built, so no answer was read from it\ntry: plangraph maintain build\n', argv.join(' '));
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
