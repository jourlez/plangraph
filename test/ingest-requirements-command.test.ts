// `ingest requirements` called through the `commands` export with a minimal fake ctx: criteria defaults and the optional config section.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands } from '../src/commands/ingest.ts';
import { readNodeKind } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import { newId } from '../lib/store2/layout.ts';
import { updateNodes } from '../lib/ingest/write.ts';

const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const fx = (n: string) => fs.readFileSync(new URL(`./fixtures/ingest/${n}`, import.meta.url), 'utf8');
function fixture(config: object = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ingreq-'))); bases.push(root);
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
  assert.match(f.out.filter((l) => l.startsWith('ingested'))[1] ?? '', /\(created 0, changed 0, same 2\)/);
  assert.deepEqual(f.out.filter((l) => l.startsWith('EMPTY_TEXT')), ['EMPTY_TEXT docs/spec.md AC-3', 'EMPTY_TEXT docs/spec.md AC-3']);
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

// Wave 2A: the write path never overwrites a requirement that belongs to another criterion.
const ORDERS = (text: string) => `# Orders Demo\n\n## Acceptance criteria\n\n- AC-1: ${text}\n- AC-2: Second.\n`;

test('a stored requirement with the same id but another ref is kept: ID_COLLISION, the row is skipped', async () => {
  const f = fixture();
  const id = newId('requirement', 'orders-demo/AC-1', undefined, 12);
  updateNodes(f.ctx as never, (t) => { t.write('requirement', { id, text: 'Someone else.', kind: 'free', ref: 'AC-9', status: 'proposed', source: 'docs/other.md#acceptance-criteria' }); });
  f.put('docs/spec.md', ORDERS('First.'));
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.match(f.out[0] ?? '', /^ingested 1 requirement\(s\) \(created 1, changed 0, same 0\)$/);
  assert.ok(f.out.includes('ID_COLLISION docs/spec.md AC-1'), f.out.join('\n'));
  const kept = readNodeKind(f.ctx as never, 'requirement').find((n) => n.id === id)!;
  assert.equal(kept.ref, 'AC-9');
  assert.equal(kept.text, 'Someone else.');
});

test('two live documents with the same H1 and ref: the second gives ID_COLLISION and does not overwrite the first', async () => {
  const f = fixture();
  f.put('docs/a.md', ORDERS('From a.'));
  f.put('docs/b.md', ORDERS('From b.'));
  await run(f.ctx, ['requirements', 'docs/a.md']);
  await run(f.ctx, ['requirements', 'docs/b.md']);
  assert.deepEqual(f.out.filter((l) => l.startsWith('ID_COLLISION')), ['ID_COLLISION docs/b.md AC-1', 'ID_COLLISION docs/b.md AC-2']);
  const ns = readNodeKind(f.ctx as never, 'requirement');
  assert.deepEqual(ns.map((n) => [n.ref, n.text, n.source]).sort(), [['AC-1', 'From a.', 'docs/a.md#acceptance-criteria'], ['AC-2', 'Second.', 'docs/a.md#acceptance-criteria']]);
});

test('a moved document keeps its criteria nodes: no ID_COLLISION when the old file is gone', async () => {
  const f = fixture();
  f.put('docs/a.md', ORDERS('First.'));
  await run(f.ctx, ['requirements', 'docs/a.md']);
  const before = readNodeKind(f.ctx as never, 'requirement').map((n) => n.id).sort();
  fs.renameSync(path.join((f.ctx as { root: string }).root, 'docs/a.md'), path.join((f.ctx as { root: string }).root, 'docs/b.md'));
  await run(f.ctx, ['requirements', 'docs/b.md']);
  assert.equal(f.out.filter((l) => l.startsWith('ID_COLLISION')).length, 0);
  assert.match(f.out.at(-1) ?? '', /\(created 0, changed 2, same 0\)/);
  const ns = readNodeKind(f.ctx as never, 'requirement');
  assert.deepEqual(ns.map((n) => n.id).sort(), before);
  assert.ok(ns.every((n) => n.source === 'docs/b.md#acceptance-criteria'));
});

test('a case-only rename of a spec keeps its criteria nodes on a case-insensitive or a case-sensitive file system', async () => {
  const f = fixture(), root = (f.ctx as { root: string }).root;
  f.put('docs/Spec.md', ORDERS('First.'));
  await run(f.ctx, ['requirements', 'docs/Spec.md']);
  const before = readNodeKind(f.ctx as never, 'requirement').map((n) => n.id).sort();
  fs.renameSync(path.join(root, 'docs/Spec.md'), path.join(root, 'docs/spec.md'));
  f.out.length = 0;
  await run(f.ctx, ['requirements', 'docs/spec.md']);
  assert.equal(f.out.filter((l) => l.startsWith('ID_COLLISION')).length, 0, f.out.join('\n'));
  const ns = readNodeKind(f.ctx as never, 'requirement');
  assert.deepEqual(ns.map((n) => n.id).sort(), before);
  assert.ok(ns.every((n) => n.source === 'docs/spec.md#acceptance-criteria'), JSON.stringify(ns.map((n) => n.source)));
});

test('ingesting two specs in either order gives the same requirement ids', async () => {
  const docs: Array<[string, string]> = [['docs/a.md', '# Alpha Demo\n\n## Acceptance criteria\n\n- AC-1: One.\n'], ['docs/b.md', '# Beta Demo\n\n## Acceptance criteria\n\n- AC-1: One.\n']];
  const ids = async (order: Array<[string, string]>) => {
    const f = fixture();
    for (const [p, t] of order) f.put(p, t);
    for (const [p] of order) await run(f.ctx, ['requirements', p]);
    return readNodeKind(f.ctx as never, 'requirement').map((n) => n.id).sort();
  };
  const ab = await ids(docs);
  assert.equal(ab.length, 2);
  assert.deepEqual(await ids([...docs].reverse()), ab);
});

test('a numbered criteria heading works with the default config; a near miss and an empty row are printed', async () => {
  const f = fixture();
  f.put('docs/spec.md', '# Parcels Demo\n\n## 8. Criterios de aceptación\n\n- **CA1 (H1).**\n  - Un paquete pesado se rechaza.\n- **CA2 (H1).**\n\n## Acceptance criteria (draft)\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/spec.md']), 0);
  assert.deepEqual(refs(f.ctx), ['CA1']);
  assert.deepEqual(f.out.slice(1).filter((l) => !/^<\/?untrusted/.test(l)), ['EMPTY_TEXT docs/spec.md CA2', 'HEADING_NEAR_MISS docs/spec.md']); // problem lines are fenced
});
