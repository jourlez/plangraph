// Tests for lib/sources/jira/adf.ts: the ADF to markdown converter is deterministic, matches the acme fixture's markdown and turns media into tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADF_CONV, adfToMarkdown } from '../lib/sources/jira/adf.ts';
import { buildJira } from './helpers/acme.ts';

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, ...marks: Record<string, unknown>[]) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });

test('the converter version is recorded as adf-md/1', () => { assert.equal(ADF_CONV, 'adf-md/1'); });

test('every description and comment of the acme world converts to the markdown the fixture records', () => {
  const j = buildJira();
  let n = 0;
  for (const [key, iss] of Object.entries(j.issues)) {
    assert.equal(adfToMarkdown(iss.fields.description).markdown, iss._markdown.description, key); n++;
    for (const c of (iss.fields.comment.comments as any[])) { assert.equal(adfToMarkdown(c.body).markdown, j.commentMarkdown[key]![c.id], `${key}/${c.id}`); n++; }
  }
  assert.ok(n > 100);
});

test('the same document gives the same text every time, and empty input gives an empty result', () => {
  const d = doc(p(t('a '), t('b', { type: 'strong' })), { type: 'heading', attrs: { level: 3 }, content: [t('H')] });
  assert.deepEqual(adfToMarkdown(d), adfToMarkdown(structuredClone(d)));
  for (const empty of [null, undefined, 5, [], {}, doc(), doc(p())]) assert.deepEqual(adfToMarkdown(empty), { markdown: '', media: [], unknown: [] });
  assert.equal(adfToMarkdown('plain\n').markdown, 'plain\n');
  assert.equal(adfToMarkdown('plain').markdown, 'plain\n');
});

test('marks: code, strong, emphasis, strike and links, with spaces kept outside the marks', () => {
  const r = adfToMarkdown(doc(p(t('x', { type: 'code' }), t(' '), t(' bold ', { type: 'strong' }), t('it', { type: 'em' }), t('gone', { type: 'strike' }), t(' site', { type: 'link', attrs: { href: 'https://a.example/x' } }), t('both', { type: 'strong' }, { type: 'em' }))));
  assert.equal(r.markdown, '`x`  **bold** *it*~~gone~~[ site](https://a.example/x)***both***\n');
});

test('blocks: headings, lists with nesting, task lists, quotes, rules, code fences and tables', () => {
  const li = (...c: unknown[]) => ({ type: 'listItem', content: c });
  const r = adfToMarkdown(doc(
    { type: 'heading', attrs: { level: 1 }, content: [t('Title')] },
    { type: 'bulletList', content: [li(p(t('one')), { type: 'orderedList', attrs: { order: 3 }, content: [li(p(t('deep')))] }), li(p(t('two')))] },
    { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'DONE' }, content: [t('done')] }, { type: 'taskItem', attrs: { state: 'TODO' }, content: [t('todo')] }] },
    { type: 'blockquote', content: [p(t('quoted'))] },
    { type: 'rule' },
    { type: 'codeBlock', attrs: { language: 'ts' }, content: [t('const a = "```";')] },
    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('A'))] }, { type: 'tableHeader', content: [p(t('B|C'))] }] }, { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('1'))] }, { type: 'tableCell', content: [p(t('2'))] }] }] },
  ));
  assert.equal(r.markdown, ['# Title', '- one\n  3. deep\n- two', '- [x] done\n- [ ] todo', '> quoted', '---', '````ts\nconst a = "```";\n````', '| A | B\\|C |\n| --- | --- |\n| 1 | 2 |'].join('\n\n') + '\n');
});

test('inline nodes: mentions, emoji, cards, status, dates and hard breaks', () => {
  const r = adfToMarkdown(doc(p(
    { type: 'mention', attrs: { id: 'x', text: '@Ana' } }, t(' '), { type: 'emoji', attrs: { shortName: ':ok:', text: 'OK' } }, t(' '),
    { type: 'inlineCard', attrs: { url: 'https://a.example/c' } }, t(' '), { type: 'status', attrs: { text: 'DONE' } }, t(' '),
    { type: 'date', attrs: { timestamp: String(Date.UTC(2026, 0, 2)) } }, { type: 'hardBreak' }, t('end'))));
  assert.equal(r.markdown, '@Ana OK <https://a.example/c> [DONE] 2026-01-02  \nend\n');
});

test('media become ![media:<id>] tokens, resolved through the caller, listed once in order of first use', () => {
  const m = (id: string, alt?: string) => ({ type: 'media', attrs: { id, type: 'file', collection: 'c', ...(alt ? { alt } : {}) } });
  const d = doc({ type: 'mediaSingle', content: [m('uuid-1', 'shot.png')] }, p(t('see '), { type: 'mediaInline', attrs: { id: 'uuid-2' } }), { type: 'mediaGroup', content: [m('uuid-1', 'shot.png'), m('uuid-3')] });
  const plain = adfToMarkdown(d);
  assert.equal(plain.markdown, '![media:uuid-1]\n\nsee ![media:uuid-2]\n\n![media:uuid-1]\n![media:uuid-3]\n');
  assert.deepEqual(plain.media, ['uuid-1', 'uuid-2', 'uuid-3']);
  const mapped = adfToMarkdown(d, { resolveMedia: (a) => (a.alt === 'shot.png' ? '60001' : '') });
  assert.equal(mapped.markdown, '![media:60001]\n\nsee ![media:uuid-2]\n\n![media:60001]\n![media:uuid-3]\n');
  assert.deepEqual(mapped.media, ['60001', 'uuid-2', 'uuid-3']);
});

test('unknown node types are listed and their text is kept', () => {
  const r = adfToMarkdown(doc({ type: 'futureWidget', content: [p(t('kept'))] }, p(t('x'), { type: 'newInline', content: [t('y')] })));
  assert.equal(r.markdown, 'kept\n\nxy\n');
  assert.deepEqual(r.unknown, ['futureWidget', 'newInline']);
});

test('expand panels and cards render their text', () => {
  const r = adfToMarkdown(doc({ type: 'expand', attrs: { title: 'More' }, content: [p(t('inside'))] }, { type: 'panel', attrs: { panelType: 'info' }, content: [p(t('note'))] }, { type: 'blockCard', attrs: { url: 'https://a.example/b' } }));
  assert.equal(r.markdown, '**More**\n\ninside\n\n> note\n\n<https://a.example/b>\n');
});
