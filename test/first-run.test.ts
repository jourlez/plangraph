// The whole zero-setup story with the real hooks.json handlers and no PLANGRAPH_* or plugin option set: no model, no typing.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanup, git, tmp } from './helpers/hook-world.ts';
import { snapshot, wsRepo } from './helpers/bootstrap-repo.ts';

after(cleanup);
const ROOT = path.resolve(import.meta.dirname, '..');
interface H { args: string[]; async?: boolean; timeout: number }
const hooks = (JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: H[] }>> }).hooks;
const baseEnv = (data: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: data, XDG_CONFIG_HOME: path.join(data, 'cfg'), CLAUDE_PLUGIN_DATA: path.join(data, 'plugin-data'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x.invalid', ...extra });
const fire = (event: string, repo: string, env: NodeJS.ProcessEnv, input: object): Array<{ stdout: string; stderr: string; status: number | null }> =>
  (hooks[event] ?? []).flatMap((g) => g.hooks).map((h) => { const r = spawnSync('node', h.args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', ROOT)), { cwd: repo, env, input: JSON.stringify(input), encoding: 'utf8' }); return { stdout: r.stdout, stderr: r.stderr, status: r.status }; });

test('install, open, ask, commit with plain git: a local graph appears and stays hidden, the bootstrap says so once, no intent facts below the size rule, and the index follows plain git', () => {
  const repo = wsRepo(), data = tmp(), env = baseEnv(data);
  const tracked = snapshot(repo);
  const start = fire('SessionStart', repo, env, { hook_event_name: 'SessionStart', source: 'startup', session_id: 's1' });
  for (const r of start) assert.deepEqual([r.status, r.stderr], [0, ''], 'the hooks succeed and print nothing on stderr');
  assert.deepEqual(start.map((r) => r.stdout).filter(Boolean).map((o) => (JSON.parse(o) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext.replace(/\d+ modules?/, 'N modules')), ['plangraph: built a local graph in .plangraph (ignored by git), N modules; to keep the graph in git, ask to adopt plangraph here'], 'the card has no graph yet; the bootstrap announces the local graph once');
  assert.ok(fs.existsSync(path.join(repo, '.plangraph', 'modules.jsonl')), 'the async bootstrap built the local graph');
  assert.equal(git(repo, 'status', '--porcelain'), ''); assert.deepEqual(snapshot(repo), tracked);
  const ask = fire('UserPromptSubmit', repo, env, { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'how long until we are done' });
  for (const r of ask) assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], 'no intent facts below the size rule');
  const fp = fs.readFileSync(path.join(repo, '.plangraph', 'cache', 'refresh.fp'), 'utf8');
  fs.writeFileSync(path.join(repo, 'later.txt'), 'x'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'plain git');
  fire('UserPromptSubmit', repo, env, { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'hello' });
  assert.notEqual(fs.readFileSync(path.join(repo, '.plangraph', 'cache', 'refresh.fp'), 'utf8'), fp, 'the next prompt refreshed after the commit');
});

test('every kill switch leaves the repository byte-identical', () => {
  const cases: Array<[Record<string, string>, (d: string) => void]> = [
    [{ CLAUDE_PLUGIN_OPTION_ACTIVATION: 'off' }, () => {}], [{ PLANGRAPH_AUTO: 'off' }, () => {}], [{ CI: '1' }, () => {}],
    [{}, (d) => { fs.mkdirSync(path.join(d, 'cfg', 'plangraph'), { recursive: true }); fs.writeFileSync(path.join(d, 'cfg', 'plangraph', 'auto'), 'off'); }],
  ];
  for (const [extra, prepare] of cases) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-')); prepare(d);
    const repo = wsRepo(), before = snapshot(repo), ex = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    fire('SessionStart', repo, baseEnv(d, extra), { hook_event_name: 'SessionStart', source: 'startup' });
    fire('UserPromptSubmit', repo, baseEnv(d, extra), { hook_event_name: 'UserPromptSubmit', prompt: 'how long until done', session_id: 'x' });
    assert.equal(fs.existsSync(path.join(repo, '.plangraph')), false, JSON.stringify(extra)); assert.deepEqual(snapshot(repo), before);
    assert.equal(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), ex); fs.rmSync(d, { recursive: true, force: true });
  }
});
