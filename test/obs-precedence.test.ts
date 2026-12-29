// One precedence rule between the cache row (ingest fetch, ingest saved) and the history row (ingest source jira) of one Jira issue, for the readers that
// load observations from the files (newestObservations) and for the ones that query the index (withHistoryObs). Synthetic rows only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { historyObservations, newestObservations, standingObs } from '../lib/status-derive.ts';
import type { Obs } from '../lib/status-derive.ts';
import { withHistoryObs } from '../src/commands/history-obs.ts';
import type { Ctx } from '../src/context.ts';
import type { Row } from '../lib/history/kinds.ts';
import { workItem } from './helpers/history-gen.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-isg-')); made.push(d); return d; };
const obs = (seen: string, fields: Record<string, unknown>): Obs => ({ sys: 'jira:acme', xid: 'ST-1', fields, seen });

test('standingObs: the one seen later stands, the history row on the same day, and an empty summary, status or updated comes from the other', () => {
  const cache = obs('2026-12-20', { summary: 'from the cache', status: 'Done', updated: 'c', assignee: '' }), history = obs('2026-12-15', { summary: 'from history', status: 'To Do', updated: 'h', assignee: 'Ana' });
  assert.deepEqual(standingObs(cache, history), { obs: cache, history: false });
  assert.deepEqual(standingObs(obs('2026-12-15', cache.fields), history), { obs: history, history: true }, 'the same day: the history row, the whole read');
  assert.deepEqual(standingObs(obs('2026-12-01', cache.fields), history), { obs: history, history: true });
  const blank = obs('2026-12-20', { summary: '', status: 'Done', updated: '', assignee: '' });
  const s = standingObs(blank, history);
  assert.deepEqual(s.obs.fields, { summary: 'from history', status: 'Done', updated: 'h', assignee: '' }, 'the blank summary and updated are filled; a status it holds and an empty assignee (a real value) stay');
  assert.equal(s.history, false);
  assert.deepEqual(blank.fields.summary, '', 'the input is not changed');
  assert.deepEqual(standingObs(blank, obs('2026-12-15', { summary: '', status: '' })).obs, blank, 'nothing to take: unchanged');
});

test('every reader applies the rule: a newer cache row blanked by a slim answer no longer hides the summary the history tier holds', () => {
  const dir = graph();
  const item: Row = { ...workItem('ST', 1), status: 'To Do', links: [{ type: 'Blocks', direction: 'out', to: 'jira:ST-2' }, { type: 'Blocks', direction: 'in', to: 'jira:ST-3' }, { type: 'Relates', direction: 'out', to: 'jira:ST-4' }] };
  writeHistoryRows(dir, 'work_item', [item, workItem('ST', 5)], { seen: '2026-12-15T00:00:00.000Z' });
  const h = historyObservations(dir).find((o) => o.xid === 'ST-1') as Obs;
  assert.deepEqual(h.links, [{ rel: 'x-jira/blocks', sys: 'jira:acme', xid: 'ST-2' }], 'the history row carries the link the cache row carries: the issue this one blocks');
  const cacheRow = { sys: 'jira:acme', xid: 'ST-1', type: 'ticket', fields: { assignee: '', resolved: '', status: 'Done', summary: '', updated: '' }, links: [], fp: '0123456789abcdef', seen: '2026-12-20' };
  fs.mkdirSync(path.join(dir, 'cache'));
  fs.writeFileSync(path.join(dir, 'cache', 'jira.jsonl'), `${JSON.stringify(cacheRow)}\n`);
  // the file readers (status, done, velocity, forecast)
  const newest = newestObservations(dir).get('jira:acme\0ST-1') as Obs;
  assert.deepEqual([newest.fields.status, newest.fields.summary, newest.seen], ['Done', item.summary, '2026-12-20']);
  // the SQL readers (check --drift, flow acts, identities): the same choice, for a row whose fields are JSON text or an object
  const ctx = { dir } as unknown as Ctx;
  for (const fields of [JSON.stringify(cacheRow.fields), cacheRow.fields]) {
    const out = withHistoryObs(ctx, [{ ...cacheRow, fields }]) as Array<{ xid: string; fields: unknown; seen: string }>;
    assert.deepEqual(out.map((r) => r.xid).sort(), ['ST-1', 'ST-5'], 'one row per issue');
    const one = out.find((r) => r.xid === 'ST-1') as { fields: unknown; seen: string };
    assert.equal(typeof one.fields, typeof fields, 'the row keeps the form the query gave it');
    const f = (typeof one.fields === 'string' ? JSON.parse(one.fields) : one.fields) as Record<string, unknown>;
    assert.deepEqual([f.status, f.summary, one.seen], ['Done', item.summary, '2026-12-20']);
  }
  // an older cache row gives way to the history row, links included
  const old = withHistoryObs(ctx, [{ ...cacheRow, seen: '2026-12-01' }]).find((r) => r.xid === 'ST-1') as { fields: Record<string, unknown>; links: unknown[]; seen: string };
  assert.deepEqual([old.fields.status, old.seen, old.links], ['To Do', '2026-12-15', [{ rel: 'x-jira/blocks', sys: 'jira:acme', xid: 'ST-2' }]]);
  assert.equal((newestObservations(dir, historyObservations(dir)).get('jira:acme\0ST-5') as Obs).fields.status, workItem('ST', 5).status);
});
