// lib/split-from-tracker.ts: the split list `record split --from-tracker` builds from the tracker. Pure.
// A task the tracker holds as several issues titled `<title> (part n of m)` under one parent is one group; the issue the plan task is linked to keeps the task id and the
// others become its parts, in part order. When every part's ticket text names its steps (`part 2 of 3: steps 8-11`), each part carries that range.
export interface TrackerIssue { key: string; title: string; parent: string; points: number | null; description: string }
export interface SplitItem { task: string; parts: Array<{ title: string; points: number | null; jira: string; steps?: [number, number] }> }
const PART_SUFFIX = /\s*\(part (\d+) of (\d+)\)\s*$/i;
const STEPS = /steps?\s+(\d+)\s*(?:-|–|to)\s*(\d+)/i;

/** @param linked tracker issue key -> the plan task it is linked to */
export function splitsFromTracker(issues: readonly TrackerIssue[], linked: ReadonlyMap<string, string>): { items: SplitItem[]; skipped: string[] } {
  const groups = new Map<string, Array<{ n: number; i: TrackerIssue }>>(), items: SplitItem[] = [], skipped: string[] = [];
  for (const i of issues) {
    const m = PART_SUFFIX.exec(i.title);
    if (m === null) continue;
    const k = `${i.title.replace(PART_SUFFIX, '').trim()}\0${i.parent}`;
    (groups.get(k) ?? groups.set(k, []).get(k) as Array<{ n: number; i: TrackerIssue }>).push({ n: Number(m[1]), i });
  }
  for (const [k, g] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const keeps = g.filter((x) => linked.has(x.i.key));
    if (g.length < 2) continue;
    if (keeps.length !== 1) { skipped.push(`${(k.split('\0')[0] ?? '').slice(0, 60)}: ${keeps.length} of its ${g.length} issues are linked to a plan task (need exactly one)`); continue; }
    const keep = keeps[0] as { n: number; i: TrackerIssue }, ordered = [keep, ...g.filter((x) => x !== keep).sort((a, b) => a.n - b.n || (a.i.key < b.i.key ? -1 : 1))];
    const ranges = ordered.map((x) => STEPS.exec(x.i.description));
    const steps = ranges.every((r) => r !== null);
    items.push({ task: linked.get(keep.i.key) as string, parts: ordered.map((x, j) => ({ title: x.i.title.replace(PART_SUFFIX, '').trim(), points: x.i.points, jira: x.i.key, ...(steps ? { steps: [Number((ranges[j] as RegExpExecArray)[1]), Number((ranges[j] as RegExpExecArray)[2])] as [number, number] } : {}) })) });
  }
  return { items, skipped };
}
