// `plangraph setup harden --managed` (src/commands/harden.ts, lib/consent/harden.ts managedSettings): the managed-settings document for an
// administrator, pinned key by key against the Claude Code documentation read on 2026-12-16 (each fact quoted in lib/consent/harden.ts), and the
// guarantee that it reads and writes nothing (no HOME needed). SAFETY: './helpers/account-home.ts' keeps any account home a temporary directory.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { DEFAULT_PLUGIN_ID, managedSettings } from '../lib/consent/harden.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-managed-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
async function run(argv: string[], env: Record<string, string>, cwd: string) {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const code = await main(argv, { io, env, cwd });
  return { code, text: out.join('\n'), err: err.join('\n') };
}

// The documented names (settings-reference, managed-settings, monitoring-usage): every key the document may hold. A key outside this list fails the test.
const DOCUMENTED = new Set(['permissions', 'permissions.disableBypassPermissionsMode', 'permissions.deny', 'allowManagedHooksOnly', 'enabledPlugins', 'sandbox', 'sandbox.enabled',
  'sandbox.allowUnsandboxedCommands', 'sandbox.excludedCommands', 'sandbox.filesystem', 'sandbox.filesystem.denyWrite', 'env']);
const OTEL = new Set(['CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_LOG_TOOL_DETAILS']); // monitoring-usage, Administrator configuration and Audit MCP activity
function keysOf(o: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(o).flatMap(([k, v]) => { const name = prefix ? `${prefix}.${k}` : k; return [name, ...(name === 'enabledPlugins' || name === 'env' || v === null || typeof v !== 'object' || Array.isArray(v) ? [] : keysOf(v as Record<string, unknown>, name))]; });
}

test('the document: documented keys only, with the values the documentation gives them', () => {
  const m = managedSettings();
  for (const k of keysOf(m.document)) assert.ok(DOCUMENTED.has(k), `undocumented key ${k}`);
  assert.deepEqual(m.document, {
    permissions: {
      disableBypassPermissionsMode: 'disable', // "Type: the string "disable""
      deny: ['Edit(~/.config/plangraph/**)', 'Edit(~/.claude/settings.json)', 'Bash(plangraph setup trust *)', 'Bash(plangraph setup connect *)', 'Bash(plangraph setup doctor --fix --alias *)', 'Bash(plangraph setup harden --apply *)'],
    },
    allowManagedHooksOnly: true,
    enabledPlugins: { 'plangraph@plangraph-marketplace': true }, // "keyed by `plugin-name@marketplace-name`"
    sandbox: { enabled: true, allowUnsandboxedCommands: false, excludedCommands: ['plangraph ingest jira pull *', 'plangraph ingest fetch *'], filesystem: { denyWrite: ['~/.config/plangraph', '~/.claude/settings.json'] } },
  });
  // Edit, not Write: "use `Edit(docs/**)` in place of `Write(docs/**)`"; ~/ is "Path from home directory" in permission rules and "Relative to home directory" in sandbox paths
  for (const r of (m.document.permissions as { deny: string[] }).deny) assert.match(r, /^(?:Edit\(~\/|Bash\(plangraph setup )/);
  assert.equal(DEFAULT_PLUGIN_ID, 'plangraph@plangraph-marketplace');
  const market = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '.claude-plugin', 'marketplace.json'), 'utf8')) as { name: string; plugins: Array<{ name: string }> };
  assert.equal(`${market.plugins[0]?.name}@${market.name}`, DEFAULT_PLUGIN_ID, 'the default id is this repository\'s own plugin@marketplace');
});

test('every key is listed with whether it is optional; the boundary keys are required, the fleet-wide ones optional', () => {
  const m = managedSettings({ otelEndpoint: 'https://collector.example.com:4317' });
  const by = Object.fromEntries(m.keys.map((k) => [k.key, k.optional]));
  assert.deepEqual(by, { 'permissions.deny': false, 'sandbox.enabled': false, 'sandbox.allowUnsandboxedCommands': false, 'sandbox.filesystem.denyWrite': false,
    'sandbox.excludedCommands': true, 'permissions.disableBypassPermissionsMode': true, allowManagedHooksOnly: true, enabledPlugins: true, env: true });
  for (const k of m.keys) { assert.ok(DOCUMENTED.has(k.key), k.key); assert.match(k.doc, /^https:\/\/code\.claude\.com\/docs\/en\//, k.key); }
  assert.deepEqual(new Set(Object.keys(m.document.env as object)), OTEL);
  assert.equal((m.document.env as Record<string, string>).OTEL_EXPORTER_OTLP_ENDPOINT, 'https://collector.example.com:4317');
  assert.equal(managedSettings().document.env, undefined, 'no telemetry unless asked for');
  assert.ok(m.deploy.some((l) => l.includes('/Library/Application Support/ClaudeCode/') && l.includes('/etc/claude-code/') && l.includes('C:\\Program Files\\ClaudeCode\\')), 'the three documented system directories');
  assert.ok(m.deploy.some((l) => l.includes('plangraph-allowed-sites.json') && l.includes('root')), 'the root-owned allowlist pointer');
});

test('a malformed plugin id or collector URL is refused and never repeated', () => {
  for (const id of ['plangraph', 'Plangraph@x', 'a@b@c', 'p@m"}, "x": {"', `${'a'.repeat(70)}@m`, '']) assert.throws(() => managedSettings({ pluginId: id }), (e: Error) => /--plugin-id takes/.test(e.message) && (id === '' || !e.message.includes(id)), id);
  for (const u of ['http://collector.example.com', 'https://user:pw@collector.example.com', 'https://c.example.com/?token=x', 'https://c.example.com/#x', 'file:///etc/passwd', 'https://c.example.com/\nX: y', `https://${'a'.repeat(300)}.com`, 'not a url']) {
    assert.throws(() => managedSettings({ otelEndpoint: u }), (e: Error) => /--otel-endpoint takes an https URL/.test(e.message) && !e.message.includes('pw') && !e.message.includes('token'), u);
  }
  assert.deepEqual(managedSettings({ pluginId: 'plangraph@acme-tools' }).document.enabledPlugins, { 'plangraph@acme-tools': true });
});

test('setup harden --managed prints the whole document (past the 40-line bound), writes nothing, needs no home; --json carries the same data', async () => {
  const cwd = tmp(), home = tmp();
  const env = { PATH: process.env.PATH as string, HOME: home, CLAUDECODE: '1' };
  const r = await run(['setup', 'harden', '--managed'], env, cwd);
  assert.equal(r.code, 0, r.err);
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'managed-settings.json (for the administrator; plangraph writes nothing):');
  const end = lines.indexOf('keys:');
  assert.deepEqual(JSON.parse(lines.slice(1, end).join('\n')), managedSettings().document, 'the printed JSON parses and is the document');
  assert.ok(lines.length > 40 && !r.text.includes('more\n') && r.text.includes('deploy:'));
  assert.deepEqual(fs.readdirSync(home), [], 'nothing written in HOME'); assert.deepEqual(fs.readdirSync(cwd), [], 'nothing written in the work tree');
  const j = await run(['setup', 'harden', '--managed', '--plugin-id', 'plangraph@acme-tools', '--json'], { PATH: process.env.PATH as string }, cwd);
  assert.equal(j.code, 0, j.err);
  const env2 = JSON.parse(j.text) as { data: { document: { enabledPlugins: object }; keys: unknown[]; deploy: unknown[] } };
  assert.deepEqual(env2.data.document.enabledPlugins, { 'plangraph@acme-tools': true });
  assert.equal(env2.data.keys.length, 9, "env is listed as optional even when not emitted");
});

test('--managed does not go with --apply, and its options do not go without it', async () => {
  const cwd = tmp(), env = { PATH: process.env.PATH as string, HOME: tmp() };
  for (const argv of [['--managed', '--apply'], ['--plugin-id', 'a@b'], ['--otel-endpoint', 'https://c.example.com'], ['--managed', '--plugin-id', 'bad']]) {
    const r = await run(['setup', 'harden', ...argv], env, cwd);
    assert.equal(r.code, 2, argv.join(' ')); assert.match(r.err, /--managed|--plugin-id/);
  }
  assert.deepEqual(fs.readdirSync(env.HOME), []);
});
