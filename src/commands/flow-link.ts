// plangraph flow link TASK SYS XID: write the xref the agent got back from the vendor tool (the tracker ticket made for a plan task).
// One row through the store; the same call again changes nothing.
import { oneLine } from '../../lib/sanitize.ts';
import { openStore } from '../../lib/planstore.ts';
import { loadFlow, resolveTask } from './flow-util.ts';
import { usage } from './shared.ts';
import { STALE_WARNING } from '../context.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const SYS = /^[a-z][a-z0-9-]{0,29}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,60}(?:\/[A-Za-z0-9._-]{1,60})?)?$/, XID = /^[A-Za-z0-9._:\/# @-]{1,200}$/;
function link(ctx: Ctx, args: Args): number {
  const [asked, sys, xid] = args.positionals as [string, string, string];
  if (!SYS.test(sys)) throw usage('SYS must be <name> or <name>:<alias>, lower-case, no host and no URL');
  if (!XID.test(xid) || xid.includes('..')) throw usage('XID must be 1 to 200 characters of A-Z a-z 0-9 . _ : / # @ space -');
  const { model } = loadFlow(ctx);
  const task = resolveTask(ctx, model, asked);
  // one delta under the store lock: the row is added to whatever is on disk at that moment, so two concurrent links never lose each other
  const shown = `${oneLine(task, 80)} ${oneLine(sys, 60)} ${oneLine(xid, 120)}`;
  const written = openStore(ctx).addRows('xref', [{ type: 'ticket', id: task, sys, xid }], { precheck: true }) > 0;
  ctx.io.data?.({ task, sys, xid, written }, { next: [] });
  ctx.io.out(`${written ? 'linked' : 'unchanged'} ${shown}`);
  if (written) ctx.io.err(STALE_WARNING); // the xref is plan text (a node file), unlike an event: the index no longer matches it until the next build, and the writer says so at once
  return 0;
}
export const commands: CommandMap = {
  'flow link': {
    run: link as never, positionals: [3, 3], writes: 'text', guard: 'strict',
    summary: 'TASK SYS XID: record the tracker ticket made for a plan task as one xref (idempotent)',
  },
};
