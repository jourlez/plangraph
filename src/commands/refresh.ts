// plangraph maintain refresh [--fast] [--budget SECONDS] [--quiet]: bring the derived state up to date without ever blocking a session or a git operation.
// Order (cheap and local first, so a stop at the budget loses the least): rebuild the index when stale, fetch the trusted targets (not with
// --fast), rebuild the index again when the fetch changed the cache, regenerate stale generated documents into the git-ignored live copy.
// It writes only the index, cache/ and the live copy (docs.out, and only when git ignores it; docs.commit_out when docs.commit is true).
// `runRefresh` with `docs: false` skips the document step: the SessionStart card uses it (`maintain card --refresh --fast`), so a session start never writes documents.
// A hand-edited document region is kept and reported on one line. It prints nothing on success. With --quiet it exits 0 whatever happens.
// No graph directory: it returns before any heavy module loads (src/entry.js does the same check even before the CLI loads).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Ctx, Args } from '../context.ts';
import { PlangraphError } from '../errors.ts';
import type { CommandMap } from '../registry.ts';
import { quietIo } from './shared.ts';

type Values = { fast?: boolean; budget?: number; quiet?: boolean; 'max-age'?: number; 'if-changed'?: boolean };
/** Test seams, never set by the shell: syncFetch replaces the fetch step, beforeStep runs (and may delay) before each step. */
export interface RefreshDeps { /** test seam: a floor for the budget (a loaded Windows runner needs more than the default to start the build child) */ budgetMs?: number; syncFetch?(ctx: Ctx): Promise<unknown>; beforeStep?(name: string): Promise<void> | void; buildCommand?: readonly string[]; injectValidated?: { card: boolean; intent: boolean } }
const DEFAULT_BUDGET_SECONDS = 8;
/** The budget of the SessionStart card (`maintain card --refresh --fast`): the card itself takes about 2 s of the hook's 10 s timeout, so the refresh gets 4 s. */
export const FAST_CARD_BUDGET_SECONDS = 4;
const TIMED_OUT = Symbol('budget');


/** Run a step; false means the budget ran out while it was pending (the step itself may still finish in the background; every write it makes is atomic). */
async function within(work: Promise<unknown> | unknown, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const clock = new Promise<typeof TIMED_OUT>((r) => { timer = setTimeout(() => r(TIMED_OUT), Math.max(0, ms)); timer.unref(); });
  try { return (await Promise.race([Promise.resolve(work), clock])) !== TIMED_OUT; } finally { clearTimeout(timer); }
}

async function indexStale(ctx: Ctx): Promise<boolean> {
  const { openIndex, INDEX_FILE } = await import('../db.ts');
  const file = path.join(ctx.dir, INDEX_FILE);
  if (!fs.existsSync(file)) return true;
  try { using h = openIndex(file, { readOnly: true, dir: ctx.dir }); return Boolean(h.stale); } catch { return true; }
}

/** The index build runs in a child process (`plangraph maintain build`) with a hard deadline: buildIndex is synchronous, so inside this process the budget
 *  could never fire while it ran, and a hook killed by its own timeout would stop it partway. At the deadline the child gets SIGKILL and the temp
 *  files it made (`<index>.tmp-<its pid>` and the SQLite sidecars of that name) are removed; a full build writes a temp file and renames it, so the
 *  old index is untouched; an in-place update (src/db.ts patchInPlace) killed inside its
 *  transaction leaves a journal beside the index, which the next `plangraph maintain build` answers with a full build. A failed build throws (the command turns that into exit 0 under --quiet). */
async function rebuildIndex(ctx: Ctx, ms: number, command?: readonly string[]): Promise<void> {
  if (!(await indexStale(ctx))) { // nothing to build: the temp file of a build that was killed (up to the size of the index) would otherwise stay until the next write
    try { const { removeStaleTemps, INDEX_FILE: index } = await import('../db.ts'); removeStaleTemps(ctx.dir, `${index}.tmp-`); } catch { /* no directory to sweep */ }
    return;
  }
  const { checkFormat } = await import('../../lib/store.ts');
  checkFormat(ctx.dir); // a directory of another format version is left alone
  ctx.config(); // a bad config.json is refused as everywhere
  const { INDEX_FILE } = await import('../db.ts');
  const [exe, ...argv] = command ?? [process.execPath, fileURLToPath(new URL('../entry.js', import.meta.url)), 'maintain', 'build'];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.env)) if (typeof v === 'string') env[k] = v;
  ctx.release?.(); // the child renames a new index over the old one: Windows refuses while this process holds it open
  const child = spawn(exe as string, argv, { cwd: ctx.root, env, stdio: 'ignore', windowsHide: true });
  let late = false;
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, Math.max(0, ms)); // the close event follows the kill
    child.on('error', () => { clearTimeout(timer); resolve(1); });
    child.on('close', (c) => { clearTimeout(timer); resolve(c); });
  });
  if (late || code !== 0) {
    const prefix = `${INDEX_FILE}.tmp-${child.pid}`;
    try { for (const f of fs.readdirSync(ctx.dir)) if (f === prefix || f.startsWith(`${prefix}-`)) fs.rmSync(path.join(ctx.dir, f), { force: true }); } catch { /* best effort: removeStaleTemps takes a dead pid's leftovers at the next build */ }
  }
  if (!late && code === 2) throw new PlangraphError('DATA', 'the index build failed: the plan holds damaged data', { hint: '`plangraph check` names the file' }); // the child refused the data: exit 2 as `build` does
  if (!late && code !== 0) throw new Error('the index build failed');
}

async function regenerateDocs(ctx: Ctx, say: (line: string) => void): Promise<void> {
  const { GENERATORS, checkOut, checkDocs, buildDocs } = await import('../../lib/docs/registry.ts');
  const { docsExtras } = await import('./docs-live.ts');
  const { realFs } = await import('../../lib/docs/realfs.ts');
  const { modelFromDb } = await import('./shared.ts');
  const { openIndex, INDEX_FILE } = await import('../db.ts');
  const base = ctx.config(), docsCfg = (base.docs ?? {}) as Record<string, unknown>, commit = docsCfg.commit === true;
  if (docsCfg.auto === false) return; // docs.auto false: no unattended document rebuild
  const commitOut = typeof docsCfg.commit_out === 'string' && docsCfg.commit_out !== '' ? docsCfg.commit_out : 'docs/generated';
  const cfg = commit ? { ...base, docs: { ...docsCfg, out: commitOut } } : base;
  const out = checkOut(cfg);
  if (!commit) { try { ctx.git('check-ignore', '-q', `${out}/index.md`); } catch { return; } } // tracked or not ignored: never written without docs.commit
  using h = openIndex(path.join(ctx.dir, INDEX_FILE), { readOnly: true, dir: ctx.dir }); // a fresh handle: the one a card opened earlier predates the rebuild
  const model = modelFromDb({ ...ctx, db: () => h } as Ctx), extras = docsExtras({ ...ctx, db: () => h } as Ctx, model), fsx = realFs(ctx.root);
  const state = checkDocs(model, cfg, fsx, extras, { generators: GENERATORS });
  for (const r of state.rows) if (r.status === 'edited') say(`docs: hand edit in ${path.basename(r.path)} kept; the region was not regenerated`);
  if (!state.rows.some((r) => r.status === 'stale' || r.status === 'missing')) return;
  const res = buildDocs(model, cfg, fsx, extras, { generators: GENERATORS });
  if (res.violations.length > 0) say('docs: a generated document holds data the policy excludes; nothing written');
}

/** The whole refresh. Throws on a hard failure (the command turns it into exit 0 under --quiet). */
export async function runRefresh(ctx: Ctx, { fast = false, docs = true, budgetMs = DEFAULT_BUDGET_SECONDS * 1000, say = () => {} }: { fast?: boolean; docs?: boolean; budgetMs?: number; say?: (line: string) => void } = {}): Promise<void> {
  if (!fs.existsSync(ctx.dir)) return;
  const deps = (ctx as Ctx & { refreshDeps?: RefreshDeps }).refreshDeps ?? {}, deadline = Date.now() + Math.max(budgetMs, deps.budgetMs ?? 0), left = () => deadline - Date.now();
  const step = async (name: string, fn: () => unknown, grace = 0): Promise<boolean> => {
    if (left() <= 0) return false;
    return within((async () => { await deps.beforeStep?.(name); return fn(); })(), left() + grace); // grace: a step with its own hard deadline gets time to clean up after it
  };
  if (!(await step('index', () => rebuildIndex(ctx, left(), deps.buildCommand), 1000))) return;
  if (!fast) {
    const fetchStep = async (): Promise<void> => {
      try {
        const quiet = { ...ctx, io: quietIo() } as Ctx;
        if (deps.syncFetch) await deps.syncFetch(quiet);
        else await (((await import('./sync-fetch.ts')).commands['ingest fetch'] as { run: unknown }).run as (c: Ctx, a: Args) => unknown)(quiet, { values: {}, positionals: [] });
      } catch { /* a fetch failure never fails the session; the cache and the index stay as they were */ }
    };
    if (!(await step('fetch', fetchStep))) return;
    if (!(await step('index', () => rebuildIndex(ctx, left(), deps.buildCommand), 1000))) return;
  }
  // numbers for the card's progress line (the hook only reads them): part of the index work, so it is no step of its own for the test seam
  if (left() > 0) await within((async () => { try { await (await import('../../lib/card-progress.ts')).writeCardProgress(ctx); } catch { /* the card prints without its progress line */ } })(), left());
  if (docs) await step('docs', async () => { try { await regenerateDocs(ctx, say); } catch { /* the live copy is optional */ } });
}

async function refresh(ctx: Ctx, args: Args<Values>): Promise<number> {
  const v = args.values;
  if (!fs.existsSync(ctx.dir)) return 0;
  if (v['max-age'] !== undefined || v['if-changed']) return unattended(ctx, v);
  try {
    await runRefresh(ctx, { fast: Boolean(v.fast), budgetMs: (v.budget ?? DEFAULT_BUDGET_SECONDS) * 1000, say: (l) => ctx.io.err(l) });
  } catch (e) { if (!v.quiet) throw e; }
  return 0;
}

/** `--if-changed` / `--max-age`: the hook forms. Policy first (a kill switch or auto_refresh off: nothing), then the cheap skip tests, then the locked refresh. `--if-changed` wins over `--max-age`. */
async function unattended(ctx: Ctx, v: Values): Promise<number> {
  try {
    const A = await import('./refresh-auto.ts');
    if (!A.policyFor(ctx.env).autoRefresh) return 0;
    if (v['if-changed']) { if (A.fingerprint(ctx) === A.storedFingerprint(ctx)) return 0; }
    else { const age = A.lastRefreshAgeSeconds(ctx); if (age !== null && v['max-age'] !== undefined && v['max-age'] > 0 && age < v['max-age']) return 0; }
    await A.autoRefresh(ctx);
  } catch (e) { if (!v.quiet) throw e; }
  return 0;
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  'maintain refresh': {
    run: refresh as never, positionals: [0, 0], writes: 'file', guard: 'none', options: { fast: B, budget: { type: 'integer', min: 1, max: 600 }, quiet: B, 'max-age': { type: 'integer', min: 0, max: 86400 }, 'if-changed': B },
    summary: '[--fast] [--budget SECONDS] [--quiet] [--max-age SECONDS | --if-changed]: rebuild a stale index, fetch trusted targets (not with --fast), refresh the git-ignored live documents; silent, never fails with --quiet',
  },
};
