// Identity map: which plan person a tracker ref is (decision: local, never committed). `cache/identities.json` is mode 0600 inside the plan
// directory; `ref` is `<sys>:<tracker display text>`. Proposals match a display against person ids and names only; an email is never read.
import fs from 'node:fs';
import path from 'node:path';
import { assertInside, writeAtomicSafe } from './fsafe.ts';
import { readCapped } from './jsonl.ts';
import { oneLine } from './sanitize.ts';

/** `sites` (never stored in the file): alias -> the site it is, filled by the caller from the user's registry. The only thing that lets one alias's mappings hold for another. */
export interface IdentityMap {
  version: 1; byRef: Record<string, string>; sites?: Readonly<Record<string, string>>;
  /** Mappings the tool derived by itself (`autoIdentities`), never stored and never overriding `byRef`: `jira:<display>` -> person. */
  auto?: Readonly<Record<string, string>>;
}
export interface Proposal { ref: string; person: string; conf: 'exact' | 'fuzzy'; why: string }
interface PersonLike { id?: unknown; name?: unknown }
interface Candidates { persons: string[]; conf: 'exact' | 'fuzzy'; why: string }

export const IDENTITY_FILE = 'cache/identities.json';
const MAX_BYTES = 1 << 20;
export const emptyIdentityMap = (): IdentityMap => ({ version: 1, byRef: {} });
const err = (code: string, message: string) => Object.assign(new Error(message), { code });
const lc = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** The mapped person for a ref, or null. The ONE decision every reader of the map uses (drift, schedule, impact, propose, takeover, git history).
 * The ref is `<sys>:<display>`. A Jira system is `jira:<alias>`, and an alias is only a local label for a site: renaming it, or approving a second alias
 * for the SAME site, must not orphan the mappings made under the first. So with the tracker `display` given, a lookup that finds no exact ref reads the
 * same display under a key with no alias (`jira:Ana`, made by hand) or under another alias that `map.sites` says is the same site (`jira:alpha:Ana` for
 * `jira:beta:Ana`), ignoring case and edge spaces. An alias the map does not know as the same site is never read: two sites that share a display name
 * are two people until a mapping says otherwise. If the entries found name more than one person it is null: a guess between people is never made.
 * Without `display`, or for a ref that is not `<sys>:<display>` (a git author), only the exact ref counts. Own properties only. */
export function resolve(map0: IdentityMap, ref: string, display?: string): string | null {
  const map: IdentityMap = map0.auto === undefined ? map0 : { ...map0, byRef: { ...map0.auto, ...map0.byRef } }; // what the owner confirmed wins over what the tool derived
  const exact = (r: string): string | null => (Object.hasOwn(map.byRef, r) && typeof map.byRef[r] === 'string' ? (map.byRef[r] as string) : null);
  const hit = exact(ref);
  if (hit !== null || display === undefined) return hit;
  const who = display.trim().toLowerCase(), cut = ref.length - display.length - 1;
  if (!who || cut <= 0 || ref.slice(cut) !== `:${display}`) return null;
  const head = ref.slice(0, cut), provider = head.split(':')[0] as string;
  if (!PROVIDER.test(provider) || provider === 'git') return null;
  const asked = head.length > provider.length ? head.slice(provider.length + 1) : '';
  const sites = map.sites, site = asked !== '' && sites !== undefined && Object.hasOwn(sites, asked) ? sites[asked] : undefined;
  const people = new Set<string>(), prefix = `${provider}:`, same = (name: string): boolean => name.trim().toLowerCase() === who;
  for (const k of Object.keys(map.byRef)) {
    if (!k.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length), colon = rest.indexOf(':'); // `jira:NAME` (no alias) or `jira:ALIAS:NAME`: an alias holds no colon, so these are the only two readings of the key
    if (same(rest)) { people.add(map.byRef[k] as string); continue; }
    const alias = colon > 0 ? rest.slice(0, colon) : '';
    if (alias !== '' && ALIAS.test(alias) && same(rest.slice(colon + 1)) && site !== undefined && sites !== undefined && Object.hasOwn(sites, alias) && sites[alias] === site) people.add(map.byRef[k] as string);
  }
  return people.size === 1 ? ([...people][0] as string) : null;
}
const PROVIDER = /^[a-z][a-z0-9_-]*$/, ALIAS = /^[A-Za-z0-9._-]+$/;

/** People a display could be, best tier first: exact (the display is an id or a name), else fuzzy (its first word is an id or a first name).
 * Null when nothing matches. More than one person in the best tier is returned as is: the caller treats it as ambiguous. */
export function matchIdentity(display: string, people: readonly PersonLike[]): Candidates | null {
  const d = lc(display);
  if (!d) return null;
  const first = d.split(/\s+/)[0] as string;
  const ids = people.filter((p): p is PersonLike & { id: string } => typeof p.id === 'string' && p.id !== '');
  const tier = (test: (id: string, name: string) => string | null): { persons: string[]; why: string } | null => {
    const hits = new Map<string, string>();
    for (const p of ids) { const why = test(lc(p.id), lc(p.name)); if (why && !hits.has(p.id)) hits.set(p.id, why); }
    return hits.size ? { persons: [...hits.keys()].sort(), why: [...hits.values()].sort()[0] as string } : null;
  };
  const exact = tier((id, name) => (id === d ? 'id' : name && name === d ? 'name' : null));
  if (exact) return { ...exact, conf: 'exact' };
  const fuzzy = tier((id, name) => (id === first ? 'first name' : name && name.split(/\s+/)[0] === first ? 'first name' : null));
  return fuzzy ? { ...fuzzy, conf: 'fuzzy' } : null;
}

export function proposeIdentities(observed: readonly { ref: string; display: string }[], people: readonly PersonLike[]): Proposal[] {
  const out: Proposal[] = [];
  for (const o of observed) {
    const m = matchIdentity(o.display, people);
    if (m && m.persons.length === 1) out.push({ ref: o.ref, person: m.persons[0] as string, conf: m.conf, why: m.why });
  }
  return out.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

// ---------- deriving people from what the trackers and git show (no plan people needed) ----------
export interface PersonGroup { id: string; name: string; refs: string[]; conf: 'name' | 'parts' | 'activity' }
const BOT = /\[bot\]\s*$/i; // an automation author (dependabot[bot]) is not a person
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The words of a display name: accents, case and punctuation dropped, original order kept. */
const nameTokens = (s: string): string[] => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
/** A name with the words sorted: "Rivas, Jordán" and "jordan rivas" are the same key. */
export const normName = (s: string): string => nameTokens(s).sort().join(' ');
/** `jira:alpha:Ana` -> `jira:alpha`; `git:ab12` -> `git`: two refs of one source are never merged by a looser rule. */
const sourceOf = (ref: string): string => (ref.startsWith('git:') ? 'git' : ref.split(':').slice(0, 2).join(':'));

/** Groups the observed displays (tracker assignees and git authors) into people. Tier 1: the same normalised name. Tier 2: a name of two or more
 * words whose words are all in exactly one other name, and that other name fits only it, with no source in common (a longer and a shorter spelling
 * of one person). Anything else stays separate: a fit that is not unique is never guessed, and one word alone never pairs. Sorted by name. */
export function pairObserved(observed: readonly { ref: string; display: string }[]): PersonGroup[] {
  interface G { key: string; tokens: string[]; refs: string[]; displays: { ref: string; display: string }[]; conf: 'name' | 'parts' }
  const byKey = new Map<string, G>();
  for (const o of observed) {
    const tokens = nameTokens(o.display);
    if (!tokens.length || BOT.test(o.display)) continue;
    const key = normName(o.display);
    const g = byKey.get(key) ?? { key, tokens, refs: [], displays: [], conf: 'name' as const };
    if (!g.refs.includes(o.ref)) { g.refs.push(o.ref); g.displays.push({ ref: o.ref, display: o.display.trim() }); }
    byKey.set(key, g);
  }
  let groups = [...byKey.values()];
  const fits = (small: G, big: G): boolean => small !== big && small.tokens.length >= 2 && small.tokens.length < big.tokens.length && small.tokens.every((t) => big.tokens.includes(t))
    && !small.refs.some((r) => big.refs.some((s) => sourceOf(r) === sourceOf(s)));
  const merged = new Set<G>(), into = new Map<G, G>();
  for (const small of groups) {
    const bigs = groups.filter((b) => fits(small, b));
    const big = bigs.length === 1 ? (bigs[0] as G) : null;
    if (big && groups.filter((s) => fits(s, big)).length === 1 && !merged.has(big) && !into.has(big)) { merged.add(small); into.set(small, big); }
  }
  for (const [small, big] of into) { big.refs.push(...small.refs); big.displays.push(...small.displays); big.conf = 'parts'; }
  groups = groups.filter((g) => !merged.has(g));
  const label = (g: G): string => { const d = g.displays.filter((x) => !x.ref.startsWith('git:')); return ((d.length ? d : g.displays).map((x) => x.display).sort(cmpStr)[0]) as string; };
  const slug = (ts: string[]): string => ts.join('-').replace(/[^a-z0-9-]+/g, '').replace(/^-+|-+$/g, '');
  const firsts = new Map<string, number>();
  for (const g of groups) { const f = slug([g.tokens[0] as string]); firsts.set(f, (firsts.get(f) ?? 0) + 1); }
  const used = new Set<string>();
  return groups.map((g) => {
    const f = slug([g.tokens[0] as string]);
    let id = f && firsts.get(f) === 1 ? f : slug(g.tokens) || 'person';
    for (let n = 2; used.has(id); n++) id = `${slug(g.tokens) || 'person'}-${n}`;
    used.add(id);
    return { id, name: label(g), refs: [...g.refs].sort(cmpStr), conf: g.conf };
  }).sort((a, b) => cmpStr(a.name.toLowerCase(), b.name.toLowerCase()) || cmpStr(a.id, b.id));
}

export interface ActivityLink { git: string; jira: string; hits: number; share: number }
const MIN_HITS = 5, MIN_SHARE = 0.6, MIN_LEAD = 2;
/** Pairs git authors with tracker assignees by what they did: an author whose commit messages name tickets mostly held by one assignee is that assignee.
 * `activity` is author ref -> ticket key -> commits; `assignees` is ticket key -> the assignee's ref. At least 5 hits for the assignee, at least 60% of the
 * author's hits on known tickets, and at least twice the runner-up. Sorted by author ref. */
export function pairByActivity(activity: Readonly<Record<string, Readonly<Record<string, number>>>>, assignees: ReadonlyMap<string, string>): ActivityLink[] {
  const out: ActivityLink[] = [];
  for (const git of Object.keys(activity).sort()) {
    const tally = new Map<string, number>();
    for (const [key, n] of Object.entries(activity[git] as Record<string, number>)) { const who = assignees.get(key); if (who) tally.set(who, (tally.get(who) ?? 0) + n); }
    const ranked = [...tally].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0])), total = [...tally.values()].reduce((a, b) => a + b, 0);
    const top = ranked[0], second = ranked[1]?.[1] ?? 0;
    if (top && top[1] >= MIN_HITS && top[1] / total >= MIN_SHARE && top[1] >= MIN_LEAD * second) out.push({ git, jira: top[0], hits: top[1], share: Math.round((top[1] / total) * 1000) / 1000 });
  }
  return out;
}

/** pairObserved, then each activity link joins the git author's group to the assignee's group (conf `activity`). A link is skipped when the author's group
 * already holds a tracker ref (its name pointed at someone else): two signals that disagree are never resolved by guessing. */
export function deriveGroups(observed: readonly { ref: string; display: string }[], links: readonly ActivityLink[]): PersonGroup[] {
  const groups = pairObserved(observed);
  for (const l of links) {
    const from = groups.find((g) => g.refs.includes(l.git)), to = groups.find((g) => g.refs.includes(l.jira));
    if (!from || !to || from === to || from.refs.some((r) => !r.startsWith('git:')) || to.refs.some((r) => r === l.git)) continue;
    to.refs = [...to.refs, ...from.refs].sort(cmpStr); to.conf = 'activity';
    groups.splice(groups.indexOf(from), 1);
  }
  return groups;
}

export interface IdentityQuestion { id: string; text: string }
/** What setup takeover asks the owner about people. Each unmapped ref gets the confirm, pick or add question it always had; what matches no plan person
 * and pairs with another ref (or is a git author) becomes one question for a derived person. The command in a question never holds a name: the
 * name is shown in the sentence only, one line, and the command says NAME. */
export function identityQuestions(observed: readonly { ref: string; display: string }[], people: readonly PersonLike[], map: IdentityMap, links: readonly ActivityLink[] = []): IdentityQuestion[] {
  const obs = observed.filter((o) => resolve(map, o.ref, o.display) === null);
  const props = new Map(proposeIdentities(obs, people).map((p) => [p.ref, p]));
  const amb = new Set(obs.filter((o) => !props.has(o.ref) && (matchIdentity(o.display, people)?.persons.length ?? 0) > 1).map((o) => o.ref));
  const rest = obs.filter((o) => !props.has(o.ref) && !amb.has(o.ref));
  const groups = deriveGroups(rest, links).filter((g) => g.refs.length > 1 || g.refs.some((r) => r.startsWith('git:')));
  const grouped = new Set(groups.flatMap((g) => g.refs));
  const out: IdentityQuestion[] = [];
  for (const o of obs) {
    if (grouped.has(o.ref)) continue;
    const p = props.get(o.ref), r = oneLine(o.ref, 120);
    out.push({ id: `identity:${r}`, text: p ? `confirm ${r} is ${oneLine(p.person, 60)} (${p.conf}, ${p.why}): plangraph record link person REF PERSON` : amb.has(o.ref) ? `${r} matches several people: pick one with plangraph record link person REF PERSON` : `${r} matches no plan person: add it with plangraph record link person REF ID --name NAME, or map it with plangraph record link person REF PERSON` });
  }
  for (const g of groups) out.push({ id: `identity:person:${g.id}`, text: `add person ${g.id} (${oneLine(g.name, 80)}, ${g.conf}) with ${g.refs.map((r) => oneLine(r, 120)).join(' ')}: plangraph record link person REF ${g.id} --name NAME, once per ref` });
  return out.sort((a, b) => cmpStr(a.id, b.id));
}

const target = (dir: string, file?: string): string => { const f = file ?? path.join(dir, IDENTITY_FILE); assertInside(dir, f); return f; };

/** Reads the map; a missing file is the empty map, a malformed one throws a coded error that names the file. */
export function readIdentityMap(dir: string, file?: string): IdentityMap {
  const f = target(dir, file);
  let text: string;
  try { text = readCapped(f, MAX_BYTES); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyIdentityMap(); throw err('DATA', `identities.json cannot be read: ${(e as Error).message.slice(0, 80)}`); }
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw err('DATA', 'identities.json is not valid JSON'); }
  const o = j as { version?: unknown; byRef?: unknown } | null;
  if (!o || typeof o !== 'object' || o.version !== 1 || !o.byRef || typeof o.byRef !== 'object' || Array.isArray(o.byRef)) throw err('DATA', 'identities.json has an unknown shape or version');
  const byRef: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.byRef)) if (typeof v === 'string' && v) byRef[k] = v;
  return { version: 1, byRef };
}

export function writeIdentityMap(dir: string, map: IdentityMap, file?: string): void {
  const f = target(dir, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const byRef: Record<string, string> = {};
  for (const k of Object.keys(map.byRef).sort()) byRef[k] = map.byRef[k] as string;
  writeAtomicSafe(f, `${JSON.stringify({ version: 1, byRef }, null, 2)}\n`, { root: dir, mode: 0o600 });
}

/** The mappings that need no question: a tracker display that is one plan person's id or name, or whose first name is the first name of exactly one plan person and of
 *  exactly one observed display. Anything else (two people with a first name, a display that fits nobody, a person claimed by two displays) is left out and stays a
 *  question for `identity propose`. Keys are `jira:<display>`: the alias-free form `resolve` reads for any alias of the provider. */
export function autoIdentities(displays: readonly string[], people: readonly PersonLike[], provider = 'jira'): Record<string, string> {
  const shown = [...new Set(displays.map((d) => d.trim()).filter((d) => d !== '' && !BOT.test(d)))];
  const firstOf = (d: string): string => nameTokens(d)[0] ?? '';
  const sameFirst = (d: string): number => shown.filter((x) => firstOf(x) === firstOf(d)).length;
  const picks = new Map<string, string>(), claims = new Map<string, number>();
  for (const d of shown) {
    const m = matchIdentity(d, people);
    if (!m || m.persons.length !== 1) continue;
    if (m.conf === 'fuzzy' && sameFirst(d) !== 1) continue;
    const who = m.persons[0] as string;
    picks.set(d, who); claims.set(who, (claims.get(who) ?? 0) + 1);
  }
  const out: Record<string, string> = {};
  for (const [d, who] of picks) if (claims.get(who) === 1) out[`${provider}:${d}`] = who;
  return out;
}
