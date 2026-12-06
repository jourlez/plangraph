// plangraph status --identities --propose [--sys S] | list: read-only. `propose` matches the assignees seen in the observation cache and the git author
// names (cache/git-people.json) against plan people and prints suggestions (writes nothing). What matches no plan person is paired by name across the
// trackers and git into proposed new people (lib/identity.ts pairObserved). `list` prints the local map (cache/identities.json). Tracker and git text is untrusted: printed fenced.
import { oneLine } from '../../lib/sanitize.ts';
import { resolve, proposeIdentities, matchIdentity, deriveGroups, pairByActivity } from '../../lib/identity.ts';
import { readGitPeople, readGitActivity } from '../../lib/history/people.ts';
import { openStore } from '../../lib/planstore.ts';
import { PlangraphError } from '../errors.ts';
import { fenceBlock, needBrain, usage, identityMapOf } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX_LINES = 200;
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);

/** Observed assignees of the obs cache: one entry per distinct `<sys>:<assignee>`, sorted, and the assignee ref of each ticket key. */
function observed(ctx: Ctx, sys: string | undefined): { list: { ref: string; display: string }[]; keys: Map<string, string> } {
  const db = ctx.db();
  if (db.older) throw new PlangraphError('STALE', 'the index was built by an older plangraph', { hint: 'run `plangraph maintain build`' });
  const seen = new Map<string, string>(), keys = new Map<string, string>();
  for (const r of db.all('SELECT sys, xid, fields FROM obs') as { sys: string; xid?: unknown; fields: unknown }[]) {
    if (sys !== undefined && r.sys !== sys && !r.sys.startsWith(`${sys}:`)) continue;
    let f: unknown = r.fields; if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = null; } }
    const who = isObj(f) && typeof f.assignee === 'string' ? f.assignee.trim() : '';
    if (who) { seen.set(`${r.sys}:${who}`, who); if (typeof r.xid === 'string') keys.set(r.xid, `${r.sys}:${who}`); }
  }
  return { list: [...seen].map(([ref, display]) => ({ ref, display })).sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)), keys };
}

function identity(ctx: Ctx, args: Args<{ sys?: string }>): number {
  const [sub] = args.positionals;
  if (sub !== 'propose' && sub !== 'list') throw usage('identity needs a subcommand: propose [--sys S] | list');
  needBrain(ctx);
  if (sub === 'list') {
    const entries = Object.entries(identityMapOf(ctx).byRef).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    ctx.io.out(`${entries.length} mapped`);
    if (entries.length) ctx.io.outBlock(fenceBlock('identities', entries.slice(0, MAX_LINES).map(([r, p]) => `${oneLine(r, 120)} ${oneLine(p, 60)}`)));
    return 0;
  }
  const people = openStore(ctx).readKind('person', { defaults: false });
  const map = identityMapOf(ctx);
  const git = Object.entries(readGitPeople(ctx.dir)).filter(([sys]) => args.values.sys === undefined || sys === args.values.sys || sys.startsWith(`${args.values.sys}:`)).map(([ref, display]) => ({ ref, display }));
  const seen = observed(ctx, args.values.sys), links = pairByActivity(readGitActivity(ctx.dir), seen.keys);
  const obs = [...seen.list, ...git].filter((o) => resolve(map, o.ref, o.display) === null);
  const props = proposeIdentities(obs, people), got = new Set(props.map((p) => p.ref));
  const ambiguous = obs.filter((o) => !got.has(o.ref) && (matchIdentity(o.display, people)?.persons.length ?? 0) > 1);
  // an assignee or git author that matches no plan person (a repository that names no people yet) is paired by name into a proposed new person; the
  // ones that pair with nobody and are not git authors stay listed as unmatched, not dropped
  const amb = new Set(ambiguous.map((o) => o.ref)), rest = obs.filter((o) => !got.has(o.ref) && !amb.has(o.ref));
  const groups = deriveGroups(rest, links).filter((g) => g.refs.length > 1 || g.refs.some((r) => r.startsWith('git:')));
  const grouped = new Set(groups.flatMap((g) => g.refs)), unmatched = rest.filter((o) => !grouped.has(o.ref));
  ctx.io.out(`${props.length} proposed, ${ambiguous.length} ambiguous${unmatched.length ? `, ${unmatched.length} unmatched` : ''}${groups.length ? `, ${groups.length} new people` : ''}`);
  const lines = [...props.map((p) => `${oneLine(p.ref, 120)} ${oneLine(p.person, 60)} ${p.conf} ${p.why}`), ...ambiguous.map((o) => `${oneLine(o.ref, 120)} ambiguous`), ...unmatched.map((o) => `${oneLine(o.ref, 120)} no match`),
    ...groups.map((g) => `${g.id} ${oneLine(g.name, 80)} ${g.conf} ${g.refs.map((r) => oneLine(r, 120)).join(' ')}`)];
  if (lines.length) ctx.io.outBlock(fenceBlock('proposals', lines.slice(0, MAX_LINES)));
  if (lines.length > MAX_LINES) ctx.io.out(`truncated ${lines.length - MAX_LINES}`);
  if (!people.length && !lines.length) ctx.io.out('no plan people yet: plangraph record link person REF ID --name NAME');
  if (props.length) ctx.io.out('apply with: plangraph record link person REF PERSON');
  if (unmatched.length) ctx.io.out('add the person (plangraph record link person REF ID --name NAME), or map it: plangraph record link person REF PERSON');
  if (groups.length) ctx.io.out('add a new person and each of its refs: plangraph record link person REF ID --name NAME');
  return 0;
}

export const commands: CommandMap = {
  identity: {
    run: identity as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { sys: { type: 'string' } },
    summary: 'propose [--sys S]: suggest which plan person each observed tracker assignee is (prints only); list: show the local identity map',
  },
};
