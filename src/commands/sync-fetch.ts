// plangraph ingest fetch [--sys jira|github|confluence] [--full] [--strict]: read-only requests (GET only, serial, at most 100 items per page) to the
// trackers named in committed config, with the user's own credentials, into the git-ignored cache/<sys>.jsonl (mode 0600) and cache/<sys>.cursor.
// A target named by committed config runs only after `plangraph setup trust` recorded it locally; an untrusted one is refused with the exact trust
// line (and why a trust source was ignored, once); a Jira site that is not decided (an alias missing or not approved) or not a plain host is
// never offered to `setup trust`: the alias problem and the connect or approve command are printed instead (accessHint). Network errors, rate limits and bad answers change no file and exit 0 (--strict: exit 1). Caps (fetch.max_items, fetch.max_bytes) are
// reported, never silent. Tracker text is never printed here: only counts, codes and capped, scrubbed notes. `sync` stays the compare-only report.
//
// Config read: fetch.github ["owner/repo"], fetch.confluence { space: "<numeric id>", labels: [..] }, fetch.jira { changelog: true, sprint_field: "customfield_10020" (optional: the Sprint custom field is otherwise looked up by its schema) },
// jira.tenant (the alias the observations are filed under; its host and query come from the user's registry, resolveTenant), jira.jql (a
// committed fallback when the alias sets none), fetch.max_items, fetch.max_bytes.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped, parseJsonl } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { isoDay } from '../../lib/clock.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { canonFile } from '../../lib/store.ts';
import { openStore } from '../../lib/planstore.ts';
import { readCursor, writeCursor, scrub } from '../../lib/fetch/cursor.ts';
import { originRepo } from '../../lib/fetch/origin.ts';
import { canonicalTarget, isTrusted, proveTrusted, trustLine, trustProblems, REPO_RE } from '../../lib/fetch/trust.ts';
import type { SiteProof } from '../../lib/fetch/trust.ts';
import { fetchDecision, isAliasName, loadRegistry, repoKey, resolveTenant } from '../jira-tenant.ts';
import { fetchGithub, DEFAULT_MAX_BYTES, DEFAULT_MAX_ITEMS } from '../../lib/fetch/gh.ts';
import { fetchJira } from '../../lib/fetch/jira.ts';
import { fetchConfluence } from '../../lib/fetch/confluence.ts';
import { sysOk } from '../../lib/graph/files.ts';
import { defaultFetchDeps } from '../fetch-runners.ts';
import { runRefresh } from './refresh.ts';
import { planTierStatuses, trackerStatuses } from './done-source.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { readScope, snapshotRow, upsertScope, writeScope } from '../../lib/scope.ts';
import { effectiveStatus } from '../../lib/done.ts';
import { dataError, needBrain, precheckTargets, refuseWrite, usage } from './shared.ts';
import type { FetchDeps } from '../fetch-runners.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Observation } from '../../lib/graph/provider.ts';

type Opts = { sys?: string; full?: boolean; strict?: boolean };
type Obj = Record<string, unknown>;
const SYSTEMS = ['github', 'jira', 'confluence'] as const;
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const MAX_CHANGELOG_KEYS = 200;
const isObj = (x: unknown): x is Obj => x !== null && typeof x === 'object' && !Array.isArray(x);
const posInt = (v: unknown, d: number): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : d);
const note = (s: unknown): string => oneLine(scrub(String(s)), 200);
const rowKey = (r: Record<string, unknown>): string => `${String(r.sys)}\0${String(r.xid)}`;

/** Merge observations into cache/<file>.jsonl (upsert on sys and xid), the same cache `import` writes: git-ignored, 0600, canonical order. */
/** The observations a cache file holds (its non-empty lines), or null when it is absent or unreadable. */
function cacheRows(ctx: Ctx, file: string): number | null {
  try { return readCapped(path.join(ctx.dir, 'cache', `${file}.jsonl`), 64 * 1024 * 1024, { follow: false }).split('\n').filter((l) => l.trim() !== '').length; } catch { return null; }
}

/** `replaces`: a sys label whose rows this merge makes complete (a whole read of its query, never a capped or incremental one): its cached rows that `fresh` does not hold are dropped, and the count returned. */
async function mergeCache(ctx: Ctx, file: string, fresh: readonly Observation[], day: string, replaces?: string): Promise<number> {
  const { OBS_COLUMNS, obsProblem, MAX_OBSERVATIONS } = await import('../../lib/graph/provider.ts');
  const cache = path.join(ctx.dir, 'cache'), f = path.join(cache, `${file}.jsonl`);
  const old = new Map<string, Obj>();
  try {
    const text = fs.existsSync(f) ? readCapped(f, 64 * 1024 * 1024, { follow: false }) : '';
    for (const r of parseJsonl(text, `cache/${file}.jsonl`, { validate: obsProblem })) old.set(rowKey(r), r);
  } catch (e) { throw dataError(`cache/${file}.jsonl: ${note((e as Error)?.message)}`, 'delete the cache file and fetch again'); }
  const merged = new Map(old);
  let left = 0;
  if (replaces !== undefined) { const kept = new Set(fresh.map((o) => rowKey(o as unknown as Obj))); for (const [k, r] of old) if (r.sys === replaces && !kept.has(k)) { merged.delete(k); left++; } }
  for (const o of fresh) merged.set(rowKey(o as unknown as Obj), { ...o, seen: day } as unknown as Obj);
  if (merged.size > MAX_OBSERVATIONS) throw dataError(`the cache would hold more than ${MAX_OBSERVATIONS} observations`, 'delete the cache file and fetch again');
  const body = canonFile([...merged.values()], { order: [...OBS_COLUMNS], id: rowKey });
  // no ignoreCache here: a hook reaches this code and never writes a tracked file; `init` and `import` write the cache/ ignore line
  precheckTargets(ctx, [f]);
  try { const st = fs.lstatSync(cache); if (!st.isDirectory()) throw new Error('not a directory'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw dataError('the cache path is not a directory'); fs.mkdirSync(cache, { mode: 0o700 }); }
  try { writeAtomicSafe(f, body, { root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }
  return left;
}

async function normalize(sys: string, input: unknown, tenant: string, day: string): Promise<Observation[]> {
  const { providerOf } = await import('../../lib/graph/provider.ts');
  const p = providerOf(sys);
  if (!p) throw new Error(`no provider ${sys}`);
  return p.normalize(input, { tenant, now: day, prev: new Map() }).observations as Observation[];
}

/** How many fetched Jira issues the plan already holds: a ticket or ref keyed by the issue key (the known keys of `ingest links`), or a ticket
 * whose `jira` (or `jira:<alias>`) xref names it. Fetched issues stay observations (lib/graph/provider.ts): this only counts, it never writes. */
export type PlanMatch = { fetched: number; matched: number; unmatched: number };
function planMatch(ctx: Ctx, keys: readonly string[], alias: string): PlanMatch {
  const st = openStore(ctx), known = new Set([...st.readKind('ticket', { defaults: false }), ...st.readKind('ref', { defaults: false })].map((t) => String(t.key)));
  for (const x of st.readKind('xref', { defaults: false })) if (x.type === 'ticket' && (x.sys === 'jira' || x.sys === `jira:${alias}`) && typeof x.xid === 'string') known.add(x.xid);
  const matched = keys.filter((k) => known.has(k)).length;
  return { fetched: keys.length, matched, unmatched: keys.length - matched };
}

/**
 * The exact command that grants the tracker access fetch is missing, or null when there is none to name (shared with `setup takeover`):
 * `plangraph setup trust <target>` for a github target or a Jira site that is known (resolved alias, or in the user registry) but not trusted,
 * `plangraph setup doctor --fix --alias NAME` for an alias the user defined but did not approve for this repository, else `plangraph setup
 * connect jira --host <your-jira-host> --jql "<query>" --alias NAME` for a Jira host that nothing connects yet. The host comes from the user
 * registry or a resolved alias, in the canonical form, never from the committed config; the query is a placeholder (never repository text).
 * One line, no credential, no token.
 */
export function accessHint(ctx: Ctx): string | null {
  const cfg = ctx.config() as { fetch?: { github?: unknown }; jira?: { tenant?: unknown; jql?: unknown } };
  for (const repo of Array.isArray(cfg.fetch?.github) ? cfg.fetch.github : []) {
    const t = typeof repo === 'string' && REPO_RE.test(repo) && !repo.includes('..') ? canonicalTarget(`github:${repo}`) : null; // a repo that fails its shape is never printed
    if (t !== null && !isTrusted(t, ctx.env)) return trustLine(t);
  }
  const j = cfg.jira;
  if (!j || typeof j !== 'object' || !(typeof j.jql === 'string' && j.jql.trim() !== '') && typeof j.tenant !== 'string') return null;
  let registered: string[] = [];
  try {
    const res = resolveTenant(j as never, ctx.root, ctx.env);
    registered = Object.keys(res.registry.reg);
    if (res.alias !== null && res.tenant !== '') { const t = canonicalTarget(`jira:${res.tenant}`); return t !== null && !isTrusted(t, ctx.env) ? trustLine(t) : null; }
    const named = isAliasName(j.tenant) ? j.tenant : null, key = named === null ? null : repoKey(ctx.root);
    if (named !== null && key !== null && Object.hasOwn(res.registry.aliases, named) && !res.registry.aliases[named]?.repos?.includes(key)) return `plangraph setup doctor --fix --alias ${named}`; // defined, not approved here
  } catch { registered = Object.keys(loadRegistry(ctx.env).reg); }
  // The host of a command comes only from the user's registry (or a resolved alias above), never from the committed config.
  const target = registered.length === 1 ? canonicalTarget(`jira:${registered[0]}`) : null;
  if (target !== null) {
    if (isTrusted(target, ctx.env)) return null; // registered and trusted: the failure has another cause
    return trustLine(target);
  }
  const alias = isAliasName(j.tenant) ? j.tenant : '<name>';
  return `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias ${alias}`;
}

async function fetchTargets(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const { sys, full, strict } = args.values;
  if (sys !== undefined && !(SYSTEMS as readonly string[]).includes(sys)) throw usage('--sys: one of jira, github, confluence');
  needBrain(ctx);
  const cfg = ctx.config() as { fetch?: unknown; jira?: unknown };
  const fetchCfg: Obj = isObj(cfg.fetch) ? cfg.fetch : {}, jiraCfg: Obj = isObj(cfg.jira) ? cfg.jira : {};
  const maxItems = posInt(fetchCfg.max_items, DEFAULT_MAX_ITEMS), maxBytes = posInt(fetchCfg.max_bytes, DEFAULT_MAX_BYTES);
  const deps: FetchDeps = (ctx as Ctx & { fetchDeps?: FetchDeps }).fetchDeps ?? defaultFetchDeps(ctx); // fetchDeps: a test seam, never set by the shell
  const day = isoDay(ctx.now()), at = ctx.now().toISOString();
  const alias = typeof jiraCfg.tenant === 'string' && sysOk(`jira:${jiraCfg.tenant}`) ? jiraCfg.tenant : '';
  let failed = 0, capped = false, did = 0, jiraMatch: PlanMatch | undefined;
  const tracked = (f: string): boolean => { try { ctx.git('--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path.relative(ctx.root, f).split(path.sep).join('/')); return true; } catch { return false; } }; // a committed cursor is repository-controlled
  const say = (l: string): void => ctx.io.out(l);
  const fail = (l: string): void => { failed++; say(l); };

  let explained = false; // why a trust source was ignored: said once, with the first refusal
  // The proof of trust for `target`, or null after saying how to trust it. A runner is handed the proof: without one it reads no credential
  // (src/jira-tenant.ts tenantCredentials) and starts no `gh` (src/fetch-runners.ts ghRunner).
  const gate = (target: string): SiteProof | null => {
    const proof = proveTrusted(target, ctx.env);
    if (proof !== null) return proof;
    failed++;
    say(`refused ${oneLine(target, 120)}: not trusted yet; to allow it run:`);
    say(trustLine(oneLine(target, 200)));
    if (!explained) { explained = true; for (const p of trustProblems(ctx.env)) say(`warning: trust source ignored: ${oneLine(p, 600)}`); }
    return null;
  };
  // A Jira site that is not decided (an alias that is missing or not approved gives no tenant) or not canonical is never offered to `setup trust`:
  // the reason and the command that connects it instead (accessHint). A committed cloud_id of another shape is never printed either.
  // The committed alias that does not resolve on this machine (missing from the registry, not approved here): its one-line reason, else null.
  const aliasProblem = (): string | null => { try { return resolveTenant(ctx.config().jira as never, ctx.root, ctx.env).aliasProblem; } catch { return null; } };
  const undecided = (tenant: string, said?: { problem: string; fix: string }): void => {
    let why = 'no Jira site is decided for this repository';
    if (said) why = said.problem;
    else try { why = resolveTenant(ctx.config().jira as never, ctx.root, ctx.env).aliasProblem ?? why; } catch (e) { why = String((e as Error)?.message ?? why); }
    // the reason in full (the alias problem names the commands that approve it): a longer cap than a note, never cut mid-command
    fail(`jira: not connected for this repository: ${oneLine(scrub(why), 600).replace(/^jira: /, '')}${tenant === '' ? '' : ' (the site it names is not a plain host)'}; to connect it run:`);
    let h: string | null = said ? said.fix : null;
    if (!said) try { h = accessHint(ctx); } catch { /* no hint */ }
    const named = isAliasName(alias) ? alias : '<name>'; // a validated alias name is the only repository text printed
    say(h !== null && !h.startsWith('plangraph setup trust') ? h : `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias ${named}`);
  };
  // `since`: the watermark the fetch started from, with the cache file it merges into. A fetch that read nothing from an incremental
  // cursor says so ("0 new since W; cache holds N") instead of "0 item(s)", which reads like an empty result.
  const report = (target: string, status: string, n: number, notes: readonly string[], since?: { watermark: string; file: string }): void => {
    const held = n === 0 && since?.watermark ? cacheRows(ctx, since.file) : null;
    say(held === null ? `${oneLine(target, 120)}: ${n} item(s) (${status})` : `${oneLine(target, 120)}: 0 new since ${oneLine(since?.watermark, 40)}; cache holds ${held} (${status})`);
    for (const t of notes.slice(0, 10)) say(note(t));
    if (notes.some((t) => /fetch\.max_(items|bytes) \d+ reached/.test(t))) capped = true;
  };
  const tenantOf = (what: string): string | null => {
    try { return deps.atlassian.tenant(); } catch (e) { fail(`${what}: ${note((e as Error)?.message)}`); return null; }
  };

  if (sys === undefined || sys === 'github') {
    for (const repo of Array.isArray(fetchCfg.github) ? fetchCfg.github : []) {
      if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.includes('..')) { fail('invalid github target in config fetch.github (skipped)'); continue; }
      did++;
      const target = `github:${repo}`, proof = gate(target);
      if (proof === null) continue;
      const cur = full ? null : readCursor(ctx.dir, target, tracked);
      const res = await fetchGithub(deps.github(proof), { repo, ...(cur?.watermark ? { since: cur.watermark } : {}), ...(cur?.etag ? { etag: cur.etag } : {}), ...(cur?.page ? { page: cur.page } : {}), ...(full ? { full: true } : {}), maxItems, maxBytes });
      if (res.status === 'soft') { fail(`${target}: ${res.notes.map(note).join('; ')}`); continue; }
      if (res.status === 'not-modified') { report(target, 'not modified', 0, res.notes); continue; }
      if (res.status === 'retry-after') failed++;
      const obs = await normalize('github', { repo, prs: res.rows }, alias, day);
      if (obs.length) await mergeCache(ctx, 'github', obs, day);
      writeCursor(ctx.dir, { sys: target, watermark: res.next.watermark, etag: res.next.etag, page: res.next.page, at }, tracked);
      report(target, res.status, obs.length, res.notes);
    }
  }

  // The query: the resolved one (src/jira-tenant.ts resolveTenant: the alias in the user's registry laid over the committed fields), so a
  // repository connected with `plangraph setup connect` commits only `"tenant"` and the query lives in the registry. A resolution that
  // throws keeps the committed query; the tenant step below reports the error.
  let jql = typeof jiraCfg.jql === 'string' ? jiraCfg.jql.trim() : '';
  if (alias && (sys === undefined || sys === 'jira') && deps.atlassian.jql) { try { jql = deps.atlassian.jql().trim(); } catch { /* reported by tenantOf */ } }
  // The tenant-only shape `setup connect` commits (`"jira": {"tenant": "work"}`) on a clone where that alias is not defined or not approved:
  // the query lives in the alias, so jql is empty here, and the fetch says why and how to connect instead of "nothing to fetch".
  const unresolved = alias && !jql && (sys === undefined || sys === 'jira') ? aliasProblem() : null;
  // No alias named: the decision `setup doctor` and `ingest jira pull` read (src/jira-tenant.ts fetchDecision) may still set a site; the fetch
  // then says why it does not read it and the command that names an alias, never "nothing to fetch".
  const noAlias = !alias && (sys === undefined || sys === 'jira') ? ((): { problem: string; fix: string } | null => { try { const d = fetchDecision(ctx.config().jira as never, ctx.root, ctx.env); return d.problem !== null && d.fix !== null ? { problem: d.problem, fix: d.fix } : null; } catch { return null; } })() : null;
  if (sys === 'jira' || (sys === undefined && (jql !== '' || isObj(fetchCfg.jira) || unresolved !== null || noAlias !== null))) {
    did++;
    const tenant = !alias || !jql ? null : tenantOf('jira');
    let jiraProof: SiteProof | null = null;
    if (unresolved !== null) undecided('');
    else if (noAlias !== null) undecided('', noAlias);
    else if (!alias || !jql) fail('jira: set jira.tenant (an alias) in config.json and the query (jql) in that alias of your jira-sites.json, or connect it with plangraph setup connect jira');
    else if (tenant !== null && canonicalTarget(`jira:${tenant}`) === null) undecided(tenant);
    else if (tenant !== null) jiraProof = gate(`jira:${tenant}`);
    if (tenant !== null && jiraProof !== null) {
      const target = `jira:${tenant}`, sysName = `jira:${alias}`, cur = full ? null : readCursor(ctx.dir, sysName, tracked);
      const changelog = isObj(fetchCfg.jira) && fetchCfg.jira.changelog === true
        ? openStore(ctx).readKind('ticket', { defaults: false }).map((t) => String(t.key)).filter((k) => KEY_RE.test(k)).sort().slice(0, MAX_CHANGELOG_KEYS) : undefined;
      const configured = isObj(fetchCfg.jira) && typeof fetchCfg.jira.sprint_field === 'string' ? fetchCfg.jira.sprint_field : undefined; // fetch.jira.sprint_field: the Sprint custom field id, when the site cannot be asked
      const configuredPoints = isObj(fetchCfg.jira) && typeof fetchCfg.jira.story_points_field === 'string' ? fetchCfg.jira.story_points_field : undefined; // fetch.jira.story_points_field: the story point custom field id, when the site cannot be asked
      const res = await fetchJira(await deps.atlassian.runner(jiraProof), { jql, ...(configured !== undefined ? { sprintField: configured } : {}), ...(configuredPoints !== undefined ? { storyPointsField: configuredPoints } : {}), ...(cur?.watermark ? { watermark: cur.watermark } : {}), tenant: alias, ...(changelog ? { changelog } : {}), maxItems, maxBytes });
      if (res.status === 'soft' || res.status === 'aborted') fail(`${target}: ${res.notes.map(note).join('; ')}`);
      else {
        if (res.status === 'retry-after') failed++;
        const obs = res.issues.length ? await normalize('jira', { issues: res.issues, ...(res.sprintField ? { sprintField: res.sprintField } : {}), ...(res.storyPointsField ? { storyPointsField: res.storyPointsField } : {}) }, alias, day) : [];
        // a whole read of the query (no watermark, not capped) is the complete answer: an issue the query no longer returns left it, and its cached row would be counted as fetched
        const whole = res.status === 'ok' && !cur?.watermark && obs.length > 0;
        const left = obs.length ? await mergeCache(ctx, 'jira', obs, day, whole ? sysName : undefined) : 0;
        const tr = res.transitions?.observations.length ? await normalize('generic', res.transitions, alias, day) : [];
        if (tr.length) await mergeCache(ctx, 'generic', tr, day);
        writeCursor(ctx.dir, { sys: sysName, watermark: res.nextWatermark, etag: '', page: '', at }, tracked);
        report(target, res.status, obs.length, res.notes, { watermark: cur?.watermark ?? '', file: 'jira' });
        // A fetch writes observations, never tickets: say how many the plan already holds and how to see them against it
        if (left) say(`jira:${alias}: dropped ${left} cached issue(s) the query no longer returns (they left it, or the query changed)`);
        const m = planMatch(ctx, obs.map((o) => o.xid), alias);
        jiraMatch = m;
        if (m.fetched) say(`jira:${alias}: ${m.fetched} fetched, ${m.matched} match a plan ticket, ${m.unmatched} not in the plan; the plan did not change (fetched issues are observations); next: plangraph maintain build, then plangraph check --drift`);
      }
    }
  }

  const conf = isObj(fetchCfg.confluence) ? fetchCfg.confluence : null;
  if ((sys === undefined || sys === 'confluence') && (conf || sys === 'confluence')) {
    did++;
    const space = conf && (typeof conf.space === 'string' || typeof conf.space === 'number') ? String(conf.space) : '';
    if (!alias || !/^\d{1,20}$/.test(space)) fail('confluence: set jira.tenant (an alias) and fetch.confluence.space (a numeric space id) in config.json to fetch');
    else {
      const tenant = tenantOf('confluence');
      const proof = tenant === null ? null : gate(`confluence:${tenant}/${space}`);
      if (tenant !== null && proof !== null) {
        const target = `confluence:${tenant}/${space}`, sysName = `confluence:${alias}/${space}`, cur = full ? null : readCursor(ctx.dir, sysName, tracked);
        const labels = Array.isArray(conf?.labels) ? (conf.labels as unknown[]).filter((l): l is string => typeof l === 'string') : [];
        const res = await fetchConfluence(await deps.atlassian.runner(proof), { space, labels, ...(cur?.page ? { cursor: cur.page } : {}), ...(full ? { full: true } : {}), maxItems, maxBytes });
        if (res.status === 'soft') fail(`${target}: ${res.notes.map(note).join('; ')}`);
        else {
          if (res.status === 'retry-after') failed++;
          const obs = res.rows.length ? await normalize('confluence', { space, pages: res.rows }, alias, day) : [];
          if (obs.length) await mergeCache(ctx, 'confluence', obs, day);
          writeCursor(ctx.dir, { sys: sysName, watermark: '', etag: '', page: res.next, at }, tracked);
          report(target, res.status, obs.length, res.notes);
        }
      }
    }
  }

  if (!did) {
    const repo = originRepo(ctx.root);
    say(`nothing to fetch: name targets in config.json (fetch.github, jira.jql with jira.tenant, fetch.confluence)${repo !== null ? `; this checkout's origin is github ${repo}: plangraph setup connect github --repo ${repo} trusts it and lists it` : ''}`);
    return 0;
  }
  say(`caps: fetch.max_items ${maxItems}, fetch.max_bytes ${maxBytes}${capped ? ' (reached, see above)' : ''}`);
  ctx.io.data?.({ failed, capped, max_items: maxItems, max_bytes: maxBytes, ...(jiraMatch ? { jira: jiraMatch } : {}) }, { next: [] });
  return strict && failed ? 1 : 0;
}

/** The cache files with their size and time: a fetch that changed any of them leaves the index behind the cache. */
const cacheSig = (ctx: Ctx): string => {
  const dir = path.join(ctx.dir, 'cache');
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => { const st = fs.statSync(path.join(dir, f)); return `${f}:${st.size}:${st.mtimeMs}`; }).join('|'); } catch { return ''; }
};

/** `ingest fetch`: the fetch, then, when it changed a cache file, the same refresh `maintain refresh --fast --quiet` runs, so the index and the card agree with the cache with no extra command. */
async function syncFetch(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const before = cacheSig(ctx);
  let failed = 0;
  const watched = { ...ctx, fetchDeps: (ctx as Ctx & { fetchDeps?: unknown }).fetchDeps, io: { ...ctx.io, data: (d: unknown, o?: unknown) => { const f = (d as { failed?: unknown } | null)?.failed; if (typeof f === 'number') failed = f; return (ctx.io.data as ((d: unknown, o?: unknown) => void) | undefined)?.(d, o); } } } as Ctx;
  const code = await fetchTargets(watched, args);
  if (cacheSig(ctx) !== before) { try { await runRefresh(ctx, { fast: true }); } catch { /* the fetch itself succeeded; a refresh failure leaves the index stale, which the next command says */ } }
  if (code === 0 && failed === 0 && (args.values.sys === undefined || args.values.sys === 'jira')) writeScopeSnapshot(ctx);
  if (cacheSig(ctx) !== before) await refreshDocs(ctx);
  return code;
}

/** After a fetch that changed the cache: rebuild the generated documents that exist and went stale (never a hand-edited region, never a document the owner did not build), unless docs.auto is false. */
async function refreshDocs(ctx: Ctx): Promise<void> {
  try {
    const cfg = ctx.config(), docsCfg = cfg.docs;
    if (isObj(docsCfg) && docsCfg.auto === false) return;
    const [{ openIndex, INDEX_FILE }, { docsAuto }] = await Promise.all([import('../db.ts'), import('./docs-build.ts')]);
    using h = openIndex(path.join(ctx.dir, INDEX_FILE), { readOnly: true, dir: ctx.dir }); // a fresh handle: the one this command opened predates the refresh
    if (h.stale) return;
    docsAuto({ ...ctx, db: () => h } as Ctx, { quiet: true });
  } catch { /* the fetch itself succeeded; a document that cannot be rebuilt stays as it was */ }
}

/** Today's scope snapshot (cache/scope.jsonl): the plan's tasks with the effective status of the plan and the tracker cache. Only after a Jira fetch that failed nowhere and left a cache; it never fails the fetch. */
function writeScopeSnapshot(ctx: Ctx): void {
  try {
    const jiraCfg = (ctx.config() as { jira?: unknown }).jira, tenant = isObj(jiraCfg) && typeof jiraCfg.tenant === 'string' && sysOk(`jira:${jiraCfg.tenant}`) ? jiraCfg.tenant : '';
    if (tenant === '' || !fs.existsSync(path.join(ctx.dir, 'cache', 'jira.jsonl'))) return;
    const closed = closedStatuses(ctx.config()), tracker = trackerStatuses(ctx), plan = planTierStatuses(ctx);
    const tasks = (ctx.db().all('SELECT "key", sp, impl_status FROM ticket') as Array<{ key: string; sp: unknown; impl_status: unknown }>)
      .filter((t) => !(t.key.startsWith('sp:') && !t.key.includes('/')))
      .map((t) => ({ sp: t.sp, done: closed.has(effectiveStatus(plan.get(t.key), tracker.get(t.key)).status) || (t.key.startsWith('sp:') && t.impl_status === 'done') }));
    const rows = upsertScope(readScope(ctx.dir), snapshotRow(isoDay(ctx.now()), `jira:${tenant}`, tasks));
    precheckTargets(ctx, [path.join(ctx.dir, 'cache', 'scope.jsonl')]);
    writeScope(ctx.dir, ctx.root, rows);
  } catch { /* a snapshot that cannot be written leaves the history as it was */ }
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  'ingest fetch': {
    run: syncFetch as never, positionals: [0, 0], writes: 'file', guard: 'soft',
    options: { sys: { type: 'string' }, full: B, strict: B },
    summary: '[--sys jira|github|confluence] [--full] [--strict]: read-only fetch of the trusted targets in config.json into the git-ignored cache (0600) with cursors; untrusted targets are refused with the `plangraph setup trust` line; --strict exits 1 on a failed fetch',
  },
};
