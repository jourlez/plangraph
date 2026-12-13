import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { integrity } from '../lib/graph/integrity.ts';

after(() => cleanupWorlds());
const T = (key: string) => ({ key, sp: 1 });
const OWNER = /^error: OWNER_UNKNOWN (\S+) \((\d+) tickets\): no person node; add it with plangraph record link person REF \1 --name NAME/;

test('a schedule owner with no person node fails check and is named with its ticket count', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2')], people: [{ id: 'ana' }, { id: 'ben' }], schedule: [['T-1', 'bem', 1], ['T-2', 'ana', 1]] });
  const r = w.run('check'); assert.equal(r.status, 1, r.stdout);
  const line = r.stdout.split('\n').find((l) => l.startsWith('error: OWNER_UNKNOWN')) as string;
  assert.deepEqual(OWNER.exec(line)?.slice(1, 3), ['bem', '1']);
  assert.ok(r.stdout.includes('OWNER_UNKNOWN bem (1 tickets)'));
});
test('several unknown owners: one line each, sorted, with their counts', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2'), T('T-3')], people: [{ id: 'ana' }], schedule: [['T-1', 'zed', 1], ['T-2', 'zed', 1], ['T-3', 'bem', 1]] });
  const lines = w.run('check').stdout.split('\n').filter((l) => l.startsWith('error: OWNER_UNKNOWN'));
  assert.deepEqual(lines.map((l) => OWNER.exec(l)?.slice(1, 3)), [['bem', '1'], ['zed', '2']]);
});
test('an owner may be a person name instead of the id', () => {
  const w = makeWorld({ tickets: [T('T-1')], people: [{ id: 'ana', name: 'Ana Lopez' }], schedule: [['T-1', 'Ana Lopez', 1]] });
  const r = w.run('check'); assert.equal(r.status, 0, r.stdout); assert.doesNotMatch(r.stdout, /OWNER_UNKNOWN/);
});
test('with no person node at all: nothing by default, one information line with -v, exit unchanged', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2')], schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 1]] });
  const quiet = w.run('check'); assert.equal(quiet.status, 0); assert.doesNotMatch(quiet.stdout, /OWNER_UNKNOWN|no person node/);
  const loud = w.run('check', '-v'); assert.equal(loud.status, 0);
  assert.match(loud.stdout, /^info: 2 owners in the schedule have no person node \(the plan has no person nodes at all\): plangraph record link person REF OWNER --name NAME adds one$/m);
});
test('maintain build reports it on stderr and still exits 0', () => {
  const w = makeWorld({ tickets: [T('T-1')], people: [{ id: 'ana' }], schedule: [['T-1', 'bem', 1]] });
  const r = w.run('maintain', 'build'); assert.equal(r.status, 0); assert.match(r.stderr, /^error: OWNER_UNKNOWN bem \(1 tickets\)/m);
});
test('only the current schedule counts: an archived row with an unknown owner is not reported', () => {
  const files = { people: [{ id: 'ana' }], sprints: [], epics: [], repos: [], capacity: [], links: [], xrefs: [], ext: 0, warnings: [] };
  const v = integrity(files as never, { tickets: [{ key: 'T-1', sp: 1 }], schedule: [{ version: 'old', key: 'T-1', owner: 'bem', sprint: 1 }, { key: 'T-1', owner: 'ana', sprint: 1 }], config: {} }, []);
  assert.deepEqual(v.filter((x) => x.code === 'OWNER_UNKNOWN'), []);
});
test('record link person --from-owners adds a person for each unknown owner and check passes', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2'), T('T-3')], people: [{ id: 'ana' }], schedule: [['T-1', 'zed', 1], ['T-2', 'zed', 1], ['T-3', 'Bem Ortiz', 1]] });
  assert.equal(w.run('check').status, 1);
  const r = w.run('record', 'link', 'person', '--from-owners'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added person zed \(zed, 2 tickets\)/); assert.match(r.stdout, /added person bem-ortiz \(Bem Ortiz, 1 ticket\)/);
  w.run('maintain', 'build');
  const c = w.run('check'); assert.equal(c.status, 0, c.stdout); assert.doesNotMatch(c.stdout, /OWNER_UNKNOWN/);
  assert.match(w.run('record', 'link', 'person', '--from-owners').stdout, /every owner of the schedule already has a person row/);
});
test('--from-owners refuses a REF, a PERSON and --name', () => {
  const w = makeWorld({ tickets: [T('T-1')], people: [{ id: 'ana' }], schedule: [['T-1', 'bem', 1]] });
  assert.notEqual(w.run('record', 'link', 'person', '--from-owners', 'x').status, 0);
  assert.notEqual(w.run('record', 'link', 'person', '--from-owners', '--name', 'X').status, 0);
});
test('--from-owners skips an owner with no usable id and an id already taken', () => {
  const w = makeWorld({ tickets: [T('T-1'), T('T-2')], people: [{ id: 'bem-ortiz', name: 'Someone Else' }], schedule: [['T-1', '???', 1], ['T-2', 'Bem Ortiz', 1]] });
  const r = w.run('record', 'link', 'person', '--from-owners'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /skipped \?\?\?: not usable as a person id/); assert.match(r.stdout, /skipped Bem Ortiz: not usable/);
});
