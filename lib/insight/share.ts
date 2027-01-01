// A person who holds a large part of all the names or commits is the sign of a wrong identity merge. Pure: person and repo rows in, warning lines out.

const DEFAULT_MAX_SHARE = 0.25;
/** Below these, a large share says nothing: one of three people may well have most of the commits, and everybody has a few names. */
const MIN_PEOPLE = 10, MIN_NAMES = 8;

interface PersonRow { id?: unknown; aliases?: unknown; bot?: unknown; gone?: unknown }
interface RepoRow { contributors?: unknown; gone?: unknown }

/** One line for each person, bots aside, who holds more than `max` of the commits in the contributor lists of the repo rows, or of the names of the person rows. */
export function shareWarnings(persons: readonly PersonRow[], repos: readonly RepoRow[], max: number = DEFAULT_MAX_SHARE): string[] {
  const live = persons.filter((p) => p.gone === undefined);
  if (live.length < MIN_PEOPLE) return [];
  const commits = new Map<string, number>();
  for (const r of repos) {
    if (r.gone !== undefined || !Array.isArray(r.contributors)) continue;
    for (const c of r.contributors as { person: string; commits: number }[]) commits.set(c.person, (commits.get(c.person) ?? 0) + c.commits);
  }
  const names = new Map(live.map((p) => [String(p.id), 1 + (Array.isArray(p.aliases) ? p.aliases.length : 0)]));
  const bots = new Set(live.filter((p) => p.bot === true).map((p) => String(p.id)));
  const over = (counts: ReadonlyMap<string, number>, what: string, least: number): string[] => {
    const total = [...counts.values()].reduce((n, v) => n + v, 0);
    return [...counts].filter(([id, n]) => names.has(id) && !bots.has(id) && n >= least && n > max * total).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, n]) => `PERSON_SHARE ${id} holds ${n} of ${total} ${what} (${Math.round((100 * n) / total)}%, over ${Math.round(100 * max)}%): check the merges of this person (docs/INSIGHT.md)`);
  };
  return [...over(commits, 'commits', 1), ...over(names, 'names', MIN_NAMES)];
}
