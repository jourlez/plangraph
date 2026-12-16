// lib/insight/openitems.ts: deterministic ids, merging of found and existing open items.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OPEN_ITEM_CLASSES, closeOpenItem, mergeOpenItems, openItemId, openItemFrom } from '../lib/insight/openitems.ts';

const draft = (subject: string, text = 'text', cls: 'access' | 'unverified' | 'conflict' | 'gap' | 'limit' = 'gap') => ({ class: cls, subject, text, needs: 'a person' });

test('the classes are the five of the schema, in report order', () => {
  assert.deepEqual([...OPEN_ITEM_CLASSES], ['access', 'unverified', 'conflict', 'gap', 'limit']);
});

test('the id depends on class and subject only and is stable', () => {
  assert.equal(openItemId('gap', 'repo:a'), openItemId('gap', 'repo:a'));
  assert.notEqual(openItemId('gap', 'repo:a'), openItemId('limit', 'repo:a'));
  assert.notEqual(openItemId('gap', 'repo:a'), openItemId('gap', 'repo:b'));
  assert.match(openItemId('gap', 'repo:a'), /^oi-gap-[0-9a-f]{12}$/);
  assert.notEqual(openItemId('gap', 'a\0b'), openItemId('gap', 'a'), 'no ambiguity from separators');
});

test('an unknown class or an empty subject is refused', () => {
  assert.throws(() => openItemId('bogus' as never, 'x'), /class/);
  assert.throws(() => openItemId('gap', ''), /subject/);
});

test('openItemFrom fills id, opened, status and leaves no clock behind', () => {
  const it = openItemFrom(draft('s'), '2026-06-15');
  assert.deepEqual(it, { id: openItemId('gap', 's'), class: 'gap', text: 'text', needs: 'a person', subject: 's', opened: '2026-06-15', owner: null, status: 'open', closed_reason: null, closed_at: null });
});

test('merge: a new item is opened at the given date', () => {
  const out = mergeOpenItems([], [draft('a')], '2026-06-15');
  assert.equal(out.length, 1);
  assert.equal(out[0]!.opened, '2026-06-15');
  assert.equal(out[0]!.status, 'open');
});

test('merge: an existing open item keeps its opened date and owner, and takes the new text and needs', () => {
  const first = { ...mergeOpenItems([], [draft('a', 'old')], '2026-06-01')[0]!, owner: 'tyler' };
  const out = mergeOpenItems([first], [{ ...draft('a', 'new'), needs: 'read access' }], '2026-06-15');
  assert.deepEqual(out.map((i) => [i.opened, i.owner, i.text, i.needs, i.status]), [['2026-06-01', 'tyler', 'new', 'read access', 'open']]);
});

test('merge: an open item that is no longer found closes as resolved with the date; the input is not changed', () => {
  const first = mergeOpenItems([], [draft('a')], '2026-06-01');
  const copy = structuredClone(first);
  const out = mergeOpenItems(first, [], '2026-06-15');
  assert.deepEqual(first, copy);
  assert.deepEqual([out[0]!.status, out[0]!.closed_reason, out[0]!.closed_at, out[0]!.opened], ['closed', 'resolved', '2026-06-15', '2026-06-01']);
});

test('merge: a closed item stays closed and unchanged when it is not found again', () => {
  const closed = closeOpenItem(mergeOpenItems([], [draft('a')], '2026-06-01')[0]!, 'access granted', '2026-06-05');
  const out = mergeOpenItems([closed], [], '2026-06-15');
  assert.deepEqual(out, [closed]);
});

test('merge: a closed item found again reopens with the new opened date', () => {
  const closed = closeOpenItem(mergeOpenItems([], [draft('a')], '2026-06-01')[0]!, 'access granted', '2026-06-05');
  const out = mergeOpenItems([closed], [draft('a', 'back')], '2026-06-15');
  assert.deepEqual([out[0]!.status, out[0]!.opened, out[0]!.closed_reason, out[0]!.closed_at, out[0]!.text], ['open', '2026-06-15', null, null, 'back']);
});

test('merge: the covers filter protects items of sources this run did not look at', () => {
  const ex = mergeOpenItems([], [draft('jira:a'), draft('azure:b')], '2026-06-01');
  const out = mergeOpenItems(ex, [], '2026-06-15', { covers: (i) => i.subject.startsWith('jira:') });
  assert.deepEqual(out.map((i) => [i.subject, i.status]), [['azure:b', 'open'], ['jira:a', 'closed']]);
});

test('merge: duplicates in found collapse to one (last text wins); the result is sorted by class then subject and does not depend on input order', () => {
  const found = [draft('z', 't', 'limit'), draft('b', 't1'), draft('b', 't2'), draft('a', 't', 'access')];
  const a = mergeOpenItems([], found, '2026-06-15');
  const b = mergeOpenItems([], [...found].reverse(), '2026-06-15');
  assert.deepEqual(a.map((i) => [i.class, i.subject]), [['access', 'a'], ['gap', 'b'], ['limit', 'z']]);
  assert.equal(a.find((i) => i.subject === 'b')!.text, 't2');
  assert.deepEqual(a.map((i) => i.id), b.map((i) => i.id));
});

test('merge is idempotent', () => {
  const once = mergeOpenItems([], [draft('a'), draft('b')], '2026-06-01');
  assert.deepEqual(mergeOpenItems(once, [draft('a'), draft('b')], '2026-06-15'), once);
});

test('closeOpenItem sets the reason and date and refuses an empty reason', () => {
  const it = openItemFrom(draft('a'), '2026-06-01');
  assert.deepEqual([closeOpenItem(it, 'done', '2026-06-02').status, it.status], ['closed', 'open']);
  assert.throws(() => closeOpenItem(it, '', '2026-06-02'), /reason/);
});
