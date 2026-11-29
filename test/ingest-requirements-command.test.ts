// `ingest requirements` called through the `commands` export with a minimal fake ctx: criteria defaults and the optional config section.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands } from '../src/commands/ingest.ts';
import { readNodeKind } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';

const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const fx = (n: string) => fs.readFileSync(new URL(`./fixtures/ingest/${n}`, import.meta.url), 'utf8');
function fixture(config: object = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ingreq-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  const out: string[] = [], err: string[] = [];
  const ctx = { root, cwd: root, dir, flags: {}, env: {}, config: () => config, now: () => new Date('2026-11-29T00:00:00Z'),
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  const put = (rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  return { ctx, out, err, put };
}
const run = (ctx: never, positionals: string[], values: object = {}) => (commands.ingest as { run: (c: never, a: never) => unknown }).run(ctx, { values, positionals } as never);

test('ingest requirements reads criteria with the defaults', async () => {
  const f = fixture();
  f.put('docs/spec.md', fx('criteria-en.md'));
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  const ns = readNodeKind(f.ctx as never, 'requirement');
  assert.equal(ns.length, 2);
  assert.ok(ns.some((n) => /weight limit/.test(String(n.text))));
  assert.match(f.out[0] ?? '', /^ingested 2 requirement\(s\) \(created 2, changed 0, same 0\)$/);
});

const refs = (ctx: never) => readNodeKind(ctx, 'requirement').map((n) => n.ref).sort();

test('config requirements.id_pattern overrides the id', async () => {
  const doc = '# Orders Demo\n\n## Acceptance criteria\n\n- REQ-7: An order over the limit is held.\n- AC-1: Matched only by the default pattern.\n';
  const dflt = fixture(); dflt.put('docs/spec.md', doc);
  await run(dflt.ctx, ['requirements', 'docs/spec.md']);
  assert.deepEqual(refs(dflt.ctx), ['AC-1']); // REQ-7 is not a criteria id by default
  const cfg = fixture({ requirements: { id_pattern: 'REQ-\\d+' } }); cfg.put('docs/spec.md', doc);
  await run(cfg.ctx, ['requirements', 'docs/spec.md']);
  assert.deepEqual(refs(cfg.ctx), ['REQ-7']);
  assert.match(cfg.out[0] ?? '', /^ingested 1 requirement\(s\) \(created 1, changed 0, same 0\)$/);
});

test('config requirements.criteria_heading overrides the heading', async () => {
  const doc = '# Parcels Demo\n\n## Success conditions\n\n- CA1 (H1). Parcels over the limit are rejected.\n- CA2 (H1): A label is printed.\n';
  const dflt = fixture(); dflt.put('docs/spec.md', doc);
  assert.equal(await run(dflt.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.deepEqual(refs(dflt.ctx), []); // not a criteria heading by default
  assert.match(dflt.out[0] ?? '', /^ingested 0 requirement\(s\) \(created 0, changed 0, same 0\)$/);
  const cfg = fixture({ requirements: { criteria_heading: 'success conditions' } }); cfg.put('docs/spec.md', doc);
  await run(cfg.ctx, ['requirements', 'docs/spec.md']);
  assert.deepEqual(refs(cfg.ctx), ['CA1', 'CA2']);
  assert.match(cfg.out[0] ?? '', /^ingested 2 requirement\(s\) \(created 2, changed 0, same 0\)$/);
});

test('a bad pattern in config prints BAD_PATTERN and still ingests the other kinds', async () => {
  const f = fixture({ requirements: { id_pattern: '(' } });
  f.put('docs/spec.md', '# Demo\n\nThe system shall reject an empty order.\n\n## Acceptance criteria\n\n- AC-1: A parcel is labelled.\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.ok(f.out.some((l) => l === 'BAD_PATTERN docs/spec.md'));
  assert.ok(readNodeKind(f.ctx as never, 'requirement').some((n) => /shall reject/.test(String(n.text))));
});

test('a non-string config value is ignored, not fatal', async () => {
  const f = fixture({ requirements: { id_pattern: 5, criteria_heading: { x: 1 } } });
  f.put('docs/spec.md', fx('criteria-en.md'));
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.equal(readNodeKind(f.ctx as never, 'requirement').length, 2);
});

test('re-running writes nothing (same N)', async () => {
  const f = fixture();
  f.put('docs/spec.md', fx('criteria-en.md'));
  await run(f.ctx, ['requirements', 'docs/spec.md']);
  await run(f.ctx, ['requirements', 'docs/spec.md']);
  assert.match(f.out[1] ?? '', /\(created 0, changed 0, same 2\)/);
});

test('a Spanish spec with a criteria list reports created N', async () => {
  const f = fixture();
  f.put('docs/spec.md', fx('criteria-es.md'));
  await run(f.ctx, ['requirements', 'docs/spec.md']);
  assert.match(f.out[0] ?? '', /^ingested 3 requirement\(s\) \(created 3, changed 0, same 0\)$/);
});

test('NO_CRITERIA is printed when the heading has no numbered criteria', async () => {
  const f = fixture();
  f.put('docs/spec.md', '# Demo\n\n## Acceptance criteria\n\nTo be written.\n');
  await run(f.ctx, ['requirements', 'docs/spec.md']);
  assert.ok(f.out.some((l) => l === 'NO_CRITERIA docs/spec.md'));
});

test('a criterion whose ref the schema refuses prints BAD_REF, is not written, and the store stays clean for check', async () => {
  const f = fixture({ requirements: { id_pattern: 'R#\\d+|CA\\d+' } });
  f.put('docs/spec.md', `# Orders Demo\n\n## Acceptance criteria\n\n- CA${'1'.repeat(70)}: Too long.\n- R#1: Bad character.\n- CA2: Kept.\n- CA2: Repeated.\n`);
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.deepEqual(refs(f.ctx), ['CA2']);
  assert.deepEqual(f.out.filter((l) => /^(BAD_REF|DUP_REF) /.test(l)), ['BAD_REF docs/spec.md', 'BAD_REF docs/spec.md', 'DUP_REF docs/spec.md']);
  assert.deepEqual(checkStore((f.ctx as { dir: string }).dir), []);
});
