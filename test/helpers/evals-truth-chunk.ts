// One part of the eval truth cross-check (evals/truthcheck.ts): the generated truth of every case must agree with the real plangraph CLI on the workspace the case's own
// scaffold.sh builds. The check spawns the CLI dozens of times per case, which is slow on Windows, so the cases are split into parts by scaffold (cases that share a scaffold
// stay together, so no scaffold is built twice) and each part is its own test file: the files run in parallel and the shard balancer spreads them over the shards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSuite } from '../../evals/native.ts';
import { checkTruth } from '../../evals/truthcheck.ts';
import type { EvalCase } from '../../evals/schema.ts';

export const PARTS = 4;
const root = path.resolve(import.meta.dirname, '..', '..');
const casesDir = path.join(root, 'evals', 'cases');
const cases = fs.readdirSync(casesDir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(casesDir, f), 'utf8')) as EvalCase);
const fixtureText = (size: string, n: string): string => fs.readFileSync(path.join(root, 'evals', 'fixtures', size, n), 'utf8');

/** The scaffold of a case as truthcheck.ts keys it: cases whose scaffold.sh and overlay.json are byte-identical share one workspace. */
const scaffoldKey = (evalDir: string, c: EvalCase): string => {
  const file = (n: string): string => { try { return fs.readFileSync(path.join(evalDir, c.id, n), 'utf8'); } catch { return ''; } };
  return JSON.stringify([file('scaffold.sh'), file('overlay.json')]);
};

export function truthPart(k: number): void {
  test(`generated truth matches the real plangraph CLI on workspaces built by each case's own scaffold.sh (part ${k + 1} of ${PARTS})`, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-truth-'));
    try {
      const dest = fs.mkdtempSync(path.join(tmp, 'suite-'));
      const fx = Object.fromEntries(['S', 'M', 'L'].map((z) => [z, path.join(root, 'evals', 'fixtures', z)]));
      const plugin = writeSuite(path.join(dest, 'plugin'), { srcRoot: root, cases, fixtures: fx, runs: 1 }), evalDir = path.join(plugin, 'evals');
      const withTruth = cases.filter((c) => c.truth), keys = [...new Set(withTruth.map((c) => scaffoldKey(evalDir, c)))].sort();
      const part = (i: number): Set<string> => new Set(keys.filter((_, j) => j % PARTS === i));
      const mine = part(k), chunk = withTruth.filter((c) => mine.has(scaffoldKey(evalDir, c)));
      if (k === 0) { // the parts together are every case with a truth, once: nothing is dropped by the split
        const all = Array.from({ length: PARTS }, (_, i) => withTruth.filter((c) => part(i).has(scaffoldKey(evalDir, c))).length);
        assert.equal(all.reduce((a, b) => a + b, 0), withTruth.length);
        assert.ok(withTruth.length >= 40, `only ${withTruth.length} cases carry a truth`);
      }
      const r = checkTruth(chunk, { evalDir, tmp: dest });
      assert.deepEqual(r.mismatches, []);
      assert.equal(r.checked.length + r.unchecked.length, chunk.length);
      assert.equal(fs.readFileSync(path.join(plugin, 'evals', 'fixtures', 'M', 'tickets.jsonl'), 'utf8'), fixtureText('M', 'tickets.jsonl'), 'overlays never touch the shared fixture');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
}
