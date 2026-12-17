// src/commands/history-obs.ts: the Jira work items of the history tier read as tracker observations, so `ingest source jira` feeds done, velocity, forecast and
// schedule tracker through newestObs and trackerStatuses with no fetch into cache/. Synthetic rows only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { historyObs } from '../src/commands/history-obs.ts';
import { newestObs } from '../src/commands/tracker-obs.ts';
import { trackerStatuses } from '../src/commands/done-source.ts';
import { SAMPLES, SEEN, workItem } from './helpers/history-gen.ts';
import type { Row } from '../lib/history/kinds.ts';
import type { Ctx } from '../src/context.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hobs-')); made.push(d); return d; };
const ctxOf = (dir: string): Ctx => ({ dir }) as unknown as Ctx;
const sprint = (id: string, name: string, state: string, start: string): Row => ({ ...SAMPLES.sprint, id, name, state, start, end: start, src: { system: 'jira', tenant: 'acme', native_id: id.slice(5), url: `https://tracker.example/${id}` } });
const ana: Row = { ...SAMPLES.person, id: 'person:ana-diaz', display_name: 'Ana Diaz', aliases: [] };
const item = (n: number, over: Row = {}): Row => ({ ...workItem('ST', n), assignee: 'person:ana-diaz', status: 'Done', ...over });

function fill(dir: string): void {
  writeHistoryRows(dir, 'person', [ana], { seen: SEEN });
  writeHistoryRows(dir, 'sprint', [sprint('jira:1', 'Sprint 1', 'closed', '2026-01-01T00:00:00.000Z'), sprint('jira:2', 'Sprint 2', 'closed', '2026-02-01T00:00:00.000Z'), sprint('jira:3', 'Sprint 3', 'active', '2026-03-01T00:00:00.000Z')], { seen: SEEN });
  writeHistoryRows(dir, 'work_item', [
    item(1, { sprints: ['jira:1', 'jira:2'], points: 5 }),
    item(2, { sprints: ['jira:1', 'jira:3', 'jira:2'], points: 3, status: 'In Progress' }),
    item(3, { sprints: [], assignee: null }),
  ], { seen: SEEN });
}

test('a work item becomes a jira:<tenant> observation: status, points, the assignee display name, and its latest sprint', () => {
  const d = graph(); fill(d);
  const by = new Map(historyObs(ctxOf(d)).map((o) => [o.xid, o]));
  assert.equal(by.size, 3);
  const one = by.get('ST-1')!;
  assert.equal(one.sys, 'jira:acme', 'the tenant is the alias the item was ingested under');
  assert.equal(one.fields.summary, one.fields.title);
  assert.equal(one.fields.status, 'Done');
  assert.equal(one.fields.story_points, 5);
  assert.equal(one.fields.assignee, 'Ana Diaz');
  assert.equal(one.fields.sprint_name, 'Sprint 2', 'no active sprint: the one that started last');
  assert.equal(one.fields.sprint_state, 'closed');
  assert.match(one.seen, /^\d{4}-\d{2}-\d{2}$/);
});

test('an active sprint wins over a later closed one; an item with no sprint or assignee has neither field', () => {
  const d = graph(); fill(d);
  const by = new Map(historyObs(ctxOf(d)).map((o) => [o.xid, o]));
  assert.equal(by.get('ST-2')!.fields.sprint_name, 'Sprint 3');
  assert.equal(by.get('ST-2')!.fields.sprint_state, 'active');
  const bare = by.get('ST-3')!.fields;
  assert.equal('sprint_name' in bare, false);
  assert.equal('assignee' in bare, false);
});

test('a graph with no history tier gives no observation and no error', () => {
  assert.deepEqual(historyObs(ctxOf(graph())), []);
  assert.deepEqual(historyObs(ctxOf(path.join(os.tmpdir(), 'pg-hobs-missing-dir'))), []);
});

const cacheRow = (xid: string, status: string, seen: string): string => `${JSON.stringify({ sys: 'jira:acme', xid, type: 'ticket', fields: { status }, links: [], fp: '0123456789abcdef', seen })}\n`;

test('newestObs merges the cache and the history tier: the newer observation of a key stands', () => {
  const d = graph(); fill(d); fs.mkdirSync(path.join(d, 'cache'));
  fs.writeFileSync(path.join(d, 'cache', 'jira.jsonl'), cacheRow('ST-1', 'Reopened', '2099-01-01') + cacheRow('ST-2', 'Stale', '2000-01-01'));
  const all = [...newestObs(ctxOf(d)).values()];
  const status = (sys: string, xid: string): unknown => all.find((o) => o.sys === sys && o.xid === xid)?.fields.status;
  assert.equal(status('jira:acme', 'ST-1'), 'Reopened');
  assert.equal(status('jira:acme', 'ST-2'), 'In Progress', 'the same system and key: one row, and the newer observation (the history tier here, seen 2026) beats the old cache row (2000)');
  assert.equal(status('jira:acme', 'ST-3') !== undefined, true, 'a key only the history tier holds is kept');
  assert.equal(all.filter((o) => o.xid === 'ST-1').length, 1);
});

test('trackerStatuses reads the history tier when there is no cache at all', () => {
  const d = graph(); fill(d);
  const xrefs = [{ type: 'ticket', id: 'sp:p/1', sys: 'jira', xid: 'ST-1' }, { type: 'ticket', id: 'sp:p/2', sys: 'jira', xid: 'ST-2' }, { type: 'ticket', id: 'sp:p/9', sys: 'jira', xid: 'ST-404' }];
  const s = trackerStatuses(ctxOf(d), { db: { all: () => xrefs } });
  assert.deepEqual([...s.entries()].sort(), [['sp:p/1', 'Done'], ['sp:p/2', 'In Progress']]);
});
