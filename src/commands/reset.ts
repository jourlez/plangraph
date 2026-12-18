// plangraph setup reset [--yes] [--config]: wipe the plan content of the graph directory (nodes, events, runs, schedules, history, meta) and the derived files; keep format.json and, unless --config, config.json.
import fs from 'node:fs';
import path from 'node:path';
import { assertInside } from '../../lib/fsafe.ts';
import { refuseWrite, rel } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const PLAN = ['nodes', 'events', 'runs', 'schedules', 'history', 'spec', 'meta.jsonl'] as const;
const DERIVED = ['cache', '.txn'] as const;

function confirmed(ctx: Ctx, yes: boolean): boolean {
  if (yes) return true;
  if (!ctx.stdin.isTTY) return false;
  ctx.io.out('this removes every node, event, run, schedule and history row of the graph; type y to confirm, anything else to keep them:');
  let typed = '';
  try { typed = String(ctx.stdin.readTty ? ctx.stdin.readTty(16) : ctx.stdin.readLine ? ctx.stdin.readLine(16) : ctx.stdin.read(16)).trim().toLowerCase(); } catch { return false; }
  return typed === 'y';
}

/** The graph files a wipe removes that exist now (plan content, derived files, the index; config.json with `config`). */
function wipeTargets(ctx: Ctx, config: boolean): string[] {
  const names = [...PLAN, ...DERIVED, ...(config ? ['config.json'] : [])];
  const sqlite = fs.existsSync(ctx.dir) ? fs.readdirSync(ctx.dir).filter((n) => n.startsWith('plangraph.sqlite')) : [];
  return [...names, ...sqlite].filter((n) => fs.existsSync(path.join(ctx.dir, n)));
}
/** Removes `present` from the graph directory, every target checked first (inside the repository, no symlink); each removal is reported through `say`. */
function removeAll(ctx: Ctx, present: string[], say: (l: string) => void): void {
  for (const n of present) { // every target is inside the repository and none is a symlink, checked before anything is removed
    const p = path.join(ctx.dir, n);
    try { assertInside(ctx.root, p); if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`${n} is a symlink`); } catch (e) { refuseWrite(e); }
  }
  for (const n of present) {
    try { fs.rmSync(path.join(ctx.dir, n), { recursive: true, force: true }); } catch (e) { refuseWrite(e); }
    say(`removed ${rel(ctx, path.join(ctx.dir, n))}`);
  }
}
/** Wipes the plan content and derived files of an older-format graph (keeps format.json and config.json): the first step of `setup takeover` rebuilding it. */
export function wipeForRebuild(ctx: Ctx): void { removeAll(ctx, wipeTargets(ctx, false), () => {}); }

function reset(ctx: Ctx, args: Args<{ yes?: boolean; config?: boolean }>): number {
  const present = wipeTargets(ctx, Boolean(args.values.config));
  if (!present.length) { ctx.io.out(`nothing to remove in ${rel(ctx, ctx.dir)}`); return 0; }
  if (!confirmed(ctx, Boolean(args.values.yes))) {
    ctx.io.out(`kept ${present.join(', ')} in ${rel(ctx, ctx.dir)} (pass --yes to wipe the graph)`);
    return 0;
  }
  removeAll(ctx, present, ctx.io.out);
  return 0;
}

export const commands: CommandMap = {
  'setup reset': {
    run: reset as never, positionals: [0, 0], writes: 'file', guard: 'none', destructive: true,
    options: { yes: { type: 'boolean' }, config: { type: 'boolean' } },
    summary: '[--yes] [--config]: wipe the graph (nodes, events, runs, schedules, meta, cache, index); keeps format.json and config.json unless --config; run plangraph setup init afterwards',
  },
};
