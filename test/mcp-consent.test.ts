// The approval tools of the MCP server (src/mcp-consent.ts), in process: what tools/list carries (the requiresUserInteraction flag, strict schemas,
// a bounded size), that each tool performs its gated action with the CLI's own code against temporary directories, that a second call changes
// nothing, and that malformed, over-broad or hostile input (path traversal in folder, host injection, huge input, missing or extra fields) is
// refused with a fixed message, writes nothing and never repeats the value. Runs as if inside Claude Code (CLAUDECODE=1) with the account home
// redirected to a temporary HOME (test/helpers/account-home.ts): the real ~/.config/plangraph is never touched.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer, serve, TOOLS, INSTRUCTIONS } from '../src/mcp.ts';
import { CONSENT_TOOLS, CONSENT_NOTE, REQUIRES_USER_INTERACTION, callConsentTool, consentBase, consentToolsOn } from '../src/mcp-consent.ts';
import { isTrusted, trustFile } from '../lib/fetch/trust.ts';
import { writeAliasEntry } from '../src/jira-tenant.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-consent-'))); made.push(d); return d; };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
/** A git repository with a graph directory and a config. */
function repo(config: unknown = { keep: 1 }): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0);
  fs.mkdirSync(path.join(d, '.plangraph'));
  fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  return d;
}
/** Inside Claude Code, with a temporary account home: the trust files go to <HOME>/.config/plangraph. */
const envFor = (extra: Record<string, string> = {}): Record<string, string> => {
  const h = tmp();
  return { PATH: process.env.PATH as string, HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, '.config', 'plangraph'), CLAUDECODE: '1', PLANGRAPH_CONSENT_TOOLS: 'on', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra };
};
const req = (id: number, method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const INIT = req(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
async function session(lines: string[], env: Record<string, string>, cwd: string): Promise<Array<Record<string, any>>> {
  const out: string[] = [];
  async function* input() { yield Buffer.from(`${[INIT, ...lines].join('\n')}\n`); }
  await serve(input(), (l) => out.push(l), createServer({ env, cwd }));
  return out.map((l) => JSON.parse(l));
}
const call = (id: number, name: string, args: unknown) => req(id, 'tools/call', { name, arguments: args });
/** Every file under `dir` with its bytes, for a before/after comparison (a refusal writes nothing). */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) out[path.relative(dir, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } };
  try { walk(dir); } catch { /* absent */ }
  return out;
}
const textOf = (m: Record<string, any>): string => String(m.result?.content?.[0]?.text ?? '');

test('tools/list: the five approval tools carry _meta requiresUserInteraction true, strict schemas and the input that names the grant; the read-only part is unchanged', async () => {
  const root = repo(), env = envFor();
  const [, off] = await session([req(1, 'tools/list')], env, root);
  assert.deepEqual(off.result.tools.map((t: { name: string }) => t.name), ['trust_site', 'connect_site', 'approve_alias', 'init_workspace', 'apply_hardening'], 'the read-only option is off: only the approval tools');
  for (const t of off.result.tools) {
    assert.equal(t._meta[REQUIRES_USER_INTERACTION], true, t.name); // the JSON Boolean true: "any other value is ignored"
    assert.equal(t._meta['anthropic/requiresUserInteraction'], true);
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
    assert.ok(t.inputSchema.required.length >= 1, t.name);
    assert.match(t.description, /Asks the person on every call\.$/, t.name);
    assert.equal(t.annotations.readOnlyHint, false, t.name);
  }
  const req_ = Object.fromEntries(off.result.tools.map((t: { name: string; inputSchema: { required: string[] } }) => [t.name, t.inputSchema.required]));
  assert.deepEqual(req_, { trust_site: ['site'], connect_site: ['site', 'folder'], approve_alias: ['alias', 'folder'], init_workspace: ['folder'], apply_hardening: ['settings_file'] });
  const [init, on] = await session([req(1, 'tools/list')], { ...env, PLANGRAPH_MCP: 'on' }, root);
  assert.deepEqual(on.result.tools.slice(0, TOOLS.length), JSON.parse(JSON.stringify(TOOLS)), 'the seven read-only tools come first, unchanged');
  assert.equal(on.result.tools.length, TOOLS.length + CONSENT_TOOLS.length);
  assert.equal(init.result.instructions, `${INSTRUCTIONS} ${CONSENT_NOTE}`);
  assert.ok(init.result.instructions.length <= 1500);
  // the size bound of the approval tools: what a session without tool search loads up front (the read-only bound, 2,700, is test/mcp-tools.test.ts)
  assert.ok(JSON.stringify(CONSENT_TOOLS).length <= 2700, `the approval tools are ${JSON.stringify(CONSENT_TOOLS).length} characters`);
});

test('without PLANGRAPH_CONSENT_TOOLS=on no approval tool is listed or callable (a server added by hand stays as it was)', async () => {
  const root = repo(), env = envFor({ PLANGRAPH_CONSENT_TOOLS: 'yes', PLANGRAPH_MCP: 'on' });
  assert.equal(consentToolsOn(env), false);
  const [init, list, c] = await session([req(1, 'tools/list'), call(2, 'trust_site', { site: 'jira:acme.atlassian.net' })], env, root);
  assert.equal(init.result.instructions, INSTRUCTIONS);
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), TOOLS.map((t) => t.name));
  assert.equal(c.error.message, 'unknown tool');
  assert.equal(isTrusted('jira:acme.atlassian.net', env), false);
});

test('trust_site records the site with the CLI code, outside the sandbox and the work tree; a second call changes nothing', async () => {
  const root = repo(), env = envFor();
  const before = snapshot(root);
  const [, a, b] = await session([call(1, 'trust_site', { site: 'jira:acme.atlassian.net' }), call(2, 'trust_site', { site: 'jira:acme.atlassian.net' })], env, root);
  assert.equal(a.result.isError, false, textOf(a));
  assert.match(textOf(a), /^trusted jira:acme\.atlassian\.net \(recorded in .*trusted-sites\.json, outside the work tree\)$/);
  assert.equal(isTrusted('jira:acme.atlassian.net', env), true);
  assert.ok(trustFile(env).startsWith(path.join(env.HOME as string, '.config', 'plangraph')), 'inside Claude Code the fixed config directory');
  const once = fs.readFileSync(trustFile(env), 'utf8');
  assert.equal(b.result.isError, false);
  assert.equal(fs.readFileSync(trustFile(env), 'utf8'), once, 'idempotent');
  assert.deepEqual(snapshot(root), before, 'nothing written in the repository');
  assert.ok(!/consent/.test(fs.readdirSync(path.join(env.HOME as string, '.config', 'plangraph')).join(' ')), 'no consent token directory: the prompt is the consent');
});

test('trust_site refuses malformed, over-broad and injected sites: fixed message, nothing written, the value never repeated', async () => {
  const root = repo(), env = envFor();
  const bad: unknown[] = [
    { site: 'jira:*' }, { site: 'jira:*.atlassian.net' }, { site: '*' }, { site: 'github:*/*' }, { site: 'jira:https://acme.atlassian.net' },
    { site: 'jira:ACME.atlassian.net' }, { site: 'jira:acme.atlassian.net.' }, { site: 'jira:acme.atlassian.net:443' }, { site: 'jira:acme.atlassian.net/x' }, { site: 'confluence:acme.atlassian.net/1/2' }, { site: 'jira:acme.atlassian.net?x=1' },
    { site: 'evil:acme.atlassian.net' }, { site: 'jira:acme.atlassian.net evil.example' }, { site: 'jira:acme.atlassian.net\nconfluence:evil' },
    { site: 'jira:acme.atlassian.net@evil.example' }, { site: 'jira:../../etc' }, { site: 'jira:evil\u202e.example' }, { site: `jira:${'a'.repeat(5000)}.net` },
    { site: '' }, { site: 42 }, { site: ['jira:acme.atlassian.net'] }, {}, { site: 'jira:acme.atlassian.net', folder: root }, { site: 'jira:acme.atlassian.net', __proto__x: 1 },
    { site: 'jira:acme.atlassian.net', pad: 'x'.repeat(20000) },
  ];
  const replies = await session(bad.map((a, i) => call(i + 1, 'trust_site', a)), env, root);
  for (let i = 0; i < bad.length; i++) {
    const m = replies[i + 1] as Record<string, any>, t = textOf(m);
    assert.equal(m.result.isError, true, JSON.stringify(bad[i]).slice(0, 80));
    assert.match(t, /^invalid arguments: .*; nothing was written$/, t);
    assert.ok(!t.includes('evil') && !t.includes('ACME') && !t.includes('aaaaaaaaaa'), `no echo: ${t}`);
  }
  assert.equal(fs.existsSync(trustFile(env)), false, 'no trust file was written');
});

test('connect_site: github trusts and lists the repository, ado/azure/entra trust only; a repeat changes nothing', async () => {
  const root = repo(), env = envFor();
  const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const [, gh, gh2, ado, az, en] = await session([
    call(1, 'connect_site', { site: 'github:acme/widgets', folder: root }), call(2, 'connect_site', { site: 'github:acme/widgets', folder: root }),
    call(3, 'connect_site', { site: 'ado:acme-org', folder: root }), call(4, 'connect_site', { site: `azure:${guid}`, folder: root }), call(5, 'connect_site', { site: `entra:${guid}`, folder: root }),
  ], env, root);
  for (const m of [gh, gh2, ado, az, en]) assert.equal(m.result.isError, false, textOf(m));
  assert.match(textOf(gh), /^connected github:acme\/widgets\n/);
  assert.match(textOf(gh2), /fetch\.github already lists acme\/widgets; unchanged/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.plangraph', 'config.json'), 'utf8')).fetch.github, ['acme/widgets']);
  for (const s of ['github:acme/widgets', 'ado:acme-org', `azure:${guid}`, `entra:${guid}`]) assert.equal(isTrusted(s, env), true, s);
  assert.match(textOf(ado), /reads it with your own Azure CLI sign-in/);
});

test('connect_site jira: trusts, writes the alias (names only, no secret) and approves it; the reply never carries a credential', async () => {
  const root = repo({ jira: { base_url: 'https://old.atlassian.net', jql: 'project = OLD' } }), env = envFor({ ACME_EMAIL: 'person@example.com', ACME_TOKEN: 'ATATT-not-a-real-token-0000' });
  const args = { site: 'jira:acme.atlassian.net', folder: root, alias: 'acme', jql: 'project = "ABC" AND labels = x', email_env: 'ACME_EMAIL', token_env: 'ACME_TOKEN' };
  const [, a, b] = await session([call(1, 'connect_site', args), call(2, 'connect_site', args)], env, root);
  assert.equal(a.result.isError, false, textOf(a));
  assert.match(textOf(a), /^connected jira:acme\.atlassian\.net as alias acme for the repository/);
  const reg = JSON.parse(fs.readFileSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json'), 'utf8'));
  assert.equal(reg.aliases.acme.base_url, 'https://acme.atlassian.net');
  assert.equal(reg.aliases.acme.jql, 'project = "ABC" AND labels = x');
  assert.deepEqual(reg.aliases.acme.credentials, { email_env: 'ACME_EMAIL', token_env: 'ACME_TOKEN' });
  assert.equal(reg.aliases.acme.repos.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.plangraph', 'config.json'), 'utf8')).jira, { tenant: 'acme' });
  for (const t of [textOf(a), textOf(b), JSON.stringify(reg)]) assert.ok(!t.includes('ATATT') && !t.includes('person@example.com'), 'no secret anywhere');
  assert.equal(b.result.isError, false, textOf(b));
  assert.match(textOf(b), /already holds only "tenant": "acme"; unchanged/);
});

test('connect_site refuses a secret where a NAME belongs, a missing query, mixed fields and a non-canonical site, without echo or write', async () => {
  const root = repo(), env = envFor();
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ site: 'jira:acme.atlassian.net', folder: root, alias: 'acme', jql: 'project = A', email_env: 'ATATT3xFfGF0secretsecretsecret', token_env: 'T' }, /looks like a token and was not written anywhere/],
    [{ site: 'jira:acme.atlassian.net', folder: root, alias: 'acme' }, /needs alias and jql/],
    [{ site: 'jira:acme.atlassian.net', folder: root, alias: 'Bad Alias', jql: 'project = A' }, /alias must be an alias name/],
    [{ site: 'jira:acme.atlassian.net', folder: root, alias: 'acme', jql: 'project = A', email_env: 'E' }, /email_env and token_env go together/],
    [{ site: 'jira:acme.atlassian.net', folder: root, alias: 'acme', jql: 'project = A ORDER BY key' }, /without ORDER BY/],
    [{ site: 'github:acme/widgets', folder: root, alias: 'acme' }, /takes only site and folder/],
    [{ site: 'confluence:acme.atlassian.net', folder: root }, /canonical form|CONFLUENCE|confluence:HOST\/SPACE/i],
    [{ site: 'azure:NOT-A-GUID', folder: root }, /canonical form/],
    [{ site: 'github:acme/widgets' }, /folder is required/],
  ];
  const replies = await session(cases.map(([a], i) => call(i + 1, 'connect_site', a)), env, root);
  cases.forEach(([a, re], i) => {
    const m = replies[i + 1] as Record<string, any>, t = textOf(m);
    assert.equal(m.result.isError, true, JSON.stringify(a));
    assert.match(t, re, t);
    assert.ok(!t.includes('ATATT3') && !t.includes('NOT-A-GUID') && !t.includes('Bad Alias'), t);
  });
  assert.equal(fs.existsSync(trustFile(env)), false);
  assert.equal(fs.existsSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json')), false);
});

test('folder must be this repository: traversal, a relative path, another directory, a trailing separator and a file are refused', async () => {
  const root = repo(), other = repo(), env = envFor();
  const name = path.basename(root);
  const folders = [`${root}/../${name}`, `${root}/.`, `${root}/`, name, '.', other, path.join(root, '.plangraph'), path.join(root, '.plangraph', 'config.json'), `${root}/../../../../etc`, '/', `${root}\u0000`];
  const replies = await session(folders.map((f, i) => call(i + 1, 'init_workspace', { folder: f })), env, root);
  folders.forEach((f, i) => {
    const m = replies[i + 1] as Record<string, any>;
    assert.equal(m.result.isError, true, f);
    assert.match(textOf(m), /^invalid arguments: (folder must be the absolute path of this repository, |folder must not hold a control character)/, f);
  });
  assert.equal(fs.existsSync(path.join(root, '.plangraph', '.git')), false);
  assert.equal(fs.existsSync(path.join(other, '.plangraph', '.git')), false);
});

test('init_workspace makes the graph folder its own git repository; a repeat says it is there', async () => {
  const root = tmp(), env = envFor();
  const [, a, b] = await session([call(1, 'init_workspace', { folder: root }), call(2, 'init_workspace', { folder: root })], { ...env, PLANGRAPH_PROJECT_DIR: root }, '/');
  assert.equal(a.result.isError, false, textOf(a));
  assert.match(textOf(a), /created the graph repository \(git init in \.plangraph\)/);
  assert.ok(fs.statSync(path.join(root, '.plangraph', '.git')).isDirectory());
  assert.match(textOf(b), /the graph repository is already there/);
});

test('approve_alias approves an alias of the registry for this repository; an unknown alias or a second call writes nothing new', async () => {
  const root = repo(), env = envFor();
  writeAliasEntry('acme', { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = A' } as never, root, env);
  const reg = path.join(env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json');
  const [, a, b, c, d] = await session([call(1, 'approve_alias', { alias: 'acme', folder: root }), call(2, 'approve_alias', { alias: 'acme', folder: root }), call(3, 'approve_alias', { alias: 'nope', folder: root }), call(4, 'approve_alias', { alias: '../x', folder: root })], env, root);
  assert.equal(a.result.isError, false, textOf(a));
  assert.match(textOf(a), /alias acme approved for this repository$/);
  assert.equal(JSON.parse(fs.readFileSync(reg, 'utf8')).aliases.acme.repos.length, 1);
  assert.match(textOf(b), /already approved/);
  assert.equal(c.result.isError, true); assert.match(textOf(c), /alias nope is not defined/);
  assert.equal(d.result.isError, true); assert.match(textOf(d), /^invalid arguments: alias must be an alias name/);
});

test('apply_hardening writes only the one settings file it names, with a backup; any other path is refused; a repeat writes nothing', async () => {
  const root = repo(), env = envFor();
  const file = path.join(env.HOME as string, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{"theme":"dark"}\n', { mode: 0o600 });
  const wrong = [path.join(root, '.claude', 'settings.json'), `${file}/../settings.json`, '/etc/passwd', 'settings.json', `${file}.bak`];
  const replies = await session([...wrong.map((f, i) => call(i + 1, 'apply_hardening', { settings_file: f })), call(50, 'apply_hardening', { settings_file: file }), call(51, 'apply_hardening', { settings_file: file })], env, root);
  wrong.forEach((f, i) => { const m = replies[i + 1] as Record<string, any>; assert.equal(m.result.isError, true, f); assert.match(textOf(m), /settings_file must be .*settings\.json, the one file this tool writes/); });
  const [ok, again] = replies.slice(-2) as Array<Record<string, any>>;
  assert.equal(ok.result.isError, false, textOf(ok));
  assert.match(textOf(ok), /applied \d+ changes to .*settings\.json; the old file is kept as .*settings\.json\.plangraph-backup$/);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.theme, 'dark'); assert.equal(s.sandbox.enabled, true);
  assert.match(textOf(again), /already applied/);
  assert.equal(fs.existsSync(path.join(root, '.claude')), false);
});

test('callConsentTool never throws, refuses an unknown tool name, and the base directory follows PLANGRAPH_PROJECT_DIR only when it is an absolute directory', async () => {
  const root = repo(), env = envFor();
  const r = await callConsentTool('drop_all', {}, { env, cwd: root });
  assert.equal(r.isError, true); assert.match(r.content[0]?.text ?? '', /unknown tool/);
  assert.equal(consentBase({ PLANGRAPH_PROJECT_DIR: root }, '/x'), root);
  assert.equal(consentBase({ PLANGRAPH_PROJECT_DIR: 'rel' }, '/x'), '/x');
  assert.equal(consentBase({ PLANGRAPH_PROJECT_DIR: path.join(root, 'missing') }, '/x'), '/x');
  assert.equal(consentBase({}, '/x'), '/x');
});

test('inside Claude Code a config directory the environment moved is refused before anything is written', async () => {
  const root = repo(), env = envFor();
  const moved = { ...env, PLANGRAPH_CONFIG_DIR: path.join(tmp(), 'elsewhere') };
  const [, m] = await session([call(1, 'trust_site', { site: 'jira:acme.atlassian.net' })], moved, root);
  assert.equal(m.result.isError, true);
  assert.match(textOf(m), /plangraph reads and writes its trust files only in/);
  assert.equal(fs.existsSync(moved.PLANGRAPH_CONFIG_DIR), false);
});
