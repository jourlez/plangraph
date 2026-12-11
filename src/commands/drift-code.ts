// `check --drift --code`: the tracker's status against merged code. Reads the index, the commit history of this repository (hardened git, no merges) and the
// pull request rows of cache/github.jsonl; prints suggestions only and writes nothing. Tracker and repository text is never printed: keys go through ident.
import { codeDrift } from '../../lib/code-drift.ts';
import { ticketKeys } from '../../lib/graph/github.ts';
import { isoDay } from '../../lib/clock.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { readCommitFacts } from '../../lib/modules/evidence.ts';
import fs from 'node:fs';
import path from 'node:path';
import { isShallow } from '../../lib/history/git.ts';
import { PlangraphError } from '../errors.ts';
import { newestObs, sysName } from './tracker-obs.ts';
import { progressRows } from './progress-view.ts';
import { needBrain } from './shared.ts';
import type { CodeDriftInput } from '../../lib/code-drift.ts';
import type { Ctx } from '../context.ts';

const CAP = 40, CAP_V = 500, WINDOW_DAYS = 30;
type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The pull requests of the github cache: number, merged or not, the day it merged (else the day it was seen) and the ticket keys of its title and head branch. */
export function pullRequests(ctx: Ctx): CodeDriftInput['prs'] {
  const out: Array<CodeDriftInput['prs'][number]> = [];
  for (const o of newestObs(ctx).values()) {
    if (sysName(o.sys) !== 'github') continue;
    const n = Number(/#(\d+)$/.exec(o.xid)?.[1]);
    if (!Number.isInteger(n) || n < 1) continue;
    const keys = str(o.fields.keys) ? str(o.fields.keys).split(',').filter(Boolean) : ticketKeys(`${str(o.fields.branch)}\n${str(o.fields.title)}`, null);
    out.push({ number: n, title: '', merged: o.fields.state === 'merged', mergedAt: str(o.fields.merged_at) || o.seen, keys });
  }
  return out;
}

/** The tracker key of each plan ticket (the Jira xref), by plan key. */
export function trackerKeys(ctx: Ctx): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of ctx.db().all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id"') as Row[]) if (x.type === 'ticket' && typeof x.id === 'string' && typeof x.sys === 'string' && sysName(x.sys) === 'jira' && typeof x.xid === 'string' && !out.has(x.id)) out.set(x.id, x.xid);
  return out;
}

export function codeDriftView(ctx: Ctx, o: { verbose?: boolean }): number {
  needBrain(ctx);
  const commits = readCommitFacts(ctx), prs = pullRequests(ctx);
  if (!commits.length && !prs.length) throw new PlangraphError('ENV', 'no code evidence: run plangraph ingest fetch (github) or work in a git checkout');
  const got = progressRows(ctx), xids = trackerKeys(ctx);
  const tickets = got.rows.filter((r) => r.leaf && xids.has(r.key)).map((r) => ({ key: r.key, xid: xids.get(r.key) as string, done: r.done, module: r.module }));
  const r = codeDrift({ tickets, commits, prs, windowDays: WINDOW_DAYS, today: isoDay(ctx.now()) });
  const n = (c: string): number => r.findings.filter((f) => f.code === c).length;
  ctx.io.out(`code drift: ${n('DONE_NO_CODE')} done without code, ${n('MERGED_OPEN')} merged but open, ${n('PR_NO_KEY')} pull requests without a key`);
  if (isShallow((...a: string[]) => ctx.git(...a))) ctx.io.out(`warning: shallow clone, commit evidence is incomplete: done-without-code counts may be too high (git fetch --unshallow)${fs.existsSync(path.join(ctx.dir, 'cache', 'github.jsonl')) ? '' : '; no cache/github.jsonl, so pull request evidence is absent (plangraph ingest fetch)'}`);
  for (const t of r.trust) ctx.io.out(`trust: ${t.module} ${t.pct === null ? 'n/a' : `${t.pct}%`} (${t.backed} of ${t.done} done have merged code)`);
  const cap = o.verbose ? CAP_V : CAP, shown = r.findings.slice(0, cap);
  for (const f of shown) ctx.io.out(f.pr !== undefined ? `${f.code} #${f.pr}` : `${f.code} ${oneLine(f.key, 120)} ${ident(f.xid, 60)}`);
  if (r.findings.length > shown.length) ctx.io.out(`... ${r.findings.length - shown.length} more findings not listed`);
  ctx.io.data?.({ findings: r.findings.slice(0, 2000).map((f) => ({ code: f.code, key: f.key === undefined ? null : oneLine(f.key, 120), xid: f.xid === undefined ? null : oneLine(f.xid, 60), pr: f.pr ?? null, why: f.why })), trust: r.trust.map((t) => ({ ...t, module: oneLine(t.module, 80) })) }, { next: [] });
  return r.findings.length ? 1 : 0;
}
