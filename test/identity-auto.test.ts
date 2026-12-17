// lib/identity.ts autoIdentities and the `auto` layer of resolve: a tracker display that is unambiguously one plan person is mapped with no question; anything
// that is not stays a question; what the owner confirmed always wins. Synthetic names only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { autoIdentities, emptyIdentityMap, resolve } from '../lib/identity.ts';

const people = [{ id: 'ana', name: 'Ana' }, { id: 'ben', name: 'Ben Cole' }, { id: 'carla', name: 'Carla Ruiz' }];

test('a display that is a person id or name maps; a first name shared by one plan person and one display maps', () => {
  const a = autoIdentities(['Ben Cole', 'Ana Diaz', 'Carla Ruiz'], people);
  assert.deepEqual(a, { 'jira:Ben Cole': 'ben', 'jira:Ana Diaz': 'ana', 'jira:Carla Ruiz': 'carla' });
});

test('two displays with one first name never map by first name; an exact name still does', () => {
  const a = autoIdentities(['Ana Diaz', 'Ana Lopez', 'Ben Cole'], people);
  assert.equal('jira:Ana Diaz' in a, false);
  assert.equal('jira:Ana Lopez' in a, false);
  assert.equal(a['jira:Ben Cole'], 'ben');
});

test('two plan people with one first name make the display ambiguous: no mapping', () => {
  assert.deepEqual(autoIdentities(['Dan Fox'], [{ id: 'dan-a', name: 'Dan Ash' }, { id: 'dan-b', name: 'Dan Bay' }]), {});
});

test('a person claimed by two displays is left out of both, a bot or an empty display is ignored, and no display fits nobody', () => {
  assert.deepEqual(autoIdentities(['Ben Cole', 'ben'], people), {}, 'the same person from two displays: a question');
  assert.deepEqual(autoIdentities(['renovate[bot]', '  ', 'Zed Unknown'], people), {});
  assert.deepEqual(autoIdentities([], people), {});
});

test('resolve reads the auto layer for any alias, and what the owner confirmed wins over it', () => {
  const auto = autoIdentities(['Ana Diaz'], people);
  const map = { ...emptyIdentityMap(), auto };
  assert.equal(resolve(map, 'jira:Ana Diaz', 'Ana Diaz'), 'ana');
  assert.equal(resolve(map, 'jira:eco:Ana Diaz', 'Ana Diaz'), 'ana', 'an alias of the provider reads the alias-free key');
  assert.equal(resolve(map, 'git:Ana Diaz'), null, 'a git author is not a tracker display');
  const owned = { ...map, byRef: { 'jira:Ana Diaz': 'carla' } };
  assert.equal(resolve(owned, 'jira:Ana Diaz', 'Ana Diaz'), 'carla');
  assert.equal(resolve(emptyIdentityMap(), 'jira:Ana Diaz', 'Ana Diaz'), null, 'no auto layer: unchanged behaviour');
});
