// The lines `plangraph trace` adds for an app (a `resource` row of an App Service or Function app, one of its slots, or a GitHub environment): every record of its deployment
// history with when, by which tool and by whom, and whether a stored pipeline run explains it (lib/history/query-deploy.ts holds the rule). Read-only.
// Every value comes from a source outside: it is printed through oneLine or ident.
import { ident, oneLine } from '../../lib/sanitize.ts';
import type { Ctx } from '../context.ts';

const s = (v: unknown, n = 120): string => oneLine(String(v ?? ''), n);

export const gapLine = (u: { class: string; text: string; needs: string | null }): string => `deployment history gap [${s(u.class, 12)}]: ${s(u.text, 200)}${u.needs === null ? '' : `; needs ${s(u.needs, 160)}`}`;

/** The deployment history of an app (lib/history/query-deploy.ts) as the lines `trace` adds for a resource, or null when the resource is not an app and has none. */
export async function deploymentLines(ctx: Ctx, id: string, long: boolean): Promise<{ lines: string[]; data: unknown } | null> {
  const { deployments } = await import('../../lib/history/query-deploy.ts'), d = deployments(ctx.db(), id, { limit: long ? 100 : 10 });
  if (!d.found || (!d.app && d.total === 0 && d.unreadable.length === 0)) return null;
  const lines = [d.total === 0 ? `deployments of ${s(d.name ?? id, 80)}: none recorded` : `deployments of ${s(d.name ?? id, 80)}: ${d.total} recorded${d.total > d.items.length ? `, newest ${d.items.length} shown` : ''}: ${d.byOrigin.pipeline} pipeline, ${d.byOrigin.manual} manual, ${d.byOrigin.unknown} unknown`];
  for (const i of d.items) {
    const how = i.run !== null ? `pipeline ${s(i.run.pipelineName ?? i.run.pipeline, 60)} run ${s(i.run.number ?? i.run.build, 40)}` : i.origin;
    const person = i.who === null ? null : `${ident(i.who, 60)}${i.whoFrom === 'run' ? ' (run)' : ''}`, principal = i.caller === null ? null : `principal ${ident(i.caller, 40)}`; // a swap asked for by a service principal names it, before the person of the run that explains it
    lines.push(`  ${s(i.at, 40).slice(0, 16)}Z ${i.tool === null ? 'tool not recorded' : s(i.tool, 40)}${i.swapFrom === null ? '' : ` from ${s(i.swapFrom, 60)}`} by ${[principal, person].filter((p) => p !== null).join(', ') || 'nobody named'}: ${how} (${s(i.basis, 90)})${i.state === null ? '' : ` [${s(i.state, 20)}]`}${i.active ? ' active' : ''}`);
  }
  for (const u of d.unreadable) lines.push(gapLine(u));
  const clean = { ...d, resource: s(d.resource, 200), name: d.name === null ? null : s(d.name, 120), items: d.items.map((i) => ({ ...i, id: s(i.id, 300), tool: i.tool === null ? null : s(i.tool, 80), state: i.state === null ? null : s(i.state, 40), branch: i.branch === null ? null : s(i.branch, 200), message: i.message === null ? null : s(i.message, 300), basis: s(i.basis, 120), who: i.who === null ? null : s(i.who, 80), swapFrom: i.swapFrom === null ? null : s(i.swapFrom, 60), caller: i.caller === null ? null : s(i.caller, 40) })), unreadable: d.unreadable.map((u) => ({ class: s(u.class, 12), text: s(u.text, 300), needs: u.needs === null ? null : s(u.needs, 300) })) };
  return { lines, data: clean };
}
