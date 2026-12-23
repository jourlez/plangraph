// lib/integrations/superpowers/ledger.ts: parseLedger and the SDD ledger's identity line. Pure.
import path from 'node:path';
import { oneLine } from '../../sanitize.ts';
import type { ImplStatus } from '../../model.ts';
import type { LedgerEntry, LedgerNote, LedgerTaskState, ParsedLedger } from './common.ts';
import { LIMITS, fail, hasDigit, normPlan } from './common.ts';
import { eqCI, isAlnum, isDash, isWord, isWs, normLine, scanId, skipWs, wordAt } from './scan.ts';

// ---------- ledger ----------
const COMMITS = /\bcommits\s+([0-9a-f]{7,40}|HEAD)\.\.([0-9a-f]{7,40}|HEAD)\b/;
const firstLine = (text: unknown): string => normLine(String(text ?? '').replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim()) ?? '');
// Per-plan identity (6.2.0 to 7.0.2): `# SDD ledger — plan: <path>` (spaces optional around the dash run).
function identity7(l: string): string | null {
  let i = skipWs(l, 1);
  if (!l.startsWith('SDD ledger', i)) return null;
  i = skipWs(l, i + 10);
  const d = i; while (isDash(l[i])) i++;
  if (i === d) return null;
  i = skipWs(l, i);
  if (!l.startsWith('plan:', i)) return null;
  return l.slice(i + 5).trim() || null;
}
// Free-form identity: the word `ledger`, later the word `plan`, then (after any non-alphanumerics) a token without spaces, `;` or `)`
// that ends in `.md` (case-insensitive) before a non-word character. As the former regex: the last `ledger` that has such a `plan`
// after it, then the first such `plan`. Linear: each candidate's skipped stretch is disjoint, and each token run is scanned once.
const isStop = (c: string | undefined): boolean => c === ';' || c === ')' || isWs(c);
function identityAny(l: string): string | null {
  const L: number[] = [], P: number[] = [];
  for (let i = 0; i < l.length; i++) { if (wordAt(l, i, 'ledger')) L.push(i); else if (wordAt(l, i, 'plan')) P.push(i); }
  if (!L.length || !P.length) return null;
  const good: Array<[number, string]> = []; let runEnd = -1, bestE = -1;
  for (const p of P) {
    if (p < (L[0] as number) + 6) continue; // L is not empty (returned above)
    let a = p + 4; while (a < l.length && !isAlnum(l[a])) a++;
    if (a >= l.length) continue;
    if (a >= runEnd) { // a new token run starts at or before a: scan it once for its last `.md` end
      runEnd = a; bestE = -1;
      while (runEnd < l.length && !isStop(l[runEnd])) { runEnd++; if (runEnd >= 3 && eqCI(l, runEnd - 3, '.md') && !isWord(l[runEnd])) bestE = runEnd; }
    }
    let lo = a; while (lo > p + 4 && !isStop(l[lo - 1])) lo--; // earliest start the skipped stretch allows
    const start = Math.min(a, bestE - 4);
    if (bestE >= 0 && start >= lo) good.push([p, l.slice(start, bestE)]);
  }
  if (!good.length) return null;
  const lastGood = (good[good.length - 1] as [number, string])[0]; // good is not empty
  let li = -1; for (const x of L) if (x + 6 <= lastGood) li = x;
  return (good.find(([p]) => p >= li + 6) as [number, string])[1]; // lastGood's own entry passes
}
// The plan path named by a ledger's identity line, or null. Only the first non-blank line counts, and only if it starts with '#'.
export function ledgerIdentity(text: unknown): string | null {
  const first = firstLine(text);
  if (!first.startsWith('#')) return null;
  const m = identity7(first) ?? identityAny(first);
  return m ? m.replace(/^`|`$/g, '') : null;
}
// Does the ledger's first non-blank line name this plan (its repo-relative path or its file name)? The identity of a flat ledger
// without a machine identity line (this repository's own ledger names its plan this way).
export function firstLineNamesPlan(text: unknown, planPath: string | null | undefined, planSlug: string | null | undefined): boolean {
  const first = firstLine(text);
  if (!first) return false;
  if (planPath && namesToken(first, normPlan(planPath))) return true;
  return !!planSlug && namesToken(first, planSlug + '.md');
}
// Does `line` contain `tok` as a whole token? Linear scan over the indexOf hits. After the token: not alphanumeric, '.', '-' or '_'
// (plan.md.bak and plan.md-old are other files). Before it: start, whitespace, quote, backtick or '('; a repo-relative path may not
// follow '/' (that is a longer path), and a bare file name may not either (that names another directory).
function namesToken(line: string, tok: string): boolean {
  for (let at = line.indexOf(tok); at >= 0; at = line.indexOf(tok, at + 1)) {
    const b = at === 0 ? '' : line[at - 1], a = line[at + tok.length] ?? '';
    if (b && !(/\s/.test(b) || b === '"' || b === "'" || b === '`' || b === '(')) continue;
    if (a && /[A-Za-z0-9._-]/.test(a)) continue;
    return true;
  }
  return false;
}
// `Task <id>[ (alias)][:] body` -> { id, body } or null (the alias is 1 to 20 characters without ')').
function taskLine(l: string): { id: string; body: string } | null {
  if (!l.startsWith('Task')) return null;
  const i = skipWs(l, 4); if (i === 4) return null;
  const e = scanId(l, i); if (e === i) return null;
  let j = skipWs(l, e);
  if (l[j] === '(') { const close = l.indexOf(')', j + 1); if (close > j + 1 && close - j - 1 <= 20) j = close + 1; else j = e; }
  j = skipWs(l, j); if (l[j] === ':') j++;
  return { id: l.slice(i, e), body: l.slice(skipWs(l, j)) };
}
// `parked — <text> — Ruling: <ruling>` (dash runs of - or —, case-insensitive words) -> [text, ruling] or null. As the former lazy regex:
// the first `Ruling:` preceded by spaces, a dash run and spaces that leaves at least one character of text.
function parkedLine(b: string): [string, string] | null {
  if (!eqCI(b, 0, 'parked')) return null;
  let i = 6; const w0 = i; i = skipWs(b, i); if (i === w0) return null;
  const d0 = i; while (isDash(b[i])) i++; if (i === d0) return null;
  const w1 = i; i = skipWs(b, i); if (i === w1) return null;
  const s0 = i;
  for (let from = s0 + 1; from < b.length; ) {
    let r = -1; for (let k = from; k + 7 <= b.length; k++) if (eqCI(b, k, 'ruling:')) { r = k; break; }
    if (r < 0) return null;
    from = r + 1;
    let j = r; while (j > s0 && isWs(b[j - 1])) j--;
    if (j === r) continue;
    const de = j; while (j > s0 && isDash(b[j - 1])) j--;
    if (j === de) continue;
    const we = j; while (j > s0 && isWs(b[j - 1])) j--;
    const k = Math.max(j, s0 + 1);
    if (k > we - 1 || r + 7 >= b.length) continue;
    const rest = b.slice(r + 7);
    return [b.slice(s0, k), rest.trimStart() || rest.slice(-1)];
  }
  return null;
}

// parseLedger(text, name) -> { plan, entries: [{task, status, commits?, notes}], rulings, parked, deferred: [{task|null, text, line}],
// mentioned: [ids], unclassified: number, firstUnclassified: line|0, warnings }. Status is derived ONLY from ledger lines:
// a complete line is sticky (done); otherwise the last task line wins (blocked or in_progress). Pure; text is sanitized here.
export function parseLedger(text: unknown, name: unknown = 'ledger'): ParsedLedger {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/).map(normLine);
  const nonBlank = lines.filter((l) => l.trim()).length;
  if (nonBlank > LIMITS.ledgerLines) throw fail(`${oneLine(path.basename(String(name)), 80)}: too many ledger lines (${nonBlank} > ${LIMITS.ledgerLines})`);
  const plan = ledgerIdentity(text);
  const tasks = new Map<string, LedgerTaskState>(), rulings: LedgerNote[] = [], parked: LedgerNote[] = [], deferred: LedgerNote[] = [], warnings: string[] = [], mentioned = new Set<string>();
  let unclassified = 0, firstUnclassified = 0, last: LedgerTaskState | null = null;
  const entry = (id: string): LedgerTaskState => { if (!tasks.has(id)) tasks.set(id, { task: id, status: null, done: false, commits: null, notes: [] }); return tasks.get(id) as LedgerTaskState; }; // set on the same line
  const note = (s: string): string => oneLine(s, LIMITS.finding);
  const unknown = (i: number) => { unclassified++; if (!firstUnclassified) firstUnclassified = i + 1; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string; // i < lines.length
    if (!l.trim()) continue;
    if (l.startsWith('#')) continue; // identity or a header comment: known, ignored
    if (/^\s/.test(l)) { // continuation of the previous task line
      if (!last) { unknown(i); continue; }
      if (/^\s+Minor\b/i.test(l)) deferred.push({ task: last.task, text: note(l.trim()), line: i + 1 });
      else last.notes.push(oneLine(l.trim(), LIMITS.note));
      continue;
    }
    const tl = taskLine(l);
    if (tl && hasDigit(tl.id)) {
      const { id, body } = tl; mentioned.add(id); last = entry(id);
      const c = COMMITS.exec(body);
      if (c) { last.commits = `${c[1]}..${c[2]}`; if (c[2] === 'HEAD' || c[1] === 'HEAD') warnings.push(`line ${i + 1}: task ${id} range ends at HEAD (recorded as given, not resolved)`); }
      let m: RegExpExecArray | [string, string] | null;
      if (/^complete\b/i.test(body)) { last.done = true; last.status = 'done'; }
      else if ((m = /^minor\s*\(deferred\):\s*(.+)$/i.exec(body))) deferred.push({ task: id, text: note(m[1] as string), line: i + 1 }); // group 1 is not optional
      else if ((m = parkedLine(body))) { parked.push({ task: id, text: note(`${m[0]} — Ruling: ${m[1]}`), line: i + 1 }); if (!last.done) last.status = 'in_progress'; }
      else if ((m = /^Ruling:\s*(.+)$/i.exec(body))) rulings.push({ task: id, text: note(m[1] as string), line: i + 1 }); // group 1 is not optional
      else if (/^blocked\b/i.test(body)) { if (!last.done) last.status = 'blocked'; }
      else if (!last.done) last.status = 'in_progress';
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^Ruling:\s*(.+)$/i.exec(l))) { rulings.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // group 1 is not optional
    if ((m = /^Final:\s*minor\s*\(deferred\):\s*(.+)$/i.exec(l))) { deferred.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // group 1 is not optional
    if ((m = /^Final:\s*Ruling:\s*(.+)$/i.exec(l))) { rulings.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // 6.2.0+ final review; group 1 is not optional
    if (/^(Final\b|Final review:|Preflight:)/i.test(l)) { last = null; continue; } // known, carries no status
    unknown(i); last = null;
  }
  const entries = [...tasks.values()].filter((e) => e.status).map((e) => ({ task: e.task, status: e.status as ImplStatus, ...(e.commits ? { commits: e.commits } : {}), notes: e.notes })); // filtered to entries with a status
  return { plan, entries, rulings, parked, deferred, mentioned: [...mentioned], unclassified, firstUnclassified, warnings }; // entries were filtered to a status
}

// Several ledgers for one plan (worktrees): done is sticky across them, otherwise the later ledger's status wins.
export function mergeLedgers(list: readonly ParsedLedger[]): ParsedLedger | null {
  if (!list.length) return null;
  if (list.length === 1) return list[0] as ParsedLedger; // the list has exactly one ledger
  const by = new Map<string, LedgerEntry>();
  for (const l of list) for (const e of l.entries) { const p = by.get(e.task); by.set(e.task, p && p.status === 'done' ? p : { ...e, notes: [...(p?.notes || []), ...e.notes] }); }
  const cat = <K extends 'rulings' | 'parked' | 'deferred' | 'mentioned' | 'warnings'>(k: K): Array<ParsedLedger[K][number]> => list.flatMap((l): Array<ParsedLedger[K][number]> => l[k]);
  return { plan: list.find((l) => l.plan)?.plan ?? null, entries: [...by.values()], rulings: cat('rulings'), parked: cat('parked'), deferred: cat('deferred'), mentioned: [...new Set(cat('mentioned'))], unclassified: list.reduce((a, l) => a + l.unclassified, 0), firstUnclassified: list.find((l) => l.firstUnclassified)?.firstUnclassified ?? 0, warnings: cat('warnings') };
}
