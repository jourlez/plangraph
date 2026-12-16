// plangraph record delete TYPE ID [--dry-run]: remove an extension node (hard). Refused while another row links to it. Archive keeps the node: record archive.
import { idProblem } from '../../lib/graph/files.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage } from './shared.ts';
import { EXT_TYPE } from './ext-node.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

function recordDelete(ctx: Ctx, args: Args<{ 'dry-run'?: boolean }>): number {
  const [type, id] = args.positionals as [string, string];
  needBrain(ctx);
  if (!EXT_TYPE.test(type)) throw usage('TYPE is x-<sys>.<kind>, lower-case, such as x-client.stakeholder');
  if (!id || idProblem(id)) throw usage('ID is 1 to 200 characters with no control or line-break character');
  const store = openStore(ctx), shown = `${oneLine(type, 60)}:${oneLine(id, 120)}`;
  if (!store.readExtNodes().some((n) => n.type === type && n.id === id)) throw usage(`unknown extension node ${shown}`);
  const from = (store.readKind('link', { defaults: false }) as Array<Record<string, unknown>>)
    .filter((l) => l.to === id && l.to_type === type && !(l.from === id && l.from_type === type))
    .map((l) => `${oneLine(l.from_type, 60)}:${oneLine(l.from, 120)}`);
  if (from.length) throw usage(`${shown} is still linked from ${from.slice(0, 10).join(', ')}${from.length > 10 ? `, and ${from.length - 10} more` : ''}: remove those links first, or archive it with plangraph record archive`);
  if (args.values['dry-run']) { ctx.io.out(`would delete ${shown} (1 file)`); return 0; }
  const n = store.removeExtNode(type, id, { precheck: true });
  ctx.io.out(`deleted ${shown} (${n} file${n === 1 ? '' : 's'})`);
  return 0;
}

export const commands: CommandMap = {
  'record delete': {
    run: recordDelete as never, positionals: [2, 2], writes: 'text', guard: 'strict', destructive: true, options: { 'dry-run': { type: 'boolean' } },
    summary: 'TYPE ID [--dry-run]: delete an extension node and its own links; refused while another row links to it (record archive keeps the node)',
  },
};
