// find, trace, impact and the history lines of `ticket` through main() against the acme graph (test/helpers/history-acme-graph.ts): exit codes, text, --json, refusals, stale index.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli.ts';
import { loadAcmeGraph } from './helpers/history-acme-graph.ts';
import type { AcmeGraph } from './helpers/history-acme-graph.ts';

let g: AcmeGraph;
before(async () => { g = await loadAcmeGraph(); });
after(() => g?.cleanup());

async function run(...argv: string[]): Promise<{ code: number; out: string[]; err: string[]; data: Record<string, unknown> }> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const code = await main([...argv, '--dir', g.dir], { io, env: { ...process.env }, cwd: g.dir } as never);
  const data = argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, unknown> }).data : {};
  return { code, out: out.flatMap((l) => l.split('\n')), err, data };
}

test('find: ranked hits, one line each, exit 0; nothing found exits 1; a bad kind is usage (2)', async () => {
  const r = await run('find', 'ACME-5');
  assert.equal(r.code, 0);
  assert.match(r.out[0] as string, /^id\s+work_item jira:ACME-5 /);
    const j = await run('find', 'ACME-5', '--limit', '1', '--json');
  assert.equal(j.code, 0);
  assert.equal((j.data.hits as unknown[]).length, 1);
  assert.equal((await run('find', 'zzz-no-such-text-zzz')).code, 1);
  assert.equal((await run('find', 'ACME-5', '--kind', 'nope')).code, 2);
  assert.equal((await run('find', 'ACME-5', '--limit', '0')).code, 2);
  assert.equal((await run('find')).code, 2);
});

test('trace: edges with confidence class, exit 0; unknown id exits 1; bad direction or depth is usage', async () => {
  const r = await run('trace', 'jira:ACME-5');
  assert.equal(r.code, 0);
  assert.match(r.out[0] as string, /^\S+: \d+ nodes, \d+ edges/);
  assert.deepEqual(r.out.slice(1).filter((l) => !l.startsWith('...') && !/\[(declared|deterministic|inferred)\]/.test(l)), []);
  const j = await run('trace', 'jira:ACME-5', '--depth', '1', '--direction', 'in', '--json');
  assert.equal(j.code, 0);
  assert.equal(j.data.found, true);
  assert.equal((await run('trace', 'no-such-id-zzz')).code, 1);
  assert.equal((await run('trace', 'jira:ACME-5', '--direction', 'sideways')).code, 2);
  assert.equal((await run('trace', 'jira:ACME-5', '--depth', '99')).code, 2);
  assert.equal((await run('trace', 'jira:ACME-5', '--type', 'nope')).code, 2);
});

test('impact: nodes per side with confidence, exit 0; unknown id exits 1; bad side is usage', async () => {
  const r = await run('impact', 'jira:ACME-5');
  assert.equal(r.code, 0);
  assert.ok(r.out.slice(1).every((l) => /^(down|up {2}) \d /.test(l) && /\[(declared|deterministic|inferred)\]/.test(l)), r.out.join('\n'));
  assert.equal((await run('impact', 'jira:ACME-5', '--side', 'up', '--depth', '1', '--json')).code, 0);
  assert.equal((await run('impact', 'no-such-id-zzz')).code, 1);
  assert.equal((await run('impact', 'jira:ACME-5', '--side', 'left')).code, 2);
});

test('ticket: history detail (comments, commits, pull requests, repos) is one more section when history rows exist', async () => {
  const r = await run('ticket', 'ACME-5');
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.ok(r.out.includes('== history'), r.out.join('\n'));
  assert.ok(r.out.some((l) => l.startsWith('  comment ')) && r.out.some((l) => l.startsWith('  commit ')) && r.out.some((l) => l.startsWith('  repo ')));
  const j = await run('ticket', 'ACME-5', '--json');
  assert.ok((j.data.history as { found: boolean }).found);
  assert.equal((await run('ticket', 'NOPE-999')).code, 1);
});

