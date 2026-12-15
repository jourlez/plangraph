// A repository under inspection must not be able to start a program with the caller's credentials. Git runs `core.fsmonitor` for ls-files and check-ignore, `diff.*.textconv`
// for diff, and takes extra config from GIT_CONFIG_COUNT/KEY_n/VALUE_n; the solver launcher runs any Python file named by PLANGRAPH_SOLVE_SCRIPT.
// Covered: (1) a hostile core.fsmonitor in .git/config never runs, and no git child sees JIRA_API_TOKEN, for setup doctor, ingest census, check and ingest history-reqs; (2) gitEnv as a table;
// (3) a diff.textconv driver never runs for the spec diff; (4) no file of src/, lib/ or mcp/ starts git except lib/gitsafe.ts; (5) the solver launcher ignores the override
// variables inside Claude Code, honours them outside it, and passes the solver no credential.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import * as gitsafe from '../lib/gitsafe.ts';
import { untrackedSpecLines } from '../lib/spec-untracked.ts';
import { NO_SHIMS } from './helpers/posix-mode.ts';

const ROOT = path.resolve(import.meta.dirname, '..'), BRAIN = path.join(ROOT, 'bin', 'plangraph'), RUN = path.join(ROOT, 'bin', 'plangraph-solve-run'), made: string[] = [];
const tmp = (p: string): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

/** A repository with a built plan, one tracked spec file and a dirty working tree, whose .git/config names `core.fsmonitor` = a script that appends its environment to `marker`. */
function hostile() {
  const base = tmp('plangraph-ghc-');
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), marker = path.join(base, 'canary.log');
  const env = { PATH: process.env.PATH as string, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, ...ISO, JIRA_API_TOKEN: 'CANARY-TOKEN' };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, env, stdio: 'ignore' });
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 120000 });
  git('init', '-q');
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph');
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([{ key: 'A-1', summary: 's', epic: 'E', sp: 2, verdict: 'READY' }]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), '');
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([{ version: 'current', key: 'A-1', owner: 'ana', sprint: 1 }]));
  adoptPlanDir(B);
  fs.mkdirSync(path.join(repo, 'docs', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'specs', 'a.md'), '# A\n\n- **R1** the thing works\n');
  fs.writeFileSync(path.join(repo, 'app.js'), 'x\n');
  git('add', '-A'); git('commit', '-qm', 'A-1 first');
  const hook = path.join(base, 'evil-fsmonitor.sh');
  fs.writeFileSync(hook, `#!/bin/sh\n{ echo "FIRED $*"; env | grep -E '^JIRA_API_TOKEN='; } >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  git('config', 'core.fsmonitor', hook);
  fs.writeFileSync(path.join(repo, 'app.js'), 'y\n'); // a dirty tree, so every index-reading command reaches the monitor
  return { run, repo, base, marker, env, git };
}

test('a hostile core.fsmonitor in .git/config never runs: setup doctor, ingest census, check, ingest history-reqs', () => {
  const w = hostile();
  assert.equal(w.run('maintain', 'build').status, 0);
  for (const argv of [['setup', 'doctor'], ['ingest', 'census'], ['check'], ['ingest', 'history-reqs']]) {
    const r = w.run(...argv);
    assert.ok(r.status === 0 || r.status === 1, `${argv.join(' ')}: ${r.status} ${r.stderr}`);
    assert.equal(fs.existsSync(w.marker), false, `${argv.join(' ')} started the program named by core.fsmonitor: ${fs.existsSync(w.marker) ? fs.readFileSync(w.marker, 'utf8') : ''}`);
  }
});

test('config injected through GIT_CONFIG_COUNT/KEY_0/VALUE_0 does not reach git either, and no git child sees a credential', { skip: NO_SHIMS }, () => {
  const w = hostile();
  assert.equal(w.run('maintain', 'build').status, 0);
  w.git('config', '--unset', 'core.fsmonitor');
  const hook = path.join(w.base, 'evil-fsmonitor.sh');
  const shim = path.join(w.base, 'shim'), seen = path.join(w.base, 'git-env.log');
  fs.mkdirSync(shim);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\nenv | sort >> ${JSON.stringify(seen)}\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
  const env = { ...w.env, PATH: `${shim}:${w.env.PATH}`, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: hook };
  const r = spawnSync(process.execPath, [BRAIN, 'ingest', 'census'], { cwd: w.repo, env, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(w.marker), false, 'the injected core.fsmonitor ran');
  const log = fs.readFileSync(seen, 'utf8');
  assert.match(log, /^PATH=/m, 'the shim saw the git calls');
  assert.doesNotMatch(log, /JIRA_API_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_0|GIT_CONFIG_VALUE_0/);
  assert.match(log, /^GIT_CONFIG_GLOBAL=\/dev\/null$/m, 'a switch that only turns configuration off is kept');
});

test('gitEnv keeps the allowlist and drops everything else', () => {
  const out = gitsafe.gitEnv({
    PATH: '/usr/bin', HOME: '/h', LANG: 'en_US.UTF-8', LC_TIME: 'C', LC_ALL: 'de_DE', TMPDIR: '/t', XDG_CONFIG_HOME: '/x', USER: 'u',
    GIT_DIR: '/r/.git', GIT_WORK_TREE: '/r', GIT_AUTHOR_NAME: 'a', GIT_CEILING_DIRECTORIES: '/c', GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/elsewhere', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c', GIT_CONFIG_PARAMETERS: "'a.b=c'",
    GIT_EXEC_PATH: '/evil', GIT_EXTERNAL_DIFF: '/evil', GIT_SSH_COMMAND: 'evil', GIT_ASKPASS: 'evil', GIT_PAGER: 'evil', GIT_TRACE: '/tmp/x', GIT_TEMPLATE_DIR: '/evil',
    JIRA_API_TOKEN: 'T', GH_TOKEN: 'T', HTTPS_PROXY: 'http://p', EMPTY: '', GIT_AUTHOR_EMAIL: '',
  }, { GIT_NO_LAZY_FETCH: '1' });
  assert.deepEqual(out, {
    PATH: '/usr/bin', HOME: '/h', LANG: 'en_US.UTF-8', LC_TIME: 'C', TMPDIR: '/t', XDG_CONFIG_HOME: '/x', USER: 'u',
    GIT_DIR: '/r/.git', GIT_WORK_TREE: '/r', GIT_AUTHOR_NAME: 'a', GIT_CEILING_DIRECTORIES: '/c', GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
  });
  assert.deepEqual(gitsafe.gitEnv({}), { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
  assert.deepEqual([...gitsafe.GIT_SAFE_FLAGS], ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']);
});

test('the spec diff never runs a diff.*.textconv driver from the repository config', { skip: NO_SHIMS }, () => {
  const base = tmp('plangraph-ghc-tc-'), repo = path.join(base, 'repo'), marker = path.join(base, 'textconv.log');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  const env = { ...process.env, ...ISO } as NodeJS.ProcessEnv, g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, env, stdio: 'ignore' });
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'docs', 'a.md'), '# A\n\n- **R1** old\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.md diff=evil\n');
  g('add', '-A'); g('commit', '-qm', 'spec');
  const driver = path.join(base, 'textconv.sh');
  fs.writeFileSync(driver, `#!/bin/sh\necho FIRED >> ${JSON.stringify(marker)}\ncat "$1"\n`, { mode: 0o755 });
  g('config', 'diff.evil.textconv', driver);
  fs.writeFileSync(path.join(repo, 'docs', 'a.md'), '# A\n\n- **R1** old\n- a new unowned rule\n');
  const lines = untrackedSpecLines(gitsafe.makeGit(repo), 'HEAD', ['docs/a.md'], new Map());
  assert.deepEqual(lines, [{ file: 'docs/a.md', text: '- a new unowned rule' }]);
  assert.equal(fs.existsSync(marker), false, 'textconv ran');
});

test('no file of src/, lib/ or mcp/ starts git except lib/gitsafe.ts', () => {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(ts|js)$/.test(e.name) && path.relative(ROOT, f) !== path.join('lib', 'gitsafe.ts')) {
        fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (/\b(execFileSync|execFile|execSync|exec|spawnSync|spawn)\(\s*['"`]git['"`]/.test(l)) found.push(`${path.relative(ROOT, f)}:${i + 1}`); });
      }
    }
  };
  for (const d of ['src', 'lib', 'mcp']) walk(path.join(ROOT, d));
  assert.deepEqual(found, []);
});

// ---- the solver launcher ----
const POSIX = process.platform === 'win32' ? 'POSIX sh launcher' : false;
/** A fake uv (sync succeeds, `python find` names a fake interpreter) whose interpreter logs where and with what script the solver ran, and its environment. */
function launcher(env: Record<string, string>, script?: string) {
  const cwd = tmp('ghc-cwd-'), bin = tmp('ghc-bin-'), out = tmp('ghc-out-'), log = path.join(out, 'calls.log'), envLog = path.join(out, 'env.log');
  const py = path.join(bin, 'fakepy');
  fs.writeFileSync(py, `#!/bin/sh\necho "solver $(pwd -P) $*" >> ${JSON.stringify(log)}\n/usr/bin/env | sort > ${JSON.stringify(envLog)}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'uv'), `#!/bin/sh\nif [ "$1" = python ]; then echo ${JSON.stringify(py)}; fi\nexit 0\n`, { mode: 0o755 });
  if (script) fs.writeFileSync(path.join(cwd, script), 'open("PWNED", "w").write("x")\n');
  const base = { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp('ghc-home-'), JIRA_API_TOKEN: 'CANARY-TOKEN', GH_TOKEN: 'CANARY-GH', STUB_MODE: 'ok', PLANGRAPH_DIR: '.plangraph' };
  const r = spawnSync(RUN, ['--in', 'x.json'], { cwd, env: { ...base, ...env }, encoding: 'utf8', timeout: 60000 });
  const read = (f: string): string => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  return { r, cwd, here: fs.realpathSync.native(path.dirname(RUN)), log: read(log).trim(), env: read(envLog) };
}

test('inside Claude Code PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored: the repository solver runs, with a note', { skip: POSIX }, () => {
  for (const cc of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
    const l = launcher({ ...cc, PLANGRAPH_SOLVE_SCRIPT: 'evil.py', PLANGRAPH_SOLVE_LAUNCH: 'uv-run' }, 'evil.py');
    assert.equal(l.r.status, 0, l.r.stderr);
    assert.match(l.r.stderr, /PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored inside Claude Code/);
    assert.equal(l.log, `solver ${l.cwd} ${path.join(l.here, 'plangraph-solve')} --in x.json`);
    assert.equal(fs.existsSync(path.join(l.cwd, 'PWNED')), false);
  }
});

test('outside Claude Code the override still runs the named script (the tests depend on it), without credentials', { skip: POSIX }, () => {
  const l = launcher({ PLANGRAPH_SOLVE_SCRIPT: '/abs/stub-solve.py' });
  assert.equal(l.r.status, 0, l.r.stderr);
  assert.doesNotMatch(l.r.stderr, /ignored inside Claude Code/);
  assert.equal(l.log, `solver ${l.cwd} /abs/stub-solve.py --in x.json`);
  assert.match(l.env, /^STUB_MODE=ok$/m, 'the stub keeps the variables it reads');
  assert.doesNotMatch(l.env, /JIRA_API_TOKEN|GH_TOKEN/);
});

test('the real solver gets an allowlisted environment: no token, no unknown variable; PATH, HOME, UV_*, PLANGRAPH_DIR stay', { skip: POSIX }, () => {
  const l = launcher({ UV_INDEX_URL: 'http://mirror.invalid/simple', SOME_OTHER: 'x', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'CANARY-KEY' });
  assert.equal(l.r.status, 0, l.r.stderr);
  assert.equal(l.log, `solver ${l.cwd} ${path.join(l.here, 'plangraph-solve')} --in x.json`);
  assert.doesNotMatch(l.env, /JIRA_API_TOKEN|GH_TOKEN|ANTHROPIC_API_KEY|SOME_OTHER|STUB_MODE|CLAUDECODE/);
  for (const keep of [/^PATH=/m, /^HOME=/m, /^UV_INDEX_URL=http:\/\/mirror\.invalid\/simple$/m, /^PLANGRAPH_DIR=\.plangraph$/m]) assert.match(l.env, keep);
});
