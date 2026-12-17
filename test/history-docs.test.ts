// docs/HISTORY.md is generated in shape from the registry (lib/history/kinds.ts): this test fails when a kind, a field, a required flag, an id rule, an index column or a check code is missing from it,
// and when docs/FORMAT.md, docs/STABILITY.md and CHANGELOG.md do not carry the format 4 notes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ENVELOPE_FIELDS, KINDS, KIND_NAMES, MAX_ROW_BYTES, MAX_SHARD_BYTES } from '../lib/history/kinds.ts';
import { HISTORY_TABLES } from '../lib/history/tables.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const HIST = read('docs/HISTORY.md');
const sectionOf = (kind: string): string => {
  const i = HIST.indexOf(`\`${kind}\`\n`, HIST.indexOf('## 3. Kinds')), start = HIST.lastIndexOf('### 3.', i), end = HIST.indexOf('\n### 3.', i) === -1 ? HIST.indexOf('\n## 4.') : Math.min(...[HIST.indexOf('\n### 3.', i), HIST.indexOf('\n## 4.')].filter((x) => x > 0));
  return HIST.slice(start, end);
};

test('HISTORY.md has a section for each of the 27 kinds, in registry order, numbered 3.1 to 3.27', () => {
  const heads = [...HIST.matchAll(/^### 3\.(\d+) `([a-z_]+)`$/gm)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(heads, KIND_NAMES.map((k, i) => [i + 1, k]));
});

test('every kind section lists every field with its required flag, the id rule, and the index columns', () => {
  for (const k of KIND_NAMES) {
    const def = KINDS.get(k) as NonNullable<ReturnType<typeof KINDS.get>>, sec = sectionOf(k);
    for (const f of def.fields) {
      const row = sec.split('\n').find((l) => l.startsWith(`| \`${f.name}\` |`));
      assert.ok(row, `${k}.${f.name} is not in HISTORY.md`);
      assert.equal(row.split('|')[3]?.trim(), f.req ? 'yes' : 'no', `${k}.${f.name} required flag`);
    }
    assert.ok(sec.includes(def.idRule), `${k}: id rule`);
    for (const c of def.columns) assert.ok(sec.includes(`\`${c.name}\``), `${k}: index column ${c.name}`);
    assert.equal(sec.split('\n').filter((l) => /^\| `/.test(l)).length, def.fields.length, `${k}: no field in the doc that the registry lacks`);
  }
  assert.equal(HISTORY_TABLES.size, 27);
});

test('the envelope fields, the limits and the check codes are documented', () => {
  const env = HIST.slice(HIST.indexOf('## 1. Envelope'), HIST.indexOf('## 2. Conventions'));
  for (const f of ENVELOPE_FIELDS) assert.ok(env.includes(`| \`${f}\` |`), f);
  assert.ok(HIST.includes('8 MiB') && MAX_SHARD_BYTES === 8 * 1024 * 1024);
  assert.ok(HIST.includes('4 MiB') && MAX_ROW_BYTES === 4 * 1024 * 1024);
  for (const code of ['BAD_LINE', 'CONFLICT_MARKERS', 'WRONG_KIND', 'BAD_SCHEMA', 'UNSORTED_SHARD', 'DUPLICATE_ID', 'BAD_HASH', 'WRONG_SHARD', 'OVERSIZE', 'SYMLINK', 'NOT_CANONICAL']) assert.ok(HIST.includes(`\`${code}\``), code);
  for (const renamed of ['resource_kind', 'account_kind', 'directory_kind']) assert.ok(HIST.includes(renamed), renamed);
  assert.ok(!/azure-devops\/[a-z]+\/[a-z]/i.test(HIST.replace(/azure-devops\/<org>/g, '')), 'organization-neutral: no company, person or project name');
});

test('FORMAT.md, STABILITY.md and the CHANGELOG state format 4, the history tier and the clean break', () => {
  const fmt = read('docs/FORMAT.md'), stab = read('docs/STABILITY.md'), log = read('CHANGELOG.md');
  assert.match(fmt, /history\/<kind>\/<shard>\.jsonl/);
  assert.match(fmt, /format 4/i);
  assert.match(fmt, /HISTORY\.md/);
  assert.match(stab, /3\.0 is a clean break/);
  assert.match(stab, /plangraph setup takeover/);
  const unreleased = log.slice(log.indexOf('## [3.0.0]'));
  assert.match(unreleased.slice(0, unreleased.indexOf('\n## [', 5) === -1 ? undefined : unreleased.indexOf('\n## [', 5)), /history tier/i);
});
