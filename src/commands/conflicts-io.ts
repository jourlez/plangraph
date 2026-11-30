// Conflict findings stored as nodes (nodes/finding/, written by `ingest errata`): the read-only listing used by `open-items` and `status --findings`.
// Only kind 'conflict' in state candidate or open (a missing state reads as candidate). They are leads for the owner; nothing here changes them.
// They carry no ticket key, so `open-items --close/--reopen/--register` (which work on KEY KIND) do not apply to them: list only.
import { oneLine } from '../../lib/sanitize.ts';
import { readNodes } from '../../lib/store2/nodes.ts';
import type { Node } from '../../lib/store2/pg.ts';

/** The open conflict findings, sorted by id. A damaged node file is left out (`plangraph check` reports it). */
export function openConflicts(ctx: { dir: string }): Node[] {
  return readNodes(ctx.dir, 'finding').nodes.filter((n) => n.kind === 'conflict' && (n.state === undefined || n.state === 'candidate' || n.state === 'open'));
}

/** One line per finding with both sides; every text is data: one line, capped. The caller fences the lines. */
export function conflictLines(nodes: readonly Node[], max: number): string[] {
  return nodes.slice(0, max).map((n) => `CONFLICT ${oneLine(String(n.state ?? 'candidate'), 12)} ${oneLine(String(n.left ?? '?'), 120)} <-> ${oneLine(String(n.right ?? '?'), 120)}${Array.isArray(n.refs) && n.refs.length ? ` refs ${n.refs.slice(0, 6).map((x) => oneLine(String(x), 40)).join(',')}` : ''} (${oneLine(String(n.origin ?? 'finding'), 12)})`);
}
