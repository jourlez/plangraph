// lib/sources/jira/saved.ts: a saved Jira result (what the Atlassian connector returned, or a REST search answer another tool wrote to a file) behind the client interface
// of the Jira source, so a saved result goes through the same adapter and the same mappers as a read with a token (index.ts, map.ts). Pure: no file, no network, no
// credential; the input is hostile JSON. Nothing is invented: `settle` keeps the stored value of what an issue does not carry (keep.ts), and whatever a saved result
// cannot say is a named gap (`gaps`). See docs/sources/JIRA.md, "A saved result".
import { JiraError } from '../../jira/error.ts';
import { issueRows, mergeCopies } from '../../jira/snapshot.ts';
import type { JiraAnswer, JiraClient, RawIssue } from '../../jira/types.ts';
import { settleIssue } from './keep.ts';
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
  /** The rows to store for an issue, given the stored ones: what the issue does not say stays as stored. Null when the stored row is newer: nothing of this copy is stored,
   *  and the copy is a gap from then on. */
  settle(key: string, rows: IssueRows, was: Stored, statusCategory: ReadonlyMap<string, string>): Pick<IssueRows, 'item' | 'detail'> | null;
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
  older: 'the stored row is newer than the copy in the file: nothing of the copy is stored',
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

interface Part { rest: Rec; said: Said; notes: string[]; missing: string[]; older: boolean }

export function savedJira(inputs: readonly unknown[], now: () => Date = () => new Date()): SavedJira {
  // ---- the issues: one per key (the newest copy, the others fill what it leaves out)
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
  const siteUrl = [...origins][0], raws = new Map((mergeCopies(found as RawIssue[]) as Rec[]).map((r) => [r.key as string, r]));
  // the connector nests custom fields under fields.customFields by display name, each { id, value }: the names are the field catalog a saved result has
  for (const r of raws.values()) {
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
  for (const [key, r] of [...raws].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const f = rec(r.fields), rest: Rec = {};
    for (const k of Object.keys(f)) if (k !== 'customFields' && !PROTO_KEYS.has(k)) rest[k] = f[k];
    const cf = f.customFields;
    if (isRec(cf)) for (const name of Object.keys(cf)) { const e = cf[name], id = isRec(e) ? e.id : undefined; if (isRec(e) && typeof id === 'string' && CUSTOM_ID.test(id)) { if (!Object.hasOwn(rest, id)) rest[id] = e.value; } }
    const project = projectOfKey(key);
    if (!str(rest.summary) || !str(rec(rest.status).name) || !iso(rest.created) || !iso(rest.updated)) { incomplete.set(project, (incomplete.get(project) ?? 0) + 1); continue; }
    const has = (k: string): boolean => Object.hasOwn(rest, k);
    const item: string[] = [], detail: string[] = ['remote_links'], notes: string[] = ['remote_links'], missing: string[] = [], cut: Said['cut'] = {};
    for (const [field, to] of ITEM_FIELDS) if (!has(field)) { item.push(...to); missing.push(field); }
    for (const [field, to] of DETAIL_FIELDS) if (!has(field)) { detail.push(...to); missing.push(field); }
    const epic = epicId !== undefined && str(rest[epicId]) !== undefined; // an empty Epic Link says nothing about the parent
    if (!has('parent') && !epic) { item.push('parent', 'epic'); missing.push('parent'); }
    if (sprintId === undefined || !has(sprintId)) { item.push('sprints'); notes.push('sprint_field'); }
    if (pointsId === undefined || !has(pointsId)) { item.push('points'); missing.push('story points'); }
    const st = rec(rest.status), category = str(rec(st.statusCategory).key);
    if (category === undefined && !statuses.has(str(st.name) as string)) notes.push('status_category');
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
    parts.set(key, { rest: { id: r.id, key, fields: rest, ...(Array.isArray(cl.histories) ? { changelog: { histories: cl.histories, total: cl.histories.length } } : {}) }, said: { item, detail, carries: has, cut, category, epic }, notes, missing, older: false });
  }
  const projects = [...new Set([...parts.keys()].map(projectOfKey))].filter((p) => PROJECT_KEY_RE.test(p)).sort();
  const ofProject = (p: string | undefined): Part[] => [...parts].filter(([k]) => p === undefined || projectOfKey(k) === p).map(([, v]) => v);
  const ofJql = (jql: unknown): Part[] => ofProject(/\bproject = "([A-Z][A-Z0-9]*)"/.exec(String(jql))?.[1] ?? '');

  function gaps(project?: string): SavedGap[] {
    const mine = ofProject(project), out: SavedGap[] = [];
    const lost = project === undefined ? [...incomplete.values()].reduce((a, b) => a + b, 0) : incomplete.get(project) ?? 0;
    if (lost) out.push({ code: 'incomplete', count: lost, text: TEXT.incomplete as string });
    const older = mine.filter((p) => p.older).length;
    if (older) out.push({ code: 'older', count: older, text: TEXT.older as string });
    if (!mine.length) return out;
    for (const code of ['changelog', 'changelog_cut', 'comments', 'comments_cut', 'worklog_cut', 'status_category', 'sprint_field', 'remote_links']) {
      const n = mine.filter((p) => !p.older && p.notes.includes(code)).length;
      if (n) out.push({ code, count: n, text: TEXT[code] as string });
    }
    const fields = new Map<string, number>();
    for (const p of mine) if (!p.older) for (const m of p.missing) fields.set(m, (fields.get(m) ?? 0) + 1);
    if (fields.size) { const n = mine.filter((p) => !p.older && p.missing.length > 0).length; out.push({ code: 'fields', count: n, text: `not every field is in the file (${[...fields].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, c]) => `${f} ${c}`).join(', ')}): the stored value of each stays` }); }
    out.push({ code: 'catalog', count: 0, text: TEXT.catalog as string }, { code: 'removed', count: 0, text: TEXT.removed as string });
    return out;
  }

  function settle(key: string, rows: IssueRows, was: Stored, statusCategory: ReadonlyMap<string, string>): Pick<IssueRows, 'item' | 'detail'> | null {
    const p = parts.get(key) as Part, kept = settleIssue(rows, p.said, was, statusCategory); // every issue the client answers with has a part
    p.older = kept === null;
    return kept;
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
      if (method === 'POST' && path === '/rest/api/3/search/jql') return answer({ issues: ofJql(rec(opts?.body).jql).map((p) => p.rest), isLast: true });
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
  return { client, projects, ...(siteUrl !== undefined ? { siteUrl } : {}), issues: parts.size, dropped, settle, gaps };
}
