// The envelope of a history row: canonical serialization and the content hash `h` (docs/HISTORY.md, Envelope).
import crypto from 'node:crypto';
import { canonLine } from '../store.ts';
import type { Rec } from '../store.ts';

/** The fields the content hash leaves out: they change when a row is merely seen again, not when its content changes. */
const UNHASHED: readonly string[] = Object.freeze(['seen', 'first_seen', 'h']);

/** One row as its shard line holds it: keys sorted at every depth, no spaces, no trailing newline (the same serialization as the plan tier). */
export const canonicalRow = (row: Readonly<Rec>): string => canonLine(row);

/** `sha256:` plus the hex digest of the canonical JSON of the row without `seen`, `first_seen` and `h`. */
export function contentHash(row: Readonly<Rec>): string {
  const rest: Rec = {};
  for (const k of Object.keys(row)) if (!UNHASHED.includes(k)) rest[k] = row[k];
  return `sha256:${crypto.createHash('sha256').update(canonLine(rest)).digest('hex')}`;
}

/** The canonical text of a shard: the rows sorted by id (plain code-unit order), one line each, LF, and a trailing newline (empty text for no rows). */
export function shardText(rows: readonly Readonly<Rec>[]): string {
  const lines = rows.map((r): [string, string] => [String(r.id), canonLine(r)]);
  lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return lines.length ? `${lines.map((l) => l[1]).join('\n')}\n` : '';
}
