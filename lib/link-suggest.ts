// lib/link-suggest.ts: which tracker issues belong to which plan task, judged by title. Pure; no I/O. One plan task is one tracker issue, so every other
// issue that matches a task is a violator the tracker owner closes or merges, and an issue no task matches is an orphan. No title pattern is built in:
// `strip` (config links.strip) is whatever the repository's tracker appends to a title (a part suffix, a bracketed tag); with none, titles compare as written.
export interface PlanTask { key: string; title: string; sp: number | null; linked: string | null }
export interface TrackerIssue { key: string; title: string; points: number | null; status: string }
export interface LinkOpts { strip: RegExp | null; minScore: number; ignore: ReadonlySet<string>; /** closed tracker statuses: a task whose extra issues are all closed is history, not a violator */ closed?: ReadonlySet<string> }
export interface LinkReport {
  violators: Array<{ task: string; keep: string; extra: string[] }>;
  suggested: Array<{ task: string; key: string; score: number }>;
  orphans: Array<{ key: string; nearest: string; score: number }>;
  pointsGap: Array<{ task: string; plan: number; tracker: number }>;
  lowest: Array<{ task: string; key: string; score: number }>;
}

/** The id format of the map `trackMapOf` writes: group 1 is the plan slug, group 2 the task id; a part carries a `.pN` suffix. */
export const TRACK_MAP_ID_PATTERN = '^T:([^#]+)#([^.]+)';

const tokens = (title: string, strip: RegExp | null): Set<string> => {
  const g = strip === null ? null : new RegExp(strip.source, strip.flags.includes('g') ? strip.flags : `${strip.flags}g`);
  const s = (g === null ? title : title.replace(g, ' ')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return new Set(s === '' ? [] : s.split(' '));
};
const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
};
const num = (key: string): number => { const m = /(\d+)$/.exec(key); return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER; };
const byKey = (a: string, b: string): number => num(a) - num(b) || (a < b ? -1 : a > b ? 1 : 0);
const round = (n: number): number => Math.round(n * 1000) / 1000;

/** The one tracker issue whose title best matches `title`, with its score: null when none reaches `minScore` or two issues tie for the best (an ambiguous match is no match). Pure; the same title rules as `suggestLinks`. */
export function bestIssue(title: string, issues: readonly { key: string; title: string }[], opts: { strip: RegExp | null; minScore: number }): { key: string; score: number } | null {
  const a = tokens(title, opts.strip);
  let best = '', top = 0, second = 0;
  for (const i of issues) {
    const s = jaccard(a, tokens(i.title, opts.strip));
    if (s > top) { second = top; top = s; best = i.key; } else if (s > second) second = s;
  }
  return best !== '' && top >= opts.minScore && top > second ? { key: best, score: round(top) } : null;
}

export function suggestLinks(tasks: readonly PlanTask[], issues: readonly TrackerIssue[], opts: LinkOpts): LinkReport {
  const tk = tasks.map((t) => ({ t, tok: tokens(t.title, opts.strip) }));
  const linkedKeys = new Set(tasks.flatMap((t) => (t.linked === null ? [] : [t.linked])));
  const owned = new Map<string, Array<{ key: string; score: number }>>();
  for (const t of tasks) if (t.linked !== null) owned.set(t.key, [{ key: t.linked, score: 1 }]);
  const orphans: LinkReport['orphans'] = [];
  for (const i of [...issues].sort((a, b) => byKey(a.key, b.key))) {
    if (linkedKeys.has(i.key) || opts.ignore.has(i.key)) continue;
    const tok = tokens(i.title, opts.strip);
    let best = '', bestScore = 0, second = 0;
    for (const { t, tok: tt } of tk) { const s = jaccard(tok, tt); if (s > bestScore) { second = bestScore; bestScore = s; best = t.key; } else if (s > second) second = s; }
    if (best !== '' && bestScore >= opts.minScore && bestScore > second) owned.set(best, [...(owned.get(best) ?? []), { key: i.key, score: round(bestScore) }]);
    else orphans.push({ key: i.key, nearest: best, score: round(bestScore) });
  }
  const byTask = new Map(tasks.map((t) => [t.key, t]));
  const issueBy = new Map(issues.map((i) => [i.key, i]));
  const violators: LinkReport['violators'] = [], suggested: LinkReport['suggested'] = [], pointsGap: LinkReport['pointsGap'] = [];
  for (const [task, list] of [...owned.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const t = byTask.get(task) as PlanTask, keys = list.map((x) => x.key);
    if (keys.length > 1) {
      const sorted = [...keys].sort(byKey), isClosed = (k: string): boolean => (opts.closed?.has(issueBy.get(k)?.status ?? '') ?? false);
      const keep = t.linked ?? sorted.find((k) => !isClosed(k)) ?? sorted[0] as string, extra = sorted.filter((k) => k !== keep);
      if (extra.every(isClosed)) { if (t.linked === null) suggested.push({ task, key: keep, score: (list.find((x) => x.key === keep)?.score ?? 0) }); } // the extras are delivered history: nothing for the tracker owner to close
      else violators.push({ task, keep, extra });
    } else if (t.linked === null) suggested.push({ task, key: keys[0] as string, score: (list[0] as { score: number }).score });
    const pts = keys.map((k) => issueBy.get(k)?.points ?? null);
    if (t.sp !== null && pts.every((p): p is number => p !== null)) { const sum = pts.reduce((a, b) => a + b, 0); if (sum !== t.sp) pointsGap.push({ task, plan: t.sp, tracker: sum }); }
  }
  const lowest = [...suggested, ...violators.flatMap((v) => (byTask.get(v.task)?.linked ? [] : [{ task: v.task, key: v.keep, score: (owned.get(v.task)?.find((x) => x.key === v.keep)?.score ?? 0) }]))].sort((a, b) => a.score - b.score || (a.task < b.task ? -1 : 1)).slice(0, 10);
  return { violators, suggested, orphans: orphans.sort((a, b) => byKey(a.key, b.key)), pointsGap, lowest };
}

/** The map `record link plan --track-map` reads: the first key under the task id, the others as `.pN` parts, with `TRACK_MAP_ID_PATTERN` as its id pattern. */
export function trackMapOf(r: LinkReport): Record<string, string> {
  const out: Record<string, string> = {};
  const id = (task: string): string | null => { const m = /^sp:([^/]+)\/(.+)$/.exec(task); return m ? `T:${m[1]}#${m[2]}` : null; };
  for (const s of r.suggested) { const k = id(s.task); if (k) out[k] = s.key; }
  for (const v of r.violators) { const k = id(v.task); if (!k) continue; out[k] = v.keep; v.extra.forEach((e, n) => { out[`${k}.p${n + 1}`] = e; }); }
  return out;
}
