// Nothing that exists only because of an earlier version stays: plangraph has never been released and has no users. No retired-command table,
// no pre-1.0 directory refusal, no v1 row emulation, no old field names, no old environment variables, no legacy shims. History (CHANGELOG
// entries below [Unreleased], docs/research, the plans) is not scanned.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { relPosix } from '../lib/relpath.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
// the names are assembled so that this file does not hold them
const BANNED = ['retired' + 'Error', 'retired' + 'Command', 'retired' + 'Names', 'retired' + 'Home', 'RETIRED' + '_TABLES', 'PRE_1_0' + '_MESSAGE', 'pre-1' + '.0', 'ref' + 'cols', 'ref' + 'map', 'v2_' + 'owner', 'v2_' + 'sprint', 'brain_' + 'rules_version', 'BR' + 'AIN_', '.br' + 'ain/', 'retired' + ' names', 'leg' + 'acy', 'V1_' + 'TABLE', 'PREV_' + 'TABLES', "| 'pr" + "ev'", "| 'old" + "er'", "=== 'pr" + "ev'", "=== 'old" + "er'", 'h.old' + 'er', 'db.old' + 'er', 'd.old' + 'er'];
const SKIP_DIRS = new Set(['research', 'node_modules', '__pycache__', 'golden', 'coverage']);
const SKIP_PATHS = new Set(['docs/superpowers']); // the plans and specs are history
const SCAN = ['src', 'lib', 'bin', 'scripts', 'mcp', 'hooks', 'skills', 'test', 'docs', 'README.md'];
const SELF = path.join(ROOT, 'test/no-legacy.test.ts');
// the files whose job is to name the old names: the rename guard and the test that the old variables have no effect; the timings files name every test file, this one included
const EXEMPT = new Set(['test/no-old-names.test.ts', 'test/env-names.test.ts', 'scripts/test-timings.json', 'scripts/test-timings-windows.json']);

function* walk(p: string): Generator<string> {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) { for (const n of fs.readdirSync(p).toSorted()) if (!SKIP_DIRS.has(n) && !SKIP_PATHS.has(relPosix(ROOT, path.join(p, n)))) yield* walk(path.join(p, n)); return; }
  if (st.isFile() && p !== SELF && !EXEMPT.has(relPosix(ROOT, p)) && !relPosix(ROOT, p).startsWith('test/fixtures/release-')) yield p;
}

test('no file names an identifier that exists only for an earlier version', () => {
  const hits: string[] = [];
  for (const top of SCAN) {
    const p = path.join(ROOT, top);
    if (!fs.existsSync(p)) continue;
    for (const f of walk(p)) {
      const b = fs.readFileSync(f);
      if (b.includes(0)) continue;
      b.toString('utf8').split('\n').forEach((line, i) => { for (const w of BANNED) if (line.includes(w)) hits.push(`${relPosix(ROOT, f)}:${i + 1}: ${w}`); });
    }
  }
  assert.deepEqual(hits, []);
});

// The documents describe the tool as it is. plangraph has never been released, so no page may speak of a past release, an earlier version,
// an upgrade or a migration. Third-party versions (Claude Code, Node, uv, OR-Tools) are facts about the environment and are not matched.
const DOC_BANNED = [/\bsince v?[0-2]\.[0-9]/i, /\bfrom v?[0-9]+\.[0-9]+(\.[0-9]+)? on\b/i, /\b(release|tag) v[0-9]+\.[0-9]+\.[0-9]+\b/i, /\bupgrade from\b/i, /\bupgrading from\b/i, /\bmigrat(e|ion|ing) from\b/i, /\bmoving from [0-9]/i, /\bearlier (version|release)s?\b/i, /\bprevious (version|release)s?\b/i, /\bpast releases?\b/i, /\b(was|were) added in [0-9]/i, /\bat 1\.[0-9]/, /\bplangraph [01]\.[0-9]+\.[0-9]+\b/];
test('the documents name no past release, earlier version, upgrade or migration', () => {
  const files = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'KNOWN_ISSUES.md', ...fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md')).map((n) => `docs/${n}`)];
  const hits: string[] = [];
  for (const f of files) fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((line, i) => { for (const re of DOC_BANNED) if (re.test(line)) hits.push(`${f}:${i + 1}: ${re.source}`); });
  assert.deepEqual(hits, []);
});
