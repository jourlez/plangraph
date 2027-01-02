// find: one text, every kind, ranked. The ranks, best first:
//   id     the text is a row's id, or its key (a ticket key, a repo, package or resource name, a sha, a client id)
//   key    the text is the start of an id or of a key
//   label  the text is inside the row's title (a ticket summary, a name, a commit subject, a pull request title)
//   text   the text is inside the body (a ticket description or comment, a document, a pull request description, a decision)
// Matching is case-insensitive for ASCII (SQLite LIKE). A ticket's detail row is folded into the ticket: one hit, `where` says which parts matched.
import { DEFAULTS, HARD, QueryError, clamp, columnsOf, labelSql, parseRow, q, settingTwins, stateSql, tableOf } from './query-core.ts';
import type { Db } from './query-core.ts';
import { KINDS, KIND_NAMES } from './kinds.ts';

/** @public */
export type Rank = 'id' | 'key' | 'label' | 'text';
const RANKS: readonly Rank[] = ['id', 'key', 'label', 'text'];
export interface FindOptions {
  /** Only these kinds (default every kind that can be searched). */
  kinds?: readonly string[];
  /** At most this many hits (default 20, at most 500). */
  limit?: number;
  /** true: leave out rows marked gone (default false: they are returned with `gone` set). */
  live?: boolean;
}
/** @public */
export interface FindHit { id: string; kind: string; rank: Rank; label: string | null; state: string | null; gone: string | null; /** which parts matched: `id`, `key`, `label`, `summary`, `description`, `comment:<id>`, `text` */ where: string[]; /** for a text hit, the part (`description`, `comment:<id>`, a body field) to a window of its text around the first match */ excerpts?: Record<string, string>; /** a setting only: its other spellings, one setting to .NET and Windows (settingTwins) */ also?: string[] }
export interface Found { text: string; hits: FindHit[]; /** true when more rows matched than `limit` */ truncated: boolean }

/** What can be searched in each kind: a `key` column (exact and prefix), and the body fields (top-level fields of the row, read in code after a LIKE on the stored row narrowed the candidates). */
export interface Spec { key?: string; body?: readonly string[]; /** top-level fields that hold a list of strings (a commit's changed paths): a match names the matching entries */ lists?: readonly string[]; bodyIsDetail?: boolean }
const SPEC: Readonly<Record<string, Spec>> = {
  work_item: { key: 'key' }, work_item_detail: { bodyIsDetail: true }, sprint: {}, board: {}, release: {}, person: {}, repo: { key: 'name' }, commit_ref: { key: 'sha', lists: ['paths'] }, pull_request: { body: ['description'] },
  pipeline: {}, package: { key: 'name' }, resource: { key: 'name' }, account: {}, doc: { key: 'path', body: ['text'] }, decision: {}, directory: { key: 'tenant_id' }, app_registration: { key: 'client_id' },
  user_flow: {}, access_policy: {}, project: { key: 'key' }, workflow: {}, field: {}, api_operation: { key: 'operation_id', body: ['path', 'summary'] }, symbol: { key: 'name', body: ['symbol', 'documentation'] },
  deployment: { key: 'commit', body: ['message'] }, pipeline_run: { key: 'commit' }, data_object: { key: 'name' }, setting: { key: 'name' },
};
const SEARCH_KINDS: readonly string[] = KIND_NAMES.filter((k) => k in SPEC);
/** Throws when a spec names something that is not a kind of the registry, a key that is not a column of its table, or a body field that the kind lacks. */
export function checkSpec(spec: Readonly<Record<string, Spec>>): void {
  for (const [k, s] of Object.entries(spec)) {
    const def = KINDS.get(k);
    if (!def) throw new Error(`find: ${k} is not a kind`);
    if (s.key !== undefined && !columnsOf(k).has(s.key)) throw new Error(`find: ${k}.${s.key} is not a column`);
    for (const f of s.body ?? []) if (!def.fields.some((x) => x.name === f)) throw new Error(`find: ${k}.${f} is not a field`);
  }
}
checkSpec(SPEC);

const likeEsc = (t: string): string => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/** The text as it is inside the stored JSON of a row (quotes, backslashes and control characters escaped), for the LIKE that narrows candidates. */
const inJson = (t: string): string => JSON.stringify(t).slice(1, -1);
const past = (t: string): string => `${t.slice(0, -1)}${String.fromCharCode(t.charCodeAt(t.length - 1) + 1)}`; // the first string after every string that starts with t
const has = (hay: unknown, t: string): boolean => typeof hay === 'string' && hay.toLowerCase().includes(t.toLowerCase());
/** The EXCERPT_CHARS window of `hay` around the first match of `t`, cut at word-free boundaries with `...` marking each cut; whitespace is folded to single spaces. */
const EXCERPT_CHARS = 240;
const excerpt = (hay: unknown, t: string): string => {
  const flat = String(hay).replace(/\s+/g, ' ').trim(), at = Math.max(0, flat.toLowerCase().indexOf(t.toLowerCase()));
  const from = Math.max(0, at - Math.floor((EXCERPT_CHARS - t.length) / 2)), to = Math.min(flat.length, from + EXCERPT_CHARS);
  return `${from > 0 ? '...' : ''}${flat.slice(from, to)}${to < flat.length ? '...' : ''}`;
};

interface Row0 { id: string; label: unknown; state: unknown; gone: unknown }
export function find(db: Db, text: string, opts: FindOptions = {}): Found {
  const t = text.trim();
  const limit = Math.max(1, clamp(opts.limit, DEFAULTS.limit, HARD.limit, 'limit'));
  if (t.length === 0 || t.length > 200) return { text, hits: [], truncated: false };
  const kinds = opts.kinds ?? SEARCH_KINDS;
  for (const k of kinds) if (!SEARCH_KINDS.includes(k)) throw new QueryError(`kind "${k}" cannot be searched (kinds: ${SEARCH_KINDS.join(', ')})`);
  const want = SEARCH_KINDS.filter((k) => kinds.includes(k) && k !== 'work_item_detail');
  const searchDetail = kinds.includes('work_item') || kinds.includes('work_item_detail'); // a ticket's detail row is part of the ticket: asking for either searches both
  const goneSql = opts.live ? ' AND gone IS NULL' : '';
  const keys = [...new Set([t, t.toUpperCase()])]; // ticket keys are upper case, names as stored: try both spellings
  const got = new Map<string, FindHit>();
  const add = (kind: string, r: Row0, rank: Rank, where: string, text?: string): void => {
    const id = r.id, folded = kind === 'work_item_detail' ? 'work_item' : kind, k = `${folded}\u0000${id}`, prior = got.get(k);
    if (prior) { if (!prior.where.includes(where)) prior.where.push(where); if (text !== undefined) (prior.excerpts ??= {})[where] = text; return; } // ranks are asked best first, so a hit that is already there has the better rank
    got.set(k, { id, kind: folded, rank, label: r.label === null || r.label === undefined ? null : String(r.label), state: r.state === null || r.state === undefined ? null : String(r.state), gone: typeof r.gone === 'string' ? r.gone : null, where: [where], ...(text === undefined ? {} : { excerpts: { [where]: text } }) });
  };
  let scanClipped = false; // a LIKE over stored rows also matches field names and ids: it reads at most 4 pages of candidates, and a full read says more may exist
  const cap = limit + 1; // one more than kept per query, so a full page tells the caller more exists
  const base = (kind: string): string => `SELECT id, ${labelSql(kind)} AS label, ${stateSql(kind)} AS state, gone FROM ${tableOf(kind)}`;
  const run = (sql: string, kind: string, rank: Rank, where: string, ...p: unknown[]): void => { for (const r of db.all(`${sql} LIMIT ?`, ...p, cap) as Row0[]) add(kind, r, rank, where); };

  // rank id: exact id, exact key
  for (const k of want) {
    run(`${base(k)} WHERE id = ?${goneSql}`, k, 'id', 'id', t);
    const key = SPEC[k]?.key;
    if (key) for (const v of keys) run(`${base(k)} WHERE ${q(key)} = ?${goneSql}`, k, 'id', 'key', v);
  }
  // rank key: the start of an id or a key (a range on the index: no scan)
  for (const k of want) {
    for (const v of keys) run(`${base(k)} WHERE id >= ? AND id < ?${goneSql}`, k, 'key', 'id', v, past(v));
    const key = SPEC[k]?.key;
    if (key) for (const v of keys) run(`${base(k)} WHERE ${q(key)} >= ? AND ${q(key)} < ?${goneSql}`, k, 'key', 'key', v, past(v));
  }
  // rank label: the text inside the title (a LIKE over the label column, or over the stored row for a field label, then confirmed on the field)
  for (const k of want) {
    const expr = labelSql(k);
    if (expr.startsWith('json_extract')) {
      for (const r of db.all(`${base(k)} WHERE json LIKE ? ESCAPE '\\'${goneSql} LIMIT ?`, likeEsc(inJson(t)), cap * 4) as Row0[]) if (has(r.label, t)) add(k, r, 'label', 'label');
    } else run(`${base(k)} WHERE ${expr} LIKE ? ESCAPE '\\'${goneSql}`, k, 'label', k === 'work_item' ? 'summary' : 'label', likeEsc(t));
  }
  // rank text: the body. A ticket's detail row (description, comments), a document's text, a pull request's description. The detail rows are the big table: asked last, and only while the page is not full of better hits.
  const full = (): boolean => [...got.values()].filter((h) => h.rank !== 'text').length >= limit;
  for (const k of searchDetail ? [...want, 'work_item_detail'] : want) {
    if (full()) break;
    const bodyFields = SPEC[k]?.body;
    if (SPEC[k]?.bodyIsDetail) {
      const rows = db.all(`SELECT id, json, gone FROM ${tableOf(k)} WHERE json LIKE ? ESCAPE '\\'${goneSql} LIMIT ?`, likeEsc(inJson(t)), cap * 4) as Array<{ id: string; json: unknown; gone: unknown }>;
      if (rows.length === cap * 4) scanClipped = true;
      for (const r of rows) {
        const d = parseRow(r.json, k), parts: Array<[string, string]> = [];
        if (has(d.description, t)) parts.push(['description', excerpt(d.description, t)]);
        for (const c of (d.comments as Array<{ id?: unknown; body?: unknown }>)) if (has(c.body, t)) parts.push([`comment:${String(c.id)}`, excerpt(c.body, t)]);
        if (parts.length === 0) continue;
        const item = db.get(`${base('work_item')} WHERE id = ?`, r.id) as Row0 | undefined;
        for (const [p, x] of parts) add(k, item ?? { id: r.id, label: null, state: null, gone: r.gone }, 'text', p, x);
      }
    } else if (bodyFields || SPEC[k]?.lists) {
      for (const r of db.all(`SELECT id, json, ${labelSql(k)} AS label, ${stateSql(k)} AS state, gone FROM ${tableOf(k)} WHERE json LIKE ? ESCAPE '\\'${goneSql} LIMIT ?`, likeEsc(inJson(t)), cap * 4) as Array<Row0 & { json: unknown }>) {
        const row = parseRow(r.json, k);
        for (const f of bodyFields ?? []) if (has(row[f], t)) add(k, r, 'text', f, excerpt(row[f], t));
        for (const f of SPEC[k]?.lists ?? []) { const hit = (Array.isArray(row[f]) ? (row[f] as unknown[]) : []).filter((v) => has(v, t)); if (hit.length) add(k, r, 'text', f, `${hit.slice(0, 3).join(' ')}${hit.length > 3 ? ` (+${hit.length - 3} more)` : ''}`); }
      }
    }
  }
  const order = (h: FindHit): [number, number, string] => [RANKS.indexOf(h.rank), KIND_NAMES.indexOf(h.kind), h.id];
  const all = [...got.values()].sort((a, b) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : 1); }); // ids of one kind are unique, so two hits never tie
  for (const h of all) h.where.sort();
  // the spellings of one setting are one hit: the best ranked, which names the others
  const taken = new Set<string>(), folded: FindHit[] = [];
  for (const h of all) {
    if (h.kind === 'setting') {
      if (taken.has(h.id)) continue;
      const also = settingTwins(db, h.id).filter((i) => i !== h.id);
      for (const i of also) taken.add(i);
      if (also.length > 0) h.also = also;
    }
    folded.push(h);
  }
  return { text, hits: folded.slice(0, limit), truncated: folded.length > limit || scanClipped };
}
