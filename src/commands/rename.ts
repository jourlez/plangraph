// plangraph record rename OLD NEW [--dry-run]: rename one ticket, or a whole plan (sp:SLUG renames every sp:SLUG/N), everywhere the key is stored.
import { rekey, RekeyError } from '../../lib/store2/rekey.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { isTicketKey } from './keys.ts';
import { needBrain, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const isPlanKey = (k: string): boolean => k.startsWith('sp:') && !k.includes('/');
function rename(ctx: Ctx, args: Args<{ 'dry-run'?: boolean }>): number {
  const [oldKey, newKey] = args.positionals as [string, string];
  needBrain(ctx);
  if (!isTicketKey(oldKey) || !isTicketKey(newKey)) throw usage('record rename needs two ticket keys: plangraph record rename OLD NEW [--dry-run]');
  if (oldKey === newKey) throw usage('OLD and NEW are the same key');
  if (isPlanKey(oldKey) !== isPlanKey(newKey)) throw usage('a plan key (sp:SLUG) renames to a plan key, a task key to a task key');
  const tickets = openStore(ctx).readKind('ticket', { defaults: false }).map((t) => String(t.key)), map = new Map<string, string>();
  for (const k of tickets) { if (k === oldKey) map.set(k, newKey); else if (isPlanKey(oldKey) && k.startsWith(`${oldKey}/`)) map.set(k, `${newKey}${k.slice(oldKey.length)}`); }
  if (!map.has(oldKey)) throw usage(`unknown ticket ${oneLine(oldKey, 120)}`);
  for (const n of map.values()) if (tickets.includes(n) && !map.has(n)) throw usage(`${oneLine(n, 120)} already exists`);
  const dry = Boolean(args.values['dry-run']);
  let r: ReturnType<typeof rekey>;
  try { r = rekey(ctx.dir, map, { alias: true, dryRun: dry }); } catch (e) { if (e instanceof RekeyError) throw usage(oneLine(e.message, 200)); throw e; }
  ctx.io.out(`${dry ? 'would rename' : 'renamed'} ${oneLine(oldKey, 120)} -> ${oneLine(newKey, 120)}: ${map.size} ticket${map.size === 1 ? '' : 's'}, ${r.nodes} node files, ${r.scheduleRows} schedule rows, ${r.events} events`);
  return 0;
}
export const commands: CommandMap = {
  'record rename': {
    run: rename as never, positionals: [2, 2], writes: 'text', guard: 'strict', options: { 'dry-run': { type: 'boolean' } },
    summary: 'OLD NEW [--dry-run]: rename a ticket, or a plan (sp:SLUG renames its tasks too), in every place the key is stored; the old key still resolves (an alias xref)',
  },
};
