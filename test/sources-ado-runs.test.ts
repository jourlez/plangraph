// The Azure DevOps source writes one `pipeline_run` row per finished build of the 90 days it reads (lib/sources/ado): the rows a deployment record is matched against.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoSource } from '../lib/sources/ado/index.ts';
import { mapRun } from '../lib/sources/ado/map.ts';
import { validateRow } from '../lib/history/validate.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { ASOF, ORG, adoWorld, ctxFor } from './helpers/ado-world.ts';

const who = (o: { name?: string }): string => `person:${String(o.name).toLowerCase().replace(/ /g, '-')}`;

test('mapRun: one row per finished build with its pipeline, times, commit, branch, reason and requester; a build without id, definition or finish time gives none', () => {
  const b = { id: 2005, buildNumber: '20260514.5', result: 'succeeded', startTime: '2026-06-03T09:00:00Z', finishTime: '2026-06-03T09:09:00.1234567Z', definition: { id: 2 }, sourceBranch: 'refs/heads/main', sourceVersion: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', reason: 'manual', requestedFor: { displayName: 'Ana Torres', uniqueName: 'ana@acme.example' } };
  assert.deepEqual(mapRun('acme', 'platform', b, who as never), {
    v: 1, kind: 'pipeline_run', id: 'azure-devops:acme/platform/run/2005', src: { system: 'azure-devops', tenant: 'acme', native_id: '2005', url: 'https://dev.azure.com/acme/platform/_build/results?buildId=2005' },
    pipeline: 'azure-devops:acme/platform/pipeline/2', project: 'platform', org: 'acme', build: '2005', number: '20260514.5', result: 'succeeded', started: '2026-06-03T09:00:00.000Z', finished: '2026-06-03T09:09:00.123Z',
    commit: 'abcdef0123456789abcdef0123456789abcdef01', branch: 'main', reason: 'manual', requested_for: 'person:ana-torres',
  });
  const bare = mapRun('acme', 'platform', { id: 7, pipeline: { id: 3 }, finishedDate: '2026-06-03T09:09:00Z', sourceVersion: 'C123' }, who as never);
  assert.deepEqual([bare?.pipeline, bare?.commit, bare?.started, bare?.requested_for, bare?.number], ['azure-devops:acme/platform/pipeline/3', undefined, undefined, undefined, undefined], 'a version that is not a commit hash (another version control) is not a commit');
  assert.equal(validateRow('pipeline_run', bare as never, { draft: true }), null);
  for (const bad of [{ ...b, id: undefined }, { ...b, definition: {} }, { ...b, finishTime: undefined }, { ...b, finishTime: '0001-01-01T00:00:00' }]) assert.equal(mapRun('acme', 'platform', bad, who as never), undefined);
});

test('a project load stores every finished build of the window as a pipeline_run row; the batch is never complete, so no run is ever marked gone', async () => {
  const w = adoWorld(), sink = memorySink(), src = adoSource({ org: ORG, get: w.get });
  const run = await src.load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual([run.errors, run.excluded], [[], []]);
  const rows = sink.rows('pipeline_run');
  assert.equal(rows.length, 17, 'every build of the fixture finished inside the 90 days');
  for (const r of rows) assert.equal(validateRow('pipeline_run', r, { draft: true }), null, r.id);
  const r = rows.find((x) => x.id === 'azure-devops:acme/platform/run/2005');
  assert.deepEqual([r?.pipeline, r?.build, r?.commit, r?.started, r?.finished, r?.result, r?.requested_for, r?.org], ['azure-devops:acme/platform/pipeline/2', '2005', '1751e0db2e5427e5a4d0aa02bbf3f7dcebacfb9a', '2026-06-03T09:00:00.000Z', '2026-06-03T09:09:00.000Z', 'succeeded', 'person:ana-torres', 'acme']);
  assert.deepEqual(sink.batches.filter((b) => b.kind === 'pipeline_run').map((b) => b.complete), [false]);
  assert.equal(run.fetched, 9, 'the count that reconciles is still projects, repositories and pipelines');
  await sink.put('pipeline_run', [{ v: 1, kind: 'pipeline_run', id: 'azure-devops:acme/platform/run/1', src: { system: 'azure-devops' } }], { seen: ASOF, source: 'ado', unit: 'seed', complete: false });
  await src.load({ id: 'project:platform', label: 'x' }, sink, ctxFor());
  assert.deepEqual(sink.gone('pipeline_run'), [], 'a run that left the 90-day window stays');
  assert.equal(new Set(w.calls.filter((u) => u.includes('/build/builds'))).size, 1, 'the runs come from the one builds list the totals already read');
});

test('a build the service lists twice (a page that moved) is one run row and counts once in the totals of its pipeline', async () => {
  const load = async (twice: boolean) => {
    const w = adoWorld(), sink = memorySink(), batches: string[][] = [];
    const get: typeof w.get = async (u, o) => { const r = await w.get(u, o); if (!twice || !u.includes('/build/builds')) return r; const j = r.json as { value: unknown[] }; return { ...r, json: { ...j, value: [...j.value, ...j.value.slice(-2)] } }; };
    const spy = { ...sink, put: async (...a: Parameters<typeof sink.put>) => { if (a[0] === 'pipeline_run') batches.push(a[1].map((r) => r.id)); return sink.put(...a); } };
    const run = await adoSource({ org: ORG, get }).load({ id: 'project:platform', label: 'x' }, spy, ctxFor());
    return { run, ids: batches.flat(), pipelines: sink.rows('pipeline') };
  };
  const once = await load(false), two = await load(true);
  assert.equal(new Set(two.ids).size, two.ids.length, 'no id is handed to the sink twice: it refuses such a batch');
  assert.deepEqual([two.ids, two.pipelines, two.run.excluded], [once.ids, once.pipelines, []]);
});
