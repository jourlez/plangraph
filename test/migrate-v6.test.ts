// Format 6 (lib/migrate/v6.ts): the stored status copy and the owner and sprint of ticket rows are dropped; the status is derived when the index is built.
// A format 5 graph is made from a world (test/helpers/world.ts) by writing the stored copies by hand; the migration must keep the ticket set, the schedule and every
// task's status (a task the tracker does not close keeps the done marker), restore byte for byte, and refuse a graph whose status it could not keep.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeWorld } from './helpers/world.ts';
import { sourceFiles } from '../lib/migrate/run.ts';
import { nodePath } from '../lib/store2/layout.ts';
import { formatPg, parsePg } from '../lib/store2/pg.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { checkFormat, FormatError } from '../lib/store.ts';
import type { World, WorldTicket } from './helpers/world.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tracked = (xid: string, status: string, updated?: string): NonNullable<WorldTicket['tracker']> => ({ xid, status, ...(updated === undefined ? {} : { updated }) });

/** What each task stored before the migration (the copy being dropped) and what the tracker says. */
const SNAPSHOT: Record<string, string> = { 'sp:w/1': 'Done', 'sp:w/2': 'To Do', 'sp:w/3': 'Done', 'sp:w/4': 'To Do', 'sp:w/5': 'Done', 'sp:w/6': '' };
const tickets = (extra: WorldTicket[] = []): WorldTicket[] => [
  { key: 'sp:w/1', sp: 3, tracker: tracked('ECO-1', 'Done') },
  { key: 'sp:w/2', sp: 5, tracker: tracked('ECO-2', 'To Do') },
  { key: 'sp:w/3', sp: 2 },
  { key: 'sp:w/4', sp: 4, tracker: tracked('ECO-4', 'Done', '2020-01-01T00:00:00.000Z') },
  { key: 'sp:w/5', sp: 1, tracker: tracked('ECO-5', 'To Do') },
  { key: 'sp:w/6', sp: 1 },
  ...extra,
];

/** A world turned into a format 5 graph: the stored status of every task in runs/fingerprints/, an owner and a sprint on the nodes, format.json 5. */
async function formatFive(snapshot: Record<string, string>): Promise<{ w: World; files: Map<string, string> }> {
  const w = await makeWorld({ tickets: tickets(Object.keys(snapshot).includes('sp:w/7') ? [{ key: 'sp:w/7', sp: 2, tracker: tracked('ECO-7', 'In Progress') }] : []) });
  made.push(w.root);
  assert.equal((await w.run(['record', 'reopen', 'sp:w/4', '--reason', 'searched every branch, no code'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const rows = Object.entries(snapshot).filter(([, s]) => s !== '').map(([key, s]) => JSON.stringify({ at: '2026-12-01T00:00:00Z', jira_status: s, key, kind: 'ticket' })).sort();
  fs.mkdirSync(path.join(w.dir, 'runs', 'fingerprints', '2026-12'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'runs', 'fingerprints', '2026-12', 'aaaaaaaa.jsonl'), `${rows.join('\n')}\n`);
  for (const key of Object.keys(snapshot)) {
    const abs = nodePath(w.dir, 'ticket', key), p = parsePg(fs.readFileSync(abs, 'utf8'), abs);
    assert.ok(!('problem' in p), key);
    if ('node' in p) fs.writeFileSync(abs, formatPg({ ...p.node, owner: 'Ana', sprint: 2 }));
  }
  fs.writeFileSync(path.join(w.dir, 'format.json'), '{"format_version":5,"min_reader":5,"storage":"entity","history":1,"written_by":"3.5.0"}\n');
  fs.rmSync(path.join(w.dir, 'plangraph.sqlite'), { force: true });
  return { w, files: snapshotOf(w.dir) };
}
const snapshotOf = (dir: string): Map<string, string> => new Map([...sourceFiles(dir).files, 'format.json'].map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
const indexRows = (dir: string): Map<string, { jira_status: string; impl_status: string | null; owner: string | null; sprint: number | null }> => {
  const db = new DatabaseSync(path.join(dir, 'plangraph.sqlite'), { readOnly: true });
  try { return new Map((db.prepare('SELECT "key", jira_status, impl_status, owner, sprint FROM ticket').all() as Array<{ key: string; jira_status: string; impl_status: string | null; owner: string | null; sprint: number | null }>).map((r) => [r.key, r])); } finally { db.close(); }
};
const scheduleOf = (dir: string): string => JSON.stringify(readStoreAt(dir).readKind('schedule'));

test('migrate 5 to 6: the ticket set, the schedule and every status survive; the copies are gone; restore is byte-identical', async () => {
  const { w, files: before } = await formatFive(SNAPSHOT), bk = path.join(os.tmpdir(), `pg-v6-bk-${path.basename(w.root)}`);
  made.push(bk);
  const sched = scheduleOf(w.dir), ids = readStoreAt(w.dir).readKind('ticket').map((t) => t.key);
  const dry = await w.run(['maintain', 'migrate', '--dry-run']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.match(dry.out.join('\n'), /status-contract.*would rewrite 7 files/s, 'six nodes with an owner and a sprint or a marker, one fingerprint file: 6 nodes + 1 file');
  assert.deepEqual(snapshotOf(w.dir), before, 'a dry run writes nothing');
  const m = await w.run(['maintain', 'migrate', '--backup', bk]);
  assert.equal(m.code, 0, m.err.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.dir, 'format.json'), 'utf8')).min_reader, 6);
  // the drop: no stored status, no owner, no sprint
  assert.equal(fs.readFileSync(path.join(w.dir, 'runs', 'fingerprints', '2026-12', 'aaaaaaaa.jsonl'), 'utf8'), '', 'every ticket row held only the status');
  for (const id of ids) assert.doesNotMatch(fs.readFileSync(nodePath(w.dir, 'ticket', String(id)), 'utf8'), /^(owner|sprint|jira_status) /m, String(id));
  // same tickets, same schedule
  assert.deepEqual(readStoreAt(w.dir).readKind('ticket').map((t) => t.key), ids);
  assert.equal(scheduleOf(w.dir), sched);
  // same status for every task, derived: the tracker's word, a done marker for a Done the tracker does not confirm, the reopening over a tracker Done
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const rows = indexRows(w.dir);
  for (const [key, was] of Object.entries(SNAPSHOT)) assert.equal(rows.get(key)?.jira_status, was, `${key} reads what it stored`);
  assert.equal(rows.get('sp:w/3')?.impl_status, 'done', 'no tracker issue: the done marker keeps it closed');
  assert.equal(rows.get('sp:w/5')?.impl_status, 'done', 'the plan said Done and the tracker not yet: the marker keeps the claim');
  assert.equal(rows.get('sp:w/1')?.impl_status ?? null, null, 'the tracker confirms Done: no marker');
  assert.equal(rows.get('sp:w/4')?.impl_status ?? null, null, 'reopened: stays open, no marker');
  for (const r of rows.values()) assert.deepEqual([r.owner ?? null, r.sprint ?? null], [null, null], 'the solver columns stay, empty: the placement lives in the schedule');
  assert.match(await w.text(['status']), /done 3\/6 tasks in the plan/);
  // restore: every source file as it was
  const back = await w.run(['maintain', 'migrate', '--restore', bk]);
  assert.equal(back.code, 0, back.err.join('\n'));
  assert.deepEqual(snapshotOf(w.dir), before);
});

test('migrate 5 to 6: the counts do not move, and a plangraph that reads format 5 refuses the migrated graph with one line', async () => {
  const { w, files: before } = await formatFive(SNAPSHOT), bk = path.join(os.tmpdir(), `pg-v6-old-${path.basename(w.root)}`);
  made.push(bk);
  const closed = (rows: ReturnType<typeof indexRows>): number => [...rows.values()].filter((r) => r.jira_status === 'Done' || r.impl_status === 'done').length;
  const stored = Object.values(SNAPSHOT).filter((s) => s === 'Done').length; // what the format 5 graph stored: three tasks closed
  const dry = await w.run(['maintain', 'migrate', '--dry-run']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.deepEqual(snapshotOf(w.dir), before, 'a dry run writes nothing: no source file and not format.json');
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.dir, 'format.json'), 'utf8')).format_version, 5);
  assert.equal((await w.run(['maintain', 'migrate', '--backup', bk])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const rows = indexRows(w.dir);
  assert.equal(rows.size, Object.keys(SNAPSHOT).length, 'the same number of tickets');
  assert.equal(closed(rows), stored, 'the same number of closed tasks');
  assert.equal([...rows.values()].filter((r) => r.jira_status === 'To Do').length, Object.values(SNAPSHOT).filter((x) => x === 'To Do').length, 'the same number of open tasks the tracker calls To Do');
  // an older plangraph (it reads format 5) meets the migrated graph: the format file says needs reader 6
  const info = JSON.parse(fs.readFileSync(path.join(w.dir, 'format.json'), 'utf8')) as { format_version: number; min_reader: number };
  assert.deepEqual([info.format_version, info.min_reader], [6, 6]);
  const oneLine = (m: string): boolean => !m.includes('\n');
  const formatFile = path.join(w.dir, 'format.json'), written = fs.readFileSync(formatFile, 'utf8');
  for (const mode of ['write', 'read'] as const) {
    // the graph names its writer, a release newer than the reader: the reader names it
    fs.writeFileSync(formatFile, written.replace(/"written_by":"[^"]*"/, '"written_by":"99.0.0"'));
    assert.throws(() => checkFormat(w.dir, { version: 5 }, { mode }), (e: Error & { code?: string }) => e instanceof FormatError && e.code === 'TOO_NEW' && oneLine(e.message) && /this plangraph \(\S+\) is older than the graph \(written by 99\.0\.0\): update the plugin$/.test(e.message), mode);
    // no writer named: the reader says which format it reads and which the graph needs
    fs.writeFileSync(formatFile, written.replace(/,"written_by":"[^"]*"/, ''));
    assert.throws(() => checkFormat(w.dir, { version: 5 }, { mode }), (e: Error & { code?: string }) => e instanceof FormatError && e.code === 'TOO_NEW' && oneLine(e.message) && /this plangraph \(\S+\) reads data format 5 and the graph is format 6 \(needs reader >= 6\): update the plugin$/.test(e.message), mode);
  }
  fs.writeFileSync(formatFile, written);
  assert.equal(checkFormat(w.dir).status, 'ok', 'this plangraph reads it');
});

test('migrate 5 to 6 refuses, before writing anything, a task whose status it could not keep', async () => {
  const { w, files: before } = await formatFive({ ...SNAPSHOT, 'sp:w/7': 'To Do' }); // the tracker says In Progress and nobody reopened it: the derived status would not be what was stored
  made.push(path.join(os.tmpdir(), `pg-v6-bk-${path.basename(w.root)}`));
  const r = await w.run(['maintain', 'migrate', '--backup', path.join(os.tmpdir(), `pg-v6-bk-${path.basename(w.root)}`)]);
  assert.notEqual(r.code, 0);
  assert.match([...r.out, ...r.err].join('\n'), /status-contract failed its check: sp:w\/7: stored To Do, the tracker says In Progress; nothing was written/);
  assert.deepEqual(snapshotOf(w.dir), before, 'nothing was written');
});

test('a ticket node that still holds jira_status is a schema problem, and a write never stores one', async () => {
  const w = await makeWorld({ tickets: tickets() });
  made.push(w.root);
  readStoreAt(w.dir).addRows('ticket', [{ key: 'sp:w/6', summary: 's', epic: '', sp: 1, jira_status: 'Done', verdict: '', verdict_source: '', first_verdict: '' }] as never);
  assert.doesNotMatch(fs.readFileSync(nodePath(w.dir, 'ticket', 'sp:w/6'), 'utf8'), /jira_status/);
  assert.equal(fs.existsSync(path.join(w.dir, 'runs', 'fingerprints')) && fs.readdirSync(path.join(w.dir, 'runs', 'fingerprints'), { recursive: true, encoding: 'utf8' }).some((f) => f.endsWith('.jsonl') && /jira_status/.test(fs.readFileSync(path.join(w.dir, 'runs', 'fingerprints', f), 'utf8'))), false);
  const abs = nodePath(w.dir, 'ticket', 'sp:w/6'), p = parsePg(fs.readFileSync(abs, 'utf8'), abs);
  if ('node' in p) fs.writeFileSync(abs, formatPg({ ...p.node, jira_status: 'Done' }));
  const c = await w.run(['check']);
  assert.match(c.out.join('\n'), /jira_status is derived from the tracker and is not stored in the node/);
});
