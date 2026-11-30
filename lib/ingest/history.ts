// Requirement history over time (pure; the git calls live in src/commands/history-io.ts). A criterion is added, reworded, moved with its file,
// renumbered or removed: each spec file's revisions are parsed with the same criteria parser as `ingest requirements` and compared two by two,
// matching criteria by `ref` inside the file. A ref that vanished while a new ref carries near-identical text is a renumbering CANDIDATE: it is
// reported with its similarity and both histories stay apart, never merged. Text from commits and documents is untrusted data: only hashes,
// refs, dates and short sanitized names are kept, never the criterion text or the commit message.
import { createHash } from 'node:crypto';
import { oneLine } from '../sanitize.ts';
import { parseRequirementsDoc } from './requirements.ts';
import type { CriteriaOpts } from './requirements.ts';
import { readHistoryIds } from './formats.ts';

/** Criteria options plus the decision and errata ids read from messages and texts (config decisions.id_pattern and errata.id_pattern; see readHistoryIds). */
export type HistoryOpts = CriteriaOpts & { ids?: { re: RegExp; tickets: boolean } };
const DEFAULT_IDS = readHistoryIds({});

export const CHANGES = ['added', 'reworded', 'moved', 'renumbered', 'removed'] as const;
export type Change = (typeof CHANGES)[number];
/** One step of a criterion's life. `prev_hash` is the text before (absent for the first add); `from_ref` is set on `renumbered` (the ref it replaces). */
export interface Revision { commit: string; date: string; change: Change; text_hash: string; prev_hash?: string; by?: string; tickets?: string[]; decisions?: string[]; from_ref?: string }
/** A spec file as one commit left it; `text` is null when the commit deleted it. Oldest first. */
export interface Snapshot { commit: string; date: string; by: string; message: string; path: string; text: string | null }
export interface RenumberCandidate { spec: string; from: string; to: string; commit: string; similarity: number }
export interface FileHistory { criteria: Record<string, Revision[]>; candidates: RenumberCandidate[]; problems: string[] }

const NEAR = 0.8; // token overlap from which a vanished ref and a new ref read as one criterion
export const PAIR_BUDGET = 50_000; // added x removed pairs compared per commit; beyond it no more candidates are looked for (CUT_PAIRS)
const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g, KEEP = 5;

export const hashText = (t: string): string => createHash('sha256').update(t).digest('hex').slice(0, 16);
const tokens = (t: string): Set<string> => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
const overlap = (x: ReadonlySet<string>, y: ReadonlySet<string>): number => {
  if (!x.size && !y.size) return 1;
  let both = 0; for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
};
export const similarity = (a: string, b: string): number => overlap(tokens(a), tokens(b));
const TICKET_SHAPE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const uniq = (s: string, re: RegExp, not?: RegExp): string[] => [...new Set(s.match(re) ?? [])].filter((x) => !not?.test(x)).sort().slice(0, KEEP);
const cmpS = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The stem of a spec path: the file name without directories and extension, the name `--spec` takes. */
export const stemOf = (p: string): string => p.replace(/^.*\//, '').replace(/\.[^.]*$/, '');

/** An ISO-8601 instant in milliseconds. A date-only value (`2026-02-01`) is the END of that day in UTC, so a change made the same day is not later than it. NaN when unreadable. */
export const instant = (s: string): number => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T23:59:59.999Z` : s);
const later = (a: string, b: string): boolean => { const x = instant(a), y = instant(b); return !Number.isNaN(x) && !Number.isNaN(y) && x > y; };

/** Criteria of one document as ref -> text (the first row of a ref wins, as in the parser). */
export function criteriaOf(text: string | null, path: string, opts: CriteriaOpts = {}): Map<string, string> {
  const m = new Map<string, string>();
  if (text === null) return m;
  for (const n of parseRequirementsDoc(text, path, opts).nodes) if (typeof n.ref === 'string' && typeof n.text === 'string' && !m.has(n.ref)) m.set(n.ref, n.text);
  return m;
}

/** Incremental history of one spec file: `add` takes one snapshot (oldest first) and keeps only the criteria of the last one, so the texts of a long history never sit in memory together.
 * Refs index a null-prototype object: a ref named `__proto__` or `constructor` is an ordinary key. */
export function fileHistoryBuilder(spec: string, opts: HistoryOpts = {}, pairBudget: number = PAIR_BUDGET) {
  const ids = opts.ids ?? DEFAULT_IDS;
  const criteria: Record<string, Revision[]> = Object.create(null) as Record<string, Revision[]>, candidates: RenumberCandidate[] = [], problems: string[] = [];
  let prev = new Map<string, string>(), prevPath: string | undefined, cutSaid = false;
  const push = (ref: string, r: Revision): void => { (criteria[ref] ??= []).push(r); };
  return {
    add(s: Snapshot): void {
      const cur = criteriaOf(s.text, s.path, opts), by = oneLine(s.by, 60), base = { commit: s.commit, date: s.date, ...(by ? { by } : {}) };
      const links = (text: string): Pick<Revision, 'tickets' | 'decisions'> => {
        const tickets = uniq(s.message, TICKET), decisions = uniq(`${s.message}\n${text}`, ids.re, ids.tickets ? TICKET_SHAPE : undefined);
        return { ...(tickets.length ? { tickets } : {}), ...(decisions.length ? { decisions } : {}) };
      };
      const added = [...cur.keys()].filter((r) => !prev.has(r)).sort(), gone = [...prev.keys()].filter((r) => !cur.has(r)).sort();
      const near: Array<{ from: string; to: string; sim: number }> = [];
      if (added.length && gone.length) {
        const ta = new Map(added.map((r) => [r, tokens(cur.get(r) as string)] as const)), tg = new Map(gone.map((r) => [r, tokens(prev.get(r) as string)] as const));
        let pairs = 0;
        scan: for (const to of added) for (const from of gone) {
          if (pairs++ >= pairBudget) { if (!cutSaid) { cutSaid = true; problems.push(`CUT_PAIRS ${oneLine(spec, 100)}: more than ${pairBudget} added x removed pairs in one commit, renumbering not looked for beyond them`); } break scan; }
          const sim = overlap(ta.get(to) as Set<string>, tg.get(from) as Set<string>);
          if (sim >= NEAR) near.push({ from, to, sim });
        }
      }
      near.sort((a, b) => b.sim - a.sim || cmpS(a.to, b.to) || cmpS(a.from, b.from));
      const renamed = new Map<string, { from: string; sim: number }>(), usedFrom = new Set<string>();
      for (const n of near) if (!renamed.has(n.to) && !usedFrom.has(n.from)) { renamed.set(n.to, { from: n.from, sim: n.sim }); usedFrom.add(n.from); }
      for (const ref of [...cur.keys()].sort()) {
        const text = cur.get(ref) as string, h = hashText(text), before = prev.get(ref);
        if (before === undefined) {
          const r = renamed.get(ref);
          if (r) { push(ref, { ...base, change: 'renumbered', text_hash: h, prev_hash: hashText(prev.get(r.from) as string), from_ref: r.from, ...links(text) }); candidates.push({ spec, from: r.from, to: ref, commit: s.commit, similarity: Math.round(r.sim * 100) / 100 }); }
          else push(ref, { ...base, change: 'added', text_hash: h, ...links(text) });
        } else if (hashText(before) !== h) push(ref, { ...base, change: 'reworded', text_hash: h, prev_hash: hashText(before), ...links(text) });
        else if (prevPath !== undefined && prevPath !== s.path) push(ref, { ...base, change: 'moved', text_hash: h, prev_hash: h });
      }
      for (const ref of gone) push(ref, { ...base, change: 'removed', text_hash: hashText(prev.get(ref) as string), ...links('') });
      prev = cur; prevPath = s.path;
    },
    done: (): FileHistory => ({ criteria, candidates, problems }),
  };
}

/** Revisions of every criterion of one spec file, from its snapshots (oldest first). Deterministic: the same snapshots give the same bytes. */
export function buildFileHistory(spec: string, snaps: readonly Snapshot[], opts: HistoryOpts = {}, pairBudget: number = PAIR_BUDGET): FileHistory {
  const b = fileHistoryBuilder(spec, opts, pairBudget);
  for (const s of snaps) b.add(s);
  return b.done();
}

/** Own-property lookup for a key that came from a person or a file (`constructor`, `__proto__` are plain keys, never inherited). */
export const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** The criteria whose latest revision (a move does not count: the words did not change) falls on or after `since` (ISO), as `ref`, sorted. */
export function changedSince(h: Readonly<Record<string, readonly Revision[]>>, since: string): string[] {
  const t = instant(since);
  return Object.keys(h).filter((ref) => { const last = [...(h[ref] as readonly Revision[])].reverse().find((r) => r.change !== 'moved'); return !!last && instant(last.date) >= t; }).sort();
}

export interface StaleTask { key: string; doneAt: string; covers: readonly string[] } // covers: `spec path/ref` (the spec key of the cache, then the ref)
export interface StaleCoverage { task: string; criterion: string; doneAt: string; changedAt: string; change: Change }
/** A task done before a criterion it covers was reworded, renumbered or removed: STALE_COVERAGE, one row per task and criterion, with both dates. */
export function staleCoverage(tasks: readonly StaleTask[], history: Readonly<Record<string, Readonly<Record<string, readonly Revision[]>>>>): StaleCoverage[] {
  const out: StaleCoverage[] = [];
  for (const t of tasks) for (const c of t.covers) {
    const i = c.lastIndexOf('/'), revs = own(own(history, c.slice(0, i)), c.slice(i + 1)) ?? [];
    const late = revs.filter((r) => later(r.date, t.doneAt) && r.change !== 'moved' && r.change !== 'added').at(-1);
    if (late) out.push({ task: t.key, criterion: c, doneAt: t.doneAt, changedAt: late.date, change: late.change });
  }
  return out.sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : a.criterion < b.criterion ? -1 : a.criterion > b.criterion ? 1 : 0));
}
export interface CodeBehind { criterion: string; file: string; changedAt: string; codeAt: string }
/** CODE_BEHIND_SPEC: a criterion changed (words, not a move) after the last commit that touched a file it cites. */
export function codeBehindSpec(cites: ReadonlyArray<{ criterion: string; file: string }>, codeAt: ReadonlyMap<string, string>, history: Readonly<Record<string, Readonly<Record<string, readonly Revision[]>>>>): CodeBehind[] {
  const out: CodeBehind[] = [];
  for (const { criterion, file } of cites) {
    const i = criterion.lastIndexOf('/'), at = codeAt.get(file), last = [...(own(own(history, criterion.slice(0, i)), criterion.slice(i + 1)) ?? [])].reverse().find((r) => r.change !== 'moved');
    if (at !== undefined && last && later(last.date, at)) out.push({ criterion, file, changedAt: last.date, codeAt: at });
  }
  return out;
}
