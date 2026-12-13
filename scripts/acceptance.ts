// node scripts/acceptance.ts PROJECT_DIR [--budget-ms N]: the real-data gate before a release. It copies PROJECT_DIR/.plangraph into a scratch directory (the project itself is never
// written), runs the release's commands on the copy and prints the exit code and the wall time of each. Exit 1 when a command that must succeed fails or one is slower than its budget.
// The corpus is a real project kept outside this repository (it holds client data, so it is never committed); run it on a release candidate before the final tag.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(ROOT, 'bin/plangraph');
const dir = process.argv[2];
const budgetAt = process.argv.indexOf('--budget-ms');
const BUDGET = budgetAt > 0 ? Number(process.argv[budgetAt + 1]) : 20_000;
if (!dir || !fs.existsSync(path.join(dir, '.plangraph')) || !Number.isFinite(BUDGET) || BUDGET <= 0) {
  console.error('usage: node scripts/acceptance.ts PROJECT_DIR [--budget-ms N] (PROJECT_DIR holds a .plangraph directory)');
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'acceptance-'));
const env = { ...process.env, PLANGRAPH_AUTO: 'off', CI: '' };
let bad = 0;
try {
  fs.cpSync(path.join(dir, '.plangraph'), path.join(tmp, '.plangraph'), { recursive: true });
  spawnSync('git', ['init', '-q', '.'], { cwd: tmp, env });
  // [command, must exit 0]: check may exit 1 on findings the corpus is known to hold, so it is timed and reported only
  const steps: [string[], boolean][] = [[['maintain', 'fmt'], true], [['maintain', 'build'], true], [['check'], false], [['status'], true], [['forecast'], false], [['maintain', 'card', '--refresh', '--fast'], true]];
  for (const [args, mustPass] of steps) {
    const t0 = Date.now(), r = spawnSync('node', [BIN, ...args], { cwd: tmp, env, encoding: 'utf8', timeout: 300_000 }), ms = Date.now() - t0;
    const slow = ms > BUDGET, failed = mustPass && r.status !== 0, tag = failed || slow ? 'FAIL' : 'ok  ';
    console.log(`${tag} ${args.join(' ').padEnd(34)} exit ${String(r.status).padEnd(4)} ${String(ms).padStart(6)} ms${slow ? ` (budget ${BUDGET} ms)` : ''}`);
    if (failed) console.log(`     ${`${r.stdout}${r.stderr}`.trim().split('\n').slice(0, 3).join('\n     ').slice(0, 400)}`);
    if (failed || slow) bad++;
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
