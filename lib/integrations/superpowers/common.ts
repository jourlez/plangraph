// lib/integrations/superpowers/common.ts: constants and small helpers shared by the parsers and the records.
import { IngestError } from '../../jsonl.ts';

export { IMPL_STATUSES } from '../../schema.ts';
export const PLAN_KINDS = ['sp_constraint', 'sp_review_focus'];
export const LEDGER_KINDS = ['sp_ruling', 'sp_parked', 'sp_deferred'];
export const EDGE_KIND = 'sp_needs';
// idChars and slugChars cap the parts of a key `sp:<slug>/<id>` (so a key is at most 3 + 48 + 1 + 24 = 76 characters). A plan file name longer
// than slugChars is shortened (planSlug), never refused: the 2.0.2 key grammar and length hold for every key written.
export const LIMITS = { planBytes: 8 << 20, ledgerBytes: 2 << 20, tasks: 500, ledgerLines: 2000, summary: 200, finding: 500, note: 120, idChars: 24, slugChars: 48 };

export const fail = (msgs: string | string[]) => new IngestError(Array.isArray(msgs) ? msgs : [msgs], 'SpIngestError');
export const ID = '[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*';
export const hasDigit = (id: string): boolean => /[0-9]/.test(id);
export const jiraXref = (x: Record<string, unknown>): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';

export const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const normPlan = (p: unknown): string => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
// Does a ledger identity name this plan? Exact repo-relative match, or one path is a /-suffix of the other (absolute or subdir-relative).
export function ledgerNamesPlan(identity: unknown, planPath: unknown): boolean {
  const a = normPlan(identity), b = normPlan(planPath);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}
