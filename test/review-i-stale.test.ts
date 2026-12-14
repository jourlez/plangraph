// 2.7.5 review: the stale-index refusal must read the same in every mode of a combined `check`, and the work loop's own writers must tell the owner what to run.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { openStore } from '../lib/planstore.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const pg = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
const tk = (key: string) => ({ key, summary: key, epic: '', sp: 1, jira_status: 'To Do', verdict: 'READY' });
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-rvi-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function stale(): string {
  const d = path.join(BASE, `repo-${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(pg(d, ['setup', 'init']).status, 0);
  const st = openStore({ dir: path.join(d, '.plangraph'), root: d });
  st.writeKind('ticket', [tk('T-1'), tk('T-2')]);
  st.writeKind('schedule', [{ version: 'current', key: 'T-1', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'T-2', owner: 'Ben', sprint: 1 }]);
  st.writeKind('person', [{ id: 'Ana' }, { id: 'Ben' }]);
  assert.equal(pg(d, ['maintain', 'build']).status, 0);
  st.writeKind('ticket', [{ ...tk('T-1'), summary: 'edited' }, tk('T-2')]);
  return d;
}

test('a combined check on a stale index exits 4 (refused) and names the rebuild, as each mode alone does', () => {
  const d = stale();
  for (const argv of [['check', '--drift'], ['check', '--independent']]) assert.equal(pg(d, argv).status, 4, argv.join(' '));
  for (const argv of [['check', '--all'], ['check', '--drift', '--independent']]) {
    const r = pg(d, argv);
    assert.equal(r.status, 4, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /plangraph maintain build/, argv.join(' '));
  }
  const j = JSON.parse(pg(d, ['check', '--all', '--json']).stdout) as { exit: number; ok: boolean };
  assert.equal(j.exit, 4); assert.equal(j.ok, false);
});

test('the MCP status tool answers from the text on a stale index and does not call a built index unbuilt', () => {
  const d = stale();
  const rpc = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'status', arguments: {} } },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, '../mcp/entry.js')], { cwd: d, env: { ...env(), PLANGRAPH_MCP_OPTION: 'on' }, input: rpc, encoding: 'utf8', timeout: 60000 });
  const reply = r.stdout.trim().split('\n').map((l) => JSON.parse(l) as { id?: number; result?: { content: { text: string }[]; isError: boolean } }).find((m) => m.id === 2);
  assert.ok(reply?.result, r.stdout + r.stderr);
  assert.equal(reply.result.isError, false);
  assert.match(reply.result.content[0]?.text ?? '', /fresh: index [0-9a-f]{8}\b/);
  assert.doesNotMatch(reply.result.content[0]?.text ?? '', /unbuilt/);
});

// ---- identity alias fallback: case and Unicode ----
import { resolve } from '../lib/identity.ts';
test('the alias fallback ignores case for letters whose lower case has another length, and edge spaces of the mapped name', () => {
  const SAME = { alpha: 'host:j', other: 'host:j', beta: 'host:j' };
  const m = (byRef: Record<string, string>) => ({ version: 1 as const, byRef, sites: SAME });
  assert.equal(resolve(m({ 'jira:alpha:İrem K': 'irem' }), 'jira:beta:İrem K', 'İrem K'), 'irem', 'U+0130 lower-cases to two code units');
  assert.equal(resolve(m({ 'jira:alpha:Ana A ': 'ana' }), 'jira:beta:ana a', 'ana a'), 'ana', 'a mapped name with an edge space');
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana', 'jira:other:ANA A': 'ben' }), 'jira:beta:ana a', 'ana a'), null, 'two people: none');
  assert.equal(resolve(m({ 'jira:Dr: Who': 'who' }), 'jira:beta:dr: who', 'dr: who'), 'who', 'a colon inside the name');
  assert.equal(resolve(m({ 'github:Ana': 'ana' }), 'jira:beta:Ana', 'Ana'), null, 'another provider is never read');
});
