// The deployment unit of the GitHub source (docs/INTEGRATIONS.md): the environments of a repository, its newest deployments, their statuses and the Actions runs they name, as the
// `resource` (type `github/environment`), `deployment`, `pipeline`, `pipeline_run` and `deployed_as` rows the Azure and Azure DevOps sources write, so one set of questions works
// for both. Read-only through the injected GET of ./api.ts. No watermark: the list is read every time (a page per 100 deployments), and a status or a run is asked only for what
// is new, unsettled, changed (`updated_at`) or live. Whatever is refused or cut becomes one open item per class; a read that did not finish closes no older item.
// A deployment's `payload` is never stored: it is free data of whoever made the deployment.
import { validateRow } from '../../history/validate.ts';
import { oneLine, sanitizeText } from '../../sanitize.ts';
import { classifyEnv } from '../azure/env.ts';
import { messageText } from '../azure/message.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { GhError, nextPage, rateLimited, resetNote } from './api.ts';
import type { GhGet, GhReply } from './api.ts';

const SYSTEM = 'github';
const DAY_MS = 86_400_000;
/** GitHub drops deployment statuses after this long. */
const KEPT_DAYS = 90;
const ENV_PAGES = 10;
const TERMINAL: ReadonlySet<string> = new Set(['success', 'failure', 'error', 'inactive']);
const FINISHED: ReadonlySet<string> = new Set(['success', 'failure', 'error']);
type J = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is J => v !== null && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): J => (isObj(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const iso = (v: unknown): string | undefined => { const t = typeof v === 'string' ? Date.parse(v) : Number.NaN; return Number.isNaN(t) ? undefined : new Date(t).toISOString(); };
const num = (v: unknown): string | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : undefined);
const clean = (v: unknown, max: number): string | undefined => { const s = str(v); return s === undefined ? undefined : sanitizeText(s, { max }); };
function compact(o: Record<string, unknown>): Record<string, unknown> { const out: Record<string, unknown> = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v; return out; }
const draft = (kind: string, id: string, src: HistoryRowDraft['src'], fields: Record<string, unknown>): HistoryRowDraft => ({ v: 1, kind, id, src, ...compact(fields) });

interface DeploymentsInput { get: GhGet; full: boolean; max: number; repoRow: HistoryRowDraft }
export interface DeploymentsRun extends SourceRun { complete: boolean; mode: 'full' }

/** What the statuses of one deployment add to its record. */
interface Derived { state?: string | undefined; finished?: string | undefined; build?: Record<string, string> | undefined; inactive?: true | undefined; expired?: true | undefined; seenAt?: string | undefined }
const derivedOf = (r: HistoryRowDraft): Derived => {
  const x = obj(r.x);
  return { state: str(r.state), finished: str(r.finished), build: isObj(r.build) ? (r.build as Record<string, string>) : undefined, inactive: x['github.inactive'] === true ? true : undefined, expired: x['github.statuses'] === 'expired' ? true : undefined, seenAt: str(x['github.updated']) };
};

/** The state, end and Actions run that the statuses give: the newest state that is not `inactive`, and the run named by a log address of THIS repository (no other address counts). */
function fromStatuses(list: readonly unknown[], repo: string): Derived {
  const rows = list.filter(isObj).map((s) => ({ s, at: iso(s.created_at) ?? '', state: str(s.state) })).filter((r) => r.state !== undefined).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const newest = rows.at(-1), real = rows.filter((r) => r.state !== 'inactive').at(-1);
  const run = new RegExp(`^https://github\\.com/${repo.replace(/[.]/g, '\\$&')}/actions/runs/(\\d{1,20})(?:[/?#]|$)`, 'i');
  let id: string | undefined;
  for (const r of [...rows].reverse()) { for (const u of [r.s.log_url, r.s.target_url]) id ??= typeof u === 'string' ? run.exec(u)?.[1] : undefined; if (id !== undefined) break; }
  const [owner, name] = repo.toLowerCase().split('/') as [string, string];
  return { state: sanitizeText((real ?? newest)?.state ?? 'pending', { max: 40 }), finished: rows.find((r) => FINISHED.has(r.state as string))?.at || undefined, inactive: newest?.state === 'inactive' ? true : undefined, build: id === undefined ? undefined : { system: SYSTEM, org: owner, project: name, id } };
}

export async function loadDeployments(unit: SourceUnit, repo: string, sink: HistorySink, ctx: SourceContext, o: DeploymentsInput): Promise<DeploymentsRun> {
  const now = ctx.now(), at = now.toISOString(), low = repo.toLowerCase(), account = `${SYSTEM}:${low}`, repoId = `${SYSTEM}/${low}`;
  const owner = repo.slice(0, repo.indexOf('/')), name = repo.slice(repo.indexOf('/') + 1);
  const notes = { access: new Set<string>(), limit: new Set<string>(), gap: new Set<string>() };
  const errors: string[] = [], excluded: string[] = [];
  let halted = false, cut = false, failed = false;

  /** One GET. undefined: no answer to use, and why is recorded. `gone`: the answer is a 404 that the caller counts itself. */
  async function ask(path: string, what: string, needs: string, missingOk = false): Promise<GhReply | 'gone' | 'refused' | undefined> {
    if (halted) return undefined;
    let r: GhReply;
    try { r = await o.get(path); } catch (e) {
      failed = true; halted = e instanceof GhError && (e.code === 'no_token' || e.code === 'network');
      errors.push(`${unit.id}: ${oneLine(e instanceof GhError ? e.message : `the request failed: ${(e as Error)?.message}`, 280)}`); return undefined;
    }
    const used = `GitHub rate limit used up while reading ${what} (${resetNote(r)}); the rest is read by the next run`;
    if (rateLimited(r)) { halted = true; notes.limit.add(used); errors.push(`${unit.id}: ${used}`); return undefined; }
    if (r.status === 404 && missingOk) return 'gone';
    if (r.status === 401 || r.status === 403 || r.status === 404) { notes.access.add(`GitHub answered ${r.status} for ${what}, which needs ${needs}`); return 'refused'; }
    if (r.status !== 200) { failed = true; errors.push(`${unit.id}: GitHub answered ${r.status} for ${what}`); return undefined; }
    if (r.headers['x-ratelimit-remaining'] === '0') { halted = true; notes.limit.add(used); errors.push(`${unit.id}: ${used}`); }
    return r;
  }

  // ---- the deployment list, newest first as GitHub gives it (sorted here: the order is not promised)
  const listed: J[] = [];
  let listWhole = false;
  for (let path: string | undefined = `/repos/${repo}/deployments?per_page=100`; path !== undefined;) {
    const r = await ask(path, `the deployments of ${repo}`, 'read access to Deployments');
    if (r === undefined || typeof r === 'string') break;
    if (!Array.isArray(r.body)) { failed = true; errors.push(`${unit.id}: the deployment list is not a list`); break; }
    listed.push(...r.body.filter((d): d is J => isObj(d) && num(d.id) !== undefined && iso(d.created_at) !== undefined));
    const next = nextPage(r.headers.link, repo, 'deployments');
    if (next === null) { notes.limit.add('the address of the next page of deployments was not understood; older deployments are not read'); cut = true; break; }
    if (listed.length >= o.max && (next !== undefined || listed.length > o.max)) { notes.limit.add(`only ${o.max} deployment${o.max === 1 ? '' : 's'} read (sources.github.max_deployments); older ones are not`); cut = true; break; }
    if (next === undefined) listWhole = true;
    path = next;
  }
  const deployments = [...new Map(listed.map((d) => [num(d.id) as string, d])).values()].sort((a, b) => ((iso(a.created_at) as string) > (iso(b.created_at) as string) ? -1 : (iso(a.created_at) as string) < (iso(b.created_at) as string) ? 1 : Number(b.id) - Number(a.id))).slice(0, o.max);

  // ---- the configured environments (also the ones nothing was deployed to)
  const configured: J[] = [];
  let envWhole = false;
  for (let path: string | undefined = `/repos/${repo}/environments?per_page=100`, pages = 0; path !== undefined; pages++) {
    if (pages >= ENV_PAGES) { notes.limit.add(`only ${ENV_PAGES * 100} environments read`); break; }
    const r = await ask(path, `the environments of ${repo}`, 'read access to Actions; a private repository also needs a plan that has environments');
    if (r === undefined || typeof r === 'string') break;
    const list = obj(r.body).environments;
    if (!Array.isArray(list)) { failed = true; errors.push(`${unit.id}: the environment list is not a list`); break; }
    configured.push(...list.filter(isObj));
    const next = nextPage(r.headers.link, repo, 'environments');
    if (next === null) notes.limit.add('the address of the next page of environments was not understood');
    if (next === undefined) envWhole = true;
    path = next ?? undefined;
  }

  const envs = new Map<string, { name: string; prod: boolean; updated?: string | undefined }>(); // by lower-case name: GitHub ignores the case
  const envId = (v: unknown): string | undefined => { const n = clean(v, 200); if (n === undefined) return undefined; const key = n.toLowerCase(); if (!envs.has(key)) envs.set(key, { name: n, prod: false }); return `${account}/${key}`; };
  for (const e of configured) { const id = envId(e.name); if (id !== undefined) (envs.get(id.slice(account.length + 1)) as { updated?: string | undefined }).updated = iso(e.updated_at); }

  // ---- one record per deployment; its statuses only when something may have changed
  const rowIds = deployments.map((d) => ({ d, env: envId(d.environment) })).filter((x): x is { d: J; env: string } => x.env !== undefined);
  for (const { d, env } of rowIds) if (d.production_environment === true) (envs.get(env.slice(account.length + 1)) as { prod: boolean }).prod = true;
  const held = await sink.stored('deployment', rowIds.map(({ d, env }) => `${env}@${num(d.id)}`));
  const rows: HistoryRowDraft[] = [];
  let statusRefused = false, paged = 0, expired = 0;
  for (const { d, env } of rowIds) {
    const native = num(d.id) as string, id = `${env}@${native}`, created = iso(d.created_at) as string, updated = iso(d.updated_at);
    const old = held.get(id), before = old === undefined ? undefined : derivedOf(old);
    const settled = !o.full && old !== undefined && before !== undefined && old.active !== true && before.seenAt === updated && (before.expired === true || TERMINAL.has(before.state ?? ''));
    let got: Derived = { ...before };
    if (!settled) {
      const r = statusRefused ? undefined : await ask(`/repos/${repo}/deployments/${native}/statuses?per_page=100`, `the deployment statuses of ${repo}`, 'read access to Deployments');
      if (r === 'refused') statusRefused = true;
      else if (r !== undefined && typeof r !== 'string' && !Array.isArray(r.body)) { failed = true; errors.push(`${unit.id}: the statuses of deployment ${native} are not a list`); }
      else if (r !== undefined && typeof r !== 'string' && Array.isArray(r.body)) {
        if (r.headers.link !== undefined && /rel="?next"?/.test(r.headers.link)) paged++;
        if (r.body.length > 0) got = { ...fromStatuses(r.body, repo), seenAt: updated };
        else if (now.getTime() - Date.parse(created) > KEPT_DAYS * DAY_MS) got = before?.state !== undefined ? { ...before, seenAt: updated } : { expired: true, seenAt: updated };
        else got = { state: 'pending', seenAt: updated };
      }
    }
    if (got.expired === true) expired++;
    const creator = obj(d.creator), login = str(creator.login), bot = creator.type === 'Bot' ? clean(login, 100) : undefined, app = clean(obj(d.performed_via_github_app).slug, 100);
    const sha = str(d.sha)?.toLowerCase(), commit = sha !== undefined && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined, ref = str(d.ref);
    const branch = ref === undefined || /^[0-9a-f]{40,64}$/i.test(ref) ? undefined : sanitizeText(ref.replace(/^refs\/heads\//, ''), { max: 250 });
    const x = compact({ 'github.updated': got.seenAt, 'github.app': app, 'github.bot': bot, 'github.inactive': got.inactive, 'github.statuses': got.expired === true ? 'expired' : undefined });
    rows.push(draft('deployment', id, { system: SYSTEM, tenant: owner, native_id: `${repo}/deployments/${native}` }, {
      resource: env, at: created, finished: got.finished, tool: app ?? bot?.replace(/\[bot\]$/, ''), author: login === undefined || bot !== undefined ? undefined : ctx.person({ system: 'tracker', login }),
      state: got.state, active: false, commit, branch, build: got.build, message: str(d.description) === undefined ? undefined : messageText(d.description as string), ...(Object.keys(x).length > 0 ? { x } : {}),
    }));
  }
  if (paged > 0) notes.limit.add(`${paged} deployment${paged === 1 ? ' has' : 's have'} more than 100 statuses; only the first page is read`);
  if (expired > 0) notes.limit.add(`${expired} deployment${expired === 1 ? ' is' : 's are'} without a state: GitHub keeps statuses ${KEPT_DAYS} days`);

  // ---- which one is live, per environment: the newest success that GitHub has not marked inactive; nothing older than a record whose state is not known
  const decided = new Set<string>(), live = new Set<string>();
  for (const r of rows) {
    const env = String(r.resource);
    if (decided.has(env)) continue;
    if (r.state !== undefined && r.state !== 'success' && r.state !== 'inactive') continue;
    decided.add(env);
    if (r.state === 'success' && obj(r.x)['github.inactive'] !== true) { r.active = true; live.add(env); }
  }
  const seen = new Set(rows.map((r) => r.id)), stale: HistoryRowDraft[] = [];
  for (const key of envs.keys()) {
    const env = `${account}/${key}`, left = (await sink.existingIds('deployment', `${env}@`)).filter((i) => !seen.has(i));
    // a record the list no longer reaches stays live until a newer success, or until the whole list is read without it
    if (left.length > 0 && (live.has(env) || listWhole)) for (const r of (await sink.stored('deployment', left)).values()) if (r.active === true) stale.push({ ...r, active: false });
  }

  // ---- the Actions runs the records name, each asked once
  const wanted = [...new Set(rows.map((r) => (r.build as { id?: string } | undefined)?.id).filter((i): i is string => i !== undefined))];
  const known = await sink.stored('pipeline_run', wanted.map((i) => `${account}/run/${i}`));
  const runs: HistoryRowDraft[] = [], pipes = new Map<string, HistoryRowDraft>();
  let lost = 0;
  for (const build of wanted) {
    if (known.has(`${account}/run/${build}`)) continue;
    const r = await ask(`/repos/${repo}/actions/runs/${build}`, `the workflow runs of ${repo}`, 'read access to Actions', true);
    if (r === 'refused') break;
    if (r === 'gone') { lost++; continue; }
    if (r === undefined) continue;
    const run = obj(r.body), finished = iso(run.updated_at), workflow = num(run.workflow_id);
    if (typeof run.status === 'string' && run.status !== 'completed') continue; // still running: asked again by the next load
    if (run.status === undefined || finished === undefined || workflow === undefined) { failed = true; errors.push(`${unit.id}: the answer for workflow run ${build} is not a run`); continue; }
    const pipeline = `${account}/workflow/${workflow}`, actor = obj(run.triggering_actor ?? run.actor), who = actor.type === 'Bot' ? undefined : str(actor.login);
    const path = clean(run.path, 300);
    pipes.set(pipeline, draft('pipeline', pipeline, { system: SYSTEM, tenant: owner, native_id: workflow }, { project: low, name: clean(run.name, 200) ?? path ?? `workflow ${workflow}`, repo: repoId, yaml_path: path }));
    runs.push(draft('pipeline_run', `${account}/run/${build}`, { system: SYSTEM, tenant: owner, native_id: build, url: `https://github.com/${repo}/actions/runs/${build}` }, {
      pipeline, project: low, org: owner.toLowerCase(), build, number: num(run.run_number), result: clean(run.conclusion, 40), started: iso(run.created_at), finished,
      commit: str(run.head_sha)?.toLowerCase(), branch: clean(run.head_branch, 250), reason: clean(run.event, 60), requested_for: who === undefined ? undefined : ctx.person({ system: 'tracker', login: who }),
    }));
  }
  if (lost > 0) notes.gap.add(`${lost} workflow run${lost === 1 ? '' : 's'} named by a deployment can no longer be read (404), so what ran is not known`);

  // ---- environments as resources, and the repository is deployed as each
  const resources: HistoryRowDraft[] = [], edges: HistoryRowDraft[] = [];
  for (const [key, e] of [...envs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const id = `${account}/${key}`, url = `https://github.com/${repo}/deployments/activity_log?environments_filter=${encodeURIComponent(e.name)}`;
    const v = e.prod ? { env: 'prod', rule: 'deterministic:github:production_environment' } : classifyEnv({ name: e.name });
    resources.push(draft('resource', id, { system: SYSTEM, tenant: owner, native_id: `${repo}/environments/${e.name}`, url }, { provider: SYSTEM, account: low, type: 'github/environment', name: `${name}/${e.name}`, env: v.env, env_rule: v.rule, last_modified: e.updated }));
    const edge = `deployed_as|${repoId}|${id}`;
    edges.push(draft('edge', edge, { system: SYSTEM, tenant: owner }, { type: 'deployed_as', from: repoId, to: id, evidence: [{ kind: 'declared', ref: 'GitHub environment of the repository' }], confidence: 'deterministic', confidence_history: [{ at, to: 'deterministic', reason: 'first observed from GitHub environments and deployments', by: SYSTEM }] }));
  }

  // ---- write
  const accept = (kind: string, list: readonly HistoryRowDraft[]): HistoryRowDraft[] => list.filter((r) => { const bad = validateRow(kind, r, { draft: true }); if (bad !== null) excluded.push(`${kind} ${r.id}: ${bad}`); return bad === null; });
  const written: PutResult = { added: 0, changed: 0, same: 0 };
  const put = async (kind: string, list: HistoryRowDraft[], complete = false): Promise<void> => {
    if (list.length === 0) return;
    const r = await sink.put(kind, accept(kind, list), { seen: at, source: SYSTEM, unit: unit.id, complete });
    written.added += r.added; written.changed += r.changed; written.same += r.same;
  };
  const whole = envWhole && listWhole && !cut && !failed && !halted;
  if (resources.length > 0) await put('repo', [o.repoRow]);
  await put('resource', resources, whole);
  await put('edge', edges, whole);
  await put('pipeline', [...pipes.values()]);
  await put('pipeline_run', runs);
  const deploymentRows = accept('deployment', rows);
  await put('deployment', [...deploymentRows, ...stale]);
  if (whole) {
    const kept = new Set(resources.map((r) => r.id)), gone = (await sink.existingIds('resource', `${account}/`, { system: SYSTEM })).filter((i) => !kept.has(i));
    if (gone.length > 0) { await sink.markGone('resource', gone, at); await sink.markGone('edge', gone.map((i) => `deployed_as|${repoId}|${i}`), at); }
  }

  const NEEDS = { access: 'a token with read access to Deployments and Actions of the repository', limit: undefined, gap: undefined } as const;
  const openItems: OpenItemDraft[] = (['access', 'limit', 'gap'] as const).filter((c) => notes[c].size > 0)
    .map((c) => ({ class: c, subject: account, text: oneLine(`deployment history of ${repo}: ${[...notes[c]].join('; ')}`, 600), ...(NEEDS[c] === undefined ? {} : { needs: NEEDS[c] }) }));
  const complete = openItems.length === 0 && errors.length === 0 && excluded.length === 0;
  return { source: SYSTEM, unit: unit.id, fetched: deploymentRows.length, written, excluded, openItems, errors, complete, mode: 'full', ...(failed || halted ? { unseen: () => true } : {}) };
}
