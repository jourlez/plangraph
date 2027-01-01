// deployments: the deployment history of one app (a `resource` row) and, for each record, whether a stored pipeline run explains it.
// Nothing is stored about the match: it is computed here, at query time, from the `deployment` rows (the Azure source) and the `pipeline_run` rows
// (the Azure DevOps source), so it is right again as soon as either source is loaded. Read-only and bounded like every history query.
//
// The rule, in this order (DEPLOY_MATCH holds the numbers):
//   1. The record names a build (`build.id` of `build.org`): `pipeline` when a stored run has that build id in that organization (case ignored) and
//      did not start more than 5 minutes after the deployment; `unknown` when none is stored (the graph cannot tell: the run is older than the
//      stored runs, or its project is not loaded) or the stored one started later.
//   2. Else the record names a commit: `pipeline` when a stored run built that commit and the deployment lies between 5 minutes before the run
//      started and 24 hours after it finished; else `manual`.
//   3. Else: `pipeline` when a run of a pipeline of the same app was running at that time (from 5 minutes before it started to 5 minutes after it
//      finished). A pipeline is of the app when its repository has a live `deployed_as` edge to the app (or, for a slot, to its app), its `deploys_to`
//      lists it, or its definition text names the app (in any letter case). Else `manual`.
// A slot swap (a `deployment` row the Azure source wrote from the activity log, tool `SlotSwap`) names no build and no commit, so rule 3 decides it.
//
// A GitHub record (the resource is an environment, lib/sources/github/deployments.ts) names its Actions run when a workflow made it (rule 1). Without one, rule 2 asks only runs of
// other systems (a GitHub run of the same commit is usually a test run), and else: `manual` when a person made it, `unknown` when an app or bot did.
import { HARD, clamp, edgesAt, nodeInfo, parseRow, rowOf, tableOf } from './query-core.ts';
import type { Db } from './query-core.ts';
import type { Row } from './kinds.ts';

export const DEPLOY_MATCH = Object.freeze({ skewMs: 5 * 60_000, commitWindowMs: 24 * 3_600_000 });
/** @public */
export type DeployOrigin = 'pipeline' | 'manual' | 'unknown';
/** What the rule reads of a `pipeline_run` row. */
export interface RunFact { id: string; pipeline: string; org: string | null; build: string; number: string | null; result: string | null; started: string | null; finished: string; commit: string | null; requested_for: string | null }
/** What the rule reads of a `deployment` row. */
export interface DeployFact { at: string; commit: string | null; build: { org: string | null; id: string } | null; /** set for a GitHub record: the app or bot that made it, null for a person */ github?: { app: string | null } }
/** The stored runs the rule may match a record against: by the build id it names, by the commit it names, and the runs of the pipelines of its app. */
export interface RunCandidates { byBuild: readonly RunFact[]; byCommit: readonly RunFact[]; ofApp: readonly RunFact[] }
export interface DeployVerdict { origin: DeployOrigin; run: RunFact | null; /** why, in a few words */ basis: string }

const ms = (t: string): number => Date.parse(t);
const startOf = (r: RunFact): number => ms(r.started ?? r.finished);
/** The newest of the runs that pass `ok` (by finish time, then id). */
const newest = (runs: readonly RunFact[], ok: (r: RunFact) => boolean): RunFact | null => [...runs].filter(ok).sort((a, b) => (a.finished < b.finished ? 1 : a.finished > b.finished ? -1 : a.id < b.id ? -1 : 1))[0] ?? null;

/** The rule at the top of this file, on plain facts (no database). */
export function deployOrigin(d: DeployFact, c: RunCandidates): DeployVerdict {
  const at = ms(d.at), skew = DEPLOY_MATCH.skewMs;
  if (d.build !== null) {
    const org = d.build.org?.toLowerCase() ?? null, id = d.build.id;
    const held = c.byBuild.filter((r) => r.build === id && (r.org?.toLowerCase() ?? null) === org), run = newest(held, (r) => startOf(r) <= at + skew);
    return run !== null ? { origin: 'pipeline', run, basis: 'build id' } : { origin: 'unknown', run: null, basis: `names build ${id}, ${held.length > 0 ? 'whose stored run started after it' : 'which the graph does not hold'}` };
  }
  // a GitHub record that names no workflow run says itself who made it: only a run of another system can still explain it, by its commit
  const own = d.github === undefined ? null : d.github.app === null ? { origin: 'manual' as const, run: null, basis: 'names no workflow run' } : { origin: 'unknown' as const, run: null, basis: `made by ${d.github.app}, which names no workflow run` };
  if (d.commit !== null) {
    const sha = d.commit.toLowerCase();
    const run = newest(c.byCommit, (r) => r.commit?.toLowerCase() === sha && startOf(r) - skew <= at && at <= ms(r.finished) + DEPLOY_MATCH.commitWindowMs);
    return run !== null ? { origin: 'pipeline', run, basis: 'commit' } : own ?? { origin: 'manual', run: null, basis: 'no pipeline run built its commit within 24 hours before it' };
  }
  if (own !== null) return own;
  const run = newest(c.ofApp, (r) => startOf(r) - skew <= at && at <= ms(r.finished) + skew);
  return run !== null ? { origin: 'pipeline', run, basis: 'a pipeline of this app was running' } : { origin: 'manual', run: null, basis: 'no build id, no commit, and no pipeline of this app was running' };
}

/** @public */
export interface DeploymentItem {
  id: string; at: string; finished: string | null; tool: string | null; state: string | null; active: boolean; commit: string | null; branch: string | null; message: string | null;
  origin: DeployOrigin; basis: string;
  /** the matched run, with the name of its pipeline */
  run: { id: string; build: string; number: string | null; result: string | null; pipeline: string; pipelineName: string | null } | null;
  /** a person id: the author the record names, else who the matched run was requested for; null when neither says */
  who: string | null; whoFrom: 'record' | 'run' | null;
  /** a slot swap: the slot whose content was swapped in (`production` for the app itself); null for any other deployment */
  swapFrom: string | null;
  /** a caller that is not a person: the object id of a slot swap's service principal or managed identity, or the GitHub bot that made the deployment */
  caller: string | null;
}
export interface DeploymentsView {
  found: boolean;
  /** the resource id answered; null when nothing or more than one resource has the name (`candidates`) */
  resource: string | null; candidates: string[]; name: string | null;
  /** true for an App Service or Function app, one of its slots or a GitHub environment: the resources that have a deployment history */
  app: boolean;
  /** every stored record of the resource */
  total: number;
  /** the newest `limit` records, newest first, and how many of them are of each origin */
  items: DeploymentItem[]; byOrigin: Record<DeployOrigin, number>;
  /** open items that say the history, or the whole app, could not be read */
  unreadable: Array<{ class: string; text: string; needs: string | null }>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const runOf = (json: unknown): RunFact => { const r = parseRow(json, 'pipeline_run'); return { id: String(r.id), pipeline: String(r.pipeline), org: str(r.org), build: String(r.build), number: str(r.number), result: str(r.result), started: str(r.started), finished: String(r.finished), commit: str(r.commit), requested_for: str(r.requested_for) }; };
const RUNS = 200;
/** The open items of an app or of its account (lib/sources/azure) that explain a missing history: its list was refused or unusable, the app itself could not be read, so its history was never asked. */
const UNREADABLE = /^(?:deployment history of |app \S+ could not be read: )/;
/** The end of the subject of every open item about slot swaps (of an app or of its whole account): each of them says that swaps are missing from the list. */
const SWAPS = ':swaps';

/** The pipelines of an app: those whose repository is deployed as the app (or, for a slot, as its app), those whose `deploys_to` lists either, and those whose definition text names the app (its whole name in any letter case, not a part of a longer one). An edge marked gone links nothing. */
function pipelinesOf(db: Db, ids: readonly string[], appName: string | null): string[] {
  const out = new Set<string>();
  if (appName !== null && appName.length >= 3) {
    const whole = new RegExp(`(?:^|[^A-Za-z0-9_-])${appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9_-])`, 'i');
    for (const p of db.all(`SELECT id, json_extract(json,'$.definition') AS d FROM ${tableOf('pipeline')} WHERE instr(lower(json), lower(?)) > 0 ORDER BY id LIMIT 200`, appName) as Array<{ id: string; d: unknown }>) if (typeof p.d === 'string' && whole.test(p.d)) out.add(p.id);
  }
  for (const id of ids) {
    for (const e of edgesAt(db, 'to', id, ['deployed_as'], 200)) if (e.gone === null) for (const p of db.all(`SELECT id FROM ${tableOf('pipeline')} WHERE repo = ? ORDER BY id LIMIT 200`, e.from) as Array<{ id: string }>) out.add(p.id);
    for (const p of db.all(`SELECT id, json FROM ${tableOf('pipeline')} WHERE instr(json, ?) > 0 ORDER BY id LIMIT 200`, JSON.stringify(id)) as Array<{ id: string; json: unknown }>) if (((parseRow(p.json, 'pipeline').deploys_to ?? []) as unknown[]).includes(id)) out.add(p.id);
  }
  return [...out].sort();
}

/** The deployment history of one app: `idOrName` is a `resource` id or a name that one resource has, in any letter case (an exact spelling wins). */
export function deployments(db: Db, idOrName: string, opts: { limit?: number } = {}): DeploymentsView {
  const limit = Math.max(1, clamp(opts.limit, 10, HARD.limit, 'limit'));
  const none = (candidates: string[] = []): DeploymentsView => ({ found: false, resource: null, candidates, name: null, app: false, total: 0, items: [], byOrigin: { pipeline: 0, manual: 0, unknown: 0 }, unreadable: [] });
  let row: Row | null = rowOf(db, 'resource', idOrName);
  if (!row) {
    // the exact spelling first, then any letter case (of the name, then of the id): Azure ignores the case of both
    const ask = (where: string): Array<{ id: string }> => db.all(`SELECT id FROM ${tableOf('resource')} WHERE ${where} ORDER BY id LIMIT 6`, idOrName) as Array<{ id: string }>;
    const named = ['name = ?', 'name = ? COLLATE NOCASE', 'id = ? COLLATE NOCASE'].reduce<Array<{ id: string }>>((got, where) => (got.length > 0 ? got : ask(where)), []);
    if (named.length > 1) return none(named.map((r) => r.id));
    row = named[0] ? rowOf(db, 'resource', named[0].id) : null;
  }
  if (!row) return none();
  const id = String(row.id), t = tableOf('deployment'), rt = tableOf('pipeline_run');
  const total = (db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE resource = ?`, id) as { n: number }).n;
  const rows = (db.all(`SELECT json FROM ${t} WHERE resource = ? ORDER BY "at" DESC, id LIMIT ?`, id, limit) as Array<{ json: unknown }>).map((r) => parseRow(r.json, 'deployment'));
  // a slot `<account>/<app>/<slot>` is deployed by the pipelines of its app too
  const slash = id.indexOf('/'), last = id.lastIndexOf('/'), appIds = last > slash ? [id, id.slice(0, last)] : [id];
  const appName = (String(row.name).split('/')[0] as string) || null; // a slot's name is `<app>/<slot>`
  const github = String(row.provider) === 'github';
  let pipes: string[] | null = null;
  const names = new Map<string, string | null>(), byOrigin: Record<DeployOrigin, number> = { pipeline: 0, manual: 0, unknown: 0 };
  const items = rows.map((d): DeploymentItem => {
    const at = String(d.at), b = d.build as { org?: unknown; id?: unknown } | undefined, build = b && typeof b.id === 'string' ? { org: str(b.org), id: b.id } : null, commit = str(d.commit);
    const byBuild = build === null ? [] : (db.all(`SELECT json FROM ${rt} WHERE build = ? ORDER BY id LIMIT ?`, build.id, RUNS) as Array<{ json: unknown }>).map((r) => runOf(r.json));
    const byCommit = build !== null || commit === null ? [] : (db.all(`SELECT json FROM ${rt} WHERE "commit" = ? ORDER BY id LIMIT ?`, commit.toLowerCase(), RUNS) as Array<{ json: unknown }>).map((r) => runOf(r.json));
    const ofApp: RunFact[] = [];
    if (!github && build === null && commit === null) {
      pipes ??= pipelinesOf(db, appIds, appName);
      const from = new Date(Date.parse(at) - DEPLOY_MATCH.skewMs).toISOString();
      for (const p of pipes) ofApp.push(...(db.all(`SELECT json FROM ${rt} WHERE pipeline = ? AND finished >= ? ORDER BY finished, id LIMIT ?`, p, from, RUNS) as Array<{ json: unknown }>).map((r) => runOf(r.json)));
    }
    const x = (d.x ?? {}) as Record<string, unknown>;
    const v = deployOrigin({ at, commit, build, ...(github ? { github: { app: str(x['github.app']) ?? str(x['github.bot']) } } : {}) }, { byBuild, byCommit: github ? byCommit.filter((r) => !r.id.startsWith('github:')) : byCommit, ofApp });
    byOrigin[v.origin]++;
    if (v.run !== null && !names.has(v.run.pipeline)) names.set(v.run.pipeline, nodeInfo(db, v.run.pipeline).label);
    const author = str(d.author), who = author ?? v.run?.requested_for ?? null;
    return {
      id: String(d.id), at, finished: str(d.finished), tool: str(d.tool), state: str(d.state), active: d.active === true, commit, branch: str(d.branch), message: str(d.message), origin: v.origin, basis: v.basis,
      run: v.run === null ? null : { id: v.run.id, build: v.run.build, number: v.run.number, result: v.run.result, pipeline: v.run.pipeline, pipelineName: names.get(v.run.pipeline) ?? null },
      who, whoFrom: who === null ? null : author !== null ? 'record' : 'run', swapFrom: str(x['azure.swap_source']), caller: str(x['azure.caller_id']) ?? str(x['github.bot']),
    };
  });
  const account = `${String(row.provider)}:${String(row.account)}`;
  const unreadable = (db.all(`SELECT json FROM ${tableOf('open_item')} WHERE subject IN (?, ?, ?, ?) AND status = 'open' AND gone IS NULL ORDER BY id LIMIT 200`, id, account, `${id}${SWAPS}`, `${account}${SWAPS}`) as Array<{ json: unknown }>).map((r) => parseRow(r.json, 'open_item'))
    .filter((o) => String(o.subject).endsWith(SWAPS) || UNREADABLE.test(String(o.text))).map((o) => ({ class: String(o.class), text: String(o.text), needs: str(o.needs) }));
  return { found: true, resource: id, candidates: [], name: str(row.name), app: /^(?:microsoft\.web\/sites(\/slots)?|github\/environment)$/i.test(String(row.type)), total, items, byOrigin, unreadable };
}

/** The open deployment gaps of the repositories `name` may mean (`repo`, `repo/environment`, `owner/repo`), for an answer that found no environment: a refused read leaves none. */
export function githubGaps(db: Db, name: string): DeploymentsView['unreadable'] {
  const parts = name.toLowerCase().replace(/^github:/, '').split('/');
  return (db.all(`SELECT json FROM ${tableOf('open_item')} WHERE subject LIKE 'github:%' AND status = 'open' AND gone IS NULL ORDER BY id LIMIT 500`) as Array<{ json: unknown }>).map((r) => parseRow(r.json, 'open_item'))
    .filter((o) => { const [owner, repo] = String(o.subject).slice('github:'.length).split('/'); return UNREADABLE.test(String(o.text)) && (parts[0] === repo || (parts[0] === owner && parts[1] === repo)); })
    .slice(0, 5).map((o) => ({ class: String(o.class), text: String(o.text), needs: str(o.needs) }));
}
