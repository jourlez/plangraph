// Pure mappers of the Azure DevOps adapter: answers of the REST API (api-version 7.1) in, row drafts of the history kinds out. No I/O, no clock
// except the `now` handed in, no secret: only the fields named here are copied, so a field the API adds later can never reach a row.
import type { HistoryRowDraft, IdentityObservation } from '../port.ts';
import { redactText, RUN } from '../../secrets/redact.ts';

export type J = Readonly<Record<string, unknown>>;
export const SYSTEM = 'azure-devops';

// ---------------------------------------------------------------- small readers
const isObj = (v: unknown): v is J => v !== null && typeof v === 'object' && !Array.isArray(v);
export const obj = (v: unknown): J => (isObj(v) ? v : {});
export const arr = (v: unknown): J[] => (Array.isArray(v) ? v.filter(isObj) : []);
/** A non-empty string, else undefined (missing is never an empty string). */
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);
/** An instant as ISO 8601 UTC with `Z` and milliseconds; undefined for anything that is not a real time (the API's `0001-01-01T00:00:00` placeholder included). */
export function iso(v: unknown): string | undefined {
  if (typeof v !== 'string' || v === '' || v.startsWith('0001-')) return undefined;
  const t = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(v) ? v : `${v}Z`);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}
/** The row without undefined and null members (a draft says nothing about what it does not know). */
function compact<T extends Record<string, unknown>>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v;
  return out as T;
}
const branchName = (ref: unknown): string | undefined => str(typeof ref === 'string' ? ref.replace(/^refs\/heads\//, '') : undefined);
// secrets first, then the cut: a cut through a secret leaves a half that no rule knows, and the length of what is stored says whether it was cut (cuts.ts)
// A cut is noted where it is made: a value identified later can shorten a cut text, and its length would no longer say so.
const capText = (s: string, max: number): { text: string; cut: boolean } => { const clear = redactText(s, RUN).text; return { text: clear.slice(0, max), cut: clear.length > max }; };

// ---------------------------------------------------------------- ids
// lower case, as the id the git source reads off a clone's remote: Azure DevOps names are case-insensitive, and one repository must be one row
export const repoIdOf = (org: string, project: string, repo: string): string => `${SYSTEM}/${org}/${project}/${repo}`.toLowerCase();
export const projectIdOf = (org: string, project: string): string => `${SYSTEM}:${org}/${project}`;
export const pipelineIdOf = (org: string, project: string, id: number | string): string => `${SYSTEM}:${org}/${project}/pipeline/${id}`;
export const prIdOf = (repoId: string, n: number): string => `${repoId}#${n}`;
const runIdOf = (org: string, project: string, id: number | string): string => `${SYSTEM}:${org}/${project}/run/${id}`;
const commitIdOf = (repoId: string, sha: string): string => `${repoId}@${sha}`;
const edgeIdOf = (type: string, from: string, to: string): string => `${type}|${from}|${to}`;
/** The work item id of an Azure Boards work item. */
const boardsItemId = (n: string | number): string => `azure-boards:${n}`;

const webBase = (org: string, project: string): string => `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}`;
const draft = <K extends string>(kind: K, id: string, src: HistoryRowDraft['src'], fields: Record<string, unknown>): HistoryRowDraft => ({ v: 1, kind, id, src, ...compact(fields) });

/** Observe an identity of the API and return the person id (or undefined for an answer that names nobody). Groups are not people. */
export type WhoFn = (o: IdentityObservation) => string;
export function who(person: WhoFn, identity: unknown): string | undefined {
  const i = obj(identity);
  if (i.isContainer === true) return undefined;
  const name = str(i.displayName), mail = str(i.uniqueName), id = str(i.id);
  if (name === undefined && mail === undefined) return undefined;
  const obs: IdentityObservation = { system: 'tracker', ...(name !== undefined ? { name } : {}), ...(mail !== undefined && mail.includes('@') ? { email: mail } : {}), ...(id !== undefined ? { id } : {}) };
  return person(obs);
}

// ---------------------------------------------------------------- work item references in text
export interface KeyRules { readonly pattern: RegExp; readonly tracker: string; readonly ignore: readonly string[] }
export const DEFAULT_KEYS: KeyRules = Object.freeze({ pattern: /\b[A-Z][A-Z0-9]+-\d+\b/g, tracker: 'jira', ignore: Object.freeze(['UTF', 'ISO', 'SHA', 'CVE', 'RFC', 'TLS', 'SSL', 'AES', 'MD', 'HTTP', 'NET', 'PEP']) });
/** The tracker keys named in a text, in order of first appearance. */
export function keysIn(text: string | undefined, rules: KeyRules): string[] {
  if (text === undefined) return [];
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(rules.pattern.source, rules.pattern.flags.includes('g') ? rules.pattern.flags : `${rules.pattern.flags}g`))) {
    const k = m[0], prefix = k.slice(0, k.lastIndexOf('-'));
    if (!rules.ignore.includes(prefix) && !out.includes(k)) out.push(k);
  }
  return out;
}

// ---------------------------------------------------------------- project
export function mapProject(org: string, p: J): HistoryRowDraft | undefined {
  const name = str(p.name);
  if (name === undefined) return undefined;
  return draft('project', projectIdOf(org, name), { system: SYSTEM, tenant: org, ...optNative(str(p.id)), url: webBase(org, name) }, { key: name, name, type: 'git' });
}
const optNative = (v: string | undefined): { native_id?: string } => (v === undefined ? {} : { native_id: v });

// ---------------------------------------------------------------- branch policies
export interface PolicyView { id: number; type: string; enabled: boolean; blocking: boolean; scope: 'repo' | 'project'; ref?: string; match?: string; settings: Record<string, unknown> }
/** The policy configurations that apply to one repository: its own scoped ones and the project-wide ones. Settings are copied without their scope list. */
export function policiesFor(configs: readonly J[], repoGuid: string): PolicyView[] {
  const out: PolicyView[] = [];
  for (const c of configs) {
    const id = int(c.id), settings = obj(c.settings);
    if (id === undefined || c.isDeleted === true) continue;
    const scopes = arr(settings.scope);
    const hit = scopes.length === 0 ? [{} as J] : scopes.filter((s) => s.repositoryId === null || s.repositoryId === undefined || str(s.repositoryId)?.toLowerCase() === repoGuid.toLowerCase());
    const { scope: _scope, ...rest } = settings;
    for (const s of hit) {
      const projectWide = str(s.repositoryId) === undefined;
      out.push(compact({ id, type: str(obj(c.type).displayName) ?? 'unknown', enabled: c.isEnabled === true, blocking: c.isBlocking === true, scope: projectWide ? 'project' as const : 'repo' as const, ref: branchName(s.refName), match: str(s.matchKind), settings: rest }) as PolicyView);
    }
  }
  return out.sort((a, b) => a.id - b.id || (a.ref ?? '').localeCompare(b.ref ?? ''));
}
/** Branches that a blocking, enabled policy protects: the exact name, or `prefix/*` for a prefix match. */
export function protectedBranches(policies: readonly PolicyView[]): string[] {
  const out = new Set<string>();
  for (const p of policies) if (p.enabled && p.blocking && p.ref !== undefined) out.add(p.match?.toLowerCase() === 'prefix' ? `${p.ref}/*` : p.ref);
  return [...out].sort();
}

// ---------------------------------------------------------------- repository
export interface RepoInput { org: string; project: string; repo: J; pipelines: readonly string[]; policies: readonly PolicyView[]; stats?: readonly J[]; now: Date; person: WhoFn }
export function mapRepo({ org, project, repo, pipelines, policies, stats, now, person }: RepoInput): HistoryRowDraft | undefined {
  const name = str(repo.name);
  if (name === undefined) return undefined;
  const id = repoIdOf(org, project, name), def = branchName(repo.defaultBranch);
  let branches: Record<string, unknown> | undefined, last: Record<string, unknown> | undefined;
  if (stats !== undefined) {
    const cutoff = now.getTime() - 90 * 86_400_000;
    const dated = stats.map((s) => ({ s, at: iso(obj(obj(s.commit).committer).date) ?? iso(obj(obj(s.commit).author).date) }));
    branches = compact({ count: stats.length, stale_90d: dated.filter((d) => d.at !== undefined && Date.parse(d.at) < cutoff).length, protected: protectedBranches(policies) });
    const head = stats.find((s) => s.isBaseVersion === true) ?? stats.find((s) => str(s.name) === def);
    const c = obj(head?.commit), sha = str(c.commitId), at = iso(obj(c.committer).date) ?? iso(obj(c.author).date);
    if (sha !== undefined && at !== undefined) last = compact({ sha, date: at, author: who(person, { displayName: obj(c.author).name, uniqueName: obj(c.author).email }) });
  }
  const web = str(repo.webUrl) ?? `${webBase(org, project)}/_git/${encodeURIComponent(name)}`;
  return draft('repo', id, { system: SYSTEM, tenant: org, ...optNative(str(repo.id)), url: web }, {
    host: SYSTEM, org, project, name, url: web, default_branch: def, disabled: repo.isDisabled === true, size_bytes: int(repo.size),
    last_commit: last, branches, pipelines: [...pipelines].sort(), policies: policies.length > 0 ? { items: policies } : undefined,
  });
}

// ---------------------------------------------------------------- pipelines and their runs
interface RunWindow { window_days: number; total: number; succeeded: number; failed: number; last_run?: string; last_result?: string }
export interface RunStats { windows: [RunWindow, RunWindow]; recent: Record<string, unknown>[] }
const DAY = 86_400_000;
const buildKey = (b: J): number | undefined => { const t = iso(b.finishTime) ?? iso(b.finishedDate); return t === undefined ? undefined : Date.parse(t); };
/** Per definition id: counts in the last 30 and 90 days (by finish time) and the last `recentCap` runs. A build is a run of the definition `definition.id` (or `pipeline.id` for the pipelines runs API). */
export function aggregateRuns(builds: readonly J[], now: Date, recentCap: number): Map<number, RunStats> {
  const by = new Map<number, J[]>();
  for (const b of builds) {
    const d = int(obj(b.definition).id) ?? int(obj(b.pipeline).id);
    if (d === undefined || buildKey(b) === undefined) continue;
    const l = by.get(d) ?? [];
    by.set(d, l);
    l.push(b);
  }
  const out = new Map<number, RunStats>();
  for (const [d, list] of by) {
    const sorted = [...list].sort((a, b) => (buildKey(b) as number) - (buildKey(a) as number) || (int(b.id) ?? 0) - (int(a.id) ?? 0));
    const win = (days: number): RunWindow => {
      const from = now.getTime() - days * DAY, inW = sorted.filter((b) => (buildKey(b) as number) >= from && (buildKey(b) as number) <= now.getTime());
      const lastB = inW[0];
      return compact({ window_days: days, total: inW.length, succeeded: inW.filter((b) => b.result === 'succeeded').length, failed: inW.filter((b) => b.result === 'failed').length, last_run: lastB === undefined ? undefined : new Date(buildKey(lastB) as number).toISOString(), last_result: str(lastB?.result) }) as RunWindow;
    };
    out.set(d, {
      windows: [win(30), win(90)],
      recent: sorted.slice(0, recentCap).map((b) => compact({ id: int(b.id), number: str(b.buildNumber) ?? str(b.name), result: str(b.result), status: str(b.status) ?? str(b.state), finished: new Date(buildKey(b) as number).toISOString(), source_branch: branchName(b.sourceBranch) ?? branchName(obj(obj(obj(b.resources).repositories).self).refName), reason: str(b.reason) })),
    });
  }
  return out;
}

/** One row per finished build (docs/HISTORY.md `pipeline_run`): what a deployment record is matched against. A build without an id, a definition or a finish time gives no row. */
export function mapRun(org: string, project: string, b: J, person: WhoFn): HistoryRowDraft | undefined {
  const id = int(b.id), def = int(obj(b.definition).id) ?? int(obj(b.pipeline).id), at = buildKey(b);
  if (id === undefined || def === undefined || at === undefined) return undefined;
  const sha = str(b.sourceVersion)?.toLowerCase();
  return draft('pipeline_run', runIdOf(org, project, id), { system: SYSTEM, tenant: org, native_id: String(id), url: `${webBase(org, project)}/_build/results?buildId=${id}` }, {
    pipeline: pipelineIdOf(org, project, def), project, org, build: String(id), number: str(b.buildNumber) ?? str(b.name), result: str(b.result), started: iso(b.startTime), finished: new Date(at).toISOString(),
    commit: sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha) ? sha : undefined, branch: branchName(b.sourceBranch), reason: str(b.reason), requested_for: who(person, b.requestedFor),
  });
}

/** `continuousIntegration:+refs/heads/main`, `schedule:02:30 +refs/heads/main`: one short, secret-free line per trigger. */
export function triggersOf(def: J): string[] {
  const out: string[] = [];
  for (const t of arr(def.triggers)) {
    const type = str(t.triggerType);
    if (type === undefined) continue;
    const branches = (Array.isArray(t.branchFilters) ? t.branchFilters : []).filter((x): x is string => typeof x === 'string').join(',');
    if (type === 'schedule') {
      for (const s of arr(t.schedules)) {
        const hh = String(int(s.startHours) ?? 0).padStart(2, '0'), mm = String(int(s.startMinutes) ?? 0).padStart(2, '0'), b = (Array.isArray(s.branchFilters) ? s.branchFilters : []).filter((x): x is string => typeof x === 'string').join(',');
        out.push(`schedule:${hh}:${mm}${b !== '' ? ` ${b}` : ''}`);
      }
    } else out.push(branches === '' ? type : `${type}:${branches}`);
  }
  return out;
}

export interface PipelineInput { org: string; project: string; list: J; detail?: J; repoByGuid: ReadonlyMap<string, string>; yaml?: { text: string; truncated: boolean }; runs?: RunStats }
export function mapPipeline({ org, project, list, detail, repoByGuid, yaml, runs }: PipelineInput): HistoryRowDraft | undefined {
  const defId = int(list.id), name = str(list.name) ?? str(detail?.name);
  if (defId === undefined || name === undefined) return undefined;
  const conf = obj(list.configuration), proc = obj(detail?.process), rep = obj(detail?.repository ?? conf.repository);
  const guid = str(rep.id)?.toLowerCase(), type = str(rep.type)?.toLowerCase();
  const repo = guid !== undefined && (type === undefined || type === 'tfsgit' || type === 'azurereposgit') ? repoByGuid.get(guid) : undefined;
  const yamlPath = str(proc.yamlFilename) ?? str(conf.path);
  const stats = runs?.windows[1], rate = (w: RunWindow): number | undefined => (w.total === 0 ? undefined : Math.round((w.succeeded / w.total) * 1000) / 1000);
  const x = compact({ 'ado.queue_status': str(detail?.queueStatus), 'ado.folder': str(list.folder) ?? str(detail?.path), 'ado.repository_type': type, 'ado.definition_truncated': yaml?.truncated === true ? true : undefined,
    'ado.success_rate_30d': runs === undefined ? undefined : rate(runs.windows[0]), 'ado.success_rate_90d': stats === undefined ? undefined : rate(stats) });
  return draft('pipeline', pipelineIdOf(org, project, defId), { system: SYSTEM, tenant: org, native_id: String(defId), url: `${webBase(org, project)}/_build?definitionId=${defId}` }, {
    project, name, repo, yaml_path: yamlPath, triggers: detail === undefined ? undefined : triggersOf(detail), runs: runs?.windows, definition: yaml?.text, recent_runs: runs?.recent,
    ...(Object.keys(x).length > 0 ? { x } : {}),
  });
}

// ---------------------------------------------------------------- pull requests
export interface Caps { threads: number; commentsPerThread: number; commentChars: number; commitsPerPr: number; recentRuns: number; definitionBytes: number; descriptionChars: number }
export const DEFAULT_CAPS: Caps = Object.freeze({ threads: 100, commentsPerThread: 100, commentChars: 4000, commitsPerPr: 500, recentRuns: 50, definitionBytes: 256 * 1024, descriptionChars: 100_000 });

export interface PrInput { org: string; project: string; repoName: string; pr: J; threads: readonly J[]; commits: readonly J[]; links: readonly J[]; person: WhoFn; keys: KeyRules; caps: Caps }
export interface PrDrafts { pr: HistoryRowDraft; edges: HistoryRowDraft[] }
interface Ev { kind: string; ref: string; weight: number }

export function mapPullRequest({ org, project, repoName, pr, threads, commits, links, person, keys, caps }: PrInput): PrDrafts | undefined {
  const n = int(pr.pullRequestId);
  if (n === undefined) return undefined;
  const title = str(pr.title);
  const created = iso(pr.creationDate);
  const status = str(pr.status);
  if (title === undefined || created === undefined || status === undefined) return undefined;
  const repoId = repoIdOf(org, project, repoName), id = prIdOf(repoId, n);
  const source = branchName(pr.sourceRefName), target = branchName(pr.targetRefName);
  const description = str(pr.description);

  // work items: explicit links first (deterministic), then keys named in the branch, the title, the description and the commit messages (inferred)
  const found = new Map<string, Ev[]>();
  const add = (wid: string, ev: Ev): void => { const l = found.get(wid) ?? []; found.set(wid, l); if (!l.some((e) => e.kind === ev.kind && e.ref === ev.ref)) l.push(ev); };
  for (const l of [...links, ...arr(pr.workItemRefs)]) { const v = str(l.id) ?? (typeof l.id === 'number' ? String(l.id) : undefined); if (v !== undefined) add(/^\d+$/.test(v) ? boardsItemId(v) : `${keys.tracker}:${v}`, { kind: 'pr_link', ref: 'work item linked to the pull request', weight: 1 }); }
  for (const k of keysIn(source, keys)) add(`${keys.tracker}:${k}`, { kind: 'branch_name', ref: 'source branch', weight: 1 });
  for (const k of [...keysIn(title, keys), ...keysIn(description, keys)]) add(`${keys.tracker}:${k}`, { kind: 'name_match', ref: 'pull request title or description', weight: 1 });
  for (const c of commits) for (const k of keysIn(str(c.comment), keys)) { const sha = str(c.commitId) ?? ''; add(`${keys.tracker}:${k}`, { kind: 'commit_key', ref: sha.slice(0, 12), weight: 1 }); }

  const shas = commits.map((c) => str(c.commitId)).filter((s): s is string => s !== undefined);
  const keptShas = shas.slice(0, caps.commitsPerPr);

  const outThreads: Record<string, unknown>[] = [];
  let commentCount = 0, threadsCut = false, commentTextCut = false;
  const commentBody = (s: string): string => { const r = capText(s, caps.commentChars); commentTextCut ||= r.cut; return r.text; };
  for (const t of threads) {
    if (t.isDeleted === true) continue;
    const cs = arr(t.comments).filter((c) => c.isDeleted !== true && str(c.commentType) !== 'system');
    if (cs.length === 0) continue;
    commentCount += cs.length;
    if (outThreads.length >= caps.threads) { threadsCut = true; continue; }
    outThreads.push(compact({
      id: int(t.id), status: str(t.status), published: iso(t.publishedDate), updated: iso(t.lastUpdatedDate), path: str(obj(t.threadContext).filePath),
      comments: cs.slice(0, caps.commentsPerThread).map((c) => compact({ id: int(c.id), parent: int(c.parentCommentId), author: who(person, c.author), created: iso(c.publishedDate), updated: iso(c.lastUpdatedDate), type: str(c.commentType), body: commentBody(typeof c.content === 'string' ? c.content : '') })),
      ...(cs.length > caps.commentsPerThread ? { more_comments: cs.length - caps.commentsPerThread } : {}),
    }));
  }

  const reviewers = arr(pr.reviewers).map((r) => ({ person: who(person, r), vote: int(r.vote) })).filter((r): r is { person: string; vote: number | undefined } => r.person !== undefined).map((r) => compact(r));
  const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((l) => (typeof l === 'string' ? l : str(obj(l).name))).filter((l): l is string => l !== undefined);
  const about = description === undefined ? undefined : capText(description, caps.descriptionChars);
  const x = compact({ 'ado.comment_text_truncated': commentTextCut ? true : undefined, 'ado.description_truncated': about?.cut === true ? true : undefined, 'ado.is_draft': pr.isDraft === true ? true : undefined, 'ado.merge_status': str(pr.mergeStatus), 'ado.threads_truncated': threadsCut ? true : undefined, 'ado.commits_truncated': shas.length > keptShas.length ? true : undefined });
  const web = `${webBase(org, project)}/_git/${encodeURIComponent(repoName)}/pullrequest/${n}`;
  const row = draft('pull_request', id, { system: SYSTEM, tenant: org, native_id: String(n), url: web }, {
    repo: repoId, title, description: about?.text, state: status, author: who(person, pr.createdBy), created, closed: iso(pr.closedDate) ?? iso(pr.closeDate),
    source_branch: source, target_branch: target, reviewers, work_items: [...found.keys()].sort(), labels, comment_count: commentCount, threads: outThreads, commit_shas: keptShas,
    merge_commit: str(obj(pr.lastMergeCommit).commitId), ...(Object.keys(x).length > 0 ? { x } : {}),
  });

  const edges: HistoryRowDraft[] = [];
  const edge = (to: string, evidence: Ev[], confidence: 'deterministic' | 'inferred'): void => {
    edges.push(draft('edge', edgeIdOf('references', id, to), { system: SYSTEM, tenant: org, url: web }, { type: 'references', from: id, to, evidence, confidence, confidence_history: [] }));
  };
  for (const [wid, ev] of [...found.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) edge(wid, ev, ev.some((e) => e.kind === 'pr_link') ? 'deterministic' : 'inferred');
  for (const sha of [...new Set(keptShas)].sort()) edge(commitIdOf(repoId, sha), [{ kind: 'pr_link', ref: 'commit of the pull request', weight: 1 }], 'deterministic');
  return { pr: row, edges };
}
