// node scripts/upgrade-check.ts [TAG ...]: the upgrade gate. For each released tag it builds a project with THAT release (init, one plan ingested and
// scheduled, fingerprints recorded, index built, committed), then opens the same directory with the code in this checkout: `check` may complain only with
// the one-line old-stamp message, `maintain fmt` must succeed, and after it `maintain build`, `check` and `status` must all exit 0. A release whose
// data this checkout cannot open fails the gate, so a format change that ships without a migration cannot reach a tag.
// Needs the tags in the local clone (CI fetches with fetch-depth 0). Default tags: TAGS below. Exit 0 when every tag passes, 1 otherwise.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
/** The code that must open the old data: this checkout, or UPGRADE_CURRENT=DIR (the self-test points it at an older release to prove the gate fails on it). */
const CURRENT = process.env.UPGRADE_CURRENT ?? ROOT;
const TAGS = ['v2.9.2', 'v2.10.4', 'v2.12.0'];
const PLAN = path.join(ROOT, 'test/fixtures/superpowers/coverage-plan.md');
const ENV = { ...process.env, PLANGRAPH_AUTO: 'off', CI: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

type Run = { status: number | null; out: string };

/** `FORMAT_VERSION` of lib/store.ts as text (a tag read with `git show`, or this checkout); 0 when it cannot be read, which only ever strengthens the check. */
const formatIn = (text: string): number => Number(/export const FORMAT_VERSION = (\d+)/.exec(text)?.[1] ?? 0);
const formatOf = (tag: string): number => formatIn(spawnSync('git', ['show', `${tag}:lib/store.ts`], { cwd: ROOT, encoding: 'utf8' }).stdout ?? '');
const formatOfCheckout = (): number => formatIn(fs.readFileSync(path.join(CURRENT, 'lib/store.ts'), 'utf8'));
const run = (cmd: string, args: string[], cwd: string): Run => {
  const r = spawnSync(cmd, args, { cwd, env: ENV, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

/** The failures of one tag, empty when the tag passes. */
function gate(tag: string, tmp: string): string[] {
  const old = path.join(tmp, `old-${tag}`), proj = path.join(tmp, `proj-${tag}`), fail: string[] = [];
  fs.mkdirSync(old, { recursive: true }); fs.mkdirSync(path.join(proj, 'docs/superpowers/plans'), { recursive: true });
  const ar = spawnSync('sh', ['-c', `git archive ${tag} | tar -x -C ${JSON.stringify(old)}`], { cwd: ROOT, encoding: 'utf8' });
  if (ar.status !== 0) return [`cannot read tag ${tag} (fetch the tags: git fetch --tags): ${ar.stderr.trim()}`];
  fs.copyFileSync(PLAN, path.join(proj, 'docs/superpowers/plans/coverage-plan.md')); fs.writeFileSync(path.join(proj, 'README.md'), 'upgrade gate\n');
  const git = (...a: string[]): Run => run('git', ['-c', 'user.email=gate@example.com', '-c', 'user.name=gate', ...a], proj);
  const oldCli = (...a: string[]): Run => run('node', [path.join(old, 'bin/plangraph'), ...a], proj);
  git('init', '-q', '.'); git('add', '-A'); git('commit', '-qm', 'init');
  for (const a of [['setup', 'init'], ['ingest', 'plan', 'docs/superpowers/plans/coverage-plan.md', '--owner', 'ana', '--sprint', '1'], ['record', 'fingerprints'], ['maintain', 'build']]) {
    const r = oldCli(...a);
    if (r.status !== 0) return [`${tag}: building the project with ${tag} failed at "${a.join(' ')}" (exit ${r.status}): ${r.out.slice(0, 300)}`];
  }
  git('add', '-A'); git('commit', '-qm', 'graph');
  const cur = (...a: string[]): Run => run('node', [path.join(CURRENT, 'bin/plangraph'), ...a], proj);
  const first = cur('check');
  const wall = first.out.split('\n').filter((l) => /^error: /.test(l) && !/node\(s\) written by an older plangraph keep audit stamps/.test(l));
  if (first.status !== 0 && wall.length && !/^error: the index was built by a different plangraph/m.test(wall.join('\n'))) fail.push(`${tag}: check before fmt printed more than the old-stamp line: ${wall.slice(0, 3).join(' | ').slice(0, 300)}`);
  for (const a of [['maintain', 'fmt'], ['maintain', 'build'], ['check'], ['status']]) {
    const r = cur(...a);
    if (r.status !== 0) { fail.push(`${tag}: after the upgrade "${a.join(' ')}" exited ${r.status}: ${r.out.slice(0, 300)}`); break; }
  }
  // the other direction: once fmt has raised the format, a release that wrote an older format must refuse the data (a clear message), not read it wrongly.
  // A release that writes the same format as this checkout (the newest tag is always one until the next version is cut) reads it, and rightly so.
  const back = oldCli('status');
  if (formatOf(tag) < formatOfCheckout() && (back.status === 0 || !/newer than this tool supports/.test(back.out))) fail.push(`${tag}: after the upgrade the old release must refuse the data ("newer than this tool supports"), and it exited ${back.status}: ${back.out.slice(0, 200)}`);
  return fail;
}

/** The newest release tag of the clone, so the gate covers every release without anyone editing TAGS. */
function newestTag(): string[] {
  const r = spawnSync('git', ['tag', '--list', 'v[0-9]*.[0-9]*.[0-9]*'], { cwd: ROOT, encoding: 'utf8' });
  const all = (r.stdout ?? '').split('\n').filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  const key = (t: string): number[] => t.slice(1).split('.').map(Number);
  all.sort((a, b) => { const x = key(a), y = key(b); return (x[0] as number) - (y[0] as number) || (x[1] as number) - (y[1] as number) || (x[2] as number) - (y[2] as number); });
  return all.slice(-1);
}
const tags = process.argv.length > 2 ? process.argv.slice(2) : [...new Set([...TAGS, ...newestTag()])];
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'upgrade-gate-'));
let bad = 0;
try {
  for (const t of tags) {
    const f = gate(t, tmp);
    console.log(f.length ? `FAIL ${t}\n  ${f.join('\n  ')}` : `ok   ${t}`);
    bad += f.length;
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
