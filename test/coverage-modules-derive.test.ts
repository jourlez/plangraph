// deriveModules and commitFacts on awkward inputs: damaged manifests, workspaces written as an object, a commit log with a bad record or no end mark, and a
// directory layout whose modules share a prefix. Pure functions; asserted on the derived ids and facts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveModules } from '../lib/modules/derive.ts';
import { commitFacts, filesByKey } from '../lib/modules/evidence.ts';

const people = new Set<string>();

test('a damaged root manifest yields no workspace modules; workspaces as {"packages": [...]} are read', () => {
  const broken = deriveModules({ repo: 'repo:r', paths: ['package.json', 'apps/web/package.json', 'apps/web/a.ts'], manifests: new Map([['package.json', '{not json'], ['apps/web/package.json', '{"name":"web"}']]), people });
  assert.deepEqual(broken.map((m) => m.id), ['mod:apps-web']);
  const object = deriveModules({
    repo: 'repo:r', paths: ['package.json', 'tools/cli/package.json', 'tools/cli/a.ts'],
    manifests: new Map([['package.json', JSON.stringify({ workspaces: { packages: ['tools/*'] } })], ['tools/cli/package.json', '{"name":"cli"}']]), people,
  });
  assert.deepEqual(object.map((m) => m.id), ['mod:tools-cli']);
  assert.ok(object.every((m) => m.conf === 'high' || m.conf === 'medium' || m.conf === 'low'));
});

test('the same input derives the same rows in id order, whatever the order of the paths', () => {
  const paths = ['packages/b/package.json', 'packages/a/package.json', 'packages/a/x.ts', 'packages/b/y.ts'];
  const manifests = new Map([['packages/a/package.json', '{}'], ['packages/b/package.json', '{}']]);
  const one = deriveModules({ repo: 'repo:r', paths, manifests, people }), two = deriveModules({ repo: 'repo:r', paths: [...paths].reverse(), manifests, people });
  assert.deepEqual(one.map((m) => m.id), ['mod:packages-a', 'mod:packages-b']);
  assert.deepEqual(two, one);
});

test('commitFacts: a record with a bad hash or no end mark is skipped, keys are unique and at most five per commit', () => {
  const rec = (sha: string, subject: string, body: string, files: string[], end = '\x1d') => `\x1e${sha}\x1f2026-12-01T00:00:00Z\x1f${subject}\x1f${body}${end}\n${files.join('\n')}\n`;
  const log = rec('abcdef1', 'ECO-1 start ECO-1 again', 'ECO-2 ECO-3 ECO-4 ECO-5 ECO-6', ['a.ts']) + rec('nothex!', 'ECO-9 bad', '', ['b.ts']) + rec('abcdef2', 'ECO-7 no end', '', ['c.ts'], '');
  const facts = commitFacts(log);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0]?.keys, ['ECO-1', 'ECO-2', 'ECO-3', 'ECO-4', 'ECO-5']);
  assert.deepEqual(facts[0]?.files, ['a.ts']);
  const by = filesByKey(facts);
  assert.deepEqual(by.get('ECO-1'), ['a.ts']);
  assert.equal(by.has('ECO-9'), false);
});
