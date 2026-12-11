// Task 19: the flow commands, ready, neighbors, chain and ticket take a tracker key and read flow state from the events.
// Commands run in-process through src/cli.ts main (as the CLI goldens do) in mkdtemp repos with the fixture's isolated config directory.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run as cliRun, tmp, made, git, HOME } from './helpers/cli-fixture.ts';
import { writePlanFile } from './helpers/plan-dir.ts';
import { readEvents } from '../lib/store2/batches.ts';

const ENTRY = path.join(import.meta.dirname, '../mcp/plangraph-mcp.ts');
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
type R = { status: number; stdout: string; stderr: string };
const run = async (cwd: string, args: string[]): Promise<R> => { const r = await cliRun(cwd, args); return { status: Number(r.code), stdout: r.out.join('\n'), stderr: r.err.join('\n') }; };
const ok = async (cwd: string, ...args: string[]): Promise<string> => { const r = await run(cwd, args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}${r.stdout}`); return r.stdout; };

/** sp:a/1 tracked by PRJ-1, sp:a/2 by PRJ-2 (needs sp:a/1); both placed with Ana in sprint 1. */
async function repo(): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q');
  await ok(d, 'setup', 'init');
  const b = path.join(d, '.plangraph');
  writePlanFile(b, 'tickets.jsonl', jl([{ key: 'sp:a/1', title: 'one', points: 1 }, { key: 'sp:a/2', title: 'two', points: 1 }]));
  writePlanFile(b, 'edges.jsonl', jl([{ consumer: 'sp:a/2', producer: 'sp:a/1', kind: 'needs' }]));
  writePlanFile(b, 'schedule.jsonl', jl([{ key: 'sp:a/1', owner: 'Ana', sprint: 1 }, { key: 'sp:a/2', owner: 'Ana', sprint: 1 }]));
  await ok(d, 'record', 'link', 'plan', 'sp:a/1', '--track', 'PRJ-1');
  await ok(d, 'record', 'link', 'plan', 'sp:a/2', '--track', 'PRJ-2');
  await ok(d, 'maintain', 'build');
  return d;
}
const planKeys = (d: string) => [...new Set(readEvents(path.join(d, '.plangraph')).map((e) => e.task))];

test('flow claim PRJ-1 stores the event under the plan key and names the tracker once', async () => {
  const d = await repo();
  const out = await ok(d, 'flow', 'claim', 'PRJ-1', '--by', 'ana');
  assert.equal(out.match(/PRJ-1 is tracked by sp:a\/1/g)?.length, 1, out);
  assert.match(out, /sp:a\/1 ready -> claimed by ana/);
  assert.deepEqual(planKeys(d), ['sp:a/1']);
  const r = await run(d, ['flow', 'claim', 'NOPE-9', '--by', 'ana']);
  assert.equal(r.status, 2);
  assert.deepEqual(planKeys(d), ['sp:a/1'], 'an unknown key writes nothing');
});

test('flow progress, done, brief and link resolve a tracker key', async () => {
  const d = await repo();
  await ok(d, 'flow', 'claim', 'PRJ-1', '--by', 'ana');
  assert.match(await ok(d, 'flow', 'progress', 'PRJ-1', '--to', 'in_progress', '--by', 'ana'), /PRJ-1 is tracked by sp:a\/1/);
  assert.match(await ok(d, 'flow', 'brief', 'PRJ-1'), /PRJ-1 is tracked by sp:a\/1/);
  assert.match(await ok(d, 'flow', 'link', 'PRJ-1', 'jira', 'PRJ-7'), /^PRJ-1 is tracked by sp:a\/1\nlinked sp:a\/1 jira PRJ-7/);
  await ok(d, 'maintain', 'build'); // the link is plan text: the shell refreshed the index after it, so this rebuild changes nothing (flow done reads a fresh index)
  assert.match(await ok(d, 'flow', 'done', 'PRJ-1', '--by', 'ana', '--evidence', 'test:x'), /sp:a\/1 \w+ -> done by ana/);
  assert.deepEqual(planKeys(d), ['sp:a/1']);
});

test('ready, neighbors and chain accept a tracker key and name it once (neighbors and chain run as sections of ticket)', async () => {
  const d = await repo();
  const rr = await run(d, ['status', '--ready', 'PRJ-2']), r = rr.stdout;
  assert.equal(rr.status, 1, 'sp:a/2 waits for sp:a/1: a negative answer');
  assert.equal(r.match(/PRJ-2 is tracked by sp:a\/2/g)?.length, 1, r);
  assert.match(r, /NOT READY sp:a\/2/);
  const t = await ok(d, 'ticket', 'PRJ-2'); // exit 0: a ticket that cannot start is an answer inside its section
  assert.equal(t.match(/PRJ-2 is tracked by sp:a\/2/g)?.length, 1, t);
  assert.match(t, /sp:a\/2 needs \(1\): sp:a\/1/);
  assert.match(t, /longest chain behind sp:a\/2: 1 hops/);
});

test('a claimed task is not ready and ticket says claimed; a done flow task is done', async () => {
  const d = await repo();
  assert.match(await ok(d, 'status', '--ready', 'sp:a/1'), /READY TO START sp:a\/1/);
  await ok(d, 'flow', 'claim', 'sp:a/1', '--by', 'ana');
  let r = await run(d, ['status', '--ready', 'sp:a/1']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /NOT READY sp:a\/1/);
  assert.match(r.stdout, /claimed by ana/);
  r = await run(d, ['status', '--ready', '--person', 'Ana']);
  assert.doesNotMatch(r.stdout, /^ready: .*sp:a\/1/m, r.stdout);
  assert.match(await ok(d, 'ticket', 'PRJ-1'), /claimed by ana/);
  await ok(d, 'flow', 'done', 'sp:a/1', '--by', 'ana', '--evidence', 'test:x');
  r = await run(d, ['status', '--ready', 'sp:a/1']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DONE sp:a\/1 \(flow\)/);
  assert.doesNotMatch(r.stdout, /READY TO START/);
  assert.match(await ok(d, 'ticket', 'sp:a/1'), /done \(flow\)/);
  assert.match((await run(d, ['status', '--ready', '--person', 'Ana'])).stdout, /done 1/);
});

test('ticket and ready with an unknown key exit 1 (found false, ok false); the MCP ticket tool still answers', async () => {
  const d = await repo();
  for (const cmd of [['ticket', 'PRJ-99999'], ['status', '--ready', 'PRJ-99999']]) {
    const r = await run(d, [...cmd, '--json']);
    assert.equal(r.status, 1, `${cmd.join(' ')}: ${r.stdout}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.equal(j.data.found, false);
  }
  const msg = (id: number, method: string, params?: object) => JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  const init = msg(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const r = spawnSync(process.execPath, [ENTRY], { cwd: d, encoding: 'utf8', timeout: 120000, input: `${init}\n${msg(1, 'tools/call', { name: 'ticket', arguments: { key: 'PRJ-99999' } })}\n`, env: { PATH: process.env.PATH, HOME, CLAUDE_PLUGIN_DATA: path.join(HOME, 'data'), PLANGRAPH_DIR: '', PLANGRAPH_MCP: 'on', GIT_CONFIG_GLOBAL: '/dev/null' } });
  const reply = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 1);
  assert.ok(reply?.result, r.stdout + r.stderr);
  assert.equal(reply.result.isError, false);
});

test('flow next --for an unknown person exits 1 with "no such person"', async () => {
  const d = await repo();
  const r = await run(d, ['flow', 'next', '--for', 'nobody']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no such person: nobody/);
  assert.equal((await run(d, ['flow', 'next', '--for', 'Ana'])).status, 0);
});
