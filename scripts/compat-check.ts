// The compatibility check against the previous release (docs/STABILITY.md: a minor release only adds, and a 2.x reader keeps what a later 2.x
// writes). The previous release is the highest tag vX.Y.Z below package.json's version (pre-release tags such as v2.4.0-rc.1 are ignored),
// extracted with `git archive` (scripts/freeze-release.ts) into a temporary folder. On each fixture project (test/fixtures/trace-project and
// test/fixtures/compat-style) it runs both directions:
//   1. the NEW code writes the store (setup init, ingest requirements, ingest plan, ingest rules, maintain build, ingest trace, record
//      fingerprints), then the OLD code runs check, check --stale, maintain build, flow status, docs build, status, an idempotent re-ingest of
//      the same documents and ingest trace --dry-run;
//   2. the OLD code writes, the NEW code runs the same list.
// Every command must exit 0 and print no BAD_SCHEMA; the reader's read-only commands must leave the store files (everything under .plangraph but
// the derived cache/ and the index) byte-identical, and after each of its writing commands (record fingerprints with and without a key, a
// re-ingest of the same documents, a real ingest trace, record verdict) every field the store held must still be there with its value.
// Usage: node scripts/compat-check.ts [--tag vX.Y.Z | --prev-dir DIR] [--keep]
// Exit 0 ok (or skipped: no git, a shallow clone, no previous tag), 1 a difference, 2 usage or setup failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { freeze } from './freeze-release.ts';
import { openStore, KINDS } from '../lib/planstore.ts';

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
// An entry is { before: 'X.Y.Z', file?: /^path-in-.plangraph/ (byte check), row?: /^kind id/ (field check), why: the changelog entry }. Against
// the previous release (2.3.4) nothing is allowed; the entry below matters only for an older --tag.
const ALLOWED: ReadonlyArray<{ before: string; file?: RegExp; row?: RegExp; why: string }> = [
  // a 2.1.x `ingest trace` removes the coverage links that only the 2.2+ bold default labels give (`**Covers:**` without config), and the next
  // 2.2+ trace puts them back: docs/STABILITY.md, "Mixed tool versions on one store"
  { before: '2.2.0', row: /^link link:ticket:/, why: 'bold default labels read from 2.2.0' },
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
/** The reader's read-only commands: the store must stay byte-identical. */
const reads = (): string[][] => [['check'], ['check', '--stale', '--list'], ['maintain', 'build'], ['flow', 'status'], ['docs', 'build'], ['status'], ['ingest', 'trace', '--dry-run']];
/** The reader's writing commands: every field the writer stored must still be there with its value (field level; a reader may add fields).
 *  `key` is a ticket of the store and `crit` a criterion of it; `record verdict` runs only where the reader has it. */
const rewrites = (d: ReturnType<typeof documents>, key: string, crit: string | undefined, verdict: boolean): string[][] => [
  ['record', 'fingerprints'], ['record', 'fingerprints', key], ['ingest', 'requirements', ...d.specs], ...d.plans.map((p) => ['ingest', 'plan', p, '--ledger', 'none']),
  ['maintain', 'build'], ['ingest', 'trace'], ...(verdict && crit ? [['record', 'verdict', crit, 'missing', '--by', 'compat-reviewer']] : []), ['maintain', 'build'], ['check'],
];
/** Fields a reader rewrites by design when it re-stamps a ticket (`record fingerprints KEY` stamps the commit it ran at). Keep this tiny. */
const REWRITTEN: Readonly<Record<string, readonly string[]>> = { ref: ['audited_at'] };

type Rows = Map<string, Map<string, Record<string, unknown>>>;
const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]])) : v));
const rowId = (r: Record<string, unknown>): string => typeof r.id === 'string' ? `id:${r.id}` : typeof r.key === 'string' && !('kind' in r && 'text' in r) ? `key:${r.key}` : typeof r.from === 'string' ? `link:${String(r.from_type)}:${r.from}:${String(r.rel)}:${String(r.to)}` : canon(r);
/** Every row of every kind, by kind and identity, read with this release's store reader. */
function storeRows(root: string): Rows {
  const st = openStore({ dir: path.join(root, '.plangraph'), root }), out: Rows = new Map();
  for (const k of KINDS) { let rows: Record<string, unknown>[] = []; try { rows = st.readKind(k, { defaults: false }) as Record<string, unknown>[]; } catch { continue; } out.set(k, new Map(rows.map((r) => [rowId(r), r]))); }
  return out;
}
/** The fields of `before` that `after` lost or changed, except REWRITTEN; at most 10 lines. */
function lostFields(before: Rows, after: Rows): string[] {
  const out: string[] = [];
  for (const [kind, rows] of before) for (const [id, r] of rows) {
    const now = after.get(kind)?.get(id);
    if (!now) { out.push(`${kind} ${id.slice(0, 80)}: row gone`); continue; }
    for (const f of Object.keys(r)) if (!(REWRITTEN[kind] ?? []).includes(f) && canon(r[f]) !== canon(now[f])) out.push(`${kind} ${id.slice(0, 80)}: field ${f} ${f in now ? 'changed' : 'dropped'}`);
  }
  return out.slice(0, 10);
}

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
function direction(fixture: string, writer: string, reader: string, work: string, allowed: readonly RegExp[], allowedRows: readonly RegExp[]): { problems: string[]; steps: number } {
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
  for (const argv of reads()) go(reader, argv, 'reader');
  const changed = diffStores(before, storeFiles(root)).filter((f) => !allowed.some((re) => re.test(f)));
  if (changed.length) problems.push(`reader changed store files: ${changed.slice(0, 10).join(', ')}${changed.length > 10 ? `, ... ${changed.length - 10} more` : ''}`);
  // the reader's writing commands: field level, after each one
  const rows = storeRows(root), key = [...(rows.get('ref')?.values() ?? [])].map((r) => String(r.key)).sort()[0] ?? '', crit = [...(rows.get('requirement')?.values() ?? [])].filter((r) => typeof r.ref === 'string' && r.scope !== 'cross-cutting').map((r) => String(r.id)).sort()[0];
  const verdict = cli(reader, root, home, ['explain', 'record', 'verdict']).code === 0;
  for (const argv of rewrites(d, key, crit, verdict)) {
    const was = storeRows(root);
    if (!go(reader, argv, 'reader')) continue;
    const lost = lostFields(was, storeRows(root)).filter((l) => !allowedRows.some((re) => re.test(l)));
    if (lost.length) problems.push(`reader ${argv.join(' ')} lost what the store held:\n${lost.join('\n')}`);
  }
  return { problems, steps };
}

/** Runs the whole check: the summary lines and the problems. `tag` overrides the previous-release choice; `prevDir` uses an already extracted
 *  release (a test seam: a patched copy must make the check fail). Under CI (GITHUB_ACTIONS=true) a missing git checkout, a shallow clone, a
 *  pre-release version or no previous tag fails, because a green skip would hide a broken gate; locally they skip with exit 0. */
function check(tag: string | undefined, keep: boolean, prevDir?: string): number {
  const say = (l: string): void => { process.stdout.write(`${l}\n`); };
  const ci = process.env.GITHUB_ACTIONS === 'true';
  const skip = (why: string): number => { if (ci) { process.stderr.write(`compat: FAILED under CI: ${why}\n`); return 1; } say(`compat: skipped (${why})`); return 0; };
  const git = (...a: string[]) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  const version = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  let prev: string | null = tag ?? null;
  if (prevDir === undefined) {
    if (git('rev-parse', '--is-inside-work-tree').status !== 0) return skip('not a git checkout: no release tags to compare with');
    if (git('rev-parse', '--is-shallow-repository').stdout.trim() === 'true') return skip('shallow clone: fetch the history and tags, for example actions/checkout with fetch-depth: 0');
    if (!parse(`v${version}`)) return skip(`package.json version ${version.slice(0, 40)} is not X.Y.Z (a pre-release has no previous release to compare with)`);
    prev ??= previousTag(git('tag', '--list', 'v*').stdout.split('\n').filter(Boolean), version);
    if (!prev) return skip(`no release tag below ${version}`);
  }
  if (prevDir !== undefined) { // the extracted release's own version decides the allow-list: never guessed
    try { prev = `v${(JSON.parse(fs.readFileSync(path.join(prevDir, 'package.json'), 'utf8')) as { version: string }).version}`; } catch (e) { process.stderr.write(`compat: cannot read the version of ${prevDir} (package.json: ${(e as Error).message.slice(0, 120)})\n`); return 2; }
  }
  prev ??= 'v0.0.0';
  const pv = parse(prev);
  if (!pv) { process.stderr.write(`compat: --tag must be vX.Y.Z, got ${prev.slice(0, 40)}\n`); return 2; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-compat-')), old = prevDir ?? path.join(work, 'prev');
  try {
    if (prevDir === undefined) { try { freeze(ROOT, prev, old); } catch (e) { process.stderr.write(`compat: cannot extract ${prev}: ${(e as Error).message}\n`); return 2; } }
    const apply = ALLOWED.filter((a) => below(pv, parse(`v${a.before}`) as [number, number, number]));
    const allowed = apply.flatMap((a) => (a.file ? [a.file] : [])), allowedRows = apply.flatMap((a) => (a.row ? [a.row] : []));
    let failed = 0, steps = 0;
    for (const p of PROJECTS) {
      const fixture = path.join(ROOT, 'test', 'fixtures', p);
      for (const [name, writer, reader] of [[`${version} writes, ${prev} reads`, ROOT, old], [`${prev} writes, ${version} reads`, old, ROOT]] as const) {
        const r = direction(fixture, writer, reader, work, allowed, allowedRows);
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
  let tag: string | undefined, prevDir: string | undefined, keep = false, bad = false;
  for (let i = 0; i < a.length; i++) { if (a[i] === '--tag' && a[i + 1]) tag = a[++i]; else if (a[i] === '--prev-dir' && a[i + 1]) prevDir = path.resolve(a[++i] as string); else if (a[i] === '--keep') keep = true; else bad = true; }
  if (bad) { process.stderr.write('usage: node scripts/compat-check.ts [--tag vX.Y.Z | --prev-dir DIR] [--keep]\n'); process.exit(2); }
  process.exit(check(tag, keep, prevDir));
}
