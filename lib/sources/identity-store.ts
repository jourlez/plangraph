// The identity side of a source run: the `person` function an adapter calls (SourceContext.person), the observations it records, and the identity pass that
// turns them into people (lib/insight/identity.ts) once every source has run.
// An adapter needs a person id while it maps a row, before the final grouping is known. `person(o)` answers with the id the identity already has (from the last pass), else
// a new id of its own, unique per identity (the slug of its name, `-2`, `-3` for a second person of the same name); the pass then decides who is one person, and every id
// that changed (two identities merged, or a name slug moved) is a rename the caller applies to the rows (lib/sources/rewrite.ts).
// Pure but for the state object: no file, no clock. The state (`IdentityState`) is plain JSON the caller keeps in the git-ignored cache; it holds names, emails and logins
// so a later delta run can still merge identities it does not read again, and is never committed. Rows get identifiers only when the policy says so.
import { identityKeyOf, resolveIdentities, slugOf } from '../insight/identity.ts';
import type { IdentityResult, Person } from '../insight/identity.ts';
import type { IdentityObservation } from './port.ts';
import type { IdentityPolicy } from './config.ts';
import { hashedSlug } from './insight-rows.ts';

export const UNATTRIBUTED = 'person:unattributed';
const MAX_OBSERVATIONS = 200_000;
const JUNK = new Set(['', 'undefined', 'null', 'unknown', 'n/a', 'none']);

/** One stored observation: the fields resolveIdentities reads, without a commit count. */
export interface StoredObservation { system: IdentityObservation['system']; name?: string; email?: string; login?: string; id?: string }
/** What the caller keeps between runs. `resolved`: identity key -> person slug from the last pass (a person id is `person:<slug>`). */
export interface IdentityState { v: 1; observations: StoredObservation[]; resolved: Record<string, string>; unattributed?: true; /** these observations are not everybody the graph names (see `incomplete`) */ partial?: true }
export const emptyIdentityState = (): IdentityState => ({ v: 1, observations: [], resolved: {} });

const text = (v: unknown, max = 300): string | undefined => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? v : undefined);
/** A state read from disk, or an empty one when it is not what this module wrote (the cache is derived: a damaged file costs a re-read, never a wrong merge). */
export function readIdentityState(raw: unknown): IdentityState {
  if (raw === null || typeof raw !== 'object' || (raw as IdentityState).v !== 1 || !Array.isArray((raw as IdentityState).observations)) return emptyIdentityState();
  const r = raw as IdentityState, observations: StoredObservation[] = [];
  for (const o of r.observations.slice(0, MAX_OBSERVATIONS)) {
    if (o === null || typeof o !== 'object' || !['git', 'tracker', 'directory'].includes((o as StoredObservation).system)) continue;
    const name = text(o.name), email = text(o.email), login = text(o.login), id = text(o.id);
    observations.push({ system: o.system, ...(name !== undefined ? { name } : {}), ...(email !== undefined ? { email } : {}), ...(login !== undefined ? { login } : {}), ...(id !== undefined ? { id } : {}) });
  }
  const resolved: Record<string, string> = Object.create(null) as Record<string, string>;
  if (r.resolved !== null && typeof r.resolved === 'object') for (const [k, v] of Object.entries(r.resolved)) if (typeof v === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(v)) resolved[k] = v;
  return { v: 1, observations, resolved, ...(r.unattributed === true ? { unattributed: true as const } : {}), ...(r.partial === true ? { partial: true as const } : {}) };
}

interface IdentityPass {
  result: IdentityResult;
  /** old person id -> new person id, for ids that changed and mean one person each */
  renames: Map<string, string>;
  /** old person ids that now belong to several people (an identity was split): the rows that name them cannot be told apart */
  split: string[];
  /** person id -> person, with the `person:` prefix */
  persons: Map<string, Person>;
  unattributed: boolean;
}

const obsKey = (o: StoredObservation): string => JSON.stringify([o.system, o.name?.trim() ?? '', o.email?.trim().toLowerCase() ?? '', o.login?.trim().toLowerCase() ?? '', o.id?.trim() ?? '']);
const labelOf = (o: StoredObservation): string => {
  const name = o.name?.trim() ?? '';
  if (!JUNK.has(name.toLowerCase())) return name;
  return o.login?.trim() || (o.email?.includes('@') ? o.email.slice(0, o.email.indexOf('@')).split('+')[0] as string : '') || o.id?.trim() || '';
};

/**
 * The ids of the people no source gives a name: resolveIdentities names them after the identity key, which holds an email, a login or an id, and a person id is committed. A new one is
 * made of the hash of the key. One that exists stays as it is, in either form: known from the last pass (`resolved`), else because the graph holds it (`stored`).
 */
function hideKeys(people: readonly Person[], resolved: ReadonlyMap<string, string>, stored: ReadonlySet<string>): Person[] {
  const nameless = people.filter((p) => p.aliases.length === 0 && p.display_name === p.refs[0]).sort((a, b) => ((a.refs[0] as string) < (b.refs[0] as string) ? -1 : 1));
  if (nameless.length === 0) return [...people];
  const ids = new Map<Person, string>(), hidden = new Set(nameless), taken = new Set(people.filter((p) => !hidden.has(p)).map((p) => p.id)), owned = new Set(resolved.values());
  const give = (p: Person, id: string): void => { ids.set(p, id); taken.add(id); };
  const forms = (p: Person): string[] => p.refs.flatMap((r) => [slugOf(r), hashedSlug(r)]);
  for (const p of nameless) {
    const own = p.refs.map((r) => resolved.get(r)).find((s) => s !== undefined && !taken.has(s) && forms(p).some((f) => s === f || (s.startsWith(`${f}-`) && /^\d+$/.test(s.slice(f.length + 1)))));
    if (own !== undefined) give(p, own);
  }
  const nth = (base: string, n: number): string => (n === 1 ? base : `${base}-${n}`);
  for (const p of nameless) {
    if (ids.has(p)) continue;
    const held = forms(p).flatMap((f) => { const out: string[] = []; for (let n = 1; stored.has(`person:${nth(f, n)}`); n++) out.push(nth(f, n)); return out; }).find((s) => !taken.has(s) && !owned.has(s));
    let n = 1;
    if (held === undefined) while (taken.has(nth(hashedSlug(p.refs[0] as string), n)) || owned.has(nth(hashedSlug(p.refs[0] as string), n))) n++;
    give(p, held ?? nth(hashedSlug(p.refs[0] as string), n));
  }
  return people.map((p) => ({ ...p, id: ids.get(p) ?? p.id })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface IdentityStore {
  /** SourceContext.person: the id of the person this observation is. Records the observation. Stable: the same identity gets the same id in every run. */
  person(o: IdentityObservation): string;
  /** The state to keep (after pass(), `resolved` is the new grouping). */
  state(): IdentityState;
  /** Resolve every observation ever recorded into people and say which ids changed. Call once, after the last source. `stored`: the ids of the people the graph holds, so a person
   *  with no name keeps the id an earlier version gave (made of the identifier) also when the cache that knew it is lost. */
  pass(policy: IdentityPolicy, stored?: ReadonlySet<string>): IdentityPass;
  /** Whether the observations are fewer than what the graph was built from: the store started with none though the graph has people (`known`). Kept in the state, so later runs
   *  that read only a part know it too, until a run that read everything (`whole`) settles it. */
  incomplete(known: boolean, whole: boolean): boolean;
}

export function identityStore(initial: IdentityState = emptyIdentityState()): IdentityStore {
  const seen = new Map<string, StoredObservation>(initial.observations.map((o) => [obsKey(o), o]));
  const resolved = new Map<string, string>(Object.entries(initial.resolved)); // identity key -> slug
  const assigned = new Map<string, string>(); // identity key -> id handed out in this run before any pass (a slug)
  const used = new Set<string>([...resolved.values()]);
  let unattributed = initial.unattributed === true, partial = initial.partial === true;

  const record = (o: IdentityObservation): StoredObservation => {
    const name = text(o.name), email = text(o.email), login = text(o.login), id = text(o.id);
    const s: StoredObservation = { system: o.system, ...(name !== undefined ? { name } : {}), ...(email !== undefined ? { email } : {}), ...(login !== undefined ? { login } : {}), ...(id !== undefined ? { id } : {}) };
    const k = obsKey(s);
    if (!seen.has(k) && seen.size < MAX_OBSERVATIONS) seen.set(k, s);
    return s;
  };

  return {
    person(o): string {
      const s = record(o), key = identityKeyOf({ system: s.system, name: s.name ?? '', ...(s.email !== undefined ? { email: s.email } : {}), ...(s.login !== undefined ? { login: s.login } : {}), ...(s.id !== undefined ? { id: s.id } : {}) });
      if (key === null) { unattributed = true; return UNATTRIBUTED; }
      const known = resolved.get(key) ?? assigned.get(key);
      if (known !== undefined) return `person:${known}`;
      const base = slugOf(labelOf(s));
      let slug = base;
      for (let n = 2; used.has(slug) || slug === 'unattributed'; n++) slug = `${base}-${n}`;
      used.add(slug); assigned.set(key, slug);
      return `person:${slug}`;
    },
    state(): IdentityState {
      const observations = [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, o]) => o);
      const out: Record<string, string> = {};
      for (const k of [...resolved.keys()].sort()) out[k] = resolved.get(k) as string;
      return { v: 1, observations, resolved: out, ...(unattributed ? { unattributed: true as const } : {}), ...(partial ? { partial: true as const } : {}) };
    },
    incomplete(known, whole): boolean {
      partial = !whole && (partial || (known && initial.observations.length === 0));
      return partial;
    },
    pass(policy, stored = new Set()): IdentityPass {
      const found = resolveIdentities([...seen.values()].map((o) => ({ system: o.system, name: o.name ?? '', ...(o.email !== undefined ? { email: o.email } : {}), ...(o.login !== undefined ? { login: o.login } : {}), ...(o.id !== undefined ? { id: o.id } : {}) })), policy.overrides, policy.config);
      const result: IdentityResult = policy.storeIdentifiers ? found : { ...found, persons: hideKeys(found.persons, resolved, stored) };
      const next = new Map<string, string>(), persons = new Map<string, Person>();
      for (const p of result.persons) { persons.set(`person:${p.id}`, p); for (const ref of p.refs) next.set(ref, p.id); }
      // which new ids each old id turned into: the id an identity had before this pass (the last pass, else the one handed out in this run)
      const into = new Map<string, Set<string>>();
      for (const [key, slug] of next) {
        const old = resolved.get(key) ?? assigned.get(key);
        if (old === undefined) continue;
        const set = into.get(`person:${old}`) ?? into.set(`person:${old}`, new Set()).get(`person:${old}`) as Set<string>;
        set.add(`person:${slug}`);
      }
      const renames = new Map<string, string>(), split: string[] = [];
      for (const [old, set] of into) {
        if (set.size > 1) split.push(old);
        else { const [to] = set; if (to !== undefined && to !== old) renames.set(old, to); }
      }
      resolved.clear();
      for (const [k, v] of next) resolved.set(k, v);
      assigned.clear(); used.clear();
      for (const v of resolved.values()) used.add(v);
      return { result, renames, split: split.sort(), persons, unattributed };
    },
  };
}
