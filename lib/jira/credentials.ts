// lib/jira/credentials.ts: credential resolution (environment, 1Password, OS keychain) and the binding of credentials to one host.
// execWith and finishCreds stay module-private. A helper (op, security, secret-tool) never inherits the ambient environment: lib/childenv.ts builds it.
import { execFile } from 'node:child_process';
import { JiraError } from './error.ts';
import { registerSecret } from './redact.ts';
import { childEnv } from '../childenv.ts';
import type { CredentialOptions, Exec, JiraCredentials, SiteEntry } from './types.ts';

// ---------------------------------------------------------------- credentials
/** The real helper runner for `env`: the child gets the allowlisted environment of its helper, never `env` itself. */
const execWith = (env: Record<string, string | undefined>): Exec => (file, args) => {
  return new Promise<string>((resolve, reject) => execFile(file, args, { env: childEnv(file, env), timeout: 30000, maxBuffer: 65536, windowsHide: true }, (e, out) => (e ? reject(new Error('helper failed')) : resolve(String(out)))));
};
// Windows has two credential stores and Windows PowerShell 5.1 (it ships with Windows) reads both: the PasswordVault ("Web Credentials"), and the
// generic "Windows Credentials" that cmdkey and the Credential Manager app create, which the vault cannot see and only CredRead (advapi32) returns. A
// generic credential whose user name is an email answers `email:token`. The service name is placed inside a single-quoted PowerShell string, so only
// names that cannot end that string are accepted (a host name or `plangraph-jira:host`); anything else gets no helper, and the lookup falls through
// to the next source. The script holds no double quote (the C# literal is joined from [char]34), so no argument quoting can change it.
const VAULT_NAME = /^[A-Za-z0-9._:@-]{1,200}$/;
const CRED_READ = [
  'using System; using System.Runtime.InteropServices;',
  'public static class PgCred {',
  '[StructLayout(LayoutKind.Sequential)] struct C { public int Flags; public int Type; public IntPtr Target; public IntPtr Comment; public long Written; public int Size; public IntPtr Blob; public int Persist; public int Count; public IntPtr Attributes; public IntPtr Alias; public IntPtr User; }',
  '[DllImport(Qadvapi32.dllQ, CharSet = CharSet.Unicode)] static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);',
  '[DllImport(Qadvapi32.dllQ)] static extern void CredFree(IntPtr cred);',
  'public static string Read(string target) { IntPtr p; if (!CredReadW(target, 1, 0, out p)) return String.Empty;',
  'try { C c = (C)Marshal.PtrToStructure(p, typeof(C));',
  'string pass = c.Size > 0 ? Marshal.PtrToStringUni(c.Blob, c.Size / 2) : String.Empty;',
  'string user = c.User == IntPtr.Zero ? String.Empty : Marshal.PtrToStringUni(c.User);',
  'return pass.Length > 0 && user.IndexOf((char)64) > 0 && pass.IndexOf((char)58) < 0 ? user + (char)58 + pass : pass; } finally { CredFree(p); } } }',
].join(' ');
function winVaultHelper(service: string | undefined): [string, string[]] | null {
  if (typeof service !== 'string' || !VAULT_NAME.test(service)) return null;
  // plain .NET only, no cmdlet: the first cmdlet makes PowerShell search every module folder, which took 20 seconds and more per call
  const script = [
    `$PSModuleAutoLoadingPreference = 'None'`,
    `try { [void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]; $c = [Windows.Security.Credentials.PasswordVault]::new().FindAllByResource('${service}')[0]; $c.RetrievePassword(); $s = $c.Password } catch { $s = '' }`,
    `if (-not $s) { $o = [System.CodeDom.Compiler.CompilerParameters]::new(); $o.GenerateInMemory = $true; $r = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromSource($o, [string[]]@(('${CRED_READ}').Replace('Q', [string][char]34))); $s = $r.CompiledAssembly.GetType('PgCred').GetMethod('Read').Invoke($null, @('${service}')) }`,
    '[Console]::Out.Write($s)',
  ].join('; ');
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]];
}
const EMAIL_RE = /^[^\s:@]+@[^\s:@]+$/, TOKEN_RE = /^[\x21-\x7e]{8,}$/;
function finishCreds(email: string, token: string, source: string): JiraCredentials {
  if (email && !EMAIL_RE.test(email)) throw new JiraError('bad_credentials', 'JIRA_EMAIL is not an email address');
  if (!TOKEN_RE.test(token || '')) throw new JiraError('bad_credentials', `token from ${source} is malformed (8+ printable characters, no spaces)`);
  registerSecret({ raw: token }, email ? Buffer.from(`${email}:${token}`).toString('base64') : '');
  const c = { email: email || '', source };
  Object.defineProperty(c, 'token', { value: token, enumerable: false }); // keeps the token out of JSON.stringify / inspect
  return c as JiraCredentials; // token was defined on the line above (non-enumerable, so TypeScript cannot see it)
}
export async function getCredentials({ env = {}, exec = execWith(env), platform = process.platform, names = {} }: CredentialOptions = {}): Promise<JiraCredentials> {
  const N = { emailVar: 'JIRA_EMAIL', tokenVar: 'JIRA_API_TOKEN', opVar: 'JIRA_OP_REF', opRef: undefined as string | undefined, service: 'plangraph-jira', ...names };
  const envEmail = String(env[N.emailVar] || '').trim(), envTok = String(env[N.tokenVar] || '').trim();
  let tokenOnly: JiraCredentials | null = null;
  const take = (secret: string, source: string): JiraCredentials | null => { // secret is "token" or "email:token"
    const s = secret.trim();
    if (!s || /[\r\n]/.test(s)) throw new JiraError('bad_credentials', `${source} returned an empty or multi-line secret`);
    const i = s.indexOf(':'); const email = i > 0 ? s.slice(0, i) : envEmail, token = i > 0 ? s.slice(i + 1) : s;
    return email ? finishCreds(email, token, source) : (tokenOnly ||= finishCreds('', token, source), null);
  };
  if (envTok) { const c = envEmail ? finishCreds(envEmail, envTok, 'env') : (tokenOnly = finishCreds('', envTok, 'env'), null); if (c) return c; }
  const opRef = N.opRef ?? env[N.opVar];
  if (opRef) {
    const ref = String(opRef);
    if (!/^op:\/\/[^\s]+$/.test(ref)) throw new JiraError('bad_credentials', `${N.opRef ? 'op_ref' : N.opVar} must look like op://vault/item/field`);
    let out: string; try { out = await exec('op', ['read', ref]); } catch { throw new JiraError('no_credentials', `op read failed for ${N.opRef ? 'op_ref' : N.opVar} (is the 1Password CLI signed in?)`); }
    const c = take(String(out), 'op'); if (c) return c;
  }
  const helper: [string, string[]] | null = platform === 'darwin' ? ['security', ['find-generic-password', '-s', N.service, '-w']] : platform === 'linux' ? ['secret-tool', ['lookup', 'service', N.service]] : platform === 'win32' ? winVaultHelper(N.service) : null;
  if (helper) { let out: string | null = null; try { out = await exec(helper[0], helper[1]); } catch { /* item not found: fall through */ } if (out != null && String(out).trim()) { const c = take(String(out), 'keychain'); if (c) return c; } } // no output is no entry, not a bad one
  if (tokenOnly) return tokenOnly;
  throw new JiraError('no_credentials', 'no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN, or JIRA_OP_REF, or store the token in the OS keychain (see docs/JIRA.md)');
}

// ---------------------------------------------------------------- tenants (several companies, several Jira sites)
// One credential set is not enough when the user works for several companies: a token for company B must never be sent to company A's
// site. Credentials are therefore BOUND to a host. Order for host H (first hit wins; a host that has a registry entry never falls back):
//   1. user-level registry entry for H (~/.config/plangraph/jira-sites.json, never committed): names of env vars, an op:// ref or a keychain service
//   2. convention: env JIRA_EMAIL__TAG + JIRA_API_TOKEN__TAG (or JIRA_OP_REF__TAG) and keychain service `plangraph-jira:H`, TAG = H without .atlassian.net, upper-case
//   3. the generic JIRA_* set, only when `allowGeneric` (src/jira-tenant.ts resolveTenant: scoped mode, the single PLANGRAPH_JIRA_DC_HOSTS host, a
//      site pinned in PLANGRAPH_JIRA_SITES, or the tenant named in the user's own approved alias)
export const siteTag = (host: string): string => String(host).replace(/\.atlassian\.net$/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
/** Credentials for one host. `source` of the result says where they came from (never the secret). */
export async function getCredentialsFor(host: string, { env = {}, exec = execWith(env), platform = process.platform, registry = {}, allowGeneric = false }: { env?: Record<string, string | undefined>; exec?: Exec; platform?: string; registry?: Record<string, SiteEntry>; allowGeneric?: boolean } = {}): Promise<JiraCredentials> {
  const h = String(host).toLowerCase(), e = Object.hasOwn(registry, h) ? registry[h] : null;
  const labelled = (c: JiraCredentials, how: string): JiraCredentials => { c.source = `${how}:${c.source}`; return c; };
  if (e) {
    try { return labelled(await getCredentials({ env, exec, platform, names: { emailVar: e.email_env || 'JIRA_EMAIL', tokenVar: e.token_env || '', opVar: '', opRef: e.op_ref, service: e.keychain || `plangraph-jira:${h}` } }), `registry ${h}`); }
    catch (x) { if (x instanceof JiraError && x.code === 'no_credentials') throw new JiraError('no_credentials', `registry entry for ${h} found no credentials (check the env var, op ref or keychain item it names)`); throw x; }
  }
  const tag = siteTag(h);
  try { return labelled(await getCredentials({ env, exec, platform, names: { emailVar: `JIRA_EMAIL__${tag}`, tokenVar: `JIRA_API_TOKEN__${tag}`, opVar: `JIRA_OP_REF__${tag}`, service: `plangraph-jira:${h}` } }), `host ${h}`); }
  catch (x) { if (!(x instanceof JiraError && x.code === 'no_credentials')) throw x; }
  if (allowGeneric) return labelled(await getCredentials({ env, exec, platform }), 'generic');
  throw new JiraError('no_credentials', `no credentials bound to ${h}: add it to ~/.config/plangraph/jira-sites.json, or set JIRA_EMAIL__${tag} and JIRA_API_TOKEN__${tag}, or store a keychain item named plangraph-jira:${h}; generic JIRA_* credentials are never sent to an unpinned site (see docs/JIRA.md)`);
}

// ---------------------------------------------------------------- the write credential
/** The environment variables of the write credential: a SEPARATE pair from the read credential, so a read token can never write. Nothing else is read (no keychain, no 1Password). */
const WRITE_TOKEN_VAR = 'PLANGRAPH_TRACKER_WRITE_TOKEN', WRITE_EMAIL_VAR = 'PLANGRAPH_TRACKER_WRITE_EMAIL';
/** The write credential from `env`, or null when none is set (every write is then refused). Called only after the trust gate (src/jira-tenant.ts writeCredentials). */
export function writeCredentialFrom(env: Record<string, string | undefined> = {}): JiraCredentials | null {
  const token = String(env[WRITE_TOKEN_VAR] || '').trim();
  if (token === '') return null;
  return finishCreds(String(env[WRITE_EMAIL_VAR] || '').trim(), token, 'write-env');
}
