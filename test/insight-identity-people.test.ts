// lib/insight/identity.ts: names alone must not join two different people (role labels, shared mailboxes, a bot mailbox that also commits as a person).
import test from 'node:test';
import assert from 'node:assert/strict';
import { namesAgree, resolveIdentities } from '../lib/insight/identity.ts';
import type { IdentityObservation, Person } from '../lib/insight/identity.ts';

const cfg = { domains: ['acme.example', 'acme-mail.example'] };
const git = (name: string, email: string): IdentityObservation => ({ system: 'git', name, email });
const together = (ps: Person[], a: string, b: string): boolean => ps.some((p) => p.refs.includes(`git:${a}`) && p.refs.includes(`git:${b}`));
const mixed = (r: ReturnType<typeof resolveIdentities>): string[] => r.openItems.filter((o) => o.subject.startsWith('identity-mixed:')).map((o) => o.subject);

test('an initial agrees only when it comes before the surname', () => {
  assert.equal(namesAgree('A. Torres', 'Ana Torres'), true);
  assert.equal(namesAgree('Torres, A.', 'Ana Torres'), true);
  assert.equal(namesAgree('Torres A', 'Ana Torres'), false);
  assert.equal(namesAgree('Rui A', 'Ana Rui'), false);
});

test('a role word is never a surname, and a number is never an initial', () => {
  assert.equal(namesAgree('AI Dev 1', 'Dev A'), false);
  assert.equal(namesAgree('A. Dev', 'Ana Dev'), false);
  assert.equal(namesAgree('AI Dev 1', 'AI Dev 2'), false);
  assert.equal(namesAgree('Worker 7', 'Worker 8'), false);
  assert.equal(namesAgree('Ana Dev', 'Dev, Ana'), true, 'a full name stays a name, whatever the surname');
});

test('a numbered role label links nobody by name, also when two identities carry the same one', () => {
  const r = resolveIdentities([git('Developer 6', 'a@x.example'), git('Developer 6', 'b@y.example')]);
  assert.equal(r.persons.length, 2);
});

test('an identity that carries two different people links nobody by name, and is listed', () => {
  const r = resolveIdentities([
    git('Ana Torres', 'shared@x.example'), git('Wei Chen', 'shared@x.example'),
    git('Ana Torres', 'ana@y.example'), git('Wei Chen', 'wei@y.example'),
  ]);
  assert.equal(r.persons.length, 3);
  assert.deepEqual(mixed(r), ['identity-mixed:git:shared@x.example']);
  const item = r.openItems.find((o) => o.subject.startsWith('identity-mixed:'))!;
  assert.equal(item.class, 'unverified');
  assert.match(item.text, /Ana Torres.*Wei Chen/);
});

test('a bot mailbox that also commits under a person name stays apart from that person', () => {
  const r = resolveIdentities([git('ai dev', 'qa@acme.example'), git('Ana Torres', 'qa@acme.example'), git('Ana Torres', 'ana@acme.example')], {}, cfg);
  assert.equal(together(r.persons, 'qa@acme.example', 'ana@acme.example'), false);
});

test('a mixed identity still merges by email, and an override about it closes the item', () => {
  const obs = [git('Ana Torres', 'ana@acme.example'), git('Lane Sync', 'ana@acme.example'), git('A. Torres', 'ana@acme-mail.example')];
  const r = resolveIdentities(obs, {}, cfg);
  assert.equal(together(r.persons, 'ana@acme.example', 'ana@acme-mail.example'), true);
  assert.deepEqual(mixed(r), ['identity-mixed:git:ana@acme.example']);
  assert.deepEqual(mixed(resolveIdentities(obs, { bot: ['ana@acme.example'] }, cfg)), []);
});

test('the email shape of a first initial and a surname does not attach to a mixed identity', () => {
  const r = resolveIdentities([git('Ana Torres', 'shared@acme.example'), git('Dara Novak', 'shared@acme.example'), git('x', 'dnovak@acme.example')], {}, cfg);
  assert.equal(r.persons.length, 2);
});

test('variants of one name are not two people', () => {
  for (const [a, b] of [['Ana Torres', 'Ana Torres II'], ['Ana Torres', 'Ana Vega Torres'], ['Ana Torres', 'ana.torres'], ['Alex Novak', 'Alexander Novak'], ['Ana Torres', 'A. Torres'],
    ['Ana Torres', 'ana-acme'], ['Ana Torres', 'ana@acme.example'], ['Ana Torres', 'ACME\\ana.torres'], ['Ana Torres', 'Developer 6 (Ana)']] as const) {
    assert.deepEqual(mixed(resolveIdentities([git(a, 'ana@acme.example'), git(b, 'ana@acme.example')], {}, cfg)), [], `${a} / ${b}`);
  }
});

test('an identity with a real name is linked by it, not by its handle', () => {
  const r = resolveIdentities([git('Ana Torres', 'a@x.example'), git('build-box', 'a@x.example'), git('Wei Chen', 'w@x.example'), git('build-box', 'w@x.example')]);
  assert.equal(r.persons.length, 2);
});
