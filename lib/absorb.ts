// lib/absorb.ts: a parent graph absorbs the nodes of a child graph (plangraph 3.0 P1, spec 4.4). The child is only READ; the parent merges by id inside one
// transaction under its store lock (lib/store2/nodes.ts withNodes). Same id and same content: nothing. Same id and different content: the parent's node stays and
// the pair is reported as a conflict (the command registers the open item). A node the parent lacks is written with the provenance field `absorbed_from`.
import { createHash } from 'node:crypto';
import { listKinds, readNodes, withNodes } from './store2/nodes.ts';
import { formatPg } from './store2/pg.ts';
import type { Node } from './store2/pg.ts';

const PROVENANCE = 'absorbed_from';
interface Conflict { kind: string; id: string; parent: string; child: string }
export interface Absorbed { added: number; same: number; conflicts: Conflict[]; skipped: number }

const bare = (n: Node): Node => Object.fromEntries(Object.entries(n).filter(([k]) => k !== PROVENANCE)) as Node;
/** The content hash of a node: first 12 hex of the sha256 of its canonical file text without the provenance field. */
const contentHash = (n: Node): string => createHash('sha256').update(formatPg(bare(n))).digest('hex').slice(0, 12);

/** `from`: the provenance value (the child graph directory relative to the workspace root). `skipped`: damaged child files, left for the child's own `check`. */
export function absorbGraph(parentDir: string, childDir: string, from: string): Absorbed {
  const out: Absorbed = { added: 0, same: 0, conflicts: [], skipped: 0 };
  const mine = new Map<string, Node[]>();
  for (const kind of listKinds(childDir)) {
    const { nodes, problems } = readNodes(childDir, kind);
    out.skipped += problems.length;
    if (nodes.length) mine.set(kind, nodes);
  }
  withNodes(parentDir, (t) => {
    for (const [kind, nodes] of mine) {
      const have = new Map(t.read(kind).map((n) => [n.id, n] as const));
      for (const n of nodes) {
        const own = have.get(n.id);
        if (own === undefined) { t.write(kind, { ...bare(n), [PROVENANCE]: from }); out.added++; }
        else if (contentHash(own) === contentHash(n)) out.same++;
        else out.conflicts.push({ kind, id: n.id, parent: contentHash(own), child: contentHash(n) });
      }
    }
  });
  return out;
}
