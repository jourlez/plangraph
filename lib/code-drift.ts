// Tracker status against code: which done tickets have no merged code, which open tickets already have merged code, and which merged pull requests name no
// ticket. Pure: facts in, suggestions out. Nothing here runs a command or writes; the texts are fixed sentences, and keys are only ever compared.
import type { CommitFact } from './modules/evidence.ts';

type CodeDriftCode = 'DONE_NO_CODE' | 'MERGED_OPEN' | 'PR_NO_KEY';
export interface CodeDriftInput { tickets: ReadonlyArray<{ key: string; xid: string; done: boolean; module: string }>; commits: readonly CommitFact[]; prs: ReadonlyArray<{ number: number; title: string; merged: boolean; mergedAt: string; keys: readonly string[] }>; windowDays: number; today: string }
export interface CodeFinding { code: CodeDriftCode; key?: string; xid?: string; pr?: number; why: string }
export interface ModuleTrust { module: string; done: number; backed: number; pct: number | null }

const ORDER: Record<CodeDriftCode, number> = { DONE_NO_CODE: 0, MERGED_OPEN: 1, PR_NO_KEY: 2 };
const WHY: Record<CodeDriftCode, string> = {
  DONE_NO_CODE: 'done in the tracker, no merged pull request or commit carries its key: open the ticket and check',
  MERGED_OPEN: 'merged code carries its key, the ticket is not done: plangraph flow done after review',
  PR_NO_KEY: 'merged pull request names no ticket key: add the key to the next one',
};
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const DAY = 86_400_000;

/** A merge commit is no evidence of work on a ticket. */
const isMerge = (c: CommitFact): boolean => /^Merge\b/.test(c.subject);

export function codeDrift(i: CodeDriftInput): { findings: CodeFinding[]; trust: ModuleTrust[] } {
  const merged = new Set<string>(), committed = new Set<string>();
  for (const p of i.prs) if (p.merged) for (const k of p.keys) merged.add(k);
  for (const c of i.commits) if (!isMerge(c)) for (const k of c.keys) committed.add(k);
  const backedKey = (xid: string): boolean => xid !== '' && (merged.has(xid) || committed.has(xid));
  const findings: CodeFinding[] = [], by = new Map<string, { done: number; backed: number }>();
  for (const t of [...i.tickets].sort((a, b) => cmp(a.key, b.key))) {
    const m = t.module === '' ? 'unmapped' : t.module, row = by.get(m) ?? { done: 0, backed: 0 }, backed = backedKey(t.xid);
    if (t.done) { row.done++; if (backed) row.backed++; else findings.push({ code: 'DONE_NO_CODE', key: t.key, xid: t.xid, why: WHY.DONE_NO_CODE }); }
    else if (backed) findings.push({ code: 'MERGED_OPEN', key: t.key, xid: t.xid, why: WHY.MERGED_OPEN });
    by.set(m, row);
  }
  const since = Date.parse(i.today) - i.windowDays * DAY;
  for (const p of [...i.prs].sort((a, b) => a.number - b.number)) {
    const at = Date.parse(p.mergedAt);
    if (p.merged && p.keys.length === 0 && Number.isFinite(at) && at >= since) findings.push({ code: 'PR_NO_KEY', pr: p.number, why: WHY.PR_NO_KEY });
  }
  findings.sort((a, b) => ORDER[a.code] - ORDER[b.code]);
  const trust = [...by].sort((a, b) => (a[0] === 'unmapped' ? 1 : b[0] === 'unmapped' ? -1 : cmp(a[0], b[0])))
    .map(([module, r]): ModuleTrust => ({ module, done: r.done, backed: r.backed, pct: r.done ? Math.round((100 * r.backed) / r.done) : null }));
  return { findings, trust };
}
