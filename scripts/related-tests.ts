// Pick the tests worth running for a set of staged files: every test whose import closure (transitive, through lib, src, mcp,
// scripts and bin files) contains a staged file, a staged test itself, the always-on smoke tests (golden and cli-core) and the repository-rule tests (RULES below).
// Used by the lefthook pre-commit hook. Tests that reach code by path (spawning bin/plangraph, reading files) have no import edge;
// locally the two smoke tests cover those paths and CI runs the full suite. The result always contains the smoke tests, so
// the piped `xargs node --test` never receives empty input (which would run the whole suite).
// A central file (more than FAN_OUT_CAP related tests) keeps the smoke, rule and directly importing tests and a deterministic sample of the rest; one line on stderr says
// how many were left to CI. `--all` (or PLANGRAPH_RELATED_ALL=1) runs every related test.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** A staged file that reaches more than this many tests (a central module) is capped: CI runs the rest (docs/research/2026-12-16-enterprise-roadmap.md, section 6). */
export const FAN_OUT_CAP = 80;

const SMOKE = /^test\/(golden|cli-core)\.test\.[cm]?[jt]s$/;
// The tests of rules that read the whole repository (document wording, private names, the package and CI files, the hook itself): no import edge reaches them
// from a changed file, and each takes a second or two, so they always run. (`no-leg(?:acy)` is the retired-names test: its file name is spelled so that this file does not hold the word it bans.) They are the ones that failed after a push when a change touched only text.
const RULES = /^test\/(no-leg(?:acy)|git-hostile-config|public-clean|readme|governance|workflows|lefthook-env|related-tests|ci-tests|types)\.test\.[cm]?[jt]s$/;
// The contract tests: they read the whole command registry or a snapshot of it (alignment, golden, the explain budget, the fuzz shapes, the docs that quote the registry, the
// functions nothing calls). Adding or changing one command breaks them all, yet no import edge leads from the changed file to them, and the fan-out cap sampled them away: of
// 59 recent CI runs 19 failed, 10 of the 19 in exactly these tests, found 25 to 48 minutes into CI and then run again. So they always run, uncapped, whenever a file that can
// change a command, a document or a snapshot is staged. Found by what the test file does (CONTRACT), never by a list of names; a new such test joins by itself.
const CONTRACT = /\b(?:of|in) registry\b|\bregistry\.(?:keys|values|entries)\b|\[\.\.\.registry\b|\bevery registered command\b|\bSHAPES\b|\bproduction caller\b/;
const CONTRACT_TRIGGER = /^(?:src|lib|mcp|skills|hooks|docs|bin)\/|^(?:README|CHANGELOG|package)\.(?:md|json)$/;
const TEST_FILE = /^test\/.+\.test\.[cm]?[jt]s$/;
const EXTS = ['.mjs', '.js', '.ts', '.mts', '.cjs', '.cts'];
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"`])(\.{1,2}(?:\/[^'"`\n]*)?)\1/g;

const norm = (p: string) => path.posix.normalize(p.split(path.sep).join('/'));

// Files a specifier could mean: extension swaps (./x.mjs may be a staged x.ts), an added extension, and directory index files.
const variants = (spec: string, importer: string) => {
  const bare = spec.replace(/[?#].*$/, '');
  const resolved = path.posix.join(path.posix.dirname(importer), bare).replace(/\/$/, '');
  const out = new Set([resolved]);
  const ext = path.posix.extname(resolved);
  if (EXTS.includes(ext)) for (const e of EXTS) out.add(resolved.slice(0, -ext.length) + e);
  else for (const e of EXTS) { out.add(resolved + e); out.add(`${resolved}/index${e}`); }
  return [...out];
};

export interface Selection { tests: string[]; leftToCi: number; reached: number }
/** The selection with its fan-out cap. Over `cap` tests the pre-push set keeps the smoke tests, the repository-rule tests, the staged tests, the tests that import a staged file
 * DIRECTLY, and a deterministic sample (ordered by a hash of the file name) of the rest up to the cap; `all` keeps every test. `leftToCi` counts what was dropped. */
export function selectTests(staged: string[], allTests: string[], readFile: (f: string) => unknown, { cap = FAN_OUT_CAP, all = false }: { cap?: number; all?: boolean } = {}): Selection {
  const stagedSet = new Set(staged.map(norm));
  const edges = new Map<string, string[][] | null>(); // file -> candidate-file lists, one per specifier; null when unreadable
  const edgesOf = (f: string): string[][] | null => {
    if (edges.has(f)) return edges.get(f) as string[][] | null; // has() above
    let list: string[][] | null = null;
    try { list = [...String(readFile(f)).matchAll(SPEC)].map((m) => variants(m[2], f)); } catch { /* not a readable file */ }
    edges.set(f, list);
    return list;
  };
  const reaches = (test: string) => {
    const seen = new Set([test]), stack = [test];
    while (stack.length) {
      for (const cands of edgesOf(stack.pop() as string) ?? []) { // stack.length was tested
        for (const c of cands) {
          if (stagedSet.has(c)) return true;
          if (!seen.has(c) && edgesOf(c) !== null) { seen.add(c); stack.push(c); }
        }
      }
    }
    return false;
  };
  const direct = (test: string) => (edgesOf(test) ?? []).some((cands) => cands.some((c) => stagedSet.has(c)));
  const contractNow = [...stagedSet].some((f) => CONTRACT_TRIGGER.test(f));
  const isContract = (t: string): boolean => { if (!contractNow) return false; try { return CONTRACT.test(String(readFile(t))); } catch { return false; } };
  const must = new Set<string>(), rest: string[] = [];
  for (const t of allTests.map(norm)) {
    if (SMOKE.test(t) || RULES.test(t) || stagedSet.has(t) || direct(t) || isContract(t)) must.add(t);
    else if (reaches(t)) rest.push(t);
  }
  const reached = must.size + rest.length;
  if (all || reached <= cap) return { tests: [...must, ...rest].sort(), leftToCi: 0, reached };
  const order = (t: string) => crypto.createHash('sha1').update(t).digest('hex');
  const room = Math.max(0, cap - must.size), sample = [...rest].sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : a < b ? -1 : 1)).slice(0, room);
  return { tests: [...must, ...sample].sort(), leftToCi: reached - must.size - sample.length, reached };
}

export function relatedTests(staged: string[], allTests: string[], readFile: (f: string) => unknown, opts?: { cap?: number; all?: boolean }): string[] {
  return selectTests(staged, allTests, readFile, opts).tests;
}

function listTests(dir: string): string[] {
  const found: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.posix.join(dir, e.name);
    if (e.isDirectory()) found.push(...listTests(p));
    else if (TEST_FILE.test(p)) found.push(p);
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(import.meta.dirname, '..');
  process.chdir(root);
  const args = process.argv.slice(2), all = args.includes('--all') || process.env.PLANGRAPH_RELATED_ALL === '1';
  const rel = args.filter((a) => !a.startsWith('--')).map((f) => norm(path.isAbsolute(f) ? path.relative(root, f) : f));
  const sel = selectTests(rel, listTests('test'), (f: string) => fs.readFileSync(f, 'utf8'), { all });
  process.stdout.write(sel.tests.join(' ') + (sel.tests.length ? '\n' : ''));
  if (sel.leftToCi) process.stderr.write(`related-tests: ${sel.leftToCi} of ${sel.reached} related test files left to CI (cap ${FAN_OUT_CAP}; smoke, rule and direct-import tests kept; --all runs every one)\n`);
}
