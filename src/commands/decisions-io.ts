// `ingest docs` for decisions-made lists (ids K1, D3, ...): reads the stored requirements, writes `decision` nodes and their `affects` links
// (why 'decision') under the store lock, prints one summary line and the problem lines inside a fence. The parsing is lib/ingest/decisions.ts.
import { oneLine } from '../../lib/sanitize.ts';
import { updateNodes } from '../../lib/ingest/write.ts';
import { parseDecisionsList, mergeLinks } from '../../lib/ingest/decisions.ts';
import { readDecisionFormat } from '../../lib/ingest/formats.ts';
import { fenceBlock, sayBadConfig } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { Node } from '../../lib/store2/pg.ts';

const PER_CODE = 5;
export const reqLite = (n: Node) => ({ id: n.id, ...(typeof n.ref === 'string' ? { ref: n.ref } : {}), ...(typeof n.source === 'string' ? { source: n.source } : {}), ...(typeof n.text === 'string' ? { text: n.text } : {}), ...(typeof n.scope === 'string' ? { scope: n.scope } : {}), ...(typeof n.status === 'string' ? { status: n.status } : {}) });

export function ingestDecisionLists(ctx: Ctx, lists: ReadonlyArray<{ rel: string; text: string }>): void {
  const c = { created: 0, changed: 0, same: 0 }, lines: string[] = [], { fmt, bad } = readDecisionFormat(ctx.config());
  sayBadConfig(ctx, bad); // once per run: the key name only, the default is used
  let total = 0, linked = 0, withId = 0, linkedNodes = 0, pruned = 0;
  const by = new Map<string, string[]>();
  updateNodes(ctx, (t) => {
    const reqs = t.read('requirement').map(reqLite), old = new Map(t.read('decision').map((n) => [n.id, n] as const));
    for (const { rel, text } of lists) {
      const r = parseDecisionsList(text, rel, reqs, fmt);
      for (const p of r.problems) { const l = by.get(p.code) ?? []; l.push(`${p.code} ${oneLine(rel, 100)}${p.line ? `:${p.line}` : ''}${p.ref ? ` ${oneLine(p.ref, 20)}` : ''}`); by.set(p.code, l); }
      for (const n of r.nodes) {
        const merged = mergeLinks(old.get(n.id), n, 'decision');
        total++; if (typeof n.ref === 'string') withId++;
        const k = Array.isArray(n.links) ? n.links.length : 0; linked += k; if (k) linkedNodes++;
        c[t.write('decision', merged)]++;
      }
      // a generated list is the whole truth about its entries: a node of this list that this read no longer makes (its entry was removed or reworded) goes, with its links
      if (r.generated) { const made = new Set(r.nodes.map((n) => n.id)); for (const o of old.values()) if (o.source === rel && !made.has(o.id)) { t.remove('decision', o.id); pruned++; } }
    }
  });
  const more: string[] = [];
  for (const [code, l] of [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1))) { lines.push(...l.slice(0, PER_CODE)); if (l.length > PER_CODE) more.push(`... ${l.length - PER_CODE} more ${code}`); }
  ctx.io.out(`ingested ${total} decision(s) from ${lists.length} list(s) (created ${c.created}, changed ${c.changed}, same ${c.same}), ${linked} affects link(s) to criteria; with id ${withId}, linked ${linkedNodes}, no link ${total - linkedNodes}${pruned ? `; ${pruned} stale decision(s) removed` : ''}`);
  if (lines.length) ctx.io.outBlock(fenceBlock('ingest-decisions', lines));
  for (const m of more) ctx.io.out(m);
}
