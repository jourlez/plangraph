// scope-changes: how the planned points moved between two daily scope snapshots (cache/scope.jsonl). The interval figures are net (points and tickets added minus removed):
// the snapshots hold totals, not per-ticket rows, so which ticket moved is not known and the document says so.
import { defineGenerator, mdTable } from './common.ts';

const MAX_INTERVALS = 30;
const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));

export const scopeChanges = defineGenerator({
  id: 'scope-changes', title: () => '# Scope changes', v: 1, out: () => 'scope-changes.md',
  data: (_model, _policy, c) => {
    const rows = c.extras.scope ?? [], intervals = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1], b = rows[i];
      if (a && b) intervals.push([`${a.at} -> ${b.at}`, signed(b.total_pts - a.total_pts), signed(b.open_n + b.done_n - (a.open_n + a.done_n)), a.total_pts, b.total_pts]);
    }
    return { snapshots: rows.length, rows: intervals.slice(-MAX_INTERVALS) };
  },
  view: (d) => (d.snapshots < 2
    ? [`Scope changes need 2 daily scope snapshots (have ${d.snapshots}); each \`plangraph ingest fetch\` adds one.`]
    : ['Net change of the planned points and of the number of tickets between two snapshots (net: a ticket added and another removed cancel out).', '', ...mdTable(['Interval', 'Net points', 'Net tickets', 'Points before', 'Points after'], d.rows)]),
});
