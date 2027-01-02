// The Azure (ARM) source: one unit per subscription, read-only through an injected client (lib/fetch/az.ts azRunner, GET only, secret paths refused).
// It maps what ARM says about a subscription into drafts of the history kinds `account`, `resource`, `deployment` and `edge` (docs/sources/AZURE-SOURCE.md):
//   - the subscription as an account (an unreadable one is still an account row, readable false, with an `access` open item);
//   - every resource of the subscription with its type, kind, location, sku, tags, resource group, state and times, and an environment verdict;
//   - for App Service and Function apps: runtime, plan, state, hostnames, slots, function names, execution counts of the last 30 days and the
//     non-secret site configuration. App settings, connection strings, keys, Key Vault contents and Application Insights keys are NEVER requested:
//     the names of app settings cannot be listed with a GET (only the POST that returns values), so each app type gets one `limit` open item.
//   - for every app and deployment slot: its deployment history (when, by which tool, the author the service names, the build and commit a pipeline
//     task wrote into the record). A record that left the service's list stops being `active`. A history that cannot be read is an open item of that app, never a failed load; a record is never marked gone.
//   - for every app that has a deployment slot: the slot swaps the activity log holds (90 days at most), each as a deployment of the slot it swapped
//     into, with the caller. A log that cannot be read is an open item, never a failed load.
//   - edges: a child belongs to its parent (`in`: slot to app, database to server), an app is in its plan (`in`), and a repository is deployed as
//     an app (`deployed_as`) only when a deployment source URL (deterministic) or a repo tag (declared) says so.
// Nothing here touches storage or starts a process; rows go through the sink. A partial load never marks anything gone.
import crypto from 'node:crypto';
import { azPages, AzError } from '../../fetch/az.ts';
import type { AzClient } from '../../fetch/az.ts';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import { validateRow } from '../../history/validate.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { classifyEnv } from './env.ts';
import type { EnvRule, EnvVerdict } from './env.ts';
import { canonicalType, cleanTags, defaultRepoId, deploymentFact, executionSummary, isObj, laterOf, lowerType, parentArmId, parseArmId, repoFromUrl, runtimeOf, siteConfig, strOf, swapFacts, toTime } from './facts.ts';
import type { Json, RepoRef } from './facts.ts';


const ARM = 'https://management.azure.com';
const API = { subscription: '2022-12-01', resources: '2021-04-01', web: '2023-12-01', metrics: '2018-01-01', activity: '2015-04-01' } as const;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SITE = 'microsoft.web/sites', SLOT = 'microsoft.web/sites/slots';
const REPO_TAGS = ['repo', 'repository', 'git-repo', 'source-repo'];
/** Pages of deployment records read per app (the service answered at most 10 records and no next link for every app sampled). */
const DEPLOYMENT_PAGES = 20;
/** The activity log keeps 90 days and refuses a start older than that (400), so a first read starts one hour inside them. A later read starts one day before the last one: an event can reach the log late. */
const LOG_DAYS = 90, LOG_EDGE_MS = 3_600_000, LOG_OVERLAP_MS = 86_400_000;
/** Pages of activity log events read per app (the busiest app sampled needed 217 pages for 90 days; a page holds at most 200 events). */
const LOG_PAGES = 400;
const LOG_SELECT = 'eventTimestamp,operationName,caller,resourceId,status,correlationId,properties';
/** The tool name of a deployment row that is a slot swap. */
const SWAP_TOOL = 'SlotSwap';

export interface AzureSourceDeps {
  /** The subscriptions to load (GUIDs): the trusted `azure:SUBSCRIPTION` targets. */
  subscriptions: () => Promise<readonly string[]>;
  /** The read-only client for one subscription (`azRunner(proveTrusted('azure:<id>'), ...)` in production). */
  client: (subscriptionId: string) => AzClient;
  /** Organization rules for the environment of a resource (the world configuration); they decide before tags and names. */
  envRules?: readonly EnvRule[];
  /** Turns a repository named by a bare tag value (`acme-api`) into the id of a known repo, or null when it is unknown or ambiguous. */
  resolveRepo?: (hint: string) => string | null;
  /** Builds the repo id of a repository named by a URL. Default: `azure-devops/<org>/<project>/<repo>` and `github/<owner>/<repo>`, lower-case, spaces kept. */
  repoIdOf?: (ref: RepoRef) => string;
  /** How many apps are read at once (default 4). */
  concurrency?: number;
  /** Read the deployment history of every app and slot (one request each). Default true. */
  deployments?: boolean;
  /** Read the slot swaps of every app that has a slot from the activity log. Default true. */
  swaps?: boolean;
  /** The watermark a load answered under this key (`AzureRun.watermarks`), an ISO time; absent under the key of `azureSwapsMark`: the 90 days the log keeps are read. */
  swapsSince?: (key: string) => string | undefined;
}
/** What a load answers: `watermarks` holds, per app whose activity log was read to its end, what the next read has to cover, under the key of `azureSwapsMark`: the time of this
 *  read, or the time of the oldest swap that could not be placed (then the time of the read is under the same key with `-read`). */
export interface AzureRun extends SourceRun { watermarks: Record<string, string> }
/** The watermark key of the swaps of one app (`rowId` is the id of its `resource` row). */
export const azureSwapsMark = (rowId: string): string => `${rowId}:swaps`;
/** The subject of an open item about the slot swaps of an app or of a whole account: its own, because the register holds one item per class and subject. lib/history/query-deploy.ts reads it. */
const swapsSubject = (id: string): string => `${id}:swaps`;

const AZURE_SOURCE_ID = 'azure';
/** The id of the `resource` row of a resource named `name` in subscription `account` (when two resources of a subscription share a name, the later ones carry `@<type>`, see docs/sources/AZURE-SOURCE.md). */
export const azureResourceId = (account: string, name: string): string => `azure:${account.toLowerCase()}/${name}`;
export const azureAccountId = (account: string): string => `azure:${account.toLowerCase()}`;

type Cell = string | number | boolean | null | undefined | object;
/** A draft without undefined or empty values (a missing value is left out, never an empty string). */
function compact<T extends Record<string, Cell>>(o: T): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  for (const [k, v] of Object.entries(o)) { if (v === undefined || v === null || v === '') continue; out[k] = v; }
  return out;
}

interface Entry { arm: string; lower: string; name: string; type: string; ltype: string; group: string | undefined; raw: Json; rowId: string }
interface Detail { site?: Json; web?: Json; functions?: string[]; language?: string; functionsRefused?: true; sourceUrl?: string; metrics?: ReturnType<typeof executionSummary>; access: { readable: true } | { readable: false; reason: string }; errors: string[] }

const propsOf = (d: Detail | undefined): Json | undefined => (d?.site !== undefined && isObj(d.site.properties) ? d.site.properties : undefined);
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);
const code = (e: unknown): string => (e instanceof AzError ? e.code : 'other');

/** The skip token of an activity log answer, or undefined on the last page. Only the token is taken from the next link: the host, the path and the filter of the next request are always this module's own. */
function skipTokenOf(j: unknown): string | undefined {
  const link = isObj(j) ? strOf(j.nextLink) : undefined;
  if (link === undefined) return undefined;
  const m = /[?&]\$skiptoken=([^&#]+)/i.exec(link);
  let token: string | undefined;
  try { token = m === null ? undefined : decodeURIComponent(m[1] as string); } catch { token = undefined; }
  if (token === undefined || token.length > 2000 || /[\x00-\x1f]/.test(token)) throw new AzError('bad_page', 'the next link of the activity log carries no usable skip token');
  return token;
}
/** Every activity log event of one resource and of what is under it since `since`, newest first as the service answers. Throws when the list cannot be read to its end. */
async function readActivity(get: AzClient['get'], sub: string, arm: string, since: string): Promise<unknown[]> {
  const base = `${ARM}/subscriptions/${sub}/providers/Microsoft.Insights/eventtypes/management/values?api-version=${API.activity}&$filter=${encodeURIComponent(`eventTimestamp ge '${since}' and resourceUri eq '${arm}'`)}&$select=${LOG_SELECT}`;
  const events: unknown[] = [];
  let token: string | undefined;
  for (let n = 0; ; n++) {
    if (n >= LOG_PAGES) throw new AzError('bad_page', `more than ${LOG_PAGES} pages; stopping`);
    const j = (await get(token === undefined ? base : `${base}&$skipToken=${encodeURIComponent(token)}`)).json;
    if (!isObj(j) || !Array.isArray(j.value)) throw new AzError('bad_page', 'the answer of the activity log holds no list of events');
    events.push(...j.value);
    const next = skipTokenOf(j);
    if (next === undefined) return events;
    if (next === token) throw new AzError('bad_page', 'the skip token did not change');
    token = next;
  }
}

async function pool<T>(items: readonly T[], size: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async (): Promise<void> => { for (;;) { const at = i++; if (at >= items.length) return; await fn(items[at] as T); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

export function azureSource(deps: AzureSourceDeps): Source {
  const repoIdOf = deps.repoIdOf ?? defaultRepoId;
  return {
    id: AZURE_SOURCE_ID,
    kinds: ['account', 'resource', 'deployment', 'edge'],
    async plan(): Promise<SourceUnit[]> {
      const ids = [...new Set((await deps.subscriptions()).map((s) => String(s).toLowerCase()).filter((s) => GUID.test(s)))].sort();
      return ids.map((id) => ({ id, label: id }));
    },
    async load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
      const sub = unit.id.toLowerCase(), account = azureAccountId(sub), now = ctx.now(), at = now.toISOString();
      const run: AzureRun = { source: AZURE_SOURCE_ID, unit: sub, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [], watermarks: {} };
      const open = (o: OpenItemDraft): void => { run.openItems.push(o); };
      const add = (w: PutResult): void => { run.written.added += w.added; run.written.changed += w.changed; run.written.same += w.same; };
      const client = deps.client(sub);
      const get: AzClient['get'] = (u, o) => client.get(u, o);
      const checked = (kind: string, rows: HistoryRowDraft[]): HistoryRowDraft[] => rows.filter((r) => {
        const bad = validateRow(kind, r, { draft: true });
        if (bad !== null) run.errors.push(`dropped ${kind} ${r.id}: ${bad}`);
        return bad === null;
      });
      const put = async (kind: string, rows: HistoryRowDraft[], complete: boolean): Promise<void> => {
        const ok = checked(kind, rows).sort((a, b) => (a.id < b.id ? -1 : 1));
        if (ok.length > 0 || complete) add(await sink.put(kind, ok, { seen: at, source: AZURE_SOURCE_ID, unit: sub, complete }));
      };

      // ---- the subscription itself
      let displayName: string | undefined, state: string | undefined, tenant: string | undefined;
      try {
        const j = (await get(`${ARM}/subscriptions/${sub}?api-version=${API.subscription}`)).json;
        if (isObj(j)) { displayName = strOf(j.displayName); state = strOf(j.state); tenant = strOf(j.tenantId)?.toLowerCase(); }
      } catch { /* the details are optional: the account is still recorded under its id */ }
      const accountRow = (readable: boolean, reason?: string): HistoryRowDraft => ({
        v: HISTORY_VERSION, kind: 'account', id: account, src: compact({ system: 'azure', tenant, native_id: sub }) as HistoryRowDraft['src'],
        ...compact({ provider: 'azure', name: displayName ?? sub, account_kind: 'subscription', readable, reason, last_attempt: at }),
        ...(state === undefined ? {} : { x: { 'azure.state': state } }),
      });

      // ---- the resource list (the unit is complete only when every page was read)
      const items: unknown[] = [];
      let listError: unknown = null;
      try { for await (const p of azPages(get, `${ARM}/subscriptions/${sub}/resources?api-version=${API.resources}&$expand=createdTime,changedTime,provisioningState`, 'arm')) items.push(...p.items); } catch (e) { listError = e; }
      if (listError !== null) {
        const denied = listError instanceof AzError && (listError.status === 403 || listError.code === 'forbidden');
        const reason = denied ? 'AuthorizationFailed, needs Reader' : `the resource list could not be read (${code(listError)})`;
        await put('account', [accountRow(false, reason)], true);
        open(denied
          ? { class: 'access', subject: account, text: `subscription ${displayName ?? sub} is unreadable: AuthorizationFailed, needs Reader`, needs: `Reader on subscription ${sub} for the signed-in Azure CLI identity (Microsoft.Resources/subscriptions/resources/read)` }
          : { class: 'gap', subject: account, text: `subscription ${displayName ?? sub}: the resource list could not be read, nothing was changed (${code(listError)})`, needs: 'run the load again' });
        if (!denied) run.errors.push(`resource list: ${msg(listError)}`);
        run.unseen = (i) => i.subject !== account; // no app was looked at, so nothing about one is resolved
        return run; // nothing is marked gone: an unreadable or partial list says nothing about what exists
      }

      // ---- entries, ids
      const entries: Entry[] = [], seenArm = new Set<string>();
      for (const it of items) {
        const arm = isObj(it) ? strOf(it.id) : undefined, name = isObj(it) ? strOf(it.name) : undefined, type = isObj(it) ? strOf(it.type) : undefined;
        if (!isObj(it) || arm === undefined || name === undefined || type === undefined) { run.excluded.push('a listed resource without id, name or type'); continue; }
        if (seenArm.has(arm.toLowerCase())) { run.excluded.push(`duplicate id ${arm}`); continue; }
        seenArm.add(arm.toLowerCase());
        entries.push({ arm, lower: arm.toLowerCase(), name, type: canonicalType(type), ltype: lowerType(type), group: parseArmId(arm).group, raw: it, rowId: '' });
      }
      // two resources of one subscription may share a name (a site and its Application Insights component): the app keeps the plain id
      const byName = new Map<string, Entry[]>();
      for (const e of entries) { const k = e.name.toLowerCase(), l = byName.get(k) ?? []; l.push(e); byName.set(k, l); }
      for (const l of byName.values()) {
        l.sort((a, b) => (a.ltype === SITE ? 0 : 1) - (b.ltype === SITE ? 0 : 1) || (a.ltype < b.ltype ? -1 : a.ltype > b.ltype ? 1 : 0) || (a.lower < b.lower ? -1 : 1));
        l.forEach((e, i) => { e.rowId = azureResourceId(sub, i === 0 ? e.name : `${e.name}@${e.ltype}`); });
      }
      // a name and a type can repeat across resource groups (two plans or two alert rules with one name): tell them apart by group, then by a short hash of the full ARM id
      const rowIds = new Map<string, Entry[]>();
      for (const e of entries) { const l = rowIds.get(e.rowId) ?? []; l.push(e); rowIds.set(e.rowId, l); }
      for (const l of rowIds.values()) {
        if (l.length < 2) continue;
        for (const e of l) e.rowId = azureResourceId(sub, `${e.name}@${e.ltype}@${(e.group ?? 'none').toLowerCase()}`);
      }
      const byGroupId = new Map<string, Entry[]>();
      for (const e of entries) { const l = byGroupId.get(e.rowId) ?? []; l.push(e); byGroupId.set(e.rowId, l); }
      for (const l of byGroupId.values()) {
        if (l.length < 2) continue;
        for (const e of l) e.rowId = `${e.rowId}~${crypto.createHash('sha256').update(e.lower).digest('hex').slice(0, 8)}`;
      }
      const byArm = new Map(entries.map((e) => [e.lower, e] as const));

      // ---- apps: site, site configuration, functions, deployment source, 30-day executions
      const sites = entries.filter((e) => e.ltype === SITE && e.lower.startsWith(`/subscriptions/${sub}/`));
      const details = new Map<string, Detail>();
      const safe = async <T>(d: Detail, what: string, f: () => Promise<T>, quiet: readonly string[] = ['not_found'], alsoQuiet: (e: unknown) => boolean = () => false): Promise<T | undefined> => {
        try { return await f(); } catch (e) { if (!quiet.includes(code(e)) && !alsoQuiet(e)) d.errors.push(`${what}: ${msg(e)}`); return undefined; }
      };
      await pool(sites, deps.concurrency ?? 4, async (e) => {
        const d: Detail = { access: { readable: true }, errors: [] }, fn = /functionapp/i.test(strOf(e.raw.kind) ?? '');
        details.set(e.lower, d);
        try {
          const j = (await get(`${ARM}${e.arm}?api-version=${API.web}`)).json;
          if (isObj(j)) d.site = j;
        } catch (err) {
          if (code(err) !== 'not_found') d.access = { readable: false, reason: code(err) === 'forbidden' ? 'AuthorizationFailed, needs Reader' : `the app could not be read (${code(err)})` };
          d.errors.push(`${e.name}: ${msg(err)}`);
          return;
        }
        const web = await safe(d, `${e.name} config/web`, async () => (await get(`${ARM}${e.arm}/config/web?api-version=${API.web}`)).json);
        if (isObj(web)) d.web = isObj(web.properties) ? web.properties : web;
        if (fn) {
          const names: string[] = [], languages: string[] = [];
          // ARM asks the app for this list: a 400 or no answer at all means its host is down or misconfigured, a fact about that app, not a failed read of the subscription
          const ok = await safe(d, `${e.name} functions`, async () => {
            for await (const p of azPages(get, `${ARM}${e.arm}/functions?api-version=${API.web}`, 'arm')) for (const f of p.items) {
              const props = isObj(f) && isObj(f.properties) ? f.properties : (f as Json), n = (isObj(props) ? strOf(props.name) : undefined) ?? (isObj(f) ? strOf(f.name)?.split('/').pop() : undefined);
              if (n !== undefined) names.push(n);
              const l = isObj(props) ? strOf(props.language) : undefined; if (l !== undefined) languages.push(l);
            }
            return true;
          }, ['not_found', 'bad_request'], (err) => code(err) === 'network' && msg(err).endsWith(': timeout'));
          if (ok === undefined) d.functionsRefused = true;
          if (ok === true) { d.functions = [...new Set(names)].sort(); const lang = languages.find((l) => /^(dotnetassembly|dotnet-isolated)$/i.test(l)); if (lang !== undefined) d.language = lang; }
          const w = new Date(now.getTime() - 30 * 86_400_000).toISOString();
          const m = await safe(d, `${e.name} metrics`, async () => (await get(`${ARM}${e.arm}/providers/Microsoft.Insights/metrics?api-version=${API.metrics}&metricnames=FunctionExecutionCount&aggregation=Total&interval=P1D&timespan=${w}/${at}`)).json, ['not_found', 'forbidden', 'bad_request']);
          if (m !== undefined) d.metrics = executionSummary(m, now);
        }
        const sc = await safe(d, `${e.name} deployment source`, async () => (await get(`${ARM}${e.arm}/sourcecontrols/web?api-version=${API.web}`)).json, ['not_found', 'forbidden']);
        const url = isObj(sc) && isObj(sc.properties) ? strOf(sc.properties.repoUrl) : undefined;
        if (url !== undefined) d.sourceUrl = url;
      });
      for (const d of details.values()) run.errors.push(...d.errors);

      // ---- deployment history of every app and slot: at most DEPLOYMENT_PAGES pages each; what cannot be read is an open item of that app
      const depRows: HistoryRowDraft[] = [], listed = new Map<string, Set<string>>(); // listed: per app whose list was read and understood, the ids of its rows
      const apps = deps.deployments === false ? [] : entries.filter((e) => (e.ltype === SITE || e.ltype === SLOT) && e.lower.startsWith(`/subscriptions/${sub}/`) && details.get(e.lower)?.access.readable !== false);
      await pool(apps, deps.concurrency ?? 4, async (e) => {
        const found = new Map<string, HistoryRowDraft>(); // by id: a page that moves while it is read can repeat a record, and a batch holds an id once
        let seen = 0;
        try {
          for await (const p of azPages(get, `${ARM}${e.arm}/deployments?api-version=${API.web}`, 'arm', { maxPages: DEPLOYMENT_PAGES })) for (const it of p.items) {
            seen++;
            const f = deploymentFact(it), id = f === undefined ? '' : `${e.rowId}@${f.native}`;
            if (f === undefined || found.has(id)) continue;
            const author = f.author === undefined ? undefined : ctx.person({ system: 'git', ...f.author });
            found.set(id, compact({
              v: HISTORY_VERSION, kind: 'deployment', id, src: compact({ system: 'azure', tenant, native_id: `${e.arm}/deployments/${f.native}` }),
              resource: e.rowId, at: f.at, finished: f.finished, tool: f.tool, author, state: f.state, active: f.active, commit: f.commit, branch: f.branch, build: f.build, message: f.message,
              x: f.status === undefined ? undefined : { 'azure.status': f.status },
            }) as unknown as HistoryRowDraft);
          }
          if (seen > 0 && found.size === 0) { run.complete = false; open({ class: 'gap', subject: e.rowId, text: `deployment history of ${e.name} could not be used: none of its ${seen} records has a usable id and time` }); return; }
          const live = [...found.values()].filter((r) => r.active === true).sort((a, b) => (String(a.at) > String(b.at) ? -1 : 1));
          for (const r of live.slice(1)) r.active = false; // one deployment of an app is live: the newest that says so
          listed.set(e.rowId, new Set(found.keys()));
          depRows.push(...found.values());
        } catch (err) {
          if (code(err) === 'not_found') return; // the app vanished after it was listed: it is left as listed
          run.complete = false; // the authors of its records may not have been seen: the identity pass must not take them for gone
          const denied = code(err) === 'forbidden';
          open(denied
            ? { class: 'access', subject: e.rowId, text: `deployment history of ${e.name} is not readable: AuthorizationFailed, needs Reader`, needs: `Reader on subscription ${sub} for the signed-in Azure CLI identity (Microsoft.Web/sites/deployments/read)` }
            : { class: 'gap', subject: e.rowId, text: `deployment history of ${e.name} could not be read (${code(err)})`, needs: 'run the load again' });
        }
      });

      // ---- slot swaps: a swap puts new code into its target and leaves no deployment record, so it is read from the activity log, per app that has a slot
      // (the log cannot be filtered by operation, and a whole subscription holds tens of thousands of other events). One app at a time: the log allows 50 requests in 30 seconds.
      const withSlot = new Set(entries.filter((e) => e.ltype === SLOT).map((e) => parentArmId(e.arm)?.toLowerCase()));
      const swapApps = deps.swaps === false ? [] : sites.filter((e) => withSlot.has(e.lower) && !/['\s]/.test(e.arm));
      // an app whose log was not read: what was open about its swaps stays open. A `gap` item says only that the log could not be read, and this load says that itself
      const notRead = new Set(swapApps.map((e) => swapsSubject(e.rowId)));
      run.unseen = (i) => i.class !== 'gap' && notRead.has(i.subject);
      const floor = new Date(now.getTime() - LOG_DAYS * 86_400_000 + LOG_EDGE_MS).toISOString();
      for (const e of swapApps) {
        const key = azureSwapsMark(e.rowId), mark = toTime(deps.swapsSince?.(key)), back = mark === undefined ? undefined : new Date(Date.parse(mark) - LOG_OVERLAP_MS).toISOString();
        const since = back !== undefined && back > floor ? back : floor;
        const readKey = `${key}-read`, lastRead = laterOf(mark, toTime(deps.swapsSince?.(readKey)));
        let events: unknown[];
        try { events = await readActivity(get, sub, e.arm, since); } catch (err) {
          run.complete = false; // the callers of its swaps may not have been seen: the identity pass must not take them for gone
          if (code(err) === 'forbidden') { // the permission is one of the subscription: no other app is asked
            open({ class: 'access', subject: swapsSubject(account), text: `slot swaps of subscription ${displayName ?? sub} are not readable: AuthorizationFailed on the activity log, needs Reader`, needs: `Reader on subscription ${sub} for the signed-in Azure CLI identity (Microsoft.Insights/eventtypes/values/read)` });
            break;
          }
          open({ class: 'gap', subject: swapsSubject(e.rowId), text: `slot swaps of ${e.name} could not be read (${code(err)})`, needs: 'run the load again' });
          continue;
        }
        notRead.delete(swapsSubject(e.rowId));
        if (since !== floor) run.complete = false; // the callers of the swaps before it were not seen: without the identity cache the identity pass must not take them for gone
        if (mark !== undefined && lastRead !== undefined && lastRead < floor) open({ class: 'limit', subject: swapsSubject(e.rowId), text: `slot swaps of ${e.name} between ${lastRead.slice(0, 10)} and ${floor.slice(0, 10)} were not read: the last read is older than the ${LOG_DAYS} days the activity log keeps`, needs: 'nothing: the log no longer holds them; a load at least every 90 days misses none' });
        let unplaced = 0, held = at; // held: the oldest swap that could not be placed, so the next read covers it again (until it is older than the log)
        for (const f of swapFacts(events)) {
          if (f.site !== e.lower) continue;
          const to = f.target === undefined ? undefined : f.target === 'production' ? e : byArm.get(`${e.lower}/slots/${f.target.toLowerCase()}`);
          if (to === undefined) { if (Date.parse(f.at) - Date.parse(since) > LOG_EDGE_MS) { unplaced++; if (f.at < held) held = f.at; } continue; } // a swap cut by the start of the window was whole in the read before this one
          const author = f.caller !== undefined && 'email' in f.caller ? ctx.person({ system: 'directory', email: f.caller.email }) : undefined;
          depRows.push(compact({
            v: HISTORY_VERSION, kind: 'deployment', id: `${to.rowId}@swap-${f.native}`, src: compact({ system: 'azure', tenant, native_id: f.native }),
            resource: to.rowId, at: f.at, finished: f.finished, tool: SWAP_TOOL, author, state: 'Succeeded', message: `swapped in from slot ${f.source}`,
            x: compact({ 'azure.swap_source': f.source, 'azure.caller_id': f.caller !== undefined && 'id' in f.caller ? f.caller.id : undefined }),
          }) as unknown as HistoryRowDraft);
        }
        if (unplaced > 0) open({ class: 'unverified', subject: swapsSubject(e.rowId), text: `${unplaced} slot swap${unplaced === 1 ? '' : 's'} of ${e.name} name${unplaced === 1 ? 's' : ''} no target slot that the resource list holds; ${unplaced === 1 ? 'it is' : 'they are'} not recorded` });
        run.watermarks[key] = held;
        if (held !== at) run.watermarks[readKey] = at;
      }

      // ---- environments (a slot takes its app's verdict)
      const verdictOf = (e: Entry): EnvVerdict => classifyEnv({ name: e.name, group: e.group, subscriptionName: displayName, tags: cleanTags(e.raw.tags) }, deps.envRules);
      const verdicts = new Map(entries.map((e) => [e.lower, verdictOf(e)] as const));
      for (const e of entries) {
        if (e.ltype !== SLOT) continue;
        const p = byArm.get((parentArmId(e.arm) ?? '').toLowerCase()), pv = p === undefined ? undefined : verdicts.get(p.lower);
        if (pv !== undefined && pv.env !== 'unknown' && pv.rule !== undefined) verdicts.set(e.lower, { ...pv, rule: pv.rule.replace(/^(deterministic|inferred):/, '$1:parent:') });
      }
      const slotsOf = new Map<string, string[]>();
      for (const e of entries) if (e.ltype === SLOT) { const p = parentArmId(e.arm)?.toLowerCase(); if (p !== undefined) slotsOf.set(p, [...(slotsOf.get(p) ?? []), e.name.split('/').pop() as string]); }

      // ---- resource rows
      const rows: HistoryRowDraft[] = [];
      for (const e of entries) {
        const d = details.get(e.lower), props = propsOf(d), v = verdicts.get(e.lower) as EnvVerdict;
        const fn = /functionapp/i.test(strOf(e.raw.kind) ?? '');
        const rt = d === undefined ? {} : runtimeOf(d.web, { functionApp: fn, ...(d.language === undefined ? {} : { functionLanguage: d.language }) });
        const sku = isObj(e.raw.sku) ? strOf(e.raw.sku.name) : undefined, tier = isObj(e.raw.sku) ? strOf(e.raw.sku.tier) : undefined;
        const farm = props === undefined ? undefined : strOf(props.serverFarmId);
        const cfg = d === undefined ? undefined : siteConfig(d.web, props?.httpsOnly);
        const identity = isObj(e.raw.identity) ? strOf(e.raw.identity.type) : undefined, principal = isObj(e.raw.identity) ? strOf(e.raw.identity.principalId) : undefined;
        const created = toTime(e.raw.createdTime), hosts = props !== undefined && Array.isArray(props.hostNames) ? [...new Set(props.hostNames.filter((h): h is string => typeof h === 'string' && h !== ''))].sort() : [];
        const slots = (slotsOf.get(e.lower) ?? []).sort();
        const x: Record<string, Cell> = compact({ 'azure.created': created, 'azure.env_detail': v.detail, 'azure.principal_id': principal, 'azure.sku_tier': tier, 'azure.runtime_model_source': rt.modelSource, 'azure.provisioning_state': strOf(e.raw.provisioningState) });
        const row = compact({
          v: HISTORY_VERSION, kind: 'resource', id: e.rowId,
          src: compact({ system: 'azure', tenant, native_id: e.arm }),
          provider: 'azure', account: sub, group: e.group, type: e.type, name: e.name, resource_kind: strOf(e.raw.kind), location: strOf(e.raw.location), sku,
          state: (props === undefined ? undefined : strOf(props.state)) ?? strOf(e.raw.provisioningState),
          env: v.env, env_rule: v.rule, tags: cleanTags(e.raw.tags),
          last_modified: laterOf(toTime(e.raw.changedTime) ?? created, props === undefined ? undefined : toTime(props.lastModifiedTimeUtc)),
          runtime: rt.runtime, hostnames: hosts.length === 0 ? undefined : hosts,
          metrics: d?.metrics === undefined ? undefined : { source: 'azure-monitor', ...d.metrics },
          functions: d?.functions, identity, access: d?.access ?? { readable: true }, config: cfg,
          service_plan: farm === undefined ? undefined : parseArmId(farm).names.at(-1), deploy_slots: slots.length === 0 ? undefined : slots,
          x: Object.keys(x).length === 0 ? undefined : x,
        }) as unknown as HistoryRowDraft;
        rows.push(row);
        if (d !== undefined && !d.access.readable) open({ class: 'access', subject: e.rowId, text: `app ${e.name} could not be read: ${d.access.reason}`, needs: `Reader on subscription ${sub}` });
        if (d?.functionsRefused) open({ class: 'unverified', subject: e.rowId, text: `the function list of ${e.name} could not be read, so its functions are not recorded` });
        else if (fn && rt.runtime?.stack === 'dotnet' && rt.runtime.model === undefined && d?.access.readable) open({ class: 'unverified', subject: e.rowId, text: `worker model (in-process or isolated) of ${e.name} is not determinable: only the app setting FUNCTIONS_WORKER_RUNTIME says, and app settings are not read` });
      }

      // ---- limits stated once per app type
      const fnApps = sites.filter((e) => /functionapp/i.test(strOf(e.raw.kind) ?? '')), webApps = sites.filter((e) => !/functionapp/i.test(strOf(e.raw.kind) ?? ''));
      for (const [label, list] of [['function app', fnApps], ['web app', webApps]] as const) {
        if (list.length > 0) open({ class: 'limit', subject: account, text: `app setting names not collectable by read-only GET (${label}s in ${displayName ?? sub}: ${list.length}); the only call that lists them is a POST that returns the values with the names, so neither names nor values are read` });
      }
      if (fnApps.length > 0) open({ class: 'limit', subject: account, text: `function execution counts cover the last 30 days only: Azure Monitor keeps about 31 days of this metric, so 90-day counts are not collectable (${displayName ?? sub})`, needs: 'Log Analytics or Application Insights query access for longer history' });

      // ---- edges
      const edges = new Map<string, HistoryRowDraft>();
      const edge = (type: 'in' | 'deployed_as', from: string, to: string, evidence: Array<{ kind: string; ref?: string }>, confidence: 'declared' | 'deterministic'): void => {
        const id = `${type}|${from}|${to}`, old = edges.get(id);
        const ev = [...((old?.evidence as typeof evidence | undefined) ?? []), ...evidence];
        const conf = old?.confidence === 'deterministic' || confidence === 'deterministic' ? 'deterministic' : 'declared';
        edges.set(id, { v: HISTORY_VERSION, kind: 'edge', id, src: { system: 'azure', native_id: id.slice(0, 200), ...(tenant === undefined ? {} : { tenant }) }, type, from, to, evidence: ev, confidence: conf,
          confidence_history: [{ at, to: conf, reason: 'first observed from the Azure resource list', by: 'azure' }] });
      };
      const idOfArm = (arm: string): string => { const known = byArm.get(arm.toLowerCase()); if (known !== undefined) return known.rowId; const p = parseArmId(arm); return azureResourceId(p.subscription ?? sub, p.names.join('/')); };
      for (const e of entries) {
        const parent = parentArmId(e.arm);
        if (parent !== null) edge('in', e.rowId, idOfArm(parent), [{ kind: 'arm_id', ref: e.arm }], 'deterministic');
        const farm = strOf(propsOf(details.get(e.lower))?.serverFarmId);
        if (farm !== undefined && parseArmId(farm).names.length > 0) edge('in', e.rowId, idOfArm(farm), [{ kind: 'serverFarmId', ref: farm }], 'deterministic');
      }
      const toRepo = (ref: RepoRef): string => repoIdOf(ref);
      for (const e of sites) {
        const d = details.get(e.lower);
        if (d?.sourceUrl !== undefined) {
          const r = repoFromUrl(d.sourceUrl);
          if (r !== null) edge('deployed_as', toRepo(r), e.rowId, [{ kind: 'sourcecontrol', ref: r.url }], 'deterministic');
          else open({ class: 'unverified', subject: e.rowId, text: `deployment source of ${e.name} names a repository host plangraph does not map; no repo link was recorded` });
        }
        const tags = cleanTags(e.raw.tags) ?? {}, tk = Object.keys(tags).find((k) => REPO_TAGS.includes(k.toLowerCase()));
        if (tk === undefined) continue;
        const val = (tags[tk] as string).trim(), r = repoFromUrl(val);
        const id = r !== null ? toRepo(r) : deps.resolveRepo?.(val) ?? null;
        if (id !== null) edge('deployed_as', id, e.rowId, [{ kind: 'tag', ref: r !== null ? `${tk}=${r.url}` : /^[\w./ -]{1,100}$/.test(val) ? `${tk}=${val}` : tk }], 'declared');
        else open({ class: 'unverified', subject: e.rowId, text: `tag ${tk} of ${e.name} names a repository that is not known; no repo link was recorded`, needs: 'the repository in the graph, or the tag as a repository URL' });
      }

      // ---- write: account, resources, edges
      run.fetched = rows.length;
      run.expected = items.length - run.excluded.length;
      await put('account', [accountRow(true)], true);
      await put('resource', rows, true);
      // a stored record that is no longer listed cannot be the live one: its flag is cleared once, the rest of the row stays
      for (const [app, ids] of [...listed].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const left = (await sink.existingIds('deployment', `${app}@`)).filter((i) => !ids.has(i));
        for (const r of left.length === 0 ? [] : (await sink.stored('deployment', left)).values()) if (r.resource === app && r.active === true) depRows.push({ ...r, active: false });
      }
      await put('deployment', depRows, false); // a record the service no longer lists (it keeps a short list per app, and the activity log 90 days) is still a fact: never marked gone
      await put('edge', [...edges.values()], false);

      // ---- reconcile: what the complete list no longer returns goes gone, with the edges that pointed at it
      const now1 = new Set(rows.map((r) => r.id)), goneRes = (await sink.existingIds('resource', `azure:${sub}/`)).filter((i) => !now1.has(i));
      if (goneRes.length > 0) await sink.markGone('resource', goneRes, at);
      const inEdges = (await sink.existingIds('edge', `in|azure:${sub}/`)).filter((i) => !edges.has(i));
      const goneSet = new Set(goneRes);
      const deployed = goneSet.size === 0 ? [] : (await sink.existingIds('edge', 'deployed_as|')).filter((i) => goneSet.has(i.slice(i.lastIndexOf('|') + 1)));
      // an edge written before with dashes for the spaces of a repository id goes once the edge it stood for is written under the id git and ado use
      const dashed = new Set([...edges.values()].filter((e) => e.type === 'deployed_as').map((e) => `deployed_as|${String(e.from).replace(/\s+/g, '-')}|${String(e.to)}`).filter((i) => !edges.has(i)));
      const renamed = dashed.size === 0 ? [] : (await sink.existingIds('edge', 'deployed_as|', { system: 'azure' })).filter((i) => dashed.has(i));
      const goneEdges = [...new Set([...inEdges, ...deployed, ...renamed])];
      if (goneEdges.length > 0) await sink.markGone('edge', goneEdges, at);
      return run;
    },
  };
}
