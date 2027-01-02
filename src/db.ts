// The SQLite index: schema, build, open. The index is derived from the JSONL text and git-ignored.
// - node:sqlite is loaded on first use (process.getBuiltinModule, synchronous and lazy), never at import time, so commands that do not
//   need the index never touch it, and an old Node gets one ENV error (exit 3) instead of a crash.
// - SQL identifiers come only from constants: the column list of each table is lib/store.ts SCHEMAS[file].order (frozen here); record
//   keys never reach a statement. Fields outside that list are kept, as canonical JSON, in the `extra` column.
// - buildIndex parses every file first. A first or full build writes a temp file beside the index, checks its integrity, and renames it over the old index
//   only when everything loaded; a build on top of a usable index updates that index in place, in one transaction (patchInPlace), so a plan write never rewrites
//   the history tables. Either way a failed build keeps the old index. The same bytes that were parsed are hashed into a source fingerprint
//   (sha256 over the sorted index source files), stored in table index_meta under key source_fingerprint.
// - openIndex({ dir }) recomputes the fingerprint: a mismatch (or an index without one, such as one built by the old bin/plangraph) sets
//   handle.stale = true and turns on PRAGMA query_only.
// - Content integrity: buildIndex also stores a sha256 digest of the index CONTENT (every row of every table, index_meta included except the
//   digest row itself, in a canonical order: primary key, then every column) under index_meta key content_digest. openIndex recomputes it
//   (streaming, one row at a time) and refuses a mismatch as DATA with the `plangraph maintain build` hint, so a row edited directly inside plangraph.sqlite is
//   never served. An index without a digest (an older build) is flagged stale (query-only) and index writes refuse it. The legitimate index
//   writers (whatif --write, schedule-load, stampFingerprint) re-stamp the digest with stampContent before COMMIT. The digest is unkeyed: it
//   detects direct edits, not a forger who recomputes it (docs/CONTRACT.md).
// - Graph data (docs/FORMAT.md section 7): seven more tables (person, sprint, epic, repo, capacity, link, xref) from the graph files, and
//   two views, g_nodes and g_links (lib/graph/views.ts), whose `sql` must be byte-equal to the DDL this build writes. Every column name in the
//   SQL built here is double-quoted (`from` and `to` are SQL keywords). A graph file adds bytes to the source fingerprint only when it is
//   present, so a directory with none keeps its fingerprint.
// - Observations (0.5.0): the table `obs` holds the rows of the uncommitted cache <dir>/cache/<provider>.jsonl (lib/graph/obs.ts CACHE_FILES).
//   A cache file adds bytes to the source fingerprint only when it is present, so a directory without a cache keeps its fingerprint. The table is advisory data, read by no solver.
// - Incremental build: the advisory table source_file(path, size, mtime, hash, ino, ctime) records every source file of the last build. buildIndex compares each
//   file's (size, mtime, ino, ctime) with it and re-hashes only the files that differ (a file whose mtime is within RACY_MS of the old index's own is always re-hashed,
//   as git does for a racy entry). A table built from a changed, new or deleted file is rebuilt (up to PATCH_MAX changed node files are applied as
//   row patches instead); the other tables stay as they are, and an advisory table is rebuilt only when one of its own sources changed. A node written by a
//   command (withTxn) updates its rows and the content stamp in the same command; when the stamp was already stale, the next build is a full one. The result equals
//   a full rebuild (test/index-stays-fresh.test.ts). It reads the files, never git, so it works in and out of a repository and sees unstaged edits and untracked files.
//   Any index writer that changes rows without the text (stampContent) clears source_file, so the next build is a full one. The entity backend fingerprints (path, hash)
//   of its files.
// - ADVISORY_TABLES: tables the solver never reads (source_file, identity, module, requirement, decision, team). The schema check and the
//   content digest ignore them, here and in bin/plangraph-solve (test/solver-contract.test.ts keeps the two lists equal).
// - events/ is no index source: flow state is read from the event text (loadFlow), so a flow write (claim, progress, done) does not stale the index.
// The fingerprint lives in its own table, not in `meta`: `meta` mirrors meta.jsonl and is exported back to text, so a fingerprint row
// there would leak into meta.jsonl (and collide with a user key of the same name).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SCHEMAS, withLock, lockHeld } from '../lib/store.ts';
import type { Schema } from '../lib/store.ts';
import { parseJsonl, readCacheRows, readDataCapped, cacheSha, IngestError, DATA_REFUSALS } from '../lib/jsonl.ts';
import { validators } from '../lib/schema.ts';
import { openStore, kindFile, kindOfFile, rowsText } from '../lib/planstore.ts';
import type { PlanStore } from '../lib/planstore.ts';
import { writeSolverInput, writeSolverConfig, SOLVER_INPUT_DIR } from '../lib/solver-input.ts';
import type { Kind } from '../lib/planstore.ts';
import { loadRaw } from '../lib/store2/nodes.ts';
import { HISTORY_DIR, nodePath } from '../lib/store2/layout.ts';
import { nodeRows, fromExt } from '../lib/store2/entitystore.ts';
import { readFingerprints } from '../lib/store2/fingerprints.ts';
import { GRAPH_FILES, parseGraphFile } from '../lib/graph/files.ts';
import { GRAPH_VIEWS } from '../lib/graph/views.ts';
import { CACHE_FILES, OBS_COLUMNS, obsProblem } from '../lib/graph/obs.ts';
import { parseModuleFacts, MODULE_FILE } from '../lib/history/module-facts.ts';
import { HISTORY_DDL, HISTORY_INDEXES, HISTORY_TABLES, historyKindOfRel, historyTableName, loadHistoryShard, HistoryLoadError } from '../lib/history/tables.ts';
import { readIdentityMap, IDENTITY_FILE } from '../lib/identity.ts';
import { deriveStatuses, newestObservations, reopenedMap, trackerStatusesOf, verifiedMap } from '../lib/status-derive.ts';
import { readProofs, reopenedTaskOf } from '../lib/proof.ts';
import { closedStatuses } from '../lib/frozen.ts';
import { readConfig } from '../lib/model.ts';
import { PlangraphError } from './errors.ts';
import { nodeSupported, floorMessage } from './floor.js';
import type { DatabaseSync, StatementSync, SQLInputValue } from 'node:sqlite';
import { INDEX_BACKOFF_MS, LOCKED_INDEX_BACKOFF_MS, renameReplaceSync, sameFile } from '../lib/platform-fs.ts';

export const INDEX_FILE = 'plangraph.sqlite';
export const NO_PLANGRAPH_MESSAGE = 'no graph directory: run `plangraph setup init`';
export const FINGERPRINT_KEY = 'source_fingerprint';
export const CONTENT_KEY = 'content_digest';
/** SQLite header stamp of every index this tool builds (PRAGMA application_id): 0x504C4752, "PLGR". Fixed for ever; docs/FORMAT.md section 5. */
export const INDEX_APPLICATION_ID = 0x504C4752;
/** The index schema number (PRAGMA user_version): the one place to raise when a table, column or view of the index changes. A different value is refused with a rebuild line: the index is derived. */
export const INDEX_SCHEMA_VERSION = 2;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const IDENT = /^[a-z][a-z0-9_]*$/;
/** Tables the solver does not read: the schema check and the content digest ignore them (bin/plangraph-solve has the same list). */
export const ADVISORY_TABLES: ReadonlySet<string> = new Set(['source_file', 'identity', 'module', 'requirement', 'decision', 'team']);
const SOURCE_FILE_DDL = 'CREATE TABLE source_file(path TEXT PRIMARY KEY, size INTEGER, mtime INTEGER, hash TEXT, ino INTEGER, ctime INTEGER, node TEXT);';
const RACY_MS = 2000;

const OBS_FILE = 'cache/obs'; // the name of the table's source in TABLES; the real files are CACHE_FILES
// [table (a plan kind, or obs), primary key, INTEGER columns, upsert]. learnings and refs are INSERT OR REPLACE (a later line with the same id wins),
// as in bin/plangraph; the other tables refuse a duplicate primary key.
const DEFS: Array<[Kind | 'obs', string[], string[], boolean]> = [
  ['ticket', ['key'], ['sp', 'sprint'], false],
  ['schedule', ['version', 'key'], ['sprint'], false],
  ['edge', ['consumer', 'producer'], ['lag'], false],
  ['evidence', [], [], false],
  ['finding', [], [], false],
  ['meta', ['k'], [], false],
  ['learning', ['id'], [], true],
  ['ref', ['key'], [], true],
  // graph files: nodes keyed per file, links a set (no key), xrefs keyed by the whole reference
  ['person', ['id'], [], false],
  ['sprint', ['n'], ['n'], false],
  ['epic', ['id'], [], false],
  ['repo', ['id'], [], false],
  ['capacity', ['person', 'sprint'], ['sprint', 'sp', 'review_h'], false], // sp and review_h keep INTEGER affinity (a fractional value stays a number, as ticket.sp)
  ['link', [], [], false],
  ['xref', ['type', 'id', 'sys', 'xid'], [], false],
  ['obs', ['sys', 'xid'], [], false], // rows of every cache/<provider>.jsonl; no file of its own, so it is never exported
];
const q = (c: string): string => `"${c}"`; // every column name in SQL is quoted
const toObj = (v: unknown) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
const same = (v: unknown) => v;
/** Per-table record preparation: the record as inserted, and the conversion of each known-column value. */
type Prep = [(r: Record<string, unknown>) => Record<string, unknown>, (v: unknown) => unknown];
// Per-table record preparation, as bin/plangraph does it: tickets..meta store object values as JSON text; learnings and refs get defaults.
// schedule: `version` defaults to `current` (docs/FORMAT.md, lib/model.ts); the default is applied HERE, before the insert, so the index,
// every `version='current'` query and export agree on a row that omits it (export then writes it explicitly).
// Graph tables: a boolean, an object or an array in a known column is stored as canonical JSON text (node:sqlite binds neither), so the same
// object with a different key order is the same text.
const canonConv = (v: unknown): unknown => (v !== null && typeof v === 'object' ? canonJson(v) : typeof v === 'boolean' ? String(v) : v);
const keep = (r: Record<string, unknown>): Record<string, unknown> => r;
const PREP = new Map<string, Prep>([
  ['person', [keep, canonConv]],
  ['link', [keep, canonConv]],
  ['repo', [keep, canonConv]],
  ['obs', [keep, canonConv]],
  ['schedule', [(r) => ({ ...r, version: r.version ?? (SCHEMAS[kindFile('schedule')] as Schema).defaults.version }), toObj]], // a key SCHEMAS literally declares
  ['learning', [(r) => ({ ...r, why: r.why || '', source: r.source || '' }), same]],
  ['ref', [(r) => ({ ...r, plans: JSON.stringify(r.plans || []), files: JSON.stringify(r.files || {}), fp_files: r.fp_files || '', jira_updated: r.jira_updated || '', audited_at: r.audited_at || '' }), same]],
]);

export interface TableSpec { name: string; file: string; columns: readonly string[]; upsert: boolean; known: Set<string>; text: Set<string>; scalar: readonly string[];
  columnList: string; placeholders: string; ddl: string; prep: Prep; order: string }
// Columns whose record values are converted by PREP before the insert (refs.plans is an array, refs.files an object): not scalar-checked.
const PREPPED = new Map([['ref', new Set(['plans', 'files'])], ['person', new Set(['active'])], ['link', new Set(['attrs'])], ['repo', new Set(['langs', 'frameworks', 'cmds', 'entry', 'owners', 'paths'])], ['obs', new Set(['fields', 'links'])]]);
/** The spec of one table: its columns, the DDL and the canonical digest order. `file` is a SCHEMAS key (a plan kind's file), OBS_FILE, or the advisory table name with an explicit column list. */
function makeSpec(name: string, file: string, columns: readonly string[], pk: readonly string[], ints: readonly string[], upsert: boolean, prep: Prep | undefined): Readonly<TableSpec> {
  for (const c of [name, ...columns]) if (!IDENT.test(c) || c === 'extra') throw new Error(`bad identifier in schema: ${c}`);
  const all = [...columns, 'extra'];
  const types = columns.map((c: string) => `${q(c)} ${ints.includes(c) ? 'INTEGER' : 'TEXT'}`);
  return Object.freeze({
    name, file, columns, upsert,
    known: new Set<string>(columns),
    text: new Set<string>(columns.filter((c: string) => !ints.includes(c))),
    scalar: Object.freeze(columns.filter((c: string) => !ints.includes(c) && !PREPPED.get(name)?.has(c))),
    columnList: all.map(q).join(','),
    placeholders: all.map(() => '?').join(','),
    ddl: [...types, '"extra" TEXT', ...(pk.length ? [`PRIMARY KEY(${pk.map(q).join(',')})`] : [])].join(', '),
    prep: prep ?? ([same, toObj] as Prep), // the default preparation pair
    // canonical digest order: the primary key, then every other column (rows that tie on all of them are identical, so order is total)
    order: [...pk, ...all.filter((c) => !pk.includes(c))].map(q).join(','),
  });
}
export const TABLES = new Map<string, Readonly<TableSpec>>(DEFS.map(([name, pk, ints, upsert]) => {
  const file = name === 'obs' ? OBS_FILE : kindFile(name); // a plan table is named by its kind
  const columns = Object.freeze(file === OBS_FILE ? [...OBS_COLUMNS] : [...(SCHEMAS[file] as Schema).order]); // file is one of DEFS' own schema keys
  return [name, makeSpec(name, file, columns, pk, ints, upsert, PREP.get(name))];
}));
Object.freeze(TABLES);
// ---------- the advisory tables (docs/FORMAT.md section 7): plain tables the solver never reads, always rebuilt from their sources ----------
// requirement, decision and team come from the node kinds (the store, unvalidated: `check` reports a bad row), module from
// cache/git.jsonl (its own loader and validator; the file is not in CACHE_FILES, so no `obs` row and no obsProblem), identity from cache/identities.json.
const bool01 = (v: unknown): unknown => (typeof v === 'boolean' ? (v ? 1 : 0) : canonConv(v));
const ADV_DEFS: ReadonlyArray<readonly [string, readonly string[], readonly string[], readonly string[], Prep]> = [
  ['requirement', (SCHEMAS[kindFile('requirement')] as Schema).order, ['id'], [], [keep, canonConv]],
  ['decision', (SCHEMAS[kindFile('decision')] as Schema).order, ['id'], [], [keep, canonConv]],
  ['team', (SCHEMAS[kindFile('team')] as Schema).order, ['id'], [], [keep, canonConv]],
  ['module', ['repo', 'path', 'commits', 'churn', 'authors', 'last', 'coupled', 'hotspot', 'bus1', 'window', 'min_cochange', 'hot_percentile'], ['repo', 'path'], ['commits', 'churn', 'hotspot', 'bus1', 'window', 'min_cochange', 'hot_percentile'], [keep, bool01]],
  ['identity', ['ref', 'person'], ['ref'], [], [keep, canonConv]],
];
const ADVISORY_SPECS: ReadonlyMap<string, Readonly<TableSpec>> = new Map(ADV_DEFS.map(([name, names, pk, ints, prep]) => [name, makeSpec(name, name, Object.freeze([...names]), pk, ints, false, prep)]));
if (ADVISORY_SPECS.size !== ADVISORY_TABLES.size - 1 || [...ADVISORY_SPECS.keys()].some((n) => !ADVISORY_TABLES.has(n))) throw new Error('the advisory table specs and ADVISORY_TABLES differ');
const ADVISORY_DDL = [...ADVISORY_SPECS.values()].map((t) => `CREATE TABLE ${t.name}(${t.ddl});`).join('\n') + '\n' + HISTORY_DDL; // the history tables (one per kind, lib/history/tables.ts) are advisory too: the solver never reads them
const GRAPH_SET: ReadonlySet<string> = new Set([...GRAPH_FILES, ...CACHE_FILES]); // files that add bytes to the fingerprint only when present
const DDL = [...TABLES.values()].map((t) => `CREATE TABLE ${t.name}(${t.ddl});`).join('\n')
  + `\nCREATE INDEX edge_p ON edge(producer); CREATE INDEX ev_k ON evidence(key);\nCREATE TABLE index_meta(k TEXT PRIMARY KEY, v TEXT);\n${SOURCE_FILE_DDL}\n${ADVISORY_DDL}\n`
  + GRAPH_VIEWS.map(([, sql]) => `${sql};`).join('\n');

// ---------- node:sqlite, lazily ----------
let sqlite: typeof import('node:sqlite') | undefined;
/** Load node:sqlite once (the one import line; node:sqlite prints no warning on Node 26). Throws PlangraphError ENV (exit 3) on Node < 26.0. */
export function loadSqlite({ version = process.versions.node }: { version?: string } = {}): typeof import('node:sqlite') {
  if (!nodeSupported(version)) throw new PlangraphError('ENV', floorMessage(version));
  if (sqlite) return sqlite;
  sqlite = process.getBuiltinModule('node:sqlite');
  return sqlite;
}

// ---------- handle ----------
/** A database handle usable with `using`: closes on dispose (idempotent), caches prepared statements by key. */
export class IndexHandle {
  #db: DatabaseSync; #stmts = new Map<string, StatementSync>();
  /** true: the text changed since the build (query_only is on); false: verified fresh; null: not verified. */
  stale: boolean | null = null;
  /** sha256 hex of the text now / of the text the index was built from (null: not verified, or an index without one). The built one is read
   * from the index as stored (index_meta.v of an index without a digest is not verified), so readers convert it with String(). */
  fingerprint: string | null = null; builtFingerprint: unknown = null;
  /** true: built by a plangraph before this table list (0.3.0: the eight v1 tables and no view; 0.4.0: no obs table): answers v1 questions, refuses writes. */
  constructor(db: DatabaseSync) { this.#db = db; }
  get isOpen(): boolean { return this.#db.isOpen; }
  exec(sql: string): void { this.#db.exec(sql); }
  prepare(sql: string): StatementSync { return this.#db.prepare(sql); }
  cached(key: string, sql: string): StatementSync { let s = this.#stmts.get(key); if (!s) { s = this.#db.prepare(sql); this.#stmts.set(key, s); } return s; }
  /** Rows of a query, unchecked (the caller narrows each row it reads). Bound values: node:sqlite refuses an unsupported type at run time. */
  all(sql: string, ...a: unknown[]): unknown[] { return this.cached(sql, sql).all(...(a as SQLInputValue[])); } // node:sqlite refuses an unsupported value at run time
  /** The first row of a query, or undefined; unchecked, as all(). */
  get(sql: string, ...a: unknown[]): unknown { return this.cached(sql, sql).get(...(a as SQLInputValue[])); } // node:sqlite refuses an unsupported value at run time
  close(): void { this.#stmts.clear(); if (this.#db.isOpen) this.#db.close(); }
  [Symbol.dispose]() { this.close(); }
}

// ---------- records ----------
// Canonical JSON (sorted keys, undefined dropped), written by hand so "__proto__" stays a plain key. Same bytes as bin/plangraph canonJson.
const canonJson = (v: unknown): string => (v === null || v === undefined ? 'null' : Array.isArray(v) ? `[${v.map(canonJson).join(',')}]`
  : typeof v === 'object' ? `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v)); // a non-null object: typeof checked
// Known-column values in the constant column order, then the canonical JSON of every field a column cannot give back exactly (null when
// there is none): unknown fields, an explicit null in a known column (NULL there means "absent"), and a number in a TEXT column (the
// column holds its JSON text, e.g. "123", for queries; export restores the number). So build then export is byte-stable.
function rowOf(t: Readonly<TableSpec>, rec: Record<string, unknown>): unknown[] {
  const [pre, conv] = t.prep, r = pre(rec);
  const vals: unknown[] = t.columns.map((c) => (!Object.hasOwn(r, c) ? null : typeof r[c] === 'number' && t.text.has(c) ? JSON.stringify(r[c]) : conv(r[c])));
  const rest: Record<string, unknown> = Object.create(null); let any = false;
  for (const k of Object.keys(r)) {
    if (r[k] === undefined || (t.known.has(k) && !(r[k] === null || (typeof r[k] === 'number' && t.text.has(k))))) continue;
    Object.defineProperty(rest, k, { value: r[k], enumerable: true, writable: true, configurable: true }); any = true;
  }
  vals.push(any ? canonJson(rest) : null);
  return vals;
}
// A known TEXT column holds a string or a number (or null / absent); anything else is a data error at file:line, naming the field only.
const scalarCheck = (t: Readonly<TableSpec>) => (r: Record<string, unknown>): string | null => {
  for (const c of t.scalar) { const v = r[c]; if (Object.hasOwn(r, c) && v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number') return `"${c}" must be a string or a number`; }
  return null;
};
const validatorOf = (t: Readonly<TableSpec>): ((r: Record<string, unknown>) => string | null) => { const v = Object.hasOwn(validators, t.file) ? validators[t.file] : null, sc = scalarCheck(t); return (r) => (v ? v(r) : null) || sc(r); };

// ---------- sources and fingerprint ----------
/** A plain source file (a cache file): capped, regular files only, null when missing. */
function readPlain(dir: string, f: string): string | null {
  // A source file is a regular file inside the graph directory: a symlink (even to a file outside the repo) is refused before any read.
  if (f.startsWith('cache/')) { let c = null; try { c = fs.lstatSync(path.join(dir, 'cache')); } catch { /* no cache */ } if (c?.isSymbolicLink()) throw new IngestError('cache: is a symlink, not a directory'); } // the cache directory itself is never followed
  let st = null; try { st = fs.lstatSync(path.join(dir, f)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } // fs throws errno errors
  if (st?.isSymbolicLink()) throw new IngestError(`${f}: is a symlink, not a regular file`);
  try { return readDataCapped(path.join(dir, f), MAX_SOURCE_BYTES); } // O_NOFOLLOW + dev/ino check: no swap after the lstat
  catch (e) { // fs errno errors and readDataCapped's coded refusals
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; // fs and the readers throw errno-style errors with a code
    if (DATA_REFUSALS.has((e as { code: string }).code)) throw new IngestError(`${f}: ${(e as Error).message}`); // a missing code is simply not in the set
    throw e;
  }
}
const sha = (b: string | Buffer): string => crypto.createHash('sha256').update(b).digest('hex');
/** Table builders and the file hash, as one object so a test can spy on them: rows(t, textOf) is the one place a table's rows are built from text;
 * hash(abs) is the one place a source file is read for the change check. */
export const builders = {
  rows(t: Readonly<TableSpec>, textOf: (file: string) => string | null, dir = ''): readonly Record<string, unknown>[] {
    return t.file === OBS_FILE ? obsRows(dir) : GRAPH_SET.has(t.file) ? graphRows(t, textOf(t.file) ?? '') : parseJsonl(textOf(t.file) ?? '', t.file, { validate: validatorOf(t) });
  },
  /** sha256 of one source file (capped, never through a symlink). A file that cannot be read hashes to its refusal code: a change of state is a change. */
  hash(abs: string): string {
    try { return path.basename(path.dirname(abs)) === 'cache' && abs.endsWith('.jsonl') ? cacheSha(abs) : sha(readDataCapped(abs, MAX_SOURCE_BYTES)); } catch (e) { return `unreadable:${(e as { code?: string }).code ?? 'ERR'}`; } // fs errno errors and readDataCapped's coded refusals
  },
};

// ---------- the source file table (advisory) ----------
interface SrcRow { size: number; mtime: number; hash: string; ino: number; ctime: number; node: string | null }
type SrcMap = Map<string, SrcRow>;
/** What the last build recorded: the rows of source_file and the index file's own modification time (the racy-entry bound). */
interface Prior { rows: SrcMap; indexMtime: number }
// the node directories that are index sources (open items are read from the store directly and are not in the fingerprint, as open-items.jsonl never was)
const NODE_DIRS = ['ticket', 'person', 'sprint', 'epic', 'repo', 'requirement', 'decision', 'team', 'ext'];
/** Source files that feed only advisory tables (cache/git.jsonl is not in CACHE_FILES, so it never makes an `obs` row). */
const ADVISORY_FILES = [MODULE_FILE, IDENTITY_FILE];
const isAdvisorySource = (rel: string): boolean => rel.startsWith('nodes/requirement/') || rel.startsWith('nodes/decision/') || rel.startsWith('nodes/team/') || ADVISORY_FILES.includes(rel);
const RUN_DIRS: Readonly<Record<string, string>> = { evidence: 'evidence', findings: 'finding', learnings: 'learning' };
// the tables built from each node directory (a link or xref table reads every directory that can hold a source node)
const NODE_TABLES: Readonly<Record<string, readonly string[]>> = {
  ticket: ['ticket', 'edge', 'ref', 'link', 'xref'], person: ['person', 'capacity', 'link', 'xref'], sprint: ['sprint', 'link', 'xref'], epic: ['epic', 'ref', 'link', 'xref'],
  repo: ['repo', 'link', 'xref'], ext: ['link', 'xref'], requirement: ['link', 'xref'], decision: ['link', 'xref'], team: ['link', 'xref'],
};
/** The tables built from a source file of either layout (an old-layout file name, an entity path, a cache file). */
function tablesOf(rel: string): readonly string[] {
  const kind = kindOfFile(rel);
  if (kind) return [kind];
  const [top, sub] = rel.split('/');
  if (top === 'cache') return ['obs'];
  if (top === 'nodes') return NODE_TABLES[sub as string] ?? [];
  if (top === 'schedules') return ['schedule'];
  if (top === 'runs') return sub === 'fingerprints' ? ['ref', 'ticket'] : RUN_DIRS[sub as string] ? [RUN_DIRS[sub as string] as string] : [];
  return [];
}
/** The source files of an entity graph directory (relative, '/'-separated, sorted): node, schedule and run files, meta.jsonl and the cache files. A symlink is listed
 * (it is refused when read, and a change of state is a change). events/ is not a source: no table is built from it, so a flow write leaves the index fresh. */
function entityFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, take: (name: string) => boolean) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; } // a missing directory has no files
    for (const e of ents) { const r = `${rel}/${e.name}`; if (e.isDirectory()) walk(r, take); else if (e.isSymbolicLink() || take(e.name)) out.push(r); }
  };
  for (const k of NODE_DIRS) walk(`nodes/${k}`, (n) => n.endsWith('.pg'));
  walk('schedules', (n) => n.endsWith('.jsonl') || n === 'CURRENT');
  walk('history', (n) => n.endsWith('.jsonl')); // the history shards (format 4, docs/HISTORY.md): a source of the h_<kind> tables, loaded and replaced one shard at a time
  walk('runs/fingerprints', (n) => n.endsWith('.jsonl')); // the volatile stamps of ticket and epic nodes: a source of the ref and ticket tables
  for (const k of Object.keys(RUN_DIRS)) walk(`runs/${k}`, (n) => n.endsWith('.jsonl'));
  for (const f of ['meta.jsonl', ...CACHE_FILES, ...ADVISORY_FILES]) { try { fs.lstatSync(path.join(dir, f)); out.push(f); } catch { /* absent */ } }
  return out.sort();
}
/** (size, mtime, ino, ctime, hash) of every source file of an entity directory. A file whose (size, mtime, ino, ctime) equal the prior row's, and whose mtime is older
 * than racyBefore, keeps the prior hash without being read; every other file is hashed. An edit that restores the mtime (touch -r, rsync -t, tar) still moves the ctime. */
/** The file index as a number SQLite can hand back: an NTFS file index is 64 bits (a sequence number in the high bits) and a value past 2^53 makes node:sqlite throw on read, so the low 52 bits are kept. The value only has to be stable for one unchanged file. */
const inoOf = (st: fs.Stats): number => Number(BigInt(st.ino) & 0xFFFFFFFFFFFFFn);
function scanEntity(dir: string, prior: SrcMap | null, racyBefore: number): SrcMap {
  const out: SrcMap = new Map();
  for (const rel of entityFiles(dir)) {
    const abs = path.join(dir, rel);
    let st: fs.Stats; try { st = fs.lstatSync(abs); } catch { continue; } // gone since the walk: a deleted file
    const size = st.size, mtime = Math.trunc(st.mtimeMs), ino = inoOf(st), ctime = Math.trunc(st.ctimeMs), was = prior?.get(rel);
    const same = was && was.size === size && was.mtime === mtime && was.ino === ino && was.ctime === ctime && mtime < racyBefore;
    out.set(rel, { size, mtime, ino, ctime, hash: same ? was.hash : builders.hash(abs), node: same ? (was.node ?? null) : null });
  }
  return out;
}
const fingerprintFiles = (files: SrcMap): string => {
  const h = crypto.createHash('sha256'); h.update('entity\0');
  for (const rel of [...files.keys()].sort()) h.update(`${rel}\0${(files.get(rel) as SrcRow).hash}\0`);
  return h.digest('hex');
};
/** What an open index recorded in source_file, or null (no table, no rows, unreadable). */
function priorOf(h: IndexHandle, file: string): Prior | null {
  try {
    if (!h.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='source_file'")) return null;
    const rows: SrcMap = new Map();
    for (const r of h.all('SELECT path, size, mtime, hash, ino, ctime, node FROM source_file') as Array<{ path: string; size: number; mtime: number; hash: string; ino: number; ctime: number; node: string | null }>) rows.set(r.path, { size: r.size, mtime: r.mtime, hash: r.hash, ino: r.ino, ctime: r.ctime, node: r.node }); // the columns this SELECT names
    return rows.size ? { rows, indexMtime: fs.lstatSync(file).mtimeMs } : null;
  } catch { return null; }
}
/** The recorded source files of the index at `file`, when it is usable as the base of an incremental build: a current schema, its digest intact, rows recorded. */
function loadPrior(file: string): Prior | null {
  try { using h = openIndex(file, { wait: false }); return priorOf(h, file); } catch { return null; } // any refusal: a full build
}

/** sha256 (hex) over the sorted index source files of dir: name, byte length and bytes of each; a missing file differs from an empty one.
 * An entity directory: over the (path, hash) of its source files; prior (what the index recorded) saves reading the files whose (size, mtime) did not change. */
export function sourceFingerprint(dir: string, prior: Prior | null = null): string {
  return fingerprintFiles(scanEntity(dir, prior?.rows ?? null, prior ? prior.indexMtime - RACY_MS : -Infinity));
}

// ---------- content digest ----------
// sha256 over every table in the fixed TABLES order, then index_meta without the digest row: per table its name, then one SQLite json_array
// per row (a TEXT '3' and an INTEGER 3 differ; JSON escapes newlines, so the row separator is unambiguous; a BLOB, which json_array refuses,
// makes the digest fail, which openIndex treats as a mismatch). Rows are streamed and hashed in 64 KiB batches, so memory stays flat on a
// large index; the ORDER BY makes the digest independent of physical row order (VACUUM). SQL text comes only from the frozen table specs.
// Cost (docs/CONTRACT.md): about 5 ms at 1,400 tickets and 0.4 s at 100,000 tickets (533k rows) on the dev machine; a full digest, no sampling.
export function contentDigest(h: IndexHandle): string {
  const tables = [...TABLES.values()].filter((t) => !ADVISORY_TABLES.has(t.name)); // advisory tables are never part of the digest
  const hash = crypto.createHash('sha256');
  const feed = (name: string, sql: string, args: SQLInputValue[]) => {
    let buf = `${name}\0`;
    const st = h.prepare(sql); st.setReturnArrays(true);
    for (const row of st.iterate(...args)) { buf += `${row[0]}\n`; if (buf.length > 65536) { hash.update(buf); buf = ''; } }
    hash.update(buf);
  };
  for (const t of tables) feed(t.name, `SELECT json_array(${t.columnList}) FROM ${t.name} ORDER BY ${t.order}`, []);
  feed('index_meta', 'SELECT json_array(k, v) FROM index_meta WHERE k <> ? ORDER BY k, v', [CONTENT_KEY]);
  return hash.digest('hex');
}
function stampDigest(h: IndexHandle): string {
  const digest = contentDigest(h);
  h.prepare('INSERT OR REPLACE INTO index_meta(k, v) VALUES(?, ?)').run(CONTENT_KEY, digest);
  return digest;
}
/** Store the content digest of the index as it is now (inside the caller's transaction, before COMMIT). Returns it. The caller changed rows without the text, so
 * what source_file recorded no longer describes the index: it is cleared, and the next build is a full one. */
export function stampContent(h: IndexHandle): string {
  if (h.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='source_file'")) h.exec('DELETE FROM source_file'); // an index of an earlier build has none
  return stampDigest(h);
}

/** The rows of one index table as the objects the text holds: NULL columns left out, the `extra` JSON merged back (`__proto__` stays a plain key). */
export function indexRows(d: IndexHandle, table: string, order: string): Array<Record<string, unknown>> {
  return (d.all(`SELECT * FROM ${table} ORDER BY ${order}`) as Array<Record<string, unknown>>).map((row) => {
    const { extra, ...known } = row; const r: Record<string, unknown> = Object.create(null); // null-prototype: a stored "__proto__" key stays a plain key
    for (const [k, v] of Object.entries(known)) if (v !== null) r[k] = v;
    if (extra != null) { const o = JSON.parse(extra as string); for (const k of Object.keys(o)) Object.defineProperty(r, k, { value: o[k], enumerable: true, writable: true, configurable: true }); }
    return r;
  });
}

// ---------- build ----------
export const TEMP_MAX_AGE_MS = 10 * 60 * 1000;
// Is the process with this pid alive? kill(pid, 0) sends nothing: ESRCH means gone, EPERM means alive but not ours.
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } // process.kill throws errno errors
}
/** Remove leftovers of crashed builds: `<index>.tmp-<pid>` files (and their `-journal`) that are older than TEMP_MAX_AGE_MS or whose pid is dead (or is
 * this process: a build runs synchronously, so a temp file with our own pid is a leftover). A fresh temp file of another live build
 * is never touched, so two concurrent builds cannot delete each other's work. Only regular files with this exact prefix are removed. */
export function removeStaleTemps(where: string, prefix: string, now: number = Date.now()): void {
  for (const f of fs.readdirSync(where)) {
    if (!f.startsWith(prefix)) continue;
    const p = path.join(where, f); let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    const tail = f.slice(prefix.length), lead = /^(\d{1,10})(?:-journal)?$/.exec(tail), pid = lead ? Number(lead[1]) : NaN; // `<pid>` and the `<pid>-journal` a crashed build left beside it
    const old = now - st.mtimeMs > TEMP_MAX_AGE_MS;
    const dead = Number.isSafeInteger(pid) && pid > 0 && (pid === process.pid || !pidAlive(pid));
    if (old || dead) fs.rmSync(p, { force: true });
  }
}

// ---------- SQLite sidecars ----------
// SQLite keeps a rollback journal (`<db>-journal`) or WAL files (`<db>-wal`, `<db>-shm`) beside a database. A HOT journal found at open is
// replayed into the database on the first read-write open (and makes every read-only open fail), whatever database it came from: a planted
// or committed `plangraph.sqlite-journal` could turn a freshly built index into an attacker's copy with a valid digest. plangraph never uses WAL and
// its own writes (journal_mode DELETE) remove their journal on commit, so a sidecar beside the index is never legitimate when an index
// command starts: openIndex refuses it (DATA, `plangraph maintain build`) before SQLite sees the file, and buildIndex removes regular ones (they belong to
// a prior or foreign index and must never be replayed) and refuses a symlink or non-file (REFUSED: removing it is left to a person).
export const SIDECARS = Object.freeze(['-journal', '-wal', '-shm']);
/** Existing sidecars of `base` as [path, lstat]. */
export function sidecarsOf(base: string): Array<[string, fs.Stats]> {
  const found: Array<[string, fs.Stats]> = [];
  for (const s of SIDECARS) {
    let st = null; try { st = fs.lstatSync(base + s); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e; } // fs throws errno errors
    if (st) found.push([base + s, st]);
  }
  return found;
}
/** Refuse (REFUSED) a sidecar of `base` that is not a regular file; with remove, delete the regular ones (unlink: a symlink swapped in after
 * the lstat is removed itself, never followed). */
function clearSidecars(base: string, remove: boolean): void {
  for (const [p, st] of sidecarsOf(base)) {
    if (!st.isFile()) throw new PlangraphError('REFUSED', `refusing to build the index: ${path.basename(p)} is ${st.isSymbolicLink() ? 'a symlink' : 'not a regular file'}; remove it by hand, then run \`plangraph maintain build\``);
    if (remove) fs.rmSync(p, { force: true });
  }
}

/** Milliseconds a connection waits for another one's lock on the index (a reader for a commit in progress, the in-place update for a query in progress). */
const BUSY_MS = 5000;
/** The waits of a reader that finds a journal beside the index while a build is running. */
const WRITER_WAIT_MS: readonly number[] = Object.freeze([20, 40, 80, 160, 300, 600, 1000, 1000]);
const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** Is a build of the index at `file` running? Its lock is `.txn/index-build.lock` beside the index (buildIndex). */
const buildLockHeld = (file: string): boolean => lockHeld(path.join(path.dirname(file), '.txn', 'index-build.lock'));

// The INSERT of one table: built only from the frozen table spec and the verb, never from a record (no record parameter).
const insertSql = (t: Readonly<TableSpec>, verb = 'INSERT') => `${verb} INTO ${t.name}(${t.columnList}) VALUES(${t.placeholders})`;

/** The rows of a graph file: one reader (parseGraphFile: shapes, grammars, duplicate keys), then the column-type check every table gets. */
function graphRows(t: Readonly<TableSpec>, text: string): readonly Record<string, unknown>[] {
  const recs = parseGraphFile(t.file, text), sc = scalarCheck(t);
  recs.forEach((r, i) => { const m = sc(r); if (m) throw new IngestError(`${t.file}: record ${i + 1}: ${m}`); });
  return recs;
}

/** The rows of every cache file, in file order; each row is checked like any input (obsProblem), a duplicate sys+xid is refused by the table's key. */
function obsRows(dir: string): readonly Record<string, unknown>[] {
  let c = null; try { c = fs.lstatSync(path.join(dir, 'cache')); } catch { /* no cache */ }
  if (c?.isSymbolicLink()) throw new IngestError('cache: is a symlink, not a directory'); // the cache directory itself is never followed
  return CACHE_FILES.flatMap((f) => readCacheRows(path.join(dir, f), f, { validate: obsProblem }));
}

/** The rows of every advisory table, from their sources, sorted for a stable build. A requirement, decision or team row is taken as stored (`plangraph check` reports a bad one). */
function advisoryRows(dir: string, store: PlanStore, textOf: (file: string) => string | null): Map<string, readonly Record<string, unknown>[]> {
  const out = new Map<string, readonly Record<string, unknown>[]>();
  for (const k of ['requirement', 'decision', 'team'] as const) out.set(k, store.readKind(k, { defaults: false }));
  out.set('module', parseModuleFacts(textOf(MODULE_FILE) ?? '') as unknown as Record<string, unknown>[]);
  let byRef: Record<string, string>;
  try { byRef = readIdentityMap(dir).byRef; } catch (e) { throw new IngestError(`${IDENTITY_FILE}: ${(e as Error).message}`); } // a malformed map is a data error naming the file
  out.set('identity', Object.keys(byRef).sort().map((ref) => ({ ref, person: byRef[ref] })));
  return out;
}

/** What an index holds, read back for a build that had nothing to do. */
function summaryOf(h: IndexHandle): { counts: Record<string, number>; fingerprint: string; digest: string } {
  const counts: Record<string, number> = {};
  for (const t of TABLES.values()) counts[t.name] = (h.get(`SELECT COUNT(*) c FROM ${t.name}`) as { c: number }).c; // COUNT(*) always returns one row
  const meta = (k: string) => String((h.get('SELECT v FROM index_meta WHERE k=?', k) as { v: unknown }).v); // both rows exist in a verified index
  return { counts, fingerprint: meta(FINGERPRINT_KEY), digest: meta(CONTENT_KEY) };
}

const NODE_FILE = /^nodes\/([a-z][a-z0-9-]*)\/[0-9a-f]{2}\/[^/]+\.pg$/;
const PATCH_MAX = 1000; // more changed node files than this: the tables are rebuilt whole
const BIG_HISTORY = 4 * 1024 * 1024; // history shard bytes to load from which a new index file uses large pages
interface Touched { dir: string; id: string; rows: Partial<Record<Kind, Record<string, unknown>[]>> | null }
interface PatchPlan { touched: Touched[] }
const dirOfNode = (rel: string): string | null => { const m = NODE_FILE.exec(rel); return m && NODE_DIRS.includes(m[1] as string) ? (m[1] as string) : null; };
/** The changed node files as row patches, or null when the whole-table rule must apply (nothing to patch, too many files, a deleted file whose id was
 * not recorded, a damaged or misplaced file: the whole-table path skips such a file the same way and `check` reports it). */
function planPatch(dir: string, scan: SrcMap, prior: SrcMap, max: number): PatchPlan | null {
  const fp = readFingerprints(dir); // the stamps of every ticket and epic, read once
  const changed = [...scan].filter(([rel, r]) => prior.get(rel)?.hash !== r.hash).map(([rel]) => rel).filter((rel) => dirOfNode(rel) !== null);
  const gone = [...prior.keys()].filter((rel) => !scan.has(rel) && dirOfNode(rel) !== null);
  if (!changed.length && !gone.length) return null;
  if (changed.length + gone.length > max) return null;
  const touched: Touched[] = [];
  for (const rel of gone) { const id = prior.get(rel)?.node; if (id == null) return null; touched.push({ dir: dirOfNode(rel) as string, id, rows: null }); }
  for (const rel of changed) {
    const abs = path.join(dir, rel), d = dirOfNode(rel) as string, r = loadRaw(dir, abs);
    if ('problem' in r || abs !== nodePath(dir, d, r.node.id)) return null;
    touched.push({ dir: d, id: r.node.id, rows: nodeRows(d, r.node, fp) });
    (scan.get(rel) as SrcRow).node = r.node.id;
  }
  return { touched };
}
// The rows of each table that a touched node owns: constants, never built from a row. The in-place update deletes these rows and inserts the node's new ones.
const OWNED: Readonly<Record<string, string>> = Object.freeze({
  ticket: `x.dir = 'ticket' AND x.id = t."key"`, edge: `x.dir = 'ticket' AND x.id = t."consumer"`, ref: `x.dir IN ('ticket', 'epic') AND x.id = t."key"`,
  person: `x.dir = 'person' AND x.id = t."id"`, capacity: `x.dir = 'person' AND x.id = t."person"`, sprint: `x.dir = 'sprint' AND x.id = CAST(t."n" AS TEXT)`,
  epic: `x.dir = 'epic' AND x.id = t."id"`, repo: `x.dir = 'repo' AND x.id = t."id"`,
  requirement: `x.dir = 'requirement' AND x.id = t."id"`, decision: `x.dir = 'decision' AND x.id = t."id"`, team: `x.dir = 'team' AND x.id = t."id"`,
  link: `x.tp = t."from_type" AND x.id = t."from"`, xref: `x.tp = t."type" AND x.id = t."id"`,
});
const SOLVER_ORDER: Readonly<Record<'ticket' | 'edge' | 'sprint', string>> = { ticket: 'key', edge: 'consumer,producer', sprint: 'n' };

/** Build the index for ctx.dir into `file` (default <dir>/plangraph.sqlite). Throws IngestError on bad data, keeping the old index.
 * incremental (default): when the old index is usable (a current schema, an intact digest, source_file rows), only the tables built from a source file whose
 * hash changed, that is new or that is gone are rebuilt, in place (patchInPlace); the rest stays as it is. The result equals a full rebuild. `rebuilt` names the tables built from text. */
function buildIndexUnlocked(ctx: { dir: string }, opts: { file?: string; now?: number; incremental?: boolean; patchMax?: number; swapBackoff?: readonly number[] } = {}): { file: string; counts: Record<string, number>; fingerprint: string; digest: string; rebuilt: string[]; patched: number; history: { shards: number; rows: number } } {
  const { file = path.join(ctx.dir, INDEX_FILE), now = Date.now(), incremental = true, patchMax = PATCH_MAX, swapBackoff = INDEX_BACKOFF_MS } = opts;
  let st = null;
  try { st = fs.statSync(ctx.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e; } // fs throws errno errors
  if (!st?.isDirectory()) throw new PlangraphError('NO_PLANGRAPH', 'no graph directory', { hint: 'run `plangraph setup init` first' });
  const { DatabaseSync } = loadSqlite();
  removeStaleTemps(path.dirname(file), `${path.basename(file)}.tmp-`, now);
  clearSidecars(file, false); // fail fast on a symlinked or non-file sidecar; regular ones are removed only right before the rename
  const prior = incremental ? loadPrior(file) : null;
  const store = openStore({ dir: ctx.dir, root: ctx.dir }), read = new Map<string, string | null>();
  const scan = scanEntity(ctx.dir, prior?.rows ?? null, prior ? prior.indexMtime - RACY_MS : -Infinity), fingerprint = fingerprintFiles(scan);
  const textOf = (f: string): string | null => { if (!read.has(f)) { const kind = kindOfFile(f); read.set(f, kind ? store.readSource(kind, MAX_SOURCE_BYTES) : readPlain(ctx.dir, f)); } return read.get(f) ?? null; };
  // which tables are built from text: all, or those of a file that is new, gone or whose hash differs from the recorded one
  const dirty = new Set<string>(), patch = prior ? planPatch(ctx.dir, scan, prior.rows, patchMax) : null; // patch: the changed node files as row patches (their tables are not rebuilt whole)
  let advChanged = !prior; // a source of an advisory table that is new, gone or different; an index with no such table is rebuilt too
  if (prior) { try { using h = openIndex(file); const has = (n: string) => Boolean(h.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?", n)); advChanged = [...ADVISORY_SPECS.keys()].some((n) => !has(n)); } catch { advChanged = true; } }
  if (!prior) for (const n of TABLES.keys()) dirty.add(n);
  else {
    for (const [rel, r] of scan) if (prior.rows.get(rel)?.hash !== r.hash && !(patch && dirOfNode(rel))) { for (const n of tablesOf(rel)) dirty.add(n); if (isAdvisorySource(rel)) advChanged = true; }
    for (const rel of prior.rows.keys()) if (!scan.has(rel) && !(patch && dirOfNode(rel))) { for (const n of tablesOf(rel)) dirty.add(n); if (isAdvisorySource(rel)) advChanged = true; }
    const unchanged = !patch && !dirty.size && !advChanged && prior.rows.size === scan.size && [...scan].every(([rel, r]) => prior.rows.get(rel)?.size === r.size && prior.rows.get(rel)?.mtime === r.mtime && prior.rows.get(rel)?.ino === r.ino && prior.rows.get(rel)?.ctime === r.ctime);
    if (unchanged) { // nothing to do: the index stays as it is (leftovers at this build's own temp name are still cleared, or refused if a symlink)
      const own = `${file}.tmp-${process.pid}`;
      try { fs.lstatSync(own); throw new PlangraphError('REFUSED', 'refusing to build the index: its temp path already exists and was not created by this build'); } // removeStaleTemps took a leftover regular file: what is still here is a symlink or a late file
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } // fs errno errors; the refusal above carries no errno code
      clearSidecars(own, true);
      using h = openIndex(file);
      const sum = summaryOf(h);
      if (sum.fingerprint === fingerprint) { try { const t = new Date(now); fs.utimesSync(file, t, t); } catch { /* read-only index: the answer is the same, the stamp stays */ } /* the build just verified the index against the text: say so, or a source outside the fingerprint (open items) stays "newer than the index" for ever (forecast's STALE warning) */ if (fs.existsSync(path.join(ctx.dir, SOLVER_INPUT_DIR, 'tickets.jsonl'))) writeSolverConfig(ctx.dir); else writeSolverInput(ctx.dir); return { file, ...sum, rebuilt: [], patched: 0, history: { shards: 0, rows: 0 } }; }
    }
  }
  // the history shards (docs/HISTORY.md) are loaded one file at a time: a shard that is new or whose hash differs is reloaded, one that is gone is dropped, every other row stays
  const histLoad = [...scan].filter(([rel, r]) => historyKindOfRel(rel) !== null && (!prior || prior.rows.get(rel)?.hash !== r.hash)).map(([rel]) => rel).sort();
  const histDrop = prior ? [...prior.rows.keys()].filter((rel) => historyKindOfRel(rel) !== null && !scan.has(rel)) : [];
  const histBytes = histLoad.reduce((n, rel) => n + (scan.get(rel)?.size ?? 0), 0);
  // parse everything before touching the database
  const rows = [...TABLES.values()].filter((t) => dirty.has(t.name)).map((t) => ([t, builders.rows(t, textOf, ctx.dir)] as const));
  const advisory = advChanged ? advisoryRows(ctx.dir, store, textOf) : new Map<string, readonly Record<string, unknown>[]>(); // parsed before the database is touched too
  // A usable old index is updated in place, in one transaction: the rows of a changed node, the tables of a changed file and the rows of a changed or gone history shard are replaced, every other
  // row stays where it is (a plan write never rewrites the history tables). A failure rolls back and keeps the old index. Only a first build, a full build and a rebuild after a refusal write a new file.
  if (prior) {
    try { return patchInPlace(ctx.dir, file, { scan, prior: prior.rows, fingerprint, patch, dirty, rows, advisory, histLoad, histDrop, store }); }
    catch (e) { if (e instanceof IngestError) throw e; } // bad data is reported and the old index stays; anything else (a table of another shape, a reader that never lets go) is answered by a full build
    return buildIndexUnlocked(ctx, { ...opts, incremental: false });
  }
  const tmp = `${file}.tmp-${process.pid}`;
  // The temp path is created HERE, exclusively and without following a symlink, before SQLite opens it. removeStaleTemps above already
  // unlinked a REGULAR file at this name (our own pid: a leftover of a crashed build); a symlink or other non-file there, or any file that
  // appears at the name after that, is refused and left alone, never written through. Its dev/ino is checked again before the rename. The descriptor stays
  // open until the rename is done: while it is open the inode cannot be freed, so no file created at that path meanwhile (even after a delete;
  // ext4 reuses a freed inode number at once) can have its number, and the dev/ino check is a guarantee. It is closed only after SQLite closed
  // its own (closing any descriptor of a file drops the process's POSIX locks on it, which SQLite holds while it is open).
  let mine: fs.Stats, tfd: number, tfdOpen = true;
  const closeTemp = (): void => { if (tfdOpen) { tfdOpen = false; fs.closeSync(tfd); } }; // once: the failure path may close it before the file is removed
  try { tfd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600); mine = fs.fstatSync(tfd); }
  catch (e) { // fs throws errno errors
    if ((e as NodeJS.ErrnoException).code === 'EEXIST' || (e as NodeJS.ErrnoException).code === 'ELOOP') throw new PlangraphError('REFUSED', 'refusing to build the index: its temp path already exists and was not created by this build'); // fs and the readers throw errno-style errors with a code
    throw e;
  }
  try {
    const counts: Record<string, number> = {}, hist = { shards: 0, rows: 0 }; let digest = '';
    clearSidecars(tmp, true); // a leftover journal at the temp name would be replayed into the build
    {
      using h = new IndexHandle(new DatabaseSync(tmp));
      // journal_mode OFF, set before the first write: SQLite creates no journal (and no WAL) for the temp file at all, so none can be renamed
      // or replayed onto the final name; the build is all-or-nothing anyway (a failed build deletes the temp file).
      h.exec('PRAGMA journal_mode=OFF'); if (histBytes >= BIG_HISTORY) h.exec('PRAGMA page_size=65536'); // a fresh file: 64 KiB pages write the large history rows about 3.5x faster than the default 4 KiB (measured, docs/HISTORY.md); a small history keeps the default so a small graph stays a small file
      h.exec(`PRAGMA application_id = ${INDEX_APPLICATION_ID}`); h.exec(`PRAGMA user_version = ${INDEX_SCHEMA_VERSION}`); // the stamp of this build (a new file is stamped here; an in-place update keeps the header openIndex verified)
      h.exec('BEGIN'); h.exec(DDL); h.exec('COMMIT'); // one transaction: the 25 history tables and their indexes are about 100 statements, each its own synced commit otherwise (1.4 s on Windows)
      h.exec('BEGIN');
      hist.rows = loadShards(h, ctx.dir, histLoad); hist.shards = histLoad.length;
      insertRows(h, rows, advisory);
      stampSources(h, ctx.dir, scan, fingerprint);
      applyDerivedStatus(h, ctx.dir, store);
      digest = stampDigest(h);
      h.exec('COMMIT');
      if ((h.get('PRAGMA integrity_check') as { integrity_check: unknown }).integrity_check !== 'ok') throw new PlangraphError('DATA', 'index failed its integrity check'); // the columns this SELECT names
      for (const t of TABLES.values()) counts[t.name] = (h.get(`SELECT COUNT(*) c FROM ${t.name}`) as { c: number }).c; // the pragma and COUNT(*) always return one row
    } // closed here, before the rename
    const now = fs.lstatSync(tmp);
    if (!now.isFile() || !sameFile(now, mine)) throw new PlangraphError('REFUSED', 'refusing to build the index: its temp file was replaced during the build');
    clearSidecars(tmp, true);
    clearSidecars(file, true); // a journal of the old (or a planted) index must never be replayed into the new one
    replaceIndex(tmp, file, fs, process.platform, swapBackoff); // rename replaces a symlink at `file` itself, never its target
    { using idx = openIndex(file); writeSolverInput(ctx.dir, { rows: (table) => { const order = SOLVER_ORDER[table]; return idx.all(`SELECT * FROM ${table} ORDER BY ${order}`) as Array<Record<string, unknown>>; } }); } // derived, git-ignored: bin/plangraph-solve --jsonl-dir reads it; read from the index, whose ticket status is derived (format 6)
    return { file, counts, fingerprint, digest, rebuilt: [...TABLES.keys()], patched: 0, history: hist };
  } catch (e) {
    discardTemp(tmp, mine, () => { closeTemp(); });
    throw e;
  } finally { closeTemp(); }
}

/** The index swap: the new file replaces the old one. On Windows a reader can hold the old file open (a query in progress, an antivirus scan), so the rename is retried for about
 *  ten seconds; when the hold outlasts that, the error names what holds it and says nothing was lost (the old index is intact), instead of a bare EPERM. */
export function replaceIndex(tmp: string, file: string, f: Pick<typeof fs, 'renameSync'> = fs, platform: string = process.platform, backoff: readonly number[] = INDEX_BACKOFF_MS): void {
  try { renameReplaceSync(tmp, file, f, platform, backoff); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw new PlangraphError('ENV', 'could not replace the index: another process holds plangraph.sqlite open (an editor, an antivirus scan or another plangraph session); the old index is intact', { hint: 'retry `plangraph maintain build` once the other process has finished', cause: e });
    throw e;
  }
}

/** Removes the temp file of a failed build when it is still the file this build created. On Windows an open file cannot be deleted, so the descriptor is closed first there (a
 *  failed build used to leave `plangraph.sqlite.tmp-<pid>` behind); elsewhere it stays open until the file is gone, which keeps its inode from being reused meanwhile. */
export function discardTemp(tmp: string, mine: fs.Stats, closeFd: () => void, platform: string = process.platform, f: Pick<typeof fs, 'lstatSync' | 'rmSync'> = fs): void {
  if (platform === 'win32') closeFd();
  try { const now = f.lstatSync(tmp); if (now.isFile() && sameFile(now, mine, { platform: platform as NodeJS.Platform })) f.rmSync(tmp, { force: true }); } catch { /* gone */ }
}

/** Builds (or incrementally updates) the index. Two builds of one graph never overlap, in one process or two: the whole build runs under `.txn/index-build.lock` (a lock with dead-owner
 *  takeover), so a second builder waits for the first and then builds on top of its result. Before, concurrent builds held each other's old index open, which on Windows made the
 *  rename of the first to finish fail with EPERM. */
export function buildIndex(ctx: { dir: string }, opts: Parameters<typeof buildIndexUnlocked>[1] = {}): ReturnType<typeof buildIndexUnlocked> {
  let isDir = false; try { isDir = fs.statSync(ctx.dir).isDirectory(); } catch { /* the build below refuses a missing directory */ }
  if (!isDir) return buildIndexUnlocked(ctx, opts);
  fs.mkdirSync(path.join(ctx.dir, '.txn'), { recursive: true });
  return withLock(path.join(ctx.dir, '.txn', 'index-build.lock'), () => buildIndexUnlocked(ctx, opts), { retries: 9000, waitMs: 20 });
}

/** Format 6: the status of a ticket is not stored, so the `jira_status` column (and the `impl_status` a reopening clears) is derived here, inside the build transaction, from the tracker observations (cache and history tier),
 *  the owner's reopenings and the done markers (lib/status-derive.ts). The solver and every index reader get the same columns as before. */
function applyDerivedStatus(h: IndexHandle, dir: string, store: PlanStore, undone: readonly string[] = []): void {
  const rows = h.all('SELECT "key", jira_status, impl_status, extra FROM ticket') as Array<{ key: string; jira_status: unknown; impl_status: unknown; extra: unknown }>;
  if (!rows.length) return;
  const xrefs = h.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Array<Record<string, unknown>>, updated = new Map<string, string>();
  const tracker = trackerStatusesOf(newestObservations(dir), xrefs, updated), text = new Map<string, unknown>();
  for (const r of rows) if (typeof r.extra === 'string' && r.extra.includes('"reopened"')) { try { text.set(r.key, (JSON.parse(r.extra) as Record<string, unknown>).reopened); } catch { /* an unreadable extra: no reopening text */ } }
  // a row an in-place update kept may still hold the NULL of a reopening (current, undone by a proof, or `undone`: its proof file is gone): derive from the marker the plan text says
  const past = new Set([...undone, ...readProofs(store).filter((p) => p.kind.startsWith('reopen')).map((p) => p.task)]), cleared = rows.filter((r) => r.impl_status === null && (text.has(r.key) || past.has(r.key)));
  const held = new Map(rows.map((r) => [r.key, r.impl_status ?? null] as const));
  for (const r of cleared) { const raw = loadRaw(dir, nodePath(dir, 'ticket', r.key)); r.impl_status = 'node' in raw ? nodeRows('ticket', raw.node).ticket?.[0]?.impl_status ?? null : null; } // that ticket's file only, not every ticket
  let config = {}; try { config = readConfig(path.join(dir, 'config.json')); } catch { /* a bad config is reported by check; the default closed set applies */ }
  const derived = deriveStatuses({ tickets: rows, tracker, updated, reopened: reopenedMap(store, text), verified: verifiedMap(store), closed: closedStatuses(config) });
  const set = h.prepare('UPDATE ticket SET jira_status = ?, impl_status = ? WHERE "key" = ?');
  for (const r of rows) {
    const d = derived.get(r.key);
    if (!d) continue;
    const impl = d.clearImpl ? null : (r.impl_status ?? null), had = held.get(r.key), was = typeof r.jira_status === 'string' ? r.jira_status : null; // an absent value is NULL: the column is always filled, '' when nothing says anything
    if (was !== d.status || impl !== had) set.run(d.status, impl as SQLInputValue, r.key);
  }
}

type TableRows = ReadonlyArray<readonly [Readonly<TableSpec>, readonly Record<string, unknown>[]]>;
const recordError = (where: string, i: number, e: unknown): IngestError => new IngestError(`${where} ${i + 1}: ${(String((e as Error).message).split('\n')[0] as string).slice(0, 200)}`); // node:sqlite throws an Error; split always returns at least one item
/** Streams the given history shards into their tables (one line at a time, one prepared statement per kind) and returns the row count. */
function loadShards(h: IndexHandle, dir: string, load: readonly string[]): number {
  let n = 0;
  for (const rel of load) {
    const kind = historyKindOfRel(rel) as string, ins = h.cached(`hist:${kind}`, (HISTORY_TABLES.get(historyTableName(kind)) as { insert: string }).insert); // load holds shards of known kinds only
    try { n += loadHistoryShard(kind, rel, path.join(dir, rel), (v) => { ins.run(...(v as SQLInputValue[])); }); }
    catch (e) { if (e instanceof HistoryLoadError) throw new IngestError(e.message); throw e; }
  }
  return n;
}
/** Inserts the parsed rows of whole tables: the plan tables first, then the advisory ones. */
function insertRows(h: IndexHandle, rows: TableRows, advisory: ReadonlyMap<string, readonly Record<string, unknown>[]>): void {
  for (const [t, recs] of rows) {
    const ins = h.cached(t.name, insertSql(t, t.upsert ? 'INSERT OR REPLACE' : 'INSERT')); // once per table
    recs.forEach((r, i) => { try { ins.run(...(rowOf(t, r) as SQLInputValue[])); } catch (e) { throw recordError(`${t.file}: record`, i, e); } }); // node:sqlite refuses an unsupported value
  }
  for (const [name, recs] of advisory) {
    const t = ADVISORY_SPECS.get(name) as Readonly<TableSpec>, ins = h.cached(`adv:${name}`, insertSql(t)); // the specs and the rows are keyed by the same names
    recs.forEach((r, i) => { try { ins.run(...(rowOf(t, r) as SQLInputValue[])); } catch (e) { throw recordError(`${name}: record`, i, e); } });
  }
}
/** Records what the index was built from: the source fingerprint and one source_file row per file, with the id inside each node file, so a later build knows which node a deleted file held. */
function stampSources(h: IndexHandle, dir: string, scan: SrcMap, fingerprint: string): void {
  h.prepare('INSERT OR REPLACE INTO index_meta(k, v) VALUES(?, ?)').run(FINGERPRINT_KEY, fingerprint);
  h.exec('DELETE FROM source_file');
  const rec = h.prepare('INSERT INTO source_file(path, size, mtime, hash, ino, ctime, node) VALUES(?, ?, ?, ?, ?, ?, ?)');
  for (const rel of [...scan.keys()].sort()) { const r = scan.get(rel) as SrcRow; if (r.node === null && dirOfNode(rel)) { const raw = loadRaw(dir, path.join(dir, rel)); r.node = 'node' in raw ? raw.node.id : null; } rec.run(rel, r.size, r.mtime, r.hash, r.ino, r.ctime, r.node); }
}

interface InPlace { scan: SrcMap; prior: SrcMap; fingerprint: string; patch: PatchPlan | null; dirty: ReadonlySet<string>; rows: TableRows; advisory: ReadonlyMap<string, readonly Record<string, unknown>[]>; histLoad: readonly string[]; histDrop: readonly string[]; store: PlanStore }
/** The in-place update of buildIndex (see there): one transaction on the index file itself. Table and column names and the OWNED predicates are constants. */
function patchInPlace(dir: string, file: string, p: InPlace): ReturnType<typeof buildIndexUnlocked> {
  const touched = p.patch?.touched ?? [];
  // the rows of the changed nodes, validated like a full build validates them, before the database is touched (an advisory node row is taken as stored)
  const nodeRowsOf: Array<readonly [Readonly<TableSpec>, readonly Record<string, unknown>[]]> = [];
  for (const t of touched) for (const [kind, recs] of Object.entries(t.rows ?? {})) {
    if (p.dirty.has(kind) || p.advisory.has(kind)) continue; // that table is rebuilt whole: its rows already include this node's
    const spec = TABLES.get(kind) ?? ADVISORY_SPECS.get(kind) as Readonly<TableSpec>;
    nodeRowsOf.push([spec, TABLES.has(kind) ? builders.rows(spec, (f) => (f === spec.file ? rowsText(kind as Kind, recs) : null)) : recs]);
  }
  const hist = { shards: p.histLoad.length, rows: 0 };
  using h = openIndex(file, { readOnly: false }); // verifies the schema and the content digest first: a tampered index is never patched
  fs.chmodSync(file, 0o600); // the index embeds identity refs (docs/FORMAT.md): private before new rows and the journal, which takes its mode, are written; by path, because closing a descriptor of this file would drop SQLite's locks
  h.exec('BEGIN IMMEDIATE');
  try {
    if (touched.length) {
      h.exec('CREATE TEMP TABLE touched(dir TEXT, tp TEXT, id TEXT)');
      const add = h.prepare('INSERT INTO touched(dir, tp, id) VALUES(?, ?, ?)');
      for (const t of touched) { const src = t.dir === 'ext' ? fromExt(t.id) : { type: t.dir, id: t.id }; add.run(t.dir, src.type, src.id); }
      for (const [name, owned] of Object.entries(OWNED)) if (!p.dirty.has(name) && !p.advisory.has(name)) h.exec(`DELETE FROM ${name} AS t WHERE EXISTS (SELECT 1 FROM touched x WHERE ` + owned + ')');
    }
    for (const [t] of p.rows) h.exec(`DELETE FROM ${t.name}`);
    for (const name of p.advisory.keys()) { const t = ADVISORY_SPECS.get(name) as Readonly<TableSpec>; h.exec(`DROP TABLE IF EXISTS ${t.name}; CREATE TABLE ${t.name}(${t.ddl});`); } // an advisory table may be missing or of another shape in an older index: it is made anew
    if (p.histLoad.length || p.histDrop.length) {
      h.exec('CREATE TEMP TABLE hist_skip(path TEXT PRIMARY KEY)');
      const skip = h.prepare('INSERT INTO hist_skip(path) VALUES(?)');
      for (const rel of [...p.histLoad, ...p.histDrop]) skip.run(rel);
      for (const t of HISTORY_TABLES.values()) h.exec(`DELETE FROM ${t.name} WHERE "shard" IN (SELECT path FROM hist_skip)`);
    }
    hist.rows = loadShards(h, dir, p.histLoad);
    insertRows(h, p.rows, p.advisory);
    for (const [spec, recs] of nodeRowsOf) {
      const ins = h.cached('patch:' + spec.name, insertSql(spec, spec.upsert ? 'INSERT OR REPLACE' : 'INSERT'));
      recs.forEach((r, i) => { try { ins.run(...(rowOf(spec, r) as SQLInputValue[])); } catch (e) { throw recordError(`${spec.file}: patched record`, i, e); } });
    }
    stampSources(h, dir, p.scan, p.fingerprint);
    // the reopenings the old index was built with and the text no longer holds as they were: their tasks may still hold the NULL
    const undone = [...p.prior].filter(([rel, r]) => p.scan.get(rel)?.hash !== r.hash).map(([, r]) => reopenedTaskOf(r.node ?? '')).filter((k) => k !== null);
    applyDerivedStatus(h, dir, p.store, undone);
    stampDigest(h);
    h.exec('COMMIT');
  } catch (e) {
    try { h.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw e;
  }
  const sum = summaryOf(h);
  writeSolverInput(dir, { rows: (table) => { const order = SOLVER_ORDER[table]; return h.all(`SELECT * FROM ${table} ORDER BY ${order}`) as Array<Record<string, unknown>>; } }); // derived, git-ignored: bin/plangraph-solve --jsonl-dir reads it
  return { file, ...sum, rebuilt: [...TABLES.keys()].filter((n) => p.dirty.has(n)), patched: touched.filter((t) => t.rows !== null).length, history: hist };
}

/** After a command wrote plan text: bring an existing index up to date under the store lock. none: no index file (nothing to keep fresh); failed: the build threw (bad data), the old index stays and is stale. */
export function syncIndexAfterWrite(dir: string): 'synced' | 'none' | 'failed' {
  try { fs.lstatSync(path.join(dir, INDEX_FILE)); } catch { return 'none'; }
  try {
    fs.mkdirSync(path.join(dir, '.txn'), { recursive: true });
    withLock(path.join(dir, '.txn', 'lock'), () => { buildIndex({ dir }, { swapBackoff: LOCKED_INDEX_BACKOFF_MS }); }, { retries: 1500, waitMs: 20 });
    return 'synced';
  } catch { return 'failed'; }
}

// ---------- schema check ----------
// An index is derived and git-ignored, but a committed or planted plangraph.sqlite is attacker-controlled, and its stored fingerprint can match
// the text. Before any query its sqlite_master must be exactly what buildIndex (or the old bin/plangraph maintain build, which lacks index_meta) writes:
// every table of TABLES as a plain table with exactly its columns plus `extra` (no hidden or generated column), optionally index_meta(k, v),
// the indexes edge_p and ev_k, the automatic primary-key indexes, and exactly the two views g_nodes and g_links with `sql` byte-equal to
// lib/graph/views.ts; no other view, no trigger, virtual table or any other object. Any other shape is refused.
export const EXPECTED_COLUMNS = new Map([...[...TABLES.values()].map((t) => ([t.name, [...t.columns, 'extra'].join(',')] as [string, string])), ['index_meta', 'k,v']]); // a [table name, column list] pair
export const EXPECTED_INDEXES = new Map([['edge_p', 'edge'], ['ev_k', 'evidence']]);
const EXPECTED_VIEWS = new Map(GRAPH_VIEWS);
function schemaKind(h: IndexHandle): 'current' | null {
  const objects = h.all('SELECT type, name, tbl_name, sql FROM sqlite_master') as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>; // sqlite_master's schema
  const family = EXPECTED_COLUMNS;
  const tables = new Set<string>(), views = new Set<string>();
  for (const o of objects) {
    if (o.type === 'table') {
      if (!(family.has(o.name) || ADVISORY_TABLES.has(o.name) || HISTORY_TABLES.has(o.name)) || o.name !== o.tbl_name || typeof o.sql !== 'string' || /^\s*CREATE\s+VIRTUAL\b/i.test(o.sql)) return null;
      tables.add(o.name);
    } else if (o.type === 'index') {
      const auto = typeof o.name === 'string' && o.name.startsWith(`sqlite_autoindex_${o.tbl_name}_`) && o.sql === null;
      if (!(auto ? family.has(o.tbl_name) || ADVISORY_TABLES.has(o.tbl_name) || HISTORY_TABLES.has(o.tbl_name) : EXPECTED_INDEXES.get(o.name) === o.tbl_name || HISTORY_INDEXES.get(o.name) === o.tbl_name)) return null;
    } else if (o.type === 'view') {
      if (o.name !== o.tbl_name || EXPECTED_VIEWS.get(o.name) !== o.sql) return null; // a view whose body differs could forge every answer
      views.add(o.name);
    } else return null; // trigger or anything else
  }
  for (const t of family.keys()) if (t !== 'index_meta' && !tables.has(t)) return null;
  for (const t of HISTORY_TABLES.keys()) if (!tables.has(t)) return null; // an index of a build before the history tables is rebuilt
  if (views.size !== EXPECTED_VIEWS.size) return null;
  for (const t of tables) {
    if (ADVISORY_TABLES.has(t)) continue; // an advisory table is only a plain table: the solver reads none of it
    const info = h.all('SELECT name, hidden FROM pragma_table_xinfo(?)', t) as Array<{ name: string; hidden: number }>; // the pragma's columns
    if (info.some((c) => c.hidden !== 0) || info.map((c) => c.name).join(',') !== (EXPECTED_COLUMNS.get(t) ?? HISTORY_TABLES.get(t)?.columns.join(','))) return null;
  }
  return 'current';
}

// ---------- open ----------
/** Open an index. With `dir`, verify its source fingerprint: stale -> handle.stale = true and PRAGMA query_only = ON. */
export function openIndex(file: string, { readOnly = true, dir, digest = true, wait = true }: { readOnly?: boolean; dir?: string | undefined; digest?: boolean; wait?: boolean } = {}): IndexHandle {
  let lst = null; try { lst = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e; } // fs throws errno errors
  if (!lst) {
    // no graph directory at all: the first step is `plangraph setup init` (a `plangraph maintain build` there would fail and say so itself)
    let dirOk = false; try { dirOk = fs.statSync(dir ?? path.dirname(file)).isDirectory(); } catch { /* missing */ }
    if (!dirOk) throw new PlangraphError('NO_PLANGRAPH', NO_PLANGRAPH_MESSAGE);
    throw new PlangraphError('NO_INDEX', 'no index: run `plangraph maintain build`');
  }
  // a symlinked index (to a file anywhere, or dangling) is never opened; the SQLite build in Node refuses one too, this does not depend on it
  if (lst.isSymbolicLink()) throw new PlangraphError('DATA', 'the index is a symlink, not a regular file', { hint: 'run `plangraph maintain build` to rebuild it' });
  // SQLite opens without O_NONBLOCK: a FIFO at the index path would block the open forever (every index command, the session hook). Only a
  // regular file is handed to SQLite: lstat, then open it ourselves O_RDONLY|O_NONBLOCK|O_NOFOLLOW (never blocks, never follows), fstat must be
  // a regular file with the lstat's device and inode, close. Residual (docs/CONTRACT.md): the path is swapped between this check and SQLite's
  // own open by path.
  const notFile = () => new PlangraphError('DATA', 'the index is not a regular file', { hint: 'run `plangraph maintain build` to rebuild it' });
  if (!lst.isFile()) throw notFile();
  {
    let fd: number;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ELOOP' || (e as NodeJS.ErrnoException).code === 'EMLINK') throw new PlangraphError('DATA', 'the index is a symlink, not a regular file', { hint: 'run `plangraph maintain build` to rebuild it' }); // fs and the readers throw errno-style errors with a code
      throw new PlangraphError('DATA', 'the index is not a readable SQLite database', { hint: 'run `plangraph maintain build` to rebuild it', cause: e }); }
    try { const st = fs.fstatSync(fd); if (!st.isFile() || !sameFile(st, lst)) throw notFile(); }
    finally { fs.closeSync(fd); }
  }
  // a sidecar is never handed to SQLite: a hot journal would be replayed (read-write) or fail the open (read-only); see SIDECARS
  // An in-place update (patchInPlace) keeps a rollback journal beside the index for the length of its one transaction. While a build holds the build lock, that journal is the build's own: the reader waits for the
  // commit (WRITER_WAIT_MS, about three seconds in all) instead of refusing. A journal with no build running is a leftover or a planted file: refused at once, as before.
  let side = sidecarsOf(file);
  if (wait) for (const ms of WRITER_WAIT_MS) { if (!side.length) break; if (!buildLockHeld(file)) { side = sidecarsOf(file); break; } /* it may have committed and released since the look above */ sleepMs(ms); side = sidecarsOf(file); }
  if (side.length) throw new PlangraphError('DATA', `the index has a SQLite journal file beside it (${path.basename((side[0] as [string, fs.Stats])[0])}); it is never replayed`, { hint: 'run `plangraph maintain build` to rebuild it' }); // side.length was checked
  const { DatabaseSync } = loadSqlite();
  let h: IndexHandle | undefined;
  try {
    h = new IndexHandle(new DatabaseSync(file, { readOnly, timeout: BUSY_MS })); // a writer in its commit is waited for, not failed on
    h.get('SELECT COUNT(*) n FROM sqlite_master'); // a non-SQLite or corrupt file fails here, not in the middle of a command
  } catch (e) {
    h?.close();
    throw new PlangraphError('DATA', 'the index is not a readable SQLite database', { hint: 'run `plangraph maintain build` to rebuild it', cause: e });
  }
  // The checks of a reader run in one read transaction, ended before the handle is returned: a build commits to this same file, and a commit between the read of the stored digest and the hash of the
  // tables would look like tampering. A transaction left open would keep every writer from committing.
  if (readOnly) h.exec('BEGIN');
  let kind: 'current' | null = null;
  try { kind = schemaKind(h); } catch { kind = null; }
  const id = (h.get('PRAGMA application_id') as { application_id: number }).application_id, uv = (h.get('PRAGMA user_version') as { user_version: number }).user_version;
  if (kind || id === INDEX_APPLICATION_ID) { // an index of this tool: its stamp must be the one this build writes (derived data: a different one is rebuilt, never read)
    if (id !== INDEX_APPLICATION_ID || uv !== INDEX_SCHEMA_VERSION) {
      h.close();
      throw new PlangraphError('STALE', id !== INDEX_APPLICATION_ID ? 'the index carries no plangraph stamp (built by an older plangraph); it is derived data' : `the index schema is ${uv}, this plangraph reads ${INDEX_SCHEMA_VERSION}; it is derived data`, { hint: 'run `plangraph maintain build` to rebuild it (the text files are the source of truth and are not touched)' });
    }
  }
  if (!kind) { h.close(); throw new PlangraphError('DATA', 'the index was built by a different plangraph', { hint: 'run `plangraph maintain build` to rebuild it' }); }
  try {
    const has = h.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='index_meta'");
    const meta = (k: string) => (has ? (h.get('SELECT v FROM index_meta WHERE k=?', k) as { v: unknown } | undefined)?.v : undefined); // one row or none
    const want = meta(CONTENT_KEY);
    if (!digest) { /* the caller reads only tables the digest leaves out (openHistoryIndex): verifying it would protect nothing it reads */ }
    else if (want === undefined) {
      if (!readOnly) throw new PlangraphError('DATA', 'the index has no integrity digest (built by an older plangraph)', { hint: 'run `plangraph maintain build` to rebuild it' });
    } else {
      let got = null;
      try { got = contentDigest(h); } catch { got = null; } // a value SQLite cannot hand back (an out-of-range integer) is tampering too
      if (got !== want) throw new PlangraphError('DATA', 'the index content does not match its integrity digest (it was edited outside plangraph)', { hint: 'run `plangraph maintain build` to rebuild it' });
    }
    if (dir !== undefined) {
      const stored = meta(FINGERPRINT_KEY);
      h.fingerprint = sourceFingerprint(dir, priorOf(h, file)); h.builtFingerprint = stored ?? null;
      h.stale = stored !== h.fingerprint || want === undefined;
    }
    if (readOnly) h.exec('COMMIT');
    if (h.stale) h.exec('PRAGMA query_only = ON');
  } catch (e) { h.close(); throw e; }
  return h;
}

// ---------- the history tables, for the history reader ----------
/** The index of `dir` as a source of history rows (lib/history/lookup.ts), or null when there is none usable (no index, a symlink, a journal beside it, another
 * plangraph's schema, an index without source_file rows: the reader then streams the shards). `fresh(rel, st)` is true when the index holds the rows of the shard
 * `rel` exactly as the file is now: the file's (size, mtime, ino, ctime) equal what the index recorded for it and its mtime is older than the index's own by more than
 * RACY_MS, the same rule an incremental build uses to keep a file's rows without reading it. The handle is read-only; the content digest is not verified, because it
 * leaves out every table this reader uses (source_file and the h_ tables). The caller closes it. */
export function openHistoryIndex(dir: string, kind: string): { h: IndexHandle; fresh(rel: string, st: fs.Stats): boolean } | null {
  const file = path.join(dir, INDEX_FILE);
  try { fs.lstatSync(file); } catch { return null; }
  let h: IndexHandle;
  try { h = openIndex(file, { digest: false }); } catch { return null; } // any refusal: the reader streams the shards
  try {
    const rows = new Map<string, { size: number; mtime: number; ino: number; ctime: number }>();
    const lo = `${HISTORY_DIR}/${kind}/`, hi = `${HISTORY_DIR}/${kind}0`; // '0' follows '/': every path under the kind's directory, and nothing else
    for (const r of h.all('SELECT path, size, mtime, ino, ctime FROM source_file WHERE path >= ? AND path < ?', lo, hi) as Array<{ path: string; size: number; mtime: number; ino: number; ctime: number }>) rows.set(r.path, r); // the columns this SELECT names
    const racyBefore = fs.lstatSync(file).mtimeMs - RACY_MS;
    return {
      h,
      fresh(rel, st) {
        const was = rows.get(rel), mtime = Math.trunc(st.mtimeMs);
        return was !== undefined && st.isFile() && was.size === st.size && was.mtime === mtime && was.ino === inoOf(st) && was.ctime === Math.trunc(st.ctimeMs) && mtime < racyBefore;
      },
    };
  } catch { h.close(); return null; }
}

// ---------- stamp ----------
/** Record that the index is current with the text in dir (after `plangraph maintain export` wrote that text FROM this index): store the source
 * fingerprint in index_meta and re-stamp the content digest. Nothing else in the index changes. */
export function stampFingerprint(file: string, dir: string): string {
  const fingerprint = sourceFingerprint(dir);
  using h = openIndex(file, { readOnly: false }); // verifies the content digest first: a tampered index is never re-stamped
  h.exec('BEGIN');
  h.prepare('INSERT OR REPLACE INTO index_meta(k, v) VALUES(?, ?)').run(FINGERPRINT_KEY, fingerprint);
  stampContent(h); // the digest covers index_meta (the fingerprint row included)
  h.exec('COMMIT');
  writeSolverInput(dir); // export rewrote the text from the index: the derived solver input follows
  return fingerprint;
}
