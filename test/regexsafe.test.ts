// lib/regexsafe.ts: the static backtracking check of user regexes. Refusals found in the final review, the patterns that must keep passing,
// an end-to-end run of a refused pattern, and a seeded fuzz: every generated pattern the check accepts runs fast on hostile input.
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { regexSafe } from '../lib/regexsafe.ts';
import { DEFAULT_CRITERIA } from '../lib/ingest/requirements.ts';
import { idPatternUsable } from '../lib/integrations/superpowers.ts';

const TEN = 'CA(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+(?:\\d)+';

test('patterns that backtrack polynomially or worse across adjacent repeats are refused', () => {
  for (const p of [TEN, '\\d+(?:x)?\\d+(?:x)?\\d+(?:x)?\\d+', '\\d{1,1000}\\d{1,1000}\\d{1,1000}', '\\d+(\\d+)x', '(?:a+)?a+', '(?:.)*(?:.)*x',
    'a?a?a?a?a?a?a?a?a?a?aaaaaaaaaa', '(?:a|a)(?:a|a)(?:a|a)x', '(?:\\.\\d+)?(?:\\.\\d+)?(?:\\.\\d+)?x', '(?:)*', '(?:^)+',
    '(a|a)*', '(a*)*', '(\\w+\\s?)+', '([a-z]+\\d*)+', '^(\\d+)+$', '[0-9]+\\d+', '.*.*', '(?:a?){30}a{30}',
    '(a+)+$', '(a|aa)+$', '(.*)*', '(\\d+)*x', '([a-z]+)+', '\\d+\\d+$', '.*x.*', '\\d+\\s*\\d+']) {
    assert.equal(regexSafe(p), false, p);
  }
  assert.equal(idPatternUsable(TEN), false);
});

test('the defaults, the documented example and common id patterns pass', () => {
  for (const [p, fl] of [[DEFAULT_CRITERIA.headingPattern, 'i'], [DEFAULT_CRITERIA.idPattern, ''],
    ['(?:\\d+\\.\\s*)?(?:acceptance criteria|criterios de aceptaci[oó]n)', 'i'],
    ['(?:\\d+\\.\\s*|§\\s*\\d+\\s+)?(?:acceptance criteria|criterios de aceptaci[oó]n)', 'i'],
    ['R-\\d{1,3}', ''], ['AC-?\\d+', ''], ['FR-[A-Z]+-\\d+', ''], ['REQ-\\d+(?:\\.\\d+)*', ''], ['US\\d+-AC\\d+', ''], ['R-\\d+', '']] as const) {
    assert.ok(regexSafe(p, fl), p);
  }
});

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
test('a configured id_pattern with ten adjacent repeated groups gives BAD_PATTERN and the run stays fast on the hostile row', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-regexsafe-')));
  try {
    const script = `import { parseRequirementsDoc } from ${JSON.stringify(pathToFileURL(path.join(LIB, 'ingest', 'requirements.ts')).href)};
import { expandCoverage } from ${JSON.stringify(pathToFileURL(path.join(LIB, 'integrations', 'superpowers.ts')).href)};
const p = ${JSON.stringify(TEN)};
const r = parseRequirementsDoc('# S\\n\\n## Acceptance criteria\\n\\n- CA' + '1'.repeat(40) + 'x: text\\n', 'docs/s.md', { idPattern: p });
expandCoverage('CA' + '1'.repeat(41) + 'x', p);
console.log(r.problems.map((x) => x.code).join(' '));`;
    const f = path.join(root, 'probe.ts'); fs.writeFileSync(f, script);
    const t0 = Date.now();
    const res = spawnSync(process.execPath, [f], { encoding: 'utf8', timeout: 1900, killSignal: 'SIGKILL' });
    assert.equal(res.signal, null, 'killed: the pattern ran');
    assert.ok(Date.now() - t0 < 1900);
    assert.match(res.stdout, /BAD_PATTERN/, res.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- fuzz ----
function gen(seed: number, n: number): string[] {
  let s = seed >>> 0;
  const rnd = (k: number): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % k; };
  const ATOMS = ['\\d', '[a-z]', '.', 'x', '1', 'a', '[x1]'];
  const QS = ['', '', '?', '*', '+', '{1,3}', '{0,5}', '{2}', '{1,1000}', '{0,1}'];
  const seq = (depth: number): string => {
    let out = '';
    const len = 1 + rnd(5);
    for (let i = 0; i < len; i++) {
      const r = rnd(10);
      if (depth < 2 && r < 3) out += `(?:${seq(depth + 1)}${rnd(4) === 0 ? `|${seq(depth + 1)}` : ''})${QS[rnd(QS.length)]}`;
      else out += `${ATOMS[rnd(ATOMS.length)]}${QS[rnd(QS.length)]}`;
    }
    return out;
  };
  const out: string[] = [];
  for (let i = 0; i < n; i++) { const p = seq(0); out.push(rnd(3) === 0 ? `${p}$` : `${p}!`); }
  // adjacent copies of a random piece: the shape that blows up
  for (let i = 0; i < n / 3; i++) { const piece = seq(1); out.push(`${piece}${piece}${piece}${piece}!`); }
  return out;
}

const WORKER = `const { parentPort, workerData } = require('node:worker_threads');
const inputs = ['1'.repeat(60) + '\\n', 'x'.repeat(60) + '\\n', 'a'.repeat(60) + '\\n', '1x'.repeat(30) + '\\n', '.1'.repeat(30) + '\\n'];
for (const p of workerData) {
  const re = new RegExp(p); let worst = 0;
  for (const s of inputs) { const t = performance.now(); re.test(s); worst = Math.max(worst, performance.now() - t); }
  parentPort.postMessage([p, worst]);
}
parentPort.postMessage(null);`;

test('fuzz: every generated pattern the check accepts runs on a hostile 60-character line in under 50 ms', async () => {
  const all = gen(20261129, 300), accepted = all.filter((p) => regexSafe(p));
  assert.ok(accepted.length > 50, `only ${accepted.length} accepted`);
  assert.ok(accepted.length < all.length, 'nothing refused');
  const slow: string[] = [];
  let pending = '';
  await new Promise<void>((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: accepted });
    const kill = setTimeout(() => { void w.terminate(); reject(new Error(`timed out; last finished: ${pending}`)); }, 1500);
    w.on('message', (m: [string, number] | null) => {
      if (m === null) { clearTimeout(kill); void w.terminate(); resolve(); return; }
      pending = m[0];
      if (m[1] > 50) slow.push(`${m[0]} ${m[1].toFixed(0)} ms`);
    });
    w.on('error', (e) => { clearTimeout(kill); reject(e); });
  });
  assert.deepEqual(slow, []);
});
