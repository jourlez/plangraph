// lib/sources/docrow.ts: the shared document row on inputs the sources rarely send: no extras, a project filter, no text kept, text over the cap and over the row limit, secret-looking text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { docRow } from '../lib/sources/docrow.ts';
import type { DocInput } from '../lib/sources/docrow.ts';
const xs = (r: unknown, k: string): unknown => ((r as { x?: Record<string, unknown> } | undefined)?.x ?? {})[k];

const input = (over: Partial<DocInput> = {}): DocInput => ({ repo: 'acme/docs', path: 'a.md', src: { system: 'docs', tenant: 'acme', native_id: 'a.md' }, title: 'A', headings: ['H'], text: 'See ACME-1.', evidenceRef: 'a.md', tracker: 'jira', maxTextBytes: 1000, ...over });

test('a minimal input gives a doc row with a hash, a size, one edge and no extras', () => {
  const o = docRow(input());
  assert.equal(o.row.id, 'acme/docs:a.md');
  assert.equal(o.row.doc_kind, 'other');
  assert.equal(o.row.x, undefined);
  assert.equal(o.row.last_modified, undefined);
  assert.match(String(o.row.h_content), /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(o.row.refs, { work_items: ['jira:ACME-1'] });
  assert.equal(o.edges.length, 1);
  assert.deepEqual(o.open, []);
});
test('a project filter drops keys of other projects; no key means no refs and no edges', () => {
  const o = docRow(input({ text: 'ACME-1 and OTHER-2', projects: new Set(['OTHER']), lastModified: '2026-01-01T00:00:00Z', docKind: 'adr' }));
  assert.deepEqual(o.row.refs, { work_items: ['jira:OTHER-2'] });
  assert.equal(o.row.last_modified, '2026-01-01T00:00:00Z');
  const none = docRow(input({ text: 'no tickets here' }));
  assert.equal(none.row.refs, undefined);
  assert.deepEqual(none.edges, []);
});
test('edges come out sorted by id whatever order the keys are written in', () => {
  const o = docRow(input({ text: 'ACME-9 ACME-10 ACME-2' }));
  const ids = o.edges.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort());
});
test('keepText false keeps references and a hash but no text', () => {
  const o = docRow(input({ keepText: false }));
  assert.equal(o.row.text, undefined);
  assert.equal(o.row.refs !== undefined, true);
  assert.equal(o.row.x, undefined);
});
test('text over the byte cap is cut and marked; the source extras are kept next to the mark', () => {
  const o = docRow(input({ text: 'é'.repeat(600), maxTextBytes: 100, x: { 'acme.k': 1 } }));
  assert.ok(Buffer.byteLength(String(o.row.text)) <= 100);
  assert.deepEqual(o.row.x, { 'acme.k': 1, 'docs.truncated': true });
});
test('a row over the row limit has its text halved until it fits', () => {
  const text = 'word '.repeat(1_500_000);
  const o = docRow(input({ text, maxTextBytes: 7_000_000, headings: Array.from({ length: 10 }, (_, i) => `H${i}`) }));
  assert.ok(Buffer.byteLength(JSON.stringify(o.row)) <= 4 * 1024 * 1024);
  assert.equal(xs(o.row, 'docs.truncated'), true);
});
test('a secret is removed before the text is stored and hashed, and reported by rule name with an open item', () => {
  const key = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
  const o = docRow(input({ text: `config ${key} end` }));
  assert.deepEqual(xs(o.row, 'docs.secret_hints'), ['cloud access key']);
  assert.equal(o.row.text, 'config [secret removed: cloud access key] end');
  assert.equal(o.row.h_content, docRow(input({ text: 'config [secret removed: cloud access key] end' })).row.h_content);
  assert.ok(!JSON.stringify([o.row, o.edges]).includes(key));
  assert.equal(o.open[0]?.class, 'unverified');
  assert.doesNotMatch(JSON.stringify(o.open), new RegExp(key));
});
