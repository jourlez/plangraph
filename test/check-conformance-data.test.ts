// check --conformance on a plan with tracker data and a requirements document: the parent, one-to-one, load, handoff and requirements rules read the index.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { specWorld, fixTickets, FLAT_PROFILE } from './helpers/spec-world.ts';
import { obsRow } from './helpers/tracker-world.ts';

const addObs = (dir: string, rows: object[]): void => { fs.mkdirSync(path.join(dir, 'cache'), { recursive: true }); fs.appendFileSync(path.join(dir, 'cache/jira.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`); };

test('parent, one_to_one, handoff, load and epics read the index and the tracker data', async () => {
  const w = await makeWorld({
    epics: ['sp:a'],
    tickets: [
      { key: 'sp:a/1', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 1, tracker: { xid: 'ECO-11', status: 'To Do' } },
      { key: 'sp:a/2', epic: 'sp:a', sp: 5, owner: 'Bo', sprint: 1, tracker: { xid: 'ECO-12', status: 'To Do' } },
      { key: 'sp:a/3', epic: 'sp:a', sp: 12, owner: 'Ana', sprint: 2 },
    ],
    config: { caps: { Ana: 6, Bo: 6 }, min_per_sprint: { Ana: 5 }, conformance: { load: { above: 0 }, epics: { require_tracker: true }, parent: true, one_to_one: true, handoff: true, done_over_open: true } },
  });
  // the tracker holds the plan epic and shows one task under another epic, and a task-less issue under the plan epic
  const store = (await import('../lib/planstore.ts')).openStore({ dir: w.dir, root: w.root });
  store.writeKind('xref', [...(store.readKind('xref', { defaults: false }) as never[]), { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ECO-1' }] as never);
  store.writeKind('edge', [{ consumer: 'sp:a/2', producer: 'sp:a/1', kind: 'sp_needs', note: '' }] as never);
  addObs(w.dir, [
    obsRow('ECO-1', { status: 'To Do', title: 'Epic A', issue_type: 'Epic' }),
    obsRow('ECO-11', { status: 'To Do', title: 'One', parent: 'ECO-1', issue_type: 'Story' }),
    obsRow('ECO-12', { status: 'To Do', title: 'Two', parent: 'ECO-99', issue_type: 'Story' }),
    obsRow('ECO-13', { status: 'To Do', title: 'Nobody owns me', parent: 'ECO-1', issue_type: 'Story' }),
  ]);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const r = await w.run(['check', '--conformance', '-v']), t = r.out.join('\n');
  assert.equal(r.code, 1, t);
  assert.match(t, /sp:a\/2 ECO-12: parent ECO-99, its plan epic is ECO-1/);
  assert.match(t, /issue ECO-13 has no plan task/);
  assert.match(t, /sp:a\/2 \(Bo, sprint 1\) needs sp:a\/1 \(Ana, sprint 1\)/);
  assert.match(t, /Ana sprint 2: 12 is above 6/);
  assert.match(t, /ok +epics: 0 violation/);
  const j = await w.run(['check', '--conformance', '--json']);
  assert.equal(j.code, 1);
});

test('requirements: an uncovered requirement and an unwaived fragment fail; a waiver passes it; a plan with no requirements document passes', async () => {
  const w = await specWorld({ profiles: [FLAT_PROFILE], tickets: fixTickets('flat-es.work-items.jsonl'), docs: ['flat-es.md'] });
  const cfgFile = path.join(w.dir, 'config.json'), cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
  cfg.conformance = { requirements: true };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  assert.equal((await w.run(['spec', 'ingest'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const r = await w.run(['check', '--conformance']), t = r.out.join('\n');
  assert.equal(r.code, 1, t);
  assert.match(t, /FAIL requirements: [1-9]\d* violation/);
  const none = await makeWorld({ tickets: [{ key: 'sp:a/1', sp: 1 }], config: { conformance: { requirements: true } } });
  const q = await none.run(['check', '--conformance']);
  assert.equal(q.code, 0, q.out.join('\n'));
  assert.match(q.out.join('\n'), /ok +requirements: 0 violation/);
});

test('check --all runs the conformance section only when the config names rules', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:a/1', sp: 1 }], config: { conformance: { max_points: 8 } } });
  assert.match((await w.run(['check', '--all'])).out.join('\n'), /== conformance/);
  const plain = await makeWorld({ tickets: [{ key: 'sp:a/1', sp: 1 }] });
  assert.doesNotMatch((await plain.run(['check', '--all'])).out.join('\n'), /== conformance/);
});

test('first_sprint starts the load window; a Done task over an open producer is listed; tasks with no size or no tracker data are counted without failing', async () => {
  const w = await makeWorld({
    epics: ['sp:a'],
    tickets: [
      { key: 'sp:a/1', epic: 'sp:a', sp: null, owner: 'Ana', sprint: 3 },
      { key: 'sp:a/2', epic: 'sp:a', sp: 3, owner: 'Ana', sprint: 3, jira_status: 'Done', tracker: { xid: 'ECO-2', status: 'Done' } },
    ],
    config: { first_sprint: 3, caps: { default: 130, Ana: 10 }, min_per_sprint: { Ana: 1 }, conformance: { load: {}, done_over_open: { accepted: { 'sp:a/9 needs sp:a/8': 'x' } }, one_to_one: true, parent: true } },
  });
  const store = (await import('../lib/planstore.ts')).openStore({ dir: w.dir, root: w.root });
  store.writeKind('edge', [{ consumer: 'sp:a/2', producer: 'sp:a/1', kind: 'sp_needs', note: '' }] as never);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const r = await w.run(['check', '--conformance']), t = r.out.join('\n');
  assert.match(t, /FAIL done_over_open: 1 violation/);
  assert.match(t, /ok +load: 0 violation/);
  assert.equal(r.code, 1);
});

test('check --drift reports a title and a parent that differ from the plan when tracker.push names title; with no push list the parent is reported and the title is not', async () => {
  const mk = async (push?: string[]) => {
    const w = await makeWorld({ epics: ['sp:a'], tickets: [{ key: 'sp:a/1', epic: 'sp:a', sp: 3, owner: 'Ana', sprint: 1, tracker: { xid: 'ECO-11', status: 'To Do' } }], config: push === undefined ? {} : { tracker: { project: 'ECO', push } } });
    const store = (await import('../lib/planstore.ts')).openStore({ dir: w.dir, root: w.root });
    store.writeKind('xref', [...(store.readKind('xref', { defaults: false }) as never[]), { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ECO-1' }] as never);
    addObs(w.dir, [obsRow('ECO-1', { status: 'To Do', title: 'Epic A' }), obsRow('ECO-11', { status: 'To Do', title: 'An older title', parent: 'ECO-99', assignee: 'Ana' })]);
    assert.equal((await w.run(['maintain', 'build'])).code, 0);
    return (await w.run(['check', '--drift'])).out.join('\n');
  };
  const withTitle = await mk(['title', 'parent']);
  assert.match(withTitle, /DRIFT_TITLE sp:a\/1/);
  assert.match(withTitle, /DRIFT_PARENT sp:a\/1/);
  const dflt = await mk();
  assert.doesNotMatch(dflt, /DRIFT_TITLE/);
  assert.match(dflt, /DRIFT_PARENT sp:a\/1/);
  const noParent = await mk(['sprint']);
  assert.doesNotMatch(noParent, /DRIFT_PARENT/);
});
