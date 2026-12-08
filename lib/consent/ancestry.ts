// lib/consent/ancestry.ts: is a Claude Code process among the ancestors of this process? The environment markers (lib/trustenv.ts insideClaudeCode)
// can be removed by an agent (`env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT script -q /dev/null plangraph ...`), and a pseudo-terminal
// answers for a person, so the consent gate also reads the parent chain. The process table is read through an injected reader (tests use a fake chain).
// A chain that cannot be read gives false (today's behaviour) and never throws.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** One process: its parent's pid and the text `ps -o ppid=,args=` gives for it after the parent pid. Null when it cannot be read. */
export type ProcInfo = { ppid: number; line: string };
export type ProcReader = (pid: number) => ProcInfo | null;

const MAX_DEPTH = 32;
const baseOf = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
const CLAUDE_NAMES = new Set(['claude', 'claude-code']);

/** True when a process (comm and args text) is Claude Code: the `claude` or `claude-code` executable, a runtime started on a script of that name, or the npm package path. */
export function isClaudeProcess(line: string): boolean {
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (line.includes('@anthropic-ai/claude-code')) return true;
  if (CLAUDE_NAMES.has(baseOf(words[0] as string))) return true;
  const exe = line.split(/\s-/)[0]?.trim() ?? ''; // the executable path as invoked, spaces in the path kept: up to the first option
  if (CLAUDE_NAMES.has(baseOf(exe))) return true;
  return /^(?:node|nodejs|bun)$/.test(baseOf(words[0] as string)) && words.slice(1, 3).some((w) => !w.startsWith('-') && CLAUDE_NAMES.has(baseOf(w)));
}

/**
 * The Linux reader: `<root>/PID/stat` for the parent pid (read after the LAST `)`, because the comm in parentheses may hold spaces and parentheses) and
 * `<root>/PID/cmdline` (NUL-separated) for the args, the comm when the cmdline is empty. Null on any failure. Minimal Linux images have no `ps`.
 */
export const procfsReader = (pid: number, root: string = '/proc'): ProcInfo | null => {
  try {
    const stat = fs.readFileSync(`${root}/${pid}/stat`, 'utf8');
    const open = stat.indexOf('('), close = stat.lastIndexOf(')');
    const m = /^\s+\S+\s+(\d+)/.exec(stat.slice(close + 1));
    if (open < 0 || close < open || !m) return null;
    const args = fs.readFileSync(`${root}/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    return { ppid: Number(m[1]), line: args || stat.slice(open + 1, close) };
  } catch { return null; }
};

const psOnly: ProcReader = (pid) => {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /^\s*(\d+)\s+([\s\S]*\S)\s*$/.exec(out.split('\n')[0] ?? '');
    return m ? { ppid: Number(m[1]), line: m[2] as string } : null;
  } catch { return null; }
};

/** The real reader: `ps -o ppid=,args= -p PID` (macOS and Linux), then `/proc` when `ps` gave nothing (a Linux image without `ps`). `comm` is left out of the `ps` call: macOS cuts it to 16 characters, `args` holds the whole executable path. Null when neither reads. */
export const psReader: ProcReader = (pid) => psOnly(pid) ?? procfsReader(pid);

/** True when a Claude Code process is among the ancestors, starting at `start` (default: this process's parent). Bounded, cycle-safe, never throws. */
export function hasClaudeAncestor(read: ProcReader = psReader, start: number = process.ppid): boolean {
  try {
    const seen = new Set<number>();
    for (let pid = start, i = 0; Number.isInteger(pid) && pid > 1 && i < MAX_DEPTH && !seen.has(pid); i++) {
      seen.add(pid);
      const p = read(pid);
      if (p === null) return false;
      if (isClaudeProcess(p.line)) return true;
      pid = p.ppid;
    }
  } catch { /* an unreadable process table: today's behaviour */ }
  return false;
}
