// The real process runner behind lib/fetch/az.ts (lib/fetch/az-exec.ts): what it starts on POSIX and on Windows (where `az` is a .cmd batch file that Node will not start without a
// shell), and that nothing unchecked is ever spliced into a command line. A fake file system and a fake execFile stand in: no process is started, so the Windows rules run on any platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ARM_RESOURCE, AzError, azTokenSource } from '../lib/fetch/az.ts';
import { AzExecRefusal, azCommand, findOnPath, nodeAzExec } from '../lib/fetch/az-exec.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const TOKEN = 'FAKE-az-token-0123456789abcdefABCDEF.part2-xyz.part3-uvw';
const ARGS = ['account', 'get-access-token', '--tenant', TENANT, '--resource', ARM_RESOURCE, '--query', 'accessToken', '-o', 'tsv'];
const CMD = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
const WIN_ENV = { Path: 'relative\\bin;C:\\Windows\\System32;"C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin"', SystemRoot: 'C:\\Windows' };
const has = (...files: string[]) => (p: string): boolean => files.includes(p);
const codeOf = (f: () => unknown): string => { try { f(); return 'ok'; } catch (e) { return e instanceof AzExecRefusal ? e.code : `other:${(e as Error).message}`; } };

test('POSIX: `az` itself with the argv unchanged, no shell', () => {
  assert.deepEqual(azCommand(ARGS, { PATH: '/usr/bin' }, 'linux'), { file: 'az', args: ARGS, verbatim: false });
  assert.deepEqual(azCommand(ARGS, {}, 'darwin'), { file: 'az', args: ARGS, verbatim: false });
});

test('Windows: az.cmd runs as `cmd.exe /d /s /c ""<path>" args"` with verbatim arguments; the path is the one found on PATH, spelled as it is there', () => {
  const c = azCommand(ARGS, WIN_ENV, 'win32', has(CMD));
  assert.equal(c.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(c.verbatim, true);
  assert.deepEqual(c.args, ['/d', '/s', '/c', `""${CMD}" ${ARGS.join(' ')}"`]);
});

test('Windows: az.exe is started directly when there is one; a relative folder on PATH is never searched; the variable may be spelled Path or PATH', () => {
  const exe = 'C:\\tools\\az.exe';
  assert.deepEqual(azCommand(ARGS, { PATH: 'C:\\tools' }, 'win32', has(exe, 'C:\\tools\\az.cmd')), { file: exe, args: ARGS, verbatim: false });
  assert.equal(findOnPath('az.cmd', { Path: 'bin;.\\bin;..\\x' }, () => true), null);
  assert.equal(findOnPath('az.cmd', { PATH: 'C:/tools/' }, has('C:\\tools\\az.cmd')), 'C:\\tools\\az.cmd');
});

test('Windows: cmd.exe is taken from SystemRoot, never from COMSPEC (a variable a caller could have set)', () => {
  const c = azCommand(ARGS, { ...WIN_ENV, COMSPEC: 'C:\\evil\\cmd.exe', SystemRoot: 'D:\\Win' }, 'win32', has(CMD));
  assert.equal(c.file, 'D:\\Win\\System32\\cmd.exe');
  assert.equal(azCommand(ARGS, { Path: WIN_ENV.Path, SystemRoot: 'C:\\Win&dows' }, 'win32', has(CMD)).file, 'C:\\Windows\\System32\\cmd.exe', 'a SystemRoot with characters cmd.exe reads is not used');
});

test('an argument with anything cmd.exe or a shell would read is refused before a process starts, on both platforms', () => {
  for (const bad of ['a b', 'a&b', 'a|b', 'a>b', 'a<b', 'a^b', 'a%PATH%', 'a"b', "a'b", 'a;b', 'a`b', 'a$(b)', 'a\nb', 'a\rb', '', '..\\x', 'é', 'a(b)', 'a!b', 'a{b}', `${'x'.repeat(2049)}`]) {
    for (const platform of ['win32', 'linux']) assert.equal(codeOf(() => azCommand(['account', bad], WIN_ENV, platform, has(CMD))), 'EREFUSED', `${JSON.stringify(bad)} on ${platform}`);
  }
  assert.equal(codeOf(() => azCommand(['--tenant', 5 as never], WIN_ENV, 'win32', has(CMD))), 'EREFUSED');
});

test('Windows: a path of az.cmd with characters cmd.exe reads is refused; a missing az is ENOENT', () => {
  for (const dir of ['C:\\a&b', 'C:\\a%b', 'C:\\a^b', 'C:\\a!b', 'C:\\a(b)c%']) {
    const file = `${dir}\\az.cmd`;
    const env = { Path: dir, SystemRoot: 'C:\\Windows' };
    assert.equal(codeOf(() => azCommand(ARGS, env, 'win32', has(file))), 'EREFUSED', dir);
  }
  assert.equal(codeOf(() => azCommand(ARGS, { Path: 'C:\\nowhere' }, 'win32', () => false)), 'ENOENT');
  assert.equal(codeOf(() => azCommand(ARGS, {}, 'win32', () => true)), 'ENOENT', 'no PATH at all');
});

test('nodeAzExec runs only `az`, passes the environment, timeout and output cap through and shows no shell option', async () => {
  const calls: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
  const exec = nodeAzExec({ exec: async (file, args, opts) => { calls.push({ file, args, opts }); return { stdout: `${TOKEN}\n`, stderr: '' }; }, platform: 'win32', isFile: has(CMD) });
  const env = { ...WIN_ENV, HOME: 'C:\\Users\\me' };
  const r = await exec('az', ARGS, { env, shell: false, maxBuffer: 1024, timeout: 5000, windowsHide: true });
  assert.deepEqual(r, { stdout: `${TOKEN}\n`, stderr: '' });
  assert.equal(calls[0]?.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(calls[0]?.opts, { env, shell: false, maxBuffer: 1024, timeout: 5000, windowsHide: true, encoding: 'utf8', windowsVerbatimArguments: true });
  await assert.rejects(exec('powershell', ARGS, { env, shell: false, maxBuffer: 1, timeout: 1, windowsHide: true }), /only the Azure CLI/);
  assert.equal(calls.length, 1);
  const posix = nodeAzExec({ exec: async (file, args, opts) => { calls.push({ file, args, opts }); return { stdout: 'x', stderr: '' }; }, platform: 'linux' });
  await posix('az', ARGS, { env: { PATH: '/bin' }, shell: false, maxBuffer: 1, timeout: 1, windowsHide: true });
  assert.equal(calls[1]?.file, 'az');
  assert.equal('windowsVerbatimArguments' in (calls[1]?.opts ?? {}), false);
});

test('behind azTokenSource: the token comes back, a missing az says so, a refused argument never reaches a process', async () => {
  const seen: string[][] = [];
  const ok = nodeAzExec({ exec: async (_f, args) => { seen.push(args); return { stdout: TOKEN, stderr: '' }; }, platform: 'win32', isFile: has(CMD) });
  const env = { PATH: WIN_ENV.Path, SystemRoot: 'C:\\Windows' }; // the names the allowlisted child environment keeps on every platform
  assert.equal(await azTokenSource(ok, env).get(TENANT, ARM_RESOURCE), TOKEN);
  assert.equal(seen[0]?.[0], '/d');
  const none = nodeAzExec({ exec: async () => { throw new Error('unreachable'); }, platform: 'win32', isFile: () => false });
  await assert.rejects(azTokenSource(none, env).get(TENANT, ARM_RESOURCE), (e: unknown) => e instanceof AzError && e.code === 'no_token' && /not installed or not on PATH/.test(e.message));
});
