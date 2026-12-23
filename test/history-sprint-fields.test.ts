// The history tier carries each Jira sprint (id, name, days) and each work item's sprint id, sprint days and parent: the writer maps a plan sprint to a tracker sprint with them,
// including a future sprint no issue sits in.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { historyObservations, historySprintRows } from '../lib/status-derive.ts';
import { SAMPLES, SEEN, workItem } from './helpers/history-gen.ts';
import type { Row } from '../lib/history/kinds.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sprint = (id: string, name: string, state: string, start: string, end: string): Row => ({ ...SAMPLES.sprint, id, name, state, start, end, src: { system: 'jira', tenant: 'acme', native_id: id.slice(5), url: null } } as Row);

test('sprint rows with their days, and work items with sprint id, sprint days and parent', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hsp-')); made.push(d);
  writeHistoryRows(d, 'sprint', [sprint('jira:36', 'Acme Sprint 9', 'active', '2026-12-08T13:00:00.000Z', '2026-12-21T23:00:00.000Z'), sprint('jira:41', 'Acme Sprint 15', 'future', '2027-02-02T13:00:00.000Z', '2027-02-15T23:00:00.000Z')], { seen: SEEN });
  writeHistoryRows(d, 'work_item', [{ ...workItem('ST', 1), sprints: ['jira:36'], parent: 'jira:ST-100', type: 'Story' }], { seen: SEEN });
  assert.deepEqual(historySprintRows(d).map((s) => [s.id, s.name, s.start, s.end]), [['36', 'Acme Sprint 9', '2026-12-08', '2026-12-21'], ['41', 'Acme Sprint 15', '2027-02-02', '2027-02-15']]);
  const f = historyObservations(d)[0]?.fields;
  assert.equal(f?.sprint, '36');
  assert.equal(f?.sprint_start, '2026-12-08');
  assert.equal(f?.sprint_end, '2026-12-21');
  assert.equal(f?.parent, 'ST-100');
  assert.equal(f?.issue_type, 'Story');
});

test('a work item in no sprint carries an empty sprint (known) while a missing sprints list carries none', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hsp-')); made.push(d);
  writeHistoryRows(d, 'work_item', [{ ...workItem('ST', 1), sprints: [] }], { seen: SEEN });
  const f = historyObservations(d)[0]?.fields;
  assert.equal(f?.sprint, '');
  assert.equal(f?.sprint_name, undefined);
});

test('the sprint an issue is in now is the open one, and Sprint 6 never beats Sprint 10 because of the text order', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hsp-')); made.push(d);
  writeHistoryRows(d, 'sprint', [sprint('jira:6', 'Acme Sprint 6', 'closed', '2026-01-01T00:00:00.000Z', '2026-01-14T00:00:00.000Z'), sprint('jira:10', 'Acme Sprint 10', 'future', '2027-03-01T00:00:00.000Z', '2027-03-14T00:00:00.000Z'), sprint('jira:8', 'Acme Sprint 8', 'future', '2027-02-01T00:00:00.000Z', '2027-02-14T00:00:00.000Z')], { seen: SEEN });
  writeHistoryRows(d, 'work_item', [{ ...workItem('ST', 1), sprints: ['jira:6', 'jira:10', 'jira:8'] }, { ...workItem('ST', 2), sprints: ['jira:6'] }], { seen: SEEN });
  const by = new Map(historyObservations(d).map((o) => [o.xid, o.fields]));
  assert.equal(by.get('ST-1')?.sprint_name, 'Acme Sprint 8', 'the earliest future sprint');
  assert.equal(by.get('ST-2')?.sprint_name, 'Acme Sprint 6', 'only closed: the closed one');
});
