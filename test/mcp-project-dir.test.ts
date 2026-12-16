// The MCP server resolves the plan from PLANGRAPH_PROJECT_DIR (mcp/servers.json passes ${CLAUDE_PROJECT_DIR}) before its own working directory,
// and the audit workflow is a template outside the plugin's workflows/ scan. Real child processes of mcp/entry.js; no network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { projectCwd } from '../mcp/plangraph-mcp.ts';

const ROOT = path.resolve(import.meta.dirname, '..'), BRAIN = path.join(ROOT, 'bin/plangraph'), ENTRY = path.join(ROOT, 'mcp/entry.js');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-mcpdir-'))); tmps.push(d); return d; };
const BASE = { PATH: process.env.PATH ?? '', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function project(): string { const d = tmp(); execFileSync('git', ['init', '-q'], { cwd: d, env: BASE }); const r = spawnSync(process.execPath, [BRAIN, 'setup', 'init'], { cwd: d, env: { ...BASE, HOME: path.join(d, '.home'), PLANGRAPH_DIR: '' }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return d; }

interface Reply { id: number; result: { tools?: unknown[]; instructions?: string } }
/** Runs the real entry with the given cwd and env, sends initialize and tools/list, returns the two replies. */
function session(cwd: string, env: Record<string, string>): Promise<{ init: Reply; list: Reply; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY], { cwd, env: { ...BASE, HOME: cwd, PLANGRAPH_DIR: '', PLANGRAPH_MCP_OPTION: 'on', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server did not exit')); }, 30000);
    child.stdout.setEncoding('utf8'); child.stdout.on('data', (d: string) => { out += d; });
    child.on('close', (code) => { clearTimeout(timer); const msgs = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Reply); resolve({ init: msgs.find((m) => m.id === 0) as Reply, list: msgs.find((m) => m.id === 1) as Reply, code }); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
    child.stdin.end();
  });
}

test('mcp/servers.json passes the project directory and keeps the option variable', () => {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp/servers.json'), 'utf8')) as { mcpServers: { plangraph: { env: Record<string, string> } } };
  assert.deepEqual(s.mcpServers.plangraph.env, { PLANGRAPH_MCP_OPTION: '${user_config.mcp}', PLANGRAPH_PROJECT_DIR: '${CLAUDE_PROJECT_DIR}', PLANGRAPH_CONSENT_TOOLS: 'on' });
});

test('started outside the project, with PLANGRAPH_PROJECT_DIR set: seven tools and a plan', async () => {
  const proj = project(), elsewhere = tmp();
  const r = await session(elsewhere, { PLANGRAPH_PROJECT_DIR: proj });
  assert.equal(r.code, 0);
  assert.equal(r.list.result.tools?.length, 7);
  assert.ok(!String(r.init.result.instructions).includes('no graph directory'));
});

test('started outside the project, variable unset: no tools and the fixed "no graph directory" line (today\'s behaviour kept)', async () => {
  const elsewhere = tmp();
  const r = await session(elsewhere, {});
  assert.deepEqual(r.list.result.tools, []);
  assert.match(String(r.init.result.instructions), /no graph directory/);
});

test('the variable names a directory without a plan: the working directory is used', async () => {
  const proj = project(), empty = tmp();
  const r = await session(proj, { PLANGRAPH_PROJECT_DIR: empty });
  assert.equal(r.list.result.tools?.length, 7);
});

test('projectCwd: unset, empty, relative, missing or plan-less values return the working directory; a project with a plan is returned', async () => {
  const proj = project(), empty = tmp();
  assert.equal(await projectCwd({}, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: '' }, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: '  ' }, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: 'relative/dir' }, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: path.join(empty, 'missing') }, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: empty }, '/x'), '/x');
  assert.equal(await projectCwd({ PLANGRAPH_PROJECT_DIR: proj }, '/x'), proj);
});

test('the audit workflow is a template: templates/ has it, workflows/ does not exist, and no tracked file names the old path', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'templates/audit.workflow.js')));
  assert.equal(fs.existsSync(path.join(ROOT, 'workflows')), false);
  const OLD = ['workflows', 'audit.workflow.js'].join('/'); // built from parts so that this file does not name it
  const r = spawnSync('git', ['grep', '-l', OLD, '--', ':!docs/superpowers', ':!CHANGELOG.md'], { cwd: ROOT, encoding: 'utf8', env: BASE }); // exit 1 means no match
  assert.deepEqual(r.stdout.split('\n').filter(Boolean), []);
});
