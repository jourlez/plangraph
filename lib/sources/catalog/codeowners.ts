// CODEOWNERS: which owner owns how many files of a repository, by the rule GitHub applies: of all the rules that match a path, the last one wins; a rule with no owner leaves the path unowned.
// Pure. The rule list and the matching glob are the ones of lib/graph/repo.ts (the same reading as the git source); section headers (`[Name]`, `^[Name]`) are skipped.
import { globRe, parseCodeowners } from '../../graph/repo.ts';
import type { Glob } from '../../graph/repo.ts';

/** Where GitHub looks, in its order: the first that exists is the file. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
export const MAX_RULES = 1000, MAX_MATCH_TESTS = 1_500_000;

export interface OwnerShare { owner: string; files: number; patterns: Array<{ pattern: string; files: number }> }
export interface Ownership { owners: OwnerShare[]; rules: number; unowned: number; /** false when the work budget ran out: the counts are partial */ complete: boolean }

export function ownership(text: string, paths: readonly string[], budget: number = MAX_MATCH_TESTS): Ownership {
  const all = parseCodeowners(text).filter((r) => !r.pattern.startsWith('[') && !r.pattern.startsWith('^['));
  const rules = all.slice(0, MAX_RULES).map((r) => ({ ...r, glob: globRe(r.pattern) as Glob }));
  const byOwner = new Map<string, Map<string, number>>();
  let unowned = 0, tests = 0, done = 0;
  for (const p of paths) {
    if (tests >= budget) break;
    done++;
    let hit: (typeof rules)[number] | undefined;
    for (let i = rules.length - 1; i >= 0; i--) { tests++; if ((rules[i] as (typeof rules)[number]).glob.test(p)) { hit = rules[i]; break; } }
    if (!hit || hit.owners.length === 0) { unowned++; continue; }
    for (const o of new Set(hit.owners)) {
      const m = byOwner.get(o) ?? new Map<string, number>();
      byOwner.set(o, m);
      m.set(hit.pattern, (m.get(hit.pattern) ?? 0) + 1);
    }
  }
  const owners = [...byOwner].map(([owner, m]): OwnerShare => ({ owner, files: [...m.values()].reduce((a, b) => a + b, 0), patterns: [...m].map(([pattern, files]) => ({ pattern, files })).sort((a, b) => b.files - a.files || (a.pattern < b.pattern ? -1 : 1)) })).sort((a, b) => (a.owner < b.owner ? -1 : 1));
  return { owners, rules: rules.length, unowned, complete: done >= paths.length };
}

/** How an owner handle is read: an email or a `@login` is a person, `@org/team` a team. Anything else (a bare word) is not an owner GitHub accepts. */
export function ownerKind(handle: string): { kind: 'email'; email: string } | { kind: 'login'; login: string } | { kind: 'team'; id: string } | null {
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(handle)) return { kind: 'email', email: handle };
  if (/^@[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/.test(handle)) return { kind: 'login', login: handle.slice(1) };
  if (/^@[A-Za-z0-9][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(handle)) return { kind: 'team', id: `owner:${handle.toLowerCase()}` };
  return null;
}
