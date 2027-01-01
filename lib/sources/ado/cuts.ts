// What was cut from the stored pull requests of one repository, as one `limit` open item. It is read from the rows on record, not from the answers of this
// run: a delta run reads only a few pull requests and would otherwise forget the older cuts. Pure: rows in, an open item or nothing out.
import type { HistoryRowDraft, OpenItemDraft } from '../port.ts';
import type { Caps } from './map.ts';

/** How many pull requests of one kind of cut are named; the count is always the whole number. */
const NAMED = 30;

interface Thread { comments?: ReadonlyArray<{ body?: string }>; more_comments?: number }
interface Row { id: string; comment_count?: number; description?: string; threads?: readonly Thread[]; x?: Record<string, unknown> }

const over = (text: string | undefined, max: number): boolean => (text?.length ?? 0) >= max;
const commentOver = (r: Row, caps: Caps): boolean => r.threads?.some((t) => t.comments?.some((c) => over(c.body, caps.commentChars))) === true;

/** The `x` of a stored row with its cut texts noted, or undefined when none is cut. For a row about to get shorter (a secret removed from it): its length would
 * no longer say that it was cut. */
export function markCuts(row: Readonly<Record<string, unknown>>, caps: Caps): Record<string, unknown> | undefined {
  const r = row as unknown as Row, marks = { ...(commentOver(r, caps) ? { 'ado.comment_text_truncated': true } : {}), ...(over(r.description, caps.descriptionChars) ? { 'ado.description_truncated': true } : {}) };
  return Object.keys(marks).length === 0 ? undefined : { ...r.x, ...marks };
}

export function pullRequestCuts(repoId: string, rows: Iterable<HistoryRowDraft>, caps: Caps): OpenItemDraft | undefined {
  const kinds: ReadonlyArray<readonly [string, (r: Row) => string | boolean]> = [
    ['every thread left out to fit the history file', (r) => (r.comment_count ?? 0) > 0 && !r.threads?.length && `${r.comment_count} comments`],
    [`threads past the first ${caps.threads} left out`, (r) => r.x?.['ado.threads_truncated'] === true && (r.threads?.length ?? 0) > 0 && `${(r.threads ?? []).reduce((n, t) => n + (t.comments?.length ?? 0), 0)} of ${r.comment_count} comments kept`],
    [`comments past the first ${caps.commentsPerThread} of a thread left out`, (r) => r.threads?.some((t) => (t.more_comments ?? 0) > 0) === true],
    [`comment text cut at ${caps.commentChars} characters`, (r) => commentOver(r, caps) || (r.x?.['ado.comment_text_truncated'] === true && (r.threads?.length ?? 0) > 0)],
    [`commits past the first ${caps.commitsPerPr} left out`, (r) => r.x?.['ado.commits_truncated'] === true],
    [`description cut at ${caps.descriptionChars} characters`, (r) => over(r.description, caps.descriptionChars) || r.x?.['ado.description_truncated'] === true],
  ];
  const number = (id: string): number => Number(id.slice(id.lastIndexOf('#') + 1));
  const sorted = ([...rows] as unknown as Row[]).sort((a, b) => number(a.id) - number(b.id));
  const parts = kinds.flatMap(([what, of]) => {
    const found = sorted.flatMap((r) => { const d = of(r); return d === false ? [] : [`#${number(r.id)}${typeof d === 'string' ? ` (${d})` : ''}`]; });
    return found.length === 0 ? [] : [`${what} (${found.length}): ${found.slice(0, NAMED).join(', ')}${found.length > NAMED ? ` and ${found.length - NAMED} more` : ''}`];
  });
  if (parts.length === 0) return undefined;
  return { class: 'limit', subject: `pr-cuts:${repoId}`, text: `Pull requests of ${repoId} are stored cut. ${parts.join('; ')}.`, needs: 'the pull request itself for what was left out, or a larger limit' };
}
