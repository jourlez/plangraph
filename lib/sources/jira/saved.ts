// lib/sources/jira/saved.ts: a saved Jira result (what the Atlassian connector returned, or a REST search answer another tool wrote to a file) behind the client interface
// of the Jira source, so a saved result goes through the same adapter and the same mappers as a read with a token (index.ts, map.ts). Pure: no file, no network, no
// credential; the input is hostile JSON. Nothing is invented: `settle` keeps the stored value of what an issue does not carry (keep.ts), and whatever a saved result
// cannot say is a named gap (`gaps`). See docs/sources/JIRA.md, "A saved result".
import { JiraError } from '../../jira/error.ts';
import { copiesOf, issueRows } from '../../jira/snapshot.ts';
import type { JiraAnswer, JiraClient, RawIssue } from '../../jira/types.ts';
import { joinCopies, settleIssue } from './keep.ts';
import type { Said, Stored } from './keep.ts';
import type { IssueRows } from './map.ts';
import type { Rec } from './shape.ts';
import { ISSUE_KEY_RE, PROJECT_KEY_RE, isRec, iso, num, projectOfKey, rec, str } from './shape.ts';

/** One thing a saved result did not carry: a stable code, how many issues it concerns (0: the whole result) and one line of plangraph's own words (no text of the input). */
interface SavedGap { code: string; count: number; text: string }
export interface SavedJira {
  /** Answers the reads of the Jira source from the saved issues. It sends nothing. */
  client: JiraClient;
  /** The project keys of the issues that can be loaded, sorted. */
  projects: string[];
  /** The site address, read from an issue's `webUrl` when the result carries one. */
  siteUrl?: string;
  /** Issues that can be loaded (a summary, a status, a created and an updated time). */
  issues: number;
  /** Entries without a usable issue key. */
  dropped: number;
  /** The copies of an issue the result holds, oldest first, each in the REST shape the mappers read. */
  copies(key: string): Rec[];
  /** The rows to store for an issue, given the mapped `copies` and the stored rows: each copy is settled in time order against what is stored so far, and what it does not say
   *  stays. A copy older than the stored row is left out and is a gap from then on; null when every copy is. */
  settle(key: string, copies: readonly IssueRows[], was: Stored, statusCategory: ReadonlyMap<string, string>): IssueRows | null;
  /** The gaps of one project, or of the whole result. The copies older than the stored row are known once they were settled. */
  gaps(project?: string): SavedGap[];
}

const CUSTOM_ID = /^customfield_\d{1,9}$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// A Jira field an issue may leave out, and the fields of the work item row it feeds.
const ITEM_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['issuetype', ['type', 'hierarchy']], ['resolution', ['resolution']], ['priority', ['priority']], ['resolutiondate', ['resolved']], ['duedate', ['due']], ['assignee', ['assignee']],
  ['reporter', ['reporter']], ['creator', ['creator']], ['labels', ['labels']], ['components', ['components']], ['fixVersions', ['fix_versions']], ['versions', ['affects_versions']],
  ['subtasks', ['subtasks']], ['timetracking', ['estimate_s', 'spent_s', 'remaining_s']], ['environment', ['environment']], ['security', ['security_level']], ['issuelinks', ['links']],
];
const DETAIL_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [['description', ['description']], ['attachment', ['attachments', 'x']], ['worklog', ['worklogs']]];
const TEXT: Readonly<Record<string, string>> = {
  incomplete: 'a summary, a status, a created or an updated time is missing: no history row is written for them (ask the connector for every field, or load them into the cache with plangraph ingest saved --sys jira FILE)',
  changelog: 'no change history in the file: the stored history, time in status and cycle time stay as they are (ask the connector for the changelog, or run plangraph ingest source jira)',
  older: 'the stored row is newer than a copy in the file (or that copy has no updated time): nothing of that copy is stored',
  changelog_cut: 'fewer change history entries than Jira reports: the entries in the file are added to the stored ones; time in status and cycle time stay as they are until the history is whole',
  comments: 'no comment list in the file: the stored comments stay as they are',
  comments_cut: 'fewer comments than Jira reports: the comments in the file are added to the stored ones',
  worklog_cut: 'fewer worklogs than Jira reports: the worklogs in the file are added to the stored ones',
  status_category: 'a status without its category, and no other issue in the file has it: the stored category stays while the status is the same; a new status takes the category of the stored workflows, else it is stored as not started',
  sprint_field: 'no Sprint field the result names: the stored sprints stay',
  remote_links: 'a saved result carries no remote links (pull request links); the stored ones stay',
  catalog: 'the field catalog, the workflows, the project row, its releases, its boards and the sprints that hold none of these issues are not in a saved result: plangraph ingest source jira reads them',
  removed: 'an issue deleted or moved in Jira is not detected from a saved result: a stored issue the file does not hold is left as it is',
};

/** One copy of an issue; `updated` is absent when the copy does not say it. */
interface Copy { rest: Rec; said: Said; notes: string[]; missing: string[]; updated: string | undefined }
/** An issue: its copies, oldest first, and the ones that were stored (all, until they are settled). */
interface Part { copies: Copy[]; used: Copy[] }

export function savedJira(inputs: readonly unknown[], now: () => Date = () => new Date()): SavedJira {
  // ---- the issues: one per key, with every copy of it
  const found: Rec[] = [], origins = new Set<string>(); let dropped = 0;
  const names = new Map<string, string>(); // custom field id -> display name, as far as the result says
  for (const input of inputs) {
    const top = rec(input);
    for (const [k, n] of [['sprintField', 'Sprint'], ['storyPointsField', 'Story Points']] as const) { const id = top[k]; if (typeof id === 'string' && CUSTOM_ID.test(id) && !names.has(id)) names.set(id, n); } // what `ingest fetch` found, when the file is its answer
    const rows = issueRows(input as never);
    if (!rows) throw new JiraError('bad_input', 'no issues found in the input (expected an array, {issues:[..]}, {issues:{nodes:[..]}} or one issue)');
    for (const r of rows as unknown[]) {
      const key = isRec(r) ? r.key : undefined;
      if (!isRec(r) || typeof key !== 'string' || !ISSUE_KEY_RE.test(key)) { dropped++; continue; }
      found.push(r);
      if (typeof r.webUrl === 'string') { try { const u = new URL(r.webUrl); if (u.protocol === 'https:') origins.add(u.origin); } catch { /* not an address */ } }
    }
  }
  if (origins.size > 1) throw new JiraError('bad_input', 'the issues come from more than one Jira site (their webUrl): load the result of one site at a time');
  const siteUrl = [...origins][0], raws = copiesOf(found as RawIssue[]) as unknown as Map<string, Rec[]>;
  // the connector nests custom fields under fields.customFields by display name, each { id, value }: the names are the field catalog a saved result has
  for (const r of found) {
    const cf = rec(r.fields).customFields;
    if (isRec(cf)) for (const name of Object.keys(cf)) { const e = cf[name], id = isRec(e) ? e.id : undefined; if (typeof id === 'string' && CUSTOM_ID.test(id) && !PROTO_KEYS.has(name) && name.length <= 200 && !names.has(id)) names.set(id, name); }
  }
  const idOf = (...wanted: string[]): string | undefined => [...names].find(([, n]) => wanted.includes(n))?.[0];
  const sprintId = idOf('Sprint'), pointsId = idOf('Story Points', 'Story point estimate'), epicId = idOf('Epic Link');

  // ---- each issue in the REST shape the mappers read, with what it does not say
  const parts = new Map<string, Part>(), incomplete = new Map<string, number>(), statuses = new Map<string, string>(), torn = new Set<string>();
  for (const r of found) { // the category of each status name, unless two issues disagree (two projects can use one name)
    const st = rec(rec(r.fields).status), name = str(st.name), cat = str(rec(st.statusCategory).key);
    if (name === undefined || cat === undefined) continue;
    if ((statuses.get(name) ?? cat) !== cat) torn.add(name);
    statuses.set(name, cat);
  }
  for (const name of torn) statuses.delete(name);
  const restOf = (r: Rec): Rec => {
    const f = rec(r.fields), rest: Rec = {};
    for (const k of Object.keys(f)) if (k !== 'customFields' && !PROTO_KEYS.has(k)) rest[k] = f[k];
    const cf = f.customFields;
    if (isRec(cf)) for (const name of Object.keys(cf)) { const e = cf[name], id = isRec(e) ? e.id : undefined; if (isRec(e) && typeof id === 'string' && CUSTOM_ID.test(id)) { if (!Object.hasOwn(rest, id)) rest[id] = e.value; } }
    return rest;
  };
  // what a row needs, and whether a copy says it: a copy that does not borrows it from the copy before (else after) it, and the stored value stays
  const NEEDS: ReadonlyArray<readonly [string, (f: Rec) => boolean, readonly string[]]> = [['summary', (f) => str(f.summary) !== undefined, ['summary']], ['status', (f) => str(rec(f.status).name) !== undefined, ['status', 'status_category']], ['created', (f) => iso(f.created) !== undefined, ['created']]];
  for (const [key, list] of [...raws].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // a copy without its `updated` can be of any age: it comes first, and never stands against a stored row
    const read = list.map((r) => ({ r, rest: restOf(r), updated: iso(rec(r.fields).updated) })), copies = [...read.filter((c) => !c.updated), ...read.filter((c) => c.updated)], project = projectOfKey(key);
    if (NEEDS.some(([, ok]) => !copies.some((c) => ok(c.rest))) || !copies.some((c) => c.updated)) { incomplete.set(project, (incomplete.get(project) ?? 0) + 1); continue; }
    const given = copies.map((c) => c.rest), out = copies.map((c, n) => {
      const rest = { ...c.rest }, item: string[] = [];
      for (const [field, ok, to] of NEEDS) if (!ok(rest)) { item.push(...to); rest[field] = [...given.slice(0, n).reverse(), ...given.slice(n + 1)].find(ok)?.[field]; }
      if (!c.updated) rest.updated = rest.created;
      return copyOf(key, c.r, rest, item, c.updated);
    });
    parts.set(key, { copies: out, used: out });
  }
  function copyOf(key: string, r: Rec, rest: Rec, item: string[], updated: string | undefined): Copy {
    const has = (k: string): boolean => Object.hasOwn(rest, k);
    const detail: string[] = ['remote_links'], notes: string[] = ['remote_links'], missing: string[] = [], cut: Said['cut'] = {};
    for (const [field, to] of ITEM_FIELDS) if (!has(field)) { item.push(...to); missing.push(field); }
    for (const [field, to] of DETAIL_FIELDS) if (!has(field)) { detail.push(...to); missing.push(field); }
    const epic = epicId !== undefined && str(rest[epicId]) !== undefined; // an empty Epic Link says nothing about the parent
    if (!has('parent') && !epic) { item.push('parent', 'epic'); missing.push('parent'); }
    if (sprintId === undefined || !has(sprintId)) { item.push('sprints'); notes.push('sprint_field'); }
    if (pointsId === undefined || !has(pointsId)) { item.push('points'); missing.push('story points'); }
    const st = rec(rest.status), category = str(rec(st.statusCategory).key);
    if (!item.includes('status') && category === undefined && !statuses.has(str(st.name) as string)) notes.push('status_category');
    // lists the answer may cut short: the adapter is told the list is whole and asks for nothing; settle merges a cut one into the stored one
    const cl = rec(r.changelog);
    if (Array.isArray(cl.histories)) { const n = num(cl.total) ?? 0; if (n > cl.histories.length) { notes.push('changelog_cut'); cut.changelog = n; } }
    else { detail.push('changelog'); notes.push('changelog'); }
    const cm = rec(rest.comment);
    if (Array.isArray(cm.comments)) { const n = num(cm.total) ?? 0; if (n > cm.comments.length) { notes.push('comments_cut'); cut.comments = n; } rest.comment = { ...cm, total: cm.comments.length }; }
    else { detail.push('comments'); notes.push('comments'); }
    const wl = rec(rest.worklog);
    if (Array.isArray(wl.worklogs)) { const n = num(wl.total) ?? 0; if (n > wl.worklogs.length) { notes.push('worklog_cut'); cut.worklogs = n; } rest.worklog = { ...wl, total: wl.worklogs.length }; }
    else if (has('worklog')) { detail.push('worklogs'); missing.push('worklog'); }
    return { rest: { id: r.id, key, fields: rest, ...(Array.isArray(cl.histories) ? { changelog: { histories: cl.histories, total: cl.histories.length } } : {}) }, said: { item, detail, carries: has, cut, category: item.includes('status') ? undefined : category, epic }, notes, missing, updated };
  }
  const projects = [...new Set([...parts.keys()].map(projectOfKey))].filter((p) => PROJECT_KEY_RE.test(p)).sort();
  const ofProject = (p: string | undefined): Part[] => [...parts].filter(([k]) => p === undefined || projectOfKey(k) === p).map(([, v]) => v);
  const ofJql = (jql: unknown): Part[] => ofProject(/\bproject = "([A-Z][A-Z0-9]*)"/.exec(String(jql))?.[1] ?? '');

  /** What the newest state of an issue in the file does not say: read from its newest copy, and from the others of the same `updated`. */
  function unsaidBy(p: Part): { notes: Set<string>; missing: string[] } {
    const time = p.used.at(-1)?.updated, top = p.used.filter((c) => c.updated === time), notes = new Set<string>();
    for (const code of ['changelog', 'comments', 'status_category', 'sprint_field', 'remote_links']) if (top.every((c) => c.notes.includes(code))) notes.add(code);
    const absent = (c: Copy, list: string): boolean => c.notes.includes(list) || (list === 'worklog' && c.missing.includes(list));
    for (const list of ['changelog', 'comments', 'worklog']) if (!top.every((c) => absent(c, list)) && top.every((c) => absent(c, list) || c.notes.includes(`${list}_cut`))) notes.add(`${list}_cut`);
    return { notes, missing: (top[0] as Copy).missing.filter((m) => top.every((c) => c.missing.includes(m))) };
  }
  function gaps(project?: string): SavedGap[] {
    const mine = ofProject(project), out: SavedGap[] = [];
    const lost = project === undefined ? [...incomplete.values()].reduce((a, b) => a + b, 0) : incomplete.get(project) ?? 0;
    if (lost) out.push({ code: 'incomplete', count: lost, text: TEXT.incomplete as string });
    const older = mine.filter((p) => p.used.length < p.copies.length).length;
    if (older) out.push({ code: 'older', count: older, text: TEXT.older as string });
    if (!mine.length) return out;
    const says = mine.filter((p) => p.used.length > 0).map(unsaidBy);
    for (const code of ['changelog', 'changelog_cut', 'comments', 'comments_cut', 'worklog_cut', 'status_category', 'sprint_field', 'remote_links']) {
      const n = says.filter((s) => s.notes.has(code)).length;
      if (n) out.push({ code, count: n, text: TEXT[code] as string });
    }
    const fields = new Map<string, number>();
    for (const s of says) for (const m of s.missing) fields.set(m, (fields.get(m) ?? 0) + 1);
    if (fields.size) { const n = says.filter((s) => s.missing.length > 0).length; out.push({ code: 'fields', count: n, text: `not every field is in the file (${[...fields].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, c]) => `${f} ${c}`).join(', ')}): the stored value of each stays` }); }
    out.push({ code: 'catalog', count: 0, text: TEXT.catalog as string }, { code: 'removed', count: 0, text: TEXT.removed as string });
    return out;
  }

  function settle(key: string, copies: readonly IssueRows[], was: Stored, statusCategory: ReadonlyMap<string, string>): IssueRows | null {
    const p = parts.get(key) as Part, used: { rows: IssueRows; said: Said; copy: Copy }[] = []; // every issue the client answers with has a part, and a mapped row per copy
    let now = was, kept: Pick<IssueRows, 'item' | 'detail'> | null = null;
    for (const [n, copy] of p.copies.entries()) {
      const rows = copies[n] as IssueRows, next = copy.updated === undefined && was.item ? null : settleIssue(rows, copy.said, now, statusCategory);
      if (next) { kept = next; now = next; used.push({ rows, said: copy.said, copy }); }
    }
    p.used = used.map((u) => u.copy);
    return kept && joinCopies(kept, used);
  }

  // ---- the client: the reads of lib/sources/jira/index.ts, answered from the file
  const NO = 'a saved result holds no answer for this read';
  const fieldList = [...names].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, name]) => ({ id, name, custom: true }));
  const statusList = [...statuses].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, key]) => ({ name, statusCategory: { key } }));
  const client: JiraClient = Object.freeze({
    mode: 'scoped' as const, identity: Object.freeze({}), now,
    verify: async () => ({ timeZone: 'UTC' }),
    count: async (jql: string) => ofJql(jql).length,
    search: async () => ({ issues: [], last: true }),
    issue: async () => { throw new JiraError('not_found', NO); },
    changelog: async () => [],
    async request(method: string, path: string, opts?: { body?: unknown }): Promise<JiraAnswer> {
      const answer = (v: unknown): JiraAnswer => v as JiraAnswer; // the adapter reads every answer through its own shape tests
      if (method === 'POST' && path === '/rest/api/3/search/jql') return answer({ issues: ofJql(rec(opts?.body).jql).map((p) => p.copies.at(-1)?.rest), isLast: true });
      if (method !== 'GET') throw new JiraError('read_only', NO);
      if (path === '/rest/api/3/field') return answer(fieldList);
      if (path === '/rest/api/3/status') return answer(statusList);
      if (path === '/rest/api/3/project/search') return answer({ values: projects.map((key) => ({ key })), isLast: true }); // no name: a saved result writes no project row
      if (/^\/rest\/api\/3\/project\/[A-Z][A-Z0-9]*\/versions$/.test(path)) return answer([]);
      if (path === '/rest/agile/1.0/board') return answer({ values: [], isLast: true });
      if (/^\/rest\/api\/3\/issue\/[A-Z][A-Z0-9]*-\d+\/comment$/.test(path)) return answer({ comments: [] });
      if (/^\/rest\/api\/3\/issue\/[A-Z][A-Z0-9]*-\d+\/worklog$/.test(path)) return answer({ worklogs: [] });
      throw new JiraError('not_found', NO);
    },
  });
  return { client, projects, copies: (key) => (parts.get(key)?.copies ?? []).map((c) => c.rest), ...(siteUrl !== undefined ? { siteUrl } : {}), issues: parts.size, dropped, settle, gaps };
}
