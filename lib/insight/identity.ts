// Identity resolution: one `person` per human, built from git authors, tracker users and directory accounts.
// Pure: plain observations in, plain persons and open-item drafts out; no storage, no I/O, no clock. Output is sorted and identical for any input order.
// Every merge carries a class and its evidence: deterministic (same email, same login, same local part across the organization's own domains),
// inferred (only names or an email shape agree; also returned as an open item for a human to confirm), declared (a human override says so).
// The rules are written out in docs/INSIGHT.md; keep both in step.
import { regexSafe } from '../regexsafe.ts';
import type { OpenItemDraft } from './openitems.ts';

export type IdentitySystem = 'git' | 'tracker' | 'directory';
/** One identity as a system shows it. `commits` is how many commits (git) this identity made; it only weighs which name is shown. */
export interface IdentityObservation { system: IdentitySystem; name: string; email?: string; login?: string; id?: string; commits?: number; bot?: boolean }
/** Human overrides. Each entry is a reference: an identity key (`git:ana@x.example`), an email, a login, an id or a name, compared without case. A reference that matches several identities means all of them. */
export interface IdentityOverrides { merge?: [string, string][]; keepSeparate?: [string, string][]; external?: string[]; bot?: string[] }
export interface IdentityConfig {
  /** The organization's own email domains; only these allow the same-local-part merge and the initial-plus-surname inference. */
  domains?: string[];
  /** Regular expression sources (case-insensitive) tested on name, login and email local part. Replaces the default list. Refused when regexsafe says the pattern can backtrack badly. */
  botPatterns?: string[];
  /** Nickname to canonical first name, replacing the default table. */
  nicknames?: Record<string, string>;
  /** Email local parts that are shared mailboxes and never identify a person. Replaces the default list. */
  genericLocalParts?: string[];
}

export type MergeClass = 'deterministic' | 'inferred' | 'declared';
export interface Merge { a: string; b: string; class: MergeClass; evidence: 'same_email' | 'same_login' | 'email_local_part' | 'name_match' | 'email_initial_surname' | 'override' }
export interface Identifier { system: IdentitySystem; id_kind: 'email' | 'login' | 'id'; value: string }
export interface Person {
  id: string; display_name: string; aliases: string[]; identifiers: Identifier[];
  bot: boolean; external: boolean;
  /** False for an external identity and for a bot: they are never counted as owners. */
  ownership: boolean;
  commits: number;
  /** The identity keys (`system:id-or-login-or-email-or-name`) this person is made of, sorted. */
  refs: string[];
  merges: Merge[];
}
export interface IdentityResult { persons: Person[]; openItems: OpenItemDraft[] }

export const DEFAULT_NICKNAMES: Readonly<Record<string, string>> = { bob: 'robert', bobby: 'robert', rob: 'robert', bill: 'william', will: 'william', liz: 'elizabeth', beth: 'elizabeth', mike: 'michael', jim: 'james', dave: 'david', tom: 'thomas', kate: 'katherine' };
export const DEFAULT_BOT_PATTERNS: readonly string[] = ['\\[bot\\]$', '^dependabot', '^renovate', '^github-actions', '-bot$', '^bot-'];
export const DEFAULT_GENERIC_LOCAL_PARTS: readonly string[] = ['admin', 'info', 'support', 'noreply', 'no-reply', 'donotreply', 'root', 'team', 'hello', 'git', 'github'];
const JUNK_NAMES = new Set(['', 'undefined', 'null', 'unknown', 'n/a', 'none']);
const BUCKET_CAP = 50;
/** Words that name a role, not a family: never read as the surname after an initial. */
const ROLE_WORDS: ReadonlySet<string> = new Set(['admin', 'agent', 'ai', 'architect', 'bot', 'build', 'dev', 'developer', 'lane', 'qa', 'service', 'team', 'test', 'user']);

// ------------------------------------------------------------------------------------------------ names
/** `initials`: the single letters written before the only full word. `label`: a word is a number (`Developer 6`), so the name says a role or a seat, not who. */
interface NameForm { full: string[]; initials: string[]; label: boolean }
function nameForm(raw: string, nick: Readonly<Record<string, string>>): NameForm {
  let s = raw.replace(/\([^)]*\)/g, ' ').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const comma = s.indexOf(',');
  if (comma > 0) s = `${s.slice(comma + 1)} ${s.slice(0, comma)}`;
  const tokens = s.replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(Boolean);
  const full: string[] = [], initials: string[] = [];
  let before = 0; // how many initials were read when the last full word came
  for (const t of tokens) { if (/^\p{L}$/u.test(t)) initials.push(t); else { full.push(nick[t] ?? t); before = initials.length; } }
  return { full: full.sort(), initials: initials.slice(0, before), label: tokens.some((t) => /^\p{N}+$/u.test(t)) };
}
/** The element at an index that must exist (every caller indexes inside the list it just built). */
const at = <T>(a: readonly T[], i: number): T => a[i] as T;
/** The value under a key, created with `init` when missing. */
function slot<K, V>(m: Map<K, V>, k: K, init: () => V): V {
  let v = m.get(k);
  if (v === undefined) { v = init(); m.set(k, v); }
  return v;
}
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function formsAgree(x: NameForm, y: NameForm): boolean {
  if (x.label || y.label) return false;
  if (x.full.length >= 2 && y.full.length >= 2) return sameList(x.full, y.full);
  const [a, b] = x.full.length === 1 ? [x, y] : [y, x];
  if (a.full.length !== 1 || a.initials.length === 0 || b.full.length !== 2) return false;
  const i = b.full.indexOf(at(a.full, 0));
  if (i < 0 || ROLE_WORDS.has(at(a.full, 0))) return false;
  return a.initials.includes(at(b.full, 1 - i).charAt(0));
}
/**
 * True when two names can be the same person by name alone: equal after lower case, removing accents and parenthesized text, reading "Last, First",
 * ignoring word order and middle initials, and mapping nicknames; or "A. Torres" against "Ana Torres" (an initial that comes before the surname agrees with
 * every name that starts with it; a role word such as "Dev" is never a surname). A single word never agrees (too many people are called Ana), nor does a name
 * with a number in it ("Developer 6"). The nickname table defaults to DEFAULT_NICKNAMES.
 */
export function namesAgree(a: string, b: string, nicknames: Readonly<Record<string, string>> = DEFAULT_NICKNAMES): boolean {
  return formsAgree(nameForm(a, nicknames), nameForm(b, nicknames));
}
function nameBucketKeys(f: NameForm): string[] {
  const keys: string[] = [];
  if (f.full.length >= 2) keys.push(`n:${f.full.join(' ')}`);
  if (f.full.length === 2) keys.push(`i:${at(f.full, 0).charAt(0)}|${at(f.full, 1)}`, `i:${at(f.full, 1).charAt(0)}|${at(f.full, 0)}`);
  if (f.full.length === 1) for (const i of f.initials) keys.push(`i:${i}|${f.full[0]}`);
  return keys;
}

// ------------------------------------------------------------------------------------------------ the names of one identity
/** True when every word of the shorter name is, or begins (3 letters or more), a word of its own in the longer one. */
function wordsWithin(x: NameForm, y: NameForm): boolean {
  const [a, b] = x.full.length <= y.full.length ? [x, y] : [y, x];
  const left = [...b.full];
  return a.full.length >= 2 && a.full.every((t) => {
    const i = left.findIndex((u) => u === t || (Math.min(t.length, u.length) >= 3 && (u.startsWith(t) || t.startsWith(u))));
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  });
}
/** What the names of one identity say. `mixed`: two of the person names are not variants of one name, so the names link it to nobody. `match`: the names that may link it. */
function readNames(names: readonly string[], nick: Readonly<Record<string, string>>): { forms: NameForm[]; match: NameForm[]; mixed: string[] } {
  const all = names.map((raw) => ({ raw, form: nameForm(raw, nick) }));
  // a handle (one written word) and an address are not how a person writes their name
  const written = all.filter(({ raw, form }) => !form.label && !/[@\\]/.test(raw)
    && (form.full.length >= 2 ? /[\s,]/.test(raw.trim()) : form.full.length === 1 && form.initials.length > 0 && !ROLE_WORDS.has(at(form.full, 0))));
  const differ = written.some((x, i) => written.slice(i + 1).some((y) => !formsAgree(x.form, y.form) && !wordsWithin(x.form, y.form)));
  const forms = all.map((x) => x.form);
  return { forms, match: differ ? [] : written.length ? written.map((x) => x.form) : forms, mixed: differ ? written.map((x) => x.raw) : [] };
}

// ------------------------------------------------------------------------------------------------ observations
interface Obs {
  key: string; systems: Set<IdentitySystem>; names: Set<string>; emails: Set<string>; logins: Set<string>; ids: Set<string>;
  commits: number; bot: boolean; external: boolean; tracker: boolean;
  /** Per system: the (system, kind, value) identifiers. */
  idents: Identifier[];
  /** From readNames: every name, the names that may link this identity, and the ones that show it is more than one person. */
  forms: NameForm[]; match: NameForm[]; mixed: string[];
}
const lc = (s: string): string => s.trim().toLowerCase();
const validEmail = (s: string | undefined): string | null => { const e = s === undefined ? '' : lc(s); return /^[^@\s]+@[^@\s]+$/.test(e) ? e : null; };
const localPart = (email: string): string => email.slice(0, email.indexOf('@')).split('+', 1)[0] as string;
const domainOf = (email: string): string => email.slice(email.indexOf('@') + 1);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compileBots(sources: readonly string[]): RegExp[] {
  return sources.map((src) => {
    if (!regexSafe(src, 'i')) throw new RangeError(`bot pattern is not safe to run: ${src}`);
    return new RegExp(src, 'i');
  });
}

/** The slug a person id is made of (accents removed, lower case, anything else to a dash); `person` when nothing is left. */
export const slugOf = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'person';

/** The anchor of an observation: the first present of id, login, email, name (lower case), or null when it has none. Two observations with the same `system:anchor` are one identity. */
const anchorOf = (o: IdentityObservation): string | null => {
  const email = validEmail(o.email), login = o.login !== undefined && o.login.trim() !== '' ? lc(o.login) : null, id = o.id !== undefined && o.id.trim() !== '' ? o.id.trim() : null;
  const name = JUNK_NAMES.has(lc(o.name ?? '')) ? '' : o.name.trim();
  return id ?? login ?? email ?? (name !== '' ? lc(name) : null);
};
/** The key of the identity an observation belongs to (`git:ana@x.example`), as resolveIdentities and Person.refs spell it, or null when it has no usable name, email, login or id. */
export const identityKeyOf = (o: IdentityObservation): string | null => { const a = anchorOf(o); return a === null ? null : `${o.system}:${a}`; };

/**
 * Resolves identities into persons.
 *
 * Merge order and rules (details in docs/INSIGHT.md): declared, then deterministic (same email, same login, same local part across `domains`), then inferred
 * (names agree; an email that is a first initial plus a surname of a name, only for an identity with no full name of its own). Every merge is checked first:
 * an external identity merges only with another external identity and only deterministically; a bot only with a bot; nothing merges across a keepSeparate pair,
 * even through a chain. A refused deterministic or declared merge becomes a `conflict` item; a refused inferred one is silent (a human already ruled).
 * Each inferred merge that was applied is also an `unverified` item. Merges that only repeat what earlier merges already joined are not recorded.
 */
export function resolveIdentities(observations: readonly IdentityObservation[], overrides: IdentityOverrides = {}, config: IdentityConfig = {}): IdentityResult {
  const nick = config.nicknames ?? DEFAULT_NICKNAMES;
  const domains = new Set((config.domains ?? []).map(lc));
  const generic = new Set((config.genericLocalParts ?? DEFAULT_GENERIC_LOCAL_PARTS).map(lc));
  const botRes = compileBots(config.botPatterns ?? DEFAULT_BOT_PATTERNS);
  const items: OpenItemDraft[] = [];

  // 1. identities: one per (system, id | login | email | name), sorted by key
  const map = new Map<string, Obs>();
  const unusableCount = new Map<string, { identities: number; commits: number }>();
  for (const o of observations) {
    const email = validEmail(o.email), login = o.login !== undefined && o.login.trim() !== '' ? lc(o.login) : null, id = o.id !== undefined && o.id.trim() !== '' ? o.id.trim() : null;
    const name = JUNK_NAMES.has(lc(o.name ?? '')) ? '' : o.name.trim();
    const anchor = anchorOf(o);
    if (anchor === null) {
      const u = unusableCount.get(o.system) ?? { identities: 0, commits: 0 };
      unusableCount.set(o.system, { identities: u.identities + 1, commits: u.commits + (o.commits ?? 0) });
      continue;
    }
    const key = `${o.system}:${anchor}`;
    const x = map.get(key) ?? { key, systems: new Set(), names: new Set(), emails: new Set(), logins: new Set(), ids: new Set(), commits: 0, bot: false, external: false, tracker: false, idents: [], forms: [], match: [], mixed: [] };
    x.systems.add(o.system);
    if (name !== '') x.names.add(name);
    if (email) x.emails.add(email);
    if (login) x.logins.add(login);
    if (id) x.ids.add(id);
    x.commits += o.commits ?? 0;
    if (o.bot === true) x.bot = true;
    if (o.system === 'tracker') x.tracker = true;
    map.set(key, x);
  }
  for (const [system, u] of [...unusableCount].sort(([a], [b]) => cmp(a, b))) {
    items.push({ class: 'gap', subject: `identity-unusable:${system}`, text: `${u.identities} ${u.identities === 1 ? 'identity' : 'identities'} (${u.commits} commits) in ${system} with no usable name, email, login or id were left out`, needs: 'a source that shows who made them, or a human decision to ignore them' });
  }
  const obs = [...map.values()].sort((a, b) => cmp(a.key, b.key));
  for (const x of obs) {
    const sys = at([...x.systems], 0);
    for (const e of [...x.emails].sort()) x.idents.push({ system: sys, id_kind: 'email', value: e });
    for (const l of [...x.logins].sort()) x.idents.push({ system: sys, id_kind: 'login', value: l });
    for (const i of [...x.ids].sort()) x.idents.push({ system: sys, id_kind: 'id', value: i });
    Object.assign(x, readNames([...x.names].sort(), nick));
    if ([...x.names, ...x.logins, ...[...x.emails].map(localPart)].some((s) => botRes.some((re) => re.test(s)))) x.bot = true;
  }

  // 2. overrides: references to indexes
  const refIndex = new Map<string, Set<number>>();
  const addRef = (r: string, i: number): void => { const k = lc(r); slot(refIndex, k, () => new Set<number>()).add(i); };
  obs.forEach((x, i) => { addRef(x.key, i); for (const n of x.names) addRef(n, i); for (const e of x.emails) addRef(e, i); for (const l of x.logins) addRef(l, i); for (const d of x.ids) addRef(d, i); });
  const resolveRef = (kind: string, ref: string): number[] => {
    const hit = refIndex.get(lc(ref));
    if (!hit) { items.push({ class: 'gap', subject: `override:${kind}:${ref}`, text: `the ${kind} override names ${JSON.stringify(ref)}, which matches no identity seen in this run`, needs: 'a corrected override, or the source where that identity appears' }); return []; }
    return [...hit].sort((p, q) => p - q);
  };
  for (const r of overrides.external ?? []) for (const i of resolveRef('external', r)) at(obs, i).external = true;
  for (const r of overrides.bot ?? []) for (const i of resolveRef('bot', r)) at(obs, i).bot = true;
  const apart = new Set<string>(); // "i|j" with i < j
  const pairKey = (i: number, j: number): string => (i < j ? `${i}|${j}` : `${j}|${i}`);
  for (const [a, b] of overrides.keepSeparate ?? []) for (const i of resolveRef('keepSeparate', a)) for (const j of resolveRef('keepSeparate', b)) if (i !== j) apart.add(pairKey(i, j));

  const ruled = new Set([...(overrides.merge ?? []).flat(), ...(overrides.keepSeparate ?? []).flat(), ...(overrides.external ?? []), ...(overrides.bot ?? [])].flatMap((r) => [...(refIndex.get(lc(r)) ?? [])]));
  obs.forEach((x, i) => {
    if (x.mixed.length === 0 || x.bot || ruled.has(i)) return;
    items.push({ class: 'unverified', subject: `identity-mixed:${x.key}`, text: `${x.key} carries names of what looks like more than one person (${x.mixed.slice(0, 6).join('; ')}), so its names did not link it to anyone`, needs: 'an override: merge it with its owner, keep it apart, or mark it as a bot' });
  });

  // 3. candidates, strongest class first
  interface Cand { i: number; j: number; class: MergeClass; evidence: Merge['evidence'] }
  const cands: Cand[] = [];
  const seenPair = new Set<string>();
  const push = (i: number, j: number, klass: MergeClass, evidence: Merge['evidence']): void => {
    if (i === j) return;
    const k = pairKey(i, j);
    if (seenPair.has(k)) return;
    seenPair.add(k);
    cands.push(i < j ? { i, j, class: klass, evidence } : { i: j, j: i, class: klass, evidence });
  };
  for (const [a, b] of overrides.merge ?? []) for (const i of resolveRef('merge', a)) for (const j of resolveRef('merge', b)) push(i, j, 'declared', 'override');

  const bucketPairs = (buckets: Map<string, number[]>, klass: MergeClass, evidence: Merge['evidence'], accept: (i: number, j: number) => boolean): void => {
    for (const [k, members] of [...buckets].sort(([a], [b]) => cmp(a, b))) {
      if (members.length < 2) continue;
      if (members.length > BUCKET_CAP) {
        items.push({ class: 'limit', subject: `identity-bucket:${evidence}:${k}`, text: `${members.length} identities share ${evidence} ${JSON.stringify(k)}; they were chained instead of compared pairwise (the cap is ${BUCKET_CAP})`, needs: 'a human check that they are one person, or an override' });
        for (let n = 1; n < members.length; n++) if (accept(at(members, n - 1), at(members, n))) push(at(members, n - 1), at(members, n), klass, evidence);
        continue;
      }
      for (let p = 0; p < members.length; p++) for (let q = p + 1; q < members.length; q++) if (accept(at(members, p), at(members, q))) push(at(members, p), at(members, q), klass, evidence);
    }
  };
  const bucket = (keysOf: (x: Obs) => string[]): Map<string, number[]> => {
    const m = new Map<string, number[]>();
    obs.forEach((x, i) => { for (const k of new Set(keysOf(x))) slot(m, k, () => [] as number[]).push(i); });
    return m;
  };
  const ok = (i: number, j: number): boolean => at(obs, i).bot === at(obs, j).bot && at(obs, i).external === at(obs, j).external;
  const usableLocal = (e: string): boolean => !generic.has(localPart(e));
  bucketPairs(bucket((x) => [...x.emails].filter(usableLocal).map((e) => `e:${e}`)), 'deterministic', 'same_email', ok);
  bucketPairs(bucket((x) => [...x.logins].map((l) => `l:${l}`)), 'deterministic', 'same_login', ok);
  bucketPairs(bucket((x) => [...x.emails].filter((e) => domains.has(domainOf(e)) && usableLocal(e)).map((e) => `p:${localPart(e)}`)), 'deterministic', 'email_local_part', ok);
  const inferredOk = (i: number, j: number): boolean => ok(i, j) && !at(obs, i).external;
  bucketPairs(bucket((x) => x.match.flatMap(nameBucketKeys)), 'inferred', 'name_match', (i, j) => inferredOk(i, j) && at(obs, i).match.some((f) => at(obs, j).match.some((g) => formsAgree(f, g))));
  // an email that is first initial + surname, for an identity with no full name of its own
  const surnameKeys = (x: Obs): string[] => x.match.flatMap((f) => f.full.length >= 2 && !f.label ? f.full.flatMap((s, a) => f.full.flatMap((t, b) => (a === b ? [] : [`${s[0]}${t}`]))) : []);
  const initialSurname = new Map<string, number[]>();
  obs.forEach((x, i) => { for (const k of new Set(surnameKeys(x))) slot(initialSurname, k, () => [] as number[]).push(i); });
  const shapeCands: [number, number][] = [];
  obs.forEach((x, j) => {
    if (x.forms.some((f) => f.full.length >= 2)) return;
    for (const e of x.emails) {
      if (!domains.has(domainOf(e)) || !usableLocal(e)) continue;
      for (const i of initialSurname.get(localPart(e)) ?? []) if (inferredOk(i, j)) shapeCands.push([i, j]);
    }
  });
  for (const [i, j] of shapeCands.sort((p, q) => p[0] - q[0] || p[1] - q[1])) push(i, j, 'inferred', 'email_initial_surname');

  const rank: Record<MergeClass, number> = { declared: 0, deterministic: 1, inferred: 2 };
  const evRank: Record<Merge['evidence'], number> = { override: 0, same_email: 1, same_login: 2, email_local_part: 3, name_match: 4, email_initial_surname: 5 };
  cands.sort((p, q) => rank[p.class] - rank[q.class] || evRank[p.evidence] - evRank[q.evidence] || p.i - q.i || p.j - q.j);

  // 4. union with checks
  const group = obs.map((_, i) => i), members = obs.map((_, i) => [i]);
  const merges: Merge[][] = obs.map(() => []);
  const conflicts = new Set<string>();
  const label = (x: Obs): string => (x.names.size ? `${[...x.names].sort()[0]} (${x.key})` : x.key);
  for (const c of cands) {
    const gi = at(group, c.i), gj = at(group, c.j);
    if (gi === gj) continue;
    const a = at(obs, c.i), b = at(obs, c.j);
    const crossExternal = a.external !== b.external;
    const blocked = at(members, gi).some((p) => at(members, gj).some((q) => apart.has(pairKey(p, q))));
    // only a declared candidate can join an external and a non-external identity: every other class passes `ok` first
    if (blocked || crossExternal) {
      if (c.class !== 'inferred') {
        const subject = `identity-conflict:${a.key}~${b.key}`;
        if (!conflicts.has(subject)) {
          conflicts.add(subject);
          items.push({ class: 'conflict', subject, text: `${c.class} link (${c.evidence}) between ${label(a)} and ${label(b)} was refused: ${blocked ? 'an override keeps them separate' : 'one of them is external'}`, needs: 'a human decision: remove the override or the link' });
        }
      }
      continue;
    }
    const [from, to] = at(members, gi).length >= at(members, gj).length ? [gi, gj] : [gj, gi];
    for (const m of at(members, to)) group[m] = from;
    members[from] = [...at(members, from), ...at(members, to)];
    members[to] = [];
    merges[from] = [...at(merges, from), ...at(merges, to), { a: a.key, b: b.key, class: c.class, evidence: c.evidence }];
    merges[to] = [];
    if (c.class === 'inferred') items.push({ class: 'unverified', subject: `identity-merge:${a.key}~${b.key}`, text: `${label(a)} and ${label(b)} were treated as one person because ${c.evidence === 'name_match' ? 'their names agree' : 'the email is the first initial and surname of the name'}`, needs: 'human confirmation' });
  }

  // 5. persons
  interface Draft { base: string; person: Omit<Person, 'id'> }
  const drafts: Draft[] = [];
  members.forEach((list) => {
    if (list.length === 0) return;
    const xs = list.map((i) => at(obs, i)).sort((a, b) => cmp(a.key, b.key));
    const nameWeight = new Map<string, number>(), trackerNames: string[] = [];
    for (const x of xs) {
      const sorted = [...x.names].sort();
      if (x.tracker) trackerNames.push(...sorted);
      for (const n of sorted) nameWeight.set(n, (nameWeight.get(n) ?? 0) + (n === sorted[0] ? x.commits : 0));
    }
    const allNames = [...nameWeight.keys()].sort();
    const display = trackerNames.length ? [...new Set(trackerNames)].sort()[0] as string : allNames.sort((a, b) => ((nameWeight.get(b) as number) - (nameWeight.get(a) as number)) || cmp(a, b))[0] ?? at(xs, 0).key;
    const seen = new Set<string>(), idents: Identifier[] = [];
    for (const x of xs) for (const d of x.idents) { const k = `${d.system}|${d.id_kind}|${d.value}`; if (!seen.has(k)) { seen.add(k); idents.push(d); } }
    idents.sort((a, b) => cmp(a.system, b.system) || cmp(a.id_kind, b.id_kind) || cmp(a.value, b.value));
    const bot = xs.every((x) => x.bot), external = xs.every((x) => x.external);
    drafts.push({ base: slugOf(display), person: {
      display_name: display, aliases: allNames.filter((n) => n !== display), identifiers: idents, bot, external, ownership: !bot && !external,
      commits: xs.reduce((n, x) => n + x.commits, 0), refs: xs.map((x) => x.key),
      merges: at(merges, at(group, at(list, 0))).map((m) => ({ ...m })).sort((p, q) => cmp(p.a, q.a) || cmp(p.b, q.b)),
    } });
  });
  drafts.sort((a, b) => cmp(a.base, b.base) || cmp(a.person.refs[0] as string, b.person.refs[0] as string));
  const used = new Map<string, number>();
  const persons: Person[] = drafts.map((d) => { const n = (used.get(d.base) ?? 0) + 1; used.set(d.base, n); return { id: n === 1 ? d.base : `${d.base}-${n}`, ...d.person }; });
  persons.sort((a, b) => cmp(a.id, b.id));
  items.sort((a, b) => cmp(a.class, b.class) || cmp(a.subject, b.subject));
  return { persons, openItems: items };
}
