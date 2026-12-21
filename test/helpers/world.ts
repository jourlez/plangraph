// A small project in a temporary directory: a git repository with one commit per entry of `commits`, a graph (.plangraph) holding the tickets, their
// declared files, their tracker links and the tracker cache, and an index built from it. For the tests of the progress, module and scope features:
// they describe the world in a few lines and call `world.run(argv)` / `world.text(argv)`. No network, no process spawn except git.
//
// What lands where:
//   - tickets: one ticket row each (summary, epic, sp; format 6 stores no status, so `jira_status: 'Done'` becomes the done marker, impl_status done, and any other value is dropped), a current schedule row (owner default 'Ana', sprint default 1), a `ref` row holding
//     `files` ({path: ''} per declared path) and, with `tracker`, an `xref` row (sys 'jira', xid) plus a `cache/jira.jsonl` observation.
//   - epics: one epic row (key = the id) per entry.
//   - modulesJsonl / scopeRows: written as `modules.jsonl` and `runs/scope/2026-12/aaaaaaaa.jsonl`.
//   - commits: files are created (content = the subject) and committed with the subject as message; `date` is an ISO instant (default: 2026-12-01 + index).
//   - prs: `cache/github.jsonl` observations of sys `github:acme/app`, xid `acme/app#N`, type `x-github.pr`; fields title, state (`merged` or `open`), branch (head)
//     and files (the changed paths joined by a newline).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptPlanDir } from './plan-dir.ts';
import { openStore } from '../../lib/planstore.ts';
import { run } from './cli-fixture.ts';
import { genPlan } from '../fixtures/gen.ts';
import { runGit, gitEnv, ANA } from './gitrepo.ts';
import type { RunResult } from './cli-fixture.ts';

export interface WorldTicket {
  key: string; epic?: string; sp?: number | null; jira_status?: string; owner?: string; sprint?: number; files?: string[];
  tracker?: { xid: string; status: string; sprint_state?: 'closed' | 'active' | 'future'; sprint_name?: string; sprint_id?: string; story_points?: number | null; components?: string[]; updated?: string };
}
export interface World { dir: string; root: string; run(argv: string[]): Promise<RunResult>; text(argv: string[]): Promise<string> }
export interface WorldOptions {
  tickets: WorldTicket[]; modulesJsonl?: object[]; scopeRows?: object[];
  commits?: Array<{ subject: string; files: string[]; date?: string }>;
  prs?: Array<{ number: number; title: string; merged: boolean; files: string[]; head?: string }>;
  config?: Record<string, unknown>; epics?: string[];
}

const jl = (rows: readonly object[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const FIXTURE_NOW = new Date(1795305600 * 1000); // SOURCE_DATE_EPOCH of cli-fixture.ts
const FP = '0123456789abcdef';
const SEEN = '2026-12-01';

export async function makeWorld(o: WorldOptions): Promise<World> {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'world-'))), dir = path.join(root, '.plangraph');
  const git = (at: string, ...a: string[]): string => runGit(root, a, gitEnv(ANA, Math.floor(Date.parse(at) / 1000)));
  git('2026-11-01T00:00:00Z', 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'README.md'), 'world\n');
  git('2026-11-01T00:00:00Z', 'add', 'README.md'); git('2026-11-01T00:00:00Z', 'commit', '-qm', 'init');
  const first = await run(root, ['setup', 'init']);
  if (first.code !== 0) throw new Error(`setup init failed: ${first.err.join(' ')}`);

  const plan = genPlan({ n: 0, people: 1 });
  const epicOf = (t: WorldTicket): string => t.epic ?? '';
  plan.tickets = [
    ...(o.epics ?? []).map((id) => ({ key: id, summary: id, epic: '', sp: null, jira_status: '', owner: '', sprint: 0, verdict: '', verdict_source: '', first_verdict: '' })),
    ...o.tickets.map((t) => ({ key: t.key, summary: t.key, epic: epicOf(t), sp: t.sp === undefined ? null : t.sp, jira_status: t.jira_status ?? '', ...(t.jira_status === 'Done' ? { impl_status: 'done' } : {}), owner: t.owner ?? 'Ana', sprint: t.sprint ?? 1, verdict: '', verdict_source: '', first_verdict: '' })),
  ] as never;
  plan.edges = [];
  plan.schedule = o.tickets.map((t) => ({ version: 'current', key: t.key, owner: t.owner ?? 'Ana', sprint: t.sprint ?? 1 }));
  plan.config = { ...plan.config, ...(o.config ?? {}) } as never;
  const refs = o.tickets.filter((t) => t.files?.length).map((t) => ({ key: t.key, plans: [], files: Object.fromEntries((t.files ?? []).map((f) => [f, ''])), fp_files: '', jira_updated: '', audited_at: '' }));
  const xrefs = o.tickets.filter((t) => t.tracker).map((t) => ({ type: 'ticket', id: t.key, sys: 'jira', xid: (t.tracker as { xid: string }).xid }));
  // written with the clock the CLI fixture runs on (SOURCE_DATE_EPOCH), so a later command's fingerprint rows are newer than these
  const store = openStore({ dir, root, now: () => FIXTURE_NOW });
  store.writeKind('ticket', plan.tickets as never); store.writeKind('edge', plan.edges as never); store.writeKind('schedule', plan.schedule as never);
  store.writeKind('ref', refs as never); store.writeKind('xref', xrefs as never);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(plan.config, null, 2) + '\n');

  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const jira = o.tickets.filter((t) => t.tracker).map((t) => {
    const k = t.tracker as NonNullable<WorldTicket['tracker']>;
    const fields: Record<string, string | number | null> = { status: k.status, summary: t.key, ...(k.sprint_name !== undefined ? { sprint_name: k.sprint_name } : {}), ...(k.sprint_id !== undefined ? { sprint: k.sprint_id } : {}), ...(k.sprint_state !== undefined ? { sprint_state: k.sprint_state } : {}), ...(k.story_points !== undefined ? { story_points: k.story_points } : {}), ...(k.components !== undefined ? { components: k.components.join(',') } : {}), ...(k.updated !== undefined ? { updated: k.updated } : {}) };
    return { sys: 'jira:t', xid: k.xid, type: 'ticket', seen: SEEN, fields, links: [], fp: FP };
  });
  if (jira.length) fs.writeFileSync(path.join(cache, 'jira.jsonl'), jl(jira));
  if (o.prs?.length) fs.writeFileSync(path.join(cache, 'github.jsonl'), jl(o.prs.map((p) => ({ sys: 'github:acme/app', xid: `acme/app#${p.number}`, type: 'x-github.pr', seen: SEEN, fields: { title: p.title, state: p.merged ? 'merged' : 'open', branch: p.head ?? '', files: p.files.join('\n') }, links: [], fp: FP }))));
  if (o.scopeRows?.length) {
    const byMonth = new Map<string, object[]>();
    for (const r of o.scopeRows as Array<{ at: string }>) byMonth.set(r.at.slice(0, 7), [...(byMonth.get(r.at.slice(0, 7)) ?? []), r]);
    for (const [mo, rs] of byMonth) { const d = path.join(dir, 'runs', 'scope', mo); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'aaaaaaaa.jsonl'), jl(rs)); }
  }
  if (o.modulesJsonl?.length) fs.writeFileSync(path.join(dir, 'modules.jsonl'), jl(o.modulesJsonl));
  adoptPlanDir(dir);

  (o.commits ?? []).forEach((c, i) => {
    const at = c.date ?? new Date(Date.parse('2026-12-01T00:00:00Z') + i * 3_600_000).toISOString();
    for (const f of c.files) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), `${c.subject}\n`); git(at, 'add', '--', f); }
    git(at, 'commit', '-q', '--allow-empty', '-m', c.subject);
  });

  const built = await run(root, ['maintain', 'build']);
  if (built.code !== 0) throw new Error(`maintain build failed: ${built.err.join(' ')} ${built.out.join(' ')}`);
  return { dir, root, run: (argv) => run(root, argv), text: async (argv) => { const r = await run(root, argv); return [...r.out, ...r.err].join('\n'); } };
}
