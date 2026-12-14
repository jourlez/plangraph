import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSchedule, readSchedule, readScheduleHeaders, setCurrent } from '../lib/store2/batches.ts';
import { checkBatches } from '../lib/store2/check-batches.ts';
import { nextHeaders, versionList, pickBaseline } from '../lib/changes.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sched-hdr-'))); made.push(d); return d; };
const H = (name: string, at = '', by = '', reason = '', parent = '') => ({ k: 'version' as const, name, at, by, reason, parent });
const lines = (d: string, v: string) => fs.readFileSync(path.join(d, 'schedules', `${v}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

test('headers are the first lines, current first; readSchedule skips them; readScheduleHeaders returns them', () => {
  const d = tmp();
  const v = writeSchedule(d, [{ key: 'T-1', owner: 'ana', sprint: 1, version: 'old' }, { key: 'T-2', owner: 'ben', sprint: 2, version: 'current' }], { headers: [H('old', '', '', '', ''), H('current', '2026-12-09T10:00:00Z', 'ana', 'scope change', 'old')] });
  setCurrent(d, v);
  const l = lines(d, v);
  assert.deepEqual(l.slice(0, 2).map((x) => [x.k, x.name]), [['version', 'current'], ['version', 'old']]);
  assert.equal(l.length, 4); assert.equal(readSchedule(d, v).length, 2);
  assert.deepEqual(readScheduleHeaders(d).map((h) => h.name), ['current', 'old']);
  assert.deepEqual(readScheduleHeaders(d)[0], H('current', '2026-12-09T10:00:00Z', 'ana', 'scope change', 'old'));
  assert.deepEqual(checkBatches(d), []);
});
test('without headers given, the headers of the current file stay for the names still in the rows', () => {
  const d = tmp();
  const v1 = writeSchedule(d, [{ key: 'T-1', sprint: 1, version: 'old' }, { key: 'T-1', sprint: 2, version: 'current' }], { headers: [H('old'), H('current', '2026-12-09T10:00:00Z', 'ana', 'r', 'old')] });
  setCurrent(d, v1);
  const v2 = writeSchedule(d, [{ key: 'T-1', sprint: 3, version: 'current' }]);
  assert.deepEqual(readScheduleHeaders(d, v2).map((h) => h.name), ['current'], 'the header of a name that left the rows is dropped');
  assert.equal(readScheduleHeaders(d, v2)[0]?.reason, 'r');
});
test('the same rows and headers give the same version; another header gives another', () => {
  const d = tmp(), rows = [{ key: 'T-1', sprint: 1, version: 'current' }];
  const a = writeSchedule(d, rows, { headers: [H('current', 'x', 'ana', 'r', '')] });
  assert.equal(writeSchedule(d, rows, { headers: [H('current', 'x', 'ana', 'r', '')] }), a);
  assert.notEqual(writeSchedule(d, rows, { headers: [H('current', 'x', 'ana', 'other', '')] }), a);
});
test('nextHeaders: a load archives the old current header and adds a new one; an in-place change keeps parent and reason unless given', () => {
  const names = new Set(['current', 'plan-0']);
  const first = nextHeaders([], names, { archive: 'plan-0', reason: 'client call', by: 'ana', at: '2026-12-01T10:00:00Z' });
  assert.deepEqual(first, [H('current', '2026-12-01T10:00:00Z', 'ana', 'client call', 'plan-0'), H('plan-0')]);
  const second = nextHeaders(first, new Set(['current', 'plan-0', 'plan-a']), { archive: 'plan-a', reason: 'scope change', by: 'ben', at: '2026-12-09T10:00:00Z' });
  assert.deepEqual(second.map((h) => [h.name, h.at.slice(0, 10), h.parent]), [['current', '2026-12-09', 'plan-a'], ['plan-0', '', ''], ['plan-a', '2026-12-01', 'plan-0']]);
  const inPlace = nextHeaders(second, new Set(['current', 'plan-0', 'plan-a']), { by: 'ana', at: '2026-12-10T10:00:00Z' });
  assert.deepEqual([inPlace[0]?.reason, inPlace[0]?.parent, inPlace[0]?.at.slice(0, 10)], ['scope change', 'plan-a', '2026-12-10']);
  assert.equal(nextHeaders(second, new Set(['current']), { by: 'ana', at: 'x' }).length, 1, 'headers of names that left the rows are dropped');
});
test('versionList follows the parent chain; names outside it come first; pickBaseline by default, date and name', () => {
  const hs = [H('current', '2026-12-09T10:00:00Z', 'ana', 's', 'plan-a'), H('plan-a', '2026-12-01T10:00:00Z', 'ana', 'c', 'plan-0'), H('plan-0')];
  const l = versionList(['zzz-old', 'current', 'plan-0', 'plan-a'], hs);
  assert.deepEqual(l.map((v) => v.name), ['zzz-old', 'plan-0', 'plan-a', 'current']);
  assert.deepEqual(pickBaseline(l), { name: 'plan-a' });
  assert.deepEqual(pickBaseline(l, '2026-12-05'), { name: 'plan-a' });
  assert.deepEqual(pickBaseline(l, '2026-12-09'), { name: 'current' });
  assert.ok('error' in pickBaseline(l, '2026-11-30'));
  assert.deepEqual(pickBaseline(l, 'plan-0'), { name: 'plan-0' });
  assert.ok('error' in pickBaseline(l, 'nope'));
  assert.ok('error' in pickBaseline(versionList(['current'], []), undefined), 'a plan with no earlier version has no default baseline');
});
