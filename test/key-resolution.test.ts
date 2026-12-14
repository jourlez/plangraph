// One key, one answer, one exit code: a bare key that names a ticket and a plan epic is the ticket everywhere; `graph KEY --type epic` lists the epic's tasks; a ticket on a
// dependency cycle prints every section it can and one `cycle:` line (exit 1); a loop exits 2 from `forecast` and `forecast --risk`; the MCP `flow` tool offers what
// `flow next` offers; an absolute --dir inside the repository is accepted; `plangraph --json` with no command prints the envelope with exit 2.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const ROOT = path.resolve(import.meta.dirname, '..'), BRAIN = path.join(ROOT, 'bin', 'plangraph'), MCP = path.join(ROOT, 'mcp', 'plangraph-mcp.ts'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** Plan epic `sp:demo` (itself a ticket row, as the plan ingest writes it) with tasks /1 /2 /3. cycle: /1 and /2 need each other. */
function world({ cycle }: { cycle: boolean }) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-keyres-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH as string, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, PLANGRAPH_MCP: 'on', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), tk = (key: string, epic: string, sp: number) => ({ key, summary: `t ${key}`, epic, sp, verdict: 'READY', jira_status: 'To Do' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('sp:demo', '', 0), tk('sp:demo/1', 'sp:demo', 2), tk('sp:demo/2', 'sp:demo', 2), tk('sp:demo/3', 'sp:demo', 2)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl(cycle ? [{ consumer: 'sp:demo/1', producer: 'sp:demo/2', kind: 'plan_need' }, { consumer: 'sp:demo/2', producer: 'sp:demo/1', kind: 'plan_need' }] : []));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([1, 2, 3].map((n) => ({ version: 'current', key: `sp:demo/${n}`, owner: 'ana', sprint: n }))));
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ first_sprint: 1, end_sprint: 8, caps: { default: 20 } }));
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return { run, repo, base, env };
}

test('a ticket on a dependency cycle prints every section it can and one cycle: line, exit 1; a ticket off the cycle is unchanged', () => {
  const { run } = world({ cycle: true });
  const t = run('ticket', 'sp:demo/1');
  assert.equal(t.status, 1, t.stderr + t.stdout);
  for (const h of ['== ticket', '== ready', '== links', '== chain', '== context']) assert.match(t.stdout, new RegExp(`^${h}$`, 'm'));
  const cycles = t.stdout.split('\n').filter((l) => l.startsWith('cycle: '));
  assert.equal(cycles.length, 1, t.stdout);
  assert.match(cycles[0] as string, /^cycle: sp:demo\/\d is needed by sp:demo\/\d and also needs it$/);
  const j = JSON.parse(run('ticket', 'sp:demo/1', '--json').stdout);
  assert.equal(j.exit, 1); assert.equal(j.ok, false); assert.match(j.data.cycle, /^sp:demo\/\d is needed by sp:demo\/\d and also needs it$/);
  assert.equal(run('ticket', 'sp:demo/3').status, 0);
});

test('a dependency loop exits 2 from forecast and from forecast --risk, with the same message', () => {
  const { run } = world({ cycle: true });
  for (const argv of [['forecast'], ['forecast', '--risk']]) {
    const r = run(...argv);
    assert.equal(r.status, 2, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /links contain a loop/);
  }
});

test('graph KEY picks the ticket when a ticket and an epic share the key; --type epic lists the tasks of the epic', () => {
  const { run } = world({ cycle: false });
  const bare = run('graph', 'sp:demo');
  assert.equal(bare.status, 0, bare.stderr);
  assert.doesNotMatch(bare.stderr + bare.stdout, /several types/);
  const epic = run('graph', 'sp:demo', '--type', 'epic');
  assert.equal(epic.status, 0, epic.stderr);
  assert.doesNotMatch(epic.stdout, /no nodes within depth/);
  for (const n of [1, 2, 3]) assert.match(epic.stdout, new RegExp(`^1 belongs_to sp:demo/${n} ticket$`, 'm'));
  const back = run('graph', 'sp:demo', '--type', 'epic', '--reverse');
  assert.equal(back.stdout, epic.stdout, '--reverse on an epic is the same list');
});

function mcpFlow(w: ReturnType<typeof world>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP], { cwd: w.repo, env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => {
      const msgs = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; result?: { content: Array<{ text?: string }> } });
      resolve((msgs.find((m) => m.id === 1)?.result?.content[0]?.text as string) ?? out);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'flow', arguments: { limit: 50 } } })}\n`);
    child.stdin.end();
  });
}
test('the MCP flow tool offers the same tasks as flow next: a plan epic is never work', async () => {
  const w = world({ cycle: false });
  const cli = JSON.parse(w.run('flow', 'next', '--limit', '200', '-v', '--json').stdout).data as { ready: Array<{ key: string }>; omitted: number };
  assert.deepEqual(cli.ready.map((r) => r.key).sort(), ['sp:demo/1', 'sp:demo/2', 'sp:demo/3']);
  const text = await mcpFlow(w);
  assert.match(text, /^flow next: 3 ready$/m);
  assert.doesNotMatch(text, /sp:demo \|/, 'the epic row is not offered');
});

test('an absolute --dir that points inside the repository is accepted; one outside is still refused', () => {
  const { run, repo, base } = world({ cycle: false });
  const inside = run('status', '--line', '--dir', path.join(repo, '.plangraph'));
  assert.equal(inside.status, 0, inside.stderr);
  const outside = run('status', '--line', '--dir', path.join(base, 'elsewhere'));
  assert.equal(outside.status, 4, outside.stderr);
  assert.match(outside.stderr, /graph directory is outside the repository/);
});

test('plangraph --json with no command prints the envelope with exit 2 and cmd null', () => {
  const { run } = world({ cycle: false });
  const r = run('--json');
  assert.equal(r.status, 2);
  const j = JSON.parse(r.stdout);
  assert.deepEqual([j.v, j.cmd, j.ok, j.exit], [2, null, false, 2]);
  assert.match(j.data.error, /global flags go after the command/);
});
