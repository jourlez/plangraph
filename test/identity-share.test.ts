// check: a warning when one person holds more than a set share of the names or commits in the history (a sign of a wrong identity merge).
import test from 'node:test';
import assert from 'node:assert/strict';
import { shareWarnings } from '../lib/insight/share.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { makeWorld } from './helpers/world.ts';

const SEEN = '2026-12-01T00:00:00.000Z';
const person = (n: number | string, aliases: string[] = [], extra: Record<string, unknown> = {}) => ({ v: 1, kind: 'person', id: `person:p${n}`, src: { system: 'plangraph' }, display_name: `Person ${n}`, aliases, bot: false, ...extra });
const repo = (id: string, counts: Record<string, number>) => ({ v: 1, kind: 'repo', id, src: { system: 'git' }, host: 'git.example', name: id, contributors: Object.entries(counts).map(([p, commits]) => ({ person: `person:${p}`, commits })) });
const ten = Array.from({ length: 10 }, (_, i) => person(i));
const others = Object.fromEntries(ten.slice(1).map((_, i) => [`p${i + 1}`, 5]));

test('one person over the share of commits or of names is named with the numbers', () => {
  const persons = [person(0, Array.from({ length: 9 }, (_, i) => `Alias ${i}`)), ...ten.slice(1)];
  const lines = shareWarnings(persons, [repo('git.example/a', { p0: 30, ...others }), repo('git.example/b', { p0: 30 })]);
  assert.deepEqual(lines, [
    'PERSON_SHARE person:p0 holds 60 of 105 commits (57%, over 25%): check the merges of this person (docs/INSIGHT.md)',
    'PERSON_SHARE person:p0 holds 10 of 19 names (53%, over 25%): check the merges of this person (docs/INSIGHT.md)',
  ]);
});

test('no warning for a small team, a few names, a bot, a removed row or a higher limit', () => {
  assert.deepEqual(shareWarnings([person(0), person(1)], [repo('git.example/a', { p0: 99, p1: 1 })]), [], 'one of two people may well have most commits');
  assert.deepEqual(shareWarnings([person(0, ['b', 'c']), ...ten.slice(1)], []), [], 'three names are not many');
  assert.deepEqual(shareWarnings([person(0, [], { bot: true }), ...ten.slice(1)], [repo('git.example/a', { p0: 99, ...others })]), []);
  assert.deepEqual(shareWarnings([person(0, [], { gone: SEEN }), ...ten.slice(1), person(10)], [repo('git.example/a', { p0: 99, ...others })]), []);
  assert.deepEqual(shareWarnings(ten, [repo('git.example/a', { p0: 99, ...others })], 0.9), []);
  assert.deepEqual(shareWarnings(ten, [repo('git.example/a', { p0: 15, ...others })]), [], 'exactly the share is not over it');
});

test('identity.max_share is a number above 0 and at most 1', () => {
  assert.deepEqual(parseSourcesConfig({ identity: { max_share: 0.5 } }).problems, []);
  assert.match(parseSourcesConfig({ identity: { max_share: 2 } }).problems.join(), /identity\.max_share/);
  assert.match(parseSourcesConfig({ identity: { max_share: '0.5' } }).problems.join(), /identity\.max_share/);
});

test('check prints the warning and still exits 0; identity.max_share raises the limit', async () => {
  for (const [identity, warned] of [[undefined, true], [{ max_share: 0.99 }, false]] as const) {
    const w = await makeWorld({ tickets: [{ key: 'A-1', sp: 1 }], ...(identity ? { config: { identity } } : {}) });
    writeHistoryRows(w.dir, 'person', ten, { seen: SEEN });
    writeHistoryRows(w.dir, 'repo', [repo('git.example/a', { p0: 99, ...others })], { seen: SEEN });
    assert.equal((await w.run(['maintain', 'build'])).code, 0);
    const r = await w.run(['check']), t = [...r.out, ...r.err].join('\n');
    assert.equal(r.code, 0, t);
    assert.equal(/warning: PERSON_SHARE person:p0 holds 99 of 144 commits/.test(t), warned, t);
  }
});
