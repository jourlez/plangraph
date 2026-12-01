// The month folder of a run file (`runs/<kind>/YYYY-MM/`) follows the run's injected clock (SOURCE_DATE_EPOCH through ctx.now), never the
// wall clock, so goldens and stores written under a test clock do not change at a month boundary (2.4.0).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';
import { openStore } from '../lib/planstore.ts';
import { adoptOldLayout } from '../lib/store2/adopt.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const months = (dir: string, kind: string): string[] => { try { return fs.readdirSync(path.join(dir, 'runs', kind)).sort(); } catch { return []; } };
const ERRATA = '# Fe de erratas\n\n| ID | Línea | Corrección |\n|---|---|---|\n| E1 | export-reports.md:7 | AC-1 dice "CSV"; debe decir "CSV con cabecera" |\n';

for (const [epoch, month] of [['1799020800', '2027-01'], ['1801699200', '2027-02']] as const) {
  test(`a command under SOURCE_DATE_EPOCH ${epoch} writes its run files under ${month}`, async () => {
    const p = styleProject('b');
    fs.writeFileSync(path.join(p.root, 'docs/errata.md'), ERRATA);
    const env = { SOURCE_DATE_EPOCH: epoch };
    for (const argv of [['setup', 'init'], ['ingest', 'requirements', ...p.specs], ['ingest', 'errata', 'docs/errata.md']]) assert.equal((await run(p.root, argv, env)).code, 0, argv.join(' '));
    const dir = path.join(p.root, '.plangraph');
    const kinds = fs.readdirSync(path.join(dir, 'runs')).filter((k) => months(dir, k).length);
    assert.ok(kinds.length > 0, 'the errata wrote a run file');
    for (const k of kinds) assert.deepEqual(months(dir, k), [month], k);
  });
}

test('the store and the fixture conversion take the clock they are given', () => {
  const d = tmp();
  openStore({ dir: d, root: d, now: () => new Date('2027-03-15T12:00:00Z') }).writeKind('learning', [{ id: 'L1', kind: 'rule', topic: 'db', text: 'use migrations', why: 'w', source: 's' }]);
  assert.deepEqual(months(d, 'learnings').concat(months(d, 'learning')), ['2027-03']);
  const e = tmp();
  fs.writeFileSync(path.join(e, 'findings.jsonl'), `${JSON.stringify({ key: 'T-1', kind: 'risk', text: 'x' })}\n`);
  adoptOldLayout(e, { now: () => new Date('2027-04-01T00:00:00Z') });
  assert.deepEqual(months(e, 'findings').concat(months(e, 'finding')), ['2027-04']);
});
