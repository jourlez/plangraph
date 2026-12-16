// The trust targets of the Azure sources (ado:ORG, azure:SUBSCRIPTION, entra:TENANT) and `setup connect ado|azure|entra`
// (lib/fetch/trust.ts canonicalTarget, lib/consent/connect.ts, lib/consent/classify.ts, src/commands/connect.ts): strict shapes, one consent
// bound to action + subject + folder, no credential options. Temporary directories only; no network.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalTarget, isTrusted, proveTrusted, trustFile } from '../lib/fetch/trust.ts';
import { connectBinding, connectProblem, connectSubject } from '../lib/consent/connect.ts';
import { classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
import { consentAction, consumeConsentToken, mintConsentToken } from '../lib/consent/token.ts';
import { consentHook } from '../src/commands/consent.ts';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { Stdin } from '../src/context.ts';
import { parseGraphFile } from '../lib/graph/files.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-az-'))); made.push(d); return d; };
const envFor = (): Record<string, string> => { const h = tmp(); return { PATH: process.env.PATH as string, HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, '.config', 'plangraph'), CLAUDE_PLUGIN_DATA: path.join(h, 'data') }; };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function repo(): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0);
  fs.mkdirSync(path.join(d, '.plangraph')); fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), '{}\n');
  return d;
}
const tty = (): Stdin => ({ isTTY: true, read: () => '' });
async function run(argv: string[], cwd: string, env: Record<string, string>) {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const code = await main(argv, { io, env, cwd, makeContext: (o) => makeContext({ ...o, stdin: tty() }) });
  return { code, out, err, text: [...out, ...err].join('\n') };
}
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
const G1 = 'aaaaaaaa-0be9-4e5f-8a1c-123456789abc';

test('canonicalTarget: ado takes an organization of letters, digits and hyphens (1 to 50); azure and entra take a GUID, stored lower-case', () => {
  assert.equal(canonicalTarget('ado:ExampleOrg'), 'ado:ExampleOrg');
  assert.equal(canonicalTarget('ado:a'), 'ado:a'); assert.equal(canonicalTarget(`ado:${'a'.repeat(50)}`), `ado:${'a'.repeat(50)}`); assert.equal(canonicalTarget('ado:my-org-2'), 'ado:my-org-2');
  assert.equal(canonicalTarget(`azure:${G1.toUpperCase()}`), `azure:${G1}`);
  assert.equal(canonicalTarget(`entra:${G1}`), `entra:${G1}`);
  const bad = ['ado:', `ado:${'a'.repeat(51)}`, 'ado:my_org', 'ado:my.org', 'ado:my org', 'ado:org/project', 'ado:https://dev.azure.com/org', 'ado:org@x', 'ado:..', 'ado:org\n', 'ado: org', 'ado:org:443', 'ado:ö',
    'azure:', 'azure:ExampleOrg', `azure:${G1}x`, `azure:${G1.slice(1)}`, `azure:{${G1}}`, `azure:${G1}/rg`, `azure:/subscriptions/${G1}`, 'azure:00000000-0000-0000-0000-00000000000g', `azure:${G1} `, `azure:${G1}\n`,
    'entra:', 'entra:contoso.onmicrosoft.com', `entra:${G1}:443`, `entra:${G1.replaceAll('-', '')}`, `entra:..`, `entra:${G1}..`];
  for (const b of bad) assert.equal(canonicalTarget(b), null, JSON.stringify(b));
  assert.equal(canonicalTarget('ADO:org'), null, 'the system name is lower-case');
});

test('canonical forms are what a trust file records and isTrusted finds: a GUID in capitals and in lower case are the same target', () => {
  const env = envFor(), f = trustFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, JSON.stringify({ targets: ['ado:ExampleOrg', `azure:${G1}`, `entra:${G1}`] }), { mode: 0o600 });
  assert.ok(isTrusted('ado:ExampleOrg', env)); assert.ok(isTrusted(`azure:${G1.toUpperCase()}`, env)); assert.ok(isTrusted(`entra:${G1}`, env));
  assert.equal(isTrusted('ado:Other', env), false); assert.equal(isTrusted(`azure:${G1.replace('aaa', 'aab')}`, env), false);
  assert.ok(proveTrusted(`azure:${G1.toUpperCase()}`, env)?.target === `azure:${G1}`);
  fs.writeFileSync(f, JSON.stringify({ targets: ['ado:not a valid org'] }), { mode: 0o600 });
  assert.equal(isTrusted('ado:ExampleOrg', env), false, 'one bad entry makes the whole file untrusted');
});

test('the new systems are known to the graph files (an xref with sys ado, azure or entra is not an extension row); another system still is', () => {
  const ext = (sys: string): number => { const notes = { warnings: [] as string[], ext: 0 }; parseGraphFile('xrefs.jsonl', `${JSON.stringify({ type: 'ticket', id: 'W-1', sys, xid: '1' })}\n`, notes); return notes.ext; };
  for (const s of ['ado:ExampleOrg', `azure:${G1}`, `entra:${G1}`]) assert.equal(ext(s), 0, s);
  assert.equal(ext('bugzilla:main'), 1);
});

test('connectSubject: the target is the whole subject, from --org, --subscription or --tenant, canonical', () => {
  assert.deepEqual(connectSubject('ado', { org: 'ExampleOrg' }), { target: 'ado:ExampleOrg' });
  assert.deepEqual(connectSubject('azure', { subscription: G1.toUpperCase() }), { target: `azure:${G1}` });
  assert.deepEqual(connectSubject('entra', { tenant: G1 }), { target: `entra:${G1}` });
  for (const [k, o] of [['ado', {}], ['ado', { org: 'a/b' }], ['ado', { org: 'a..b' }], ['ado', { org: 5 }], ['ado', { subscription: G1 }], ['azure', { subscription: 'x' }], ['azure', { org: 'o' }], ['entra', { tenant: 'contoso.com' }], ['entra', { tenant: undefined }], ['azur', { subscription: G1 }]] as const) assert.equal(connectSubject(k, o), null, `${k} ${JSON.stringify(o)}`);
  assert.equal(connectBinding({ target: `azure:${G1}` }), `azure:${G1}`);
});

test('connectProblem: each kind takes only its own option; no credential option, whatever its value', () => {
  assert.equal(connectProblem('ado', { org: 'o' }), null); assert.equal(connectProblem('azure', { subscription: G1 }), null); assert.equal(connectProblem('entra', { tenant: G1 }), null);
  for (const k of ['ado', 'azure', 'entra']) {
    for (const c of [{ 'email-env': 'E' }, { 'token-env': 'T' }, { 'email-env': 'E', 'token-env': 'T' }, { 'token-env': 'gh' + 'p_abcdefghijklmnopqrstuvwxyz0123456789' }]) assert.match(connectProblem(k, c) ?? '', /own Azure CLI sign-in \(az login\) and takes no credential option/, `${k} ${JSON.stringify(Object.keys(c))}`);
    for (const o of ['host', 'alias', 'jql', 'repo', 'space']) assert.match(connectProblem(k, { [o]: 'x' }) ?? '', new RegExp(`does not take --${o}`), `${k} ${o}`);
  }
  assert.match(connectProblem('ado', { subscription: G1 }) ?? '', /does not take --subscription/); assert.match(connectProblem('azure', { tenant: G1 }) ?? '', /does not take --tenant/);
  assert.match(connectProblem('jira', { org: 'o', jql: 'x' }) ?? '', /does not take --org/); assert.match(connectProblem('github', { tenant: G1 }) ?? '', /does not take --tenant/);
  assert.match(connectProblem('gitlab', {}) ?? '', /jira, github, confluence, ado, azure, entra or sharepoint/);
});

test('the hook reads the three forms like the command does: the same subject, the same token binding', () => {
  assert.deepEqual(classifyAll('plangraph setup connect ado --org ExampleOrg'), [{ kind: 'connect', target: 'ado:ExampleOrg' }]);
  assert.deepEqual(classifyAll(`plangraph setup connect azure --subscription ${G1.toUpperCase()}`), [{ kind: 'connect', target: `azure:${G1}` }]);
  assert.deepEqual(classifyAll(`plangraph setup connect entra --tenant ${G1}`), [{ kind: 'connect', target: `entra:${G1}` }]);
  for (const c of ['plangraph setup connect ado', 'plangraph setup connect ado --org', 'plangraph setup connect ado --org=o', 'plangraph setup connect ado --org a --org b', 'plangraph setup connect ado --org a/b', 'plangraph setup connect ado --org o --token-env T',
    'plangraph setup connect ado --org o --email-env E --token-env T', 'plangraph setup connect azure --subscription nope', 'plangraph setup connect azure --org o', 'plangraph setup connect entra --tenant contoso.com', 'plangraph setup connect ado --org o --host h', 'plangraph setup connect ado extra --org o',
    'plangraph setup connect ado --org -x', 'plangraph setup connect entra --tenant x --subscription y']) {
    const [g] = classifyAll(c);
    assert.deepEqual({ kind: g?.kind, target: g?.target }, { kind: 'connect', target: undefined }, c); // asked or denied, never a named site
  }
  const withToken = classifyWithOrigin('plangraph setup connect ado --org o --token-env T')[0];
  assert.match(withToken?.problem ?? '', /takes no credential option/, 'the dialog never opens for a command the CLI refuses');
});

type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string; updatedInput?: { command: string } } };
const bash = (command: string, cwd: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, permission_mode: 'default' });
test('the hook asks with a token bound to `connect <target>` and the folder, and the dialog says it reads with az login and keeps no credential', () => {
  const env = envFor(), root = repo();
  for (const [cmd, target] of [['plangraph setup connect ado --org ExampleOrg', 'ado:ExampleOrg'], [`plangraph setup connect azure --subscription ${G1}`, `azure:${G1}`], [`plangraph setup connect entra --tenant ${G1}`, `entra:${G1}`]] as const) {
    const h = (JSON.parse(consentHook(bash(cmd, root), env)) as Out).hookSpecificOutput;
    assert.equal(h?.permissionDecision, 'ask', cmd);
    assert.match(h?.permissionDecisionReason ?? '', new RegExp(`connect and trust the site ${target}`), cmd);
    assert.match(h?.permissionDecisionReason ?? '', /read-only, with your own Azure CLI sign-in \(az login\); plangraph keeps no credential/, cmd);
    assert.doesNotMatch(h?.permissionDecisionReason ?? '', /send your credentials/, 'nothing is sent anywhere: no credential is kept');
    const m = / --consent ([0-9a-f]{32})$/.exec(h?.updatedInput?.command ?? '');
    assert.ok(m, h?.updatedInput?.command);
    const file = JSON.parse(fs.readFileSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent', m[1] as string), 'utf8')) as { action: string; cwd: string };
    assert.deepEqual(file, { ...file, action: `connect ${target}`, cwd: root });
  }
  for (const bad of ['plangraph setup connect ado --org o --token-env T', 'plangraph setup connect ado --org=o', 'plangraph setup connect azure --subscription nope']) {
    const h = (JSON.parse(consentHook(bash(bad, root), env)) as Out).hookSpecificOutput;
    assert.equal(h?.permissionDecision, 'deny', bad); assert.equal(h?.updatedInput, undefined, bad);
  }
});

test('the consent token of a connect form: valid once, wrong subject, wrong kind, wrong folder, replay and expired are all refused', () => {
  const env = envFor(), cwd = tmp(), other = tmp();
  const mint = (target: string, at = cwd, now?: number): string => mintConsentToken(env, { binding: { action: consentAction('connect', connectBinding({ target })), cwd: at }, ...(now === undefined ? {} : { now }) });
  const expect = (target: string, at = cwd) => ({ action: consentAction('connect', connectBinding({ target })), cwd: at });
  const t = mint('ado:ExampleOrg');
  assert.equal(consumeConsentToken(t, env, { expect: expect('ado:ExampleOrg') }), true);
  assert.equal(consumeConsentToken(t, env, { expect: expect('ado:ExampleOrg') }), false, 'replay');
  for (const [minted, asked, at] of [['ado:ExampleOrg', 'ado:Other', cwd], ['ado:ExampleOrg', `azure:${G1}`, cwd], [`azure:${G1}`, `entra:${G1}`, cwd], ['ado:ExampleOrg', 'ado:ExampleOrg', other]] as const) {
    const why: { reason?: string } = {}, tok = mint(minted);
    assert.equal(consumeConsentToken(tok, env, { expect: expect(asked, at), why }), false, `${minted} -> ${asked}`);
    assert.ok(why.reason && !why.reason.includes(tok), 'a reason, never the token');
    assert.equal(consumeConsentToken(tok, env, { expect: expect(minted) }), false, 'a refused token is spent');
  }
  const old = mint(`entra:${G1}`, cwd, Date.now() - 31_000), why: { reason?: string } = {};
  assert.equal(consumeConsentToken(old, env, { expect: expect(`entra:${G1}`), why }), false); assert.match(why.reason ?? '', /30/);
  assert.equal(consumeConsentToken(mint('connect ado:x'), env, { expect: { action: `trust ado:ExampleOrg`, cwd } }), false, 'a connect token does not approve a trust');
});

test('setup connect ado|azure|entra trusts the target and nothing else: no config, no registry, no credential', async () => {
  for (const [argv, target] of [[['ado', '--org', 'ExampleOrg'], 'ado:ExampleOrg'], [['azure', '--subscription', G1.toUpperCase()], `azure:${G1}`], [['entra', '--tenant', G1], `entra:${G1}`]] as const) {
    const root = repo(), env = envFor(), cfg = fs.readFileSync(path.join(root, '.plangraph', 'config.json'), 'utf8');
    const r = await run(['setup', 'connect', ...argv], root, env);
    assert.equal(r.code, 0, r.text);
    assert.ok(isTrusted(target, env), target);
    assert.match(r.out.join('\n'), new RegExp(`connected ${target}`)); assert.match(r.out.join('\n'), /no credential: ingest reads it with your own Azure CLI sign-in/);
    assert.equal(fs.readFileSync(path.join(root, '.plangraph', 'config.json'), 'utf8'), cfg, 'config.json unchanged');
    assert.equal(fs.existsSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json')), false, 'no registry');
    assert.deepEqual(JSON.parse(fs.readFileSync(trustFile(env), 'utf8')), { targets: [target] });
  }
});

test('setup connect refuses what it cannot read or what carries a credential option, before anything is written', async () => {
  const root = repo(), env = envFor();
  for (const [argv, why] of [
    [['ado', '--org', 'o', '--token-env', 'T'], /takes no credential option/], [['azure', '--subscription', G1, '--email-env', 'E'], /takes no credential option/], [['entra', '--tenant', G1, '--email-env', 'E', '--token-env', 'T'], /takes no credential option/],
    [['ado'], /--org ORG/], [['ado', '--org', 'my_org'], /--org ORG/], [['ado', '--org', 'a', '--org', 'b'], /more than once/], [['azure', '--subscription', 'nope'], /--subscription GUID/], [['entra', '--tenant', 'contoso.com'], /--tenant GUID/],
    [['ado', '--tenant', G1], /does not take --tenant/], [['entra', '--org', 'o'], /does not take --org/], [['ado', '--org', 'o', '--host', 'h'], /does not take --host/], [['azure', '--subscription', G1, '--jql', 'x'], /does not take --jql/],
  ] as const) {
    const r = await run(['setup', 'connect', ...argv], root, env);
    assert.equal(r.code, 2, `${argv.join(' ')}: ${r.text}`); assert.match(r.text, why, argv.join(' '));
    assert.equal(fs.existsSync(trustFile(env)), false, `nothing trusted: ${argv.join(' ')}`);
  }
});

test('setup connect without a terminal needs the token of its own subject; a token for another subject is refused and spent', async () => {
  const root = repo(), env = envFor();
  const noTty = (argv: string[], e: Record<string, string>) => { const out: string[] = [], err: string[] = []; return main(argv, { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) }, env: e, cwd: root, makeContext: (o) => makeContext({ ...o, stdin: { isTTY: false, read: () => '' } }) }).then((code) => ({ code, text: [...out, ...err].join('\n') })); };
  assert.equal((await noTty(['setup', 'connect', 'ado', '--org', 'o'], env)).code, 2);
  const wrong = mintConsentToken(env, { binding: { action: consentAction('connect', 'ado:Other'), cwd: root } });
  const r = await noTty(['setup', 'connect', 'ado', '--org', 'o', '--consent', wrong], env);
  assert.equal(r.code, 2); assert.match(r.text, /consent token is not valid/); assert.ok(!r.text.includes(wrong));
  assert.equal(fs.existsSync(trustFile(env)), false);
  const ok = mintConsentToken(env, { binding: { action: consentAction('connect', 'ado:o'), cwd: root } });
  assert.equal((await noTty(['setup', 'connect', 'ado', '--org', 'o', '--consent', ok], env)).code, 0);
  assert.ok(isTrusted('ado:o', env));
  assert.equal((await noTty(['setup', 'connect', 'ado', '--org', 'o', '--consent', ok], env)).code, 2, 'replay');
});

test('setup trust takes the three targets, records the canonical form, shows it and refuses a bad one without echoing it', async () => {
  const root = repo(), env = envFor();
  const r = await run(['setup', 'trust', `azure:${G1.toUpperCase()}`], root, env);
  assert.equal(r.code, 0, r.text); assert.match(r.out.join('\n'), new RegExp(`^trusted azure:${G1} \\(recorded in `));
  assert.equal((await run(['setup', 'trust', 'ado:ExampleOrg'], root, env)).code, 0);
  assert.match((await run(['setup', 'trust', `entra:${G1}`], root, env)).out.join('\n'), new RegExp(`^trusted entra:${G1} `));
  for (const bad of ['ado:my_org', 'ado:a/b', 'azure:x', 'entra:contoso.com', 'azure:..']) { const b = await run(['setup', 'trust', bad], root, env); assert.equal(b.code, 2, bad); assert.doesNotMatch(b.text, new RegExp(bad.replace(/[.]/g, '\\.')), 'a refused target is not echoed'); }
  assert.deepEqual(JSON.parse(fs.readFileSync(trustFile(env), 'utf8')).targets, [`azure:${G1}`, 'ado:ExampleOrg', `entra:${G1}`].sort());
});
