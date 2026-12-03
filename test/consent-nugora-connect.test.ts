// The first real customer command (nugora, 2026-12-03) through the hook, in every mode: default, acceptEdits, plan, bypassPermissions and auto ask and
// carry `--consent TOKEN`; dontAsk, no mode and an unknown mode deny and carry none. Fake host and tenant, no real person.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-nugora-')));
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-nugora-repo-')));
after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
const CMD = `plangraph setup connect jira --host ecowork.example --jql 'project = ECO AND cf[10045] = "NUG - Example Muni"' --alias eco --email-env JIRA_EMAIL --token-env JIRA_API_TOKEN`;
type Out = { hookSpecificOutput?: { permissionDecision: string; updatedInput?: { command?: string } } };
const run = (mode?: string): Out => JSON.parse(consentHook(JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: CMD }, cwd: repo, ...(mode ? { permission_mode: mode } : {}) }), env)) as Out;

test('every mode that reaches the permission layer asks and attaches a 32-hex consent token to the command', () => {
  for (const m of ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto']) {
    const o = run(m);
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'ask', m);
    assert.match(o.hookSpecificOutput?.updatedInput?.command ?? '', new RegExp(`^${CMD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --consent [0-9a-f]{32}$`), m);
  }
});

test('dontAsk, no mode and an unknown mode deny and attach no token', () => {
  for (const m of ['dontAsk', undefined, 'yolo']) {
    const o = run(m);
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny', String(m));
    assert.equal(o.hookSpecificOutput?.updatedInput, undefined, String(m));
  }
});
