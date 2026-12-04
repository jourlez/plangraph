// Story points from the tracker: the field is found by its schema, asked for by id, and stored as a decimal string. Recorded responses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverStoryPointsField, fetchJira } from '../lib/fetch/jira.ts';
import { PROVIDERS } from '../lib/graph/provider.ts';
import type { Runner } from '../lib/fetch/gh.ts';

const http = (status: string, body: unknown): { code: number; out: string; err: string } => ({ code: 0, out: `HTTP/2.0 ${status}\nContent-Type: application/json\n\n${JSON.stringify(body)}`, err: '' });
const JSW = 'com.pyxis.greenhopper.jira:jsw-story-points';
const num = { type: 'number' };
const LIST = [
  { id: 'summary', name: 'Summary', custom: false },
  { id: 'customfield_10040', name: 'Story Points', custom: true, schema: { ...num, custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float', customId: 10040 } },
  { id: 'customfield_10016', name: 'Story point estimate', custom: true, schema: { ...num, custom: JSW, customId: 10016 } },
];
const ISSUES = { issues: [{ key: 'ABC-1', fields: { summary: 'Parser', status: { name: 'To Do' }, updated: '2026-11-01T10:00:00.000+0000', customfield_10016: 5, issuelinks: [] } }], isLast: true };
function byPath(answers: { field?: ReturnType<typeof http>; search?: ReturnType<typeof http> }): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (argv) => { calls.push([...argv]); const p = argv.at(-1) ?? ''; return p.startsWith('/rest/api/3/field') ? (answers.field ?? http('404 Not Found', {})) : (answers.search ?? http('200 OK', ISSUES)); };
  return { run, calls };
}
const paths = (calls: string[][]): string[] => calls.map((a) => a.at(-1) ?? '');
const base = { jql: 'project = ABC', watermark: '2026-11-01T10:00:00.000Z' };

test('the jsw-story-points field wins over a number field named Story Points', async () => {
  const notes: string[] = [];
  assert.equal(await discoverStoryPointsField(byPath({ field: http('200 OK', LIST) }).run, notes), 'customfield_10016');
  assert.deepEqual(notes, []);
});

test('without the jsw schema a number field named Story Points is taken; the lowest id wins and a note names the others', async () => {
  const list = [
    { id: 'customfield_10050', name: 'Story points', custom: true, schema: { ...num, custom: 'x' } },
    { id: 'customfield_10041', name: 'Story Points', custom: true, schema: { ...num, custom: 'x' } },
    { id: 'customfield_10042', name: 'Story Points', custom: true, schema: { type: 'string' } },
    { id: 'customfield_10043', name: 'Effort', custom: true, schema: { ...num } },
  ];
  const notes: string[] = [];
  assert.equal(await discoverStoryPointsField(byPath({ field: http('200 OK', list) }).run, notes), 'customfield_10041');
  assert.ok(notes.some((n) => n.includes('customfield_10050')));
});

test('a site with no story points field: no field, no note, no parameter', async () => {
  const a = byPath({ field: http('200 OK', [{ id: 'summary', name: 'Summary', custom: false }]) });
  const r = await fetchJira(a.run, base);
  assert.equal(r.storyPointsField, undefined);
  assert.deepEqual(r.notes, []);
  assert.ok(!(new URLSearchParams(paths(a.calls)[1]?.split('?')[1] ?? '').get('fields') ?? '').includes('customfield'));
});

test('the field list is read once per run, with GET only, and the id is asked for', async () => {
  const a = byPath({ field: http('200 OK', LIST) });
  const r = await fetchJira(a.run, base);
  assert.equal(r.storyPointsField, 'customfield_10016');
  assert.deepEqual(paths(a.calls).filter((p) => p.startsWith('/rest/api/3/field')), ['/rest/api/3/field']);
  for (const argv of a.calls) assert.equal(argv[argv.indexOf('--method') + 1], 'GET');
  assert.ok((new URLSearchParams(paths(a.calls)[1]?.split('?')[1] ?? '').get('fields') ?? '').split(',').includes('customfield_10016'));
});

test('a configured field skips the lookup', async () => {
  const a = byPath({});
  const r = await fetchJira(a.run, { ...base, sprintField: 'customfield_10020', storyPointsField: 'customfield_10016' });
  assert.equal(r.storyPointsField, 'customfield_10016');
  assert.equal(a.calls.length, 1);
});

test('story_points survives the jira provider as a decimal string; a non-number is dropped', () => {
  const obs = (v: unknown): Record<string, string> => {
    const b = PROVIDERS.jira?.normalize({ issues: [{ key: 'ABC-1', fields: { summary: 's', updated: '2026-11-01T10:00:00.000+0000', customfield_10016: v } }], storyPointsField: 'customfield_10016' }, { tenant: 'acme', now: '2026-11-26', prev: null });
    const o = b?.observations[0] as { fields?: unknown } | undefined;
    return (typeof o?.fields === 'string' ? JSON.parse(o.fields) : o?.fields ?? {}) as Record<string, string>;
  };
  assert.equal(obs(5).story_points, '5');
  assert.equal(obs(0.5).story_points, '0.5');
  assert.equal('story_points' in obs('5'), false);
  assert.equal('story_points' in obs(null), false);
  assert.equal('story_points' in obs({ n: 1 }), false);
});
