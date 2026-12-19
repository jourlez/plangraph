// plangraph maintain migrate [--dry-run] [--to N] [--backup DIR] | --restore DIR: convert the source-of-truth files of the graph (nodes, events, runs, schedules, history,
// config) to a newer data format, step by step (lib/migrate/); --restore DIR puts a --backup copy back. Derived data is never migrated: the index is rebuilt at the end. With no registered step
// (the current format is the latest) it says so and writes nothing. Guard `none`: an older graph must reach this command, which does its own format checks.
import { PlangraphError } from '../errors.ts';
import { FormatError } from '../../lib/store.ts';
import { MigrateError, migrateGraph, restoreGraph } from '../../lib/migrate/run.ts';
import type { MigrateReport } from '../../lib/migrate/run.ts';
import { needBrain, rel } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

function lines(ctx: Ctx, r: MigrateReport): void {
  if (r.status === 'current') { ctx.io.out(`the graph is at data format ${r.from}, the format this plangraph writes: nothing to migrate`); return; }
  const verb = r.status === 'dry-run' ? 'would rewrite' : 'rewrote';
  ctx.io.out(r.status === 'dry-run' ? `dry run: format ${r.from} to ${r.to} in ${plural(r.steps.length, 'step')}; nothing is written` : `migrated the graph from format ${r.from} to ${r.to} in ${plural(r.steps.length, 'step')}`);
  for (const s of r.steps) {
    ctx.io.out(`step ${s.from} to ${s.to} ${s.id}: ${s.summary}; ${verb} ${plural(s.files.length, 'file')}`);
    for (const f of s.files.slice(0, 20)) ctx.io.out(`  ${f}`);
    if (s.files.length > 20) ctx.io.out(`  ... and ${s.files.length - 20} more`);
  }
  if (r.skipped.length) ctx.io.out(`skipped ${plural(r.skipped.length, 'file')} (symlink or unreadable): ${r.skipped.slice(0, 5).join(', ')}`);
  if (r.backup) {
    ctx.io.out(`backup: ${r.backup}`);
    if (r.status === 'migrated') ctx.io.out(r.backup.startsWith('copy ') ? `to undo: plangraph maintain migrate --restore ${r.backup.slice(5)}` : `to undo: git checkout ${r.backup.slice('git commit '.length)} -- ${rel(ctx, ctx.dir)}, then plangraph maintain build`);
  }
  if (r.status === 'migrated') ctx.io.out(r.indexNote ?? 'index rebuilt; no file was deleted');
}

async function run(ctx: Ctx, args: Args<{ 'dry-run'?: boolean; to?: number; backup?: string; restore?: string }>): Promise<number> {
  needBrain(ctx);
  const v = args.values;
  if (v.restore !== undefined) {
    if (v['dry-run'] || v.to !== undefined || v.backup !== undefined) throw new PlangraphError('USAGE', '--restore stands alone: it cannot be combined with --dry-run, --to or --backup');
    try {
      const r = await restoreGraph(ctx.dir, v.restore);
      ctx.io.data?.(r);
      ctx.io.out(`restored ${plural(r.files, 'file')} from ${v.restore}; the graph is at data format ${r.format}; no file was deleted`);
      if (r.indexNote) ctx.io.out(r.indexNote);
      return 0;
    } catch (e) {
      if (e instanceof FormatError) throw new PlangraphError('DATA', e.message.split(ctx.dir).join(rel(ctx, ctx.dir)), { cause: e });
      if (!(e instanceof MigrateError)) throw e;
      throw new PlangraphError(e.code === 'NO_RESTORE' ? 'REFUSED' : 'DATA', e.message, { cause: e });
    }
  }
  let r: MigrateReport;
  try {
    r = await migrateGraph(ctx.dir, { dryRun: Boolean(v['dry-run']), ...(v.to === undefined ? {} : { to: v.to }), ...(v.backup === undefined ? {} : { backupDir: v.backup }) });
  } catch (e) {
    if (e instanceof FormatError) throw new PlangraphError('DATA', e.message.split(ctx.dir).join(rel(ctx, ctx.dir)), { cause: e });
    if (!(e instanceof MigrateError)) throw e;
    const hint = e.code === 'NO_PATH' ? 'run `plangraph setup takeover`' : e.code === 'NO_GRAPH' ? 'run `plangraph setup init`' : undefined;
    throw new PlangraphError(e.code === 'NEEDS_BACKUP' || e.code === 'BACKUP_FAILED' || e.code === 'TOO_BIG' || e.code === 'VERIFY_FAILED' ? 'REFUSED' : e.code === 'BAD_TARGET' ? 'USAGE' : 'DATA', e.message, { hint, cause: e });
  }
  ctx.io.data?.(r);
  lines(ctx, r);
  return 0;
}

export const commands: CommandMap = {
  'maintain migrate': {
    run: run as never, positionals: [0, 0], writes: 'text', guard: 'none',
    options: { 'dry-run': { type: 'boolean' }, to: { type: 'integer', min: 1 }, backup: { type: 'string' }, restore: { type: 'string' } },
    summary: '[--dry-run] [--to N] [--backup DIR] | --restore DIR: convert the source-of-truth files to a newer data format, step by step; --dry-run lists the steps and the files each would rewrite and writes nothing; a real run first commits a restore point in git (clean tree) or copies the affected files to --backup DIR; the index is rebuilt; no file is deleted; a step that removes data runs only here, never automatically; --restore DIR puts a --backup copy back, byte-identical',
  },
};
