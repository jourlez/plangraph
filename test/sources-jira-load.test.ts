// Tests for the Jira source (lib/sources/jira): full loads of the synthetic acme world through a real read-only client over an injected fetch.
// Nothing here touches the network. The acme expected.json answers (queries 3 and 5) are checked against the rows the adapter writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createJiraSource } from '../lib/sources/jira/index.ts';
import type { JiraSource } from '../lib/sources/jira/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { buildJira } from './helpers/acme.ts';
import { context, doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';
import type { Double, DoubleOptions } from './sources-jira-double.ts';

const expected = JSON.parse(fs.readFileSync(new URL('./fixtures/acme/expected.json', import.meta.url), 'utf8'));
const TOKEN = 'ATATT3xFAKE0123456789abcdefSECRETVALUE';

interface Rig { d: Double; src: JiraSource; sink: MemorySink; people: ReturnType<typeof context>; runs: SourceRun[] }
async function rig(opts: DoubleOptions = {}, extra: Record<string, unknown> = {}, units: string[] = ['catalog', 'project:ACME', 'project:WEB'], d: Double = jiraDouble(opts)): Promise<Rig> {
  const people = context(), sink = memorySink();
  const src = createJiraSource({ client: doubleClient(d), siteUrl: SITE, tenant: 'acme', ...extra });
  const runs: SourceRun[] = [];
  for (const id of units) runs.push(await src.load({ id, label: id }, sink, people.ctx));
  return { d, src, sink, people, runs };
}
const detail = (r: Rig, key: string) => r.sink.rows('work_item_detail').find((x) => x.id === `jira:${key}`) as any;
const item = (r: Rig, key: string) => r.sink.rows('work_item').find((x) => x.id === `jira:${key}`) as any;

test('plan lists the catalog and one unit per project, and honours a project allowlist', async () => {
  const people = context();
  const all = createJiraSource({ client: doubleClient(jiraDouble()), siteUrl: SITE, tenant: 'acme' });
  assert.deepEqual((await all.plan(people.ctx)).map((u) => u.id), ['catalog', 'project:ACME', 'project:WEB']);
  const some = createJiraSource({ client: doubleClient(jiraDouble()), siteUrl: SITE, tenant: 'acme', projects: ['WEB'] });
  assert.deepEqual((await some.plan(people.ctx)).map((u) => u.id), ['catalog', 'project:WEB']);
  assert.equal(all.id, 'jira');
  assert.deepEqual([...all.kinds].sort(), ['board', 'edge', 'field', 'project', 'release', 'sprint', 'work_item', 'work_item_detail', 'workflow']);
});

test('a full load writes every kind, every draft passes validateRow, and nothing errors', async () => {
  const r = await rig();
  for (const run of r.runs) assert.deepEqual(run.errors, [], run.unit);
  assert.deepEqual(r.sink.kinds(), ['board', 'edge', 'field', 'project', 'release', 'sprint', 'work_item', 'work_item_detail', 'workflow']);
  let n = 0;
  for (const kind of r.sink.kinds()) for (const row of r.sink.rows(kind)) { assert.equal(validateRow(kind, row, { draft: true }), null, `${kind} ${row.id}`); n++; }
  assert.ok(n >= 300, String(n));
  assert.equal(r.sink.rows('work_item').length, r.d.world.order.length);
  assert.equal(r.sink.rows('work_item_detail').length, r.d.world.order.length);
  assert.equal(r.sink.rows('project').length, 2);
  assert.equal(r.sink.rows('board').length, 2);
  assert.equal(r.sink.rows('release').length, 7);
  assert.equal(r.sink.rows('sprint').length, 16);
  assert.equal(r.sink.rows('workflow').length, 2);
  assert.equal(r.sink.rows('field').length, (r.d.world.fields as any[]).length);
  assert.ok(r.runs.slice(1).every((run) => run.expected === run.fetched), 'the approximate count matches what was read');
  assert.ok(r.sink.batches.every((b) => b.complete === false));
});

test('drafts carry no envelope fields the writer owns and name the source, tenant, native id and url', async () => {
  const r = await rig();
  for (const kind of r.sink.kinds()) for (const row of r.sink.rows(kind)) {
    assert.equal(row.v, 1); assert.equal(row.kind, kind);
    for (const k of ['seen', 'first_seen', 'h', 'gone']) assert.equal(k in row, false, `${kind} ${row.id} ${k}`);
    assert.equal(row.src.system, 'jira'); assert.equal(row.src.tenant, 'acme');
  }
  const w = item(r, 'ACME-5');
  assert.equal(w.src.native_id, r.d.world.issues['ACME-5']!.id);
  assert.equal(w.src.url, `${SITE}/browse/ACME-5`);
  assert.equal(w.src.conv, 'adf-md/1');
  assert.equal(detail(r, 'ACME-5').src.conv, 'adf-md/1');
});

test('queries 3 and 5 of expected.json are answered by the work item and detail rows', async () => {
  const r = await rig();
  for (const a of expected.q3.answer) {
    const w = item(r, a.key), dt = detail(r, a.key);
    assert.equal(w.summary, a.summary); assert.equal(w.status, a.status);
    assert.equal(w.counts.comments, a.commentsCount); assert.equal(dt.comments.length, a.commentsCount);
    assert.deepEqual(new Set(w.links.map((l: any) => l.to)), new Set(a.linkedTickets.map((k: string) => `jira:${k}`)));
    const prs = r.sink.rows('edge').filter((e) => e.type === 'references' && e.from === `jira:${a.key}` && String(e.to).includes('#'));
    assert.deepEqual(prs.map((e) => String(e.to).split('#')[1]).sort(), a.pullRequests.map((p: any) => String(p.id)).sort());
  }
  const mention = (text: string | undefined) => /encryption/i.test(text ?? '');
  const found = r.sink.rows('work_item').flatMap((w: any) => {
    const dt = detail(r, w.key), where: string[] = [];
    if (mention(w.summary)) where.push('summary');
    if (mention(dt.description)) where.push('description');
    for (const c of dt.comments) if (mention(c.body)) where.push(`comment:${c.id}`);
    return where.length ? [{ key: w.key, where }] : [];
  }).sort((a, b) => Number(a.key.replace(/\D/g, '')) - Number(b.key.replace(/\D/g, '')) || (a.key < b.key ? -1 : 1));
  const want = expected.q5.answer.map((a: any) => ({ key: a.key, where: a.where })).sort((a: any, b: any) => (a.key < b.key ? -1 : 1));
  assert.deepEqual(found.sort((a, b) => (a.key < b.key ? -1 : 1)), want);
  const assignee = (key: string) => people(r, item(r, key).assignee);
  assert.equal(assignee('ACME-5'), 'Ana Torres'); assert.equal(item(r, 'ACME-38').assignee, undefined);
});
function people(r: Rig, id: string | undefined): string | undefined { return r.people.seen.find((o) => `person:${(o.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}` === id)?.name; }

test('descriptions and every comment are complete markdown; the comment route is read only where the search answer was cut', async () => {
  const r = await rig({ truncateComments: { 'ACME-5': 2 } });
  for (const [key, iss] of Object.entries(r.d.world.issues)) {
    assert.equal(detail(r, key).description, iss._markdown.description, key);
    assert.deepEqual(detail(r, key).comments.map((c: any) => c.body), Object.values(r.d.world.commentMarkdown[key] ?? {}), key);
    assert.equal(item(r, key).counts.comments, detail(r, key).comments.length, key);
  }
  assert.equal(detail(r, 'ACME-5').comments.length, 6);
  const commentCalls = r.d.calls.filter((c) => /\/comment(\?|$)/.test(c));
  assert.equal(commentCalls.length, 1);
  assert.match(commentCalls[0]!, /\/issue\/ACME-5\/comment/);
});

test('the per-issue change history is read only for the issue whose search answer was truncated, and is complete and ordered', async () => {
  const r = await rig();
  const calls = r.d.calls.filter((c) => /\/changelog/.test(c));
  assert.ok(calls.length >= 2 && calls.every((c) => c.includes('/issue/ACME-30/changelog')), calls.join('\n'));
  assert.equal(detail(r, 'ACME-30').changelog.length, 130);
  assert.equal(item(r, 'ACME-30').counts.changes, 130);
  const times = detail(r, 'ACME-30').changelog.map((h: any) => h.created);
  assert.deepEqual(times, [...times].sort());
  assert.equal(new Set(detail(r, 'ACME-30').changelog.map((h: any) => h.id)).size, 130);
  for (const key of r.d.world.order) assert.equal(detail(r, key).changelog.length, r.d.world.changelogs[key]!.length, key);
  const status = detail(r, 'ACME-9').changelog.flatMap((h: any) => h.items).filter((i: any) => i.field === 'status').map((i: any) => `${i.from}>${i.to}`);
  assert.deepEqual(status, ['To Do>In Progress', 'In Progress>In Review', 'In Review>Done']);
});

test('attachments: metadata with a class, images and videos never mirrored, text marked for mirroring, and no content is downloaded', async () => {
  const r = await rig();
  const web8 = detail(r, 'WEB-8').attachments, acme9 = detail(r, 'ACME-9');
  assert.deepEqual(web8.map((a: any) => [a.filename, a.class, a.mirror.state]), [['mockup.png', 'image', 'none'], ['walkthrough.mp4', 'video', 'none']]);
  assert.deepEqual(acme9.attachments.map((a: any) => [a.filename, a.class]), [['trace.txt', 'text'], ['failure.png', 'image']]);
  const trace = acme9.attachments[0];
  assert.equal(trace.mime, 'text/plain'); assert.equal(trace.size, 2310); assert.ok(trace.url.includes('/attachment/content/'));
  assert.deepEqual(acme9.x['jira.mirror_pending'], [trace.id]);
  assert.equal(detail(r, 'WEB-8').x, undefined, 'no text attachment, nothing pending');
  assert.equal(item(r, 'ACME-9').counts.attachments, 2);
  assert.ok(r.d.calls.every((c) => !/attachment/.test(c)), 'no attachment content or thumbnail is requested');
  const open = r.runs.flatMap((x) => x.openItems).filter((o) => o.subject.startsWith('jira-attachments:'));
  assert.deepEqual(open.map((o) => o.subject), ['jira-attachments:ACME', 'jira-attachments:WEB']);
  assert.ok(open.every((o) => o.class === 'gap' && /redirect/.test(o.text) && o.needs));
});

test('inline media become ![media:<attachment id>] tokens and the detail row lists them', async () => {
  const world = buildJira();
  const iss = world.issues['ACME-9']!, att = iss.fields.attachment as any[];
  iss.fields.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See the screenshot:' }] }, { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'uuid-9', type: 'file', collection: 'x', alt: 'failure.png' } }] }, { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'uuid-lost', type: 'file', collection: 'x' } }] }] };
  const r = await rig({}, {}, ['catalog', 'project:ACME'], jiraDouble({}, world));
  const dt = detail(r, 'ACME-9'), png = att.find((a) => a.filename === 'failure.png');
  assert.equal(dt.description, `See the screenshot:\n\n![media:${png.id}]\n\n![media:uuid-lost]\n`);
  assert.deepEqual(dt.media_refs, [png.id, 'uuid-lost']);
  assert.deepEqual(dt.attachments.find((a: any) => a.id === png.id).inline_refs, ['description']);
  assert.equal(dt.attachments.find((a: any) => a.filename === 'trace.txt').inline_refs, undefined);
});

test('worklogs and remote links are complete, and edges are drafted for links, parents, sprints, releases and remote links', async () => {
  const r = await rig();
  const withWork = r.d.world.order.find((k) => (r.d.world.worklogs[k]?.worklogs ?? []).length > 0)!;
  assert.equal(detail(r, withWork).worklogs.length, r.d.world.worklogs[withWork]!.worklogs.length);
  assert.ok(detail(r, withWork).worklogs.every((w: any) => w.seconds > 0 && w.comment === 'Worked on it.\n'));
  const rl = detail(r, 'ACME-5').remote_links;
  assert.ok(rl.some((l: any) => l.application === 'Confluence' && l.relationship === 'mentioned in') && rl.some((l: any) => l.relationship === 'pull request'));
  const edges = r.sink.rows('edge');
  const ids = new Set(edges.map((e) => e.id));
  for (const id of ['relates|jira:WEB-20|jira:ACME-5', 'blocks|jira:ACME-3|jira:ACME-8', 'blocks|jira:WEB-2|jira:WEB-5', 'duplicates|jira:WEB-14|jira:WEB-9', 'relates|jira:ACME-16|jira:WEB-20']) assert.ok(ids.has(id), id);
  const links = r.d.world.issues['ACME-5']!.fields.issuelinks.length;
  assert.equal(item(r, 'ACME-5').links.length, links);
  assert.ok(edges.some((e) => e.type === 'parent_of' && e.to === 'jira:ACME-5' || e.type === 'parent_of' && e.from === 'jira:ACME-5'));
  assert.ok(edges.some((e) => e.type === 'in_sprint' && e.from === 'jira:WEB-20' && e.to === 'jira:205'));
  assert.ok(edges.some((e) => e.type === 'fixed_in' && String(e.to).startsWith('jira:11')));
  assert.ok(ids.has('references|jira:ACME-5|azure-devops/acme/platform/acme-api#7'));
  assert.ok([...ids].some((i) => i.startsWith('references|jira:ACME-5|url:https://acme.atlassian.example/wiki/')));
  for (const e of edges) { assert.equal(e.confidence, 'declared'); assert.deepEqual(e.confidence_history, []); assert.equal(e.id, `${e.type}|${e.from}|${e.to}`); assert.ok((e.evidence as unknown[]).length === 1); }
  // an edge seen from both of its issues is one row, and its evidence does not depend on the side
  const pairs = edges.filter((e) => e.type === 'blocks' && e.from === 'jira:ACME-3');
  assert.equal(pairs.length, 1);
});

test('epic, parent and subtasks of work items and their edges agree', async () => {
  const r = await rig();
  const sub = r.d.world.order.find((k) => item(r, k).hierarchy === -1)!;
  const w = item(r, sub);
  assert.ok(w.parent && w.epic === undefined);
  assert.ok(r.sink.rows('edge').some((e) => e.id === `parent_of|${w.parent}|jira:${sub}`));
  const epic = item(r, 'WEB-20');
  assert.equal(epic.epic, 'jira:WEB-1'); assert.equal(epic.parent, 'jira:WEB-1');
  const parentOf = r.sink.rows('work_item').find((x: any) => (x.subtasks as string[]).length > 0)!;
  for (const s of parentOf.subtasks as string[]) assert.ok(r.sink.rows('edge').some((e) => e.id === `parent_of|${parentOf.id}|${s}`));
});

test('a moved key is an alias on the new item and a supersedes edge, and the old key is gone', async () => {
  const r = await rig();
  assert.deepEqual(item(r, 'WEB-20').x, { 'jira.former_keys': ['ACME-17'] });
  const e = r.sink.rows('edge').find((x) => x.id === 'supersedes|jira:WEB-20|jira:ACME-17') as any;
  assert.ok(e); assert.equal(e.evidence[0].ref, 'moved from ACME-17');
  assert.equal(r.sink.rows('work_item').some((x) => x.id === 'jira:ACME-17'), false);
});

test('people are observed through ctx.person with the tracker account id, and rows name only person ids', async () => {
  const r = await rig();
  const ana = r.people.seen.filter((o) => o.id === 'acme-acct-0001');
  assert.ok(ana.length > 10 && ana.every((o) => o.system === 'tracker' && o.name === 'Ana Torres'));
  assert.ok(r.people.seen.some((o) => o.id === 'acme-acct-0090' && o.name === 'acme-ci[bot]'));
  assert.equal(item(r, 'ACME-5').assignee, 'person:ana-torres');
  const lead = r.sink.rows('project').find((p) => p.id === 'jira:ACME') as any;
  assert.equal(lead.lead, 'person:ana-torres');
  const text = JSON.stringify(r.sink.rows('work_item'));
  assert.equal(/acme-acct-0001|ana\.torres@/.test(text), false, 'raw identities stay in the observation, not in the rows');
});

test('sprints, boards, releases, projects, workflows and fields map from the catalogs', async () => {
  const r = await rig();
  const s = r.sink.rows('sprint').find((x) => x.id === 'jira:101') as any;
  assert.equal(s.name, 'ACME Sprint 1'); assert.equal(s.board, 'jira:1'); assert.equal(s.state, 'closed'); assert.equal(s.goal, undefined); assert.ok(s.start && s.end && s.complete);
  assert.equal((r.sink.rows('board').find((b) => b.id === 'jira:1') as any).projects.toString(), 'ACME');
  const rel = r.sink.rows('release').find((x) => x.name === '2.5.0') as any;
  assert.equal(rel.released, false); assert.equal(rel.project, 'ACME'); assert.equal(rel.release_date, undefined);
  const done = r.sink.rows('release').find((x) => x.name === '1.0.0') as any;
  assert.equal(done.released, true); assert.match(done.release_date, /^\d{4}-\d{2}-\d{2}$/);
  const p = r.sink.rows('project').find((x) => x.id === 'jira:WEB') as any;
  assert.deepEqual([p.key, p.name, p.type], ['WEB', 'Acme Web', 'software']); assert.ok(p.issue_types.includes('Epic'));
  const wf = r.sink.rows('workflow')[0] as any;
  assert.equal(wf.statuses.length, 4); assert.ok(wf.statuses.every((x: any) => x.category));
  assert.ok(wf.transitions.some((t: any) => t.name === 'Start' && t.to === '10001' && t.from.includes('10000')));
  const f = r.sink.rows('field').find((x) => x.id === 'jira:customfield_10020') as any;
  assert.deepEqual([f.name, f.custom, f.type], ['Sprint', true, 'array']);
  assert.equal((r.sink.rows('field').find((x) => x.id === 'jira:summary') as any).custom, false);
});

test('work item fields: status category, points, sprints oldest first, versions, custom fields and derived timing', async () => {
  const r = await rig();
  const w = item(r, 'ACME-9');
  const raw = r.d.world.issues['ACME-9']!.fields;
  assert.equal(w.status_category, 'done'); assert.equal(w.points, raw.customfield_10026);
  assert.equal(w.resolved, new Date(raw.resolutiondate.replace('+0000', 'Z')).toISOString());
  assert.deepEqual(w.sprints, [...w.sprints].sort());
  assert.deepEqual(w.fix_versions.length, raw.fixVersions.length); assert.ok(w.fix_versions.every((v: string) => /^jira:\d+$/.test(v)));
  assert.deepEqual(w.affects_versions.length, 1);
  assert.equal(w.custom['Story Points'], raw.customfield_10026);
  assert.equal('Sprint' in w.custom, false);
  assert.equal(w.src.field_ids['Story Points'], 'customfield_10026');
  assert.equal(w.derived.reopen_count, 0);
  assert.ok(w.derived.cycle_time_s > 0);
  assert.deepEqual(Object.keys(w.derived.time_in_status), ['Done', 'In Progress', 'In Review', 'To Do']);
  assert.equal(w.workflow.status_id, '10003');
  assert.equal(item(r, 'ACME-30').derived.reopen_count, 0);
  for (const key of r.d.world.order) assert.ok(Date.parse(item(r, key).updated) >= Date.parse(item(r, key).created), key);
});

test('two loads of the same data change nothing', async () => {
  const d = jiraDouble();
  const first = await rig({}, {}, undefined, d);
  const again: SourceRun[] = [];
  for (const id of ['catalog', 'project:ACME', 'project:WEB']) again.push(await first.src.load({ id, label: id }, first.sink, first.people.ctx));
  assert.ok(again.every((r) => r.written.added === 0 && r.written.changed === 0 && r.written.same > 0), JSON.stringify(again.map((r) => r.written)));
  const again2 = await rig({}, {}, undefined, jiraDouble());
  assert.deepEqual(first.sink.rows('work_item'), again2.sink.rows('work_item'));
  assert.deepEqual(first.sink.rows('edge'), again2.sink.rows('edge'));
});

test('reads are strictly sequential and credentials never reach rows, runs or the call log', async () => {
  const r = await rig();
  assert.equal(r.d.stats.maxInflight, 1);
  const all = JSON.stringify([r.runs, r.sink.kinds().map((k) => r.sink.rows(k)), r.d.calls]);
  assert.equal(all.includes(TOKEN), false);
  assert.equal(all.includes(Buffer.from(`ada.test@example.invalid:${TOKEN}`).toString('base64')), false);
});

test('a 429 mid-load is waited out through the injected sleep and the load still completes', async () => {
  const r = await rig({ rateLimit: 2 }, {}, ['project:WEB']);
  assert.deepEqual(r.runs[0]!.errors, []);
  assert.equal(r.sink.rows('work_item').length, 20);
  assert.equal(r.d.sleeps.length, 2);
  assert.ok(r.d.sleeps.every((ms) => ms >= 2000));
});

test('one issue that cannot be completed is reported and skipped, the rest load, and the run is not clean', async () => {
  const r = await rig({ remoteForbidden: ['WEB-3'] }, {}, ['project:WEB']);
  const run = r.runs[0]!;
  assert.equal(run.errors.length, 1); assert.match(run.errors[0]!, /jira:WEB-3.*forbidden/);
  assert.equal(r.sink.rows('work_item').length, 19);
  assert.equal(r.sink.rows('work_item').some((x) => x.id === 'jira:WEB-3'), false);
});

test('unusable units, Data Center clients and fatal errors are reported without throwing from load', async () => {
  const r = await rig({}, {}, ['nonsense', 'project:ZZZ']);
  assert.match(r.runs[0]!.errors[0]!, /not a Jira unit/);
  assert.deepEqual(r.runs[1]!.errors, []);
  assert.equal(r.runs[1]!.fetched, 0);
  assert.throws(() => createJiraSource({ client: { mode: 'datacenter' } as never, siteUrl: SITE, tenant: 'x' }), { code: 'unsupported' });
  const bad = jiraDouble();
  const people = context();
  const wrong = createJiraSource({ client: (await import('../lib/jira/client.ts')).makeClient({ baseConfig: { mode: 'scoped', cloudId: '11111111-2222-3333-4444-555555555555' }, creds: { email: 'a@b.invalid', token: 'ATATT3xFAKE0123456789abcdefSECRETVALUE' }, fetchImpl: (async () => new Response('{}', { status: 401 })) as never }), siteUrl: SITE, tenant: 'x' });
  const run = await wrong.load({ id: 'project:ACME', label: 'x' }, memorySink(), people.ctx);
  assert.equal(run.errors.length, 1); assert.match(run.errors[0]!, /^auth:/);
  assert.equal(bad.calls.length, 0);
});

test('unknown rich-text node types become one open item per project', async () => {
  const world = buildJira();
  world.issues['WEB-3']!.fields.description = { type: 'doc', version: 1, content: [{ type: 'futureWidget', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept text' }] }] }] };
  const r = await rig({}, {}, ['catalog', 'project:WEB'], jiraDouble({}, world));
  assert.equal(detail(r, 'WEB-3').description, 'kept text\n');
  const open = r.runs[1]!.openItems.find((o) => o.subject === 'jira-adf:WEB');
  assert.ok(open && /futureWidget/.test(open.text));
});
