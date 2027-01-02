// Shared parts of the history queries (docs/QUERY.md): the read-only database shape, the allowlists derived from the kind registry (lib/history/kinds.ts),
// the node summary every query returns for an id, and the bounds. Nothing here writes. SQL text is built only from registry constants and the
// allowlists below; every value reaches SQLite as a bound parameter.
import { EDGE_TYPES, KINDS, KIND_NAMES } from './kinds.ts';
import type { KindDef, Row } from './kinds.ts';
import { historyTableName } from './tables.ts';

/** What the queries need of an open index: `IndexHandle` of src/db.ts has it. A handle opened read-only is the intended one. */
export interface Db {
  all(sql: string, ...params: unknown[]): unknown[];
  get(sql: string, ...params: unknown[]): unknown;
}

/** A refused request (an unknown kind, edge type or column, a bad bound). The message names the allowed values. */
export class QueryError extends Error {}

/** The hard caps: a caller may ask for less, never more. */
export const HARD = Object.freeze({ nodes: 2000, fanout: 500, depth: 8, limit: 500 });
export const DEFAULTS = Object.freeze({ nodes: 500, fanout: 100, depth: 3, limit: 20 });

/** The kinds that are not entities of a graph (rows of the run log, the problem list and the ticket detail): never a node of a trace or an impact. */
const NOT_NODES: ReadonlySet<string> = new Set(['edge', 'work_item_detail', 'source_run', 'open_item']);
/** The kinds a node of a trace or impact can be, in registry order. */
const NODE_KINDS: readonly string[] = Object.freeze(KIND_NAMES.filter((k) => !NOT_NODES.has(k)));

export const tableOf = (kind: string): string => {
  if (!KINDS.has(kind)) throw new QueryError(`unknown kind "${kind}" (kinds: ${KIND_NAMES.join(', ')})`);
  return historyTableName(kind);
};
const defOf = (kind: string): KindDef => { const d = KINDS.get(kind); if (!d) throw new QueryError(`unknown kind "${kind}"`); return d; };
/** The columns of a kind's table that a query may name: id, shard, gone, seen and the registry's index columns. */
export const columnsOf = (kind: string): ReadonlySet<string> => new Set(['id', 'shard', 'gone', 'seen', ...defOf(kind).columns.map((c) => c.name)]);
export const q = (c: string): string => `"${c}"`;

const EDGE_LIST: readonly string[] = EDGE_TYPES;

export const clamp = (v: number | undefined, def: number, max: number, what: string): number => {
  if (v === undefined) return def;
  if (!Number.isInteger(v) || v < 0) throw new QueryError(`${what} must be a whole number of 0 or more`);
  return Math.min(v, max);
};

/** Parses the `json` column of a row. A row that does not parse is a damaged index: the error says which kind. */
export function parseRow(json: unknown, kind: string): Row {
  try { return JSON.parse(String(json)) as Row; } catch { throw new QueryError(`a ${kind} row of the index is not valid JSON (run \`plangraph maintain build\`)`); }
}

// ---------- the label and state of a node, per kind ----------
// A label is a column of the kind's table or a top-level field of its row (read with json_extract, a constant path); both are checked against the registry when this module loads.
export type Part = { col: string } | { field: string };
const LABEL: Readonly<Record<string, Part>> = {
  work_item: { col: 'summary' }, sprint: { col: 'name' }, board: { col: 'name' }, release: { col: 'name' }, person: { col: 'display_name' }, repo: { col: 'name' }, commit_ref: { field: 'subject' },
  pull_request: { field: 'title' }, pipeline: { col: 'name' }, package: { col: 'name' }, resource: { col: 'name' }, account: { col: 'name' }, doc: { col: 'path' }, decision: { field: 'text' },
  directory: { col: 'name' }, app_registration: { col: 'display_name' }, user_flow: { col: 'name' }, access_policy: { col: 'name' }, project: { col: 'name' }, workflow: { col: 'name' }, api_operation: { col: 'path' }, symbol: { col: 'name' }, field: { col: 'name' }, deployment: { col: 'tool' }, pipeline_run: { field: 'number' }, data_object: { col: 'full_name' }, setting: { col: 'name' },
};
/** One short state word per kind where the kind has one (a ticket's status, a pull request's state, a repo's live or retired). */
const STATE: Readonly<Record<string, Part>> = {
  work_item: { col: 'status' }, sprint: { col: 'state' }, pull_request: { col: 'state' }, resource: { col: 'state' }, directory: { col: 'status' }, decision: { col: 'status' }, repo: { col: 'disabled' }, release: { col: 'released' }, deployment: { field: 'state' }, pipeline_run: { col: 'result' }, data_object: { col: 'object_kind' },
};
/** Throws when a label or state names a kind that is not a node kind, or a column or field that the kind lacks. `what` is the table's name in the message. */
export function checkParts(parts: Readonly<Record<string, Part>>, what: string, nodeKinds: readonly string[] = NODE_KINDS): void {
  for (const [k, p] of Object.entries(parts)) {
    if (!nodeKinds.includes(k)) throw new Error(`${what} names ${k}, which is not a node kind`);
    if ('col' in p ? !columnsOf(k).has(p.col) : !defOf(k).fields.some((f) => f.name === p.field)) throw new Error(`${what} of ${k} is not a column or field of the kind`);
  }
}
checkParts(LABEL, 'label');
checkParts(STATE, 'state');
const partSql = (p: Part): string => ('col' in p ? q(p.col) : `json_extract(json,'$.${p.field}')`);
export const stateSql = (k: string): string => {
  const p = STATE[k];
  if (!p) return 'NULL';
  if (k === 'repo') return `CASE ${partSql(p)} WHEN 1 THEN 'retired' ELSE 'live' END`;
  if (k === 'release') return `CASE ${partSql(p)} WHEN 1 THEN 'released' ELSE 'unreleased' END`;
  return partSql(p);
};
/** The SQL expression of the label of a kind, for the search (a column or a constant JSON path). */
export const labelSql = (kind: string): string => { const p = LABEL[kind]; return p ? partSql(p) : q('id'); };

/** The summary of one id, whatever its kind. `kind` is null when no row of any node kind has the id (an edge may point at a row that was never loaded). */
export interface NodeInfo { id: string; kind: string | null; label: string | null; state: string | null; gone: string | null }
const NODE_SQL = NODE_KINDS.map((k) => `SELECT '${k}' AS k, ${labelSql(k)} AS label, ${stateSql(k)} AS state, gone FROM ${tableOf(k)} WHERE id = ?`).join(' UNION ALL ');
/** One statement probes the primary key of every node kind: a point lookup each, the first kind in registry order wins. */
export function nodeInfo(db: Db, id: string, cache?: Map<string, NodeInfo>): NodeInfo {
  const hit = cache?.get(id);
  if (hit) return hit;
  const rows = db.all(NODE_SQL, ...NODE_KINDS.map(() => id)) as Array<{ k: string; label: unknown; state: unknown; gone: unknown }>;
  const r = rows[0];
  const info: NodeInfo = r ? { id, kind: r.k, label: r.label === null ? null : String(r.label), state: r.state === null || r.state === undefined ? null : String(r.state), gone: typeof r.gone === 'string' ? r.gone : null } : { id, kind: null, label: null, state: null, gone: null };
  cache?.set(id, info);
  return info;
}

/** The row of one id of a known kind, or null. */
export function rowOf(db: Db, kind: string, id: string): Row | null {
  const r = db.get(`SELECT json FROM ${tableOf(kind)} WHERE id = ?`, id) as { json: unknown } | undefined;
  return r ? parseRow(r.json, kind) : null;
}

/** An edge as the queries return it (the row's own fields, plus `gone`). */
export interface EdgeInfo {
  id: string; type: string; from: string; to: string;
  confidence: 'declared' | 'deterministic' | 'inferred';
  evidence: ReadonlyArray<{ kind: string; ref?: string; weight?: number }>;
  since: string | null; until: string | null; gone: string | null;
}
function edgeOf(json: unknown): EdgeInfo {
  const r = parseRow(json, 'edge');
  return { id: String(r.id), type: String(r.type), from: String(r.from), to: String(r.to), confidence: r.confidence as EdgeInfo['confidence'], evidence: (r.evidence ?? []) as EdgeInfo['evidence'],
    since: typeof r.since === 'string' ? r.since : null, until: typeof r.until === 'string' ? r.until : null, gone: typeof r.gone === 'string' ? r.gone : null };
}

/** The weakest of confidence classes: inferred < declared < deterministic. */
const RANK = { inferred: 0, declared: 1, deterministic: 2 } as const;
export type Confidence = keyof typeof RANK;
export const weakest = (a: Confidence, b: Confidence): Confidence => (RANK[a] <= RANK[b] ? a : b);

/** `commit_ref` ids are `<repo id>@<sha>`, pull request ids `<repo id>#<number>`: the repo of such an id without a lookup. */
export const COMMIT_ID = /^(.+)@([0-9a-f]{7,64})$/;
export const PR_ID = /^(.+)#(\d+)$/;

/** A repository declares or reads hundreds of settings, and one common name joins every repository: a walk follows these only from a setting it starts at, or when asked by type. */
export const SETTING_TYPES: readonly string[] = Object.freeze(['declares', 'reads']);
export const WALKED: readonly string[] = Object.freeze(EDGE_LIST.filter((t) => !SETTING_TYPES.includes(t)));

/** The files whose setting names .NET and Windows compare without case (configuration files, Bicep app settings, C# and PowerShell code). */
const FOLDS = /\.(cs|razor|ps1|psm1|bicep)$|(^|\/)(appsettings(\.[\w-]+)*|local\.settings|launchsettings)\.json$/i;
/**
 * The setting ids that are one setting with `id`, each spelled as its repositories write it: those that differ only in letter case, when a file that .NET or Windows reads
 * names one of them. Elsewhere case tells two names apart, and the id stands alone.
 */
export function settingTwins(db: Db, id: string): string[] {
  const ids = (db.all(`SELECT id FROM ${tableOf('setting')} WHERE name = ? COLLATE NOCASE ORDER BY id`, id.slice('setting:'.length)) as Array<{ id: string }>).map((r) => r.id);
  if (ids.length === 0 || (ids.length === 1 && ids[0] === id)) return [id];
  const rows = db.all(`SELECT json FROM ${tableOf('edge')} WHERE ${q('to')} IN (${ids.map(() => '?').join(',')})`, ...ids) as Array<{ json: unknown }>;
  return rows.some((r) => edgeOf(r.json).evidence.some((e) => FOLDS.test(e.ref ?? ''))) ? ids : [id];
}

/** The edge rows of one end of an id (the target end of a setting: of every spelling of it), ordered by id, at most `limit` (the caller asks for one more than it keeps to learn whether it was clipped). */
export function edgesAt(db: Db, end: 'from' | 'to', id: string, types: readonly string[] | undefined, limit: number): EdgeInfo[] {
  const typeSql = types && types.length ? ` AND type IN (${types.map(() => '?').join(',')})` : '';
  const ids = end === 'to' && id.startsWith('setting:') ? settingTwins(db, id) : [id];
  const rows = db.all(`SELECT json FROM ${tableOf('edge')} WHERE ${q(end)} IN (${ids.map(() => '?').join(',')})${typeSql} ORDER BY id LIMIT ?`, ...ids, ...(types ?? []), limit) as Array<{ json: unknown }>;
  return rows.map((r) => edgeOf(r.json));
}
/** Refuses an edge type that the registry does not declare. */
export function checkTypes(types: readonly string[] | undefined): readonly string[] | undefined {
  if (types === undefined) return undefined;
  for (const t of types) if (!EDGE_LIST.includes(t)) throw new QueryError(`unknown edge type "${t}" (types: ${EDGE_LIST.join(', ')})`);
  return [...new Set(types)].sort();
}
