// This file stays plain JavaScript (like src/entry.js) so a Node too old to strip types can still read it and print the floor
// message; test/floor.test.ts fails if a type annotation ever appears here.
// The Node floor, in one place. src/entry.js imports this BEFORE anything else, so it must parse on any old Node: plain
// syntax only (no `using`, no newer operators). The floor is 26.0 (Node 26 is the Active LTS line); the CLI uses node:sqlite, type stripping and import.meta.main, which print no runtime
// warning there.
// package.json engines, README, CHANGELOG, docs/CONTRACT.md, `plangraph setup doctor` and the entry-point guard all say this value
// (test/floor.test.ts ties them together).
export const NODE_FLOOR = '26.0';
const [FLOOR_MAJOR, FLOOR_MINOR] = /** @type {[number, number]} */ (NODE_FLOOR.split('.').map(Number));

/** true when `version` (like "26.13.1" or "v26.13.1") is at or above the floor; anything unparsable is false. */
/** @param {unknown} version */
export function nodeSupported(version) {
  const m = /^v?(\d{1,4})\.(\d{1,4})/.exec(String(version));
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2]);
  return major > FLOOR_MAJOR || (major === FLOOR_MAJOR && minor >= FLOOR_MINOR);
}

/** The one message for a too-old Node (stderr of the entry points, PlangraphError ENV in src/db.ts). The version is capped. */
export const floorMessage = (/** @type {unknown} */ version) => `plangraph needs Node >= ${NODE_FLOOR} (found ${String(version).slice(0, 20)}); it uses node:sqlite and current ES features`;

/** The one try line printed after floorMessage by src/entry.js (plain text: no command can run on a too-old Node). */
export const floorTry = `try: install Node ${NODE_FLOOR} or newer`;

/** The one stdout line the SessionStart hook prints below the floor (the hook stays exit 0 and writes nothing). The version is capped. */
export const floorHookLine = (/** @type {unknown} */ version) => `plangraph: needs Node >= ${NODE_FLOOR}, found ${String(version).slice(0, 20)}; install Node 26`;

/** The PreToolUse consent hook below the floor fails closed: one deny answer on stdout (exit 0), since a hook that only errors lets the tool call run. */
export const floorConsentLine = (/** @type {unknown} */ version) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `${floorHookLine(version)}; plangraph cannot check this tool call for a trust or credentials change, so it was denied` } });

/** Hook fast path (kept in this plain-JS file so entry.js stays thin). True when no graph directory can exist for this run: no --dir, PLANGRAPH_DIR, GIT_DIR or .plangraphrc, and no .plangraph in the repository root (the nearest ancestor with .git, else the cwd). Errs towards false. */
export async function noPlanDir() {
  try {
    const fs = await import('node:fs'), { join, dirname, resolve } = await import('node:path');
    const { env, argv } = process;
    if (env.PLANGRAPH_DIR || env.GIT_DIR || env.GIT_WORK_TREE || argv.some((a) => a === '--dir' || a.startsWith('--dir='))) return false;
    let root = resolve(process.cwd());
    for (let d = root; ; d = dirname(d)) { // a workspace marker (src/context.ts findRoot): a plan can exist
      if (fs.existsSync(join(d, '.plangraph', 'format.json')) || fs.existsSync(join(d, '.plangraphrc')) || (fs.existsSync(join(d, 'format.json')) && d.endsWith('.plangraph'))) return false;
      if (dirname(d) === d) break;
    }
    for (let d = root; ; d = dirname(d)) {
      if (fs.existsSync(join(d, '.git'))) { root = d; break; }
      if (dirname(d) === d) break;
    }
    return !fs.existsSync(join(root, '.plangraph')) && !fs.existsSync(join(root, '.plangraphrc'));
  } catch { return false; }
}

/** True when a kill switch is set: plugin option activation=off, env PLANGRAPH_AUTO=off, the user file <config>/plangraph/auto holding off, or CI set. Same rule as lib/bootstrap/policy.ts (test/floor.test.ts keeps them equal); this copy exists so a hook can exit before the CLI loads. */
export function killedEarly(/** @type {Record<string, string | undefined>} */ env, /** @type {(name: string) => string | null} */ readUserFile) {
  const low = (/** @type {unknown} */ v) => String(v ?? '').trim().toLowerCase();
  if (low(env.CLAUDE_PLUGIN_OPTION_ACTIVATION) === 'off' || low(env.PLANGRAPH_AUTO) === 'off') return true;
  let f = null;
  try { f = readUserFile('auto'); } catch { f = null; }
  return (f !== null && low(String(f).slice(0, 64)) === 'off') || String(env.CI ?? '') !== '';
}

/** The hooks pass unless the user turned them off: `maintain card --if-present` unless the option card (CLAUDE_PLUGIN_OPTION_CARD or PLANGRAPH_CARD) is `off`, `maintain hook` and `maintain bootstrap` always, and every one of them stops on a kill switch. What is printed is decided later by lib/bootstrap/policy.ts (mayInject). Any other command: true. */
export function hookOptedIn(/** @type {string[]} */ argv, /** @type {Record<string, string | undefined>} */ env, /** @type {(name: string) => string | null} */ readUserFile = defaultUserFile(env)) {
  const hook = argv[2] === 'maintain' && ((argv[3] === 'card' && argv.includes('--if-present')) || argv[3] === 'hook' || argv[3] === 'bootstrap' || (argv[3] === 'refresh' && (argv.includes('--if-changed') || argv.includes('--max-age'))));
  if (!hook) return true;
  if (killedEarly(env, readUserFile)) return false;
  if (argv[3] === 'card') return ![env.CLAUDE_PLUGIN_OPTION_CARD, env.PLANGRAPH_CARD].some((v) => String(v ?? '').trim().toLowerCase() === 'off');
  return true;
}

/** The reader of the user-level switch file (64 bytes, a regular file, no symlink). */
function defaultUserFile(/** @type {Record<string, string | undefined>} */ env) {
  return (/** @type {string} */ name) => {
    const fs = process.getBuiltinModule('node:fs'), path = process.getBuiltinModule('node:path'), os = process.getBuiltinModule('node:os');
    const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(env.HOME || os.homedir(), '.config');
    const f = path.join(base, 'plangraph', name), st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    const fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { const b = Buffer.alloc(64); return b.toString('utf8', 0, fs.readSync(fd, b, 0, 64, 0)); } finally { fs.closeSync(fd); }
  };
}
