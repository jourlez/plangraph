// EntityStore: the PlanStore backend that keeps a plan as entity files (spec 4.0). It implements the mapping of every old file to its new home:
//   tickets            nodes/ticket/<key>            fields of the row
//   edges              `needs` link lines of the consumer ticket: links {"rel":"needs","to":<producer>,"attrs":{kind,note,...}}
//   refs               fields plans, files, fp_files, jira_updated, audited_at (and any other column) on the ticket node; a ref keyed
//                      `sp:<slug>` (no `/`, a plan or epic row) lives on nodes/epic/<key>
//   people sprints epics repos   nodes/person|sprint|epic|repo; capacity rows are repeated `capacity {"sprint":..,"sp":..,"review_h":..}` lines on the person
//   links xrefs        `links` and `xrefs` lines of the source node; a source type with no node directory (plantask, plan, doc, openitem, x-*) lives
//                      in nodes/ext/ keyed `pg:<type>/<id>` (one directory, so the hash layout and `check` see it: nodes/ext/<h2>/..., not nodes/ext/<type>/..)
//   schedule           schedules/<version>.jsonl (immutable, all rows of the schedule in one version) plus schedules/CURRENT
//   evidence findings learnings   sealed run files (runs/<evidence|findings|learnings>/<yyyy-mm>/<h8>.jsonl)
//   openitem           nodes/openitem/ keyed `<key>|<kind>`; the status and any other column are fields
//   meta               meta.jsonl, unchanged (a single canonical file: MetaFile below)
// Every column is kept. A ticket or epic node holds its ref row as ordinary fields (the columns of REF_COLS); a ref column that has the name of a
// field of the ticket row is a schema error at write time. A node with no field outside REF_COLS and a ref, an edge, a link or a capacity row
// holds no row of its own kind (a person row has a name, a ticket row has a summary). readKind returns the rows in canonical order with the schema defaults.
import fs from 'node:fs';
import path from 'node:path';
import { canonFile, readRecords, SCHEMAS, withDefaults, parseJsonlText } from '../store.ts';
import type { Schema, Rec } from '../store.ts';
import { kindFile, precheckTargets, refuseWrite, writeState } from '../planstore.ts';
import type { ExtNode, Kind, PlanStore, Row, WriteOpts, WriteResult, ReadTextOpts, StoreCtx } from '../planstore.ts';
import { IngestError, parseJsonl, readJsonl, readDataCapped, presentDataFile, DATA_REFUSALS } from '../jsonl.ts';
import { validators } from '../schema.ts';
import { assertInside } from '../fsafe.ts';
import { listNodeFiles, loadRaw, refuseOccupied } from './nodes.ts';
import { nodePath } from './layout.ts';
import { canon, COLLECTION_FIELDS, formatPg, MAX_LINE } from './pg.ts';
import type { Node } from './pg.ts';
import { withTxn } from './txn.ts';
import type { Txn } from './txn.ts';
import { readFingerprints, splitRef, joinRef, rowFields, stageFingerprints, VOLATILE_REF, VOLATILE_TICKET, DERIVED_TICKET, isoSecond } from './fingerprints.ts';
import type { FpRow } from './fingerprints.ts';
import { writeRun, runFiles, readRuns, writeSchedule, readSchedule, setCurrent, currentVersion, scheduleVersions } from './batches.ts';
import { relPosix } from '../relpath.ts';

type Fields = Record<string, unknown>;
interface Parts { primary: Fields | null; ref: Fields | null; needs: Fields[]; links: Fields[]; xrefs: Fields[]; capacity: Fields[] }
interface Entry { dir: string; id: string; parts: Parts; text: string | null }

const NODE_DIRS = ['ticket', 'person', 'sprint', 'epic', 'repo', 'requirement', 'decision', 'team', 'ext', 'openitem'] as const;
const LINK_SOURCES: ReadonlySet<string> = new Set(['ticket', 'person', 'sprint', 'epic', 'repo', 'requirement', 'decision', 'team']);
const RUN_NAMES: Readonly<Partial<Record<Kind, string>>> = { evidence: 'evidence', finding: 'findings', learning: 'learnings' };
// the node directories each kind reads and writes
const DIRS: Readonly<Partial<Record<Kind, readonly string[]>>> = {
  ticket: ['ticket'], edge: ['ticket'], ref: ['ticket', 'epic'], epic: ['epic'], person: ['person'], capacity: ['person'], sprint: ['sprint'], repo: ['repo'], requirement: ['requirement'], decision: ['decision'], team: ['team'],
  openitem: ['openitem'], link: NODE_DIRS.filter((d) => d !== 'openitem'), xref: NODE_DIRS.filter((d) => d !== 'openitem'),
};
const RESERVED: ReadonlySet<string> = new Set(['id', 'links', 'xrefs', 'capacity']);
/** The columns of a ref row (a ticket or epic node stores them as plain fields). */
const REF_COLS: ReadonlySet<string> = new Set([...(SCHEMAS['refs.jsonl']?.order ?? []).filter((c) => c !== 'key'), ...VOLATILE_REF, 'state', 'dropped_at', 'dropped_reason', 'dropped_owner', 'dropped_sprint', 'dropped_row', 'nofiles']); // the last six: the tombstone of `record drop` (src/commands/drop.ts); nofiles: the reason a task declares it touches no file (`**Files:** none (reason)`)
const holdsRef = (dir: string): boolean => dir === 'ticket' || dir === 'epic';
const EXT_TYPE = /^x-[a-z][a-z0-9-]{0,23}\.[a-z][a-z0-9-]{0,23}$/, EXT_FIELD = /^[a-z][a-z0-9_]{0,31}$/;
const isObj = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const emptyParts = (): Parts => ({ primary: null, ref: null, needs: [], links: [], xrefs: [], capacity: [] });
const without = (r: Fields, drop: ReadonlySet<string> | readonly string[]): Fields => { const d = new Set(drop), o: Fields = {}; for (const k of Object.keys(r)) if (!d.has(k) && r[k] !== undefined) o[k] = r[k]; return o; };
/** A ticket's primary fields as readers see them: the volatile ones (jira_status) come from the winning fingerprint row; an inline value with no row stays (it is the owner's data). */
const withTicketFp = (primary: Fields, row: FpRow | undefined): Fields => { const rest = { ...primary }; for (const k of VOLATILE_TICKET) if (row?.[k] !== undefined) rest[k] = row[k]; return rest; };
const text1 = (v: unknown, what: string): string => { if (typeof v !== 'string' || v === '') throw new TypeError(`${what} must be a non-empty string`); return v; };

/** How a primary kind names its node: the directory, the columns that become the id, and the id from a row / the row from an id. */
const PRIMARY: Readonly<Record<string, { dir: string; idCols: readonly string[]; id(r: Fields): string; row(id: string, f: Fields): Fields }>> = {
  ticket: { dir: 'ticket', idCols: ['key'], id: (r) => text1(r.key, 'a ticket key'), row: (id, f) => ({ key: id, ...f }) },
  person: { dir: 'person', idCols: ['id'], id: (r) => text1(r.id, 'a person id'), row: (id, f) => ({ id, ...f }) },
  epic: { dir: 'epic', idCols: ['id'], id: (r) => text1(r.id, 'an epic id'), row: (id, f) => ({ id, ...f }) },
  repo: { dir: 'repo', idCols: ['id'], id: (r) => text1(r.id, 'a repo id'), row: (id, f) => ({ id, ...f }) },
  requirement: { dir: 'requirement', idCols: ['id'], id: (r) => text1(r.id, 'a requirement id'), row: (id, f) => ({ id, ...f }) },
  decision: { dir: 'decision', idCols: ['id'], id: (r) => text1(r.id, 'a decision id'), row: (id, f) => ({ id, ...f }) },
  team: { dir: 'team', idCols: ['id'], id: (r) => text1(r.id, 'a team id'), row: (id, f) => ({ id, ...f }) },
  sprint: { dir: 'sprint', idCols: ['n'], id: (r) => { if (typeof r.n === 'number' && Number.isFinite(r.n)) return String(r.n); return text1(r.n, 'a sprint n'); }, row: (id, f) => ({ n: /^-?\d+$/.test(id) ? Number(id) : id, ...f }) },
  openitem: { dir: 'openitem', idCols: ['key', 'kind'], id: (r) => `${text1(r.key, 'an open item key')}|${text1(r.kind, 'an open item kind')}`, row: (id, f) => { const i = id.lastIndexOf('|'); return { key: id.slice(0, i), kind: id.slice(i + 1), ...f }; } },
};

/** A `needs` line of a node is an edge, so a link row cannot hold that relation. */
const refuseNeedsLink = (r: Fields): void => { if (r.rel === 'needs') throw new TypeError('LINK_DERIVED_REL links.jsonl: "rel" needs is derived, not stored; it lives in edges.jsonl'); };
const refDirOf = (key: string): string => (key.startsWith('sp:') && !key.includes('/') ? 'epic' : 'ticket');
const linkDirOf = (type: string, id: string): { dir: string; id: string } => (LINK_SOURCES.has(type) ? { dir: type, id } : { dir: 'ext', id: `pg:${type}/${id}` });
export const fromExt = (id: string): { type: string; id: string } => { const rest = id.slice(3), i = rest.indexOf('/'); return { type: rest.slice(0, i), id: rest.slice(i + 1) }; };
const sourceOf = (e: Entry): { type: string; id: string } => (e.dir === 'ext' ? fromExt(e.id) : { type: e.dir, id: e.id });

function decode(dir: string, node: Fields): Parts {
  const p = emptyParts(), rest = without(node, RESERVED);
  const refFields = holdsRef(dir) ? Object.keys(rest).filter((k) => REF_COLS.has(k)) : [];
  if (refFields.length) { p.ref = {}; for (const k of refFields) p.ref[k] = rest[k]; for (const k of refFields) delete rest[k]; }
  for (const l of (Array.isArray(node.links) ? node.links : []) as Fields[]) {
    if (!isObj(l)) continue;
    if (l.rel === 'needs') p.needs.push(l); else p.links.push(l);
  }
  for (const x of (Array.isArray(node.xrefs) ? node.xrefs : []) as Fields[]) if (isObj(x)) p.xrefs.push(x);
  const others = p.ref !== null || p.needs.length > 0 || p.links.length > 0 || p.xrefs.length > 0 || node.capacity !== undefined;
  if (Object.keys(rest).length || !others) p.primary = rest;
  for (const c of (Array.isArray(node.capacity) ? node.capacity : []) as Fields[]) if (isObj(c)) p.capacity.push(c);
  return p;
}

function encode(e: Entry): string | null {
  const p = e.parts;
  if (!p.primary && !p.ref && !p.needs.length && !p.links.length && !p.xrefs.length && !p.capacity.length) return null;
  const f: Fields = {};
  const primary = p.primary;
  for (const [k, v] of Object.entries(primary ?? {})) { if (RESERVED.has(k)) throw new TypeError(`${e.dir} ${e.id.slice(0, 60)}: the column name ${k} is reserved by the entity layout`); if (holdsRef(e.dir) && REF_COLS.has(k)) throw new TypeError(`${e.dir} ${e.id.slice(0, 60)}: the column name ${k} is a ref column`); f[k] = v; }
  if (p.ref) {
    if (!holdsRef(e.dir)) throw new TypeError(`${e.dir} ${e.id.slice(0, 60)}: only a ticket or an epic holds a ref row`);
    for (const [c, v] of Object.entries({ plans: [], files: {}, ...p.ref })) { // a ref row always has plans and files, so it is told from a node that holds no ref
      if (v === undefined) continue;
      if (!REF_COLS.has(c)) throw new TypeError(`${e.dir} ${e.id.slice(0, 60)}: the ref column ${c} is not a column of a ref row`);
      if (Object.hasOwn(f, c)) throw new TypeError(`${e.dir} ${e.id.slice(0, 60)}: the ref column ${c} collides with a ticket column`);
      f[c] = v;
    }
  }
  const links = [...p.needs, ...p.links];
  if (links.length) f.links = links;
  if (p.xrefs.length) f.xrefs = p.xrefs;
  if (p.capacity.length) f.capacity = p.capacity;
  const out = formatPg({ id: e.id, ...f });
  for (const line of out.split('\n')) if (Buffer.byteLength(line) > MAX_LINE) throw new Error(`${e.dir} ${e.id.slice(0, 60)}: a field is longer than 8 KiB, which a .pg line cannot hold`);
  return out;
}

class Model {
  readonly entries = new Map<string, Entry>();
  readonly root: string;
  readonly dirs: ReadonlySet<string>;
  /** Files that exist but are not the node of any entry: a damaged file (conflict markers, a bad line, oversize) or a file that holds another id.
   * They are skipped when reading (`check` reports them); a write that would land on one is refused, so it is never overwritten. */
  readonly occupied = new Map<string, string>();
  constructor(root: string, dirs: readonly string[]) {
    this.root = root;
    this.dirs = new Set(dirs);
    for (const dir of dirs) {
      for (const abs of listNodeFiles(root, dir)) {
        const r = loadRaw(root, abs);
        if ('problem' in r) { if (r.problem.code !== 'SYMLINK') this.occupied.set(abs, r.problem.code); continue; } // a symlink is refused by the transaction itself
        if (abs !== nodePath(root, dir, r.node.id)) { this.occupied.set(abs, 'it holds a different id'); continue; }
        this.entries.set(`${dir}\0${r.node.id}`, { dir, id: r.node.id, parts: decode(dir, r.node), text: r.text });
      }
    }
  }
  at(dir: string, id: string): Entry {
    const k = `${dir}\0${id}`;
    let e = this.entries.get(k);
    if (!e) { e = { dir, id, parts: emptyParts(), text: null }; this.entries.set(k, e); }
    return e;
  }
  find(dir: string, id: string): Entry | undefined { return this.entries.get(`${dir}\0${id}`); }
  inDir(dirs: readonly string[]): Entry[] { return [...this.entries.values()].filter((e) => dirs.includes(e.dir)); }
}

// ---------- meta.jsonl: the one plan file that stays a single canonical file ----------
const MAX = 64 * 1024 * 1024;
type Coded = Error & { code?: string };
class MetaFile {
  readonly ctx: StoreCtx;
  readonly name = kindFile('meta');
  constructor(ctx: StoreCtx) { this.ctx = ctx; }
  get path(): string { return path.join(this.ctx.dir, this.name); }
  rows(defaults: boolean): Row[] { return readRecords(this.ctx.dir, this.name, { defaults }); }
  validated(validate: ((r: Rec) => string | null) | undefined): Row[] { return readJsonl(this.path, { validate }); }
  text(maxBytes = MAX, bare = false): string | null {
    if (!presentDataFile(this.path)) return null; // a symlink is refused, as in build
    try { return readDataCapped(this.path, maxBytes); }
    catch (e) { if (!bare && DATA_REFUSALS.has((e as Coded).code as string)) throw new IngestError(`${this.name}: ${(e as Coded).message}`); throw e; } // whatever was thrown: a code it lacks is not a refusal
  }
  source(maxBytes: number): string | null {
    // a source file is a regular file inside the graph directory: a symlink (even to a file outside the repo) is refused before any read
    let st = null; try { st = fs.lstatSync(this.path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } // fs throws errno errors
    if (st?.isSymbolicLink()) throw new IngestError(`${this.name}: is a symlink, not a regular file`);
    try { return readDataCapped(this.path, maxBytes); } // O_NOFOLLOW + dev/ino check: no swap after the lstat
    catch (e) { // fs errno errors and readDataCapped's coded refusals
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (DATA_REFUSALS.has((e as { code: string }).code)) throw new IngestError(`${this.name}: ${(e as Error).message}`);
      throw e;
    }
  }
  write(text: string, precheck: boolean): WriteResult {
    if (precheck) precheckTargets(this.ctx, [this.path]);
    writeState(this.ctx, this.path, text);
    return { kind: 'meta', file: this.name, bytes: Buffer.byteLength(text) };
  }
  exists(): boolean { return fs.existsSync(this.path); }
}

/** The identity of a node-kind row, as addRows and removeRows match it. */
function identityOf(kind: Kind): (r: Row) => string {
  const j = (...v: unknown[]): string => JSON.stringify(v);
  if (kind in PRIMARY) { const pr = PRIMARY[kind] as (typeof PRIMARY)[string]; return (r) => j(...pr.idCols.map((c) => r[c])); }
  if (kind === 'edge') return (r) => j(r.consumer, r.producer);
  if (kind === 'ref') return (r) => j(r.key);
  if (kind === 'capacity') return (r) => j(r.person, r.sprint);
  if (kind === 'link') return (r) => j(r.from_type, r.from, r.rel, r.to);
  if (kind === 'xref') return (r) => j(r.type, r.id, r.sys, r.xid);
  throw new TypeError(`${kind} is not a node kind`);
}

const canonRows = (kind: Kind, rows: readonly Row[]): Row[] => parseJsonlText(canonFile(rows, SCHEMAS[kindFile(kind)] as Schema), kindFile(kind));

/** The rows an entry contributes to each kind, as stored (not yet canonical). */
function entryRows(e: Entry, fp: ReadonlyMap<string, FpRow> | null = null): Partial<Record<Kind, Row[]>> {
  const out: Partial<Record<Kind, Row[]>> = {}, put = (k: Kind, rows: Row[]): void => { if (rows.length) out[k] = rows; }, s = sourceOf(e);
  for (const [k, pr] of Object.entries(PRIMARY)) if (pr.dir === e.dir && e.parts.primary) put(k as Kind, [pr.row(e.id, k === 'ticket' && fp ? withTicketFp(e.parts.primary, fp.get(`ticket\0${e.id}`)) : e.parts.primary)]);
  if (e.dir === 'ticket') put('edge', e.parts.needs.map((l) => ({ consumer: e.id, producer: l.to, ...(isObj(l.attrs) ? l.attrs : {}) })));
  if ((e.dir === 'ticket' || e.dir === 'epic') && e.parts.ref) put('ref', [{ key: e.id, ...(fp ? joinRef(splitRef(e.parts.ref).stable, fp.get(`ref\0${e.id}`)) : e.parts.ref) }]);
  if (e.dir === 'person') put('capacity', e.parts.capacity.map((c) => ({ person: e.id, ...c })));
  if (e.dir !== 'openitem') {
    put('link', e.parts.links.map((l) => ({ from: s.id, from_type: s.type, ...without(l, ['k']) })));
    put('xref', e.parts.xrefs.map((x) => ({ type: s.type, id: s.id, ...x })));
  }
  return out;
}
/** The rows a node file contributes to each kind, canonical and without schema defaults: exactly what readKind(kind, { defaults: false }) holds for this node. */
export function nodeRows(dir: string, node: Node, fp: ReadonlyMap<string, FpRow> | null = null): Partial<Record<Kind, Row[]>> {
  const out: Partial<Record<Kind, Row[]>> = {};
  for (const [k, rows] of Object.entries(entryRows({ dir, id: node.id, parts: decode(dir, node), text: null }, fp))) out[k as Kind] = canonRows(k as Kind, rows as Row[]);
  return out;
}

/** Does this entry carry a row of `kind`? (the test #raw applies to every entry, without building the rows) */
const entryHas = (kind: Kind, e: Entry): boolean => {
  if (kind in PRIMARY) return e.parts.primary !== null;
  if (kind === 'edge') return e.parts.needs.length > 0;
  if (kind === 'ref') return e.parts.ref !== null;
  if (kind === 'capacity') return e.parts.capacity.length > 0;
  if (kind === 'link') return e.parts.links.length > 0;
  if (kind === 'xref') return e.parts.xrefs.length > 0;
  return false;
};

export class EntityStore implements PlanStore {
  readonly ctx: StoreCtx;
  readonly #m: MetaFile;
  readonly #txn: { durable?: boolean };
  /** durable: false skips the fsync of staged files (the fixture conversion in lib/store2/adopt.ts); every other caller keeps the default. */
  constructor(ctx: StoreCtx, { durable = true }: { durable?: boolean } = {}) { this.ctx = ctx; this.#m = new MetaFile(ctx); this.#txn = durable ? {} : { durable: false }; }
  get #dir(): string { return this.ctx.dir; }

  // ---------- reading ----------
  // The parsed node files of ONE readKinds call, shared by the kinds that live in the same files (link, ref and xref all read every ticket file: parsing them
  // once per kind tripled the cost of loadExtras on a large plan). Outside readKinds every read parses the files as they are on disk now.
  #pool: Model[] | null = null;
  #modelFor(dirs: readonly string[]): Model {
    const have = this.#pool?.find((m) => dirs.every((d) => m.dirs.has(d)));
    if (have) return have;
    const m = new Model(this.#dir, dirs);
    this.#pool?.push(m);
    return m;
  }
  /** readKind for several kinds over one parse of the node files they share; the rows come back in the order of `kinds`. */
  readKinds(kinds: readonly Kind[], opts: { defaults?: boolean } = {}): Row[][] {
    this.#pool = [];
    try { return kinds.map((k) => this.readKind(k, opts)); } finally { this.#pool = null; }
  }
  /** readValidated for several kinds, sharing one parse of the node files (loadModel's seven kinds). */
  readValidatedKinds(kinds: readonly Kind[]): Row[][] {
    this.#pool = [];
    try { return kinds.map((k) => this.readValidated(k)); } finally { this.#pool = null; }
  }
  #raw(kind: Kind): Row[] {
    if (kind === 'schedule') { const v = currentVersion(this.#dir); return v === null ? [] : (() => { try { return readSchedule(this.#dir, v); } catch { return []; } })(); }
    const run = RUN_NAMES[kind];
    if (run) return readRuns(this.#dir, run);
    const m = this.#modelFor(DIRS[kind] as readonly string[]);
    const out: Row[] = [];
    const fp = kind === 'ref' || kind === 'ticket' ? readFingerprints(this.#dir) : null; // the volatile stamps are joined from runs/fingerprints/, never read from a node
    for (const e of m.inDir(DIRS[kind] as readonly string[])) out.push(...(entryRows(e, fp)[kind] ?? []));
    return out;
  }

  readKind(kind: Kind, { defaults = true }: { defaults?: boolean } = {}): Row[] {
    if (kind === 'meta') return this.#m.rows(defaults);
    const rows = canonRows(kind, this.#raw(kind));
    return defaults ? rows.map((r) => withDefaults(SCHEMAS[kindFile(kind)] as Schema, r)) : rows;
  }

  readValidated(kind: Kind, { validate }: { maxBytes?: number; maxLine?: number; validate?: ((r: Row) => string | null) | undefined } = {}): Row[] {
    if (kind === 'meta') return this.#m.validated(validate);
    const file = kindFile(kind), check = validate ?? validators[file];
    return parseJsonl(this.#asText(kind), file, { validate: check });
  }

  #asText(kind: Kind): string { return canonFile(this.readKind(kind, { defaults: false }), SCHEMAS[kindFile(kind)] as Schema); }

  readText(kind: Kind, opts: ReadTextOpts = {}): string | null {
    if (kind === 'meta') return this.#m.text(opts.maxBytes, opts.bare);
    return this.exists(kind) ? this.#asText(kind) : null;
  }

  readSource(kind: Kind, maxBytes: number): string | null {
    if (kind === 'meta') return this.#m.source(maxBytes);
    if (!this.exists(kind)) return null;
    const t = this.#asText(kind);
    if (Buffer.byteLength(t) > maxBytes) throw new IngestError(`${kindFile(kind)}: file too large (limit ${maxBytes} bytes)`);
    return t;
  }

  // ---------- writing ----------
  /** Build the model, run `fn` on it and write the changed files, all inside one transaction under the store lock: what `fn` read is what is on disk when it writes. */
  #mutate(kinds: readonly Kind[], fn: (m: Model) => void): number { return this.#mutateDirs([...new Set(kinds.flatMap((k) => DIRS[k] as readonly string[]))], fn, kinds); }
  /** Build the model over `dirs`, run `fn` on it and write the changed files, all inside one transaction under the store lock. `kinds`: the plan kinds the write changes (the volatile fields of ref and ticket are split out for them). */
  #mutateDirs(dirs: readonly string[], fn: (m: Model) => void, kinds: readonly Kind[] = []): number {
    let count = 0;
    withTxn(this.#dir, (tx) => {
      const m = new Model(this.#dir, dirs);
      const was = new Map<Entry, { ref: unknown; primary: unknown }>();
      for (const e of m.entries.values()) was.set(e, { ref: e.parts.ref, primary: e.parts.primary });
      fn(m);
      this.#splitVolatile(tx, m, kinds, was);
      const changes: Array<{ rel: string; text: string | null }> = [];
      for (const e of m.entries.values()) {
        const t = encode(e);
        if (t === e.text) continue;
        const abs = nodePath(this.#dir, e.dir, e.id), why = m.occupied.get(abs);
        if (t !== null && why !== undefined) refuseOccupied(this.#dir, abs, why); // never write over a file that could not be read as this node
        changes.push({ rel: relPosix(this.#dir, abs), text: t });
      }
      for (const c of changes) { if (c.text === null) tx.remove(c.rel); else tx.write(c.rel, c.text); }
      count = changes.length;
    }, this.#txn);
    return count;
  }

  /** The volatile fields of the ref part and of a ticket's jira_status go to this branch's fingerprint file, not into the node. Only an entry the write touched is split (its part object was replaced), so an unrelated write never clears a stamp. */
  #splitVolatile(tx: Txn, m: Model, kinds: readonly Kind[], was: Map<Entry, { ref: unknown; primary: unknown }>): void {
    if (!kinds.includes('ref') && !kinds.includes('ticket')) return;
    const old = readFingerprints(this.#dir), rows: FpRow[] = [], now = this.ctx.now?.() ?? new Date(), at = isoSecond(now);
    const put = (kind: 'ref' | 'ticket', key: string, fields: Fields | null): void => {
      const cur = old.get(`${kind}\0${key}`);
      if (fields === null) { if (cur && cur.gone !== true) rows.push({ at, key, kind, gone: true }); return; }
      if (rowFields(cur) !== canon(fields) && !(cur === undefined && !Object.keys(fields).length)) rows.push({ at, key, kind, ...fields });
    };
    for (const e of m.entries.values()) {
      if (e.dir !== 'ticket' && e.dir !== 'epic') continue;
      const w = was.get(e);
      if (kinds.includes('ref') && (!w || w.ref !== e.parts.ref)) {
        if (e.parts.ref) { const { stable, fields } = splitRef(e.parts.ref); put('ref', e.id, fields); e.parts.ref = stable; } else put('ref', e.id, null);
      }
      if (kinds.includes('ticket') && e.dir === 'ticket' && (!w || w.primary !== e.parts.primary) && e.parts.primary) { // a derived field (the status) is dropped, never stored; a stamp that is still volatile goes to the row
        const rest = { ...e.parts.primary }, fields: Fields = {};
        for (const k of DERIVED_TICKET) delete rest[k];
        for (const k of VOLATILE_TICKET) { if (rest[k] !== undefined) fields[k] = rest[k]; delete rest[k]; }
        if (VOLATILE_TICKET.length) put('ticket', e.id, fields);
        e.parts.primary = rest;
      }
    }
    if (rows.length) stageFingerprints(this.#dir, tx, rows, { now });
  }

  #replace(kind: Kind, rows: readonly Row[]): void { this.#mutate([kind], (m) => this.#apply(m, kind, rows)); }

  /** Writes several node kinds in one pass over the node files and one transaction (a bulk conversion reads and rewrites each node once, not once per kind). */
  writeKinds(entries: ReadonlyArray<readonly [Kind, readonly Row[]]>): void {
    const kinds = entries.map(([k]) => k);
    for (const k of kinds) if (k === 'meta' || k === 'schedule' || RUN_NAMES[k]) throw new TypeError(`${k} is not a node kind: write it with writeKind`);
    this.#mutate(kinds, (m) => { for (const [k, rows] of entries) this.#apply(m, k, canonRows(k, rows)); });
  }

  /** Adds or replaces rows by identity (a ticket by key, an xref by type+id+sys+xid, a link by from_type+from+rel+to, an edge by consumer+producer, a capacity by
   * person+sprint, a ref by key) and leaves every other row alone, in one read-modify-write under the store lock. Returns how many files changed. */
  addRows(kind: Kind, rows: readonly Row[], opts: WriteOpts = {}): number {
    this.#nodeKind(kind);
    if (opts.precheck) this.precheck([kind]);
    const canon = canonRows(kind, rows);
    return this.#mutate([kind], (m) => this.#add(m, kind, canon));
  }

  /** Removes the rows named by `keys` (rows holding the identity columns of addRows; a primary kind by its id columns). Returns how many files changed. */
  removeRows(kind: Kind, keys: readonly Row[], opts: WriteOpts = {}): number {
    this.#nodeKind(kind);
    if (opts.precheck) this.precheck([kind]);
    return this.#mutate([kind], (m) => this.#remove(m, kind, keys));
  }

  /** Every node of nodes/ext/ with a `pg:<type>/<id>` id, sorted by type then id; fields {} for a node that holds only links or xrefs. */
  readExtNodes(): ExtNode[] {
    const out: ExtNode[] = [];
    for (const e of new Model(this.#dir, ['ext']).inDir(['ext'])) { if (!e.id.startsWith('pg:') || e.id.indexOf('/') < 0) continue; const s = fromExt(e.id); out.push({ type: s.type, id: s.id, fields: e.parts.primary ?? {} }); }
    return out.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  /** Creates the extension node or merges `fields` into it, in one read-modify-write under the store lock. Returns how many files changed. */
  setExtNode(type: string, id: string, fields: Record<string, string>, opts: WriteOpts = {}): number {
    if (!EXT_TYPE.test(type)) throw new TypeError('an extension node type is x-<sys>.<kind>');
    text1(id, 'an extension node id');
    for (const k of Object.keys(fields)) if (!EXT_FIELD.test(k) || RESERVED.has(k) || COLLECTION_FIELDS.has(k)) throw new TypeError(`field name not allowed: ${k.slice(0, 40)}`);
    if (opts.precheck) this.#extPrecheck();
    return this.#mutateDirs(['ext'], (m) => { const e = m.at('ext', `pg:${type}/${id}`); e.parts.primary = { ...(e.parts.primary ?? {}), ...fields }; });
  }

  /** Removes the named fields from the extension node `type`:`id` under the store lock; returns how many files changed (0 when the node or the fields are absent). */
  clearExtFields(type: string, id: string, names: readonly string[], opts: WriteOpts = {}): number {
    if (!EXT_TYPE.test(type)) throw new TypeError('an extension node type is x-<sys>.<kind>');
    text1(id, 'an extension node id');
    if (opts.precheck) this.#extPrecheck();
    return this.#mutateDirs(['ext'], (m) => {
      const e = m.find('ext', `pg:${type}/${id}`);
      if (!e?.parts.primary) return;
      const rest = { ...e.parts.primary };
      for (const n of names) delete rest[n];
      e.parts.primary = rest;
    });
  }

  /** Removes the extension node `type`:`id` (its file and its own outbound links); returns how many files changed (0 when it is absent). */
  removeExtNode(type: string, id: string, opts: WriteOpts = {}): number {
    if (!EXT_TYPE.test(type)) throw new TypeError('an extension node type is x-<sys>.<kind>');
    text1(id, 'an extension node id');
    if (opts.precheck) this.#extPrecheck();
    const n = this.#mutateDirs(['ext'], (m) => { const e = m.find('ext', `pg:${type}/${id}`); if (e) e.parts = emptyParts(); });
    if (n) { try { fs.rmdirSync(path.dirname(nodePath(this.#dir, 'ext', `pg:${type}/${id}`))); } catch { /* the hash folder still holds another node */ } }
    return n;
  }

  #extPrecheck(): void {
    const top = path.join(this.#dir, 'nodes', 'ext');
    try { assertInside(this.ctx.root, top); } catch (e) { refuseWrite(e); }
    precheckTargets(this.ctx, (() => { try { return fs.lstatSync(top).isDirectory() ? [] : [top]; } catch { return [top]; } })());
  }

  /** Applies the change from `old` to `next` (the rows of `old` whose identity `next` lacks are removed; the rows of `next` that are not in `old`
   * as they are, added or replaced by identity) to the rows as they are on disk, in one read-modify-write under the store lock: a row another
   * writer added, changed or removed after `old` was read keeps that writer's version unless this change touches the same identity. validate:
   * `next` is checked by the kind's validator first. Returns how many files changed (0 when `next` equals `old`). */
  writeDelta(kind: Kind, old: readonly Row[], next: readonly Row[], { validate = false }: { validate?: boolean } = {}): number {
    this.#nodeKind(kind);
    const f = kindFile(kind), sch = SCHEMAS[f] as Schema;
    if (validate) parseJsonl(canonFile(next, sch), f, { validate: validators[f] } as { validate?: (r: Row) => string | null });
    const o = canonRows(kind, old), n = canonRows(kind, next), id = identityOf(kind), row = (r: Row): string => JSON.stringify(r);
    const keep = new Set(n.map(id)), had = new Set(o.map(row));
    const gone = o.filter((r) => !keep.has(id(r))), put = n.filter((r) => !had.has(row(r)));
    if (!gone.length && !put.length) return 0;
    this.precheck([kind]);
    return this.#mutate([kind], (m) => { if (gone.length) this.#remove(m, kind, gone); if (put.length) this.#add(m, kind, put); });
  }

  #nodeKind(kind: Kind): void { if (kind === 'meta' || kind === 'schedule' || RUN_NAMES[kind]) throw new TypeError(`${kind} is not a node kind: write it with writeKind`); }

  #add(m: Model, kind: Kind, rows: readonly Row[]): void {
    if (kind in PRIMARY) {
      const pr = PRIMARY[kind] as (typeof PRIMARY)[string];
      for (const r of rows) m.at(pr.dir, pr.id(r)).parts.primary = without(r, pr.idCols);
    } else if (kind === 'edge') {
      for (const r of rows) {
        const to = text1(r.producer, 'an edge producer'), attrs = without(r, ['consumer', 'producer']), p = m.at('ticket', text1(r.consumer, 'an edge consumer')).parts;
        p.needs = [...p.needs.filter((l) => l.to !== to), { rel: 'needs', to, ...(Object.keys(attrs).length ? { attrs } : {}) }];
      }
    } else if (kind === 'ref') {
      for (const r of rows) { const key = text1(r.key, 'a ref key'); m.at(refDirOf(key), key).parts.ref = without(r, ['key']); }
    } else if (kind === 'capacity') {
      for (const r of rows) { const p = m.at('person', text1(r.person, 'a capacity person')).parts; p.capacity = [...p.capacity.filter((c) => c.sprint !== r.sprint), without(r, ['person'])]; }
    } else if (kind === 'link') {
      for (const r of rows) {
        refuseNeedsLink(r); const t = linkDirOf(text1(r.from_type, 'a link from_type'), text1(r.from, 'a link source id')), line = without(r, ['from', 'from_type']), p = m.at(t.dir, t.id).parts;
        p.links = [...p.links.filter((l) => !(l.rel === r.rel && l.to === r.to)), line];
      }
    } else if (kind === 'xref') {
      for (const r of rows) {
        const t = linkDirOf(text1(r.type, 'an xref type'), text1(r.id, 'an xref id')), p = m.at(t.dir, t.id).parts;
        p.xrefs = [...p.xrefs.filter((x) => !(x.sys === r.sys && x.xid === r.xid)), without(r, ['type', 'id'])];
      }
    }
  }

  #remove(m: Model, kind: Kind, keys: readonly Row[]): void {
    if (kind in PRIMARY) {
      const pr = PRIMARY[kind] as (typeof PRIMARY)[string];
      for (const r of keys) { const e = m.find(pr.dir, pr.id(r)); if (e) e.parts.primary = null; }
    } else if (kind === 'edge') {
      for (const r of keys) { const e = m.find('ticket', text1(r.consumer, 'an edge consumer')); if (e) e.parts.needs = e.parts.needs.filter((l) => l.to !== r.producer); }
    } else if (kind === 'ref') {
      for (const r of keys) { const key = text1(r.key, 'a ref key'), e = m.find(refDirOf(key), key); if (e) e.parts.ref = null; }
    } else if (kind === 'capacity') {
      for (const r of keys) { const e = m.find('person', text1(r.person, 'a capacity person')); if (e) e.parts.capacity = e.parts.capacity.filter((c) => c.sprint !== r.sprint); }
    } else if (kind === 'link') {
      for (const r of keys) { const t = linkDirOf(text1(r.from_type, 'a link from_type'), text1(r.from, 'a link source id')), e = m.find(t.dir, t.id); if (e) e.parts.links = e.parts.links.filter((l) => !(l.rel === r.rel && l.to === r.to)); }
    } else if (kind === 'xref') {
      for (const r of keys) { const t = linkDirOf(text1(r.type, 'an xref type'), text1(r.id, 'an xref id')), e = m.find(t.dir, t.id); if (e) e.parts.xrefs = e.parts.xrefs.filter((x) => !(x.sys === r.sys && x.xid === r.xid)); }
    }
  }

  #apply(m: Model, kind: Kind, rows: readonly Row[]): void {
    const dirs = DIRS[kind] as readonly string[];
    {
      const clear = (fn: (p: Parts) => void) => { for (const e of m.inDir(dirs)) fn(e.parts); };
      if (kind in PRIMARY) {
        const pr = PRIMARY[kind] as (typeof PRIMARY)[string];
        clear((p) => { p.primary = null; });
        for (const r of rows) m.at(pr.dir, pr.id(r)).parts.primary = without(r, pr.idCols);
      } else if (kind === 'edge') {
        clear((p) => { p.needs = []; });
        for (const r of rows) { const attrs = without(r, ['consumer', 'producer']); m.at('ticket', text1(r.consumer, 'an edge consumer')).parts.needs.push({ rel: 'needs', to: text1(r.producer, 'an edge producer'), ...(Object.keys(attrs).length ? { attrs } : {}) }); }
      } else if (kind === 'ref') {
        clear((p) => { p.ref = null; });
        for (const r of rows) { const key = text1(r.key, 'a ref key'); m.at(refDirOf(key), key).parts.ref = without(r, ['key']); }
      } else if (kind === 'capacity') {
        clear((p) => { p.capacity = []; });
        for (const r of rows) m.at('person', text1(r.person, 'a capacity person')).parts.capacity.push(without(r, ['person']));
      } else if (kind === 'link') {
        clear((p) => { p.links = []; });
        for (const r of rows) {
          refuseNeedsLink(r); const t = linkDirOf(text1(r.from_type, 'a link from_type'), text1(r.from, 'a link source id')), line = without(r, ['from', 'from_type']);
          m.at(t.dir, t.id).parts.links.push(line);
        }
      } else if (kind === 'xref') {
        clear((p) => { p.xrefs = []; });
        for (const r of rows) { const t = linkDirOf(text1(r.type, 'an xref type'), text1(r.id, 'an xref id')); m.at(t.dir, t.id).parts.xrefs.push(without(r, ['type', 'id'])); }
      }
    }
  }

  #replaceRuns(name: string, rows: readonly Row[]): void {
    const before = runFiles(this.#dir, name).map((f) => f.rel);
    const now = this.ctx.now?.(), keep = rows.length ? writeRun(this.#dir, name, rows, now ? { now } : {}) : ''; // the run's clock names the month folder
    const stale = before.filter((r) => r !== keep);
    if (stale.length) withTxn(this.#dir, (tx) => { for (const r of stale) tx.remove(r); }, this.#txn);
  }

  writeKind(kind: Kind, rows: readonly Row[], opts: WriteOpts = {}): WriteResult {
    if (kind === 'meta') {
      const f = kindFile(kind), t = canonFile(rows, SCHEMAS[f] as Schema);
      if (this.#m.exists() && this.#m.text(MAX, true) === t) return { kind, file: f, bytes: Buffer.byteLength(t) }; // same bytes: the file is left alone
      return this.#m.write(t, Boolean(opts.precheck));
    }
    if (opts.precheck) this.precheck([kind]);
    const canon = canonRows(kind, rows);
    if (kind === 'schedule') { const v = writeSchedule(this.#dir, canon); if (currentVersion(this.#dir) !== v) setCurrent(this.#dir, v); }
    else if (RUN_NAMES[kind]) this.#replaceRuns(RUN_NAMES[kind] as string, canon);
    else this.#replace(kind, canon);
    return { kind, file: this.#label(kind), bytes: Buffer.byteLength(canonFile(rows, SCHEMAS[kindFile(kind)] as Schema)) };
  }

  #label(kind: Kind): string { return kind === 'schedule' ? 'schedules' : RUN_NAMES[kind] ? `runs/${RUN_NAMES[kind]}` : kind === 'meta' ? kindFile(kind) : `nodes/${(DIRS[kind] as readonly string[])[0]}`; }

  writeText(kind: Kind, text: string, opts: WriteOpts = {}): WriteResult {
    if (kind === 'meta') return this.#m.write(text, Boolean(opts.precheck));
    return this.writeKind(kind, parseJsonlText(text, kindFile(kind)), opts);
  }

  writeChanged(entries: ReadonlyArray<{ kind: Kind; rows: readonly Row[]; old: readonly Row[] }>, { validate = false }: { validate?: boolean } = {}): number {
    const out: Array<{ kind: Kind; rows: readonly Row[] }> = [];
    for (const { kind, rows, old } of entries) {
      const f = kindFile(kind), sch = SCHEMAS[f] as Schema, text = canonFile(rows, sch);
      if (validate) parseJsonl(text, f, { validate: validators[f] } as { validate?: (r: Row) => string | null });
      if (text !== canonFile(old, sch)) out.push({ kind, rows });
    }
    this.precheck(out.map((o) => o.kind));
    for (const o of out) this.writeKind(o.kind, o.rows);
    return out.length;
  }

  /** writeChanged plus writeDelta of one node kind, validated and prechecked together before anything is written; the changed node kinds and
   * the delta are applied in ONE transaction under the store lock (a failure in the delta leaves the other node kinds unwritten too). Kinds
   * that are not node kinds (schedule, run kinds) are written after it, as writeKind does. The files written are the ones the separate calls
   * would write. Returns how many kinds were written. */
  writeChangedWithDelta(entries: ReadonlyArray<{ kind: Kind; rows: readonly Row[]; old: readonly Row[] }>, delta: { kind: Kind; old: readonly Row[]; next: readonly Row[] } | undefined, { validate = false }: { validate?: boolean } = {}): number {
    const out: Array<{ kind: Kind; rows: readonly Row[] }> = [];
    for (const { kind, rows, old } of entries) {
      const f = kindFile(kind), sch = SCHEMAS[f] as Schema, text = canonFile(rows, sch);
      if (validate) parseJsonl(text, f, { validate: validators[f] } as { validate?: (r: Row) => string | null });
      if (text !== canonFile(old, sch)) out.push({ kind, rows });
    }
    let gone: Row[] = [], put: Row[] = [];
    if (delta) {
      this.#nodeKind(delta.kind);
      const f = kindFile(delta.kind);
      if (validate) parseJsonl(canonFile(delta.next, SCHEMAS[f] as Schema), f, { validate: validators[f] } as { validate?: (r: Row) => string | null });
      const o = canonRows(delta.kind, delta.old), n = canonRows(delta.kind, delta.next), id = identityOf(delta.kind), row = (r: Row): string => JSON.stringify(r);
      const keep = new Set(n.map(id)), had = new Set(o.map(row));
      gone = o.filter((r) => !keep.has(id(r))); put = n.filter((r) => !had.has(row(r)));
    }
    const moved = Boolean(delta && (gone.length || put.length));
    this.precheck([...out.map((o) => o.kind), ...(delta && moved ? [delta.kind] : [])]);
    const isNode = (k: Kind): boolean => !(k === 'meta' || k === 'schedule' || RUN_NAMES[k]);
    const nodes = out.filter((o) => isNode(o.kind));
    if (nodes.length || moved) {
      this.#mutate([...nodes.map((o) => o.kind), ...(delta && moved ? [delta.kind] : [])], (m) => {
        for (const o of nodes) this.#apply(m, o.kind, canonRows(o.kind, o.rows));
        if (delta && gone.length) this.#remove(m, delta.kind, gone);
        if (delta && put.length) this.#add(m, delta.kind, put);
      });
    }
    for (const o of out) if (!isNode(o.kind)) this.writeKind(o.kind, o.rows);
    return out.length + (moved ? 1 : 0);
  }

  // ---------- files ----------
  #files(kind: Kind): string[] {
    if (kind === 'meta') return this.#m.exists() ? [this.#m.path] : [];
    if (kind === 'schedule') return [...scheduleVersions(this.#dir).map((v) => path.join(this.#dir, 'schedules', `${v}.jsonl`)), ...(fs.existsSync(path.join(this.#dir, 'schedules', 'CURRENT')) ? [path.join(this.#dir, 'schedules', 'CURRENT')] : [])];
    const run = RUN_NAMES[kind];
    if (run) return runFiles(this.#dir, run).map((f) => path.join(this.#dir, f.rel));
    const dirs = kind in PRIMARY ? [(PRIMARY[kind] as (typeof PRIMARY)[string]).dir] : (DIRS[kind] as readonly string[]);
    return dirs.flatMap((d) => listNodeFiles(this.#dir, d));
  }

  precheck(kinds: readonly Kind[], extra: readonly string[] = []): void {
    const targets: string[] = [];
    for (const k of kinds) {
      if (k === 'meta') { targets.push(path.join(this.#dir, kindFile(k))); continue; }
      const top = k === 'schedule' ? 'schedules' : RUN_NAMES[k] ? path.join('runs', RUN_NAMES[k] as string) : path.join('nodes', (DIRS[k] as readonly string[])[0] as string);
      targets.push(path.join(this.#dir, top));
      try { assertInside(this.ctx.root, path.join(this.#dir, top)); } catch (e) { refuseWrite(e); } // a directory that leaves the repository is refused with the same error as a file
    }
    precheckTargets(this.ctx, [...targets.filter((t) => { try { return !fs.lstatSync(t).isDirectory(); } catch { return true; } }), ...extra]);
  }

  /** True when the kind holds data: a node kind needs a row of its own (a node that exists only to hold a part of another kind, such as a ref on an epic, does not make `epics` present). Stops at the first node that has one. */
  exists(kind: Kind): boolean {
    if (!this.#files(kind).length) return false;
    if (kind === 'meta' || kind === 'schedule' || RUN_NAMES[kind]) return true;
    for (const d of DIRS[kind] as readonly string[]) {
      for (const abs of listNodeFiles(this.#dir, d)) {
        const r = loadRaw(this.#dir, abs);
        if ('problem' in r || abs !== nodePath(this.#dir, d, r.node.id)) continue; // the skips of Model
        if (entryHas(kind, { dir: d, id: r.node.id, parts: decode(d, r.node), text: r.text })) return true;
      }
    }
    return false;
  }
  mtimeMs(kind: Kind): number | null {
    let max: number | null = null;
    for (const f of this.#files(kind)) { try { const m = fs.statSync(f).mtimeMs; if (max === null || m > max) max = m; } catch { /* gone */ } }
    return max;
  }
  /** The directories on the way to a kind's files (nodes, nodes/ticket, schedules, runs/findings, ...): each must be a plain directory when it exists. */
  #roads(kind: Kind): string[] {
    if (kind === 'meta') return [];
    if (kind === 'schedule') return ['schedules'];
    const run = RUN_NAMES[kind];
    if (run) return ['runs', path.join('runs', run)];
    const dirs = kind in PRIMARY ? [(PRIMARY[kind] as (typeof PRIMARY)[string]).dir] : (DIRS[kind] as readonly string[]);
    return ['nodes', ...dirs.map((d) => path.join('nodes', d))];
  }
  probe(kind: Kind, maxBytes: number): 'absent' | 'ok' | 'unsafe' {
    for (const r of this.#roads(kind)) { try { if (!fs.lstatSync(path.join(this.#dir, r)).isDirectory()) return 'unsafe'; } catch { /* absent: nothing there */ } } // a symlink, FIFO or file where a directory belongs
    const files = this.#files(kind);
    if (!files.length) return 'absent';
    for (const f of files) { let st: fs.Stats; try { st = fs.lstatSync(f); } catch { return 'unsafe'; } if (!st.isFile() || st.size > maxBytes) return 'unsafe'; }
    return 'ok';
  }
  describe(): { backend: 'entity'; root: string } { return { backend: 'entity', root: this.ctx.dir }; }
}
