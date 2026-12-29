// plangraph maintain compact [--ci] [--dropped]: merge sealed months of events and runs into one content-hashed file per month and kind (lib/store2/batches.ts)
// and collapse the fingerprint files (lib/store2/fingerprints.ts). Refuses unless CI=true or --ci, so two clones cannot race: CI runs it on the default branch only.
// --dropped alone removes dropped requirement nodes whose source is in the plan's cache (by hand, no CI requirement). Writes plan data, so it is its own writer command.
import path from 'node:path';
import { compact } from '../../lib/store2/batches.ts';
import { compactFingerprints } from '../../lib/store2/fingerprints.ts';
import { openStore } from '../../lib/planstore.ts';
import { PlangraphError } from '../errors.ts';
import { needBrain } from './shared.ts';
import { pruneVersions, versionState } from '../graph-size.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

/** Deletes dropped requirement nodes whose source file is under `<plan dir>/cache/` (a git-ignored copy: the tombstone points at nothing a clone has). A node that a link still names is kept. */
function dropCacheTombstones(ctx: Ctx, prefix: string): { removed: number; kept: number } {
  const store = openStore(ctx);
  const named = new Set(store.readKind('link', { defaults: false }).filter((l) => l.to_type === 'requirement').map((l) => String(l.to)));
  const dead = store.readKind('requirement', { defaults: false }).filter((q) => q.status === 'dropped' && typeof q.source === 'string' && (q.source.split('#')[0] as string).replace(/\\/g, '/').startsWith(prefix));
  const gone = dead.filter((q) => !named.has(String(q.id)));
  if (gone.length) store.removeRows('requirement', gone.map((q) => ({ id: q.id })));
  return { removed: gone.length, kept: dead.length - gone.length };
}

async function run(ctx: Ctx, args: Args<{ ci?: boolean; dropped?: boolean; 'keep-versions'?: number }>): Promise<number> {
  needBrain(ctx);
  const keep = args.values['keep-versions'];
  if (keep !== undefined) {
    const at = versionState(ctx.dir);
    if (!at.current) { // nothing says which version is the current one, so none is removed
      ctx.io.out(at.count === 0 ? 'nothing removed: there is no schedule version on disk' : `nothing removed: schedules/CURRENT does not name a schedule version that is on disk, so all ${at.count} are kept (plangraph check says how to repair it)`);
      return 0;
    }
    let r: ReturnType<typeof pruneVersions>;
    try { r = pruneVersions(ctx.dir, keep); } catch (e) { throw new PlangraphError('DATA', 'compact --keep-versions needs the schedules in a git repository with a commit', { cause: e }); }
    ctx.io.out(`removed ${r.removed} old schedule version${r.removed === 1 ? '' : 's'}, kept the current one and the newest ${keep}${r.uncommitted ? `; ${r.uncommitted} not committed to git yet and left in place` : ''}`);
    return 0;
  }
  if (args.values.dropped) {
    const rel = path.relative(ctx.root, ctx.dir).split(path.sep).join('/'), { removed, kept } = dropCacheTombstones(ctx, `${rel}/cache/`);
    ctx.io.out(`removed ${removed} dropped requirement${removed === 1 ? '' : 's'} whose source is under ${rel}/cache/${kept ? ` (kept ${kept} that a link still names)` : ''}`);
    return 0;
  }
  let r: ReturnType<typeof compact>;
  try { r = compact(ctx.dir, { ci: Boolean(args.values.ci) || ctx.env.CI === 'true' }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'REFUSED') throw new PlangraphError('REFUSED', 'compact runs only in CI on the default branch', { hint: 'set CI=true or pass --ci', cause: e });
    throw e;
  }
  const store = openStore(ctx), live = new Set([...store.readKind('ticket'), ...store.readKind('epic')].map((x) => String(x.key ?? x.id)));
  const fp = compactFingerprints(ctx.dir, live, ctx.now());
  ctx.io.out(r.merged.length ? `compacted ${r.merged.length} file${r.merged.length === 1 ? '' : 's'}` : 'nothing to compact');
  if (fp.files || fp.rows) ctx.io.out(`fingerprints: ${fp.rows} rows in ${fp.files} file`);
  if (r.skipped.length) ctx.io.out(`skipped ${r.skipped.length} month${r.skipped.length === 1 ? '' : 's'} with a bad line (run plangraph check): ${r.skipped.slice(0, 5).join(', ')}`);
  return 0;
}

export const commands: CommandMap = {
  'maintain compact': {
    run: run as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { ci: { type: 'boolean' }, dropped: { type: 'boolean' }, 'keep-versions': { type: 'integer', min: 1 } },
    summary: 'compact [--ci] [--dropped] [--keep-versions N]: merge sealed months of events and runs and collapse the fingerprint files (CI on the default branch only); --dropped alone removes dropped requirements whose source is in the plan\'s cache (run by hand)',
  },
};
