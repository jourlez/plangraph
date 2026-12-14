// plangraph maintain fmt: rewrites every entity file whose only problem is NOT_CANONICAL (sorted fields, LF, trailing newline) into canonical form.
// A file with a conflict, a bad line or any other problem is left alone (plangraph check names it).
import { fmtStore } from '../../lib/store2/check.ts';
import { FORMAT_VERSION } from '../../lib/store.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, nextList } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { CommandMap } from '../registry.ts';

function fmt(ctx: Ctx): number {
  needBrain(ctx);
  const { rewritten, migrated, formatRaised } = fmtStore(ctx.dir, ctx.now());
  ctx.io.data?.({ rewritten: rewritten.length, migrated, formatRaised, files: rewritten.slice(0, 50) }, { next: nextList(migrated ? ['plangraph maintain build', 'plangraph check'] : rewritten.length ? ['plangraph check'] : []) });
  for (const f of rewritten.slice(0, 20)) ctx.io.out(`rewrote ${oneLine(f, 120)}`);
  if (rewritten.length > 20) ctx.io.out(`... and ${rewritten.length - 20} more`);
  if (migrated) ctx.io.out(`fmt: ${migrated} node${migrated === 1 ? '' : 's'} migrated: their audit stamps moved to runs/fingerprints/`);
  if (formatRaised) ctx.io.out(`fmt: data format raised to ${FORMAT_VERSION}: a plangraph older than this layout now refuses the data instead of misreading it`);
  ctx.io.out(rewritten.length ? `fmt: ${rewritten.length} file${rewritten.length === 1 ? '' : 's'} rewritten` : migrated ? 'fmt: no other file to rewrite' : 'fmt: nothing to rewrite');
  return 0;
}

export const commands: CommandMap = {
  'maintain fmt': {
    run: fmt as never, positionals: [0, 0], writes: 'text', guard: 'soft',
    summary: 'rewrite every non-canonical entity file (nodes/**/*.pg) into canonical form; a damaged file is left alone',
  },
};
