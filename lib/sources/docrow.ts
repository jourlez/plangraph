// The shared document-source seam: what a source that reads documents from a service (Confluence pages today, other document stores next) does with the plain text of one
// document, so every such source writes the same `doc` row and `documents` edges as the docs source (lib/sources/docs/source.ts) does for a file of a clone. Pure: facts and
// text in, a row draft, its edges and the open items out. The text is untrusted data; a secret is removed before the text is stored, and reported.
import { createHash } from 'node:crypto';
import { HISTORY_VERSION, MAX_ROW_BYTES } from '../history/kinds.ts';
import type { HistoryRowDraft, OpenItemDraft } from './port.ts';
import { redactText } from '../secrets/redact.ts';
import type { DocKind } from './docs/classify.ts';
import { ticketKeys } from './git/parse.ts';
import { capBytes } from './git/source.ts';

export interface DocInput {
  /** The repo and path of the doc kind: the id is `<repo>:<path>`. */
  repo: string;
  path: string;
  src: HistoryRowDraft['src'];
  title: string;
  headings: readonly string[];
  /** The whole plain text of the document (before any cap). */
  text: string;
  docKind?: DocKind;
  lastModified?: string;
  /** What the evidence of a `documents` edge points at (a page id, a path). */
  evidenceRef: string;
  /** The tracker name in `work_items` references and edge targets (`jira`), and the project keys that count as tickets (absent: any upper-case key). */
  tracker: string;
  projects?: ReadonlySet<string>;
  /** Bytes of text kept (the row is halved further until it fits the row limit). */
  maxTextBytes: number;
  /** False: keep title, headings and references, no text. */
  keepText?: boolean;
  /** Members of `x` the source adds (namespaced keys). */
  x?: Record<string, unknown>;
}
export interface DocOutput { row: HistoryRowDraft; edges: HistoryRowDraft[]; open: OpenItemDraft[] }

const cmp = (a: string, b: string): number => (a < b ? -1 : 1);

export function docRow(given: DocInput): DocOutput {
  // before the text is hashed or cut: a hash of the text as written would let a guess be checked, and a cut could leave half a secret that no rule knows
  const cleaned = redactText(given.text), i = { ...given, text: cleaned.text };
  const id = `${i.repo}:${i.path}`, open: OpenItemDraft[] = [], x: Record<string, unknown> = { ...(i.x ?? {}) };
  const keys = ticketKeys(i.text, i.projects ? { projects: i.projects } : {}, 50);
  const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'doc', id, src: i.src, repo: i.repo, path: i.path, doc_kind: i.docKind ?? 'other', title: i.title, headings: [...i.headings], size: Buffer.byteLength(i.text) };
  if (i.lastModified !== undefined) row.last_modified = i.lastModified;
  if (keys.length) row.refs = { work_items: keys.map((k) => `${i.tracker}:${k}`) };
  row.h_content = `sha256:${createHash('sha256').update(i.text).digest('hex')}`;
  if (i.keepText !== false) {
    let cap = i.maxTextBytes, t = capBytes(i.text, cap);
    row.text = t.text;
    while (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES && cap > 1024) { cap = Math.floor(cap / 2); t = capBytes(i.text, cap); row.text = t.text; }
    if (t.cut) x['docs.truncated'] = true;
  }
  const hints = [...new Set(cleaned.rules)];
  if (hints.length) { x['docs.secret_hints'] = hints; open.push({ class: 'unverified', subject: id, text: `The text held ${hints.join(', ')}. It was removed before storing.`, needs: 'a person to rotate the value if it is real, and to take it out of the document' }); }
  if (Object.keys(x).length) row.x = x;
  const edges = keys.map((k): HistoryRowDraft => ({ v: HISTORY_VERSION, kind: 'edge', id: `documents|${id}|${i.tracker}:${k}`, src: i.src, type: 'documents', from: id, to: `${i.tracker}:${k}`, evidence: [{ kind: 'doc_text', ref: i.evidenceRef, weight: 1 }], confidence: 'deterministic', confidence_history: [] })).sort((a, b) => cmp(a.id, b.id));
  return { row, edges, open };
}
