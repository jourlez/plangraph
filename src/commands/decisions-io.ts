// `ingest docs` for decisions-made lists (ids K1, D3, ...): reads the stored requirements, writes `decision` nodes and their `affects` links
// (why 'decision') under the store lock, prints one summary line and the problem lines inside a fence. The parsing is lib/ingest/decisions.ts.
import { oneLine } from '../../lib/sanitize.ts';
import { updateNodes } from '../../lib/ingest/write.ts';
import { parseDecisionsList, mergeLinks } from '../../lib/ingest/decisions.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { Node } from '../../lib/store2/pg.ts';

const MAX_LINES = 20;
export const reqLite = (n: Node) => ({ id: n.id, ...(typeof n.ref === 'string' ? { ref: n.ref } : {}), ...(typeof n.source === 'string' ? { source: n.source } : {}), ...(typeof n.text === 'string' ? { text: n.text } : {}), ...(typeof n.scope === 'string' ? { scope: n.scope } : {}), ...(typeof n.status === 'string' ? { status: n.status } : {}) });

export function ingestDecisionLists(ctx: Ctx, lists: ReadonlyArray<{ rel: string; text: string }>): void {
  const c = { created: 0, changed: 0, same: 0 }, lines: string[] = [];
  let total = 0, linked = 0;
  updateNodes(ctx, (t) => {
    const reqs = t.read('requirement').map(reqLite), old = new Map(t.read('decision').map((n) => [n.id, n] as const));
    for (const { rel, text } of lists) {
      const r = parseDecisionsList(text, rel, reqs);
      for (const p of r.problems) lines.push(`${p.code} ${oneLine(rel, 100)}${p.line ? `:${p.line}` : ''}${p.ref ? ` ${oneLine(p.ref, 20)}` : ''}`);
      for (const n of r.nodes) {
        const merged = mergeLinks(old.get(n.id), n, 'decision');
        total++; linked += Array.isArray(n.links) ? n.links.length : 0;
        c[t.write('decision', merged)]++;
      }
    }
  });
  ctx.io.out(`ingested ${total} decision(s) from ${lists.length} list(s) (created ${c.created}, changed ${c.changed}, same ${c.same}), ${linked} affects link(s) to criteria`);
  if (lines.length) { ctx.io.outBlock(fenceBlock('ingest-decisions', lines.slice(0, MAX_LINES))); if (lines.length > MAX_LINES) ctx.io.out(`... ${lines.length - MAX_LINES} more`); }
}
