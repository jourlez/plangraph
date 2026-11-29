// plangraph flow progress KEY --to STATE [--evidence K:V] [--note T]: append one state event. An illegal transition exits 2.
import { evidenceOf, writeEvent } from './flow-util.ts';
import { usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const STATES = ['ready', 'claimed', 'in_progress', 'in_review', 'needs_input', 'failed', 'skipped', 'removed', 'proposed', 'done'];
type V = { to?: string; by?: string; evidence?: string[]; note?: string; force?: boolean };
function progress(ctx: Ctx, args: Args<V>): number {
  const to = args.values.to;
  if (!to || !STATES.includes(to)) throw usage(`--to must be one of: ${STATES.join(', ')}`);
  if (to === 'done') throw usage('progress does not finish a task: use plangraph flow done KEY --evidence KIND:VALUE (it checks the claim and the producers)');
  const evidence = evidenceOf(args.values.evidence);
  return writeEvent(ctx, { key: args.positionals[0] as string, to, by: args.values.by, evidence, note: args.values.note, force: args.values.force });
}
export const commands: CommandMap = {
  'flow progress': {
    run: progress as never, positionals: [1, 1], writes: 'text', guard: 'strict',
    options: { to: { type: 'string' }, by: { type: 'string' }, evidence: { type: 'string', multiple: true }, note: { type: 'string' }, force: { type: 'boolean' } },
    summary: 'KEY --to STATE [--evidence K:V] [--note T] [--by WHO] [--force]: move a task to a state; an illegal transition, a task held by another actor (unless --force) or an unknown task exits 2',
  },
};
