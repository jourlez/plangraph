// The plan fixture helpers: adoptPlanDir, writePlanDir, readPlanFile, writePlanFile, normalizeGolden, and the guard that every test authoring
// old-layout files goes through them or is listed as text-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptPlanDir, writePlanDir, normalizeGolden, TEXT_ONLY } from './helpers/plan-dir.ts';
import { genPlan } from './fixtures/gen.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { TOOL_VERSION } from '../lib/version.ts';
import { spawnSync } from 'node:child_process';
import { resolveBrainDir } from '../lib/fsafe.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-plandir-'));
const HERE = import.meta.dirname;

test('adoptPlanDir converts the old files, removes them, stamps the directory, and is safe to repeat', () => {
  const d = tmp(), p = genPlan({ n: 5, seed: 2 });
  fs.writeFileSync(path.join(d, 'tickets.jsonl'), p.tickets.map((t) => JSON.stringify(t)).join('\n') + '\n');
  adoptPlanDir(d);
  assert.ok(!fs.existsSync(path.join(d, 'tickets.jsonl')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'format.json'), 'utf8')), { format_version: 6, min_reader: 6, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  const s = readStoreAt(d);
  assert.equal(s.describe().backend, 'entity');
  assert.equal(s.readKind('ticket').length, 5);
  adoptPlanDir(d); // nothing left to convert
  assert.equal(s.readKind('ticket').length, 5);
});
test('writePlanDir writes a genPlan through the store', () => {
  const d = tmp(), p = genPlan({ n: 6, seed: 3 });
  writePlanDir(d, p);
  const s = readStoreAt(d);
  assert.equal(s.readKind('ticket').length, 6);
  assert.equal(s.readKind('edge').length, p.edges.length);
  assert.equal(s.readKind('schedule').length, 6);
  assert.ok(JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8')).caps);
});
test('normalizeGolden makes goldens that differ only by fingerprint or plan file name equal', () => {
  const a = '{"fresh":{"fp":"0512544c","built":"0512544c"}}\nplangraph 0512544c | 40 tickets\n0 violations @b6280500\n--- file .plangraph/tickets.jsonl\n';
  const b = '{"fresh":{"fp":"deadbeef","built":"deadbeef"}}\nplangraph deadbeef | 40 tickets\n0 violations @11111111\n--- file .plangraph/edges.jsonl\n';
  assert.equal(normalizeGolden(a), normalizeGolden(b));
  assert.match(normalizeGolden(a), /"fp":"<FP>"/);
  assert.match(normalizeGolden(a), /@<FP>/);
  assert.match(normalizeGolden(a), /<FILE>/);
  assert.notEqual(normalizeGolden('{"fp":"abcd1234"} 39 READY'), normalizeGolden('{"fp":"abcd1234"} 38 READY'));
});
test('every test that authors the old layout goes through the plan-dir helpers or is listed text-only', () => {
  const OLD = /(?:tickets|edges|schedule|refs|evidence|findings|open-items|learnings|people|sprints|epics|repos|capacity|links|xrefs)\.jsonl|canonFile|readRecords|writeState/;
  const self = path.basename(import.meta.filename);
  const bad: string[] = [];
  for (const f of fs.readdirSync(HERE).filter((x) => x.endsWith('.test.ts') && x !== self).sort()) {
    const t = fs.readFileSync(path.join(HERE, f), 'utf8');
    if (!OLD.test(t)) continue;
    const n = [/\b(adoptPlanDir|readPlanFile|writePlanFile|putFile|writePlanDir|makeWorld)\(/.test(t), TEXT_ONLY.includes(f)].filter(Boolean).length;
    if (n !== 1) bad.push(`${f}: ${n === 0 ? 'neither goes through the plan-dir helpers nor is listed text-only' : 'uses the helpers and is also listed text-only'}`);
  }
  assert.deepEqual(bad, []);
  for (const f of TEXT_ONLY) assert.ok(fs.existsSync(path.join(HERE, f)), `${f} listed but missing`);
});

// A glob character in --dir is refused at once on every platform (src/context.ts brainDir, lib/fsafe.ts resolveBrainDir): exit 4, a fixed message,
// no wait for input and no retry. This test is on the Windows smoke list so the single Windows run reports a stall if one exists there; the timeout
// is only the stall detector (a generous one: a slow runner is not a stall), never an assertion about seconds.
test('--dir with a glob character is answered, not stalled, with the refusal exit and a fixed message', () => {
  const root = fs.realpathSync.native(tmp());
  spawnSync('git', ['init', '-q'], { cwd: root });
  const data = path.join(root, '.data');
  for (const bad of ['a*b', 'a?b', 'a[b]']) {
    for (const argv of [['setup', 'init'], ['status'], ['maintain', 'build']]) {
      const r = spawnSync(process.execPath, [path.join(HERE, '..', 'bin', 'plangraph'), ...argv, '--dir', bad], { cwd: root, encoding: 'utf8', input: '', timeout: 30000, env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: data } });
      assert.equal(r.error, undefined, `${argv.join(' ')} --dir ${bad}: stalled or failed to run (${String(r.error)})`);
      assert.equal(r.status, 4, `${argv.join(' ')} --dir ${bad}: ${r.stderr}`);
      assert.match(r.stderr, /^error: graph directory name has a character that is not allowed/m);
      assert.ok(!r.stderr.includes(bad), 'the refusal does not echo the name');
    }
  }
  assert.throws(() => resolveBrainDir(root, 'a*b'), { code: 'BAD_DIR_NAME' });
  assert.equal(resolveBrainDir(root, 'plan/x-1.y').endsWith('x-1.y'), true, 'a plain nested name stays legal');
});
