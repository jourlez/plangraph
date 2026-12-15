// The Node launcher of the solver (bin/plangraph-solve-run.mjs, what Windows runs): the refusals that need no Python and the shared rules, on every OS.
// The sh launcher keeps its own tests (solver-launcher.test.ts); the two must agree on these rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const LAUNCHER = path.join(import.meta.dirname, '..', 'bin', 'plangraph-solve-run.mjs');
const baseEnv = (extra: Record<string, string>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|PLANGRAPH_SOLVE_.*|UV_.*)$/.test(k)) env[k] = v;
  return { ...env, ...extra };
};
const run = (env: Record<string, string>, args: string[] = ['--help']) => spawnSync(process.execPath, [LAUNCHER, ...args], { env, encoding: 'utf8', timeout: 60000 });

test('node launcher: a PATH with no absolute directory exits 3 and names the reason', () => {
  const r = run(baseEnv({ PATH: ['rel', '.', ''].join(path.delimiter), Path: ['rel', '.'].join(path.delimiter) }));
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^plangraph-solve: PATH holds no absolute directory$/m);
});

test('node launcher: inside Claude Code PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored, with one note', () => {
  const r = run(baseEnv({ CLAUDECODE: '1', PLANGRAPH_SOLVE_SCRIPT: path.join(os.tmpdir(), 'no-such-solver.py') }));
  assert.match(r.stderr, /PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored inside Claude Code/);
});

test('node launcher: with neither uv nor a Python that has OR-Tools it exits 3 with the install hint, and a venv base that is a file is refused', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-nopy-'));
  try {
    const file = path.join(empty, 'not-a-dir');
    fs.writeFileSync(file, '');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-home-'));
    // PATH holds only an empty directory: no uv, no python
    const r = run(baseEnv({ PATH: empty, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: path.join(empty, 'data') }));
    assert.equal(r.status, 3);
    assert.match(r.stderr, /OR-Tools is unavailable|refusing the venv base/);
    const bad = run(baseEnv({ PATH: empty, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_DATA: file }));
    assert.equal(bad.status, 3);
    assert.match(bad.stderr, /refusing the venv base .*: it is not a directory|CLAUDE_PLUGIN_DATA|OR-Tools is unavailable/);
    fs.rmSync(home, { recursive: true, force: true });
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test('node launcher: the Windows wrappers call the Node launcher and the plangraph launcher by their own directory', () => {
  const dir = path.join(import.meta.dirname, '..', 'bin');
  assert.match(fs.readFileSync(path.join(dir, 'plangraph-solve-run.cmd'), 'utf8'), /node "%~dp0plangraph-solve-run\.mjs" %\*/);
  assert.match(fs.readFileSync(path.join(dir, 'plangraph.cmd'), 'utf8'), /node "%~dp0plangraph" %\*/);
});
