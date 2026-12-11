// progress: percent done per module (the table of `status --modules`), the project ETA from the per-module forecast (fixed seed 1, so a rebuild of the same facts is
// byte-identical) and a burn-up of the daily scope snapshots. Numbers only: no ticket text, no names.
import { burnUp } from '../../scope.ts';
import { forecastByModule } from '../../module-forecast.ts';
import { progressByModule } from '../../progress.ts';
import { defineGenerator, mdTable } from './common.ts';
import { repoText } from './modules.ts';
import type { ModuleProgress } from '../../progress.ts';

const pct = (x: number | null): string => (x === null ? 'n/a' : `${x}%`);
const n1 = (x: number): string => String(Math.round(x * 10) / 10);
const sprint = (last: number | null, k: number | null): string => (k === null ? 'beyond the horizon' : last === null ? `${k} sprints from now` : `S${last + k}`);

export const progress = defineGenerator({
  id: 'progress', title: () => '# Progress', v: 1, out: () => 'progress.md',
  data: (_model, _policy, c) => {
    const live = c.extras.progress, scope = burnUp((c.extras.scope ?? []).map((r) => ({ ...r, unsized_n: 0, src: '' })));
    const row = (id: string, m: ModuleProgress): Array<string | number> => [id, pct(m.pctPts), `${n1(m.donePts)}/${n1(m.pts)}`, pct(m.pctCount), `${m.done}/${m.tickets}`, `${Math.round(m.unsizedPct)}%`, n1(m.openPts)];
    let table: Array<Array<string | number>> = [], eta: string[] = [], note = '';
    if (live === undefined || live.problem !== null) note = live?.problem === 'old-links' ? 'The module links are missing or older than modules.jsonl: run `plangraph ingest modules`.' : 'No product modules yet: run `plangraph ingest modules`.';
    else {
      const p = progressByModule(live.rows), r = forecastByModule({ ...live.forecast, seed: 1 }), last = live.forecast.lastDone;
      table = [...p.modules.map((m) => row(repoText(m.module), m)), row('total', p.total), ...(p.unmapped ? [row('unmapped', p.unmapped)] : [])];
      const basis = new Map<string, number>();
      for (const m of r.modules) basis.set(m.basis, (basis.get(m.basis) ?? 0) + 1);
      if (!r.modules.length) eta = ['Project ETA: nothing is open in any module.'];
      else if (r.modules.every((m) => m.refused)) eta = ['Project ETA: unknown, no finished sprint to resample.'];
      else {
        const slow = r.modules.every((m) => m.basis === 'PROJECT-PACE') ? 'every module runs at the project pace' : `slowest module ${repoText(r.project.bottleneck)}`;
        eta = [`Project ETA (the slowest module, not the sum): P50 ${sprint(last, r.project.p50)}, P85 ${sprint(last, r.project.p85)}, P95 ${sprint(last, r.project.p95)}; ${slow}.`, `Pace basis of the ${r.modules.length} modules with open points: ${[...basis].sort().map(([b, k]) => `${k} ${b}`).join(', ')}.`];
      }
    }
    return { note, table, eta, burn: scope.dates.map((d, i) => [d, scope.scope[i] ?? 0, scope.done[i] ?? 0]) };
  },
  view: (d) => {
    const out: string[] = [];
    if (d.note) out.push(d.note, '');
    else out.push('## Percent done per module', '', ...mdTable(['Module', '% points', 'Points', '% tickets', 'Tickets', 'Unsized', 'Open points'], d.table), '', '## ETA', '', ...d.eta, '');
    out.push('## Burn-up', '');
    if (d.burn.length < 2) out.push('burn-up needs 2 scope snapshots');
    else out.push(...mdTable(['date', 'scope', 'done'], d.burn));
    return out;
  },
  extraInputs: (c) => (c.extras.inputs ? [c.extras.inputs.tracker, c.extras.inputs.moduleMap, c.extras.inputs.covered] : []),
});
