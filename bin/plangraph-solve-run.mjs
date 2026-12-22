// Windows launcher for plangraph-solve (bin/plangraph-solve-run.cmd runs it; bin/plangraph-solve-run, a POSIX sh script, is the launcher everywhere else).
// Same job and same order as the sh launcher: find or build a Python 3.10-3.14 that has OR-Tools, then run the solver with the given flags.
// Order: uv (locked script environment), else a cached venv under <base>\venv, else a python that already has ortools.
// Differences that Windows forces (there is no exec and no Unix owner or mode bits): this process stays the parent and forwards the signals it can
// receive; the solver always runs with PLANGRAPH_SOLVE_WATCH_PARENT=1 and exits without writing once this process is gone; the venv base is checked
// to be a real directory (not a link) under the user's own profile, since NTFS ACLs, not mode bits, decide who can write it.
// Kept from the sh launcher: relative PATH entries are dropped, PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored inside Claude Code,
// the solver gets an allowlisted environment, every python call of the fallback passes -I, uv runs from this bin directory with --no-config
// for the `uv run` fallbacks, and the launcher never installs a Python. Exit 3 when no solver can be provided.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const PIN = 'ortools==9.15.6755';
const HERE = import.meta.dirname;
const fail = (msg) => { process.stderr.write(`plangraph-solve: ${msg}\n`); process.exit(3); };
const WIN = process.platform === 'win32';
const same = (a, b) => (WIN ? a.toUpperCase() === b.toUpperCase() : a === b);

// PATH: only absolute entries (a relative one resolves in the caller's directory, where a repository could commit a uv.exe or python.exe).
const pathKey = Object.keys(process.env).find((k) => same(k, 'PATH')) ?? 'PATH';
const abs = (process.env[pathKey] ?? '').split(path.delimiter).filter((d) => d !== '' && path.isAbsolute(d));
if (abs.length === 0) fail('PATH holds no absolute directory');
const PATH = abs.join(path.delimiter);

const insideClaude = Boolean(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
let override = process.env.PLANGRAPH_SOLVE_SCRIPT ?? '', launch = process.env.PLANGRAPH_SOLVE_LAUNCH ?? '';
if (insideClaude) {
  if (override || launch) process.stderr.write('plangraph-solve: PLANGRAPH_SOLVE_SCRIPT and PLANGRAPH_SOLVE_LAUNCH are ignored inside Claude Code\n');
  override = ''; launch = '';
}
const SCRIPT = override || path.join(HERE, 'plangraph-solve');
const args = process.argv.slice(2);

// The solver's environment: an allowlist (a token in the caller's environment never reaches Python). With an override script (tests only, never inside
// Claude Code) the rest of the environment is kept and only credential-looking names are dropped.
const KEEP = /^(PATH|HOME|USER|USERNAME|LOGNAME|LANG|LANGUAGE|TERM|TMPDIR|TEMP|TMP|TZ|XDG_CACHE_HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|PLANGRAPH_DIR|PLANGRAPH_SOLVE_WATCH_PARENT|HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|LC_.*|UV_.*|PIP_.*|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|HOMEDRIVE|HOMEPATH|OS|NUMBER_OF_PROCESSORS|PROCESSOR_.*)$/i;
const SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|PRIVATE_KEY)|^(JIRA_|ATLASSIAN_|GH_|GITHUB_|OP_|AWS_|ANTHROPIC_|OPENAI_)/i;
let uvCache = '';
const solverEnv = (extra = {}) => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /[=\0]/.test(k)) continue;
    if (override ? !SECRET.test(k) : KEEP.test(k)) env[k] = v;
  }
  for (const k of Object.keys(env)) if (same(k, 'PATH')) delete env[k];
  env.PATH = PATH;
  if (uvCache) env.UV_CACHE_DIR = uvCache;
  for (const k of ['PLANGRAPH_SOLVE_SCRIPT', 'PLANGRAPH_SOLVE_LAUNCH']) if (!override || insideClaude) delete env[k];
  return { ...env, ...extra };
};
// Tool calls (uv, python -I -c): they get the same allowlisted environment.
const probe = (cmd, a, opts = {}) => spawnSync(cmd, a, { env: solverEnv(), encoding: 'utf8', windowsHide: true, shell: false, ...opts });
const which = (name) => {
  for (const d of abs) for (const ext of WIN ? ['.exe', '.cmd', '.bat', ''] : ['']) {
    const f = path.join(d, name + ext);
    try { if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  return '';
};

// exec stand-in: run the solver as a child with inherited stdio, forward signals, mirror its exit status. The solver watches this process.
const run = (cmd, a, extra = {}) => {
  const child = spawn(cmd, a, { env: solverEnv({ PLANGRAPH_SOLVE_WATCH_PARENT: '1', ...extra }), stdio: 'inherit', windowsHide: true, shell: false });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig === 'SIGBREAK' ? 'SIGTERM' : sig); } catch { /* gone */ } });
  child.on('error', (e) => fail(`could not start ${cmd}: ${String(e.message).slice(0, 200)}`));
  child.on('exit', (code, signal) => { if (signal) process.exit(128 + (os.constants.signals[signal] ?? 15)); process.exit(code ?? 1); });
};

// A directory the venv may live in: a real directory (no link, no junction), absolute, under the user's own profile on Windows.
const untrusted = (d) => {
  if (!path.isAbsolute(d)) return 'it is not an absolute path';
  let st;
  try { st = fs.lstatSync(d); } catch { return 'it is not a directory'; }
  if (st.isSymbolicLink()) return 'it is a link';
  if (!st.isDirectory()) return 'it is not a directory';
  // The directory itself must not be a link or junction (a parent may be: /tmp is /private/tmp on macOS, a profile may sit on another drive).
  try { if (fs.realpathSync.native(d).toUpperCase() !== path.join(fs.realpathSync.native(path.dirname(d)), path.basename(d)).toUpperCase()) return 'it resolves through a link or junction'; } catch { return 'it cannot be resolved'; }
  if (!WIN && typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0)) return 'it is not owned by the current user or is group or world writable';
  return '';
};

const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
const firstLine = (r) => (r?.status === 0 ? String(r.stdout ?? '').trim().split(/\r?\n/)[0] : '');
const usable = (py) => Boolean(py) && path.isAbsolute(py) && fs.existsSync(py);

// A sandbox (Claude Code's) can deny writes to uv's default cache, and uv then fails before it can sync or find an interpreter. When the caller set no
// UV_CACHE_DIR and the default cache cannot be written, use a private directory under the temp directory (a real directory, checked like the venv base).
function uvCacheFallback() {
  if (process.env.UV_CACHE_DIR) return;
  const xdg = process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME) ? process.env.XDG_CACHE_HOME : '';
  const dflt = WIN ? path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'uv', 'cache') : path.join(xdg || path.join(home, '.cache'), 'uv');
  try { fs.mkdirSync(dflt, { recursive: true, mode: 0o700 }); const probeFile = path.join(dflt, '.plangraph-probe'); fs.writeFileSync(probeFile, ''); fs.rmSync(probeFile); return; } catch { /* use the private one */ }
  const who = typeof process.getuid === 'function' ? String(process.getuid()) : os.userInfo().username;
  const alt = path.join(os.tmpdir(), `plangraph-uv-${who}`);
  if (!path.isAbsolute(alt)) return;
  try { fs.lstatSync(alt); } catch { try { fs.mkdirSync(alt, { mode: 0o700 }); } catch { return; } }
  if (!untrusted(alt)) uvCache = alt;
}

// run() starts the solver and never returns control: each branch below ends in `return run(...)` or an exit.
function main() {
  const uv = which('uv');
  if (uv) {
    uvCacheFallback();
    // The preparation calls run from this bin directory: the caller's repository cannot point uv at another index through a uv.toml there.
    const locked = path.join(HERE, 'plangraph-solve');
    if (launch !== 'uv-run' && probe(uv, ['sync', '--quiet', '--locked', '--script', locked], { cwd: HERE }).status === 0) {
      const py = firstLine(probe(uv, ['python', 'find', '--script', locked], { cwd: HERE }));
      if (usable(py)) return run(py, [SCRIPT, ...args]);
    }
    const pyi = firstLine(probe(uv, ['python', 'find', process.env.UV_PYTHON || '>=3.10,<3.15'], { cwd: HERE }));
    if (!usable(pyi)) fail('no Python 3.10-3.14 found by uv; run: uv python install 3.14 (a prerelease such as 3.14.0rc1 does not count: update uv first, or install 3.13)');
    const xdg = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : '';
    const cfg = xdg ? path.join(xdg, 'uv', 'uv.toml') : path.join(WIN ? (process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming')) : path.join(home, '.config'), 'uv', 'uv.toml');
    const cfgArgs = !process.env.UV_CONFIG_FILE && fs.existsSync(cfg) ? ['--config-file', cfg] : [];
    if (!override) return run(uv, ['run', '--no-config', ...cfgArgs, '--quiet', '--python', pyi, '--locked', '--script', SCRIPT, ...args]);
    return run(uv, ['run', '--no-config', ...cfgArgs, '--quiet', '--no-project', '--python', pyi, '--with', PIN, 'python', SCRIPT, ...args]);
  }
  // No uv: a cached venv under the plugin data directory (when absolute) or <home>/.cache/plangraph.
  const fallback = path.join(home, '.cache', 'plangraph');
  let base = process.env.CLAUDE_PLUGIN_DATA && path.isAbsolute(process.env.CLAUDE_PLUGIN_DATA) ? process.env.CLAUDE_PLUGIN_DATA : fallback;
  if (base !== fallback && !WIN && fs.existsSync(base) && untrusted(base)) {
    process.stderr.write(`plangraph-solve: CLAUDE_PLUGIN_DATA (${base}) is not trusted; the venv goes under ${fallback} instead\n`);
    base = fallback;
  }
  try { fs.lstatSync(base); } catch { try { fs.mkdirSync(base, { recursive: true, mode: 0o700 }); } catch { /* checked below */ } }
  const why = untrusted(base);
  if (why) fail(`refusing the venv base ${base}: ${why}`);
  const venv = path.join(base, 'venv');
  const vpy = path.join(venv, WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python');
  const hasOrtools = (py) => probe(py, ['-I', '-c', 'import ortools']).status === 0;
  let lstat = null;
  try { lstat = fs.lstatSync(venv); } catch { /* absent */ }
  if (lstat && untrusted(venv)) {
    try { fs.rmSync(venv, { recursive: true, force: true }); } catch { /* checked next */ }
    try { fs.lstatSync(venv); fail(`refusing the venv ${venv}: ${untrusted(venv)}, and it could not be removed`); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  }
  if (!fs.existsSync(vpy) || !hasOrtools(vpy)) {
    for (const v of ['3.14', '3.13', '3.12', '3.11', '3.10']) {
      // `py -3.x` is the Windows launcher; python3.x is the POSIX name.
      const cands = WIN ? [['py', [`-${v}`]], [`python${v}`, []]] : [[`python${v}`, []]];
      let built = false;
      for (const [name, pre] of cands) {
        const exe = which(name);
        if (!exe) continue;
        fs.rmSync(venv, { recursive: true, force: true });
        if (probe(exe, [...pre, '-I', '-m', 'venv', venv]).status === 0
          && probe(vpy, ['-I', '-m', 'pip', 'install', '--quiet', '--require-hashes', '-r', path.join(HERE, '..', 'solver', 'solver-requirements.txt')]).status === 0) { built = true; break; }
        fs.rmSync(venv, { recursive: true, force: true });
      }
      if (built) break;
    }
  }
  if (fs.existsSync(vpy) && hasOrtools(vpy)) return run(vpy, ['-I', SCRIPT, ...args]);
  const sys = which(WIN ? 'python' : 'python3');
  if (sys && hasOrtools(sys)) return run(sys, ['-I', SCRIPT, ...args]);
  process.stderr.write(`plangraph-solve: OR-Tools is unavailable (no uv, and no Python 3.10-3.14 able to build a venv with ${PIN}).\n`
    + 'Install uv (https://docs.astral.sh/uv/) or Python 3.10-3.14, then re-run.\nOR-Tools has no wheel for Python 3.15 yet; 3.10-3.14 work.\n');
  return process.exit(3);
}
main();
