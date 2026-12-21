// check --conformance: no rules, a green plan, and a broken one with its violations and exit code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.ts';

const tickets = [
  { key: 'sp:a/1', epic: 'sp:a', sp: 3, owner: 'ana', sprint: 1, files: ['src/a.ts'] },
  { key: 'sp:a/2', epic: 'sp:a', sp: 9, owner: 'ana', sprint: 1 },
];

test('check --conformance: no section means no rules and exit 0', async () => {
  const w = await makeWorld({ tickets, epics: ['sp:a'] });
  const r = await w.run(['check', '--conformance']);
  assert.equal(r.code, 0);
  assert.match(r.out.join('\n'), /no rules/);
});

test('check --conformance: a broken rule is listed with what it proves and exits 1; --all refuses to mix', async () => {
  const w = await makeWorld({ tickets, epics: ['sp:a'], config: { conformance: { max_points: 8, files: true, titles: { verbs: ['add'] } } } });
  const r = await w.run(['check', '--conformance']), t = r.out.join('\n');
  assert.equal(r.code, 1, t);
  assert.match(t, /FAIL max_points: 1 violation/);
  assert.match(t, /sp:a\/2: 9 points/);
  assert.match(t, /FAIL files: 1 violation/);
  assert.match(t, /Cannot prove: that a title is clear/);
  assert.equal((await w.run(['check', '--conformance', '--drift'])).code, 2);
  assert.equal((await w.run(['check', '--conformance', '--json'])).code, 1);
});

test('check --conformance: an unknown rule name is a usage error', async () => {
  const w = await makeWorld({ tickets, epics: ['sp:a'], config: { conformance: { nope: true } } });
  assert.equal((await w.run(['check', '--conformance'])).code, 2);
});
