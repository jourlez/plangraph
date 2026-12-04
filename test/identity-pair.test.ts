// lib/identity.ts pairObserved: derive the people of a repository from what the trackers and git show, with no plan people to match against.
// Rules under test: exact normalised name (case, accents, punctuation, word order), then first and last name only when that pairing is unique;
// a pairing that is not unique is never guessed (the names stay separate).
import test from 'node:test';
import assert from 'node:assert/strict';
import { normName, pairObserved } from '../lib/identity.ts';

const o = (ref: string, display: string) => ({ ref, display });

test('normName ignores case, accents, punctuation and word order', () => {
  assert.equal(normName('Josué  Rojas'), normName('rojas, JOSUE'));
  assert.equal(normName('Ana-María O’Neil'), normName('o neil ana maria'));
  assert.notEqual(normName('Ana Rojas'), normName('Ana Rojas Mora'));
  assert.equal(normName('   '), '');
});

test('the same name in Jira and git is one person with both refs', () => {
  const g = pairObserved([o('jira:eco:Gabriel Carranza', 'Gabriel Carranza'), o('git:aaaa', 'gabriel carranza'), o('git:bbbb', 'Gabriel Carranza')]);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0]?.refs, ['git:aaaa', 'git:bbbb', 'jira:eco:Gabriel Carranza']);
  assert.equal(g[0]?.conf, 'name');
  assert.equal(g[0]?.name, 'Gabriel Carranza');
});

test('first and last name pair a longer and a shorter spelling when nobody else fits', () => {
  const g = pairObserved([o('jira:eco:Josue Rojas Mora', 'Josue Rojas Mora'), o('git:cccc', 'Josue Rojas')]);
  assert.equal(g.length, 1);
  assert.equal(g[0]?.conf, 'parts');
});

test('a spelling that fits two people is not guessed', () => {
  const g = pairObserved([o('jira:eco:Josue Rojas Mora', 'Josue Rojas Mora'), o('jira:eco:Josue Rojas Diaz', 'Josue Rojas Diaz'), o('git:cccc', 'Josue Rojas')]);
  assert.equal(g.length, 3);
});

test('different people stay separate and a first name alone never pairs', () => {
  const g = pairObserved([o('jira:eco:Nalyd Costa', 'Nalyd Costa'), o('git:dddd', 'dylanpersonguy'), o('git:eeee', 'Nalyd')]);
  assert.equal(g.length, 3);
});

test('person ids are the first name when unique, else the full name, and are lowercase ascii slugs', () => {
  const g = pairObserved([o('jira:eco:Ana Perez', 'Ana Perez'), o('jira:eco:Ana Gomez', 'Ana Gomez'), o('jira:eco:Zoë Li', 'Zoë Li')]);
  assert.deepEqual(g.map((x) => x.id).sort(), ['ana-gomez', 'ana-perez', 'zoe']);
});

test('empty and blank displays are ignored; the result is sorted by name', () => {
  const g = pairObserved([o('git:ffff', ''), o('git:gggg', '  '), o('jira:eco:Bo', 'Bo'), o('jira:eco:Al', 'Al')]);
  assert.deepEqual(g.map((x) => x.name), ['Al', 'Bo']);
});

test('automation authors (a name ending in [bot]) are never people', () => {
  const g = pairObserved([o('git:aaaa', 'dependabot[bot]'), o('git:bbbb', 'github-actions[bot]'), o('jira:eco:Al', 'Al')]);
  assert.deepEqual(g.map((x) => x.name), ['Al']);
});
