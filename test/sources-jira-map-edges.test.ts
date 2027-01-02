// Tests for lib/sources/jira/map.ts: the pure mappers turn odd, partial and hostile Jira answers into stable row drafts, or into null when a row cannot stand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapBoard, mapField, mapIssue, mapProject, mapRelease, mapSprint, mapWorkflow, supersedesEdge } from '../lib/sources/jira/map.ts';
import type { IssueExtra, MapEnv } from '../lib/sources/jira/map.ts';
import { context } from './sources-jira-double.ts';

type R = Record<string, any>;
const FIELDS: [string, { name: string; custom: boolean; schemaCustom?: string }][] = [['customfield_1', { name: 'Sprint', custom: true }], ['customfield_2', { name: 'Story point estimate', custom: true }], ['customfield_3', { name: 'Epic Link', custom: true }], ['customfield_9', { name: 'Team', custom: true }], ['customfield_0', { name: '', custom: true }]];
const env = (fields = FIELDS): MapEnv => ({ ctx: context().ctx, siteUrl: 'https://jira.example.test', tenant: 'tn', fields: new Map(fields), statusCategory: new Map([['Done', 'done'], ['Open', 'new'], ['Doing', 'indeterminate']]) });
const none: IssueExtra = { comments: [], changelog: [], worklogs: [], remoteLinks: [] };
const base = (over: R = {}, fields: R = {}): R => ({ key: 'ACME-1', id: '10', fields: { summary: 'S', status: { name: 'Open' }, created: '2026-03-02T09:00:00.000+0000', updated: '2026-03-03T09:00:00.000+0000', ...fields }, ...over });
const issue = (raw: R, extra: Partial<IssueExtra> = {}, e = env()) => {
  const r = mapIssue(raw, { ...none, ...extra }, e);
  assert.ok(r);
  return r as { item: R; detail: R; edges: R[]; sprints: R[]; formerKeys: string[]; mirror: string[]; unknownAdf: string[] };
};

test('small kinds return null without their required members and keep optional ones out when absent', () => {
  const e = env();
  assert.equal(mapField({ id: 'f' }, e), null);
  assert.equal(mapField({ name: 'n' }, e), null);
  assert.deepEqual((mapField({ id: 'f', name: 'N', schema: 'bad' }, e) as R).custom, false);
  assert.equal((mapField({ id: 'f', name: 'N', schema: { type: 'string' }, custom: true }, e) as R).type, 'string');
  assert.equal(mapProject({ key: 'K' }, e), null);
  assert.equal(mapProject({ name: 'N' }, e), null);
  assert.equal((mapProject({ key: 'K', name: 'N', issueTypes: [{ name: 'Bug' }, { name: 'Bug' }, {}] }, e) as R).issue_types.length, 1);
  assert.equal('issue_types' in (mapProject({ key: 'K', name: 'N' }, e) as R), false);
  assert.equal(mapRelease({ name: 'v' }, 'K', e), null);
  assert.equal(mapRelease({ id: 1 }, 'K', e), null);
  assert.equal((mapRelease({ id: 1, name: 'v', archived: true }, 'K', e) as R).archived, true);
  assert.equal('archived' in (mapRelease({ id: 1, name: 'v', archived: 'yes' }, 'K', e) as R), false);
  assert.equal(mapBoard({ name: 'b' }, e), null);
  assert.equal(mapBoard({ id: 1 }, e), null);
  assert.deepEqual((mapBoard({ id: 1, name: 'b' }, e) as R).projects, []);
  assert.deepEqual((mapBoard({ id: 1, name: 'b', location: { projectKey: 'K' } }, e) as R).projects, ['K']);
  assert.equal(mapSprint({ name: 'n', state: 'active' }, e), null);
  assert.equal(mapSprint({ id: 1, state: 'active' }, e), null);
  assert.equal(mapSprint({ id: 1, name: 'n' }, e), null);
  assert.equal((mapSprint({ id: 1, name: 'n', state: 'active', boardId: 4 }, e) as R).board, 'jira:4');
  assert.equal((mapSprint({ id: 1, name: 'n', state: 'active', originBoardId: 5, boardId: 4 }, e) as R).board, 'jira:5');
  assert.equal('board' in (mapSprint({ id: 1, name: 'n', state: 'active' }, e) as R), false);
});

test('workflows resolve status references and drop what lacks an id, a name or a target', () => {
  const e = env();
  const refs = { statuses: new Map<string, R>([['r1', { id: 1, name: 'Open' }], ['r2', { id: '2', statusCategory: 'DONE' }], ['r3', { name: 'Done', statusCategory: 'DONE' }]]), projects: new Map([['9', 'K']]) };
  assert.equal(mapWorkflow({ statuses: [] }, new Map(), e, refs), null);
  assert.equal(mapWorkflow({ id: 'e' }, new Map(), e, refs), null);
  const w = mapWorkflow({ id: 'w1', name: 'Flow', scope: { type: 'PROJECT', project: { id: '9' } }, statuses: [{ statusReference: 'r1' }, { statusReference: 'r2' }, { statusReference: 'r3' }, { statusReference: 'nope' }], transitions: [{ id: 5, name: 'go', links: [{ fromStatusReference: 'r1' }, { fromStatusReference: 'nope' }, {}], toStatusReference: 'r2' }, { id: 6, links: [] }, { toStatusReference: 'r1' }] }, new Map([['Open', 'new']]), e, refs) as R;
  assert.equal(w.id, 'jira:w1');
  assert.equal(w.project, 'K');
  assert.deepEqual(w.statuses, [{ id: '1', name: 'Open', category: 'new' }, { name: 'Done', category: 'done' }]);
  assert.deepEqual(w.transitions, [{ id: '5', name: 'go', from: ['1'], to: '2' }, { from: [], to: '1' }]);
});

test('an answer without a usable key, summary, status or times gives null, and a bare issue gets defaults', () => {
  const e = env();
  for (const raw of [{}, { key: 'lower-1' }, base({ key: 'NODASH' }), base({}, { summary: '' }), base({}, { status: {} }), base({}, { created: 'x' }), base({}, { updated: undefined })]) assert.equal(mapIssue(raw, none, e), null);
  const r = issue(base());
  assert.equal(r.item.project, 'ACME');
  assert.equal(r.item.type, 'Unknown');
  assert.equal(r.item.status_category, 'new');
  assert.deepEqual(r.item.workflow, { status_since: '2026-03-02T09:00:00.000Z' });
  assert.deepEqual(r.item.derived, { time_in_status: {}, reopen_count: 0 });
  assert.deepEqual(r.item.counts, { comments: 0, changes: 0, attachments: 0, worklogs: 0, remote_links: 0 });
  assert.equal('x' in r.item, false);
  assert.equal('media_refs' in r.detail, false);
  const bare = issue(base({}, { customfield_5: 4, customfield_6: 'ACME-2', labels: ['b', 3, 'a'], components: [{ name: 'c' }, {}] }), {}, env([]));
  assert.equal(bare.item.points, undefined);
  assert.equal(bare.item.parent, undefined);
  assert.deepEqual(bare.item.labels, ['a', 'b']);
  assert.deepEqual(bare.item.components, ['c']);
  assert.equal(issue(base({}, { status: { name: 'Doing', statusCategory: { key: 'indeterminate' } } })).item.status_category, 'indeterminate');
  assert.equal(issue(base({}, { status: { name: 'Done', statusCategory: { key: 'done' } } })).item.status_category, 'done');
  assert.equal(issue(base({}, { status: { name: 'Odd', statusCategory: { key: 'weird' } } })).item.status_category, 'new');
});

test('sprints are found by name or by schema, ordered by start then id, and give edges; points and epic link come from the catalog', () => {
  const sprints = [{ id: 3, startDate: '2026-02-01T00:00:00.000Z' }, { id: 2, startDate: '2026-01-01T00:00:00.000Z' }, { id: 1, startDate: '2026-01-01T00:00:00.000Z' }, { id: 4 }, { id: 5 }, { name: 'no id' }];
  const r = issue(base({}, { customfield_1: sprints, customfield_2: 3.5, customfield_3: 'ACME-77', customfield_9: { value: 'Blue' } }));
  assert.deepEqual(r.item.sprints, ['jira:4', 'jira:5', 'jira:1', 'jira:2', 'jira:3']);
  assert.equal(r.sprints.length, 6);
  assert.equal(r.item.points, 3.5);
  assert.equal(r.item.epic, 'jira:ACME-77');
  assert.equal(r.item.parent, 'jira:ACME-77');
  assert.deepEqual(r.item.custom, { Team: 'Blue', 'Epic Link': 'ACME-77', 'Story point estimate': 3.5 });
  assert.equal(r.edges.filter((x) => x.type === 'in_sprint').length, 5);
  const viaSchema = issue(base({}, { customfield_7: [{ id: 9 }] }), {}, env([['customfield_7', { name: 'Iteration', custom: true, schemaCustom: 'com.pyxis.greenhopper.jira:gh-sprint' }], ['customfield_8', { name: 'Story Points', custom: true }]]));
  assert.deepEqual(viaSchema.item.sprints, ['jira:9']);
  assert.equal('customfield_7' in viaSchema.item.custom, false);
  assert.equal(issue(base({}, { customfield_8: 5 }), {}, env([['customfield_8', { name: 'Story Points', custom: true }]])).item.points, 5);
});

test('parents, subtasks, links and fix versions become edges, and a parent at level 1 is also the epic', () => {
  const long = `${'L'.repeat(1000)}-1`;
  const r = issue(base({}, {
    parent: { key: 'ACME-5', fields: { issuetype: { hierarchyLevel: 1 } } }, subtasks: [{ key: 'ACME-2' }, { key: 'bad' }, {}],
    issuelinks: [
      { id: 1, type: { name: 'Blocks' }, outwardIssue: { key: 'ACME-3' } }, { id: 2, type: { name: 'Duplicate' }, inwardIssue: { key: 'ACME-4' } },
      { type: { name: 'Duplicates' }, outwardIssue: { key: 'ACME-6' } }, { type: { name: 'Relates' }, inwardIssue: { key: 'ACME-7' } },
      { type: {}, outwardIssue: { key: 'ACME-8' } }, { type: { name: 'Blocks' } }, { type: { name: 'Blocks' }, outwardIssue: { key: 'nope' } }, { type: { name: 'Blocks' }, outwardIssue: { key: long } },
    ],
    fixVersions: [{ id: 11 }, {}], versions: [{ id: 12 }],
  }));
  assert.equal(r.item.epic, 'jira:ACME-5');
  assert.equal(r.item.parent, 'jira:ACME-5');
  assert.deepEqual(r.item.subtasks, ['jira:ACME-2']);
  assert.deepEqual(r.item.fix_versions, ['jira:11']);
  assert.deepEqual(r.item.affects_versions, ['jira:12']);
  const ids = r.edges.map((e) => e.id).sort();
  assert.deepEqual(ids, ['blocks|jira:ACME-1|jira:ACME-3', 'duplicates|jira:ACME-1|jira:ACME-6', 'duplicates|jira:ACME-4|jira:ACME-1', 'fixed_in|jira:ACME-1|jira:11', 'parent_of|jira:ACME-1|jira:ACME-2', 'parent_of|jira:ACME-5|jira:ACME-1', 'relates|jira:ACME-7|jira:ACME-1']);
  assert.equal(r.item.links.length, 5);
  assert.equal(r.edges.find((e) => e.id.startsWith('relates'))?.evidence[0].ref, 'issuelink:Relates');
  assert.equal(r.edges.find((e) => e.id.startsWith('blocks'))?.evidence[0].ref, 'issuelink:1');
  const noEpic = issue(base({}, { parent: { key: 'ACME-5', fields: { issuetype: { hierarchyLevel: 0 } } } }));
  assert.equal(noEpic.item.epic, undefined);
  assert.equal(noEpic.item.parent, 'jira:ACME-5');
  assert.equal(issue(base({}, { parent: { key: 'bad key' } })).edges.length, 0);
});

test('remote links point at pull requests or addresses, and addresses that cannot be edge ids are skipped', () => {
  const pr = 'https://dev.azure.com/Org%20X/Proj/_git/Repo/pullrequest/42?_a=files';
  const links = [
    { id: 1, object: { url: pr, title: 'PR' }, relationship: 'mentioned in', application: { name: 'App' } }, { id: 2, object: { url: 'https://dev.azure.com/%E0%A4%A/p/_git/r/pullrequest/1' } },
    { id: 3, object: { url: 'https://docs.example.test/page' } }, { id: 4, object: { url: 'ftp://files.example.test/x' } }, { id: 5, object: { url: `https://x.example.test/${'a'.repeat(900)}` } }, { id: 6, object: {} }, { id: 1, object: { url: pr } },
  ];
  const r = issue(base(), { remoteLinks: links });
  assert.equal(r.detail.remote_links.length, 5);
  const refs = r.edges.filter((e) => e.type === 'references').map((e) => [e.to, e.evidence[0].kind]).sort();
  assert.deepEqual(refs, [['azure-devops/org x/proj/repo#42', 'pr_link'], ['url:https://docs.example.test/page', 'declared']]);
  assert.equal(r.item.counts.remote_links, 5);
});

test('attachments are classed by mime type, then by file name when the type says nothing, and text ones are marked for mirroring', () => {
  const att = (id: unknown, filename: unknown, mimeType?: unknown) => ({ id, filename, mimeType, size: 3, content: 'https://files.example.test/a' });
  const r = issue(base({}, { attachment: [att(1, 'a.png', 'image/png'), att(2, 'b.mp4', 'video/mp4'), att(3, 'c.bin', 'text/plain; charset=utf-8'), att(4, 'd.dat', 'application/json'), att(5, 'e.log', 'application/octet-stream'), att(6, 'f.py'), att(7, 'g.exe', 'application/octet-stream'), att(8, 'h.zip', 'application/zip'), att(9, 'i.txt', ''), att(undefined, 'x.txt'), att(10, undefined)] }));
  assert.deepEqual(r.detail.attachments.map((a: R) => a.class), ['image', 'video', 'text', 'text', 'text', 'text', 'other', 'other', 'text']);
  assert.deepEqual(r.mirror, ['3', '4', '5', '6', '9']);
  assert.deepEqual(r.detail.x['jira.mirror_pending'], ['3', '4', '5', '6', '9']);
  assert.deepEqual(r.detail.attachments[0].mirror, { state: 'none' });
});

test('inline media resolve to attachment ids by id or by name and every use is recorded once', () => {
  const doc = (...c: unknown[]) => ({ type: 'doc', version: 1, content: c });
  const media = (attrs: R) => ({ type: 'mediaSingle', content: [{ type: 'media', attrs }] });
  const r = issue(base({}, {
    attachment: [{ id: 100, filename: 'a.png', mimeType: 'image/png' }, { id: 200, filename: 'b.png', mimeType: 'image/png' }],
    description: doc(media({ id: 100 }), media({ id: 100 }), media({ alt: 'b.png' }), media({ id: 'ghost' }), media({})),
    environment: doc({ type: 'paragraph', content: [{ type: 'text', text: 'env' }, { type: 'mediaInline', attrs: { id: 200 } }] }),
  }), { comments: [{ id: 1, created: '2026-03-02T10:00:00.000Z', body: doc(media({ id: 100 }), { type: 'weird', content: [] }) }] });
  assert.deepEqual(r.detail.media_refs, ['100', '200', 'ghost', 'unknown']);
  assert.deepEqual(r.detail.attachments.map((a: R) => a.inline_refs), [['description', 'comment:1'], ['description', 'environment']]);
  assert.deepEqual(r.unknownAdf, ['weird']);
  assert.match(r.item.environment, /env!\[media:200\]/);
});

test('comments, changes and worklogs are deduplicated and sorted by time, then by numeric id, then by text id', () => {
  const c = (id: unknown, created: string | undefined, extra: R = {}) => ({ id, created, body: 'text', ...extra });
  const r = issue(base(), {
    comments: [c(3, '2026-03-02T10:00:00.000Z'), c(1, '2026-03-02T10:00:00.000Z'), c(2, '2026-03-01T10:00:00.000Z'), c(2, '2026-03-01T10:00:00.000Z', { visibility: { type: 'role' }, updated: '2026-03-04T00:00:00.000Z' }), c(undefined, '2026-03-02T10:00:00.000Z'), c(9, 'bad'), c(4, undefined), c(5, '2026-03-05T10:00:00.000Z', { body: undefined })],
    worklogs: [{ id: 'w2', started: '2026-03-02T10:00:00.000Z', timeSpentSeconds: 60, comment: 'did it' }, { id: 'w2' }, { author: { displayName: 'No Id' } }],
  });
  assert.deepEqual(r.detail.comments.map((x: R) => x.id), ['2', '1', '3', '5']);
  assert.equal(r.detail.comments[3].body, '');
  assert.deepEqual(r.detail.comments[0].visibility, { type: 'role' });
  assert.equal(r.item.counts.comments, 4);
  assert.equal(r.detail.worklogs.length, 1);
  assert.equal(r.detail.worklogs[0].seconds, undefined);
  const txt = issue(base(), { changelog: [{ id: 'b', created: '2026-03-02T10:00:00.000Z', items: [] }, { id: 'a', created: '2026-03-02T10:00:00.000Z', items: [] }, { id: 'c', created: '2026-03-02T10:00:00.000Z', items: [] }, { id: 'a2', created: '2026-03-02T10:00:00.000Z', items: [] }] });
  assert.deepEqual(txt.detail.changelog.map((x: R) => x.id), ['a', 'a2', 'b', 'c']);
  const totals = issue(base({}, { comment: { total: 50 }, worklog: { total: 7 } }));
  assert.equal(totals.item.counts.comments, 50);
  assert.equal(totals.item.counts.worklogs, 7);
});

test('the changelog keeps from/to text or ids, skips unnamed fields, and key changes give former keys and supersedes edges', () => {
  const r = issue(base({ key: 'ACME-9' }), {
    changelog: [
      { id: 1, created: '2026-03-02T09:30:00.000Z', author: { accountId: 'u1' }, items: [{ field: 'summary', fromString: 'a', toString: 'b' }, { fieldId: 'duedate', from: '1', to: '2' }, { field: 'x' }, {}, { field: 'status' }] },
      { id: 2, created: '2026-03-02T09:40:00.000Z', items: [{ field: 'Key', from: 'ACME-1', to: 'ACME-9' }, { field: 'Key', from: 'ACME-1' }, { field: 'Key', from: 'ACME-9' }, { field: 'Key', from: 'junk' }, { field: 'Key' }] },
      { created: '2026-03-02T09:50:00.000Z' }, { id: 3 },
    ],
  });
  assert.deepEqual(r.detail.changelog[0].items, [{ field: 'summary', from: 'a', to: 'b' }, { field: 'duedate', from: '1', to: '2' }, { field: 'x', from: null, to: null }, { field: 'status', from: null, to: null }]);
  assert.deepEqual(r.formerKeys, ['ACME-1']);
  assert.deepEqual(r.item.x, { 'jira.former_keys': ['ACME-1'] });
  assert.ok(r.edges.some((e) => e.id === 'supersedes|jira:ACME-9|jira:ACME-1'));
  assert.deepEqual(supersedesEdge('N-2', 'N-1', env()).evidence, [{ kind: 'declared', ref: 'moved from N-1' }]);
});

test('time in status, cycle time and reopens come from the status moves in the changelog', () => {
  const mv = (id: number, at: string, from: unknown, to: unknown) => ({ id, created: at, items: [{ field: 'status', fromString: from, toString: to }] });
  const r = issue(base({}, { resolutiondate: '2026-03-02T12:00:00.000+0000', status: { name: 'Done' } }), {
    changelog: [mv(1, '2026-03-02T10:00:00.000Z', 'Open', 'Doing'), mv(2, '2026-03-02T11:00:00.000Z', 'Doing', 'Done'), mv(3, '2026-03-02T11:30:00.000Z', 'Done', 'Doing'), mv(4, '2026-03-02T11:00:00.000Z', 'Open', undefined), { id: 5, items: [{ field: 'status', fromString: 'a', toString: 'b' }] }],
  });
  assert.deepEqual(r.item.derived, { time_in_status: { Doing: 5400, Done: 1800, Open: 3600 }, cycle_time_s: 7200, reopen_count: 1 });
  assert.equal(r.item.workflow.status_since, '2026-03-02T11:30:00.000Z');
  const noResolve = issue(base(), { changelog: [mv(1, '2026-03-01T00:00:00.000Z', 'Open', 'Doing')] });
  assert.deepEqual(noResolve.item.derived, { time_in_status: { Open: 0 }, reopen_count: 0 });
  const early = issue(base({}, { resolutiondate: '2026-03-01T00:00:00.000Z' }), { changelog: [mv(1, '2026-03-03T00:00:00.000Z', 'Open', 'Doing')] });
  assert.equal(early.item.derived.cycle_time_s, 0);
  assert.equal(early.item.derived.time_in_status.Doing, 0);
});

test('custom fields become plain values: options, people, names, rich text, nested objects, and empty ones are dropped', () => {
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'rich' }] }] };
  const r = issue(base({}, {
    customfield_11: [{ value: 'a' }, { value: null }, 'b'], customfield_12: { displayName: 'Pat', accountId: 'x' }, customfield_13: { name: 'Named', id: 1 }, customfield_14: doc,
    customfield_15: { self: 'u', avatarUrls: {}, deep: { n: 2, flag: false, gone: null }, list: [1, [2]] }, customfield_16: { self: 'u' }, customfield_17: [], customfield_18: [null, ''], customfield_19: 12n,
    customfield_20: { type: 'doc', content: [] }, customfield_21: true, customfield_22: null, customfield_23: '', other: 1,
  }));
  assert.deepEqual(r.item.custom, { customfield_11: ['a', 'b'], customfield_12: 'Pat', customfield_13: 'Named', customfield_14: 'rich\n', customfield_15: { deep: { flag: false, n: 2 }, list: [1, [2]] }, customfield_21: true });
  assert.deepEqual(Object.keys(r.item.src.field_ids).length, 6);
});
