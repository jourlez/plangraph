// lib/insight/identity.ts: people from git authors, tracker users and directory accounts, with the class and evidence of every merge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { namesAgree, resolveIdentities } from '../lib/insight/identity.ts';
import type { IdentityObservation, IdentityOverrides, Person } from '../lib/insight/identity.ts';
import { openItemId } from '../lib/insight/openitems.ts';
import { PEOPLE, simulateRepo } from './helpers/acme.ts';

const DOMAINS = ['acme.example', 'acme-mail.example'];
const cfg = { domains: DOMAINS };
const git = (name: string, email?: string, commits = 1): IdentityObservation => ({ system: 'git', name, ...(email ? { email } : {}), commits });
const tracker = (name: string, email: string | undefined, id: string): IdentityObservation => ({ system: 'tracker', name, ...(email ? { email } : {}), id });
const names = (p: Person): string[] => [p.display_name, ...p.aliases].sort();
const byName = (ps: Person[], n: string): Person => ps.find((p) => p.display_name === n || p.aliases.includes(n))!;

// ------------------------------------------------------------------------------------------------ names
test('namesAgree: case, diacritics, order, "Last, First", middle initials, first-name initial, nicknames', () => {
  assert.equal(namesAgree('ANA TORRES', 'ana torres'), true);
  assert.equal(namesAgree('José Núñez', 'Jose Nunez'), true);
  assert.equal(namesAgree('Chen Wei', 'Wei Chen'), true);
  assert.equal(namesAgree('Torres, Ana', 'Ana Torres'), true);
  assert.equal(namesAgree('Ana M. Torres', 'Ana Torres'), true);
  assert.equal(namesAgree('A. Torres', 'Ana Torres'), true);
  assert.equal(namesAgree('Bob Jones', 'Robert Jones'), true);
  assert.equal(namesAgree('Ana Torres (contractor)', 'Ana Torres'), true);
});

test('namesAgree: different people, single names and bare initials do not agree', () => {
  assert.equal(namesAgree('Ana Torres', 'Alan Torres'), false);
  assert.equal(namesAgree('A. Torres', 'Alan Torres'), true, 'an initial cannot tell Ana from Alan: it agrees with both, the human confirms');
  assert.equal(namesAgree('B. Torres', 'Ana Torres'), false);
  assert.equal(namesAgree('Ana', 'Ana'), false);
  assert.equal(namesAgree('Ana Torres', 'Ana Maria Torres'), false);
  assert.equal(namesAgree('', ''), false);
  assert.equal(namesAgree('Bob Jones', 'Bobby Smith'), false);
});

test('namesAgree: a caller-supplied nickname table replaces the default', () => {
  assert.equal(namesAgree('Pepe Diaz', 'Jose Diaz'), false);
  assert.equal(namesAgree('Pepe Diaz', 'Jose Diaz', { pepe: 'jose' }), true);
  assert.equal(namesAgree('Bob Jones', 'Robert Jones', {}), false);
});

// ------------------------------------------------------------------------------------------------ deterministic
test('the same email across systems merges deterministically with that evidence', () => {
  const r = resolveIdentities([git('A. Dev', 'dev@acme.example', 3), tracker('Alex Developer', 'DEV@acme.example', 'u1')], {}, cfg);
  assert.equal(r.persons.length, 1);
  assert.deepEqual(r.persons[0]!.merges.map((m) => [m.class, m.evidence]), [['deterministic', 'same_email']]);
  assert.deepEqual(r.openItems, []);
});

test('the same local part across the organization domains merges deterministically', () => {
  const r = resolveIdentities([git('x', 'sam@acme.example'), git('y', 'sam@acme-mail.example')], {}, cfg);
  assert.deepEqual(r.persons.map((p) => p.merges.map((m) => [m.class, m.evidence])), [[['deterministic', 'email_local_part']]]);
});

test('a local part is not matched across a domain that is not the organization\'s, or by a +tag-stripped lookalike of a stranger', () => {
  assert.equal(resolveIdentities([git('x', 'sam@acme.example'), git('y', 'sam@gmail.example')], {}, cfg).persons.length, 2);
  assert.equal(resolveIdentities([git('x', 'sam@acme.example'), git('y', 'sam@acme.example.evil')], {}, cfg).persons.length, 2);
  assert.equal(resolveIdentities([git('x', 'sam+work@acme.example'), git('y', 'sam@acme-mail.example')], {}, cfg).persons.length, 1);
});

test('with no domains configured only the same email merges', () => {
  assert.equal(resolveIdentities([git('x', 'sam@acme.example'), git('y', 'sam@acme-mail.example')]).persons.length, 2);
  assert.equal(resolveIdentities([git('x', 'sam@acme.example'), tracker('y', 'sam@acme.example', '1')]).persons.length, 1);
});

test('shared mailboxes (noreply, admin and the like) never merge anyone', () => {
  const r = resolveIdentities([git('One Person', 'noreply@acme.example'), tracker('Two Other', 'noreply@acme.example', 'u1'), { system: 'directory', name: 'Three Third', email: 'noreply@acme-mail.example', id: 'u2' }], {}, cfg);
  assert.equal(r.persons.length, 3);
});

test('the same login merges deterministically', () => {
  const r = resolveIdentities([{ system: 'git', name: 'a', login: 'JDoe' }, { system: 'directory', name: 'b', login: 'jdoe' }]);
  assert.deepEqual(r.persons.map((p) => p.merges.map((m) => [m.class, m.evidence])), [[['deterministic', 'same_login']]]);
});

// ------------------------------------------------------------------------------------------------ inferred
test('names that agree merge as inferred and every such merge is also an open item', () => {
  const r = resolveIdentities([tracker('Chen Wei', 'chen.wei@acme.example', 'c1'), git('Wei Chen', 'cwei@acme-mail.example', 3)], {}, cfg);
  assert.equal(r.persons.length, 1);
  const m = r.persons[0]!.merges[0]!;
  assert.deepEqual([m.class, m.evidence], ['inferred', 'name_match']);
  assert.equal(r.openItems.length, 1);
  assert.deepEqual([r.openItems[0]!.class, r.openItems[0]!.needs], ['unverified', 'human confirmation']);
  assert.equal(r.openItems[0]!.subject, `identity-merge:${m.a}~${m.b}`);
  assert.match(r.openItems[0]!.text, /Chen Wei.*Wei Chen|Wei Chen.*Chen Wei/);
  assert.match(openItemId(r.openItems[0]!.class, r.openItems[0]!.subject), /^oi-unverified-/);
});

test('an email that is first initial plus surname of a name merges as inferred, only when the email side has no full name of its own', () => {
  const r = resolveIdentities([tracker('Dara Novak', 'dara.novak@acme.example', 'd'), git('undefined', 'dnovak@acme-mail.example', 3)], {}, cfg);
  assert.deepEqual(r.persons.map((p) => p.merges.map((m) => [m.class, m.evidence])), [[['inferred', 'email_initial_surname']]]);
  const other = resolveIdentities([tracker('Dara Novak', 'dara.novak@acme.example', 'd'), git('Dan Kowalski', 'dnovak@acme-mail.example', 3)], {}, cfg);
  assert.equal(other.persons.length, 2);
});

test('single-token names never merge', () => {
  assert.equal(resolveIdentities([git('ana'), git('Ana')]).persons.length, 1, 'same key is one identity');
  assert.equal(resolveIdentities([git('ana', 'a1@x.example'), git('Ana', 'a2@x.example')]).persons.length, 2);
});

test('a merge that is only implied through others is not listed twice', () => {
  const r = resolveIdentities([git('Ana Torres', 'a1@x.example'), git('Torres, Ana', 'a2@x.example'), git('ANA TORRES', 'a3@x.example')]);
  assert.equal(r.persons.length, 1);
  assert.equal(r.persons[0]!.merges.length, 2);
  assert.equal(r.openItems.length, 2);
});

// ------------------------------------------------------------------------------------------------ declared and keepSeparate
test('a declared merge joins identities nothing else links, as class declared', () => {
  const ov: IdentityOverrides = { merge: [['pedro@x.example', 'Peter Different']] };
  const r = resolveIdentities([git('Pedro Cruz', 'pedro@x.example'), git('Peter Different', 'pd@y.example')], ov);
  assert.deepEqual(r.persons.map((p) => p.merges.map((m) => [m.class, m.evidence])), [[['declared', 'override']]]);
  assert.deepEqual(r.openItems, []);
});

test('keepSeparate is never overridden: not by names, not by the same email, and a deterministic block is reported as a conflict', () => {
  const obs = [git('Ana Torres', 'a1@x.example'), git('Torres, Ana', 'a2@x.example')];
  const r = resolveIdentities(obs, { keepSeparate: [['a1@x.example', 'a2@x.example']] });
  assert.equal(r.persons.length, 2);
  assert.deepEqual(r.openItems, [], 'an inferred merge the human already refused is silent');
  const det = resolveIdentities([git('One', 'same@x.example'), tracker('Two', 'same@x.example', 'u2')], { keepSeparate: [['git:same@x.example', 'tracker:u2']] });
  assert.equal(det.persons.length, 2);
  assert.deepEqual(det.openItems.map((o) => o.class), ['conflict']);
});

test('keepSeparate holds through a chain: A~B joins, then B~C would put A and C together, so it is refused', () => {
  const r = resolveIdentities([git('Ana Torres', 'a@x.example'), git('Torres, Ana', 'b@x.example'), git('Ana Q. Torres', 'c@x.example')], { keepSeparate: [['a@x.example', 'c@x.example']] });
  assert.deepEqual(r.persons.map((p) => p.refs).sort(), [['git:a@x.example', 'git:b@x.example'], ['git:c@x.example']]);
  assert.deepEqual(r.openItems.map((o) => o.class), ['unverified']);
});

test('a declared merge against keepSeparate is refused with a conflict item', () => {
  const r = resolveIdentities([git('A One', 'a@x.example'), git('B Two', 'b@x.example')], { merge: [['a@x.example', 'b@x.example']], keepSeparate: [['a@x.example', 'b@x.example']] });
  assert.equal(r.persons.length, 2);
  assert.deepEqual(r.openItems.map((o) => o.class), ['conflict']);
});

test('an override that names no known identity is a gap item, not an error', () => {
  const r = resolveIdentities([git('A One', 'a@x.example')], { merge: [['a@x.example', 'nobody@x.example']], external: ['ghost'] });
  assert.equal(r.persons.length, 1);
  assert.deepEqual(r.openItems.map((o) => [o.class, o.subject]), [['gap', 'override:external:ghost'], ['gap', 'override:merge:nobody@x.example']]);
});

// ------------------------------------------------------------------------------------------------ external and bots
test('an external identity is never merged with a non-external one (not by email, not by name), merges only deterministically with another external, and owns nothing', () => {
  const r = resolveIdentities([git('Pat Vendor', 'pat@vendor.example', 2), tracker('Pat Vendor', 'pat@vendor.example', 'p1'), git('Pat Vendor', 'p2@vendor.example'), git('Pat Q. Vendor', 'p3@vendor.example')], { external: ['git:pat@vendor.example', 'p3@vendor.example'] });
  const ext = r.persons.filter((p) => p.external);
  assert.deepEqual(ext.map((p) => p.refs), [['git:p3@vendor.example'], ['git:pat@vendor.example']], 'by name alone two externals stay apart');
  assert.equal(ext.every((p) => !p.ownership), true);
  assert.deepEqual(r.persons.filter((p) => !p.external).map((p) => [p.refs, p.ownership]), [[['git:p2@vendor.example', 'tracker:p1'], true]], 'the tracker Pat has the same email as the external one but is not marked');
  assert.deepEqual(r.openItems.map((o) => o.class), ['unverified'], 'only the merge of the two non-external identities is unconfirmed');
  const both = resolveIdentities([git('Pat Vendor', 'pat@vendor.example', 2), tracker('Pat Vendor', 'pat@vendor.example', 'p1')], { external: ['pat@vendor.example'] });
  assert.deepEqual(both.persons.map((p) => [p.external, p.refs.length]), [[true, 2]]);
});

test('bots: patterns on name, login or email local part; the flag on the observation; the override list', () => {
  const r = resolveIdentities([git('acme-ci[bot]', 'ci@x.example'), git('Dependabot', 'd@x.example'), { system: 'git', name: 'Build', email: 'b@x.example', bot: true }, git('Human One', 'h@x.example'), git('Renamed Thing', 'r@x.example'), { system: 'git', name: 'Svc', login: 'release-bot' }], { bot: ['r@x.example'] });
  assert.deepEqual(r.persons.filter((p) => p.bot).map((p) => p.display_name).sort(), ['Build', 'Dependabot', 'Renamed Thing', 'Svc', 'acme-ci[bot]']);
  assert.equal(r.persons.find((p) => p.display_name === 'Human One')!.bot, false);
  assert.equal(r.persons.every((p) => p.ownership === !p.bot), true);
});

test('a bot never merges with a human by name or login; two identities of one bot merge by email', () => {
  const r = resolveIdentities([git('Release Bot', 'rb@x.example'), tracker('Release Bot', 'rb@x.example', 'app1'), git('Release Bot', 'human@x.example')], { bot: ['rb@x.example'] });
  assert.equal(r.persons.length, 2);
  assert.deepEqual(r.persons.map((p) => [p.bot, p.refs.length]).sort(), [[false, 1], [true, 2]]);
});

test('custom bot patterns replace the default; an unsafe pattern is refused', () => {
  const r = resolveIdentities([git('robo-7', 'r@x.example'), git('acme-ci[bot]', 'c@x.example')], {}, { botPatterns: ['^robo-'] });
  assert.deepEqual(r.persons.map((p) => [p.display_name, p.bot]), [['acme-ci[bot]', false], ['robo-7', true]]);
  assert.throws(() => resolveIdentities([git('x')], {}, { botPatterns: ['(a+)+$'] }), /pattern/);
});

// ------------------------------------------------------------------------------------------------ person rows
test('a person row: stable slug, display name (tracker first), aliases, identifiers sorted, commit total', () => {
  const r = resolveIdentities([git('A Torres', 'a@x.example', 5), tracker('Ana Torres', 'a@x.example', 'acct-1'), git('Ana M. Torres', 'at@y.example', 2)]);
  assert.equal(r.persons.length, 1);
  const p = r.persons[0]!;
  assert.deepEqual([p.id, p.display_name, p.aliases, p.commits], ['ana-torres', 'Ana Torres', ['A Torres', 'Ana M. Torres'], 7]);
  assert.deepEqual(p.identifiers, [{ system: 'git', id_kind: 'email', value: 'a@x.example' }, { system: 'git', id_kind: 'email', value: 'at@y.example' }, { system: 'tracker', id_kind: 'email', value: 'a@x.example' }, { system: 'tracker', id_kind: 'id', value: 'acct-1' }]);
  assert.deepEqual(p.refs, ['git:a@x.example', 'git:at@y.example', 'tracker:acct-1']);
});

test('without a tracker name the display name is the one with most commits, then the first in order', () => {
  const r = resolveIdentities([git('Ana M. Torres', 'at@y.example', 2), git('Ana Torres', 'a@x.example', 9)]);
  assert.equal(r.persons[0]!.display_name, 'Ana Torres');
});

test('two different people with the same name get distinct slugs, deterministic', () => {
  const r = resolveIdentities([git('Sam Lee', 's1@a.example'), git('Sam Lee', 's2@b.example')], { keepSeparate: [['s1@a.example', 's2@b.example']] });
  assert.deepEqual(r.persons.map((p) => p.id), ['sam-lee', 'sam-lee-2']);
  assert.deepEqual(r.persons.map((p) => p.refs[0]), ['git:s1@a.example', 'git:s2@b.example']);
});

test('observations of one identity are one: counts add up and names are aliases', () => {
  const r = resolveIdentities([git('Ana Torres', 'a@x.example', 3), git('A. Torres', 'A@x.example', 4)]);
  assert.equal(r.persons.length, 1);
  assert.deepEqual([r.persons[0]!.commits, r.persons[0]!.merges.length], [7, 0]);
});

test('an identity with no usable name, email, login or id is dropped and counted in one gap item', () => {
  const r = resolveIdentities([git('undefined', 'undefined', 2), git('', undefined, 1), git('Ana Torres', 'a@x.example')]);
  assert.equal(r.persons.length, 1);
  assert.deepEqual(r.openItems.map((o) => [o.class, o.subject]), [['gap', 'identity-unusable:git']]);
  assert.match(r.openItems[0]!.text, /2 identities.*3 commits/);
});

test('a bucket of more than 50 identities on one email is chained, not paired, and reported as a limit', () => {
  const obs: IdentityObservation[] = Array.from({ length: 60 }, (_, i) => ({ system: 'git', name: `n${i}`, login: `l${i}`, email: 'team@x.example' }));
  const r = resolveIdentities(obs, {}, { genericLocalParts: [] });
  assert.equal(r.persons.length, 1);
  assert.ok(r.openItems.some((o) => o.class === 'limit'));
});

test('output does not depend on the order of the input and uses no clock', () => {
  const obs = [git('Ana Torres', 'a@x.example', 4), tracker('Ana Torres', 'a@x.example', 'u'), git('Wei Chen', 'cwei@y.example'), tracker('Chen Wei', 'chen.wei@x.example', 'c'), git('Ben', 'ben@x.example')];
  const a = resolveIdentities(obs, {}, cfg), b = resolveIdentities([...obs].reverse(), {}, cfg);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('inputs are not mutated', () => {
  const obs = [git('Ana Torres', 'a@x.example', 4), git('Torres, Ana', 'b@x.example')];
  const ov: IdentityOverrides = { merge: [['a@x.example', 'b@x.example']] };
  const c1 = structuredClone(obs), c2 = structuredClone(ov);
  resolveIdentities(obs, ov);
  assert.deepEqual([obs, ov], [c1, c2]);
});

// ------------------------------------------------------------------------------------------------ the acme organization
const truth = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/acme/identity-truth.json'), 'utf8')) as { people: { id: string; kind: 'person' | 'bot' | 'external'; jiraAccountId: string; names: string[]; emails: string[] }[] };
const OVERRIDES: IdentityOverrides = { external: ['pat@vendor-corp.example'] };

/** The tracker users (display name and first email, as Jira shows them) and every git author of both repositories. */
function acmeObservations(): IdentityObservation[] {
  const obs: IdentityObservation[] = PEOPLE.map((p) => ({ system: 'tracker' as const, name: p.names[0]!, email: p.emails[0]!, id: p.accountId }));
  const seen = new Map<string, IdentityObservation>();
  for (const repo of ['acme-api', 'acme-web'] as const) {
    for (const c of simulateRepo(repo).commits) {
      const k = `${c.name}\0${c.email}`;
      const o = seen.get(k) ?? { system: 'git' as const, name: String(c.name), email: String(c.email), commits: 0 };
      o.commits = (o.commits ?? 0) + 1;
      seen.set(k, o);
    }
  }
  return [...obs, ...seen.values()];
}

test('acme: the resolved people reproduce identity-truth.json exactly (names, emails, kind), one person per truth person and no other', () => {
  const r = resolveIdentities(acmeObservations(), OVERRIDES, cfg);
  assert.equal(r.persons.length, truth.people.length);
  for (const t of truth.people) {
    const p = r.persons.find((x) => x.identifiers.some((i) => i.id_kind === 'email' && i.value === t.emails[0]))!;
    assert.ok(p, t.id);
    assert.deepEqual(p.identifiers.filter((i) => i.id_kind === 'email').map((i) => i.value).filter((v, i, a) => a.indexOf(v) === i).sort(), [...t.emails].sort(), `${t.id} emails`);
    assert.deepEqual(names(p), [...t.names].sort(), `${t.id} names`);
    assert.deepEqual([p.bot, p.external], [t.kind === 'bot', t.kind === 'external'], `${t.id} kind`);
    assert.equal(p.ownership, t.kind === 'person', `${t.id} ownership`);
    assert.ok(p.identifiers.some((i) => i.id_kind === 'id' && i.value === t.jiraAccountId), `${t.id} tracker id`);
  }
});

test('acme: which merges are deterministic and which are inferred, and the open items for the inferred ones', () => {
  const r = resolveIdentities(acmeObservations(), OVERRIDES, cfg);
  const classes = (n: string): string[] => byName(r.persons, n).merges.map((m) => `${m.class}:${m.evidence}`).sort();
  assert.deepEqual(classes('Ana Torres'), ['deterministic:same_email', 'inferred:name_match']);
  assert.deepEqual(classes('Chen Wei'), ['deterministic:same_email', 'inferred:name_match']);
  assert.deepEqual(classes('Dara Novak'), ['deterministic:same_email', 'inferred:name_match']); // email_initial_surname is pinned by the synthetic test above
  assert.deepEqual(classes('Ben Okafor'), ['deterministic:same_email']);
  assert.deepEqual(classes('Eli Brandt'), ['deterministic:same_email']);
  assert.deepEqual(classes('Pat Vendor'), ['deterministic:same_email']);
  const unverified = r.openItems.filter((o) => o.class === 'unverified');
  assert.equal(unverified.length, 3);
  assert.ok(unverified.every((o) => o.needs === 'human confirmation'));
  assert.deepEqual(r.openItems.filter((o) => o.class !== 'unverified').map((o) => [o.class, o.subject]), [], 'every git author of the generator is a usable identity');
});

test('acme: commits are counted per person and the external and the bot own nothing', () => {
  const r = resolveIdentities(acmeObservations(), OVERRIDES, cfg);
  const commits = Object.fromEntries(r.persons.map((p) => [p.display_name, p.commits]));
  assert.equal(commits['Ana Torres'], 15);
  assert.equal(commits['Chen Wei'], 13);
  assert.equal(commits['Dara Novak'], 9);
  assert.deepEqual(r.persons.filter((p) => !p.ownership).map((p) => p.display_name).sort(), ['Pat Vendor', 'acme-ci[bot]']);
});
