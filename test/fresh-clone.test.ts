// A fresh clone says what it lacks: ref-less stored requirements (an older committed graph) explain `covered 0 of N` in `ingest trace`, a missing
// derived cache is named by `maintain build`, and `setup takeover` prints one progress line per step.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const TRACE_HINT = /the stored requirements have no criteria refs \(an older graph\): run plangraph ingest requirements docs\/specs\/\*\.md, or plangraph setup takeover/;
const BUILD_LINE = /cache missing: committed graph only; run plangraph setup takeover/;

const ok = async (root: string, argv: string[]): Promise<string> => { const r = await run(root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return r.out.join('\n'); };
/** Every requirement node file, rewritten without its `ref` line: the committed graph of an older version. */
function stripRefs(root: string): number {
  let n = 0;
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else { const s = fs.readFileSync(p, 'utf8'); const t = s.split('\n').filter((l) => !l.startsWith('ref ')).join('\n'); if (t !== s) { fs.writeFileSync(p, t); n++; } }
  } };
  walk(path.join(root, '.plangraph', 'nodes', 'requirement')); return n;
}

test('trace over requirements without refs prints the hint, exit 0', async () => {
  const p = styleProject('b');
  await ok(p.root, ['setup', 'init']); await ok(p.root, ['ingest', 'requirements', ...p.specs]);
  assert.equal(stripRefs(p.root), 3);
  const r = await run(p.root, ['ingest', 'trace', '--dry-run']);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.match(r.out.join('\n'), TRACE_HINT);
});

test('trace over requirements with refs prints no hint', async () => {
  const p = styleProject('b');
  await ok(p.root, ['setup', 'init']); await ok(p.root, ['ingest', 'requirements', ...p.specs]);
  assert.doesNotMatch(await ok(p.root, ['ingest', 'trace', '--dry-run']), /no criteria refs/);
});

test('maintain build with no cache names it; with a cache it does not', async () => {
  const p = styleProject('b');
  await ok(p.root, ['setup', 'init']);
  const cache = path.join(p.root, '.plangraph', 'cache');
  fs.rmSync(cache, { recursive: true, force: true });
  assert.match(await ok(p.root, ['maintain', 'build']), BUILD_LINE);
  fs.mkdirSync(cache, { recursive: true });
  assert.doesNotMatch(await ok(p.root, ['maintain', 'build']), /cache missing/);
});

test('setup takeover prints one progress line per step on stderr, so the stdout report keeps its lines', async () => {
  const p = styleProject('b');
  await ok(p.root, ['setup', 'init']);
  const r = await run(p.root, ['setup', 'takeover', '--no-fetch']);
  assert.ok(r.code === 0, [...r.out, ...r.err].join('\n'));
  const steps = r.err.flatMap((l) => l.split('\n')).filter((l) => /^step \d+ of 18: /.test(l));
  assert.deepEqual(steps.map((l) => l.replace(/^step (\d+) of 18: .*/, '$1')), Array.from({ length: 17 }, (_, i) => String(i + 1)), r.out.join('\n'));
  assert.equal(steps[0], 'step 1 of 18: detect');
  assert.ok(!r.out.flatMap((l) => l.split('\n')).some((l) => /^step \d+ of 18: /.test(l)), 'progress is not part of the stdout report');
});
