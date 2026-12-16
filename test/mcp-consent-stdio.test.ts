// The spike for the approval tools, without Claude Code: the real server process (node mcp/entry.js), spoken to over its stdio JSON-RPC interface
// exactly as a client does. initialize, tools/list (the requiresUserInteraction flag is on every approval tool), tools/call that performs the action
// against a temporary config directory, a malformed and an over-broad request refused, a repeat that changes nothing, and a hostile line in between.
// What this cannot show is listed in docs/INTEGRATIONS.md (Verify the MCP approval tools): that Claude Code shows the prompt in every mode and that
// the prompt shows the input. Run alone with: node --test test/mcp-consent-stdio.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-'))); made.push(d); return d; };

/** Starts the real server with a clean environment (no Claude Code markers from the shell that runs the tests), writes the lines, ends stdin, returns the replies. */
function run(lines: string[], env: Record<string, string>, cwd: string): Promise<{ replies: Array<Record<string, any>>; err: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', path.join(ROOT, 'test/helpers/account-home.ts'), path.join(ROOT, 'mcp/entry.js')], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ replies: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)), err, code }));
    child.stdin.end(`${lines.join('\n')}\n`);
  });
}
const req = (id: number, method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

test('stdio: initialize, tools/list with the flag, a call that trusts the site in a temporary config directory, refusals, an idempotent repeat', async () => {
  const repo = tmp(), home = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).status, 0);
  fs.mkdirSync(path.join(repo, '.plangraph')); fs.writeFileSync(path.join(repo, '.plangraph', 'config.json'), '{}\n');
  // As inside Claude Code (CLAUDECODE=1): the account home is the temporary HOME (test/helpers/account-home.ts), so the fixed directory is <HOME>/.config/plangraph.
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDECODE: '1', PLANGRAPH_PROJECT_DIR: repo, PLANGRAPH_CONSENT_TOOLS: 'on', PLANGRAPH_MCP_OPTION: 'off', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const trustFile = path.join(home, '.config', 'plangraph', 'trust', 'trusted-sites.json');
  const { replies, err, code } = await run([
    req(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'spike', version: '0' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    req(1, 'tools/list'),
    req(2, 'tools/call', { name: 'trust_site', arguments: { site: 'jira:*' } }), // over-broad
    req(3, 'tools/call', { name: 'trust_site', arguments: { site: 'jira:acme.atlassian.net', extra: 'x' } }), // malformed
    'not json at all',
    req(4, 'tools/call', { name: 'trust_site', arguments: { site: 'jira:acme.atlassian.net' } }),
    req(5, 'tools/call', { name: 'trust_site', arguments: { site: 'jira:acme.atlassian.net' } }), // idempotent
    req(6, 'tools/call', { name: 'status', arguments: {} }), // a read-only tool while the read-only option is off
  ], env, repo);
  assert.equal(code, 0); assert.equal(err, '');
  const byId = (id: number | null) => replies.find((r) => r.id === id) as Record<string, any>;
  assert.match(byId(0).result.instructions, /trust_site, connect_site, approve_alias, init_workspace, apply_hardening/);
  const tools = byId(1).result.tools as Array<Record<string, any>>;
  assert.deepEqual(tools.map((t) => t.name), ['trust_site', 'connect_site', 'approve_alias', 'init_workspace', 'apply_hardening']);
  for (const t of tools) assert.deepEqual(t._meta, { 'anthropic/requiresUserInteraction': true }, t.name);
  assert.equal(byId(2).result.isError, true); assert.match(byId(2).result.content[0].text, /^invalid arguments: site must name one target/);
  assert.equal(byId(3).result.isError, true); assert.match(byId(3).result.content[0].text, /^invalid arguments: unknown argument \(allowed: site\)/);
  assert.equal(byId(null).error.code, -32700, 'a line that is not JSON gets a parse error and the server goes on');
  assert.equal(byId(4).result.isError, false, byId(4).result.content[0].text);
  assert.match(byId(4).result.content[0].text, /^trusted jira:acme\.atlassian\.net/);
  const first = fs.readFileSync(trustFile, 'utf8');
  assert.ok(JSON.parse(first) !== null && first.includes('acme.atlassian.net'));
  assert.equal(byId(5).result.isError, false);
  assert.equal(fs.readFileSync(trustFile, 'utf8'), first, 'a second call changes nothing');
  assert.equal(byId(6).result.isError, true); assert.match(byId(6).result.content[0].text, /is off/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(trustFile).mode & 0o077, 0, 'the trust file is private (0600)');
  assert.ok(!fs.existsSync(path.join(home, '.config', 'plangraph', 'consent')), 'no consent token was minted or needed');
});
