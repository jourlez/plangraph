// lib/client-report.ts: the one-page report for a client. Pure: plain facts in, markdown out. Every text that came from a tracker, a plan or a person goes through
// plainText (no markup, no key, no fence marker) and is quoted. Lists are capped so that the page stays under 600 words.
import { plainText } from './plain.ts';

interface ClientTask { key: string; title: string; owner: string; sprint: number | null; closed: boolean }
export interface ClientReportInput {
  date: string; tasks: readonly ClientTask[]; person(owner: string): string;
  currentSprint: number | null; endSprint: number; sprintEnd(n: number): string | null;
  previous: { name: string; day: string; endSprint: number } | null;
  scope: ReadonlyArray<{ day: string; reason: string; added: number; removed: number; moved: number }>;
  reported: ReadonlySet<string> | null;
  decisions: ReadonlyArray<{ text: string; owner: string; dueSprint: number | null }>;
}
const q = (s: string, max = 80): string => { const t = plainText(s, max); return `"${(t === '' ? 'untitled task' : t).replaceAll('"', "'")}"`; };
const more = (n: number, cap: number): string[] => (n > cap ? [`(and ${n - cap} more)`] : []);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function buildClientReport(i: ClientReportInput): { markdown: string; words: number } {
  const total = i.tasks.length, done = i.tasks.filter((t) => t.closed), end = i.endSprint > 0 ? i.sprintEnd(i.endSprint) : null, endText = i.endSprint > 0 ? `sprint ${i.endSprint}${end ? ` (${end})` : ''}` : '';
  const out = ['# Project status report', '', `Date: ${plainText(i.date, 10)}`, ''];
  out.push('## Summary', '', total === 0 ? 'No tasks are planned yet.' : `${done.length} of ${total} tasks are done (${Math.round((100 * done.length) / total)}%). ${endText ? `Delivery is planned to end in ${endText}. ` : ''}${i.currentSprint !== null ? `Current sprint: ${i.currentSprint}.` : ''}`.trim(), '');
  const moved = i.previous && endText ? (i.previous.endSprint === i.endSprint ? `The end has not moved since the plan of ${plainText(i.previous.day, 10)}.` : `Since the plan of ${plainText(i.previous.day, 10)} the end moved from sprint ${i.previous.endSprint} to sprint ${i.endSprint}.`) : i.previous ? '' : 'There is no earlier plan version to compare with.';
  out.push('## Timeline', '', [endText ? `Delivery ends in ${endText}.` : 'No end date is planned yet.', moved].filter(Boolean).join(' '), '');
  const fresh = done.filter((t) => i.reported === null || !i.reported.has(t.key)).sort((a, b) => cmp(a.title, b.title));
  out.push('## Done since last report', '');
  if (fresh.length) out.push(i.reported === null ? 'All done tasks so far (no earlier report):' : 'Done since the last report:', '', ...fresh.slice(0, 10).map((t) => `- ${q(t.title)}`), ...more(fresh.length, 10), '');
  else out.push('Nothing new is done.', '');
  const open = i.tasks.filter((t) => !t.closed && t.sprint !== null), sprints = [...new Set(open.map((t) => t.sprint as number))].sort((a, b) => a - b);
  const next = i.currentSprint !== null && sprints.includes(i.currentSprint) ? i.currentSprint : sprints.find((n) => i.currentSprint === null || n > i.currentSprint) ?? null;
  out.push('## Next', '');
  if (next === null) out.push('Nothing is planned.', '');
  else { const ts = open.filter((t) => t.sprint === next).sort((a, b) => cmp(a.title, b.title)); out.push(`Planned for sprint ${next}:`, '', ...ts.slice(0, 8).map((t) => `- ${q(t.title)} (${plainText(i.person(t.owner), 40)})`), ...more(ts.length, 8), ''); }
  out.push('## Scope changes', '');
  if (i.scope.length) out.push(...i.scope.slice(0, 5).map((s) => `- ${plainText(s.day, 10)}: ${plainText(s.reason, 80) || 'plan updated'} (${s.added} added, ${s.removed} removed, ${s.moved} moved)`), ...more(i.scope.length, 5), '');
  else out.push('No scope changes recorded.', '');
  out.push('## Decisions needed', '');
  if (i.decisions.length) out.push(...i.decisions.slice(0, 8).map((d) => `- ${q(d.text, 100)} (${[plainText(i.person(d.owner), 40), d.dueSprint !== null ? `before sprint ${d.dueSprint}` : ''].filter(Boolean).join(', ')})`), ...more(i.decisions.length, 8), '');
  else out.push('None.', '');
  const markdown = `${out.join('\n').replace(/\n+$/, '')}\n`;
  return { markdown, words: markdown.split(/\s+/).filter(Boolean).length };
}
