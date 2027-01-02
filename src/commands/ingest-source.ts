// plangraph ingest source SRC [--unit ID]... [--full] [--dry-run] [--no-wait] [--root PATH]...: read a configured source (jira, git, docs, settings, openapi, sql, catalog, symbols, confluence, sharepoint, ado, azure, entra, or all of them) read-only into the history
// tier (docs/sources/INGEST.md). Settings are the `sources` and `identity` keys of config.json (docs/sources/CONFIG.md); a service is read only for a target `plangraph setup connect`
// trusted (the Jira site, `ado:ORG`, `azure:GUID`, `entra:GUID`), with the user's own credentials; git and docs read clones from disk. The orchestration is lib/sources/run.ts: per source
// a `source_run` row, the merged `open_item` register, the identity pass (people, and renamed person ids in the rows), `coverage.md`, and a rebuilt index.
// Watermarks (what each adapter read last) and the identity observations live in the git-ignored cache (cache/source-watermarks.json, cache/source-identities.json, 0600); --full ignores the
// watermarks. --dry-run lists the units each source would load (planning reads the source's catalogue, never a row of data) and writes nothing. --unit is repeatable: the units named load in
// one run, and a source that can find them without listing everything does (lib/sources/port.ts `plan`).
// One run writes a graph at a time: a run that is not a dry run holds .txn/ingest-source.lock from before it reads its caches until its last write, because the watermarks and the identity
// observations are read at the start and written at the end, and the people and the open items are decided from them. A second run waits for the first (it says so once), or with --no-wait
// stops at once having read nothing. The lock is lib/store.ts acquireLock: a lock whose owner process is gone is taken over once it is 30 seconds old, and until then the line says that the owner is gone.
// Exit: 0 ok, 1 a unit failed, a count did not reconcile or a unit named was not found beside others that were, 2 bad usage or config, 3 a source that cannot be used here (no credential),
// 4 a target that is not trusted, or --no-wait while another run holds the lock.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { acquireLock, lockHeld, withLock } from '../../lib/store.ts';
import { checkOut } from '../../lib/docs/registry.ts';
import { realFs } from '../../lib/docs/realfs.ts';
import { HistoryError } from '../../lib/history/index.ts';
import { byIdOrder, scanHistory } from '../../lib/history/shards.ts';
import type { Row } from '../../lib/history/kinds.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { buildSteps } from '../../lib/sources/build.ts';
import type { SavedJira } from '../../lib/sources/jira/saved.ts';
import type { SourceDeps } from '../../lib/sources/build.ts';
import { SOURCE_IDS, parseSourcesConfig } from '../../lib/sources/config.ts';
import { identityStore, readIdentityState } from '../../lib/sources/identity-store.ts';
import { retryLocked } from '../../lib/sources/history-sink.ts';
import { runIngest } from '../../lib/sources/run.ts';
import type { IngestResult } from '../../lib/sources/run.ts';
import { watermarkStore } from '../../lib/sources/state.ts';
import { buildIndex } from '../db.ts';
import { syncStatusFromFlow, syncStatusFromTracker } from './audit.ts';
import { LOCKED_INDEX_BACKOFF_MS } from '../../lib/platform-fs.ts';
import { defaultSourceDeps } from '../source-deps.ts';
import { PlangraphError } from '../errors.ts';
import { isAliasName } from '../jira-tenant.ts';
import { dataError, fenceBlock, needBrain, precheckTargets, readJiraInput, refuseWrite, usage } from './shared.ts';
import { writeDerivedHistory } from './history-derive.ts';
import { writeScopeSnapshot } from './scope-snapshot.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Opts = { unit?: string[]; full?: boolean; 'dry-run'?: boolean; 'no-wait'?: boolean; root?: string[]; saved?: string[]; verbose?: boolean }; // verbose: the global option
const USAGE = 'usage: plangraph ingest source jira|git|docs|settings|openapi|sql|catalog|symbols|confluence|sharepoint|ado|github|azure|entra|all [--unit ID]... [--full] [--dry-run] [--no-wait] [--root PATH]... [--saved FILE]...';
const MARKS = 'source-watermarks.json', IDENTITIES = 'source-identities.json';
const UNIT = /^[\x20-\x7e]{1,300}$/;
const MAX_CACHE = 256 * 1024 * 1024;
const MAX_ERRORS_SHOWN = 10;
const RUN_LOCK = 'ingest-source.lock', RUN_LOCK_POLL_MS = 500, RUN_LOCK_MAX_WAIT_MS = 3_600_000;
const HELD = /^could not take lock [\w.-]+: locked(?: by pid (\d+))?$/;

/** The run lock (one `ingest source` writes a graph at a time), taken before the caches are read and released when the command returns or throws. While another run holds it this one
 *  waits, saying so once (and once more when the owner turns out to be gone: its lock is taken over when it is 30 seconds old), or with `wait` false refuses. The wait never blocks the process: the lock is tried, then the timer runs. */
export async function takeRunLock(ctx: Ctx, wait: boolean): Promise<Disposable> {
  const base = path.join(ctx.dir, '.txn'), file = path.join(base, RUN_LOCK);
  fs.mkdirSync(base, { recursive: true });
  // a lock whose pid was given to another program looks held for good: the wait has an end
  const limit = (ctx as Ctx & { runLockMaxWaitMs?: number }).runLockMaxWaitMs ?? RUN_LOCK_MAX_WAIT_MS, start = Date.now(); // runLockMaxWaitMs: a test seam, never set by the shell
  for (let said = ''; ; ) {
    try { return acquireLock(file, { retries: 5, waitMs: 20 }); } catch (e) {
      const m = e instanceof Error ? HELD.exec(e.message) : null;
      if (m === null) throw e;
      const lock = oneLine(file, 400), gone = m[1] !== undefined && fs.existsSync(file) && !lockHeld(file); // the owner named in the lock is no process of this machine any more
      const who = gone ? `an earlier ingest source run (pid ${m[1]}) ended without releasing its lock` : `another ingest source run${m[1] ? ` (pid ${m[1]})` : ''} is writing this graph`;
      // the lock file is in the message, not in the hint: a hint is cut at 200 characters, which can cut the path
      if (!wait) throw new PlangraphError('REFUSED', `${who}: nothing was read; its lock file is ${lock}`, { hint: gone ? 'run it again in 30 seconds, or without --no-wait: the lock is taken over once it is 30 seconds old' : 'run it again without --no-wait to wait for that run; if no such run exists, remove its lock file' });
      if (Date.now() - start >= limit) throw new PlangraphError('REFUSED', `${who}: gave up after waiting ${Math.round(limit / 60_000)} minutes, nothing was read; its lock file is ${lock}`, { hint: 'if no such run exists, remove its lock file and run it again' });
      if (said !== who) { said = who; ctx.io.err(gone ? `${who}: waiting until the lock is 30 seconds old, then taking it over; its lock file is ${lock}` : `${who}: waiting for it to finish (--no-wait stops instead); its lock file is ${lock} (remove it only when no such run exists)`); }
      await new Promise((r) => setTimeout(r, RUN_LOCK_POLL_MS));
    }
  }
}

const readCache = (ctx: Ctx, name: string): unknown => { try { return JSON.parse(readCapped(path.join(ctx.dir, 'cache', name), MAX_CACHE, { follow: false })) as unknown; } catch { return null; } };
function writeCache(ctx: Ctx, name: string, value: unknown): void {
  const dir = path.join(ctx.dir, 'cache'), file = path.join(dir, name);
  precheckTargets(ctx, [file]);
  try { const st = fs.lstatSync(dir); if (!st.isDirectory()) throw dataError('the cache path is not a directory'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; fs.mkdirSync(dir, { mode: 0o700 }); }
  try { writeAtomicSafe(file, `${JSON.stringify(value)}\n`, { root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }
}

const counts = (w: { added: number; changed: number; same: number; gone: number }): string => `${w.added} added, ${w.changed} changed, ${w.same} unchanged, ${w.gone} gone`;

function say(ctx: Ctx, r: IngestResult, verbose: boolean): void {
  for (const x of r.refusals) ctx.io.out(oneLine(x.line, 400));
  for (const s of r.skipped) {
    if (s.kind === 'unconfigured') continue;
    ctx.io.out(`${s.source}: ${s.kind === 'refused' ? 'refused' : 'not usable'}: ${oneLine(s.reason, 300)}`);
    for (const l of s.lines) ctx.io.out(oneLine(l, 600));
  }
  for (const p of r.planned) {
    ctx.io.out(`${p.source}: would load ${p.units.length} unit${p.units.length === 1 ? '' : 's'}`);
    if (p.units.length > 0) ctx.io.outBlock(fenceBlock('ingest-source', p.units.slice(0, verbose ? Infinity : 20).map((u) => oneLine(u.id, 200))));
    if (!verbose && p.units.length > 20) ctx.io.out(`... ${p.units.length - 20} more units (-v prints all)`);
  }
  for (const s of r.sources) {
    const read = s.units.reduce((n, u) => n + u.fetched, 0);
    ctx.io.out(`${s.source}: ${s.units.length} unit${s.units.length === 1 ? '' : 's'} (${s.mode}), ${read} rows read: ${counts(s.written)}${s.openItems ? `, ${s.openItems} open item${s.openItems === 1 ? '' : 's'}` : ''}`);
    if (s.reconcile !== null && !s.reconcile.ok) { ctx.io.out(`${s.source}: the count does not match the source: loaded ${s.reconcile.actual}, the source reports ${s.reconcile.expected}`); ctx.io.outBlock(fenceBlock('ingest-source', s.reconcile.messages.map((m) => oneLine(m, 300)))); }
    if (s.errors.length > 0) {
      ctx.io.out(`${s.source}: ${s.errors.length} error${s.errors.length === 1 ? '' : 's'}`);
      ctx.io.outBlock(fenceBlock('ingest-source', s.errors.slice(0, verbose ? Infinity : MAX_ERRORS_SHOWN).map((e) => oneLine(e, 300))));
      if (!verbose && s.errors.length > MAX_ERRORS_SHOWN) ctx.io.out(`... ${s.errors.length - MAX_ERRORS_SHOWN} more errors (-v prints all)`);
    }
  }
  if (r.identity !== null) ctx.io.out(`identity: ${r.identity.people} people from ${r.identity.identities} identities${r.identity.renames ? `, ${r.identity.renames} person id${r.identity.renames === 1 ? '' : 's'} renamed in ${r.identity.rows} rows` : ''}${r.identity.split ? `, ${r.identity.split} id${r.identity.split === 1 ? '' : 's'} now shared by several people (see the open items)` : ''}`);
  if (r.coverage !== null) ctx.io.out(`coverage: ${oneLine(r.coverage, 200)}`);
  if (r.dryRun) ctx.io.out('(dry run: nothing written)');
  else if (r.sources.length > 0) ctx.io.out(r.unchanged ? 'nothing changed' : 'rows written; index rebuilt');
}

async function ingestSource(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const [src] = args.positionals, { full = false, 'dry-run': dry = false } = args.values, rootArgs = args.values.root ?? [], units = [...new Set(args.values.unit ?? [])];
  if (src === undefined || !(src === 'all' || (SOURCE_IDS as readonly string[]).includes(src))) throw usage(USAGE);
  if (units.some((u) => !UNIT.test(u))) throw usage('--unit: a unit id of printable characters (at most 300)');
  if (rootArgs.length > 0 && !(src === 'git' || src === 'docs' || src === 'settings' || src === 'all')) throw usage('--root goes with git, docs, settings or all: they read clones on disk');
  const savedFiles = args.values.saved ?? [];
  if (savedFiles.length > 0 && src !== 'jira') throw usage('--saved goes with jira: a saved Jira result (the answer of the Atlassian connector, or of a REST search, written to a file)');
  if (savedFiles.length > 0 && full) throw usage('--saved is never a full read: leave --full out');
  needBrain(ctx);
  const parsed = parseSourcesConfig(ctx.config());
  if (parsed.problems.length > 0) throw dataError(`config.json: ${oneLine(parsed.problems.slice(0, 5).join('; '), 600)}${parsed.problems.length > 5 ? `; and ${parsed.problems.length - 5} more` : ''}`, 'fix the keys named above (docs/sources/CONFIG.md)');
  const base = ctx.cwd ?? ctx.root, rootOverride: string[] = [];
  for (const r of rootArgs) {
    const abs = path.resolve(base, r);
    let ok = false; try { ok = fs.statSync(abs).isDirectory(); } catch { ok = false; }
    if (!ok) throw usage(`--root: ${oneLine(r, 80)} is not a folder`);
    rootOverride.push(abs);
  }
  let deps: SourceDeps = (ctx as Ctx & { sourceDeps?: SourceDeps }).sourceDeps ?? defaultSourceDeps(ctx); // sourceDeps: a test seam, never set by the shell
  using _run = dry ? undefined : await takeRunLock(ctx, args.values['no-wait'] !== true); // a dry run writes nothing, so it neither waits nor holds anyone up
  // --saved: the same loader, with the saved result standing where the site is (no request, no credential, no trust decision: nothing is contacted)
  let saved: SavedJira | undefined;
  if (savedFiles.length > 0) {
    const named = (ctx.config().jira as { tenant?: unknown } | undefined)?.tenant;
    if (!isAliasName(named)) throw usage('--saved: set jira.tenant (an alias name) in config.json: the rows are filed under it, as a read with a token files them');
    const [{ savedJira }, { MAX_INPUT_BYTES }] = await Promise.all([import('../../lib/sources/jira/saved.ts'), import('../../lib/graph/provider.ts')]);
    const inputs = savedFiles.map((f) => readJiraInput(path.resolve(base, f), MAX_INPUT_BYTES)); // a file that cannot be read is a data error of its own
    let read: SavedJira;
    try { read = savedJira(inputs, () => ctx.now()); } catch (e) { throw dataError(`--saved: ${oneLine(String((e as { message?: unknown } | null)?.message ?? e), 200)}`); } // no issue in the input, or issues of two sites
    const site = parsed.sources.jira?.siteUrl;
    if (site !== undefined && read.siteUrl !== undefined && read.siteUrl !== site) throw dataError(`--saved: the issues come from another Jira site than sources.jira.site_url (${oneLine(read.siteUrl, 200)}, not ${oneLine(site, 200)}); nothing was written`, 'load it in the graph of that site, or correct sources.jira.site_url in config.json');
    saved = read;
    deps = { ...deps, jira: async () => ({ client: read.client, tenant: named, saved: read, ...(read.siteUrl !== undefined ? { siteUrl: read.siteUrl } : {}) }) };
  }
  // a skipped or delta read records no person: without the identity observations the marks would leave the identity pass with nobody, so both are read again
  const seen = readCache(ctx, IDENTITIES);
  const marks = watermarkStore(seen === null ? null : readCache(ctx, MARKS), { full }), identity = identityStore(readIdentityState(seen));
  const steps = buildSteps({
    settings: parsed.sources, deps, marks, full, rootOverride, workspaceRoot: ctx.root, graphDir: ctx.dir, hasTenant: typeof (ctx.config().jira as { tenant?: unknown } | undefined)?.tenant === 'string',
    repoIds: async () => { const live: Row[] = []; scanHistory(ctx.dir, 'repo', (r) => { if (r.gone === undefined || r.gone === null) live.push({ id: r.id } as Row); }); return live.sort(byIdOrder).map((r) => r.id as string); }, // only the ids are kept
  }).filter((s) => src === 'all' || s.id === src);
  const { SERVER_VERSION } = await import('../mcp.ts');
  const fsx = realFs(ctx.root);
  let coverageDir: string; // checked before anything is read, so a bad docs.out never leaves a run half done
  try { coverageDir = checkOut(ctx.config()); } catch (e) { throw usage(oneLine((e as Error).message, 200)); }
  let result: IngestResult;
  try {
    result = await runIngest({
      dir: ctx.dir, now: () => ctx.now(), steps, ...(units.length > 0 ? { units } : {}), allSources: src === 'all' && rootArgs.length === 0, dryRun: dry, identity, policy: parsed.identity, version: SERVER_VERSION, say: (l) => ctx.io.out(oneLine(l, 900)),
      writeCoverage(markdown) {
        const rel = `${coverageDir}/coverage.md`;
        fsx.mkdirp(coverageDir); fsx.write(rel, markdown);
        return rel;
      },
      async finish() {
        writeCache(ctx, IDENTITIES, identity.state()); // before the marks: a run cut between the two reads again, never loses people
        const m = marks.changed();
        if (m !== null) writeCache(ctx, MARKS, m);
        ctx.release?.();
        fs.mkdirSync(path.join(ctx.dir, '.txn'), { recursive: true });
        await rebuild(ctx);
      },
    });
  } catch (e) {
    if (e instanceof HistoryError) throw dataError(`history: ${oneLine(e.message, 300)}`, 'run `plangraph check` to see which row or shard it is');
    throw e;
  }
  const where = src === 'all' ? 'any source' : src;
  if (result.noUnit) throw usage(`no unit ${units.map((u) => oneLine(u, 80)).join(', ')} in ${where}: run with --dry-run to list the units`);
  if (src !== 'all') {
    const s = result.skipped[0];
    if (s?.kind === 'unconfigured') throw usage(`${src}: ${oneLine(s.reason, 300)} (docs/sources/CONFIG.md)`);
    if (s?.kind === 'refused') throw new PlangraphError('REFUSED', `${src}: ${oneLine(s.reason, 300)} (nothing was read)`, { hint: s.lines[0] === undefined ? undefined : `\`${oneLine(s.lines[0], 300)}\`` });
    if (s?.kind === 'unavailable') throw new PlangraphError('ENV', `${src}: ${oneLine(s.reason, 300)}`, { hint: '`plangraph setup doctor`' });
  }
  say(ctx, result, Boolean(args.values.verbose));
  for (const u of result.missing) ctx.io.out(`no unit ${oneLine(u, 80)} in ${where}: run with --dry-run to list the units`);
  for (const u of result.unsure) ctx.io.out(`unit ${oneLine(u, 80)} was not found, but a source that may have it did not answer (see above)`);
  // what the saved result could not say, by name: nothing is left out silently (the texts are plangraph's own words, never text of the input)
  const gaps = saved ? saved.gaps() : [];
  for (const g of gaps) ctx.io.out(`gap ${ident(g.code, 40)}${g.count ? ` (${g.count} issue${g.count === 1 ? '' : 's'})` : ''}: ${oneLine(g.text, 400)}`);
  if (!result.dryRun && (src === 'jira' || src === 'all') && result.failed === 0) { const w = writeDerivedHistory(ctx); if (w) ctx.io.out(`sprint history: ${w} (finished sprints for the forecast; a row you wrote is kept)`); if (writeScopeSnapshot(ctx)) ctx.io.out('scope snapshot: today\'s row written to runs/scope/ (the burn-up fills from the daily rows)'); await refreshPlanStatus(ctx); }
  const refused = result.refusals.length + result.skipped.filter((s) => s.kind === 'refused').length, unusable = result.skipped.filter((s) => s.kind === 'unavailable').length;
  ctx.io.data?.({
    dry_run: result.dryRun, unchanged: result.unchanged, failed: result.failed + unusable, refused, missing_units: result.missing,
    sources: result.sources.map((s) => ({ source: s.source, mode: s.mode, units: s.units, rows_read: s.units.reduce((n, u) => n + u.fetched, 0), written: s.written, open_items: s.openItems, errors: s.errors, reconcile: s.reconcile })),
    planned: result.planned.map((p) => ({ source: p.source, units: p.units.map((u) => u.id) })),
    skipped: result.skipped.map((s) => ({ source: s.source, kind: s.kind, reason: s.reason })), refusals: result.refusals,
    identity: result.identity, coverage: result.coverage, ...(saved ? { saved: { files: savedFiles.length, issues: saved.issues, dropped: saved.dropped }, gaps } : {}),
  }, { next: result.dryRun ? [] : ['plangraph check', 'plangraph maintain build'] });
  return refused > 0 ? 4 : result.failed + unusable + result.missing.length > 0 ? 1 : 0;
}

/** Rebuilds the index under the store lock, waiting out a session hook that is rebuilding it: everything was already saved, so only this step is retried. */
export async function rebuild(ctx: Ctx): Promise<void> {
  await retryLocked(() => { withLock(path.join(ctx.dir, '.txn', 'lock'), () => { buildIndex({ dir: ctx.dir }, { swapBackoff: LOCKED_INDEX_BACKOFF_MS }); }, { retries: 1500, waitMs: 20 }); });
}

/** After a tracker read the plan's snapshot follows the tracker (a copy is refreshed from its source, never the other way round): the linked tickets' jira_status from the newest observation, a reopened ticket untouched,
 *  then a recorded `flow done` closes a task the tracker still shows as not started. The text changes only where a status differs; the index is rebuilt when it did. */
async function refreshPlanStatus(ctx: Ctx): Promise<void> {
  let changed = 0;
  try { changed = syncStatusFromTracker(ctx) + syncStatusFromFlow(ctx); } catch { return; } // a repository with no plan tickets has nothing to refresh
  if (!changed) return;
  ctx.release?.();
  await rebuild(ctx);
  ctx.io.out(`plan status refreshed from the tracker for ${changed} ticket(s): the plan's copy follows Jira, and a ticket marked reopened keeps its reason`);
}

export const commands: CommandMap = {
  'ingest source': {
    run: ingestSource as never, positionals: [1, 1], writes: 'text', guard: 'strict',
    options: { unit: { type: 'string', multiple: true }, full: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'no-wait': { type: 'boolean' }, root: { type: 'string', multiple: true }, saved: { type: 'string', multiple: true } },
    summary: 'SRC [--unit ID]... [--full] [--dry-run] [--no-wait] [--root PATH]...: read a configured source (jira|git|docs|settings|openapi|sql|catalog|symbols|confluence|sharepoint|ado|github|azure|entra|all; settings under "sources" in config.json) read-only into the history tier: rows, a source_run row per source, open items, people (identity.store_identifiers in config.json decides whether emails and logins are stored), coverage.md and a fresh index; a service is read only for a target `setup connect` trusted; git and docs read the clones under the workspace root or --root; --unit ID loads one unit and is repeatable (several repositories in one run); --full ignores the watermarks; --dry-run lists the units and writes nothing; one run writes a graph at a time: a second run waits for the first, or stops with exit 4 under --no-wait; --saved FILE (jira only, repeatable) loads a saved connector or REST result through the same loader with no request, and lists what the file could not say as gaps; running it twice changes nothing',
  },
};
