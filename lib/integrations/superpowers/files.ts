// lib/integrations/superpowers/files.ts: ledger layouts by release, and read-only access to superpowers' files.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../jsonl.ts';
import { oneLine } from '../../sanitize.ts';
import type { FoundLedger } from './common.ts';
import { LIMITS, fail, ledgerNamesPlan, normPlan } from './common.ts';
import { firstLineNamesPlan, ledgerIdentity } from './ledger.ts';

// ---------- ledger layouts by release ----------
// Verified against the release sources of the superpowers repository (scripts/sdd-workspace, executing-plans/scripts/task-done and the
// SDD skill text at each tag, read with `git show <tag>:<path>`): exact versions only; anything else is reported as not verified.
export const SP_LAYOUTS = Object.freeze([
  { versions: ['6.1.1'], layout: 'flat', where: '.superpowers/sdd/progress.md' },
  { versions: ['6.2.0', '6.3.0'], layout: 'per-plan', where: '.superpowers/sdd/PLAN/progress.md, deleted after the final review' },
  { versions: ['6.4.1', '6.4.2', '7.0.0', '7.0.1', '7.0.2'], layout: 'per-plan', where: '.superpowers/sdd/PLAN*/progress.md beside a plan-path marker, deleted after the final review' },
]);
const READS = 'plangraph reads the 6.1.1 to 7.0.2 layouts';
/** One printed line, sanitized. */
export function ledgerLayoutOf(version: unknown): { verified: boolean; layout: string | null; line: string } {
  const v = typeof version === 'string' ? oneLine(version, 64) : '';
  const hit = SP_LAYOUTS.find((x) => x.versions.includes(v));
  if (hit) return { verified: true, layout: hit.layout, line: `superpowers ${v} keeps it at ${hit.where} (verified; ${READS})` };
  return { verified: false, layout: null, line: `superpowers ${v ? `${v} layout` : 'version unknown, layout'} not verified (${READS}; ingest plan looks for each of them)` };
}

// ---------- files (read-only) ----------
// Reads a superpowers file: must resolve inside `root` (realpath), must be a regular file, read through readCapped with the fs object handed.
export function readSpFile(file: string, { max, fsImpl = fs }: { max?: number; fsImpl?: typeof fs } = {}): string {
  try { return readCapped(file, max as number, { fsImpl }); } // unchecked: undefined when a caller omits max, and the read is then not capped (pre-existing); every caller passes it
  catch (e) {
    if ((e as { code?: unknown }).code === 'TOO_LARGE') throw fail(`${oneLine(path.basename(file), 80)}: file too large (limit ${max} bytes)`); // unchecked: a thrown null would throw here (pre-existing)
    if ((e as { code?: unknown }).code === 'NOT_A_FILE') throw fail(`${oneLine(path.basename(file), 80)}: not a regular file`); // unchecked: a thrown null would throw here (pre-existing)
    if ((e as { code?: unknown }).code === 'ENOENT') throw fail(`${oneLine(path.basename(file), 80)}: no such file`); // unchecked: a thrown null would throw here (pre-existing)
    throw e;
  }
}
const isFile = (fsImpl: typeof fs, p: string): boolean => { try { return fsImpl.lstatSync(p).isFile(); } catch { return false; } };
const isDir = (fsImpl: typeof fs, p: string): boolean => { try { return fsImpl.lstatSync(p).isDirectory(); } catch { return false; } };

// findLedgers(root, { planSlug, planPath, worktrees, fsImpl, warnings }) -> [{ path, layout: 'per-plan'|'flat', root }], per-plan first,
// then by root order. Looks in `root` and in each worktree root given (the caller lists them with `git worktree list --porcelain`;
// this module never runs git). 6.4.1 to 7.0.2: .superpowers/sdd/<plan-basename>*/progress.md next to a `plan-path` marker naming the plan;
// 6.2.0 and 6.3.0: .superpowers/sdd/<plan-basename>/progress.md without a marker, used only when its identity line names the plan.
// 6.1.1 layout: .superpowers/sdd/progress.md, skipped when its identity line names another plan. A flat ledger WITHOUT an identity line
// is used only when its first line names the plan (path or file name); otherwise it is skipped and a warning is pushed onto `warnings`
// (the user can still pass it with --ledger FILE). Symlinked entries are never followed.
export function findLedgers(root: string, { planSlug, planPath, worktrees = [], fsImpl = fs, warnings = [] }: { planSlug?: string; planPath?: string; worktrees?: string[]; fsImpl?: typeof fs; warnings?: string[] } = {}): FoundLedger[] {
  const out: FoundLedger[] = [];
  for (const wroot of [...new Set([root, ...worktrees].filter(Boolean))]) {
    const sdd = path.join(wroot, '.superpowers', 'sdd');
    if (!isDir(fsImpl, sdd)) continue;
    let names: string[] = []; try { names = fsImpl.readdirSync(sdd).map(String).sort(); } catch { names = []; }
    for (const n of names) {
      if (!(n === planSlug || n.startsWith(planSlug + '-'))) continue;
      const dir = path.join(sdd, n), marker = path.join(dir, 'plan-path'), prog = path.join(dir, 'progress.md');
      if (!isDir(fsImpl, dir) || !isFile(fsImpl, prog)) continue;
      if (!isFile(fsImpl, marker)) {
        // 6.2.0 and 6.3.0: `.superpowers/sdd/<plan-basename>/` with no marker; the ledger's identity line is the only owner record
        if (n !== planSlug) continue;
        let text: string; try { text = readCapped(prog, LIMITS.ledgerBytes, { fsImpl }); } catch { continue; }
        const id = ledgerIdentity(text);
        if (!id) { warnings.push(`found ${path.relative(root, prog).split(path.sep).join('/')} without a plan identity: pass --ledger FILE to use it`); continue; }
        if (planPath ? !ledgerNamesPlan(id, planPath) : path.posix.basename(normPlan(id)) !== planSlug + '.md') continue;
        out.push({ path: prog, layout: 'per-plan', root: wroot });
        continue;
      }
      let named: string; try { named = readCapped(marker, 4096, { fsImpl }).trim(); } catch { continue; }
      if (planPath ? !ledgerNamesPlan(named, planPath) : path.posix.basename(normPlan(named)) !== planSlug + '.md') continue;
      out.push({ path: prog, layout: 'per-plan', root: wroot });
    }
    const flat = path.join(sdd, 'progress.md');
    if (isFile(fsImpl, flat)) {
      let text: string; try { text = readCapped(flat, LIMITS.ledgerBytes, { fsImpl }); } catch { continue; }
      const id = ledgerIdentity(text);
      if (id && !(planPath ? ledgerNamesPlan(id, planPath) : path.posix.basename(normPlan(id)) === planSlug + '.md')) continue;
      if (!id && !firstLineNamesPlan(text, planPath, planSlug)) {
        warnings.push(`found ${path.relative(root, flat).split(path.sep).join('/')} without a plan identity: pass --ledger FILE to use it`);
        continue;
      }
      out.push({ path: flat, layout: 'flat', root: wroot });
    }
  }
  return [...out.filter((x) => x.layout === 'per-plan'), ...out.filter((x) => x.layout === 'flat')]; // root first, then worktrees in the order given
}
