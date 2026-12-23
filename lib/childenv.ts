// lib/childenv.ts: the environment of a child process that carries a credential (`gh`, `op`, `az`, `security`, `secret-tool`, `powershell.exe`). Such a child never
// inherits the ambient environment: this module builds it from an allowlist, in one place, so a variable that redirects the request or the
// helper (GH_HOST, GH_ENTERPRISE_TOKEN, GH_REPO, a loader or interpreter variable, anything not listed) cannot reach it. What a child gets:
// the base names every program needs, then the names its own sign-in needs. Proxy and certificate variables (lib/trustenv.ts
// INTERCEPT_VARS) pass only outside Claude Code, where a corporate proxy is the person's own setting; inside Claude Code they are never
// passed (and the caller refuses first: interceptProblem). Inside Claude Code the variables that move a helper's config directory are not
// passed either, for the reason lib/fetch/trust.ts configRoot gives. Pure: no fs, no process.
// test/child-env.test.ts pins that every spawn of such a child in lib/ and src/ takes its environment from here.
import { INTERCEPT_VARS, insideClaudeCode } from './trustenv.ts';

type Env = Readonly<Record<string, string | undefined>>;
type Helper = 'gh' | 'op' | 'az' | 'security' | 'secret-tool' | 'powershell.exe';

const BASE = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR'];
const BASE_PREFIX = ['LC_'];
// Windows: environment names are case-insensitive (`Path`, `SystemRoot`) and a program cannot start without its system and profile directories.
const WIN_BASE = ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERNAME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH'];
// The session bus and runtime directory: where a Linux keyring (and the 1Password app socket) is reached.
const SESSION = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
// `moves`: names that choose the helper's config directory, passed only outside Claude Code.
const OWN: Readonly<Record<Helper, { names: string[]; prefixes: string[]; moves: string[] }>> = Object.freeze({
  gh: { names: ['GH_TOKEN', 'GITHUB_TOKEN', ...SESSION], prefixes: [], moves: ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME'] },
  op: { names: ['OP_SERVICE_ACCOUNT_TOKEN', ...SESSION], prefixes: ['OP_SESSION_', 'OP_CONNECT_'], moves: [] },
  az: { names: [], prefixes: [], moves: ['AZURE_CONFIG_DIR'] }, // the Azure CLI signs in from its own cache (lib/fetch/az.ts); it needs HOME/USERPROFILE (base) and, outside Claude Code, the directory the person moved it to
  security: { names: [], prefixes: [], moves: [] },
  'secret-tool': { names: [...SESSION], prefixes: [], moves: [] },
  'powershell.exe': { names: [], prefixes: [], moves: [] }, // Windows Credential Manager reader (lib/jira/credentials.ts)
});

/** The environment for `helper`, built from `env` by allowlist (a new object; empty and unset values are left out). An unknown helper gets the base names only. */
export function childEnv(helper: string, env: Env, platform: string = process.platform): Record<string, string> {
  const own = Object.hasOwn(OWN, helper) ? OWN[helper as Helper] : { names: [], prefixes: [], moves: [] }, inside = insideClaudeCode(env);
  const win = platform === 'win32', fold = (k: string): string => (win ? k.toUpperCase() : k);
  const names = new Set([...BASE, ...(win ? WIN_BASE : []), ...own.names, ...(inside ? [] : [...own.moves, ...INTERCEPT_VARS])].map(fold)), prefixes = [...BASE_PREFIX, ...own.prefixes].map(fold);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && v !== '' && (names.has(fold(k)) || prefixes.some((p) => fold(k).startsWith(p)))) out[k] = v;
  // Windows PowerShell without a module path searches every module folder of the machine, about 20 seconds a call. It gets the system's own folder,
  // never the inherited value: that would let a variable decide which modules it loads.
  const root = Object.entries(out).find(([k]) => k.toUpperCase() === 'SYSTEMROOT')?.[1];
  if (win && helper === 'powershell.exe' && root !== undefined) out.PSModulePath = `${root}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  return out;
}
