// The provider seam (docs/superpowers/plans/2026-11-25-graph-v2-amendment.md section 3.3). A provider turns data another tool saved to a file
// into observations: advisory facts about nodes of another system, kept in the uncommitted cache <dir>/cache/<provider>.jsonl and read into
// the index table `obs`. Pure: no file, no network, no process; the input is hostile JSON (or text), every string passes oneLine and a length
// cap, no key of an input object is ever used as a property name of a plain object. An observation never writes edges, schedule or tickets.
import { createHash } from 'node:crypto';
import { oneLine } from '../sanitize.ts';
import { importIssues, issueRows, unsaidFields } from '../jira/snapshot.ts';
import type { JiraIssue } from '../jira/types.ts';
import { parseLedger, parsePlan } from '../integrations/superpowers.ts';
import { EXT_REL_RE, EXT_TYPE_RE, isNodeType, sysOk, xidOk } from './files.ts';
import type { NodeType } from './files.ts';
import { readGithub } from './github.ts';
import { currentSprint } from './sprint.ts';
import { FIELD_KEY, MAX_FIELDS, MAX_LINKS, TEXT } from './obs.ts';
export { OBS_COLUMNS, obsProblem } from './obs.ts';

export type FieldValue = string | number | boolean | null;
export interface Observation { sys: string; xid: string; type: NodeType; fields: Readonly<Record<string, FieldValue>>; links: ReadonlyArray<{ rel: string; sys: string; xid: string }>; fp: string }
/** One thing the input did not carry: a stable code, how many issues it concerns (0: the whole input) and one line of plangraph's own words. */
export interface ProviderGap { code: string; count: number; text: string }
interface ProviderBatch { observations: Observation[]; warnings: string[]; dropped: number; /** what the input could not say (the `jira` provider) */ gaps?: ProviderGap[] }
export interface GraphProvider {
  readonly sys: string; readonly schema: 1;
  /** How `plangraph ingest saved` reads a file for this provider: parsed JSON, or the text itself. */
  readonly input: 'json' | 'text';
  validXid(xid: string): boolean;
  normalize(input: unknown, opts: { tenant: string; now: string; prev: ReadonlyMap<string, Observation> | null }): ProviderBatch;
}
/** A cache row: an observation plus the day it was seen (`ctx.now`). */
export type ObsRow = Observation & { seen: string };

export const MAX_OBSERVATIONS = 50000;
export const MAX_INPUT_BYTES = 8 << 20;
const MAX_WARNINGS = 20;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** The fingerprint of an observation's content (type, fields, links): equal input gives equal bytes whatever the key order. */
export function fingerprint(type: string, fields: Readonly<Record<string, FieldValue>>, links: ReadonlyArray<{ rel: string; sys: string; xid: string }>): string {
  const f = Object.keys(fields).sort().map((k) => [k, fields[k]]);
  return createHash('sha256').update(JSON.stringify([type, f, links.map((l) => [l.rel, l.sys, l.xid])])).digest('hex').slice(0, 16);
}
function build(sys: string, xid: string, type: NodeType, rawFields: Record<string, FieldValue>, rawLinks: Array<{ rel: string; sys: string; xid: string }>): Observation {
  const fields: Record<string, FieldValue> = Object.create(null);
  for (const k of Object.keys(rawFields).sort()) fields[k] = rawFields[k] as FieldValue; // sorted, so the stored bytes do not depend on the input order
  const links = [...rawLinks].sort((a, b) => (a.rel + a.sys + a.xid < b.rel + b.sys + b.xid ? -1 : 1));
  return { sys, xid, type, fields, links, fp: fingerprint(type, fields, links) };
}
const text = (s: unknown): string => oneLine(s, TEXT);
const batch = (): ProviderBatch & { seen: Set<string> } => ({ observations: [], warnings: [], dropped: 0, seen: new Set() });
const warn = (b: ProviderBatch, m: string): void => { if (b.warnings.length < MAX_WARNINGS) b.warnings.push(oneLine(m, 160)); };
function add(b: ProviderBatch & { seen: Set<string> }, o: Observation): void {
  const id = `${o.sys}\0${o.xid}`;
  if (b.seen.has(id)) { b.dropped++; return; } // the same node twice in one input: the first one stands
  if (b.observations.length >= MAX_OBSERVATIONS) { b.dropped++; return; }
  b.seen.add(id); b.observations.push(o);
}

// ---------- generic: strict plangraph-ext-batch@1 ----------
// { "schema": "plangraph-ext-batch@1", "sys": "x-<name>", "observations": [{ "xid", "type": "x-<name>.<kind>", "fields": {k: scalar}, "links": [{ "rel": "x-<name>/<rel>", "sys", "xid" }] }] }
// A generic batch can only speak about its own `x-` system and its own extension types: it cannot claim to be jira or sp.
const BATCH_SCHEMA = 'plangraph-ext-batch@1';
function genericFields(o: Record<string, unknown>): Record<string, FieldValue> | null {
  const raw = own(o, 'fields');
  if (raw === undefined) return {};
  if (!isObj(raw)) return null;
  const out: Record<string, FieldValue> = {}; let n = 0;
  for (const k of Object.keys(raw)) {
    if (!FIELD_KEY.test(k)) return null;
    const v = raw[k];
    if (++n > MAX_FIELDS) return null;
    if (typeof v === 'string') out[k] = text(v);
    else if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else return null;
  }
  return out;
}
function genericLinks(o: Record<string, unknown>): Array<{ rel: string; sys: string; xid: string }> | null {
  const raw = own(o, 'links');
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LINKS) return null;
  const out: Array<{ rel: string; sys: string; xid: string }> = [];
  for (const l of raw) {
    if (!isObj(l)) return null;
    const rel = own(l, 'rel'), sys = own(l, 'sys'), xid = own(l, 'xid');
    if (typeof rel !== 'string' || typeof sys !== 'string' || typeof xid !== 'string' || !EXT_REL_RE.test(rel) || !sysOk(sys) || !xidOk(xid)) return null;
    out.push({ rel, sys, xid });
  }
  return out;
}
const generic: GraphProvider = {
  sys: 'generic', schema: 1, input: 'json', validXid: xidOk,
  normalize(input) {
    const b = batch();
    if (!isObj(input) || own(input, 'schema') !== BATCH_SCHEMA) throw new Error(`the input is not a ${BATCH_SCHEMA} batch`);
    const sys = own(input, 'sys'), list = own(input, 'observations');
    if (typeof sys !== 'string' || !sysOk(sys) || !/^x-[a-z][a-z0-9-]{0,23}$/.test(sys)) throw new Error('a generic batch needs "sys": "x-<name>"');
    if (!Array.isArray(list)) throw new Error('a generic batch needs an "observations" array');
    for (const o of list) {
      if (!isObj(o)) { b.dropped++; continue; }
      const xid = own(o, 'xid'), type = own(o, 'type'), fields = genericFields(o), links = genericLinks(o);
      if (typeof xid !== 'string' || !xidOk(xid) || !isNodeType(type) || !EXT_TYPE_RE.test(type) || !type.startsWith(`${sys}.`) || !fields || !links) { b.dropped++; continue; }
      add(b, build(sys, xid, type, fields, links));
    }
    if (b.dropped) warn(b, `${b.dropped} observation(s) dropped (bad shape, id, type, field or link)`);
    return b;
  },
};

// ---------- jira: a snapshot of issues, read through the existing importer ----------
const JIRA_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
/** The fields only some inputs can say (the Sprint and story point custom fields); see the merge in the jira provider. */
const CARRIED = ['sprint', 'sprint_name', 'sprint_state', 'story_points'] as const;
/** The text fields of an issue and the observation field each one fills: a field the issue does not carry (unsaidFields) stays as the cache holds it. */
const SAID = [['summary', 'summary'], ['status', 'status'], ['assignee', 'assignee'], ['updated', 'updated'], ['resolutiondate', 'resolved']] as const;
/** The issues of a snapshot file (normalized by the pull or the import that wrote it), checked again: a key of the Jira shape, text fields
 *  as strings, links with a key, a direction and a relation, sprints with a numeric id, finite story points. Anything else is dropped. */
function snapshotIssues(rows: readonly unknown[]): { snapshot: { issues: JiraIssue[] }; dropped: number } {
  const str = (o: Record<string, unknown>, k: string): string => { const v = own(o, k); return typeof v === 'string' ? v : ''; };
  const issues: JiraIssue[] = []; let dropped = 0;
  for (const x of rows) {
    const key = isObj(x) ? own(x, 'key') : undefined;
    if (!isObj(x) || typeof key !== 'string' || !JIRA_KEY.test(key)) { dropped++; continue; }
    const rawLinks = own(x, 'issuelinks'), rawSprint = own(x, 'sprint'), pts = own(x, 'story_points');
    const issuelinks = (Array.isArray(rawLinks) ? rawLinks : []).filter((l): l is Record<string, unknown> => isObj(l) && typeof own(l, 'key') === 'string' && JIRA_KEY.test(own(l, 'key') as string) && (own(l, 'dir') === 'in' || own(l, 'dir') === 'out') && typeof own(l, 'rel') === 'string')
      .map((l) => ({ key: own(l, 'key') as string, type: str(l, 'type'), dir: own(l, 'dir') as 'in' | 'out', rel: own(l, 'rel') as string }));
    const it: JiraIssue = { key, summary: str(x, 'summary'), status: str(x, 'status'), assignee: str(x, 'assignee'), updated: str(x, 'updated'), resolutiondate: str(x, 'resolutiondate'), issuelinks };
    if (Array.isArray(rawSprint)) it.sprint = rawSprint.filter((p): p is Record<string, unknown> => isObj(p) && Number.isSafeInteger(own(p, 'id'))).map((p) => ({ id: own(p, 'id') as number, name: str(p, 'name'), state: str(p, 'state') }));
    if (typeof pts === 'number' && Number.isFinite(pts)) it.story_points = pts;
    issues.push(it);
  }
  return { snapshot: { issues }, dropped };
}
const jira: GraphProvider = {
  sys: 'jira', schema: 1, input: 'json', validXid: (x) => /^[A-Z][A-Z0-9]*-\d+$/.test(x),
  normalize(input, opts) {
    const b = batch(), sys = `jira:${opts.tenant}`;
    if (!sysOk(sys)) throw new Error('jira needs a tenant alias: plangraph ingest saved --sys jira FILE --tenant ALIAS (or set jira.tenant in config.json)');
    const sf = (input as { sprintField?: unknown } | null)?.sprintField; // the custom field the fetch found for the Sprint (customfield_NNNNN)
    const pf = (input as { storyPointsField?: unknown } | null)?.storyPointsField; // the custom field the fetch found for the story points
    // the snapshot `ingest jira pull --out` and `ingest jira import --out` write ({schema: 1, meta, issues}: issues already normalized) is read
    // as it is, every field checked again (the file is the user's); any other shape goes through the importer (raw issues, connector, export)
    const snap = isObj(input) && input.schema === 1 && isObj(input.meta) && Array.isArray(input.issues) ? snapshotIssues(input.issues) : null;
    const r = snap ?? importIssues(null, input as never, { now: () => new Date(opts.now), ...(typeof sf === 'string' && /^customfield_\d{1,9}$/.test(sf) ? { sprintField: sf } : {}), ...(typeof pf === 'string' && /^customfield_\d{1,9}$/.test(pf) ? { storyPointsField: pf } : {}) });
    b.dropped = r.dropped;
    // What each issue of a raw result does not say (a slimmed connector answer leaves fields out; a field left out of every copy of an issue). A snapshot says every text field.
    const unsaid = new Map<string, string[]>();
    if (!snap) for (const raw of issueRows(input as never) ?? []) { const k = raw?.key; if (typeof k !== 'string') continue; const u = unsaidFields(raw), p = unsaid.get(k); unsaid.set(k, p ? p.filter((x) => u.includes(x)) : u); }
    const tally = new Map<string, number>(), miss = (code: string): void => { tally.set(code, (tally.get(code) ?? 0) + 1); };
    // What the input can say. A pull snapshot has no sprint (unless sprint_field is set) and never a story point; an issue whose sprint is
    // `undefined` is one the input does not speak for (an empty list is a spoken "no sprint"). The story point field is asked for by id, so a
    // batch speaks for points only when it was given the field or some issue carries one.
    const pointsKnown = (typeof pf === 'string' && /^customfield_\d{1,9}$/.test(pf)) || r.snapshot.issues.some((i) => i.story_points !== undefined);
    for (const i of r.snapshot.issues) {
      const fields: Record<string, FieldValue> = { summary: text(i.summary), status: text(i.status), assignee: text(i.assignee), updated: text(i.updated), resolved: text(i.resolutiondate) };
      const now = currentSprint(i.sprint ?? []); // listed last: readers take the last id of `sprint` as the one `sprint_name` and `sprint_state` describe
      if (now !== undefined) { fields.sprint = [...(i.sprint ?? []).filter((s) => s !== now), now].map((s) => s.id).join(','); fields.sprint_name = text(now.name); fields.sprint_state = text(now.state); }
      if (i.story_points !== undefined) fields.story_points = text(String(i.story_points));
      // field-level merge: what this input cannot say stays as the cache holds it (a whole-row replacement would erase what ingest fetch stored)
      const row = opts.prev?.get(`${sys}\0${i.key}`), was = row?.fields, u = unsaid.get(i.key) ?? [];
      // never blank a known value: a text field this issue does not carry stays as the cache holds it (with no cached row nothing is invented: it stays empty, and is a gap)
      for (const [k, f] of SAID) if (u.includes(k)) { miss(f); if (was && typeof was[f] === 'string') fields[f] = was[f]; }
      if (i.sprint === undefined) miss('sprint');
      if (was) for (const k of CARRIED) if (was[k] !== undefined && fields[k] === undefined && (k === 'story_points' ? !pointsKnown : i.sprint === undefined)) fields[k] = was[k] as FieldValue;
      if (u.includes('issuelinks')) miss('links');
      const links = u.includes('issuelinks') && row ? row.links.map((l) => ({ rel: l.rel, sys: l.sys, xid: l.xid })) : i.issuelinks.filter((l) => l.dir === 'out' && l.rel.toLowerCase() === 'blocks').slice(0, MAX_LINKS).map((l) => ({ rel: 'x-jira/blocks', sys, xid: l.key }));
      add(b, build(sys, i.key, 'ticket', fields, links));
    }
    const gaps: ProviderGap[] = [];
    for (const code of [...SAID.map(([, f]) => f), 'links', 'sprint']) { const n = tally.get(code); if (n) gaps.push({ code, count: n, text: 'the input does not carry it: the cached value stays, and with no cached value it stays empty' }); }
    if (!pointsKnown && r.snapshot.issues.length) gaps.push({ code: 'story_points', count: r.snapshot.issues.length, text: 'the input names no story point field: the cached story points stay' });
    gaps.push({ code: 'history', count: 0, text: 'change history, comments, parent, issue type and sprint dates are not read into the cache: plangraph ingest source jira --saved FILE loads them into the history tier' });
    b.gaps = gaps;
    return b;
  },
};
// ---------- sp: a superpowers plan (and its ledger) ----------
// Input: { name: <repo-relative plan path>, text: <plan markdown>, ledger?: <ledger text> }. Tickets are `sp:<slug>/<id>`, the plan is a `plan` node.
const sp: GraphProvider = {
  sys: 'sp', schema: 1, input: 'text', validXid: (x) => xidOk(x),
  normalize(input) {
    const b = batch();
    if (!isObj(input) || typeof input.name !== 'string' || typeof input.text !== 'string') throw new Error('an sp input needs a plan name and text');
    const plan = parsePlan(input.text, input.name);
    const status = new Map<string, string>();
    if (typeof input.ledger === 'string') for (const e of parseLedger(input.ledger, 'ledger').entries) status.set(e.task, e.status);
    const tasks = plan.tasks.slice(0, MAX_OBSERVATIONS - 1);
    const planFields: Record<string, FieldValue> = { title: text(plan.header.title), tasks: tasks.length };
    if (xidOk(plan.path)) add(b, build('sp', plan.path, 'plan', planFields, []));
    for (const t of tasks) {
      const xid = `sp:${plan.slug}/${t.id}`;
      if (!xidOk(xid)) { b.dropped++; continue; }
      const fields: Record<string, FieldValue> = { title: text(t.title), steps: t.steps, checked: t.ticked, points: t.points };
      const s = status.get(t.id); if (s !== undefined) fields.status = text(s);
      add(b, build('sp', xid, 'ticket', fields, []));
    }
    for (const w of plan.warnings.slice(0, 3)) warn(b, w);
    return b;
  },
};

// ---------- github: PRs and branches whose name or title carries a ticket key ----------
// Input shape: lib/graph/github.ts. The cache holds the link and a few enums; nothing else about the PR.
const github: GraphProvider = {
  sys: 'github', schema: 1, input: 'json', validXid: xidOk,
  normalize(input, opts) {
    const r = readGithub(input, opts.tenant), b = batch();
    b.dropped = r.dropped;
    for (const w of r.warnings) warn(b, w);
    for (const o of r.observations) add(b, build(r.sys, o.xid, o.type, o.fields, o.links));
    return b;
  },
};

// ---------- confluence: pages fetched by lib/fetch/confluence.ts (or saved by another tool) ----------
// Input: { space: "<id>", pages: [{ id, title, status, version, updated, labels: [..], text }] }. The text is already plain; it is capped again here.
const confluence: GraphProvider = {
  sys: 'confluence', schema: 1, input: 'json', validXid: (x) => /^\d{1,20}$/.test(x),
  normalize(input, opts) {
    const b = batch(), sys = `confluence:${opts.tenant}`;
    if (!sysOk(sys)) throw new Error('confluence needs a tenant alias (--tenant ALIAS or jira.tenant in the config)');
    if (!isObj(input) || !Array.isArray(input.pages)) throw new Error('a confluence input needs "pages": [..]');
    const space = typeof input.space === 'string' && /^\d{1,20}$/.test(input.space) ? input.space : '';
    for (const p of input.pages) {
      const id = isObj(p) ? p.id : undefined;
      if (!isObj(p) || typeof id !== 'string' || !confluence.validXid(id)) { b.dropped++; continue; }
      const fields: Record<string, FieldValue> = { title: text(p.title), status: text(p.status), updated: text(p.updated), text: oneLine(p.text, 4 * TEXT - 100) };
      if (typeof p.version === 'number' && Number.isFinite(p.version)) fields.version = p.version;
      if (Array.isArray(p.labels)) fields.labels = p.labels.filter((l): l is string => typeof l === 'string').slice(0, 10).map((l) => oneLine(l, 40)).join(',');
      if (space) fields.space = space;
      add(b, build(sys, id, 'x-confluence.page', fields, []));
    }
    if (b.dropped) warn(b, `${b.dropped} page(s) dropped (bad shape or id)`);
    return b;
  },
};

/** The built-in providers (nothing loads dynamically): frozen, null-prototype; look up with providerOf (Object.hasOwn), never by a bare key. */
export const PROVIDERS: Readonly<Record<string, GraphProvider>> = Object.freeze(Object.assign(Object.create(null) as Record<string, GraphProvider>, { jira, sp, generic, github, confluence }));
export const providerOf = (name: string): GraphProvider | null => (Object.hasOwn(PROVIDERS, name) ? (PROVIDERS[name] as GraphProvider) : null);
