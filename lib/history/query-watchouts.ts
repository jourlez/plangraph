// The watch-outs of a set of repositories and resources (docs/QUERY.md): the warnings of their own instruction files, READMEs and runbooks, and of every
// document that names them, split from the stored text at query time. Bounded; the total says how many there are beside the ones returned.
import { edgesAt, nodeInfo, rowOf, tableOf } from './query-core.ts';
import type { Db } from './query-core.ts';
import { mentionMatcher } from './mentions.ts';
import { isWatchDoc, warningBullets } from './warnings.ts';
import type { Bullet } from './warnings.ts';
import type { Row } from './kinds.ts';
import { baseName } from '../sources/git/paths.ts';

interface Watchout extends Bullet { /** the document, as `<repository> <path>` or the name of an extra file */ doc: string }
export interface Watchouts { items: Watchout[]; total: number }
const SHOWN_WATCHOUTS = 5;
const MAX_TARGETS = 8, MAX_DOCS = 300;

const absolute = (p: string): boolean => /^([A-Za-z]:|[\\/])/.test(p);
/** An extra file with no alias is stored under its path on this machine: only its name is shown. */
const labelOf = (db: Db, d: Row): string => (d.repo === 'local/files' ? (absolute(String(d.path)) ? baseName(String(d.path).replaceAll('\\', '/')) : String(d.path)) : `${nodeInfo(db, String(d.repo)).label ?? String(d.repo)} ${String(d.path)}`);
const rank = (d: Row, own: boolean): number => (d.doc_kind === 'runbook' ? 2 : d.doc_kind === 'readme' ? 3 : own ? 0 : 1);

function ofTarget(db: Db, id: string): Array<Watchout & { rank: number }> {
  const node = nodeInfo(db, id);
  if (node.kind !== 'repo' && node.kind !== 'resource') return [];
  const name = node.label ?? '', named = [{ id, name, type: String(rowOf(db, 'resource', id)?.type ?? '') }];
  const match = node.kind === 'repo' ? mentionMatcher(named, []) : mentionMatcher([], named);
  const own = node.kind === 'repo' ? (db.all(`SELECT json FROM ${tableOf('doc')} WHERE repo = ? AND gone IS NULL AND doc_kind IN ('agent_instructions', 'readme', 'runbook') ORDER BY path LIMIT ?`, id, MAX_DOCS) as Array<{ json: unknown }>).map((r) => JSON.parse(String(r.json)) as Row) : [];
  const others = edgesAt(db, 'to', id, ['mentions'], MAX_DOCS).filter((e) => e.gone === null).map((e) => rowOf(db, 'doc', e.from)).filter((d): d is Row => d !== null && typeof d.gone !== 'string' && d.repo !== id);
  const out: Array<Watchout & { rank: number }> = [];
  for (const [docs, mine] of [[own, true], [others, false]] as const) {
    for (const d of docs) {
      if (!isWatchDoc(d) || typeof d.text !== 'string') continue;
      for (const b of warningBullets(d.text)) {
        // a document of another place is about many things: only what names this one
        if (!mine && !match(`${b.heading} ${b.text}`).has(id) && !b.text.startsWith(`${name}:`)) continue;
        out.push({ ...b, doc: labelOf(db, d), rank: rank(d, mine) + (b.weak ? 4 : 0) });
      }
    }
  }
  return out;
}

/** The first `limit` watch-outs of the targets, taken from each target in turn: one that names a file of the task first, then gotchas and caveats before plain prohibitions, and within each: instruction files, documents that name the target, runbooks, READMEs. */
export function watchouts(db: Db, targets: readonly string[], opts: { files?: readonly string[]; limit?: number } = {}): Watchouts {
  const files = [...new Set((opts.files ?? []).map((f) => baseName(f)).filter((f) => f.includes('.')))];
  const lists = [...new Set(targets)].slice(0, MAX_TARGETS).map((t) => ofTarget(db, t).map((w) => ({ ...w, rank: files.some((f) => w.text.includes(f)) ? w.rank - 10 : w.rank })).sort((a, b) => a.rank - b.rank));
  const items: Watchout[] = [], seen = new Set<string>(), limit = opts.limit ?? SHOWN_WATCHOUTS;
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const w = l[i];
      if (w === undefined || seen.has(w.text)) continue;
      seen.add(w.text);
      if (items.length < limit) items.push({ doc: w.doc, heading: w.heading, text: w.text });
    }
  }
  return { items, total: seen.size };
}
