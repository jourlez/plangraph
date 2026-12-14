// Pins the boundary of the consent token: inside Claude Code (CLAUDECODE=1) and without --consent, each gated command (trust, connect, doctor --fix --alias, harden --apply) refuses with exit 2 and writes nothing.
// SAFETY: HOME and XDG_CONFIG_HOME point at a fresh temp directory and PLANGRAPH_CONFIG_DIR is unset, so the real ~/.config/plangraph is never reachable.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../src/entry.js', import.meta.url));
const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'failclosed-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function listAll(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? [path.join(dir, e.name), ...listAll(path.join(dir, e.name))] : [path.join(dir, e.name)]);
}

test('gated commands exit 2 inside Claude Code without a token and leave no trust, registry or consent entry', () => {
  const home = tmp(), repo = tmp();
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: home, CLAUDECODE: '1', CLAUDE_PLUGIN_DATA: path.join(home, 'data'), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  assert.equal(env.PLANGRAPH_CONFIG_DIR, undefined);
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const run = (args: string[]) => spawnSync(process.execPath, [ENTRY, ...args], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(run(['setup', 'init']).status, 0);
  for (const args of [
    ['setup', 'trust', 'jira:site-a.example'],
    ['setup', 'connect', 'jira', '--host', 'site-a.example', '--alias', 'a', '--jql', 'x'],
    ['setup', 'doctor', '--fix', '--alias', 'a'],
    ['setup', 'harden', '--apply'],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  }
  const leftovers = listAll(home).filter((p) => /trusted-sites\.json|jira-sites\.json|[\\/]consent([\\/]|$)/.test(p));
  assert.deepEqual(leftovers, []);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false, 'setup harden --apply without a token wrote nothing under the account home');
});
