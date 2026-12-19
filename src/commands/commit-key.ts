// plangraph check commit-msg FILE: the commit-msg hook's check (no network, no model, no index). It reads the message file git passes, and when
// the message names no ticket key (config.json commit_key) it prints one line to stderr and exits 0 (mode warn, the default) or 1 (mode block).
// plangraph check --commits [RANGE]: read-only coverage report of the commits in a range (see commitCoverage). Both live here; the second is
// dispatched from the merged `check` command in surface.ts.
import fs from 'node:fs';
import { readCapped } from '../../lib/jsonl.ts';
import { commitKeyRules, judge, missingLine } from '../../lib/commit-key.ts';
import { spawnLines, gitBytes } from '../../lib/gitsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const rulesOf = (ctx: Ctx) => { try { return commitKeyRules(ctx.config()); } catch { return commitKeyRules({}); } }; // a bad config never blocks a commit

function commitMsg(ctx: Ctx, args: Args): number {
  if (!fs.existsSync(ctx.dir)) return 0; // no plan here: nothing to enforce
  const file = args.positionals[0] as string;
  let text: string;
  try { text = readCapped(file, 1 << 20); } catch { return 0; } // an unreadable message file is git's problem, never ours
  const rules = rulesOf(ctx);
  if (judge(rules, text) !== 'unkeyed') return 0;
  ctx.io.err(missingLine(rules));
  return rules.mode === 'block' ? 1 : 0;
}

const SAFE_RANGE = /^[A-Za-z0-9_.\/@^~{}+-]+$/;
const DEFAULT_COUNT = 200, MAX_COUNT = 20000, SUBJECT_CAP = 20, AUTHOR_CAP = 20;

export async function commitCoverage(ctx: Ctx, range: string | undefined): Promise<number> {
  if (range !== undefined && (range.length > 200 || range.startsWith('-') || !SAFE_RANGE.test(range))) throw usage('RANGE must be a git revision or range such as main..HEAD (letters, digits and . _ / @ ^ ~ { } + - only)');
  const rules = rulesOf(ctx);
  const argv = ['-C', ctx.root, '-c', 'core.hooksPath=/dev/null', 'log', '-z', `--max-count=${range === undefined ? DEFAULT_COUNT : MAX_COUNT}`, '--format=%an%x1f%B', ...(range === undefined ? [] : [range]), '--'];
  let keyed = 0, exempt = 0, total = 0;
  const per = new Map<string, { keyed: number; commits: number }>(), unkeyed: string[] = [];
  try {
    await spawnLines('git', argv, (tok) => {
      const i = tok.indexOf('\x1f');
      if (i < 0) return;
      const author = tok.slice(0, i).replace(/^\n+/, '') || 'unknown', message = tok.slice(i + 1), v = judge(rules, message);
      total++;
      if (v === 'exempt') { exempt++; return; }
      const a = per.get(author) ?? { keyed: 0, commits: 0 };
      a.commits++; if (v === 'keyed') { keyed++; a.keyed++; } else unkeyed.push(oneLine(message.trim().split('\n')[0] ?? '', 100));
      per.set(author, a);
    }, { delimiter: '\0', maxBytes: 64 * 1024 * 1024 });
  } catch (e) {
    if (range !== undefined) throw usage('RANGE is not a revision git knows here');
    if ((e as { code?: string }).code === 'TOO_LARGE') throw e;
  }
  const counted = keyed + unkeyed.length, share = counted === 0 ? null : keyed / counted;
  const pct = share === null ? 'n/a' : `${Math.round(share * 1000) / 10}%`;
  const lines = [`commits naming a ticket key: ${keyed} of ${counted} (${pct}); ${exempt} exempt (merge, revert, fixup, dependency bumps); ${total} read${range === undefined ? ` (default: last ${DEFAULT_COUNT} of the current branch)` : ` in ${oneLine(range, 80)}`}`, `key pattern: ${rules.pattern}`];
  { // branches: a key in a branch name is the other link a code host reads; the main branches are left out
    try {
      const names = gitBytes(ctx.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], { stderr: 'ignore' }).toString('utf8').split('\n').map((n) => n.trim()).filter((n) => n !== '' && !/^(?:[^/]+\/)?(?:main|master|develop|HEAD|origin|release[-/].*)$/.test(n));
      const re = new RegExp(rules.key.source, 'i'), named = names.filter((n) => re.test(n)).length;
      if (names.length) lines.push(`branches naming a ticket key: ${named} of ${names.length} (${Math.round((named / names.length) * 1000) / 10}%)`);
    } catch { /* no branch listing here: the commit report stands alone */ }
  }
  const authors = [...per.entries()].sort((a, b) => b[1].commits - a[1].commits || (a[0] < b[0] ? -1 : 1));
  if (authors.length) { lines.push('per author (with a key / commits):'); for (const [n, a] of authors.slice(0, AUTHOR_CAP)) lines.push(`  ${oneLine(n, 60)}: ${a.keyed} / ${a.commits}`); if (authors.length > AUTHOR_CAP) lines.push(`  ... and ${authors.length - AUTHOR_CAP} more`); }
  if (unkeyed.length) { lines.push(`commits without a key (${unkeyed.length}${unkeyed.length > SUBJECT_CAP ? `, first ${SUBJECT_CAP} shown` : ''}):`); for (const s of unkeyed.slice(0, SUBJECT_CAP)) lines.push(`  ${s}`); }
  const fail = rules.minShare !== null && (share ?? 0) < rules.minShare;
  if (rules.minShare !== null) lines.push(`min_share ${rules.minShare}: ${fail ? 'not met' : 'met'}`);
  for (const l of lines) ctx.io.out(l);
  ctx.io.data?.({ keyed, counted, exempt, total, share, pattern: rules.pattern, minShare: rules.minShare, met: !fail, authors: Object.fromEntries(authors.map(([n, a]) => [n, a])), unkeyed: unkeyed.slice(0, SUBJECT_CAP) }, { next: [] });
  return fail ? 1 : 0;
}

export const commands: CommandMap = {
  'check commit-msg': {
    run: commitMsg as never, positionals: [1, 1], writes: 'none', guard: 'none', options: {},
    summary: 'FILE: the commit-msg hook check; warns (or with commit_key.mode block refuses) a commit message that names no ticket key; reads config.json only',
  },
};
