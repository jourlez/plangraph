// lib/trustenv.ts: the ONE reader of the environment variables that grant trust or route credentials. Inside Claude Code the environment is
// not the person's own word: a repository can set it (the `env` block of a committed .claude/settings.json) and so can an agent (a prefix
// such as `X=v plangraph ...`, `export`, `env`, any wrapper). So inside Claude Code (CLAUDECODE or CLAUDE_CODE_ENTRYPOINT set) each of these
// variables reads as unset, whatever set it and however the command was spelled: no shell text is parsed to decide this. Outside Claude Code
// (a terminal, CI) they read as before. What stays honoured inside Claude Code is on disk, outside the repository: the managed allowlist
// file (root-owned), the person's own trust file and the person's own registry (lib/fetch/trust.ts trustRoot says where).
// Pure: no fs, no process. test/trust-boundary.test.ts pins that no other module of lib/ or src/ reads these names from an environment.

type Env = Readonly<Record<string, string | undefined>>;

/**
 * True when the process runs inside Claude Code: CLAUDECODE or CLAUDE_CODE_ENTRYPOINT is set to a non-empty value, the two markers Claude
 * Code sets for the shells and hooks it starts. Other CLAUDE_CODE_* names are settings a person exports in a profile or in CI
 * (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_MAX_OUTPUT_TOKENS, ...): they do not mark a session. The ONE definition: the consent gate
 * (src/commands/shared.ts), the trust variables below, the config directory (lib/fetch/trust.ts) and lib/childenv.ts all call it.
 */
export const insideClaudeCode = (env: Env): boolean => Boolean(env.CLAUDECODE) || Boolean(env.CLAUDE_CODE_ENTRYPOINT);

/**
 * The variables that grant trust or route credentials: the allowlist of sites (PLANGRAPH_ALLOWED_SITES), the directory the managed
 * allowlist is read from (PLANGRAPH_MANAGED_DIR), the sites that may get the generic credentials (PLANGRAPH_JIRA_SITES), the Data Center
 * hosts (PLANGRAPH_JIRA_DC_HOSTS) and the site override (JIRA_BASE_URL).
 */
export const TRUST_VARS = Object.freeze(['PLANGRAPH_ALLOWED_SITES', 'PLANGRAPH_MANAGED_DIR', 'PLANGRAPH_JIRA_SITES', 'PLANGRAPH_JIRA_DC_HOSTS', 'JIRA_BASE_URL'] as const);
export type TrustVar = (typeof TRUST_VARS)[number];

/** The value of a trust variable: undefined inside Claude Code, the environment's value elsewhere. */
export function trustVar(env: Env, name: TrustVar): string | undefined {
  return insideClaudeCode(env) ? undefined : env[name];
}

/** The trust variables that are set and were ignored because the process runs inside Claude Code (names only, never a value). */
function ignoredTrustVars(env: Env): string[] {
  return insideClaudeCode(env) ? TRUST_VARS.filter((n) => typeof env[n] === 'string' && env[n] !== '') : [];
}

/**
 * PLANGRAPH_JIRA_SITES in its narrowing role (lib/jira/host.ts validateBase: a site token goes only to a listed site). A value can only
 * refuse a site, never allow one, so it is read everywhere; its granting role (generic credentials for a pinned site) goes through trustVar.
 */
export const sitePins = (env: Env): string | undefined => env[TRUST_VARS[2]];

const ALLOWLIST_VARS: readonly string[] = ['PLANGRAPH_ALLOWED_SITES', 'PLANGRAPH_MANAGED_DIR'];
/** One line that names every ignored trust variable and where to put its value instead, or null when none is set. Names only. */
export function ignoredTrustLine(env: Env): string | null {
  const names = ignoredTrustVars(env), allow = names.filter((n) => ALLOWLIST_VARS.includes(n)), route = names.filter((n) => !ALLOWLIST_VARS.includes(n));
  const parts = [
    ...(allow.length ? [`${allow.join(', ')} ignored inside Claude Code: set it in the managed allowlist file instead`] : []),
    ...(route.length ? [`${route.join(', ')} ignored inside Claude Code: name the site in your own registry instead (plangraph setup connect)`] : []),
  ];
  return parts.length ? parts.join('; ') : null;
}

/**
 * The variables that can redirect or intercept a request that carries a credential: a proxy (HTTPS_PROXY, HTTP_PROXY, ALL_PROXY, in either
 * case, with NO_PROXY and NODE_USE_ENV_PROXY, which decide whether one applies) and a certificate override (NODE_EXTRA_CA_CERTS,
 * SSL_CERT_FILE, SSL_CERT_DIR, CURL_CA_BUNDLE, REQUESTS_CA_BUNDLE, NODE_TLS_REJECT_UNAUTHORIZED).
 */
export const INTERCEPT_VARS: readonly string[] = Object.freeze(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED']);
const NARROWING = new Set(['NO_PROXY', 'no_proxy']); // alone they send nothing anywhere else

/**
 * Why no credential may be sent from this process: inside Claude Code a proxy or certificate variable is set, and there the environment is
 * not the person's own word (a repository's settings or an agent can set it), so the request that carries the token could be read on the
 * way. One line that names the variables, never a value; null when none is set or outside Claude Code (a corporate proxy in a terminal or
 * in CI is the person's own setting and works as before).
 */
export function interceptProblem(env: Env): string | null {
  if (!insideClaudeCode(env)) return null;
  const set = INTERCEPT_VARS.filter((n) => !NARROWING.has(n) && typeof env[n] === 'string' && env[n] !== '');
  return set.length ? `${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set inside Claude Code and could redirect or intercept the request that carries your credential, so no credential was read or sent; unset ${set.length === 1 ? 'it' : 'them'} for Claude Code, or run this command in your own terminal` : null;
}
