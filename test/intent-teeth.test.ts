// Teeth for lib/intent.ts: one prompt per rule and per word of every list, each failing when that rule or word is removed or loosened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { intentOf } from '../lib/intent.ts';
import type { Intent } from '../lib/intent.ts';

const table = (rows: Array<[string, boolean, Intent | null]>): void => { assert.deepEqual(rows.filter(([p, k, w]) => intentOf(p, k) !== w).map(([p, k, w]) => [p, k, w, intentOf(p, k)]), []); };

test('bounds: empty, over 4,000 characters and non-strings are null; exactly 4,000 is read; case is ignored', () => {
  assert.equal(intentOf('', true), null);
  assert.equal(intentOf(42 as never, true), null);
  assert.equal(intentOf(`how long ${'x'.repeat(4000 - 9)}`, false), 'eta');
  assert.equal(intentOf(`how long ${'x'.repeat(4000 - 8)}`, false), null);
  assert.equal(intentOf('HOW LONG', false), 'eta'); assert.equal(intentOf('Scope CREEP', false), 'scope');
});

test('eta: each phrase alone, finish with when, until or sprint, and an ETA never turns into scope', () => {
  table([
    ['what is the eta', false, 'eta'], ['how long will it take', false, 'eta'], ['when will it ship', false, 'eta'], ['when do we ship', false, 'eta'], ['what is the deadline', false, 'eta'],
    ['when we finish', false, 'eta'], ['finish until friday', false, 'eta'], ['will we finish this sprint', false, 'eta'],
    ['how many days until we ship', false, 'eta'], ['how many days until it is a release', false, 'eta'], ['until the team can release', false, 'eta'],
    ['when is the meeting', false, null], ['finish the report', false, null], ['we must ship', false, null], ['until now', false, null],
    ['when will scope creep stop', false, 'eta'],
  ]);
});

test('scope: each word, each phrase, and the word list is not a prefix match', () => {
  table([
    ['scope', false, 'scope'], ['creep', false, 'scope'], ['growth', false, 'scope'], ['it grew', false, 'scope'],
    ['the work changed', false, 'scope'], ['the work added', false, 'scope'], ['the scope added', false, 'scope'], ['what added', false, 'scope'], ['what was added', false, 'scope'], ['the scope changed', false, 'scope'],
    ['scopes', false, null], ['grown', false, null], ['work done', false, null],
  ]);
});

test('module: a group word with progress, how much or behind; a per-group question is not a module question', () => {
  table([
    ['module progress', false, 'module'], ['which module is behind', false, 'module'], ['how much work in this module', false, 'module'], ['how far is the area', false, 'module'],
    ['which module is that', false, null], ['how is the team', false, null],
    ['progress in this area', false, 'module'], ['progress of the areas', false, 'module'], ['percent done in the component', false, 'module'], ['how is progress for teams', false, 'module'], ['progress of components', false, 'module'], ['progress of the team', false, 'module'], ['progress of modules', false, 'module'],
    ['progress per module', false, 'progress'], ['percent done by team', false, 'progress'], ['how much is done by team', false, 'progress'], ['progress for each area', false, 'progress'], ['progress for every component', false, 'progress'], ['progress for all modules', false, 'progress'], ['progress per teams', false, 'progress'], ['progress per areas', false, 'progress'], ['progress by components', false, 'progress'], ['progress by modules', false, 'progress'], ['progress by areas', false, 'progress'],
  ]);
});

test('progress: the words, how much and how far, the what-is-done forms, and the code guard', () => {
  table([
    ['what percent', false, 'progress'], ['percent', false, 'progress'], ['how is the progress', false, 'progress'], ['what is done', false, 'progress'], ["what's done", false, 'progress'], ['what is complete', false, 'progress'], ['what done', false, 'progress'],
    ['how are things done', false, 'progress'], ['how are things complete', false, 'progress'], ['how much is completed', false, 'progress'], ['how much is complete', false, 'progress'], ['how much is done', false, 'progress'],
    ['complete? how far', false, 'progress'], ['how much is that', false, null], ['how far', false, null], ['it is done', false, null], ['it is complete', false, null], ['completed', false, null],
    ['const done = 5 // percent', false, null], ['done = true percent', false, null], ['let complete percent', false, null], ['var done progress', false, null], ['const complete = 1 progress', false, null],
    ['how much? const done = 1', false, 'progress'], ['how much? let complete = 1', false, 'progress'], ['how much? var done', false, 'progress'], ['how much? done = 1', false, 'progress'],
    ['how much progress? const complete = 1', false, 'progress'],
    ['how many tickets', false, null],
  ]);
});

test('ticket: only with a key and only when nothing else matched', () => {
  table([['what about it', true, 'ticket'], ['what about it', false, null], ['when will it ship', true, 'eta'], ['what percent', true, 'progress'], ['scope creep', true, 'scope'], ['module progress', true, 'module']]);
});
