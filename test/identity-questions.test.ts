// identityQuestions: what setup takeover asks the owner about people. Existing plan people get confirm / pick / add questions per ref; a repository that
// names no people gets one question per derived person (Jira and git paired by name). A name is never part of the command text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { identityQuestions } from '../lib/identity.ts';

const o = (ref: string, display: string) => ({ ref, display });
const none = { version: 1 as const, byRef: {} };

test('a confirmed-by-name match keeps the old confirm wording', () => {
  const q = identityQuestions([o('jira:a:Ana Lopez', 'Ana Lopez')], [{ id: 'ana', name: 'Ana Lopez' }], none);
  assert.deepEqual(q, [{ id: 'identity:jira:a:Ana Lopez', text: 'confirm jira:a:Ana Lopez is ana (exact, name): plangraph record link person REF PERSON' }]);
});

test('with no plan people, one question per derived person: id, name, confidence and every ref', () => {
  const q = identityQuestions([o('jira:eco:Alex Rivera', 'Alex Rivera'), o('git:1111111111111111', 'alex rivera'), o('jira:eco:Sam Ortiz', 'Sam Ortiz')], [], none);
  assert.equal(q.length, 2);
  assert.deepEqual(q.map((x) => x.id), ['identity:jira:eco:Sam Ortiz', 'identity:person:alex']); // sorted by id
  assert.equal(q[1]?.text, 'add person alex (Alex Rivera, name) with git:1111111111111111 jira:eco:Alex Rivera: plangraph record link person REF alex --name NAME, once per ref');
  assert.match(q[0]?.text ?? '', /^jira:eco:Sam Ortiz matches no plan person: add it with plangraph record link person REF ID --name NAME, or map it with plangraph record link person REF PERSON/);
});

test('refs already mapped are not asked again, and a quote or newline in a name cannot break out of the line', () => {
  const q = identityQuestions([o('jira:a:Ana', 'Ana'), o('git:2222222222222222', 'Ana "x"\nrm -rf /')], [], { version: 1, byRef: { 'jira:a:Ana': 'ana' } });
  assert.equal(q.length, 1);
  assert.ok(!/\n/.test(q[0]?.text ?? ''));
  assert.match(q[0]?.text ?? '', /^add person /);
});
