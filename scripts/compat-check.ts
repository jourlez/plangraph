// The compatibility check against the previous release (docs/STABILITY.md: a minor release only adds, and a 2.x reader keeps what a later 2.x
// writes). The previous release is the highest tag vX.Y.Z below package.json's version (pre-release tags such as v2.4.0-rc.1 are ignored),
// extracted with `git archive` (scripts/freeze-release.ts) into a temporary folder. On each fixture project (test/fixtures/trace-project and
// test/fixtures/compat-style) it runs both directions:
//   1. the NEW code writes the store (setup init, ingest requirements, ingest plan, ingest rules, maintain build, ingest trace, record
//      fingerprints), then the OLD code runs check, check --stale, maintain build, flow status, docs build, status, an idempotent re-ingest of
//      the same documents and ingest trace --dry-run;
//   2. the OLD code writes, the NEW code runs the same list.
// Every command must exit 0 and print no BAD_SCHEMA, and the store files (everything under .plangraph but the derived cache/ and the index)
// must be byte-identical before and after the reader's commands. Usage: node scripts/compat-check.ts [--tag vX.Y.Z] [--keep]
// Exit 0 ok (or skipped: no git, a shallow clone, no previous tag), 1 a difference, 2 usage or setup failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { freeze } from './freeze-release.ts';

const ROOT = path.join(import.meta.dirname, '..');
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;
const parse = (v: string): [number, number, number] | null => { const m = RELEASE.exec(v); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const below = (a: readonly number[], b: readonly number[]): boolean => { for (let i = 0; i < 3; i++) { if ((a[i] as number) !== (b[i] as number)) return (a[i] as number) < (b[i] as number); } return false; };

/** The highest release tag (vX.Y.Z, no pre-release suffix) strictly below `version` (X.Y.Z), or null when there is none. */
export function previousTag(tags: readonly string[], version: string): string | null {
  const cur = parse(`v${version}`);
  if (!cur) return null;
  let best: string | null = null, bestV: [number, number, number] | null = null;
  for (const t of tags) { const v = parse(t.trim()); if (v && below(v, cur) && (!bestV || below(bestV, v))) { best = t.trim(); bestV = v; } }
  return best;
}

/** Known, documented differences that would make a check fail against an older release; the fixtures avoid them. Each entry applies only
 *  when the previous release is below `before`. Keep this list tiny: anything else is a compatibility break to fix or to announce. */
const ALLOWED: ReadonlyArray<{ before: string; file: RegExp; why: string }> = [
  // 2.2.0 to 2.3.3 read plain label lines (`Covers: CA1`) without config; 2.3.4 does not (CHANGELOG 2.3.4, "Breaking changes"): a trace by
  // either tool changes the coverage links the other wrote. The fixtures use only `**Spec coverage:**` and the bold labels.
  { before: '2.3.4', file: /^nodes\/link\//, why: 'plain coverage labels without config (2.3.4 narrowed the default)' },
];

const PROJECTS = ['trace-project', 'compat-style'] as const;
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'compat', GIT_AUTHOR_EMAIL: 'compat@example.invalid', GIT_COMMITTER_NAME: 'compat', GIT_COMMITTER_EMAIL: 'compat@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

interface Step { argv: string[]; out: string }
/** The documents of a fixture: its specs, its plans and its rules file, sorted. */
function documents(dir: string): { specs: string[]; plans: string[]; rules: string[] } {
  const ls = (d: string): string[] => { try { return fs.readdirSync(path.join(dir, d)).filter((n) => n.endsWith('.md')).sort().map((n) => `${d}/${n}`); } catch { return []; } };
  return { specs: ls('docs/specs'), plans: ls('docs/superpowers/plans'), rules: fs.existsSync(path.join(dir, 'AGENTS.md')) ? ['AGENTS.md'] : [] };
}
const writes = (d: ReturnType<typeof documents>): string[][] => [
  ['setup', 'init'], ['ingest', 'requirements', ...d.specs], ...d.plans.map((p) => ['ingest', 'plan', p, '--ledger', 'none']),
  ...(d.rules.length ? [['ingest', 'rules', ...d.rules]] : []), ['maintain', 'build'], ['ingest', 'trace'], ['record', 'fingerprints'], ['maintain', 'build'],
];
const reads = (d: ReturnType<typeof documents>): string[][] => [
  ['check'], ['check', '--stale', '--list'], ['maintain', 'build'], ['flow', 'status'], ['docs', 'build'], ['status'],
  ['ingest', 'requirements', ...d.specs], ...d.plans.map((p) => ['ingest', 'plan', p, '--ledger', 'none']), ['maintain', 'build'],
  ['ingest', 'trace', '--dry-run'], ['check'],
];

/** Every file of the store but the derived ones (cache/, the SQLite index and its journals): path -> bytes. */
function storeFiles(root: string): Map<string, Buffer> {
  const dir = path.join(root, '.plangraph'), out = new Map<string, Buffer>();
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const rel = path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/');
    if (rel.startsWith('cache/') || /\.sqlite(-wal|-shm|-journal)?$/.test(rel)) continue;
    out.set(rel, fs.readFileSync(path.join(dir, rel)));
  }
  return out;
}
function diffStores(a: Map<string, Buffer>, b: Map<string, Buffer>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].sort().filter((k) => { const x = a.get(k), y = b.get(k); return !x || !y || !x.equals(y); });
}

function cli(code: string, cwd: string, home: string, argv: string[]): { code: number | null; text: string } {
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_PLUGIN_DATA: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'), LC_ALL: 'C', TZ: 'UTC', SOURCE_DATE_EPOCH: '1795305600', ...GIT_ENV };
  const r = spawnSync(process.execPath, [path.join(code, 'src', 'entry.js'), ...argv], { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 1 << 26 });
  return { code: r.status, text: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}` };
}

/** One direction on one fixture: `writer` builds the store, `reader` runs the read list. Returns the problems found (empty: ok). */
function direction(fixture: string, writer: string, reader: string, work: string, allowed: readonly RegExp[]): { problems: string[]; steps: number } {
  const root = fs.mkdtempSync(path.join(work, 'project-')), home = fs.mkdtempSync(path.join(work, 'home-'));
  fs.cpSync(fixture, root, { recursive: true });
  const git = (...a: string[]): void => { const r = spawnSync('git', a, { cwd: root, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${r.stderr}`); };
  git('init', '-q'); git('checkout', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'fixture');
  const d = documents(root), problems: string[] = [];
  let steps = 0;
  const go = (code: string, argv: string[], who: string): Step | null => {
    steps++;
    const r = cli(code, root, home, argv), line = `${who} ${argv.join(' ')}`;
    if (r.code !== 0) { problems.push(`${line}: exit ${r.code}\n${r.text.split('\n').slice(0, 8).join('\n')}`); return null; }
    if (/\bBAD_SCHEMA\b/.test(r.text)) problems.push(`${line}: printed BAD_SCHEMA\n${r.text.split('\n').filter((l) => l.includes('BAD_SCHEMA')).slice(0, 5).join('\n')}`);
    return { argv, out: r.text };
  };
  for (const argv of writes(d)) if (!go(writer, argv, 'writer')) return { problems, steps };
  const before = storeFiles(root);
  for (const argv of reads(d)) go(reader, argv, 'reader');
  const changed = diffStores(before, storeFiles(root)).filter((f) => !allowed.some((re) => re.test(f)));
  if (changed.length) problems.push(`reader changed store files: ${changed.slice(0, 10).join(', ')}${changed.length > 10 ? `, ... ${changed.length - 10} more` : ''}`);
  return { problems, steps };
}

/** Runs the whole check: the summary lines and the problems. `tag` overrides the previous-release choice. */
function check(tag: string | undefined, keep: boolean): number {
  const say = (l: string): void => { process.stdout.write(`${l}\n`); };
  const git = (...a: string[]) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  if (git('rev-parse', '--is-inside-work-tree').status !== 0) { say('compat: skipped (not a git checkout: no release tags to compare with)'); return 0; }
  if (git('rev-parse', '--is-shallow-repository').stdout.trim() === 'true') { say('compat: skipped (shallow clone: fetch the history and tags, for example actions/checkout with fetch-depth: 0)'); return 0; }
  const version = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  const prev = tag ?? previousTag(git('tag', '--list', 'v*').stdout.split('\n').filter(Boolean), version);
  if (!prev) { say(`compat: skipped (no release tag below ${version})`); return 0; }
  const pv = parse(prev);
  if (!pv) { process.stderr.write(`compat: --tag must be vX.Y.Z, got ${prev.slice(0, 40)}\n`); return 2; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-compat-')), old = path.join(work, 'prev');
  try {
    try { freeze(ROOT, prev, old); } catch (e) { process.stderr.write(`compat: cannot extract ${prev}: ${(e as Error).message}\n`); return 2; }
    const allowed = ALLOWED.filter((a) => below(pv, parse(`v${a.before}`) as [number, number, number])).map((a) => a.file);
    let failed = 0, steps = 0;
    for (const p of PROJECTS) {
      const fixture = path.join(ROOT, 'test', 'fixtures', p);
      for (const [name, writer, reader] of [[`${version} writes, ${prev} reads`, ROOT, old], [`${prev} writes, ${version} reads`, old, ROOT]] as const) {
        const r = direction(fixture, writer, reader, work, allowed);
        steps += r.steps;
        if (r.problems.length) { failed++; say(`${p}: ${name}: FAILED`); for (const x of r.problems) say(`  ${x.split('\n').join('\n  ')}`); }
        else say(`${p}: ${name}: ok (${r.steps} commands)`);
      }
    }
    say(`compat with ${prev}: ${failed ? `${failed} direction(s) failed` : 'ok'} (${steps} commands, ${PROJECTS.length} projects, both directions)`);
    return failed ? 1 : 0;
  } finally { if (keep) say(`kept ${work}`); else fs.rmSync(work, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  let tag: string | undefined, keep = false, bad = false;
  for (let i = 0; i < a.length; i++) { if (a[i] === '--tag' && a[i + 1]) tag = a[++i]; else if (a[i] === '--keep') keep = true; else bad = true; }
  if (bad) { process.stderr.write('usage: node scripts/compat-check.ts [--tag vX.Y.Z] [--keep]\n'); process.exit(2); }
  process.exit(check(tag, keep));
}
