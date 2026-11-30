// `ingest rules FILE...`: rule lists to cross-cutting requirement nodes (lib/ingest/rules.ts), each linked `affects` (why 'rule') to the tasks that
// list a file the rule names. The tasks are read from the stored refs (files listed per ticket), as `ingest trace` reads them.
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { updateNodes } from '../../lib/ingest/write.ts';
import { parseRulesDoc, ticketsTouching } from '../../lib/ingest/rules.ts';
import { mergeLinks } from '../../lib/ingest/decisions.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

const MAX_LINES = 20;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function ingestRules(ctx: Ctx, docs: ReadonlyArray<{ rel: string; text: string }>): number {
  const store = openStore(ctx), [ticketRows, refRows] = store.readKinds(['ticket', 'ref'], { defaults: false });
  const tickets = new Set((ticketRows ?? []).map((t) => str(t.key)).filter(Boolean)), filesByKey = new Map<string, string[]>();
  for (const r of refRows ?? []) { const f = (r as { files?: unknown }).files; if (tickets.has(str(r.key)) && f !== null && typeof f === 'object' && !Array.isArray(f)) filesByKey.set(str(r.key), Object.keys(f as object).sort()); }
  const c = { created: 0, changed: 0, same: 0 }, lines: string[] = [];
  let total = 0, linked = 0;
  updateNodes(ctx, (t) => {
    const old = new Map(t.read('requirement').map((n) => [n.id, n] as const));
    for (const { rel, text } of docs) {
      const r = parseRulesDoc(text, rel);
      for (const p of r.problems) lines.push(`${p.code} ${oneLine(rel, 100)}${p.ref ? ` ${oneLine(p.ref, 20)}` : ''}`);
      for (const n of r.nodes) {
        const was = old.get(n.id), keys = ticketsTouching(r.files.get(n.id) ?? [], filesByKey);
        const next = { ...n, ...(keys.length ? { links: keys.map((to) => ({ rel: 'affects', to, to_type: 'ticket', attrs: { why: 'rule' } })) } : {}) };
        const merged = mergeLinks(was, was && was.status !== 'dropped' && was.status !== undefined ? { ...next, status: was.status } : next, 'rule');
        total++; linked += keys.length;
        c[t.write('requirement', merged)]++;
      }
    }
  });
  ctx.io.out(`rules: ${total} cross-cutting rule(s) (created ${c.created}, changed ${c.changed}, same ${c.same}), ${linked} affects link(s) to tasks`);
  if (lines.length) { ctx.io.outBlock(fenceBlock('ingest-rules', lines.slice(0, MAX_LINES))); if (lines.length > MAX_LINES) ctx.io.out(`... ${lines.length - MAX_LINES} more`); }
  return 0;
}
