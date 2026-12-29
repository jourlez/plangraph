// The two history answers (SE-998) as MCP tools: `deployments` and `changes` (src/mcp.ts). Their names and input schemas (a bridge and client settings refer to
// them), the fixed argv each call becomes, the text (the same as the command prints, test/history-answers.test.ts), the `refreshed:` line, the argument errors,
// and that the real server process, over stdio, writes nothing. On the graph of test/helpers/history-answers-graph.ts, with the runs of three sources.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { buildIndex } from '../src/db.ts';
import { TOOLS, createServer, serve, toolArgv } from '../src/mcp.ts';
import type { AcmeGraph } from './helpers/history-acme-graph.ts';
import { ADO_RUN, AZURE_RUN, PORTAL, cliOn, loadAnswersGraph, writeRuns } from './helpers/history-answers-graph.ts';

let g: AcmeGraph;
before(async () => { g = await loadAnswersGraph(); writeRuns(g.dir); buildIndex({ dir: g.dir }); });
after(() => g?.cleanup());
const cli = cliOn(() => g.dir);
const DEPLOY_RUNS = `refreshed: ${AZURE_RUN}; ${ADO_RUN}`, CHANGE_RUNS = `refreshed: git never refreshed; ${ADO_RUN}`;

interface Reply { id: number; result: { tools: Array<{ name: string; inputSchema: unknown }>; content: Array<{ type: string; text: string }>; isError: boolean; structuredContent?: Record<string, any> }; error?: { code: number; message: string } }
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
const call = (id: number, name: string, args: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const mcpEnv = (): Record<string, string | undefined> => ({ PATH: process.env.PATH, PLANGRAPH_MCP: 'on', PLANGRAPH_DIR: g.dir });
/** The MCP server in this process, on the acme graph: one session, the replies by id. */
async function mcp(lines: string[], run?: Parameters<typeof createServer>[0]): Promise<Map<number, Reply>> {
  const out: string[] = [];
  async function* input() { yield Buffer.from([INIT, ...lines].join('\n') + '\n'); }
  await serve(input(), (l) => out.push(l), createServer({ env: mcpEnv(), cwd: g.dir, ...run }));
  return new Map(out.map((l) => JSON.parse(l) as Reply).map((m) => [m.id, m]));
}
const text = (r: Reply | undefined): string => r?.result.content[0]?.text ?? '';
function hashTree(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string) => { for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n), st = fs.lstatSync(f); if (st.isDirectory()) walk(f); else { h.update(`${path.relative(dir, f)}\0${st.size}\0`); h.update(fs.readFileSync(f)); } } };
  walk(dir); return h.digest('hex');
}

const SCHEMAS = {
  deployments: { type: 'object', properties: { app: { type: 'string', description: 'Id or name' }, verbose: { type: 'boolean' } }, required: ['app'], additionalProperties: false },
  changes: { type: 'object', properties: { repo: { type: 'string', description: 'Id or name' }, since: { type: 'string', description: 'YYYY-MM-DD' }, until: { type: 'string', description: 'Default today' }, verbose: { type: 'boolean' } }, required: ['repo', 'since'], additionalProperties: false },
};
test('MCP: the tools `deployments` and `changes`, their input schemas, and the fixed argv each call becomes', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    const t = TOOLS.find((x) => x.name === name);
    assert.deepEqual(JSON.parse(JSON.stringify(t?.inputSchema)), schema, name);
    assert.deepEqual([t?.annotations, t?.outputSchema], [{ readOnlyHint: true }, { type: 'object' }], name);
  }
  assert.deepEqual(toolArgv('deployments', { app: 'prod-app' }), ['trace', '--deployments', '--', 'prod-app']);
  assert.deepEqual(toolArgv('deployments', { app: '--plan', verbose: true }), ['trace', '--deployments', '-v', '--', '--plan'], 'the app is a positional after `--`, whatever it looks like');
  assert.deepEqual(toolArgv('changes', { repo: 'host/org/a repo', since: '2026-06-01' }), ['trace', '--changes', '--since=2026-06-01', '--', 'host/org/a repo']);
  assert.deepEqual(toolArgv('changes', { repo: 'r', since: '2026-06-01', until: '2026-06-30', verbose: true }), ['trace', '--changes', '--since=2026-06-01', '--until=2026-06-30', '-v', '--', 'r']);
  for (const [name, args, message] of [
    ['deployments', {}, /^app must be an app: its resource id or its name \(at most 300 characters, no control characters\)$/], ['deployments', { app: '' }, /^app must be/], ['deployments', { app: 7 }, /^app must be/],
    ['deployments', { app: 'a\nb' }, /^app must be/], ['deployments', { app: 'x'.repeat(301) }, /^app must be/], ['deployments', { app: 'x', limit: 5 }, /^unknown argument \(allowed: app, verbose\)$/],
    ['deployments', { app: 'x', since: '2026-06-01' }, /^unknown argument/], ['deployments', { app: 'x', verbose: 'yes' }, /^verbose must be true or false$/], ['deployments', { app: '--write' }, /^refused$/],
    ['changes', { since: '2026-06-01' }, /^repo must be a repository: its id or its name/], ['changes', { repo: 'r' }, /^since must be a date such as 2026-06-01$/], ['changes', { repo: 'r', since: '2026-6-1' }, /^since must be/],
    ['changes', { repo: 'r', since: '2026-06-01 --plan' }, /^since must be/], ['changes', { repo: 'r', since: '2026-06-01', until: 5 }, /^until must be a date such as 2026-06-30$/], ['changes', { repo: 'r', since: '2026-06-01', write: true }, /^unknown argument/],
  ] as const) assert.throws(() => toolArgv(name, args as Record<string, unknown>), (e: Error) => message.test(e.message), `${name} ${JSON.stringify(args)}`);
});

test('MCP, AC-1 to AC-3: each tool answers with the text of its command, { key, exit } beside it, and the data of a verbose call; a bad argument is an error the model can correct, and no command runs for it', async () => {
  const m = await mcp([call(1, 'deployments', { app: 'prod-acme-api' }), call(2, 'changes', { repo: 'acme-api', since: '2026-03-01', until: '2026-03-31' }), call(3, 'changes', { repo: 'acme-api', since: '2026-03-01', until: '2026-03-31', verbose: true }),
    call(4, 'deployments', { app: 'no-such-app' }), call(5, 'changes', { repo: 'acme-api', since: '2026-03-31', until: '2026-03-01' }), call(6, 'deployments', { app: 'prod-acme-jobs', verbose: true })]);
  const dep = await cli('trace', 'prod-acme-api', '--deployments'), ch = await cli('trace', 'acme-api', '--changes', '--since', '2026-03-01', '--until', '2026-03-31');
  assert.deepEqual([text(m.get(1)), m.get(1)?.result.isError, m.get(1)?.result.structuredContent], [dep.out.join('\n'), false, { key: 'prod-acme-api', exit: 0 }]);
  assert.deepEqual([text(m.get(2)), m.get(2)?.result.isError, m.get(2)?.result.structuredContent], [ch.out.join('\n'), false, { key: 'acme-api', exit: 0 }]);
  assert.deepEqual([text(m.get(1)).split('\n').at(-1), text(m.get(2)).split('\n').at(-1)], [DEPLOY_RUNS, CHANGE_RUNS], 'AC-3: the last line of each answer is the last run of its sources');
  const data = m.get(3)?.result.structuredContent?.data;
  assert.deepEqual([data.commits.total, data.commits.items.length, data.refreshed.map((x: { source: string }) => x.source)], [22, 22, ['git', 'ado']]);
  assert.deepEqual([m.get(4)?.result.isError, m.get(4)?.result.structuredContent, text(m.get(4))], [false, { key: 'no-such-app', exit: 1 }, `no app found for no-such-app\n${DEPLOY_RUNS}`], 'nothing found is an answer, and it too says how old the data is');
  assert.deepEqual([m.get(5)?.result.isError, text(m.get(5)).split('\n')[0]], [true, 'error: --since is later than --until']);
  assert.equal(m.get(6)?.result.structuredContent?.data.items.length, 15);
  let ran = 0;
  const bad = await mcp([call(1, 'deployments', {}), call(2, 'changes', { repo: 'acme-api' }), call(3, 'changes', { repo: 'acme-api', since: '2026-03-01', limit: 500 }), call(4, 'deployments', { app: 'x', write: true })], { run: async () => { ran++; return 0; } });
  assert.deepEqual([1, 2, 3, 4].map((i) => [bad.get(i)?.result.isError, text(bad.get(i))]), [
    [true, 'invalid arguments: app must be an app: its resource id or its name (at most 300 characters, no control characters)'], [true, 'invalid arguments: since must be a date such as 2026-06-01'],
    [true, 'invalid arguments: unknown argument (allowed: repo, since, until, verbose)'], [true, 'invalid arguments: unknown argument (allowed: app, verbose)']]);
  assert.equal(ran, 0);
});

test('read-only: the two tools, served by the real server process over stdio, leave every file of the graph directory byte for byte as it was, and write nothing to the home directory', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-answers-home-')), before = hashTree(g.dir), names = fs.readdirSync(g.dir).sort();
  try {
    const lines = [INIT, call(1, 'deployments', { app: 'prod-acme-api' }), call(2, 'deployments', { app: 'prod-acme-jobs', verbose: true }), call(3, 'changes', { repo: PORTAL, since: '2026-08-01', until: '2026-08-31', verbose: true }),
      call(4, 'changes', { repo: 'acme-api', since: '2026-03-01' }), call(5, 'changes', { repo: 'no-such-repo', since: '2026-03-01' }), call(6, 'deployments', { app: 'x', write: true })];
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, '../mcp/plangraph-mcp.ts')], { cwd: g.dir, env: { ...mcpEnv(), HOME: home, CLAUDE_PLUGIN_DATA: path.join(home, 'data') } as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      let o = ''; child.stdout.on('data', (d) => { o += d; }); child.on('error', reject); child.on('close', () => resolve(o));
      child.stdin.on('error', () => { /* the server may exit first */ });
      child.stdin.end(`${lines.join('\n')}\n`);
    });
    const replies = new Map(out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Reply).map((r) => [r.id, r]));
    assert.deepEqual([1, 2, 3, 4, 5, 6].map((i) => replies.get(i)?.result.isError), [false, false, false, false, false, true]);
    assert.match(text(replies.get(1)), /^deployments of prod-acme-api: 5 recorded/);
    assert.match(text(replies.get(3)), /^changes of acme-classic-portal .*: 150 commits by 2 people, 30 pull requests\n/);
    assert.equal(hashTree(g.dir), before, 'no file of the graph directory changed');
    assert.deepEqual(fs.readdirSync(g.dir).sort(), names, 'no file was added to the graph directory');
    assert.deepEqual(fs.readdirSync(home), [], 'nothing was written to the home directory');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
