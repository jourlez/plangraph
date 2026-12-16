// plangraph record archive TYPE ID --reason TEXT [--undo] [--dry-run]: mark an extension node archived (valid_to, archived_reason) or restore it. The node and its links stay.
import { idProblem } from '../../lib/graph/files.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage } from './shared.ts';
import { BAD_VALUE, EXT_TYPE } from './ext-node.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

function recordArchive(ctx: Ctx, args: Args<{ reason?: string; undo?: boolean; 'dry-run'?: boolean }>): number {
  const [type, id] = args.positionals as [string, string];
  needBrain(ctx);
  if (!EXT_TYPE.test(type)) throw usage('TYPE is x-<sys>.<kind>, lower-case, such as x-client.stakeholder');
  if (!id || idProblem(id)) throw usage('ID is 1 to 200 characters with no control or line-break character');
  const undo = Boolean(args.values.undo), dry = Boolean(args.values['dry-run']), reason = args.values.reason;
  if (!undo && (reason === undefined || reason.trim() === '')) throw usage('give --reason TEXT (why the node is archived)');
  if (reason !== undefined && (reason.length > 2000 || BAD_VALUE.test(reason))) throw usage('the reason is longer than 2000 characters or holds a control character');
  const store = openStore(ctx), node = store.readExtNodes().find((n) => n.type === type && n.id === id);
  if (!node) throw usage(`unknown extension node ${oneLine(type, 60)}:${oneLine(id, 120)}`);
  const shown = `${oneLine(type, 60)}:${oneLine(id, 120)}`, archived = node.fields.valid_to !== undefined;
  if (undo) {
    if (!archived) { ctx.io.out(`unchanged ${shown}`); return 0; }
    if (dry) { ctx.io.out(`would restore ${shown}`); return 0; }
    store.clearExtFields(type, id, ['valid_to', 'archived_reason'], { precheck: true });
    ctx.io.out(`restored ${shown}`);
    return 0;
  }
  const day = ctx.now().toISOString().slice(0, 10), why = reason as string;
  if (archived && node.fields.archived_reason === why) { ctx.io.out(`unchanged ${shown}`); return 0; }
  if (dry) { ctx.io.out(`would archive ${shown} ${day}: ${oneLine(why, 200)}`); return 0; }
  store.setExtNode(type, id, { valid_to: day, archived_reason: why }, { precheck: true });
  ctx.io.out(`archived ${shown} ${day}: ${oneLine(why, 200)}`);
  return 0;
}

export const commands: CommandMap = {
  'record archive': {
    run: recordArchive as never, positionals: [2, 2], writes: 'text', guard: 'strict',
    options: { reason: { type: 'string' }, undo: { type: 'boolean' }, 'dry-run': { type: 'boolean' } },
    summary: 'TYPE ID --reason TEXT [--undo] [--dry-run]: archive an extension node (sets valid_to and archived_reason; the node and its links stay) or restore it with --undo',
  },
};
