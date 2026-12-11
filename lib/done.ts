// The one definition of a ticket's status for "done": the plan's own jira_status (the snapshot), else the status the tracker cache holds for it.
// Pure: no I/O. src/commands/done-source.ts reads the two inputs and every reader takes the result through modelFromDb.

type StatusTier = 'plan' | 'tracker' | 'none';
export interface EffectiveStatus { status: string; tier: StatusTier }

const text = (v: unknown): string => (typeof v === 'string' && v.trim() !== '' ? v : '');

/** The ONE rule: the plan's own jira_status when it is a non-empty string, else the tracker cache's status for the ticket, else ''. */
export function effectiveStatus(plan: unknown, tracker: unknown): EffectiveStatus {
  const p = text(plan);
  if (p !== '') return { status: p, tier: 'plan' };
  const t = text(tracker).trim();
  return t !== '' ? { status: t, tier: 'tracker' } : { status: '', tier: 'none' };
}
