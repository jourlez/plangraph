// lib/conformance.ts: the rules a finished plan must satisfy, each an exact deterministic check over plain rows. Pure: no I/O, no clock, no network. The rules are
// chosen by the `conformance` section of config.json (a rule that is not named is not run), so the tool stays general. Every rule says what it proves and what it cannot.

export interface ConfTask {
  key: string; title: string; sp: number | null; owner: string | null; sprint: number | null; open: boolean;
  /** the plan epic key, and the plan document the task belongs to (null when it has none) */ epic: string | null; plan: string | null;
  /** how many files the task lists */ files: number;
  /** the plan text says the task touches no file (`**Files:** none (reason)`): the reason, else null */ noFiles?: string | null;
  /** the tracker keys its links name */ issues: readonly string[];
}
export interface ConfInput {
  tasks: readonly ConfTask[];
  /** plan epic key -> its tracker issue key (null when it has none) */ epicIssue: ReadonlyMap<string, string | null>;
  edges: ReadonlyArray<{ consumer: string; producer: string }>;
  /** tracker issue key -> its parent key, for the issues observed (an issue absent here is not checked) */ parentOf: ReadonlyMap<string, string | null>;
  /** tracker issue keys in scope that no plan task owns */ unownedIssues: readonly string[];
  /** config first_sprint: the first sprint the load window applies to (null: the first sprint that holds open work) */ firstSprint?: number | null;
  caps: Readonly<Record<string, number>>; minPerSprint: Readonly<Record<string, number>>;
  /** requirement ids with no task, fragments no one waived, and links read as suspect (null: the project has no requirements profile) */ requirements: { uncovered: readonly string[]; fragments: readonly string[]; suspect: readonly string[] } | null;
  /** open producers of tasks counted Done: "consumer needs producer" */ doneOverOpen: readonly string[];
}
export interface RuleResult { rule: string; ran: boolean; checked: number; violations: string[]; proves: string; cannot: string }

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

const RULES = ['load', 'handoff', 'epics', 'parent', 'one_to_one', 'max_points', 'titles', 'files', 'requirements', 'done_over_open'] as const;

const res = (rule: string, checked: number, violations: string[], proves: string, cannot: string): RuleResult => ({ rule, ran: true, checked, violations, proves, cannot });

interface TitleOptions { verbs: ReadonlySet<string>; exempt: ReadonlySet<string>; words: ReadonlyArray<readonly [string, RegExp]>; forbid: readonly RegExp[]; maxLen: number }
type Ticket = Pick<ConfTask, 'key' | 'title' | 'sp'>;
/** The options of `max_points` and `titles` (null: the rule does not run), with one text per option that cannot be read. Such an option is left out and the others still count. */
function ticketOptions(cfg: Rec): { max: number | null; titles: TitleOptions | null; problems: string[] } {
  const problems: string[] = [], bad = (at: string, v: unknown, why: string): void => { problems.push(`conformance.${at} ${JSON.stringify(v).slice(0, 80)} ${why}`); };
  const given = (v: unknown): boolean => v !== undefined && v !== null, on = (v: unknown): boolean => v !== undefined && v !== false, isObj = (v: unknown): boolean => typeof v === 'object' && !Array.isArray(v);
  const number = (at: string, v: unknown): number | null => { if (typeof v === 'number') return v; bad(at, v, 'is not a number'); return null; };
  const texts = (at: string, v: unknown): string[] | null => { if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v.map(String); bad(at, v, 'is not a list of texts'); return null; };
  let max: number | null = null, titles: TitleOptions | null = null;
  if (on(cfg.max_points)) {
    const v = cfg.max_points, inner = obj(v).max;
    max = v === true || !given(v) || (isObj(v) && !given(inner)) ? 8 : isObj(v) ? number('max_points.max', inner) : number('max_points', v);
  }
  if (on(cfg.titles)) {
    const o = obj(cfg.titles);
    if (given(cfg.titles) && cfg.titles !== true && !isObj(cfg.titles)) bad('titles', cfg.titles, 'is not an object of options');
    else {
      // a letter with an accent has two spellings in Unicode: verbs, forbidden words and titles are compared in the composed one (NFC)
      const plain = (at: string, v: unknown): string[] => ((given(v) ? texts(at, v) : null) ?? []).map((x) => x.trim().normalize('NFC')).filter(Boolean);
      const verbs = new Set(plain('titles.verbs', o.verbs).map((x) => x.toLowerCase()));
      // forbid_words: plain words or names that may not appear in a title (a whole word, any letter case); no pattern to write
      const words = plain('titles.forbid_words', o.forbid_words).map((w) => [w, new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu')] as const);
      // only a list replaces the default pattern: a forbid that cannot be read is named and changes nothing
      const forbid = ((given(o.forbid) ? texts('titles.forbid', o.forbid) : null) ?? ['\\(part \\d+ of \\d+\\)']).flatMap((x) => { try { return [new RegExp(x, 'i')]; } catch (e) { bad('titles.forbid', x, `is not a valid pattern: ${e instanceof Error ? e.message : String(e)}`); return []; } });
      // verbs_except: tickets the verb rule does not judge (the ones that existed when the rule was switched on); every other rule still does
      const exempt = new Set(plain('titles.verbs_except', o.verbs_except));
      titles = { verbs, exempt, words, forbid, maxLen: (given(o.max_length) ? number('titles.max_length', o.max_length) : null) ?? 100 };
    }
  }
  return { max, titles, problems };
}
function maxPointsRule(tasks: readonly Ticket[], max: number): RuleResult {
  const v = tasks.filter((t) => t.sp !== null && t.sp > max).map((t) => `${t.key}: ${t.sp} points`).sort();
  return res('max_points', tasks.length, v, `no task has more than ${max} points`, 'that a task of 8 points or less is small enough');
}
// a title may start with the key of its ticket (`ABC-12 Add the export`, `TMP-A10: Decide ...`): the verb is the word after it
const LEAD_KEY = /^[A-Z][A-Z0-9_]*-[A-Z]{0,2}\d+[a-z]?:?\s+/;
function titlesRule(tasks: readonly Ticket[], { verbs, exempt, words, forbid, maxLen }: TitleOptions): RuleResult {
  const v: string[] = [];
  for (const t of tasks) {
    const title = t.title.normalize('NFC'), w = title.trim().replace(LEAD_KEY, '').split(/\s+/)[0]?.toLowerCase() ?? '', word = words.find(([, r]) => r.test(title))?.[0];
    const why = verbs.size > 0 && !exempt.has(t.key) && !verbs.has(w) ? `starts with "${w}", not a listed verb` : word !== undefined ? `holds the word "${word}", which may not appear in a title` : forbid.some((r) => r.test(t.title)) ? 'holds a forbidden pattern' : title.length > maxLen ? `is ${title.length} characters, the limit is ${maxLen}` : /[.:;,]$/.test(t.title.trim()) ? 'ends with punctuation' : '';
    if (why !== '') v.push(`${t.key} "${t.title.slice(0, 80)}" ${why}`);
  }
  return res('titles', tasks.length, v, 'every title starts with a listed verb, holds no forbidden pattern, fits the length limit and has no trailing punctuation', 'that a title is clear or true to the work');
}

/** Every rule the config names, in a fixed order. @throws Error for a rule name that does not exist or an option of the wrong kind. */
export function conformance(input: ConfInput, cfgIn: unknown): RuleResult[] {
  const cfg = obj(cfgIn);
  for (const k of Object.keys(cfg)) if (k !== 'block_apply' && !(RULES as readonly string[]).includes(k)) throw new Error(`config conformance.${k} is not a rule (${RULES.join(', ')})`);
  const mine = ticketOptions(cfg);
  if (mine.problems.length > 0) throw new Error(`config ${mine.problems.join('; ')}`);
  const out: RuleResult[] = [];
  const on = (r: string): boolean => cfg[r] !== undefined && cfg[r] !== false;
  const open = input.tasks.filter((t) => t.open), byKey = new Map(input.tasks.map((t) => [t.key, t]));

  if (on('load')) {
    const o = obj(cfg.load), above = num(o.above, 10), checkMin = o.min !== false;
    const load = new Map<string, number>(); let last = 0;
    for (const t of input.tasks) { if (t.sprint === null || t.owner === null || t.sp === null) continue; const k = `${t.owner}\0${t.sprint}`; load.set(k, (load.get(k) ?? 0) + t.sp); }
    for (const t of open) if (t.sprint !== null && t.sprint > last) last = t.sprint;
    const first = input.firstSprint ?? Math.min(...open.filter((t) => t.sprint !== null).map((t) => t.sprint as number), last);
    const v: string[] = []; let n = 0;
    for (const [p, cap] of Object.entries(input.caps).sort()) {
      if (p === 'default') continue;
      const min = input.minPerSprint[p] ?? null;
      for (let s = first; s <= last; s++) {
        n++; const l = load.get(`${p}\0${s}`) ?? 0;
        if (l > cap + above) v.push(`${p} sprint ${s}: ${l} is above ${cap + above}`);
        else if (checkMin && min !== null && s !== last && l < min) v.push(`${p} sprint ${s}: ${l} is below ${min}`);
      }
    }
    out.push(res('load', n, v, `every person-sprint from sprint ${first} to ${last} holds at most cap+${above} points${checkMin ? ' and, except in the last sprint, at least min_per_sprint' : ''} (open plus frozen Done work; the command check --independent --enforce-min proves the same minimum from the independent verifier)`, 'that the points are honest estimates'));
  }
  if (on('handoff')) {
    const v: string[] = []; let n = 0;
    for (const e of input.edges) {
      const c = byKey.get(e.consumer), p = byKey.get(e.producer);
      if (c === undefined || p === undefined || !c.open || !p.open || c.sprint === null || p.sprint === null) continue;
      n++;
      if (c.owner !== p.owner && c.sprint <= p.sprint) v.push(`${e.consumer} (${c.owner ?? 'nobody'}, sprint ${c.sprint}) needs ${e.producer} (${p.owner ?? 'nobody'}, sprint ${p.sprint})`);
    }
    out.push(res('handoff', n, v, 'a dependency between two different people always puts the consumer in a later sprint than the producer (same sprint only for one person)', 'that a dependency makes sense, or that the plan lists every real dependency'));
  }
  if (on('epics')) {
    const perPlan = new Map<string, Set<string>>(), perEpic = new Map<string, Set<string>>(), v: string[] = [];
    for (const t of input.tasks) {
      if (t.plan === null) continue;
      const e = t.epic ?? '(none)';
      (perPlan.get(t.plan) ?? perPlan.set(t.plan, new Set()).get(t.plan) as Set<string>).add(e);
      (perEpic.get(e) ?? perEpic.set(e, new Set()).get(e) as Set<string>).add(t.plan);
    }
    for (const [p, es] of [...perPlan].sort()) if (es.size > 1 || es.has('(none)')) v.push(`plan ${p} has ${es.size} epics: ${[...es].sort().join(', ')}`);
    for (const [e, ps] of [...perEpic].sort()) if (ps.size > 1 && e !== '(none)') v.push(`epic ${e} holds ${ps.size} plans`);
    if (obj(cfg.epics).require_tracker === true) for (const [e, issue] of [...input.epicIssue].sort()) if (issue === null) v.push(`epic ${e} has no tracker epic`); // off until the push has created them
    out.push(res('epics', perPlan.size, v, 'one plan document is one epic (with `{"require_tracker": true}`, each epic also has a tracker epic)', 'that the epic is the right grouping of the work'));
  }
  if (on('parent')) {
    const v: string[] = []; let n = 0;
    for (const t of input.tasks) {
      if (t.epic === null || t.issues.length === 0) continue;
      const want = input.epicIssue.get(t.epic) ?? null;
      for (const i of t.issues) {
        if (!input.parentOf.has(i)) continue;
        n++; const got = input.parentOf.get(i) ?? null;
        if (want !== null && got !== want) v.push(`${t.key} ${i}: parent ${got ?? 'none'}, its plan epic is ${want}`);
      }
    }
    out.push(res('parent', n, v, 'each linked tracker issue sits under the tracker epic of its plan', 'issues the tracker data does not hold (they are not counted)'));
  }
  if (on('one_to_one')) {
    const v: string[] = [], owner = new Map<string, string[]>();
    for (const t of input.tasks) {
      if (t.issues.length > 1) v.push(`${t.key} is linked to ${t.issues.length} issues: ${t.issues.join(', ')}`);
      for (const i of t.issues) (owner.get(i) ?? owner.set(i, []).get(i) as string[]).push(t.key);
    }
    for (const [i, ks] of [...owner].sort()) if (ks.length > 1) v.push(`issue ${i} is claimed by ${ks.join(', ')}`);
    for (const i of input.unownedIssues) v.push(`issue ${i} has no plan task`);
    out.push(res('one_to_one', input.tasks.length, v, 'no task has two tracker issues, no issue has two tasks, no issue in scope is without a task', 'that a task has an issue yet (an unlinked task is created by the push)'));
  }
  if (mine.max !== null) out.push(maxPointsRule(input.tasks, mine.max));
  if (mine.titles !== null) out.push(titlesRule(input.tasks, mine.titles));
  if (on('files')) {
    const ex = obj(obj(cfg.files).exempt), v: string[] = [];
    for (const t of input.tasks) if (t.files === 0 && (t.noFiles ?? null) === null && !Object.hasOwn(ex, t.key) && !Object.keys(ex).some((p) => p.endsWith('*') && t.key.startsWith(p.slice(0, -1)))) v.push(`${t.key} lists no file and has no exemption`);
    out.push(res('files', input.tasks.length, v, 'every task lists its affected files, or declares `**Files:** none (reason)` in its plan, or carries a stated exemption in conformance.files.exempt', 'that a listed file is the right one'));
  }
  if (on('requirements')) {
    const r = input.requirements, v: string[] = r === null ? [] : [...r.uncovered.map((x) => `${x} has no task`), ...r.fragments.map((x) => `${x} is a fragment nobody waived`), ...r.suspect.map((x) => `${x} has a suspect link`)];
    out.push(res('requirements', r === null ? 0 : r.uncovered.length + r.fragments.length + r.suspect.length, v, 'every requirement reaches a task or is waived with a reason, and no link is flagged suspect', 'that a task really satisfies the requirement it is linked to'));
  }
  if (on('done_over_open')) {
    const acc = obj(obj(cfg.done_over_open).accepted), v = input.doneOverOpen.filter((x) => typeof acc[x] !== 'string' || String(acc[x]).trim() === '');
    out.push(res('done_over_open', input.doneOverOpen.length, v, 'no Done task needs a producer that is still open, unless that pair is listed in conformance.done_over_open.accepted with a reason', 'that the Done claim itself is true (check --done reads the code)'));
  }
  return out;
}

/** The ticket rules of a conformance section (`max_points`, `titles`) over the given tickets, for `plangraph check`: the other rules need the tracker and the requirements and stay with
 *  `check --conformance`. No result when the section names neither rule. `problems`: one text per option that cannot be read (conformance() throws for it); what can be read is still checked. */
export function ticketRules(tickets: readonly Ticket[], cfgIn: unknown): { results: RuleResult[]; problems: string[] } {
  const { max, titles, problems } = ticketOptions(obj(cfgIn));
  return { results: [...(max === null ? [] : [maxPointsRule(tickets, max)]), ...(titles === null ? [] : [titlesRule(tickets, titles)])], problems };
}
