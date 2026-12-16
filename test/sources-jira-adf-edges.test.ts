// Tests for the edge cases of lib/sources/jira/adf.ts and shape.ts: odd shapes in untrusted Jira JSON never throw and give stable, readable output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adfToMarkdown } from '../lib/sources/jira/adf.ts';
import { iso, isoDay, observationOf, own, projectOfKey } from '../lib/sources/jira/shape.ts';

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, ...marks: Record<string, unknown>[]) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
const md = (...content: unknown[]) => adfToMarkdown(doc(...content)).markdown;

test('a mark on whitespace-only text is skipped and a mark on padded text keeps the padding outside the marker', () => {
  assert.equal(md(p(t('a'), t('  ', { type: 'strong' }), t('b'))), 'a  b\n');
  assert.equal(md(p(t(' x ', { type: 'em' }))), ' *x* \n');
  assert.equal(md(p(t('x', { type: 'link', attrs: { href: 3 } }))), 'x\n');
  assert.equal(md(p(t(' ', { type: 'link', attrs: { href: 'https://e.test' } }))), ' \n');
});

test('a media node falls back to the node id, then to "unknown", and the token list has no repeats', () => {
  const r = adfToMarkdown(doc({ type: 'mediaGroup', content: [{ type: 'media', attrs: { id: 'm1' } }, { type: 'media', attrs: { id: 7 } }, { type: 'media' }, { type: 'media', attrs: { id: 'm1' } }, { type: 'text' }] }));
  assert.equal(r.markdown, '![media:m1]\n![media:unknown]\n![media:unknown]\n![media:m1]\n');
  assert.deepEqual(r.media, ['m1', 'unknown']);
  const viaResolver = adfToMarkdown(doc(p({ type: 'mediaInline', attrs: { id: 'raw' } }, { type: 'media', attrs: { id: 'raw2' } })), { resolveMedia: (a) => `att-${String(a.id)}` });
  assert.equal(viaResolver.markdown, '![media:att-raw]![media:att-raw2]\n');
  assert.deepEqual(viaResolver.media, ['att-raw', 'att-raw2']);
  assert.equal(adfToMarkdown({ type: 'media', attrs: { id: 'top' } }).markdown, '![media:top]\n');
});

test('inline nodes without text give nothing and a placeholder keeps its text', () => {
  assert.equal(md(p({ type: 'placeholder', attrs: { text: 'type here' } }, { type: 'placeholder' }, { type: 'mention', attrs: {} }, { type: 'emoji', attrs: { shortName: ':x:' } }, { type: 'date', attrs: { timestamp: 'nope' } })), 'type here@user:x:\n');
  assert.equal(md(p({ type: 'inlineCard', attrs: {} }, { type: 'status', attrs: {} }, { type: 'hardBreak' })), '  \n\n');
});

test('headings clamp their level and lists and quotes render their shapes', () => {
  assert.equal(md({ type: 'heading', attrs: { level: 0 }, content: [t('a')] }), '# a\n');
  assert.equal(md({ type: 'heading', attrs: { level: 9 }, content: [t('a')] }), '###### a\n');
  assert.equal(md({ type: 'heading', content: [t('a')] }), '# a\n');
  assert.equal(md({ type: 'decisionList', content: [{ type: 'decisionItem', content: [t('yes')] }, { type: 'decisionItem', content: [p(t('no'))] }] }), '- yes\n- no\n');
  assert.equal(md({ type: 'orderedList', attrs: { order: 4 }, content: [{ type: 'listItem', content: [p(t('a'))] }, { type: 'listItem', content: [p(t('b'))] }] }), '4. a\n5. b\n');
  assert.equal(md({ type: 'orderedList', attrs: { order: 'x' }, content: [{ type: 'listItem', content: [p(t('a'))] }] }), '1. a\n');
  assert.equal(md({ type: 'blockquote', content: [p(t('a')), p(t('b'))] }), '> a\n>\n> b\n');
  assert.equal(md({ type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'DONE' }, content: [t('x')] }, { type: 'taskItem', content: [t('y')] }] }), '- [x] x\n- [ ] y\n');
});

test('list items and task items that are not inside a list still render, and a bare inline node becomes text', () => {
  assert.equal(md({ type: 'listItem', content: [t('only inline')] }), 'only inline\n');
  assert.equal(md({ type: 'listItem', content: [p(t('block'))] }), 'block\n');
  assert.equal(md({ type: 'taskItem', content: [] }), '');
  assert.equal(adfToMarkdown({ type: 'paragraph', content: [t('solo')] }).markdown, 'solo\n');
  assert.equal(adfToMarkdown(doc({ type: 'text', text: 'bare' })).markdown, 'bare\n');
});

test('tables pad ragged rows, escape pipes and an empty table gives nothing', () => {
  const cell = (s: string) => ({ type: 'tableCell', content: [p(t(s))] });
  assert.equal(md({ type: 'table', content: [] }), '');
  assert.equal(md({ type: 'table', content: [{ type: 'tableRow', content: [cell('a|b'), cell('c')] }, { type: 'tableRow', content: [cell('d')] }] }), '| a\\|b | c |\n| --- | --- |\n| d |  |\n');
  assert.equal(md({ type: 'table', content: [{ type: 'tableRow' }] }), '|  |\n|  |\n');
});

test('unknown nodes are reported sorted, keep their children, and non-node content is ignored', () => {
  const r = adfToMarkdown(doc({ type: 'zeta', content: [p(t('in zeta'))] }, { type: 'alpha', content: [t('in alpha')] }, { content: [p(t('typeless'))] }, { type: 'paragraph', content: 'not an array' }, { type: 'paragraph', content: [null, 3, t('ok')] }));
  assert.equal(r.markdown, 'in zeta\n\nin alpha\n\ntypeless\n\nok\n');
  assert.deepEqual(r.unknown, ['alpha', 'node', 'zeta']);
  assert.equal(adfToMarkdown(doc({ type: 'blockCard', attrs: {} }, { type: 'expand', attrs: {}, content: [p(t('body'))] })).markdown, 'body\n');
  assert.equal(adfToMarkdown({ type: 'doc', content: [{ type: 'text', attrs: 3 }] }).markdown, '');
});

test('shape readers: own ignores inherited keys and times that do not parse are undefined', () => {
  assert.equal(own({}, 'toString'), undefined);
  assert.equal(own({ a: 1 }, 'a'), 1);
  assert.equal(iso('not a time'), undefined);
  assert.equal(iso(''), undefined);
  assert.equal(iso('2026-03-02T09:00:00.000+0000'), '2026-03-02T09:00:00.000Z');
  assert.equal(isoDay('2026-04-01'), '2026-04-01T00:00:00.000Z');
  assert.equal(isoDay('garbage'), undefined);
  assert.equal(isoDay('2026-03-02T09:00:00.000Z'), '2026-03-02T09:00:00.000Z');
  assert.equal(isoDay(5), undefined);
  assert.equal(projectOfKey('ACME-12'), 'ACME');
  assert.equal(projectOfKey('A1-B2-9'), 'A1-B2');
  assert.equal(observationOf({}), undefined);
  assert.deepEqual(observationOf({ name: 'olduser', emailAddress: 'a@example.test' }), { system: 'tracker', email: 'a@example.test', id: 'olduser' });
});
