// plangraph ticket [KEY] [--branch] [-v] [--json]: the bounded digest for one task (lib/digest.ts buildContext), at most 400 estimated tokens.
// No KEY: the ticket named by the branch (`git rev-parse --abbrev-ref HEAD` through ctx.git); none found prints one line and exits 0. Read-only.
import { buildContext, isEmpty, render, ticketFromBranch, CONTEXT_BUDGET } from '../../lib/digest.ts';
import { modelFromDb, needBrain, indexKind } from './shared.ts';
import { loadExtras } from '../../lib/extras.ts';
import { ident } from '../../lib/sanitize.ts';
import { resolveKey } from './resolve-key.ts';
import type { ResolvedKey } from './resolve-key.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

/** The line printed when the key the owner typed was a tracker key: `PRJ-1 is tracked by sp:p/3`. */
export const trackedLine = (r: ResolvedKey): string => `${ident(r.asked, 60)} is tracked by ${ident(r.key, 120)}`;
/** The line for a key no plan ticket answers to; a key the fetch holds but no ticket tracks gets the way to link it. */
export function unknownLine(r: ResolvedKey): string {
  const k = ident(r.asked, 60);
  return r.fetched.length === 0 ? `unknown ticket ${k}` : `unknown ticket ${k}; fetched (${r.fetched.map((x) => ident(x, 60)).join(', ')}) but not linked to a plan task (a \`**Ticket:** ${k}\` line in the plan, or plangraph record link plan sp:SLUG/N --track ${k})${r.facts === '' ? '' : `; tracker: ${r.facts}`}`;
}
/** The line for a plan ticket with no owner or sprint. */
export const notPlacedLine = (key: string): string => `NOT_PLACED: ${ident(key, 120)} is in the plan but has no owner or sprint: run record schedule tracker or ingest plan --owner O --sprint N`;

function context(ctx: Ctx, args: Args<{ branch?: boolean }>): number {
  needBrain(ctx);
  const model = modelFromDb(ctx);
  let target: string | null = args.positionals[0] ?? null;
  let resolvedFrom: string | null = null;
  const extras = loadExtras(ctx, { model, index: indexKind(ctx) });
  if (target !== null) {
    const r = resolveKey(ctx, target);
    if (r.key === null && isEmpty(model, extras)) { /* an empty graph has no unknown keys: buildContext answers the one-line nudge, exit 0 */ }
    else if (r.key === null) { ctx.io.out(unknownLine(r)); ctx.io.data?.({ none: true, key: ident(target, 120), resolved: false }, { next: [] }); return 1; }
    else if (r.via === 'tracker') { ctx.io.out(trackedLine(r)); resolvedFrom = target; }
    if (r.key !== null) target = r.key;
  } else {
    let branch = '';
    try { branch = String(ctx.git('rev-parse', '--abbrev-ref', 'HEAD')).trim(); } catch { /* no git: no branch */ }
    target = ticketFromBranch(branch, model.tickets.keys());
  }
  const d = buildContext(model, target, { maxTokens: CONTEXT_BUDGET, extras });
  ctx.io.data?.(resolvedFrom === null ? d.data : { ...d.data, resolved_from: ident(resolvedFrom, 120) }, { next: [] });
  ctx.io.outBlock(render(d).text.split('\n'));
  return 0;
}
export const commands: CommandMap = {
  context: {
    run: context as never, positionals: [0, 1], writes: 'none', guard: 'soft', options: { branch: { type: 'boolean' } },
    summary: '[KEY] [--branch] [-v]: the digest for one task (owner, blockers, repos, requirements, decisions), at most 400 estimated tokens; no KEY uses the branch name',
  },
};
