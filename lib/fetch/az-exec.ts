// lib/fetch/az-exec.ts: the real process runner behind lib/fetch/az.ts (its `AzExec`): it starts the user's own Azure CLI, `az account get-access-token ...`, and nothing else.
// POSIX: `execFile('az', args)` with no shell. Windows: the Azure CLI is `az.cmd`, a batch file, which Node (since 20.12) refuses to start without a shell, so it runs as
// `cmd.exe /d /s /c ""<absolute path of az.cmd>" arg arg"` with windowsVerbatimArguments. That command line is only built when every part is plain: each argument
// matches ARG (letters, digits and . _ : / = , @ + -; no space, quote, percent, caret, ampersand, pipe, redirection, bracket or exclamation mark, the characters cmd.exe
// reads), and the path of az.cmd is an absolute drive path of plain characters found on the PATH the caller gave (the allowlisted child environment, lib/childenv.ts).
// Anything else is refused before a process starts, so no value from a repository, a registry or an answer is ever spliced into a command line.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { AzExec } from './az.ts';

/** One argument of the `az` command line this module is willing to start. */
const ARG = /^[A-Za-z0-9._:/=,@+-]{1,2048}$/;
/** The absolute path of `az.cmd`: a drive letter, then folders of plain characters (a space and parentheses are fine inside the quotes; a percent sign, quote, ampersand, caret or exclamation mark never is). */
const CMD_PATH = /^[A-Za-z]:\\[A-Za-z0-9 ._()\\-]{1,500}$/;

interface AzCommand { file: string; args: string[]; verbatim: boolean }
export class AzExecRefusal extends Error {
  declare readonly code: string;
  constructor(code: 'ENOENT' | 'EREFUSED', message: string) { super(message); this.name = 'AzExecRefusal'; Object.defineProperty(this, 'code', { value: code, enumerable: true }); }
}

/** The first existing regular file `<dir>\<name>` over the directories of `env.PATH` (Windows: the variable may be spelled `Path`), absolute drive paths only. */
export function findOnPath(name: string, env: Readonly<Record<string, string | undefined>>, isFile: (p: string) => boolean = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }): string | null {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const raw of (key === undefined ? '' : env[key] ?? '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '');
    if (!/^[A-Za-z]:[\\/]/.test(dir)) continue;
    const candidate = `${dir.replace(/\//g, '\\')}\\${name}`;
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * What to start for `az ARGS`. `platform` and `isFile` are test seams. Throws AzExecRefusal: ENOENT when `az` cannot be found (the message `az.ts` turns into "not installed or not on PATH"),
 * EREFUSED when an argument or the path is not plain. Never builds a command line from anything unchecked.
 */
export function azCommand(args: readonly string[], env: Readonly<Record<string, string | undefined>>, platform: string = process.platform, isFile?: (p: string) => boolean): AzCommand {
  for (const a of args) if (typeof a !== 'string' || !ARG.test(a)) throw new AzExecRefusal('EREFUSED', 'az: an argument is not plain, so no process was started');
  if (platform !== 'win32') return { file: 'az', args: [...args], verbatim: false };
  const exe = findOnPath('az.exe', env, isFile);
  if (exe !== null && CMD_PATH.test(exe)) return { file: exe, args: [...args], verbatim: false };
  const cmd = findOnPath('az.cmd', env, isFile);
  if (cmd === null) throw new AzExecRefusal('ENOENT', 'az: not found on PATH');
  if (!CMD_PATH.test(cmd)) throw new AzExecRefusal('EREFUSED', 'az: the path of az.cmd has characters cmd.exe would read, so no process was started');
  const system = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? 'C:\\Windows';
  const shell = /^[A-Za-z]:\\[A-Za-z0-9 ._()\\-]{1,200}$/.test(system) ? `${system.replace(/\\+$/, '')}\\System32\\cmd.exe` : 'C:\\Windows\\System32\\cmd.exe'; // never COMSPEC: it is a variable a caller could have set
  return { file: shell, args: ['/d', '/s', '/c', `"${[`"${cmd}"`, ...args].join(' ')}"`], verbatim: true };
}

type ExecFileLike = (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
const execP = promisify(execFile) as unknown as ExecFileLike;

/** The real `AzExec`: one `az` process per call, argv only, the environment the caller built by allowlist, a timeout and an output cap. `exec`, `platform` and `isFile` are test seams. */
export function nodeAzExec(seams: { exec?: ExecFileLike; platform?: string; isFile?: (p: string) => boolean } = {}): AzExec {
  const exec = seams.exec ?? execP;
  return async (file, args, opts) => {
    if (file !== 'az') throw new AzExecRefusal('EREFUSED', 'az: only the Azure CLI is started here');
    const c = azCommand(args, opts.env, seams.platform, seams.isFile);
    const r = await exec(c.file, c.args, { env: opts.env, shell: false, maxBuffer: opts.maxBuffer, timeout: opts.timeout, windowsHide: true, encoding: 'utf8', ...(c.verbatim ? { windowsVerbatimArguments: true } : {}) });
    return { stdout: String(r.stdout), stderr: String(r.stderr) };
  };
}
