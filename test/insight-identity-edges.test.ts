// Edge cases of lib/insight/identity.ts: unusable identities, odd names, override targets that point at the same identity, external and keepSeparate refusals,
// union order, many shape candidates and people without a name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { identityKeyOf, namesAgree, resolveIdentities, slugOf } from '../lib/insight/identity.ts';
import type { IdentityObservation } from '../lib/insight/identity.ts';

const cfg = { domains: ['corp.example'] };
const obs = (system: IdentityObservation['system'], name: string, rest: Partial<IdentityObservation> = {}): IdentityObservation => ({ system, name, ...rest });

test('identityKeyOf spells the key as persons do, preferring id, login, email, then name, and is null when nothing usable is left', () => {
  assert.equal(identityKeyOf(obs('git', 'Ana', { email: 'A@X.example', login: 'AnaL', id: ' 7 ' })), 'git:7');
  assert.equal(identityKeyOf(obs('git', 'Ana', { email: 'A@X.example', login: 'AnaL' })), 'git:anal');
  assert.equal(identityKeyOf(obs('tracker', 'Ana', { email: 'A@X.example' })), 'tracker:a@x.example');
  assert.equal(identityKeyOf(obs('directory', ' Ana Torres ')), 'directory:ana torres');
  assert.equal(identityKeyOf(obs('git', 'unknown', { email: 'not an email', login: '  ', id: '' })), null);
  assert.equal(identityKeyOf({ system: 'git' } as never), null);
});

test('slugOf keeps something when nothing is left, and a single name never agrees with a different two-word name', () => {
  assert.equal(slugOf('!!! ???'), 'person');
  assert.equal(slugOf('Zoë Müller'), 'zoe-muller');
  assert.equal(namesAgree('Ana T', 'Pat Torres'), false);
  assert.equal(namesAgree('Ana T', 'Ana Torres'), false, 'the initial must come before the surname');
  assert.equal(namesAgree('T. Ana', 'Ana Torres'), true, 'either word of a full name can be read as the surname');
  assert.equal(namesAgree('Ana', 'Ana Torres'), false);
});

test('identities with no usable name, email, login or id are left out and counted per system, singular and plural, without commits needed', () => {
  const r = resolveIdentities([obs('git', 'unknown'), obs('git', 'null', { commits: 4 }), obs('tracker', 'n/a'), { system: 'directory' } as never, obs('git', 'Real Person', { email: 'rp@corp.example' })], {}, cfg);
  assert.equal(r.persons.length, 1);
  const texts = Object.fromEntries(r.openItems.map((i) => [i.subject, i.text]));
  assert.match(texts['identity-unusable:git'] ?? '', /^2 identities \(4 commits\) in git/);
  assert.match(texts['identity-unusable:tracker'] ?? '', /^1 identity \(0 commits\) in tracker/);
  assert.match(texts['identity-unusable:directory'] ?? '', /^1 identity /);
});

test('an identity without any name is shown by its key, and a name that was missing at run time is treated as no name', () => {
  const r = resolveIdentities([{ system: 'git', email: 'only@corp.example' } as never, obs('git', 'x', { login: 'kept' })], {}, cfg);
  assert.deepEqual(r.persons.map((p) => p.display_name).sort(), ['git:only@corp.example', 'x']);
});

test('a merge override whose two references are one identity records nothing, and unknown references are reported as gaps', () => {
  const r = resolveIdentities([obs('git', 'Ana Torres', { email: 'ana@corp.example' }), obs('git', 'Bo Lee', { email: 'bo@corp.example' })], { merge: [['ana torres', 'ana@corp.example'], ['nobody', 'ana torres']] }, cfg);
  assert.equal(r.persons.length, 2);
  assert.ok(r.openItems.some((i) => i.subject === 'override:merge:nobody'));
});

test('a declared merge across an external identity is refused as a conflict; a blocked inferred merge is silent; a blocked deterministic one is a conflict', () => {
  const people = [obs('git', 'Ana Torres', { email: 'ana@corp.example' }), obs('tracker', 'Ana Torres', { id: 'u1' }), obs('directory', 'Contractor', { email: 'c@vendor.example' })];
  const ext = resolveIdentities(people, { external: ['c@vendor.example'], merge: [['c@vendor.example', 'ana@corp.example']] }, cfg);
  assert.equal(ext.persons.length, 2);
  const conflict = ext.openItems.find((i) => i.class === 'conflict');
  assert.match(conflict?.text ?? '', /one of them is external/);
  const silent = resolveIdentities(people.slice(0, 2), { keepSeparate: [['ana@corp.example', 'u1']] }, cfg);
  assert.equal(silent.persons.length, 2);
  assert.deepEqual(silent.openItems, []);
  const loud = resolveIdentities([obs('git', 'A', { email: 'same@corp.example' }), obs('tracker', 'B', { email: 'same@corp.example' })], { keepSeparate: [['A', 'B']] }, cfg);
  assert.equal(loud.persons.length, 2);
  assert.match(loud.openItems[0]?.text ?? '', /an override keeps them separate/);
  assert.equal(loud.openItems.length, 1);
});

test('a smaller group joins into the larger one whichever side it is on, so the person keeps every identity', () => {
  const r = resolveIdentities([
    obs('git', 'Pat A', { login: 'shared-login' }),
    obs('tracker', 'Pat B', { login: 'shared-login', email: 'pb@corp.example' }),
    obs('directory', 'Pat C', { email: 'pb@corp.example' }),
  ], {}, cfg);
  assert.equal(r.persons.length, 1);
  assert.equal(r.persons[0]?.refs.length, 3);
  assert.deepEqual(r.persons[0]?.merges.map((m) => m.evidence).sort(), ['same_email', 'same_login']);
});

test('several email-only identities that fit one name by initial and surname are all linked, in a stable order', () => {
  const people = [obs('git', 'Ana Torres', { id: 'full' }), obs('git', 'x', { email: 'atorres@corp.example', id: 'e1' }), obs('tracker', 'y', { email: 'tana@corp.example', id: 'e2' }), obs('tracker', 'Ana Torres', { id: 'full2' })];
  const named = people.map((p) => (p.name === 'x' || p.name === 'y' ? obs(p.system, 'unknown', { ...(p.email === undefined ? {} : { email: p.email }), ...(p.id === undefined ? {} : { id: p.id }) }) : p));
  const a = resolveIdentities(named, {}, cfg), b = resolveIdentities([...named].reverse(), {}, cfg);
  assert.deepEqual(a, b);
  assert.equal(a.persons.length, 1);
  assert.ok(a.openItems.every((i) => i.class === 'unverified'));
});

test('three identities that all share one email are one person and the third link, already implied by the first two, is not recorded', () => {
  const r = resolveIdentities([obs('git', 'A', { email: 'all@corp.example', id: '1' }), obs('tracker', 'B', { email: 'all@corp.example', id: '2' }), obs('directory', 'C', { email: 'all@corp.example', id: '3' })], {}, cfg);
  assert.equal(r.persons.length, 1);
  assert.equal(r.persons[0]?.merges.length, 2);
});
