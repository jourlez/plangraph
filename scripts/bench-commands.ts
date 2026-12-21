#!/usr/bin/env node
// Command timing on a real graph: the warm median of the commands that matter, so a speed claim can be repeated and a slowdown is seen.
//   node scripts/bench-commands.ts [--repo REPOSITORY] [--runs N] [--cmd "status"]...
// Every command runs once untimed (the warm-up), then N times (default 5); the table gives the median, the fastest and the slowest wall time in milliseconds. The repository (default: the current directory) is only read. A command that fails (exit 2 or more) is reported and stops the run: a timing of an error would mean nothing.
// Default commands: status, check, forecast and `trace KEY --plan --depth 3` for the first plan task (a graph with no plan task gets the first three only).
// The numbers depend on the machine and on what else it is running: compare two runs taken together, never a number from another machine.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin/plangraph');
const usage = (): never => { process.stderr.write('usage: node scripts/bench-commands.ts [--repo REPOSITORY] [--runs N] [--cmd "status"]...\n'); process.exit(2); };

const args = process.argv.slice(2);
let repo = process.cwd(), runs = 5; const cmds: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--repo') repo = path.resolve(String(args[++i]));
  else if (a === '--runs') runs = Number(args[++i]);
  else if (a === '--cmd') cmds.push(String(args[++i]));
  else usage();
}
if (!Number.isInteger(runs) || runs < 1 || runs > 50) usage();

const run = (c: string[]): { ms: number; status: number | null; out: string } => {
  const t = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [BIN, ...c], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26 });
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  if (r.status === null || r.status >= 2) { process.stderr.write(`the command "${c.join(' ')}" failed (exit ${r.status}) in ${repo}: ${(r.stdout + r.stderr).split('\n')[0]?.slice(0, 200) ?? ''}\n`); process.exit(1); }
  return { ms, status: r.status, out: r.stdout };
};
if (cmds.length === 0) {
  cmds.push('status', 'check', 'forecast');
  const ready = run(['flow', 'next', '--limit', '1']), key = /\bsp:[^\s|]+/.exec(ready.out)?.[0];
  if (key) cmds.push(`trace ${key} --plan --depth 3`);
}
const rows: string[] = ['| command | median ms | fastest | slowest |', '|---|--:|--:|--:|'];
for (const c of cmds) {
  const argv = c.split(/\s+/).filter(Boolean);
  run(argv); // warm-up
  const ms = Array.from({ length: runs }, () => run(argv).ms).sort((a, b) => a - b);
  rows.push(`| ${c} | ${Math.round(ms[Math.floor(ms.length / 2)] as number)} | ${Math.round(ms[0] as number)} | ${Math.round(ms[ms.length - 1] as number)} |`);
}
process.stdout.write(`${rows.join('\n')}\n`);
