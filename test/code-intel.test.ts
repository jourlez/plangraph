// lib/code-intel.ts: file counts by extension give the language servers a repository set needs, most files first, ignoring stray scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LANG_SERVERS, langNeeds } from '../lib/code-intel.ts';

test('langNeeds: counts add up across repositories, extensions group by language, small counts are dropped', () => {
  const needs = langNeeds([{ cs: 300, csproj: 20, ts: 40, js: 10 }, { cs: 100, ts: 5, py: 2 }]);
  assert.deepEqual(needs.map((n) => [n.server.language, n.files]), [['C#', 400], ['TypeScript and JavaScript', 55]]);
  assert.deepEqual(langNeeds([{ py: 4 }]), []);
  assert.deepEqual(langNeeds([{ '.PY': 9 }]).map((n) => n.server.plugin), ['pyright-lsp']);
});

test('langNeeds: nonsense counts are ignored and an empty input gives nothing', () => {
  assert.deepEqual(langNeeds([]), []);
  assert.deepEqual(langNeeds([{ go: Number.NaN, rs: 7 }]).map((n) => n.server.language), ['Rust']);
});

test('the table has unique plugins, binaries and extensions', () => {
  for (const key of ['plugin', 'binary'] as const) assert.equal(new Set(LANG_SERVERS.map((s) => s[key])).size, LANG_SERVERS.length);
  const exts = LANG_SERVERS.flatMap((s) => s.exts);
  assert.equal(new Set(exts).size, exts.length);
});
