// Pure helpers of the Azure source: ARM id parsing, the non-secret facts of an App Service app (runtime, configuration), tags, Monitor metric
// sums and repository references. Nothing here does I/O. Every value that can reach a row passes a whitelist: only fields named here are read,
// so a field the service adds later (a key, a connection string) is never copied by accident.
import { isTime } from '../../history/validate.ts';
import { messageText } from './message.ts';

export type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
export const strOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** `/subscriptions/S/resourceGroups/G/providers/Microsoft.Web/sites/app/slots/s1` split into its parts (names keep their case). */
export interface ArmId { subscription?: string; group?: string; provider?: string; types: string[]; names: string[] }
export function parseArmId(id: string): ArmId {
  const seg = id.split('/').filter((s) => s !== ''), out: ArmId = { types: [], names: [] };
  for (let i = 0; i < seg.length; i++) {
    const k = (seg[i] as string).toLowerCase();
    if (k === 'subscriptions' && seg[i + 1] !== undefined) { out.subscription = (seg[i + 1] as string).toLowerCase(); i++; }
    else if (k === 'resourcegroups' && seg[i + 1] !== undefined) { out.group = seg[i + 1] as string; i++; }
    else if (k === 'providers' && seg[i + 1] !== undefined) {
      out.provider = seg[i + 1] as string;
      for (let j = i + 2; j + 1 < seg.length; j += 2) { out.types.push(seg[j] as string); out.names.push(seg[j + 1] as string); }
      break;
    }
  }
  return out;
}
/** The ARM id of the parent of a child resource (a slot's app, a database's server), or null for a top-level resource. */
export function parentArmId(id: string): string | null {
  const p = parseArmId(id);
  if (p.types.length < 2) return null;
  const at = id.toLowerCase().lastIndexOf('/providers/');
  const tail = id.slice(at).split('/').filter((s) => s !== '');
  return id.slice(0, at) + '/' + tail.slice(0, tail.length - 2).join('/');
}

// ---------------------------------------------------------------- types
const KNOWN_TYPES = ['Microsoft.Web/sites', 'Microsoft.Web/sites/slots', 'Microsoft.Web/serverfarms', 'Microsoft.Sql/servers', 'Microsoft.Sql/servers/databases', 'Microsoft.Sql/servers/elasticPools', 'Microsoft.KeyVault/vaults',
  'Microsoft.Insights/components', 'Microsoft.Storage/storageAccounts', 'Microsoft.Logic/workflows', 'Microsoft.Insights/scheduledQueryRules', 'Microsoft.Insights/actionGroups', 'Microsoft.Insights/metricAlerts', 'Microsoft.AlertsManagement/smartDetectorAlertRules',
  'Microsoft.App/jobs', 'Microsoft.App/containerApps', 'Microsoft.App/managedEnvironments', 'Microsoft.ContainerRegistry/registries', 'Microsoft.ApiManagement/service', 'Microsoft.SignalRService/SignalR', 'Microsoft.Cache/Redis', 'Microsoft.Network/frontDoors',
  'Microsoft.Cdn/profiles', 'Microsoft.OperationalInsights/workspaces', 'Microsoft.Web/connections', 'Microsoft.DBforPostgreSQL/flexibleServers', 'Microsoft.Fabric/capacities', 'Microsoft.AzureActiveDirectory/ciamDirectories', 'Microsoft.ServiceBus/namespaces', 'Microsoft.EventHub/namespaces'];
const CANON = new Map(KNOWN_TYPES.map((t) => [t.toLowerCase(), t]));
/** The type with its usual casing: the service returns some types in two spellings (`microsoft.insights/components`, `Microsoft.Insights/components`) that would split queries. Unknown types are kept as returned. */
export const canonicalType = (t: string): string => CANON.get(t.toLowerCase()) ?? t;
export const lowerType = (t: string): string => t.toLowerCase();

// ---------------------------------------------------------------- time
/** An ISO 8601 UTC time with `Z` from any ISO text the service returns (`2025-05-28T22:52:24.437921+00:00`), or undefined. */
export function toTime(v: unknown): string | undefined {
  if (typeof v !== 'string' || v === '') return undefined;
  const t = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(v) ? v : `${v}Z`);
  if (!Number.isFinite(t)) return undefined;
  const iso = new Date(t).toISOString();
  return isTime(iso) ? iso : undefined;
}
export const laterOf = (a: string | undefined, b: string | undefined): string | undefined => (a === undefined ? b : b === undefined ? a : a >= b ? a : b);

// ---------------------------------------------------------------- tags
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const SECRETISH = /secret|password|passwd|token|apikey|api-key|connectionstring|credential|\bkey\b/i;
/** Tags as stored: a tag named like a secret is dropped; a value that is an email address is replaced by `[email omitted]` (personal data is not collected by default); empty values are kept out. */
export function cleanTags(v: unknown): Record<string, string> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const k of Object.keys(v).sort()) {
    const val = v[k];
    if (typeof val !== 'string' || k === '' || SECRETISH.test(k)) continue;
    out[k] = EMAIL.test(val) ? '[email omitted]' : val;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

// ---------------------------------------------------------------- site configuration (config/web) and runtime
const SAFE_VALUE = /^[A-Za-z0-9 ._~|:*+-]{1,64}$/;
const CONFIG_KEYS: Readonly<Record<string, string>> = { alwaysOn: 'always_on', ftpsState: 'ftps_state', minTlsVersion: 'min_tls_version', http20Enabled: 'http20_enabled', use32BitWorkerProcess: 'use_32bit_worker_process', numberOfWorkers: 'number_of_workers',
  scmType: 'scm_type', remoteDebuggingEnabled: 'remote_debugging_enabled', linuxFxVersion: 'linux_fx_version', netFrameworkVersion: 'net_framework_version', nodeVersion: 'node_version', pythonVersion: 'python_version', javaVersion: 'java_version', phpVersion: 'php_version',
  functionAppScaleLimit: 'function_app_scale_limit', webSocketsEnabled: 'web_sockets_enabled', publicNetworkAccess: 'public_network_access', minimumElasticInstanceCount: 'minimum_elastic_instance_count' };
/** The non-secret configuration of an app: the whitelisted keys of `config/web` (booleans, numbers and short plain words) plus `https_only` from the site itself. App settings and connection strings are never read. */
export function siteConfig(web: unknown, httpsOnly: unknown): Record<string, string | number | boolean> | undefined {
  const out: Record<string, string | number | boolean> = {};
  if (isObj(web)) for (const [k, to] of Object.entries(CONFIG_KEYS)) {
    const v = web[k];
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[to] = v;
    else if (typeof v === 'string' && v !== '' && SAFE_VALUE.test(v)) out[to] = v;
  }
  if (typeof httpsOnly === 'boolean') out.https_only = httpsOnly;
  return Object.keys(out).length === 0 ? undefined : Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

interface Runtime { stack?: string; version?: string; model?: string }
export interface RuntimeFact { runtime?: Runtime; /** where the worker model came from, or undefined when it is not known */ modelSource?: 'linuxFxVersion' | 'functions-language' }
const LINUX_STACKS: Readonly<Record<string, string>> = { dotnet: 'dotnet', 'dotnet-isolated': 'dotnet', dotnetcore: 'dotnet', node: 'node', python: 'python', java: 'java', php: 'php', ruby: 'ruby', powershell: 'powershell' };
const clean = (v: string): string | undefined => { const t = v.replace(/^[v~^]+/i, '').trim(); return t === '' ? undefined : t; };

/**
 * The runtime of an app from its site configuration. `functionLanguage` is the `language` of one of its functions: `DotNetAssembly` is an
 * in-process .NET worker and `dotnet-isolated` an isolated one (the app setting FUNCTIONS_WORKER_RUNTIME would say so too, but app settings are
 * never read). A Windows function app whose functions say neither has no known worker model.
 */
export function runtimeOf(web: unknown, opts: { functionApp: boolean; functionLanguage?: string | undefined }): RuntimeFact {
  const c = isObj(web) ? web : {}, s = (k: string): string | undefined => strOf(c[k]);
  const out: Runtime = {};
  let modelSource: RuntimeFact['modelSource'];
  const fx = s('linuxFxVersion');
  if (fx !== undefined && fx.includes('|')) {
    const [raw, ver] = [fx.slice(0, fx.indexOf('|')), fx.slice(fx.indexOf('|') + 1)], key = raw.toLowerCase();
    const stack = LINUX_STACKS[key] ?? (/^[a-z][a-z0-9-]*$/.test(key) ? key : undefined);
    if (stack !== undefined) out.stack = stack;
    const v = clean(ver); if (v !== undefined) out.version = v;
    if (opts.functionApp && key === 'dotnet-isolated') { out.model = 'isolated'; modelSource = 'linuxFxVersion'; }
    else if (opts.functionApp && key === 'dotnet') { out.model = 'in-process'; modelSource = 'linuxFxVersion'; }
  } else {
    const named: ReadonlyArray<readonly [string, string]> = [['node', 'nodeVersion'], ['python', 'pythonVersion'], ['java', 'javaVersion'], ['php', 'phpVersion']];
    const hit = named.find(([, k]) => { const v = s(k); return v !== undefined && clean(v) !== undefined; });
    if (hit !== undefined) { out.stack = hit[0]; out.version = clean(s(hit[1]) as string) as string; }
    else {
      const net = s('netFrameworkVersion'), m = net === undefined ? null : /^v(\d+\.\d+)$/i.exec(net);
      if (m !== null && Number(m[1]) >= 5) { out.stack = 'dotnet'; out.version = m[1] as string; } // v4.0 is the default of every Windows app, so it says nothing
    }
  }
  if (out.stack === 'dotnet' && opts.functionApp && out.model === undefined && opts.functionLanguage !== undefined) {
    const l = opts.functionLanguage.toLowerCase();
    if (l === 'dotnetassembly') { out.model = 'in-process'; modelSource = 'functions-language'; }
    else if (l === 'dotnet-isolated') { out.model = 'isolated'; modelSource = 'functions-language'; }
  }
  return Object.keys(out).length === 0 ? {} : { runtime: out, ...(modelSource === undefined ? {} : { modelSource }) };
}

// ---------------------------------------------------------------- Monitor metrics
export interface ExecutionSummary { executions_30d: number; last_active?: string; window_days: 30 }
/** The sum of `FunctionExecutionCount` over the 30 days before `now` from a Monitor metrics answer. Only the points inside the window count (the service keeps about 31 days and clamps a longer request). Undefined when the answer has no series. */
export function executionSummary(json: unknown, now: Date): ExecutionSummary | undefined {
  const value = isObj(json) && Array.isArray(json.value) ? json.value : [], first = value[0];
  const series = isObj(first) && Array.isArray(first.timeseries) ? first.timeseries[0] : undefined;
  const data = isObj(series) && Array.isArray(series.data) ? series.data : undefined;
  if (data === undefined) return undefined;
  const from = now.getTime() - 30 * 86_400_000;
  let sum = 0, last: string | undefined, any = false;
  for (const p of data) {
    if (!isObj(p)) continue;
    const t = Date.parse(String(p.timeStamp)), n = typeof p.total === 'number' && Number.isFinite(p.total) ? p.total : 0;
    if (!Number.isFinite(t) || t < from || t > now.getTime()) continue;
    any = true; sum += n;
    if (n > 0) { const d = new Date(t).toISOString().slice(0, 10); if (last === undefined || d > last) last = d; }
  }
  return any ? { executions_30d: Math.round(sum), window_days: 30, ...(last === undefined ? {} : { last_active: last }) } : undefined;
}

// ---------------------------------------------------------------- repositories
export interface RepoRef { host: 'azure-devops' | 'github'; org?: string; project?: string; repo: string; /** a URL without any user name or password */ url: string }
/** The repository a Git URL names (Azure DevOps or GitHub), or null. Any user name, password or token in the URL is dropped and never returned. */
export function repoFromUrl(raw: string): RepoRef | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase(), seg = u.pathname.split('/').filter((s) => s !== '').map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const bare = (s: string): string => s.replace(/\.git$/i, '');
  if (host === 'dev.azure.com') {
    const g = seg.indexOf('_git');
    if (seg.length >= 4 && g === 2 && seg[0] && seg[1] && seg[3]) return { host: 'azure-devops', org: seg[0], project: seg[1], repo: bare(seg[3]), url: `https://dev.azure.com/${encodeURIComponent(seg[0])}/${encodeURIComponent(seg[1])}/_git/${encodeURIComponent(bare(seg[3]))}` };
    return null;
  }
  const vs = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(host);
  if (vs !== null && seg.length >= 3 && seg[1] === '_git' && seg[0] && seg[2]) return { host: 'azure-devops', org: vs[1] as string, project: seg[0], repo: bare(seg[2]), url: `https://${host}/${encodeURIComponent(seg[0])}/_git/${encodeURIComponent(bare(seg[2]))}` };
  if ((host === 'github.com' || host === 'www.github.com') && seg.length >= 2 && seg[0] && seg[1]) return { host: 'github', org: seg[0], repo: bare(seg[1]), url: `https://github.com/${encodeURIComponent(seg[0])}/${encodeURIComponent(bare(seg[1]))}` };
  return null;
}
/** The default repo id of a reference: `azure-devops/<org>/<project>/<repo>` and `github/<owner>/<repo>`, lower-case, spaces in a project as dashes. */
export function defaultRepoId(r: RepoRef): string {
  const p = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, '-');
  return r.host === 'azure-devops' ? `azure-devops/${p(r.org ?? '')}/${p(r.project ?? '')}/${p(r.repo)}` : `github/${p(r.org ?? '')}/${p(r.repo)}`;
}

// ---------------------------------------------------------------- deployment history (Microsoft.Web/sites/deployments)
/** One record of an app's deployment history as the row needs it. `build` is set when the record's message is the JSON a pipeline task writes and names a build of an Azure DevOps organization. */
export interface DeploymentFact {
  native: string; at: string; finished?: string; tool?: string; state?: string; active?: boolean; status?: number; commit?: string; branch?: string; message?: string;
  build?: { system: 'azure-devops'; org: string; project?: string; id: string; number?: string; release?: string };
  author?: { name?: string; email?: string };
}
const PLAIN = /^[\x20-\x7e]+$/;
const plain = (v: unknown, max: number): string | undefined => { const s = strOf(v); return s !== undefined && s.length <= max && PLAIN.test(s) ? s : undefined; };
/** `N/A` is what the service writes when it knows no author. */
const named = (v: unknown): string | undefined => { const s = strOf(v); return s === undefined || /^n\/a$/i.test(s) || s.length > 200 ? undefined : s; };
const idText = (v: unknown): string | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : typeof v === 'string' && /^[0-9]{1,18}$/.test(v) ? v : undefined);
/** The organization a collection URL names: `https://dev.azure.com/<org>/` or `https://<org>.visualstudio.com/`. */
function adoOrg(v: unknown): string | undefined {
  let u: URL;
  try { u = new URL(strOf(v) ?? ''); } catch { return undefined; }
  if (u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase(), first = u.pathname.split('/').filter((s) => s !== '')[0], vs = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(host);
  const org = host === 'dev.azure.com' ? first : vs?.[1];
  return org !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(org) ? org : undefined;
}
/**
 * One entry of `GET .../sites/{name}[/slots/{slot}]/deployments` as a fact, or undefined when it has no usable id or time. Only the fields named here are read.
 * The message is JSON when a pipeline task wrote it (`commitId`, `buildId`, `buildNumber`, `releaseId`, `branch`, `collectionUrl`, `teamProjectName`); any other message is kept as text through `messageText` (credentials and addresses out, then cut); a structure that is not such an object is dropped.
 */
export function deploymentFact(item: unknown): DeploymentFact | undefined {
  const p = isObj(item) && isObj(item.properties) ? item.properties : undefined;
  if (!isObj(item) || p === undefined) return undefined;
  const native = strOf(item.id)?.split('/').pop(), at = toTime(p.start_time) ?? toTime(p.received_time) ?? toTime(p.end_time);
  if (native === undefined || !/^[A-Za-z0-9._-]{1,128}$/.test(native) || at === undefined) return undefined;
  const out: DeploymentFact = { native, at };
  const finished = toTime(p.end_time), tool = plain(p.deployer, 80), state = plain(p.provisioningState, 40);
  if (finished !== undefined && finished >= at) out.finished = finished;
  if (tool !== undefined) out.tool = tool;
  if (state !== undefined) out.state = state;
  if (typeof p.active === 'boolean') out.active = p.active;
  if (typeof p.status === 'number' && Number.isSafeInteger(p.status)) out.status = p.status;
  const name = named(p.author), mail = named(p.author_email);
  if (name !== undefined || mail !== undefined) out.author = { ...(name !== undefined ? { name } : {}), ...(mail !== undefined && mail.includes('@') ? { email: mail } : {}) };
  const raw = typeof p.message === 'string' ? p.message.trim() : '';
  let m: unknown;
  if (raw.startsWith('{')) { try { m = JSON.parse(raw); } catch { m = undefined; } }
  if (isObj(m)) {
    const sha = strOf(m.commitId)?.toLowerCase(), branch = plain(m.branch, 200), id = idText(m.buildId), org = adoOrg(m.collectionUrl);
    if (sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha)) out.commit = sha;
    if (branch !== undefined) out.branch = branch.replace(/^refs\/heads\//, '');
    if (id !== undefined && org !== undefined) {
      const project = plain(m.teamProjectName, 64), number = plain(m.buildNumber, 80), release = idText(m.releaseId);
      out.build = { system: 'azure-devops', org, ...(project !== undefined ? { project } : {}), id, ...(number !== undefined ? { number } : {}), ...(release !== undefined ? { release } : {}) };
    }
  } else { const text = messageText(raw); if (text !== undefined) out.message = text; }
  return out;
}

// ---------------------------------------------------------------- slot swaps (the activity log: Microsoft.Insights/eventtypes/management)
/** One finished slot swap as the row needs it. `source` and `target` are slot names, `production` for the app itself. `target` is absent when no event of the swap names it. */
export interface SwapFact {
  native: string; at: string; finished?: string;
  /** the ARM id of the app, lower-case */
  site: string;
  source: string; target?: string;
  /** who asked for the swap: a user name (an address) or, for a service principal or managed identity, its object id */
  caller?: { email: string } | { id: string };
}
const SWAP_OP = /^microsoft\.web\/sites(?:\/slots)?\/slotsswap\/action$/i;
const SWAP_SITE = /^(\/subscriptions\/[0-9a-f-]{36}\/resourcegroups\/[^/]{1,90}\/providers\/microsoft\.web\/sites\/[^/]{1,60})(?:\/slots\/([^/]{1,60}))?$/i;
const SLOT_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,58}$/;
const SWAP_STATE = /\(Source slot: '([^']{1,60})'[^()]{0,200}\)\s*\(TargetSlot: '([^']{1,60})'/i;
const SWAP_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const slotName = (v: string | undefined): string | undefined => (v === undefined || !SLOT_NAME.test(v) ? undefined : /^production$/i.test(v) ? 'production' : v);
const textOf = (v: unknown): string | undefined => (isObj(v) ? strOf(v.value) : undefined);
/**
 * The finished slot swaps in a list of activity log events (`GET .../providers/Microsoft.Insights/eventtypes/management/values`). The events of one swap share
 * a correlation id: the request (`Microsoft.Web/sites/slots/slotsswap/action`: Started, Accepted, Succeeded, with the caller), and what the service did
 * (`StartSlotWarmup`, `ApplySlotConfig`, `EndSlotWarmup`, `SlotsSwap`), whose message names both slots. A swap counts when one of its `slotsswap/action`
 * events succeeded. The service also logs each swap a second time under another correlation id (`SwapWebSite`, no caller): that copy is not a
 * `slotsswap/action` and is left out, so a swap is counted once. Only the fields named here are read.
 */
export function swapFacts(events: readonly unknown[]): SwapFact[] {
  const groups = new Map<string, Json[]>();
  for (const e of events) {
    const c = isObj(e) ? strOf(e.correlationId) : undefined;
    if (!isObj(e) || c === undefined || !/^[A-Za-z0-9-]{8,64}$/.test(c)) continue;
    const l = groups.get(c.toLowerCase()) ?? []; l.push(e); groups.set(c.toLowerCase(), l);
  }
  const out: SwapFact[] = [];
  for (const [native, es] of groups) {
    const asked = es.filter((e) => SWAP_OP.test(textOf(e.operationName) ?? ''));
    const done = asked.filter((e) => textOf(e.status) === 'Succeeded').map((e) => ({ at: toTime(e.eventTimestamp), id: SWAP_SITE.exec(strOf(e.resourceId) ?? '') })).filter((d) => d.at !== undefined && d.id !== null);
    if (done.length === 0) continue;
    const times = done.map((d) => d.at as string).sort(), at = times[0] as string, last = times.at(-1) as string, id = (done[0] as { id: RegExpExecArray }).id;
    let source = slotName(id[2] ?? 'production'), target: string | undefined;
    for (const e of es) {
      const m = SWAP_STATE.exec((isObj(e.properties) ? strOf(e.properties.Message) ?? strOf(e.properties.message) : undefined) ?? '');
      if (m === null) continue;
      const s = slotName(m[1]), t = slotName(m[2]);
      if (s !== undefined && t !== undefined) { source = s; target = t; break; }
    }
    if (source === undefined) continue;
    const callers = asked.map((e) => strOf(e.caller)).filter((c): c is string => c !== undefined && c.length <= 200);
    const user = callers.find((c) => EMAIL.test(c) && !/\s/.test(c)), app = callers.find((c) => SWAP_GUID.test(c));
    out.push({ native, at, ...(last > at ? { finished: last } : {}), site: (id[1] as string).toLowerCase(), source, ...(target !== undefined ? { target } : {}), ...(user !== undefined ? { caller: { email: user } } : app !== undefined ? { caller: { id: app.toLowerCase() } } : {}) });
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.native < b.native ? -1 : 1));
}
