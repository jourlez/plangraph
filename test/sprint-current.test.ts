// An issue's sprint field keeps its history: the sprint it is in NOW is the active one, else the earliest future one, else the latest closed one. The order of
// the list and the sprint ids say nothing about that, in the fetched cache, in the history tier and in the re-read before an update alike.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROVIDERS } from '../lib/graph/provider.ts';
import { currentSprint } from '../lib/graph/sprint.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { historyObservations } from '../lib/status-derive.ts';
import { SAMPLES, SEEN, workItem } from './helpers/history-gen.ts';
import type { Row } from '../lib/history/kinds.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const S = (id: number, n: number, state: string) => ({ id, name: `Acme Sprint ${n}`, state });

test('the current sprint: active, else the earliest future, else the latest closed', () => {
  assert.equal(currentSprint([S(90, 7, 'closed'), S(80, 8, 'active')])?.id, 80, 'active beats a closed one with a higher id');
  assert.equal(currentSprint([S(1, 8, 'ACTIVE'), S(2, 9, 'future')])?.id, 1);
  assert.equal(currentSprint([S(3, 10, 'future'), S(5, 9, 'future'), S(9, 7, 'closed')])?.id, 5, 'the earliest future one');
  assert.equal(currentSprint([S(9, 6, 'closed'), S(4, 7, 'closed')])?.id, 4, 'the latest closed one');
  assert.equal(currentSprint([{ id: 2, name: 'B', state: 'future', start: '2027-03-01' }, { id: 1, name: 'A', state: 'future', start: '2027-02-01' }])?.id, 1, 'by the start day when both have one');
  assert.equal(currentSprint([S(1, 1, ''), S(2, 2, '')])?.id, 2, 'no state at all: the last listed');
  assert.equal(currentSprint([]), undefined);
});

test('a fetched issue with a sprint history carries the active sprint: its name, its state and its id last', () => {
  const input = { schema: 1, meta: {}, issues: [{ key: 'ACME-1', summary: 'x', status: 'To Do', sprint: [S(80, 8, 'active'), S(90, 7, 'closed')] }] };
  const fields = PROVIDERS.jira?.normalize(input, { tenant: 'acme', now: '2026-12-02T00:00:00Z', prev: null }).observations[0]?.fields;
  assert.equal(fields?.sprint, '90,80');
  assert.equal(fields?.sprint_name, 'Acme Sprint 8');
  assert.equal(fields?.sprint_state, 'active');
});

test('the history tier takes the earliest future sprint when none is active', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cur-')); made.push(d);
  const row = (id: number, n: number, state: string): Row => ({ ...SAMPLES.sprint, id: `jira:${id}`, name: `Acme Sprint ${n}`, state, src: { system: 'jira', tenant: 'acme', native_id: String(id), url: null } } as Row);
  writeHistoryRows(d, 'sprint', [row(7, 7, 'closed'), row(10, 10, 'future'), row(9, 9, 'future')], { seen: SEEN });
  writeHistoryRows(d, 'work_item', [{ ...workItem('ST', 1), sprints: ['jira:7', 'jira:10', 'jira:9'] }], { seen: SEEN });
  assert.equal(historyObservations(d)[0]?.fields.sprint, '9');
});
