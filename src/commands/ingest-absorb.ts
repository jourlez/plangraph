// plangraph ingest absorb PATH: merge the nodes of a descendant child graph into this graph by id (lib/absorb.ts), read-only on the child.
import fs from 'node:fs';
import path from 'node:path';
import { absorbGraph } from '../../lib/absorb.ts';
import { checkFormat, FormatError } from '../../lib/store.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { relPosix } from '../../lib/relpath.ts';
import { PlangraphError } from '../errors.ts';
import { needBrain, usage, fenceBlock } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const isFile = (p: string): boolean => { try { return fs.lstatSync(p).isFile(); } catch { return false; } };
const real = (p: string): string => fs.realpathSync.native(p);
const under = (p: string, root: string): boolean => p === root || p.startsWith(root + path.sep);

/** The child graph directory PATH names: PATH itself when it holds format.json, else PATH/.plangraph. Refuses a link, anything outside the workspace root, this graph itself and anything inside it. */
function childOf(ctx: Ctx, target: string): string {
  const abs = path.resolve(ctx.cwd ?? process.cwd(), target);
  let dir: string | null = null;
  for (const c of [abs, path.join(abs, '.plangraph')]) if (isFile(path.join(c, 'format.json'))) { dir = c; break; }
  if (dir === null) throw usage(`no graph at ${oneLine(target, 120)} (expected PATH/.plangraph/format.json)`);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new PlangraphError('REFUSED', 'the child graph directory is a symlink (nothing was written)');
  const r = real(dir), root = real(ctx.root), mine = real(ctx.dir);
  if (!under(r, root)) throw new PlangraphError('REFUSED', 'the child graph is outside the workspace root (nothing was written)');
  if (r === mine) throw usage('a graph cannot absorb itself');
  if (under(r, mine)) throw usage('the child graph is inside this graph directory');
  return r;
}

function absorb(ctx: Ctx, args: Args): number {
  needBrain(ctx);
  const child = childOf(ctx, args.positionals[0] as string);
  try { checkFormat(child, undefined, { mode: 'read' }); } catch (e) { if (e instanceof FormatError) throw new PlangraphError('DATA', `the child graph: ${oneLine(e.message.split(child).join('.'), 200)}`, { cause: e }); throw e; }
  const from = relPosix(real(ctx.root), child), store = openStore(ctx);
  store.precheck(['openitem']);
  const r = absorbGraph(ctx.dir, child, from);
  const open = store.readKind('openitem'), rows: Record<string, unknown>[] = [];
  for (const c of r.conflicts) {
    const key = `${c.kind}:${c.id}`, text = `absorbed from ${from}: this graph keeps version ${c.parent}, the child has version ${c.child}`.slice(0, 300), old = open.find((i) => i.key === key && i.kind === 'conflict');
    if (old === undefined || old.text !== text) rows.push({ key, kind: 'conflict', owner: 'unassigned', due_sprint: null, status: 'open', text, source: 'manual' });
  }
  if (rows.length) store.addRows('openitem', rows);
  ctx.io.out(`absorbed ${oneLine(from, 200)}: ${r.added} added, ${r.same} unchanged, ${r.conflicts.length} conflict${r.conflicts.length === 1 ? '' : 's'}${r.skipped ? `, ${r.skipped} damaged file${r.skipped === 1 ? '' : 's'} skipped (run plangraph check in the child)` : ''}`);
  if (r.conflicts.length) {
    ctx.io.outBlock(fenceBlock('absorb', r.conflicts.slice(0, 20).map((c) => `conflict ${oneLine(c.kind, 40)} ${oneLine(c.id, 160)}: kept ${c.parent}, child ${c.child}`)));
    if (r.conflicts.length > 20) ctx.io.out(`... ${r.conflicts.length - 20} more conflicts (see plangraph status --open)`);
  }
  ctx.io.data?.({ from, added: r.added, unchanged: r.same, conflicts: r.conflicts, skipped: r.skipped });
  return 0;
}

export const commands: CommandMap = {
  'ingest absorb': {
    run: absorb as never, positionals: [1, 1], writes: 'text', guard: 'strict',
    summary: 'PATH: merge the nodes of a child graph (PATH/.plangraph below the workspace root) into this graph by id, read-only on the child; new ids carry absorbed_from, a different version of an id stays here and becomes an open item of class conflict naming both content hashes; running it twice changes nothing',
  },
};
