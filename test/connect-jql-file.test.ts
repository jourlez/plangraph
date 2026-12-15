// setup connect jira --jql-file FILE: a query with quotes (or anything a shell would treat) travels in a file, and the consent token binds the digest
// of the query's own bytes, whichever way it reached the command. The hook reads the file in the folder the command runs in, shows the query in the
// dialog and mints the token; the command reads the same file and consumes it. A file changed after the dialog, a query that differs by a byte and a
// token minted for another query are refused. Fake host and tenant.
import './helpers/account-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { consentHook } from '../src/commands/consent.ts';
import { classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
import { jqlDigest } from '../lib/consent/connect.ts';
import { readJqlFile } from '../lib/consent/jqlfile.ts';
import type { ContextOptions, Stdin } from '../src/context.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cjf-'))); made.push(d); return d; };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const repo = (): string => { const d = tmp(); assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0); fs.mkdirSync(path.join(d, '.plangraph')); fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), '{}'); return d; };
const CFG = ['PLANGRAPH', 'CONFIG', 'DIR'].join('_');
const envFor = (extra: Record<string, string> = {}): Record<string, string> => { const h = tmp(); return { PATH: process.env.PATH as string, HOME: h, [CFG]: path.join(h, '.config', 'plangraph'), CLAUDE_PLUGIN_DATA: path.join(h, 'data'), ...extra }; };
const cfgOf = (env: Record<string, string>): string => env[CFG] as string;
const pipe = (): Stdin => ({ isTTY: false, read: () => '' });
async function run(argv: string[], cwd: string, env: Record<string, string>, extra: Partial<ContextOptions> = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await main(argv, { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) }, env, cwd, makeContext: (o) => makeContext({ ...o, ...extra }) });
  return { code, text: [...out, ...err].join('\n') };
}
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string; updatedInput?: { command: string } } };
const hook = (command: string, cwd: string, env: Record<string, string>): Out => JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, permission_mode: 'default' }), env)) as Out;
const SETUP = ['se', 'tup'].join(''), CONNECT = ['con', 'nect'].join('');
const QUERIES = [
  'project = PRJ AND cf[10099] = "TEAM - Example Unit"',
  'project = PRJ AND summary ~ "it\'s \\"quoted\\" $HOME `x` !y"',
  'project = PRJ AND labels = \'a b\' AND text ~ "x\\\\y"',
];
const WORDS = (file: string): string[] => [SETUP, CONNECT, 'jira', '--host', 'acmework.atlassian.net', '--alias', 'alpha', '--jql-file', file, '--email-env', 'JIRA_EMAIL', '--token-env', 'JIRA_API_TOKEN'];
const cmdOf = (file: string): string => `plangraph ${WORDS(file).join(' ')}`;
const tokenOf = (o: Out): string | undefined => / --consent ([0-9a-f]{32})$/.exec(o.hookSpecificOutput?.updatedInput?.command ?? '')?.[1];

test('whatever the query holds, the hook asks, names the query, and attaches a token bound to its digest', () => {
  for (const q of QUERIES) {
    const root = repo(), env = envFor();
    fs.writeFileSync(path.join(root, 'q.jql'), `${q}\n`);
    const c = classifyAll(cmdOf('q.jql'))[0];
    assert.deepEqual([c?.kind, c?.target, c?.alias, c?.jqlFile], ['connect', 'jira:acmework.atlassian.net', 'alpha', 'q.jql']);
    const o = hook(cmdOf('q.jql'), root, env), h = o.hookSpecificOutput;
    assert.equal(h?.permissionDecision, 'ask', q);
    assert.match(h?.permissionDecisionReason ?? '', /with the query /);
    const t = tokenOf(o);
    assert.ok(t, `${q}: ${h?.updatedInput?.command}`);
    const tokenFile = JSON.parse(fs.readFileSync(path.join(cfgOf(env), 'consent', t), 'utf8'));
    assert.equal(tokenFile.action, `connect jira:acmework.atlassian.net alpha jql:${jqlDigest(q)}`, q);
  }
});

test('the token from the hook connects once with the query of the file, exactly as written', async () => {
  const q = QUERIES[0] as string, root = repo(), env = envFor({ CLAUDECODE: '1' });
  fs.writeFileSync(path.join(root, 'q.jql'), `${q}\n`);
  const t = tokenOf(hook(cmdOf('q.jql'), root, env)) as string;
  const argv = WORDS('q.jql');
  const ok = await run([...argv, '--consent', t], root, env, { stdin: pipe() });
  assert.equal(ok.code, 0, ok.text);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfgOf(env), 'jira-sites.json'), 'utf8')).aliases.alpha.jql, q);
  assert.equal((await run([...argv, '--consent', t], root, env, { stdin: pipe() })).code, 2, 'single use');
});

test('a file changed after the dialog is refused and writes nothing; the same text through --jql binds the same digest as the file', async () => {
  const root = repo(), env = envFor({ CLAUDECODE: '1' });
  fs.writeFileSync(path.join(root, 'q.jql'), 'project = PRJ\n');
  const t = tokenOf(hook(cmdOf('q.jql'), root, env)) as string;
  fs.writeFileSync(path.join(root, 'q.jql'), 'project = PRJ OR project = OTHER\n'); // swapped between the dialog and the run
  const r = await run([...WORDS('q.jql'), '--consent', t], root, env, { stdin: pipe() });
  assert.equal(r.code, 2, r.text); assert.match(r.text, /consent token is not valid/); assert.match(r.text, /--jql-file/);
  assert.equal(fs.existsSync(path.join(cfgOf(env), 'jira-sites.json')), false);
  const inline = `plangraph ${[SETUP, CONNECT, 'jira', '--host', 'acmework.atlassian.net', '--alias', 'alpha', '--jql', "'project = PRJ'"].join(' ')}`;
  const t2 = tokenOf(hook(inline, root, env)) as string;
  fs.writeFileSync(path.join(root, 'q.jql'), 'project = PRJ\n');
  const same = await run([SETUP, CONNECT, 'jira', '--host', 'acmework.atlassian.net', '--alias', 'alpha', '--jql-file', 'q.jql', '--consent', t2], root, env, { stdin: pipe() });
  assert.equal(same.code, 0, same.text);
});

test('the file is read inside the folder only, as one regular file of one line; an unusable file is denied, not asked, with the reason of the file', () => {
  const root = repo(), env = envFor();
  fs.writeFileSync(path.join(root, 'q.jql'), 'project = PRJ\n'); fs.writeFileSync(path.join(root, 'two.jql'), 'a\nb\n'); fs.writeFileSync(path.join(root, 'empty.jql'), '\n');
  fs.symlinkSync('/etc/hosts', path.join(root, 'link.jql')); fs.mkdirSync(path.join(root, 'dir.jql'));
  const outside = path.join(tmp(), 'o.jql'); fs.writeFileSync(outside, 'project = X\n');
  for (const f of ['../x.jql', outside, 'missing.jql', 'two.jql', 'empty.jql', 'link.jql', 'dir.jql']) {
    const o = hook(cmdOf(f), root, env).hookSpecificOutput;
    assert.equal(o?.permissionDecision, 'deny', f); assert.equal(o?.updatedInput, undefined, `${f}: no token`);
    assert.match(o?.permissionDecisionReason ?? '', /^Denied, not asked: the query file is refused: /, f);
  }
  assert.equal(hook(`${cmdOf('q.jql')} --jql "project = PRJ"`, root, env).hookSpecificOutput?.updatedInput, undefined, 'both given');
  assert.deepEqual(readJqlFile('q.jql', root), { ok: 'project = PRJ' });
  assert.ok('error' in readJqlFile('../x', root)); assert.ok('error' in readJqlFile('link.jql', root));
});

test('the command refuses --jql with --jql-file, a file option on github, and an unreadable file, each with its reason', async () => {
  const root = repo(), env = envFor();
  fs.writeFileSync(path.join(root, 'q.jql'), 'project = PRJ\n');
  const base = [SETUP, CONNECT, 'jira', '--host', 'acmework.atlassian.net', '--alias', 'alpha'];
  assert.match((await run([...base, '--jql', 'x', '--jql-file', 'q.jql'], root, env)).text, /--jql or --jql-file, not both/);
  assert.match((await run([...base, '--jql-file', 'missing.jql'], root, env)).text, /--jql-file: cannot read the file/);
  assert.match((await run([SETUP, CONNECT, 'github', '--repo', 'o/r', '--jql-file', 'q.jql'], root, env)).text, /does not take --jql-file/);
});
