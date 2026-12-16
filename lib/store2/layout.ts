// File layout of the entity store (spec 4.0 rule 1): nodes/<kind>/<h2>/<slug>~<h12>.pg. Pure string work, no file system access.
// h12 is the first 12 hex of sha256(exact id) (48 bits: a crafted second id for one file name is out of reach): ids that differ only in case differ in the hash, so their file names differ even on a
// case-insensitive file system. The slug only makes the name readable; it is never parsed back.
import crypto from 'node:crypto';
import path from 'node:path';

/** The history tier's directory (format 4, docs/HISTORY.md): `<root>/history/<kind>/<shard>.jsonl`. Its files are laid out by lib/history/, not by this module (they are sorted JSON Lines shards, not node files). */
export const HISTORY_DIR = 'history';

const KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;
const SLUG_MAX = 60;
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

/** The first 12 hex of sha256(exact id). */
export const idHash = (id: string): string => sha(id).slice(0, 12);

/** The id lower-cased, every character outside [a-z0-9._-] replaced by `_`, at most 60 characters. */
export const slug = (id: string): string => [...id.toLowerCase()].map((c) => (/[a-z0-9._-]/.test(c) ? c : '_')).slice(0, SLUG_MAX).join('');

export function assertKind(kind: string): string {
  if (!KIND_RE.test(kind)) throw new TypeError('kind must be a lower-case word (a-z, 0-9, dash)');
  return kind;
}

/** `<root>/nodes/<kind>/<h2>/<slug>~<h12>.pg`. */
export function nodePath(root: string, kind: string, id: string): string {
  const h = idHash(id);
  return path.join(root, 'nodes', assertKind(kind), h.slice(0, 2), `${slug(id)}~${h}.pg`);
}

const PREFIX: Readonly<Record<string, string>> = { requirement: 'R', decision: 'D', team: 'TEAM' };

/** A new local id: kind prefix plus `minLen` (default 6) hex of sha256(seed), extended by 2 hex per collision (`exists` says an id is taken).
 * The seed is creation input (a source anchor plus its first 40 characters, a source path), never later-edited content.
 * `minLen` is an even number from 6 to 64; a larger one makes a hash collision unlikely without `exists`, so the id does not depend on what is already stored. */
export function newId(kind: string, seed: string, exists: (id: string) => boolean = () => false, minLen = 6): string {
  const prefix = PREFIX[assertKind(kind)] ?? kind.slice(0, 1).toUpperCase(), h = sha(seed);
  if (!Number.isInteger(minLen) || minLen < 6 || minLen > h.length || minLen % 2 !== 0) throw new RangeError('minLen must be an even whole number from 6 to 64');
  for (let len = minLen; len <= h.length; len += 2) { const id = `${prefix}-${h.slice(0, len)}`; if (!exists(id)) return id; }
  throw new Error('no free id for this seed');
}
