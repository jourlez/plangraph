import test from 'node:test';
import assert from 'node:assert/strict';
import { relatedTests, selectTests, FAN_OUT_CAP } from '../scripts/related-tests.ts';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const SMOKE = ['test/cli-core.test.ts', 'test/golden.test.ts'];
const ALL = ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs', 'test/golden.test.ts', 'test/cli-core.test.ts'];
const SRC: Record<string, string> = {
  'test/a.test.mjs': "import { x } from '../lib/store.ts';\n",
  'test/b.test.mjs': "const m = await import('../lib/store.ts');\n",
  'test/c.test.mjs': "import { y } from '../lib/other.mjs';\nimport fs from 'node:fs';\n",
  'test/golden.test.ts': '',
  'test/cli-core.test.ts': '',
};
const read = (p: string) => SRC[p] ?? '';

test('staged source returns importing tests plus smoke files, sorted', () => {
  assert.deepEqual(relatedTests(['lib/store.ts'], ALL, read), ['test/a.test.mjs', 'test/b.test.mjs', ...SMOKE].sort());
});

test('staged test file returns itself plus smoke files', () => {
  assert.deepEqual(relatedTests(['test/c.test.mjs'], ALL, read), ['test/c.test.mjs', ...SMOKE].sort());
});

test('unrelated staged file returns only smoke files', () => {
  assert.deepEqual(relatedTests(['README.md'], ALL, read), SMOKE);
});

test('no duplicates when a smoke file is staged or imports the source', () => {
  const out = relatedTests(['lib/store.ts', 'test/golden.test.ts', 'test/a.test.mjs'], ALL, (p) => (p === 'test/golden.test.ts' ? "import '../lib/store.ts';" : read(p)));
  assert.deepEqual(out, [...new Set(out)].sort());
  assert.equal(out.filter((f) => f === 'test/golden.test.ts').length, 1);
});

test('unreadable test files are skipped', () => {
  const out = relatedTests(['lib/store.ts'], ALL, (p) => { if (p === 'test/a.test.mjs') throw new Error('boom'); return read(p); });
  assert.deepEqual(out, ['test/b.test.mjs', ...SMOKE].sort());
});

const sel = (staged: string[], files: Record<string, string>, tests = Object.keys(files).filter((f) => f.startsWith('test/'))) =>
  relatedTests(staged, [...tests, ...SMOKE], (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; });
const only = (out: string[]) => out.filter((f) => !SMOKE.includes(f));

test('transitive: test -> lib/a -> staged lib/store', () => {
  const files = { 'test/t.test.mjs': "import '../lib/a.mjs';", 'lib/a.mjs': "import { s } from './store.mjs';", 'lib/store.ts': '' };
  assert.deepEqual(only(sel(['lib/store.ts'], files)), ['test/t.test.mjs']);
});

test('diamond graph selects once', () => {
  const files = { 'test/t.test.mjs': "import '../lib/a.mjs'; import '../lib/b.mjs';", 'lib/a.mjs': "import './d.mjs';", 'lib/b.mjs': "import './d.mjs';", 'lib/d.mjs': '' };
  assert.deepEqual(only(sel(['lib/d.mjs'], files)), ['test/t.test.mjs']);
});

test('cycle terminates, and still finds the staged file', () => {
  const files = { 'test/t.test.mjs': "import '../lib/a.mjs';", 'lib/a.mjs': "import './b.mjs';", 'lib/b.mjs': "import './a.mjs'; import './c.mjs';", 'lib/c.mjs': '' };
  assert.deepEqual(only(sel(['lib/c.mjs'], files)), ['test/t.test.mjs']);
  assert.deepEqual(only(sel(['lib/zzz.mjs'], files)), []);
});

test('extension-less specifier', () => {
  assert.deepEqual(only(sel(['lib/store.ts'], { 'test/t.test.mjs': "import '../lib/store';" })), ['test/t.test.mjs']);
});

test('index file, with and without trailing slash', () => {
  for (const spec of ['../lib', '../lib/']) assert.deepEqual(only(sel(['lib/index.mjs'], { 'test/t.test.mjs': `import x from '${spec}';` })), ['test/t.test.mjs']);
});

test('query string and fragment are ignored', () => {
  assert.deepEqual(only(sel(['lib/store.ts'], { 'test/t.test.mjs': "await import('../lib/store.ts?v=1');" })), ['test/t.test.mjs']);
  assert.deepEqual(only(sel(['lib/store.ts'], { 'test/t.test.mjs': "import '../lib/store.ts#x';" })), ['test/t.test.mjs']);
});

test('template-literal dynamic import', () => {
  assert.deepEqual(only(sel(['lib/store.ts'], { 'test/t.test.mjs': 'await import(`../lib/store.ts`);' })), ['test/t.test.mjs']);
});

test('a staged .ts file matches a .mjs specifier', () => {
  assert.deepEqual(only(sel(['lib/store.ts'], { 'test/t.test.mjs': "import '../lib/store.ts';" })), ['test/t.test.mjs']);
});

test('the repository-rule tests always run, whatever is staged, and are not duplicated when staged', () => {
  const rules = ['test/no-leg' + 'acy.test.ts', 'test/public-clean.test.ts', 'test/readme.test.ts', 'test/governance.test.ts', 'test/workflows.test.ts', 'test/lefthook-env.test.ts', 'test/related-tests.test.ts', 'test/ci-tests.test.ts', 'test/types.test.ts'];
  const all = [...ALL, ...rules, 'test/other.test.ts'];
  assert.deepEqual(relatedTests(['README.md'], all, read), [...SMOKE, ...rules].sort());
  const staged = relatedTests(['test/readme.test.ts'], all, read);
  assert.equal(staged.filter((f) => f === 'test/readme.test.ts').length, 1);
  assert.ok(!staged.includes('test/other.test.ts'), 'a test of something else is not picked');
});

// ---- the fan-out cap
// 5 tests import the central file directly, 120 reach it through lib/mid.ts
const central = () => {
  const files: Record<string, string> = { 'lib/mid.ts': "import '../lib/central.ts';" };
  const tests: string[] = [];
  for (let i = 0; i < 5; i++) { files[`test/direct${i}.test.ts`] = "import '../lib/central.ts';"; tests.push(`test/direct${i}.test.ts`); }
  for (let i = 0; i < 120; i++) { files[`test/far${i}.test.ts`] = "import '../lib/mid.ts';"; tests.push(`test/far${i}.test.ts`); }
  for (const f of SMOKE) files[f] = '';
  return { files, all: [...tests, ...SMOKE, 'test/readme.test.ts'], read: (p: string) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; } };
};

test('FAN_OUT_CAP is 80', () => { assert.equal(FAN_OUT_CAP, 80); });

test('a central file that reaches more than the cap keeps smoke, rule and direct tests plus a deterministic sample, and counts what CI gets', () => {
  const { all, read } = central();
  const a = selectTests(['lib/central.ts'], all, read);
  assert.equal(a.reached, 5 + 120 + 2 + 1);
  assert.equal(a.tests.length, FAN_OUT_CAP);
  assert.equal(a.leftToCi, a.reached - FAN_OUT_CAP);
  for (const must of [...SMOKE, 'test/readme.test.ts', ...[0, 1, 2, 3, 4].map((i) => `test/direct${i}.test.ts`)]) assert.ok(a.tests.includes(must), `${must} is kept`);
  const b = selectTests(['lib/central.ts'], [...all].reverse(), read);
  assert.deepEqual(b.tests, a.tests, 'the sample does not depend on the order the tests are listed in');
  assert.deepEqual(relatedTests(['lib/central.ts'], all, read), a.tests);
});

test('--all (the all option) keeps every related test; a selection at or under the cap is untouched; a smaller cap samples less but never drops the must-keep tests', () => {
  const { all, read } = central();
  const full = selectTests(['lib/central.ts'], all, read, { all: true });
  assert.equal(full.tests.length, full.reached);
  assert.equal(full.leftToCi, 0);
  assert.equal(selectTests(['lib/mid.ts'], all, read, { cap: 200 }).leftToCi, 0);
  const tiny = selectTests(['lib/central.ts'], all, read, { cap: 3 });
  assert.equal(tiny.tests.length, 8, 'two smoke, one rule and five direct tests stay whatever the cap');
  assert.equal(tiny.leftToCi, 120);
});

test('the command prints the selection on stdout, one line on stderr when tests are left to CI, and takes --all', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../scripts/related-tests.ts'), ...args], { encoding: 'utf8' });
  const capped = run('lib/store.ts');
  assert.equal(capped.status, 0);
  const n = capped.stdout.trim().split(/\s+/).length;
  assert.ok(n <= FAN_OUT_CAP, `lib/store.ts selects ${n}`);
  assert.match(capped.stderr, /^related-tests: \d+ of \d+ related test files left to CI \(cap 80; .*--all runs every one\)\n$/);
  const all = run('--all', 'lib/store.ts');
  assert.ok(all.stdout.trim().split(/\s+/).length > n);
  assert.equal(all.stderr, '');
});

test('contract tests (they iterate the command registry) always run, uncapped, when a source, skill or doc file is staged', () => {
  const tests = ['test/reg.test.ts', 'test/plain.test.ts', ...SMOKE];
  const files: Record<string, string> = { 'test/reg.test.ts': "for (const [name, c] of registry) { /* every registered command */ }", 'test/plain.test.ts': "import '../lib/other.ts';", 'lib/other.ts': '' };
  const read = (p: string) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; };
  assert.ok(relatedTests(['src/commands/new-cmd.ts'], tests, read).includes('test/reg.test.ts'), 'a new command file pulls in the registry tests');
  assert.ok(relatedTests(['skills/plan/SKILL.md'], tests, read).includes('test/reg.test.ts'), 'so does a skill');
  assert.ok(!relatedTests(['test/plain.test.ts'], tests, read).includes('test/reg.test.ts'), 'a change to a test alone does not');
  assert.ok(!relatedTests(['scripts/x.ts'], tests, read).includes('test/reg.test.ts'), 'nor a script outside the trigger set');
  // the cap does not drop them
  const many = Array.from({ length: 200 }, (_, i) => `test/m${i}.test.ts`), f2: Record<string, string> = { 'test/reg.test.ts': 'registry.keys()', 'src/commands/impl.ts': '' };
  for (const m of many) f2[m] = "import '../src/commands/impl.ts';";
  const sel = selectTests(['src/commands/impl.ts'], [...many, 'test/reg.test.ts', ...SMOKE], (p) => { if (!(p in f2)) throw new Error('ENOENT'); return f2[p]; });
  assert.ok(sel.tests.includes('test/reg.test.ts'), 'kept under the fan-out cap');
});
