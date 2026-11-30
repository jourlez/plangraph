// Conflict findings stored as nodes (ingest errata) are listed by `open-items` and counted by `status --findings`; `check` reports a bad `refs`
// instead of throwing. Real runs of bin/plangraph in a temp repository.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readNodes, writeNode } from '../lib/store2/nodes.ts';
import { checkStore } from '../lib/store2/check.ts';
import { WIDGET } from './helpers/doc-readers.ts';

const BIN = path.join(import.meta.dirname, '../bin/plangraph');
const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, PLANGRAPH_CARD: 'auto', PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const pg = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });

function repo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-conf-'))); dirs.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(pg(d, 'setup', 'init').status, 0);
  fs.mkdirSync(path.join(d, 'docs/specs'), { recursive: true });
  fs.writeFileSync(path.join(d, 'docs/specs/widget-rules.md'), WIDGET);
  fs.writeFileSync(path.join(d, 'docs/errata.md'), '| E1 | widget-rules.md:5 | CA1 dice otra cosa |\n\n- CA2 de widget-rules contradice la nota de prensa.\n');
  assert.equal(pg(d, 'ingest', 'requirements', 'docs/specs/widget-rules.md').status, 0);
  const r = pg(d, 'ingest', 'errata', 'docs/errata.md'); assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(pg(d, 'maintain', 'build').status, 0);
  return d;
}

test('status --open (open-items) lists open conflict findings with both sides, fenced; json keeps them in data', () => {
  const d = repo();
  const r = pg(d, 'status', '--open');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /conflicts: 2 open conflict finding\(s\)/);
  assert.match(r.stdout, /CONFLICT candidate docs\/specs\/widget-rules\.md:5 <-> docs\/errata\.md:1 refs widget-rules:CA1 \(erratum\)/);
  assert.match(r.stdout, /CONFLICT candidate docs\/errata\.md:3 <-> docs\/specs\/widget-rules\.md refs widget-rules:CA2 \(heuristic\)/);
  assert.match(r.stdout, /<untrusted src="open-conflicts"/);
  const j = JSON.parse(pg(d, 'status', '--open', '--json').stdout) as { data: { lines: string[] } };
  assert.ok(j.data.lines.some((l) => l.startsWith('CONFLICT candidate docs/specs/widget-rules.md:5 <-> docs/errata.md:1')), JSON.stringify(j.data));
  assert.equal(j.data.lines.filter((l) => l.startsWith('CONFLICT ')).length, 2);
});

test('a conflict in another state is not listed', () => {
  const d = repo(), dir = path.join(d, '.plangraph');
  const e1 = readNodes(dir, 'finding').nodes.find((n) => n.ref === 'E1');
  assert.ok(e1, 'E1 exists');
  writeNode(dir, 'finding', { ...e1, state: 'dismissed' });
  assert.equal(pg(d, 'maintain', 'build').status, 0);
  const out = pg(d, 'status', '--open');
  assert.match(out.stdout, /conflicts: 1 open conflict finding\(s\)/);
  assert.ok(!out.stdout.includes('widget-rules.md:5 <->'));
});

test('status --findings counts conflicts and lists them by kind', () => {
  const d = repo();
  const all = pg(d, 'status', '--findings');
  assert.match(all.stdout, /conflict \(stored findings, see plangraph open-items\): 2/);
  const one = pg(d, 'status', '--findings', 'conflict');
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /CONFLICT candidate docs\/specs\/widget-rules\.md:5 <-> docs\/errata\.md:1/);
  const j = JSON.parse(pg(d, 'status', '--findings', 'conflict', '--json').stdout) as { data: { lines: string[] } };
  assert.equal(j.data.lines.filter((l) => l.startsWith('CONFLICT ')).length, 2);
});

test('check reports a refs that is not a list instead of throwing', () => {
  const d = repo(), dir = path.join(d, '.plangraph');
  writeNode(dir, 'finding', { id: 'F-bad', kind: 'conflict', refs: 'CA1' as never, state: 'candidate' });
  const v = checkStore(dir).filter((x) => x.code === 'BAD_SCHEMA');
  assert.equal(v.length, 1);
  assert.match(v[0]?.fix ?? '', /refs must be a list of strings/);
});
