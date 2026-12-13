// plangraph record link person REF PERSON: map one tracker ref (`<sys>:<display>`) to a plan person in the local cache/identities.json (0600, never
// committed). PERSON must be a person of the plan, or --name NAME adds it (a repository that names no people yet): the new person is active and an
// existing person is never renamed.
import { writeIdentityMap } from '../../lib/identity.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { openStore } from '../../lib/planstore.ts';
import { needBrain, usage, identityMapOf } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;
const NAME_OK = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]{1,80}$/u;

/** The id a person row gets for an owner string: the string itself when it is a valid id, else its lowercase hyphenated form; null when nothing usable is left. */
const personIdOf = (owner: string): string | null => {
  if (PERSON_ID.test(owner)) return owner;
  const slug = owner.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return PERSON_ID.test(slug) ? slug : null;
};

/** --from-owners: one person row for every owner of the current schedule that no person row names yet (id or name). Names are the owner strings, capacity is the configured cap. */
function fromOwners(ctx: Ctx): number {
  needBrain(ctx);
  const store = openStore(ctx), rows = store.readKind('person', { defaults: false });
  const known = new Set(rows.flatMap((p) => [p.id, p.name].filter((x): x is string => typeof x === 'string' && x !== '')));
  const counts = new Map<string, number>();
  for (const r of store.readKind('schedule', { defaults: false })) {
    if ((r.version ?? 'current') !== 'current' || typeof r.owner !== 'string' || r.owner === '' || known.has(r.owner)) continue;
    counts.set(r.owner, (counts.get(r.owner) ?? 0) + 1);
  }
  const taken = new Set(rows.map((p) => p.id)), add: { id: string; name: string; active: true }[] = [], skipped: string[] = [];
  for (const [owner, n] of [...counts].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const id = personIdOf(owner.trim());
    if (id === null || taken.has(id) || !NAME_OK.test(owner.trim())) { skipped.push(owner); continue; }
    taken.add(id); add.push({ id, name: owner.trim(), active: true });
    ctx.io.out(`added person ${oneLine(id, 60)} (${oneLine(owner.trim(), 80)}, ${n} ticket${n === 1 ? '' : 's'})`);
  }
  if (add.length) store.writeKind('person', [...rows, ...add], { precheck: true });
  for (const o of skipped) ctx.io.out(`skipped ${oneLine(o, 60)}: not usable as a person id; add it by hand: plangraph record link person REF PERSON --name NAME`);
  if (!add.length && !skipped.length) ctx.io.out('every owner of the schedule already has a person row');
  else if (add.length) ctx.io.out('the new people have the configured capacity and no tracker or git mapping; map each with plangraph record link person REF PERSON, then run plangraph maintain build');
  ctx.io.data?.({ added: add.map((a) => a.id), skipped }, { next: add.length ? ['plangraph maintain build'] : [] });
  return 0;
}

function identityMap(ctx: Ctx, args: Args<{ name?: string; 'from-owners'?: boolean }>): number {
  if (args.values['from-owners']) {
    if (args.positionals.length || args.values.name !== undefined) throw usage('--from-owners takes no REF, PERSON or --name');
    return fromOwners(ctx);
  }
  const [ref, person] = args.positionals;
  if (!ref || !person) throw usage('usage: plangraph record link person REF PERSON [--name NAME] | --from-owners');
  needBrain(ctx);
  const store = openStore(ctx), rows = store.readKind('person', { defaults: false }), name = args.values.name;
  const existing = rows.find((p) => p.id === person);
  // a person is a row of people.jsonl or an owner the schedule names (`status --person` lists both): one definition for the lookup and the error
  const scheduled = existing === undefined && store.readKind('schedule', { defaults: false }).some((r) => r.owner === person);
  if (scheduled && name === undefined) {
    ctx.io.out(`${oneLine(person, 60)} is an owner in the schedule and not a row of people (map it as is, or add the row with --name NAME)`);
  } else if (existing) {
    if (name !== undefined && name !== existing.name) throw usage(`${oneLine(person, 60)} already exists as "${oneLine(String(existing.name ?? ''), 80)}": a person is not renamed here`);
  } else if (name === undefined) {
    const swapped = rows.some((p) => p.id === ref) || store.readKind('schedule', { defaults: false }).some((r) => r.owner === ref);
    throw usage(swapped
      ? `the arguments are in the wrong order: ${oneLine(ref, 60)} is a person of the plan and ${oneLine(person, 60)} is not; the order is REF (the tracker or git name) then PERSON: plangraph record link person ${oneLine(person, 60)} ${oneLine(ref, 60)}`
      : `unknown person ${oneLine(person, 60)}: not in people and not an owner in the schedule (the order is REF PERSON: the tracker or git name, then the plan person); pass --name NAME to add it`);
  } else {
    if (!PERSON_ID.test(person)) throw usage('a new person id is lowercase letters, digits and hyphens, at most 60 characters');
    if (!NAME_OK.test(name.trim())) throw usage('--name is one line of 1 to 80 characters');
    store.writeKind('person', [...rows, { id: person, name: name.trim(), active: true }], { precheck: true });
    ctx.io.out(`added person ${oneLine(person, 60)} (${oneLine(name.trim(), 80)})`);
  }
  const map = identityMapOf(ctx);
  map.byRef[ref] = person;
  writeIdentityMap(ctx.dir, map);
  ctx.io.out(`mapped ${oneLine(ref, 120)} to ${oneLine(person, 60)}`);
  return 0;
}

export const commands: CommandMap = {
  'record link person': {
    run: identityMap as never, positionals: [0, 2], writes: 'text', guard: 'strict', options: { name: { type: 'string' }, 'from-owners': { type: 'boolean' } },
    summary: 'REF PERSON [--name NAME]: map a tracker or git ref to a plan person in the local cache/identities.json (0600, never committed); --name adds the person when it does not exist; --from-owners adds a person for every schedule owner that has none',
  },
};
