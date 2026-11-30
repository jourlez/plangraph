// `ingest errata FILE...`: errata table rows and heuristic conflict candidates to `finding` nodes (lib/ingest/errata.ts), written under the store
// lock. Candidates are leads for the owner: printed with both sides, never resolved here. Document text is untrusted: printed inside a fence.
import { oneLine } from '../../lib/sanitize.ts';
import { updateNodes } from '../../lib/ingest/write.ts';
import { parseErrata } from '../../lib/ingest/errata.ts';
import { mergeLinks } from '../../lib/ingest/decisions.ts';
import { reqLite } from './decisions-io.ts';
import { readDecisionFormat, readErrataFormat } from '../../lib/ingest/formats.ts';
import { fenceBlock, sayBadConfig } from './shared.ts';
import type { Ctx } from '../context.ts';

const MAX_LINES = 30;

export function ingestErrata(ctx: Ctx, docs: ReadonlyArray<{ rel: string; text: string }>, opts: { tablesOnly?: boolean } = {}): number {
  const c = { created: 0, changed: 0, same: 0 }, lines: string[] = [], ids = new Set<string>(), ef = readErrataFormat(ctx.config()), df = readDecisionFormat(ctx.config());
  sayBadConfig(ctx, [...ef.bad, ...df.bad.filter((x) => x === 'BAD_CONFIG decisions.id_pattern' || x === 'BAD_CONFIG decisions')]); // once per run: the key name only, the default is used
  let rows = 0, cands = 0, pruned = 0, gone = 0;
  updateNodes(ctx, (t) => {
    const reqs = t.read('requirement').map(reqLite), decs = t.read('decision').map((n) => ({ id: n.id, ...(typeof n.ref === 'string' ? { ref: n.ref } : {}), ...(typeof n.source === 'string' ? { source: n.source } : {}) }));
    const old = new Map(t.read('finding').map((n) => [n.id, n] as const));
    for (const { rel, text } of docs) {
      const r = parseErrata(text, rel, reqs, decs, { ...opts, format: ef.fmt, decisionFormat: df.fmt });
      rows += r.tableRows; cands += r.candidates.length;
      for (const p of r.problems) lines.push(`${p.code} ${oneLine(rel, 100)}:${p.line}${p.ref ? ` ${oneLine(p.ref, 64)}` : ''}`);
      for (const cd of r.candidates) { const n = r.nodes.find((x) => x.left === `${rel}:${cd.line}`); lines.push(`CANDIDATE ${oneLine(rel, 100)}:${cd.line} ${oneLine(cd.word, 20)} refs ${cd.refs.map((x) => oneLine(x, 40)).join(',')} vs ${oneLine(String(n?.right ?? 'unknown'), 100)} (a lead, not a fact)`); }
      const mine = new Set<string>();
      for (const n of r.nodes) {
        if (ids.has(n.id)) { lines.push(`ID_COLLISION ${oneLine(rel, 100)} ${oneLine(String(n.ref ?? n.left ?? n.id), 64)}: another finding has this id, not written`); continue; }
        ids.add(n.id); mine.add(n.id);
        const was = old.get(n.id), why = n.origin === 'erratum' ? 'erratum' : 'candidate';
        const stale = was?.origin === 'erratum' && was.state === 'candidate'; // 2.3.0 stored table rows as candidate by mistake: they are open
        const merged = mergeLinks(was, was?.state !== undefined && !stale ? { ...n, state: was.state } : n, why);
        c[t.write('finding', merged)]++;
      }
      // an erratum row of this document that the table no longer holds is removed, unless a person moved it out of open/candidate (kept, KEPT_STATE)
      if (!r.problems.some((p) => p.code === 'TOO_LARGE' || p.code === 'ROW_TOO_LONG')) for (const o of old.values()) {
        if (o.origin !== 'erratum' || o.source !== rel || mine.has(o.id) || ids.has(o.id)) continue;
        if (o.state === undefined || o.state === 'open' || o.state === 'candidate') { t.remove('finding', o.id); gone++; }
        else lines.push(`KEPT_STATE ${oneLine(rel, 100)} ${oneLine(String(o.ref ?? o.id), 64)} ${oneLine(String(o.state), 20)}`);
      }
      // a candidate of this document that this run no longer finds (reworded, resolved, id gone) is removed; a finding in any other state, or from a table, stays
      if (!opts.tablesOnly && !r.problems.some((p) => p.code === 'TOO_LARGE')) for (const o of old.values()) if (o.origin === 'heuristic' && o.source === rel && (o.state === 'candidate' || o.state === undefined) && !mine.has(o.id) && !ids.has(o.id)) { t.remove('finding', o.id); pruned++; }
    }
  });
  ctx.io.out(`errata: ${ids.size} finding(s) (created ${c.created}, changed ${c.changed}, same ${c.same}); ${rows} table row(s), ${cands} candidate(s)${pruned ? `, ${pruned} candidate(s) no longer found removed` : ''}${gone ? `, ${gone} erratum row(s) no longer in the table removed` : ''}`);
  if (lines.length) { ctx.io.outBlock(fenceBlock('ingest-errata', lines.slice(0, MAX_LINES))); if (lines.length > MAX_LINES) ctx.io.out(`... ${lines.length - MAX_LINES} more`); }
  if (cands) ctx.io.out('candidates are leads for the owner: nothing was resolved, confirmed or dropped');
  return 0;
}
