// plangraph setup takeover [--from STEP] [--skip STEP] [--no-fetch] [--redo] [--json]: an existing project into the graph, in one resumable pipeline:
// detect, scan, census, history, docs, plans, fetch, links, rules, trace, history-reqs, identities, baseline, build, check, map, docs-build, report. Each step calls the function of its
// own command directly (no subprocess). A checkpoint is committed after each step in cache/takeover.json (0600) through one withTxn
// transaction; a failed step is recorded and the later steps that do not need it still run. A step with no input is skipped silently. The run
// ends with a deterministic gap report: every unknown listed, never guessed, and the questions only the owner can answer. The whole tracker
// history stays in cache/; only planned tickets become committed nodes. Prints codes and counts, never tracker or document text.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped, parseJsonl } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { withTxn } from '../../lib/store2/txn.ts';
import { runFiles, runKinds } from '../../lib/store2/batches.ts';
import { makeContext } from '../context.ts';
import { openStore } from '../../lib/planstore.ts';
import { loadExtras } from '../../lib/extras.ts';
import { identityQuestions as identityQuestionsOf, pairByActivity } from '../../lib/identity.ts';
import { readGitPeople, readGitActivity } from '../../lib/history/people.ts';
import { slugOf, globRe } from '../../lib/graph/repo.ts';
import { isShallow } from '../../lib/history/git.ts';
import { MAP_BUDGET } from '../../lib/digest.ts';
import { PlangraphError } from '../errors.ts';
import { checkFormat, readFormat, writeFormat, FormatError, FORMAT_VERSION } from '../../lib/store.ts';
import { wipeForRebuild } from './reset.ts';
import { migrateIfOlder, needsManualMigration } from '../../lib/migrate/auto.ts';
import { fenceBlock, identityMapOf, needBrain, usage, writeState } from './shared.ts';
import { openCounts } from '../../lib/openitems.ts';
import { requirementCounts } from '../../lib/flow/rtm.ts';
import { readConfig } from '../../lib/model.ts';
import { cloneIds, excludedFolders, workspaceRepos } from './workspace-repos.ts';
import { completeness, completenessLines } from './completeness.ts';
import { commands as moduleCmds } from './ingest-modules.ts';
import { commands as infraCmds } from './ingest-infra.ts';
import type { WorkspaceRepos } from './workspace-repos.ts';
import { readCensus, printCensus } from './census-io.ts';
import { summarize } from '../../lib/ingest/census.ts';
import type { CensusRow } from '../../lib/ingest/census.ts';
import { openConflicts } from './conflicts-io.ts';
import { readHistory } from './history-io.ts';
import { changedSince } from '../../lib/ingest/history.ts';
import { parseDecisionRows } from '../../lib/ingest/decisions.ts';
import { readDecisionFormat } from '../../lib/ingest/formats.ts';
import { commands as repoCmds } from './repo.ts';
import { commands as ingestCmds } from './ingest.ts';
import { commands as fetchCmds, accessHint } from './sync-fetch.ts';
import { commands as planCmds } from './plan.ts';
import { commands as queryCmds } from './queries.ts';
import { commands as docsBuildCmds } from './docs-build.ts';
import { commands as mapCmds } from './map.ts';
import { commands as integrationCmds } from './integrations.ts';
import { commands as auditCmds } from './audit.ts';
import type { PlanMatch } from './sync-fetch.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const STEPS = ['detect', 'scan', 'census', 'history', 'docs', 'plans', 'fetch', 'links', 'rules', 'trace', 'history-reqs', 'identities', 'baseline', 'build', 'check', 'map', 'docs-build', 'report'] as const;
type Step = (typeof STEPS)[number];
interface Checkpoint {
  version: 1; /** the step list the checkpoint was written for: a different one is a checkpoint of an older build */ steps?: string; done: string[]; failed: { step: string; reason: string }[]; questions: { id: string; text: string }[];
  /** steps that ran without their input (no network, a shallow clone, --no-fetch): done, but listed so the report can say why */
  skipped?: { step: string; reason: string }[];
  /** a fetch stopped at fetch.max_items or fetch.max_bytes */
  capped?: boolean;
}
const FILE = 'cache/takeover.json';
const NEEDS: Partial<Record<Step, Step>> = { links: 'scan', rules: 'plans', baseline: 'trace', 'history-reqs': 'docs', check: 'build', map: 'build', 'docs-build': 'build' };
/** The command a fetch skip reason carries (`...; run: <command>`), or null. */
const hintOf = (reason: string | undefined): string | null => { const i = reason?.indexOf('; run: ') ?? -1; return reason !== undefined && i >= 0 ? reason.slice(i + 7) : null; };

const SKIP = Symbol('skip');
/** Folders whose Markdown files are specifications: every file is read as a requirements document (a file with no criteria adds none). */
const SPEC_DIRS = ['docs/specs', 'docs/spec', 'docs/specifications'];
const MAX_REQ_DOCS = 200, MAX_PLANS = 300, MAX_DOC_ENTRIES = 200, RECENT_DAYS = 30;
/** The census role of a file the classifier gave a document kind, and the reader of that kind (null: indexed only, no reader in this build). */
const KIND_OF_ROLE: Partial<Record<CensusRow['role'], string>> = { spec: 'requirements', decision: 'decisions', register: 'openitems', errata: 'errata', rule: 'rules' };
/** Roles that are documents: a file here that is not mined is indexed only (counted in the gap report). */
const DOC_ROLES = ['doc', 'decision', 'errata', 'rule', 'source'];
const liveCensus = (ctx: Ctx): CensusRow[] | undefined => { try { const r = readCensus(ctx); return r ?? undefined; } catch { return undefined; } };
// biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing exits 0 (src/cli.ts), the registry's run type
type Outcome = void | { skip: string } | { note: string } | typeof SKIP;
type Opts = { from?: string; skip?: string[]; exclude?: string[]; plans?: boolean; 'no-fetch'?: boolean; redo?: boolean };
/** Test seam, never set by the shell: a throw from afterStep aborts the run exactly as a kill would (the checkpoint of the finished step is already on disk). */
type Hooks = { afterStep?: (step: string) => void; caps?: { docs?: number; plans?: number } };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const one = (e: unknown): string => oneLine(String((e as { message?: unknown } | null)?.message ?? e).split('\n')[0], 200);
const call = (cmds: CommandMap, name: string, ctx: Ctx, positionals: string[] = [], values: object = {}): Promise<number> => Promise.resolve((cmds[name] as unknown as { run: (c: Ctx, a: Args) => number | Promise<number> }).run(ctx, { values: values as Record<string, unknown>, positionals }));

const SIGNATURE = STEPS.join(',');
function readState(dir: string): Checkpoint {
  const empty: Checkpoint = { version: 1, done: [], failed: [], questions: [] };
  try {
    const j = JSON.parse(readCapped(path.join(dir, FILE), 1 << 20, { follow: false })) as Partial<Checkpoint>;
    if (j.version !== 1 || !Array.isArray(j.done) || !Array.isArray(j.failed) || !Array.isArray(j.questions)) return empty;
    const known = (x: unknown): x is string => typeof x === 'string' && (STEPS as readonly string[]).includes(x);
    let done = j.done.filter(known);
    const s: Checkpoint = { version: 1, done, failed: j.failed.filter((f) => known(f?.step) && typeof f?.reason === 'string'), questions: j.questions.filter((q) => typeof q?.id === 'string' && typeof q?.text === 'string') };
    if (j.steps !== SIGNATURE) { // written by another step list: what it did not run is missing, and `docs` and everything after the first missing step run again (a step that read before a new reader existed would otherwise stay done)
      const first = STEPS.findIndex((x) => !done.includes(x));
      done = done.filter((x) => x !== 'docs' && (first < 0 || STEPS.indexOf(x as Step) < first));
      s.done = done;
    }
    if (Array.isArray(j.skipped)) s.skipped = j.skipped.filter((f) => known(f?.step) && typeof f?.reason === 'string');
    if (j.capped === true) s.capped = true;
    return s;
  } catch { return empty; }
}
function saveCheckpoint(dir: string, s: Checkpoint): void {
  const norm: Checkpoint = { version: 1, steps: SIGNATURE, done: STEPS.filter((x) => s.done.includes(x)), failed: [...s.failed].sort((a, b) => cmp(a.step, b.step)), questions: [...s.questions].sort((a, b) => cmp(a.id, b.id)), ...(s.skipped?.length ? { skipped: [...s.skipped].sort((a, b) => cmp(a.step, b.step)) } : {}), ...(s.capped ? { capped: true } : {}) };
  const text = `${JSON.stringify(norm, null, 2)}\n`;
  const file = path.join(dir, FILE);
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { /* not written yet */ }
  withTxn(dir, (tx) => tx.write(FILE, text));
  fs.chmodSync(file, 0o600);
}

/** A context for one step: its own index handle (the build replaces the index file mid-run), output captured, the test seams carried over. */
function stepCtx(ctx: Ctx, lines: string[], errs: string[], data: unknown[]): Ctx & { [Symbol.dispose](): void } {
  const fresh = makeContext({ cwd: ctx.cwd ?? ctx.root, env: ctx.env, flags: ctx.flags, root: ctx.root, now: ctx.now, io: { out: (l) => { lines.push(l); }, err: (l) => { errs.push(l); }, data: (d) => { data.push(d); } } });
  return Object.assign(Object.create(null), fresh, { fetchDeps: (ctx as Ctx & { fetchDeps?: unknown }).fetchDeps, git: ctx.git }) as Ctx & { [Symbol.dispose](): void };
}

const isRepoDir = (p: string): boolean => { try { return !fs.lstatSync(p).isSymbolicLink() && fs.lstatSync(path.join(p, '.git')).isDirectory(); } catch { return false; } };
const mdIn = (dir: string, re: RegExp): string[] => { try { return fs.readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n)); } catch { return []; } };
const relOf = (ctx: Ctx, abs: string): string => path.relative(ctx.root, abs).split(path.sep).join('/');
const repoId = (ctx: Ctx): string => `repo:${slugOf(path.basename(ctx.root)) ?? 'self'}`;
const CODEOWNERS = ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'];
const hasCodeowners = (ctx: Ctx): boolean => CODEOWNERS.some((f) => { try { return fs.statSync(path.join(ctx.root, f)).isFile(); } catch { return false; } });

/** Tracker assignees seen in the observation cache (cache/*.jsonl), one per ref, sorted, and the assignee ref of each ticket key. Tracker text: only ever printed fenced. */
function observedAssignees(dir: string): { list: { ref: string; display: string }[]; keys: Map<string, string> } {
  const seen = new Map<string, string>(), keys = new Map<string, string>();
  let names: string[] = []; try { names = fs.readdirSync(path.join(dir, 'cache')).filter((n) => n.endsWith('.jsonl') && n !== 'git.jsonl').sort(); } catch { /* no cache */ }
  for (const n of names) {
    let text = ''; try { text = readCapped(path.join(dir, 'cache', n), 64 * 1024 * 1024, { follow: false }); } catch { continue; }
    let rows: Record<string, unknown>[] = []; try { rows = parseJsonl(text, `cache/${n}`, {}) as Record<string, unknown>[]; } catch { continue; }
    for (const r of rows) {
      const f = r.fields; const who = f && typeof f === 'object' && typeof (f as { assignee?: unknown }).assignee === 'string' ? (f as { assignee: string }).assignee.trim() : '';
      if (who && typeof r.sys === 'string') { seen.set(`${r.sys}:${who}`, who); if (typeof r.xid === 'string') keys.set(r.xid, `${r.sys}:${who}`); }
    }
  }
  return { list: [...seen].map(([ref, display]) => ({ ref, display })).sort((a, b) => cmp(a.ref, b.ref)), keys };
}
function identityQuestions(ctx: Ctx): { id: string; text: string }[] {
  const git = Object.entries(readGitPeople(ctx.dir)).map(([ref, display]) => ({ ref, display }));
  const seen = observedAssignees(ctx.dir);
  return identityQuestionsOf([...seen.list, ...git], openStore(ctx).readKind('person', { defaults: false }), identityMapOf(ctx), pairByActivity(readGitActivity(ctx.dir), seen.keys));
}

/** Rebuilds the census cache; a failure is recorded (skipped, step census) and the printed table is marked stale, never swallowed. */
async function refreshCensus(ctx: Ctx, state: Checkpoint, exclude: readonly string[] = []): Promise<boolean> {
  state.skipped = (state.skipped ?? []).filter((x) => !(x.step === 'census' && x.reason.startsWith('refresh failed')));
  try { must(await run(ctx, ingestCmds, 'ingest', ['census'], exclude.length ? { exclude } : {}), 'ingest census'); return true; }
  catch (e) { state.skipped.push({ step: 'census', reason: `refresh failed (${one(e)}): the census table may be stale` }); return false; }
}
type Ran = { code: number; lines: string[]; errs: string[]; data: unknown[] };
async function run(ctx: Ctx, cmds: CommandMap, name: string, positionals: string[] = [], values: object = {}): Promise<Ran> {
  const lines: string[] = [], errs: string[] = [], data: unknown[] = [];
  const sc = stepCtx(ctx, lines, errs, data);
  try {
    const code = await call(cmds, name, sc, positionals, values);
    for (const l of lines) if (/^BAD_CONFIG [a-z_]+(\.[a-z_]+)?$/.test(l)) ctx.io.out(l); // a bad config key is told to the owner, once per takeover (the commands print each key once per run)
    return { code, lines, errs, data };
  } finally { sc[Symbol.dispose]?.(); }
}
/** A failed command: the reason is the command and its exit code only; the last output line (it can hold repository text) rides in `detail` and is printed fenced. */
const must = (r: Ran, what: string): void => { if (r.code !== 0) throw Object.assign(new Error(`${what} exited ${r.code}`), { detail: oneLine(r.errs[0] ?? r.lines.at(-1) ?? '', 160) }); };

interface Run { ctx: Ctx; state: Checkpoint; opts: Opts }
type Body = (r: Run) => Promise<Outcome>;
const BODIES: Record<Step, Body> = {
  async detect({ ctx }) { must(await run(ctx, planCmds, 'setup init'), 'init'); },
  async scan({ ctx, state, opts }) {
    if (isRepoDir(ctx.root)) must(await run(ctx, repoCmds, 'repo', ['scan', ctx.root]), 'repo scan');
    if (opts.exclude?.length) { // one list for every step and every later run
      const file = path.join(ctx.dir, 'config.json'), cfg = readConfig(file) as Record<string, unknown>, all = [...new Set([...excludedFolders(ctx.dir), ...opts.exclude])].sort();
      writeState(ctx, file, `${JSON.stringify({ ...cfg, workspace: { ...(cfg.workspace as object | undefined), exclude: all } }, null, 2)}\n`);
    }
    const ws = (ctx as Ctx & { workspace?: WorkspaceRepos }).workspace ?? workspaceRepos(ctx.root, ctx.dir, opts.exclude ?? []);
    for (const [dir, id] of cloneIds(ws.repos)) {
      must(await run(ctx, repoCmds, 'repo', ['scan', dir], { id }), `repo scan ${relOf(ctx, dir)}`);
    }
    // a repository an earlier run (or version) recorded from a folder now excluded, or from the graph directory itself (a private repository in workspace mode), leaves the plan
    const gone = new Set(ws.excluded.flatMap((d) => [`repo:${slugOf(path.basename(d))}`, `repo:${slugOf(`${path.basename(path.dirname(d))}-${path.basename(d)}`)}`]));
    if (fs.existsSync(path.join(ctx.dir, '.git'))) gone.add(`repo:${slugOf(path.basename(ctx.dir))}`);
    for (const d of [ctx.root, ...ws.repos]) gone.delete(`repo:${slugOf(path.basename(d))}`);
    if (gone.size) {
      const store = openStore(ctx), rows = store.readKind('repo', { defaults: false }), kept = rows.filter((r) => !gone.has(String(r.id)));
      if (kept.length !== rows.length) store.writeKind('repo', kept, { precheck: true });
    }
    if (ws.repos.length) ctx.io.out(`repositories found below the project folder: ${ws.repos.length}: ${ws.repos.map((d) => oneLine(relOf(ctx, d), 80)).slice(0, 40).join(', ')}`);
    for (const d of ws.duplicates) (state.skipped ??= []).push({ step: 'scan', reason: `${oneLine(relOf(ctx, d.dir), 120)} is a second checkout of ${oneLine(relOf(ctx, d.of), 120)} (same origin): not read` });
    for (const d of ws.excluded) (state.skipped ??= []).push({ step: 'scan', reason: `${oneLine(relOf(ctx, d), 120)} excluded by --exclude` });
  },
  async census({ ctx, state, opts }) {
    const ex = opts.exclude?.length ? { exclude: opts.exclude } : {};
    must(await run(ctx, ingestCmds, 'ingest', ['census'], ex), 'ingest census');
    // First takeover: the classifier's guess becomes the `documents` key so the owner can correct it once. Never overwrites a key that exists.
    const file = path.join(ctx.dir, 'config.json'), cfg = readConfig(file), rows = liveCensus(ctx);
    if (!rows || 'documents' in cfg) return;
    const guess = rows.filter((r) => KIND_OF_ROLE[r.role] && !/[*?]/.test(r.path) && !r.path.startsWith('/') && !r.path.split('/').includes('..') && !r.path.includes('\\')).map((r) => ({ path: r.path, kind: KIND_OF_ROLE[r.role] as string }));
    if (!guess.length) return;
    if (guess.length > MAX_DOC_ENTRIES) { (state.skipped ??= []).push({ step: 'census', reason: `documents key not written: ${guess.length} classified files, over ${MAX_DOC_ENTRIES} entries` }); return; }
    writeState(ctx, file, `${JSON.stringify({ ...cfg, documents: guess }, null, 2)}\n`);
    must(await run(ctx, ingestCmds, 'ingest', ['census'], ex), 'ingest census'); // rebuilt with the key in place, so a re-run writes the same cache
  },
  async history({ ctx }) {
    if (isShallow(ctx.git)) return { skip: 'shallow clone' };
    must(await run(ctx, ingestCmds, 'ingest', ['git'], { repo: repoId(ctx) }), 'ingest git');
  },
  async docs({ ctx, state, opts }) {
    const hk = (ctx as Ctx & { takeoverHooks?: Hooks }).takeoverHooks?.caps, cap = hk?.docs ?? MAX_REQ_DOCS;
    const rows = state.done.includes('census') ? liveCensus(ctx) : undefined; // a census that did not finish in this run or an earlier one is not trusted
    const kind = (k: string): string[] => (rows ?? []).filter((r) => KIND_OF_ROLE[r.role] === k).map((r) => r.path).sort(cmp);
    let all: string[], decisions: string[] | undefined, registers: string[] = [], errata: string[] = [], regTables: string[] = [], adr = false;
    if (rows) { all = kind('requirements'); decisions = kind('decisions'); registers = kind('openitems'); errata = kind('errata'); regTables = registers.filter((f) => !errata.includes(f)); } // an errata table can sit in a register document: tables of the register files are read by content, candidate leads only in errata files
    else {
      (state.skipped ??= []).push({ step: 'docs', reason: 'no census: only the spec and ADR folders were read' }); // no census (it failed or was skipped): the spec folders and the ADR folders
      all = [...new Set([
        ...mdIn(path.join(ctx.root, 'docs', 'requirements'), /\.md$/i), ...mdIn(path.join(ctx.root, 'docs'), /^(requirements|prd)[^/]*\.md$/i), ...mdIn(ctx.root, /^(requirements|prd)[^/]*\.md$/i),
        ...SPEC_DIRS.flatMap((d) => mdIn(path.join(ctx.root, d), /\.md$/i)),
      ])].map((f) => relOf(ctx, f));
      adr = ['docs/adr', 'docs/decisions', 'doc/adr', 'adr'].some((d) => { try { return fs.statSync(path.join(ctx.root, d)).isDirectory(); } catch { return false; } });
    }
    // the requirement documents of the clones below the project folder (the census lists the project repository only)
    const clones = workspaceRepos(ctx.root, ctx.dir, opts.exclude ?? []).repos;
    for (const c of clones) all = [...new Set([...all, ...[...SPEC_DIRS.flatMap((d) => mdIn(path.join(c, d), /\.md$/i)), ...mdIn(path.join(c, 'docs', 'requirements'), /\.md$/i)].map((f) => relOf(ctx, f))])];
    const reqs = all.slice(0, cap);
    if (!reqs.length && !adr && !decisions?.length && !registers.length && !errata.length) return SKIP;
    // criteria first: decisions, register rows and errata link to them, so one run stores what a second run would
    // 2.7.1: prune semantics by default. A re-ingested document replaces the ref-less R-<6hex> nodes an older build stored for it (they become `dropped`), so the old
    // and the new scheme are never both live; the count is stated in the step line.
    const oldLive = (): number => openStore(ctx).readKind('requirement', { defaults: false }).filter((r) => r.ref === undefined && r.status !== 'dropped' && /^R-[0-9a-f]{6}$/.test(String(r.id))).length;
    const before = reqs.length ? oldLive() : 0;
    if (reqs.length) must(await run(ctx, ingestCmds, 'ingest', ['requirements', ...reqs], { prune: true }), 'ingest requirements');
    const pruned = reqs.length ? before - oldLive() : 0;
    if (adr) must(await run(ctx, ingestCmds, 'ingest', ['docs']), 'ingest docs');
    if (decisions?.length) { // by the classifier's kind, never by the content test: a decisions list with an ADR-like heading is still a list
      const dfmt = readDecisionFormat(ctx.config()).fmt, isList = (f: string): boolean => !f.split('/').slice(0, -1).some((d) => /^(adr|adrs)$/i.test(d)) && parseDecisionRows(readCapped(path.join(ctx.root, f), 1 << 20), dfmt).rows.length > 0;
      const lists = decisions.filter(isList), adrs = decisions.filter((f) => !lists.includes(f));
      if (adrs.length) must(await run(ctx, ingestCmds, 'ingest', ['docs', ...adrs], { as: 'adr' }), 'ingest docs');
      if (lists.length) must(await run(ctx, ingestCmds, 'ingest', ['docs', ...lists], { as: 'decisions-list' }), 'ingest docs');
    }
    if (registers.length) must(await run(ctx, ingestCmds, 'ingest', ['registers', ...registers]), 'ingest registers');
    if (errata.length) must(await run(ctx, ingestCmds, 'ingest', ['errata', ...errata]), 'ingest errata');
    if (regTables.length) must(await run(ctx, ingestCmds, 'ingest', ['errata', ...regTables], { as: 'tables' }), 'ingest errata');
    const lost = (rows ?? []).filter((r) => r.role === 'unaccounted').length;
    if (lost) (state.skipped ??= []).push({ step: 'docs', reason: `${lost} unaccounted file(s) not read (unreadable): plangraph ingest census` });
    if (all.length > reqs.length) (state.skipped ??= []).push({ step: 'docs', reason: `${all.length - reqs.length} more requirement document(s) not read (cap ${cap})` });
    if (pruned > 0) return { note: `pruned ${pruned} old-scheme requirement node(s)` };
  },
  async plans({ ctx, state, opts }) {
    const hk = (ctx as Ctx & { takeoverHooks?: Hooks }).takeoverHooks?.caps, cap = hk?.plans ?? MAX_PLANS;
    const all = [ctx.root, ...workspaceRepos(ctx.root, ctx.dir, opts.exclude ?? []).repos].flatMap((d) => mdIn(path.join(d, 'docs', 'superpowers', 'plans'), /\.md$/i)), plans = all.slice(0, cap);
    if (!plans.length) return SKIP;
    // a plan adopted from the tracker is the scope: saved documents (old and finished plans among them) widen it only when the owner says so
    const tracked = (): boolean => { const st = openStore(ctx); return st.readKind('ticket', { defaults: false }).some((t) => t.verdict_source === 'tracker-adopt') || st.readKind('xref', { defaults: false }).some((x) => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira'); };
    if (!opts.plans && tracked()) {
      const SP = await import('../../lib/integrations/superpowers.ts');
      const listed = plans.map((f) => { let n = 0; try { n = SP.parsePlan(SP.readSpFile(f, { max: SP.LIMITS.planBytes }), relOf(ctx, f)).tasks.length; } catch { /* no task headings */ } return { f: relOf(ctx, f), n }; }).filter((p) => p.n > 0);
      if (!listed.length) return SKIP;
      ctx.io.outBlock(fenceBlock('saved-plans', listed.slice(0, 15).map((p) => oneLine(`${p.f} (${p.n} tasks)`, 200))));
      return { skip: `${listed.length} saved plan(s) with ${listed.reduce((a, p) => a + p.n, 0)} task(s) not read: the plan's tasks follow the tracker; read them with plangraph setup takeover --redo --plans` };
    }
    let bad: string | undefined;
    for (const f of plans) {
      try { must(await run(ctx, integrationCmds, 'ingest plan', [relOf(ctx, f)]), 'sp-ingest'); } catch (e) {
        const why = one(e);
        // an overview or approval document in the plans folder is not a task plan: it is named and left as a document, and the other plans and the later steps go on
        if (/: no Task headings/.test(why)) (state.skipped ??= []).push({ step: 'plans', reason: `${why}: kept as a document, not read as a task plan` });
        else bad ??= why;
      }
    }
    const labels = await coverageLabelsOf(ctx, plans.map((f) => relOf(ctx, f)), all.length - plans.length);
    if (labels) ctx.io.out(labels);
    if (all.length > plans.length) (state.skipped ??= []).push({ step: 'plans', reason: `${all.length - plans.length} more plan(s) not read (cap ${cap})` });
    if (bad) throw new Error(bad);
  },
  async fetch(r) {
    if (r.opts['no-fetch']) return { skip: 'no-fetch' };
    const res = await run(r.ctx, fetchCmds, 'ingest fetch', [], { strict: true });
    if (res.lines.some((l) => l.startsWith('nothing to fetch'))) return { skip: 'no tracker configured' };
    const d = res.data[0] as { capped?: boolean; jira?: PlanMatch } | undefined;
    if (d?.capped) r.state.capped = true;
    if (res.code !== 0) {
      const nc = res.lines.findIndex((l) => l.startsWith('jira: not connected for this repository: ')); // the fetch printed the exact command on the next line (sync-fetch.ts accessHint)
      const said = nc >= 0 ? res.lines[nc + 1] : undefined;
      const h = said !== undefined && /^plangraph setup (?:connect jira --host <your-jira-host> --jql "<query>" --alias (?:<name>|[a-z][a-z0-9_-]{0,31})|doctor --fix --alias [a-z][a-z0-9_-]{0,31})$/.test(said) ? said
        : res.lines.some((l) => /not trusted yet|set jira\.tenant/.test(l)) ? accessHint(r.ctx) : null; // only when the fetch itself said trust or a connection is missing
      return { skip: h === null ? 'tracker not reachable or not trusted' : `tracker not reachable or not trusted; run: ${h}` }; }
    const m = d?.jira; // fetched issues are observations: the line says how many the plan holds, so a count is never read as tickets added
    if (m?.fetched) return { note: `jira ${m.fetched} fetched, ${m.matched} match a plan ticket, ${m.unmatched} not in the plan; the plan did not change; drift: plangraph check --drift` };
  },
  async links({ ctx, state }) {
    // every derivation that needs no new credential and writes inside the graph: product modules, ticket-to-repository links, infrastructure from the repository files; a failure is a gap, never a failed takeover. (The git and docs sources also write a coverage page into the workspace, so the table below names their command instead.)
    const derive: Array<[string, CommandMap, string, string[], object]> = [['ingest modules', moduleCmds, 'ingest modules', [], {}], ['record link repo --auto', repoCmds, 'repo', ['link'], { auto: true }], ['ingest infra', infraCmds, 'ingest infra', [], {}]];
    for (const [what, cmds, name, positionals, values] of derive) {
      if (name === 'ingest modules' && !isRepoDir(ctx.root) && !workspaceRepos(ctx.root, ctx.dir).repos.length) continue; // no repository to read
      try { const r = await run(ctx, cmds, name, positionals, values); if (r.code !== 0) (state.skipped ??= []).push({ step: 'links', reason: `${what} exited ${r.code}: ${oneLine(r.errs[0] ?? r.lines.at(-1) ?? '', 160)}` }); } catch (e) { (state.skipped ??= []).push({ step: 'links', reason: `${what}: ${one(e)}` }); }
    }
    const st = openStore(ctx), repos = st.readKind('repo', { defaults: false }).map((x) => String(x.id));
    if (!repos.length || !(st.readKind('ticket', { defaults: false }).length + st.readKind('ref', { defaults: false }).length)) return SKIP;
    // with clones below the folder every one is read; else the one repository the plan names
    const many = workspaceRepos(ctx.root, ctx.dir).repos.length > 0;
    const id = repos.includes(repoId(ctx)) ? repoId(ctx) : repos.length === 1 ? repos[0] : undefined;
    if (!many && !id) return SKIP;
    must(await run(ctx, ingestCmds, 'ingest', ['links'], many ? {} : { repo: id as string }), 'ingest links');
  },
  async trace({ ctx }) {
    const st = openStore(ctx);
    if (!st.readKind('requirement', { defaults: false }).some((r) => typeof r.ref === 'string')) return SKIP; // no criteria: nothing to link
    if (!st.readKind('ref', { defaults: false }).some((r) => Array.isArray(r.plans) && r.plans.length)) return SKIP; // no plan tasks
    const res = await run(ctx, ingestCmds, 'ingest', ['trace']);
    must(res, 'ingest trace');
    return { note: oneLine(res.lines[0] ?? 'traced', 200) };
  },
  async rules({ ctx, state }) {
    // after the plans and the tracker: a rule links to the tasks that touch the files it names (rules-io reads the ticket and ref rows); registers, errata and decisions link to criteria only
    const rows = state.done.includes('census') ? liveCensus(ctx) : undefined;
    const files = (rows ?? []).filter((r) => KIND_OF_ROLE[r.role] === 'rules').map((r) => r.path).sort(cmp);
    if (!files.length) return SKIP;
    must(await run(ctx, ingestCmds, 'ingest', ['rules', ...files]), 'ingest rules');
  },
  async 'history-reqs'({ ctx }) {
    if (isShallow(ctx.git)) return { skip: 'shallow clone' };
    if (!openStore(ctx).readKind('requirement', { defaults: false }).some((r) => typeof r.ref === 'string')) return { skip: 'no criteria' };
    const res = await run(ctx, ingestCmds, 'ingest', ['history-reqs']);
    must(res, 'ingest history-reqs');
  },
  async identities(r) {
    needBrain(r.ctx);
    const q = identityQuestions(r.ctx);
    r.state.questions = [...r.state.questions.filter((x) => !x.id.startsWith('identity:')), ...q];
    if (!q.length) return SKIP;
  },
  async build({ ctx, state, opts }) {
    must(await run(ctx, planCmds, 'maintain build'), 'build');
    if (state.done.includes('census')) await refreshCensus(ctx, state, opts.exclude); // the nodes written above are new paths and mentions: `check` compares the census with the tree
  },
  // check exits 1 when the plan breaks a rule: that is its answer about the plan, not a failed step (a crash or exit 2+ still is one)
  async check({ ctx }) {
    const r = await run(ctx, queryCmds, 'check');
    if (r.code !== 1) { must(r, 'check'); return; }
    const d = (r.data[0] ?? {}) as { violations?: number; overCap?: number; unplaced?: number; loopFree?: boolean; integrity?: unknown[]; store?: unknown[]; census?: { unaccounted?: number; added?: number; removed?: number; unreadable?: boolean } };
    const found = [[d.violations, 'strict-rule violation(s)'], [d.overCap, 'person-sprint(s) over capacity'], [d.unplaced, 'unplaced ticket(s)'], [d.integrity?.length, 'integrity finding(s)'], [d.store?.length, 'store problem(s)'], [d.census?.unaccounted, 'census file(s) unaccounted'], [(d.census?.added ?? 0) + (d.census?.removed ?? 0), 'census path(s) changed since the census']]
      .filter((x): x is [number, string] => typeof x[0] === 'number' && x[0] > 0).map(([n, t]) => `${n} ${t}`);
    if (d.loopFree === false) found.push('dependency loop');
    if (d.census?.unreadable) found.push('census cache unreadable');
    return { note: found.join(', ') || 'plan findings: run plangraph check' };
  },
  async map({ ctx }) {
    const res = await run(ctx, mapCmds, 'map');
    must(res, 'map');
    const tokens = Math.ceil(res.lines.join('\n').length / 4);
    if (tokens > MAP_BUDGET) throw new Error(`map is ${tokens} estimated tokens, over ${MAP_BUDGET}`);
  },
  // the requirement baseline: `record fingerprints --reqs` stamps the criteria each ticket satisfies as of this takeover on the refs rows without a
  // stamp (an existing stamp is never overwritten; audit freshness is untouched), so `check --stale --impact` can tell a later change apart.
  // Before `build`, so the index holds the stamps.
  async baseline({ ctx }) {
    if (!openStore(ctx).readKind('requirement', { defaults: false }).some((r) => typeof r.ref === 'string' && r.ref !== '')) return SKIP; // no criteria: nothing to stamp
    const res = await run(ctx, auditCmds, 'record fingerprints', [], { reqs: true });
    must(res, 'record fingerprints --reqs');
    const m = /^criteria stamp added to (\d+) ticket\(s\) at \S+ \(ref [^)]*\), (\d+) already stamped/.exec(res.lines[0] ?? '');
    return { note: `requirement baseline by record fingerprints --reqs: criteria stamp added to ${m ? m[1] : '?'} ticket(s), ${m ? m[2] : '?'} already stamped; audit freshness unchanged` };
  },
  async 'docs-build'({ ctx }) { must(await run(ctx, docsBuildCmds, 'docs build'), 'docs-build'); },
  async report() { /* printed by the command after the loop */ },
};

// `requirements.coverage_labels` (2.4.0). Without the key `ingest trace` reads only the bold `**Covers:**`, `**Serves:**` and `**Spec:**`, so a
// project whose plans write the plain forms (`Spec CA1, CA2.`, `Covers: CA1`) loses that coverage on a zero-config takeover. After the plans
// are ingested, the task-body lines of every plan are counted per default label word: the plain form, then a first ref that is a stored
// criterion's ref (the requirements are ingested by the docs step; with no criteria nothing is counted), and without a colon a ref list that
// ends by structure (lib/integrations/superpowers.ts); indented code is not counted. A word with at least PLAIN_MIN such lines is evidence of a
// habit. A configured list replaces the defaults, so the list written holds exactly the detected words and the default words whose bold form the
// plans use (their bold lines keep working): from then on the plain forms are read only for those words. One or two lines of a word are only
// reported. Written through the same writer as the `documents` key (an unreadable or invalid config.json is never written). A list the owner set
// is never changed: a word it lacks is suggested in one line. A second run finds every word configured and prints nothing.
const PLAIN_MIN = 3;
async function coverageLabelsOf(ctx: Ctx, plans: readonly string[], cut: number): Promise<string | null> {
  const file = path.join(ctx.dir, 'config.json');
  let cfg: Record<string, unknown>;
  try { cfg = readConfig(file) as Record<string, unknown>; } catch (e) { return `coverage_labels: not checked (config.json: ${oneLine((e as { code?: unknown }).code ?? 'unreadable', 40)})`; } // readConfig throws a coded IngestError
  const SP = await import('../../lib/integrations/superpowers.ts'), { assertInside } = await import('../../lib/fsafe.ts');
  const rq = cfg.requirements, sec = rq !== null && typeof rq === 'object' && !Array.isArray(rq) ? rq as Record<string, unknown> : undefined;
  const notObject = rq !== undefined && sec === undefined; // `requirements` is a string, a number, a list or null: never written
  const set = notObject || sec?.coverage_labels !== undefined; // the owner's list: never written
  const mine = sec?.coverage_labels !== undefined ? SP.coverageLabels(sec.coverage_labels).labels : [];
  const probe = SP.DEFAULT_COVERAGE_LABELS.filter((w) => !mine.some((m) => m.toLowerCase() === w.toLowerCase()));
  if (!probe.length) return null;
  const known = new Set(openStore(ctx).readKind('requirement', { defaults: false }).filter((r) => typeof r.ref === 'string' && r.status !== 'dropped' && r.scope !== 'cross-cutting').map((r) => r.ref as string));
  if (!known.size) return null; // no stored criteria: no line can name one, nothing is counted
  const idPattern = typeof sec?.id_pattern === 'string' ? sec.id_pattern : undefined;
  const opts = { ...(idPattern !== undefined ? { idPattern } : {}), ...(mine.length ? { coverageLabels: mine } : {}), ...(set ? {} : { boldLabels: SP.DEFAULT_COVERAGE_LABELS }), plainProbe: probe, probeRefs: known };
  const lines = new Map<string, number>(), inPlans = new Map<string, Set<string>>(), bold = new Map<string, number>();
  for (const rel of plans) {
    let parsed: ReturnType<typeof SP.parsePlan>;
    try { parsed = SP.parsePlan(SP.readSpFile(assertInside(ctx.root, path.join(ctx.root, rel)), { max: SP.LIMITS.planBytes }), rel, opts); } catch { continue; } // a plan that does not parse was reported by its ingest
    for (const [w, n] of Object.entries(parsed.plainLabels ?? {})) if (n > 0) { lines.set(w, (lines.get(w) ?? 0) + n); inPlans.set(w, (inPlans.get(w) ?? new Set<string>()).add(rel)); }
    for (const [w, n] of Object.entries(parsed.boldLabels ?? {})) if (n > 0) bold.set(w, (bold.get(w) ?? 0) + n);
  }
  const seen = probe.filter((w) => lines.has(w)), found = seen.filter((w) => (lines.get(w) as number) >= PLAIN_MIN);
  const tail = cut ? `; the ${cut} plan(s) past the cap were not read` : '';
  if (!seen.length) return cut ? `coverage_labels: no plain label line in the first ${plans.length} plan(s)${tail}` : null;
  const per = (ws: string[]): string => ws.map((w) => `${w} ${lines.get(w) as number} in ${(inPlans.get(w) as Set<string>).size} plan(s)`).join(', '); // per word: lines, plans
  if (!found.length) return `coverage_labels: not written (plain lines ${per(seen)}: under the ${PLAIN_MIN} needed per word; check they are coverage, then add the list yourself)${tail}`;
  if (notObject) return `coverage_labels: suggest [${found.join(', ')}] (plain lines ${per(found)}): requirements in config.json is ${rq === null ? 'null' : Array.isArray(rq) ? 'a list' : `a ${typeof rq}`}, not an object, so nothing was written${tail}`;
  if (set) return `coverage_labels: suggest [${found.join(', ')}] (plain lines ${per(found)}): add ${found.length === 1 ? 'it' : 'them'} to requirements.coverage_labels in config.json (a list you set is never changed)${tail}`;
  const list = SP.DEFAULT_COVERAGE_LABELS.filter((w) => found.includes(w) || bold.has(w)), boldOnly = list.filter((w) => !found.includes(w));
  writeState(ctx, file, `${JSON.stringify({ ...cfg, requirements: { ...(sec ?? {}), coverage_labels: list } }, null, 2)}\n`);
  return `coverage_labels: wrote [${list.join(', ')}] (plain lines ${per(found)}${boldOnly.length ? `; ${boldOnly.map((w) => `${w} for its ${bold.get(w) as number} bold line(s)`).join(', ')}` : ''}); plain forms are now read ONLY for: ${list.join(', ')}${tail}`;
}

/** Counts only, no document text: what the reading of the documents left over. */
interface Counts { unaccounted: number; notMined: [string, number][]; errata: number; leads: number; openRegister: number; openAll: number; recentCriteria: number }
function countsOf(ctx: Ctx, rows: readonly CensusRow[] | undefined): Counts {
  const by = new Map<string, number>(); let unaccounted = 0;
  for (const r of rows ?? []) { if (r.role === 'unaccounted') unaccounted++; else if (DOC_ROLES.includes(r.role) && !r.mined) by.set(r.role, (by.get(r.role) ?? 0) + 1); }
  const notMined = [...by].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, 5);
  let errata = 0, leads = 0, openRegister = 0, openAll = 0, recentCriteria = 0;
  try { for (const n of openConflicts(ctx)) { if (n.origin === 'erratum') errata++; else leads++; } } catch { /* unreadable nodes: `check` reports them */ }
  try { const c = openCounts(openStore(ctx).readKind('openitem', { defaults: false }) as { kind?: unknown; status?: string | null }[]); openRegister = c.register; openAll = c.open; } catch { /* no store */ }
  try {
    const h = readHistory(ctx), since = new Date(ctx.now().getTime() - RECENT_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    if (h) for (const sp of Object.values(h.specs)) recentCriteria += changedSince(sp.criteria, since).length;
  } catch { /* no history cache */ }
  return { unaccounted, notMined, errata, leads, openRegister, openAll, recentCriteria };
}

/** Every unknown, one line each, sorted: nothing here is guessed. */
function gapReport(ctx: Ctx, state: Checkpoint, c: Counts): string[] {
  const gaps: string[] = [];
  if (c.notMined.length) gaps.push(`documents indexed but not mined: ${c.notMined.map(([r, n]) => `${r} ${n}`).join(', ')}`);
  if (c.errata) gaps.push(`errata corrections open: ${c.errata}`);
  if (c.leads) gaps.push(`possible conflicts to review: ${c.leads}`);
  for (const k of state.skipped ?? []) if (k.step !== 'fetch' && k.step !== 'history' && k.reason !== 'shallow clone') gaps.push(`${k.step}: ${oneLine(k.reason, 200)}`); // caps, a documents key not written, a stale census: every cut is listed
  if (c.openRegister) gaps.push(`open register items: ${c.openRegister}${c.openAll > c.openRegister ? ` (of ${c.openAll} open items; plangraph record open-item lists all of them)` : ''}`);
  if (c.recentCriteria) gaps.push(`criteria changed in the last ${RECENT_DAYS} days: ${c.recentCriteria}`);
  if (c.unaccounted) gaps.push(`unaccounted files: ${c.unaccounted}`);
  if (!hasCodeowners(ctx)) gaps.push('no CODEOWNERS');
  const sk = (s: string): string | undefined => state.skipped?.find((x) => x.step === s)?.reason;
  const cfg = ctx.config() as { fetch?: unknown; jira?: { jql?: unknown; tenant?: unknown } };
  // A Jira target is a query or an alias: `setup connect` commits only `"tenant"` (the query lives in the alias, in the user's registry).
  const targets = cfg.fetch && typeof cfg.fetch === 'object' && Object.keys(cfg.fetch).length > 0 || (typeof cfg.jira?.jql === 'string' && cfg.jira.jql.trim() !== '') || (typeof cfg.jira?.tenant === 'string' && cfg.jira.tenant !== '');
  const hint = hintOf(sk('fetch'));
  if (!targets || sk('fetch')) gaps.push(sk('fetch') === 'no-fetch' ? 'no tracker access (fetch skipped by --no-fetch)' : hint === null ? 'no tracker access' : `no tracker access; run: ${hint}`);
  if (isShallow(ctx.git)) gaps.push('shallow clone');
  if (state.capped) gaps.push('tracker history beyond the fetch caps');
  let x: ReturnType<typeof loadExtras> | undefined;
  try { x = loadExtras(ctx); } catch { /* an unreadable plan is a failed step, listed below */ }
  if (x) {
    const unmapped = x.modules.filter((m) => m.authors.some((a) => a.person === 'other')).length;
    if (unmapped) gaps.push(`unmapped authors: ${unmapped} module(s) with commits by authors that map to no person`);
    const open = requirementCounts(x.requirements).byState.find(([st]) => st === 'orphan')?.[1] ?? 0; // the orphan count `status` and `flow status` print
    if (open) gaps.push(`requirements without tasks: ${open}`);
    let files: string[] = []; try { files = ctx.git('ls-files').split('\n').filter(Boolean); } catch { /* no repository */ }
    const reqIds = new Set(x.requirements.map((q) => q.id)); // a decision that `affects` a criterion (ingest docs) is not a file glob
    const dangling = x.decisions.filter((d) => d.affects.some((g) => { if (reqIds.has(g)) return false; try { const re = globRe(g); return !files.some((f) => re.test(f)); } catch { return true; } })).length;
    if (dangling) gaps.push(`decisions with dangling affects: ${dangling}`);
  }
  try {
    const store = openStore(ctx), known = new Set(store.readKind('person', { defaults: false }).flatMap((p) => [p.id, p.name].filter((n): n is string => typeof n === 'string' && n !== '')));
    const owners = new Set<string>();
    for (const r of store.readKind('schedule', { defaults: false })) if ((r.version ?? 'current') === 'current' && typeof r.owner === 'string' && r.owner !== '' && !known.has(r.owner)) owners.add(r.owner);
    if (owners.size) gaps.push(`schedule owners without a person node: ${owners.size}; plangraph record link person --from-owners adds them`);
  } catch { /* an unreadable plan is a failed step, listed below */ }
  for (const f of state.failed) gaps.push(`step ${f.step} failed: ${oneLine(f.reason, 160)}`);
  return [...new Set(gaps)].sort(cmp);
}

/** The refusal for the store lock another run holds (lib/store.ts acquireLock throws a plain Error), or null when `e` is something else. */
function lockHeld(e: unknown): PlangraphError | null {
  const m = e instanceof Error ? /^could not take lock [\w.-]+: locked(?: by pid (\d+))?$/.exec(e.message) : null;
  return m ? new PlangraphError('REFUSED', `another plangraph run holds the lock${m[1] ? ` (pid ${m[1]})` : ''}: wait for it`, { cause: e }) : null;
}

/** The run files (runs/<kind>/<yyyy-mm>/<h8>.jsonl) that exist before the takeover, with their rows: a step that rewrites a run kind replaces
 *  its file by one named after the new content, so a committed file can vanish. Each step's line says how many it pruned and whether any row
 *  was dropped, so the deletion in `git status` is explained, never silent. */
type RunSnap = Map<string, { kind: string; rows: string[] }>;
function snapRuns(dir: string): RunSnap {
  const m: RunSnap = new Map();
  for (const k of runKinds(dir)) for (const f of runFiles(dir, k)) m.set(f.rel, { kind: k, rows: f.rows.map((r) => JSON.stringify(r.row)) });
  return m;
}
const RUN_NOUN: Readonly<Record<string, string>> = { findings: 'finding', learnings: 'learning', evidence: 'evidence' };
function prunedRuns(dir: string, snap: RunSnap): string[] {
  const gone = [...snap.keys()].filter((rel) => !fs.existsSync(path.join(dir, rel)));
  if (!gone.length) return [];
  const byKind = new Map<string, string[]>();
  for (const rel of gone) { const k = (snap.get(rel) as { kind: string }).kind; byKind.set(k, [...(byKind.get(k) ?? []), rel]); }
  const notes: string[] = [];
  for (const [k, rels] of [...byKind].sort((a, b) => cmp(a[0], b[0]))) {
    const now = new Set(runFiles(dir, k).flatMap((f) => f.rows.map((r) => JSON.stringify(r.row))));
    const dropped = rels.reduce((n, rel) => n + (snap.get(rel) as { rows: string[] }).rows.filter((r) => !now.has(r)).length, 0);
    notes.push(`pruned ${rels.length} ${RUN_NOUN[k] ?? k} file(s), ${dropped ? `${dropped} row(s) dropped` : 'superseded: every row is in the current file'}`);
    for (const rel of rels) snap.delete(rel);
  }
  return notes;
}

/** Another run holding the store lock is a refusal (exit 4, wait for it), never an internal error. */
async function takeover(ctx: Ctx, args: Args<Opts>): Promise<number> {
  try { return await takeoverRun(ctx, args); } catch (e) { throw lockHeld(e) ?? e; }
}

async function takeoverRun(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const { from, skip = [], 'no-fetch': noFetch, redo } = args.values;
  if (args.positionals.length !== 0) throw usage('usage: plangraph setup takeover [--from STEP] [--skip STEP] [--no-fetch] [--redo]');
  if (redo && from !== undefined) throw usage('--redo runs every step, so --from has nothing to select');
  const known = (s: string): boolean => (STEPS as readonly string[]).includes(s);
  if (from !== undefined && !known(from)) throw usage(`--from: one of ${STEPS.join(' ')}`);
  for (const s of skip) if (!known(s)) throw usage(`--skip: one of ${STEPS.join(' ')}`);
  const hooks = (ctx as Ctx & { takeoverHooks?: Hooks }).takeoverHooks;
  const say = (l: string): void => ctx.io.out(l);
  if (!fs.existsSync(ctx.dir)) { // 2.10.0: no graph directory yet: the init step runs first (the function `setup init` runs, no second path) and the run says so as its first line
    const init = await run(ctx, planCmds, 'setup init');
    if (init.code !== 0) throw new PlangraphError('DATA', `could not initialise the graph directory: init exited ${init.code}`, { hint: 'run `plangraph setup init` and read its error' });
    say('no graph directory: initialised one');
  } else { // a graph the registered steps can convert is migrated in place and keeps everything (schedules, people, story points, links); only a format below the oldest migratable one is rebuilt from its sources; a newer or damaged one is refused as every other command does
    if (needsManualMigration(ctx.dir)) throw new PlangraphError('REFUSED', 'this graph needs a migration that removes stored data, so takeover will not run it and will not rebuild the graph', { hint: 'run `plangraph maintain migrate --dry-run`, then `plangraph maintain migrate`' });
    const m = await migrateIfOlder(ctx.dir);
    if (m) say(`data format ${m.from} is older than the format ${m.to}: migrated the graph in place, nothing was removed (restore point: ${m.backup ?? 'none'})`);
    try { checkFormat(ctx.dir); } catch (e) {
      if (!(e instanceof FormatError)) throw e;
      if (e.code !== 'TOO_OLD') throw new PlangraphError('DATA', e.message, { cause: e });
      const was = readFormat(ctx.dir).format_version;
      wipeForRebuild(ctx);
      writeFormat(ctx.dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
      say(`data format ${was} is older than the format ${FORMAT_VERSION}: rebuilt the graph from its sources`);
    }
  }
  fs.mkdirSync(ctx.dir, { recursive: true });
  const state = readState(ctx.dir);
  const finishedAt = ((): string | undefined => { try { return fs.statSync(path.join(ctx.dir, FILE)).mtime.toISOString().replace(/\.\d{3}Z$/, 'Z'); } catch { return undefined; } })();
  if (redo) { state.done = []; state.failed = []; delete state.skipped; delete state.capped; } // every step runs again; the questions are recomputed below
  const firstUndone = STEPS.findIndex((s) => !state.done.includes(s));
  const start = from !== undefined ? STEPS.indexOf(from as Step) : firstUndone === -1 ? STEPS.length : firstUndone;
  const failedNow = new Set<string>();
  const runsBefore = snapRuns(ctx.dir);
  if (!redo && from === undefined && firstUndone === -1) { // 2.7.1: nothing to run. Say so first, and refresh what a finished run left behind (the identity questions follow the people recorded since)
    say(`takeover: all steps done at ${finishedAt ?? 'an unknown time'}; use --from STEP or --redo to run again`);
    needBrain(ctx);
    state.questions = [...state.questions.filter((x) => !x.id.startsWith('identity:')), ...identityQuestions(ctx)];
  }
  for (const step of STEPS.slice(start)) {
    if (skip.includes(step) || (from === undefined && state.done.includes(step))) continue;
    if (step === 'report') continue; // the report is always printed, below
    ctx.io.err(`step ${STEPS.indexOf(step) + 1} of ${STEPS.length}: ${step}`); // progress on stderr: a takeover over a large clone runs for minutes, and the stdout report keeps its lines under the output cap
    state.done = state.done.filter((s) => s !== step); state.failed = state.failed.filter((f) => f.step !== step); if (state.skipped) state.skipped = state.skipped.filter((f) => f.step !== step);
    const need = NEEDS[step];
    let line: string, detail = '';
    if (need !== undefined && (failedNow.has(need) || state.failed.some((f) => f.step === need))) {
      state.failed.push({ step, reason: `needs ${need}` }); failedNow.add(step); line = `${step}: failed (needs ${need})`;
    } else {
      try {
        const out = await BODIES[step]({ ctx, state, opts: { ...(noFetch ? { 'no-fetch': true } : {}), ...(args.values.exclude?.length ? { exclude: args.values.exclude } : {}), ...(args.values.plans ? { plans: true } : {}) } });
        state.done.push(step);
        if (out && out !== SKIP && 'skip' in out) { (state.skipped ??= []).push({ step, reason: out.skip }); line = `${step}: skipped (${out.skip})`; } else if (out && out !== SKIP) line = `${step}: ok (${out.note})`; else line = out === SKIP ? '' : `${step}: ok`;
      } catch (e) {
        if (lockHeld(e) !== null) throw e; // another run holds the store lock: not a failed step (the checkpoint needs that lock too); takeover() refuses it
        state.failed.push({ step, reason: one(e) }); failedNow.add(step); line = `${step}: failed (${one(e)})`; const d = (e as { detail?: unknown } | null)?.detail; if (typeof d === 'string' && d) detail = d; }
    }
    const pruned = prunedRuns(ctx.dir, runsBefore);
    if (pruned.length) line = !line ? `${step}: ok (${pruned.join('; ')})` : line.endsWith(')') ? `${line.slice(0, -1)}; ${pruned.join('; ')})` : `${line} (${pruned.join('; ')})`;
    saveCheckpoint(ctx.dir, state);
    if (line) say(line);
    if (detail) ctx.io.outBlock(fenceBlock('takeover-failure', [`${step}: ${oneLine(detail, 160)}`])); // output of the failed command: repository text, fenced
    hooks?.afterStep?.(step);
  }
  // the report: gaps and owner questions, computed from the files as they are now
  { const bad = state.failed.filter((f) => f.step !== 'report'); if (bad.length) say(`takeover: ${bad.length} step(s) failed: ${bad.map((x) => x.step).join(', ')}; fix them and run it again`); } // before the long report, so the capped output keeps it
  const fresh = !state.done.includes('census') || await refreshCensus(ctx, state, args.values.exclude); // after docs-build: the table and `check` see the finished tree
  if (!fresh) say('census: stale (the final refresh failed)');
  const rows = liveCensus(ctx), counts = countsOf(ctx, rows);
  if (rows) printCensus(ctx, rows, false); // the census table (files per role, mined or indexed only) and `unaccounted: N`
  const gaps = gapReport(ctx, state, counts);
  const base = state.questions.filter((q) => q.id !== 'tracker-access' && q.id !== 'conflicts');
  const needTracker = gaps.some((g) => g.startsWith('no tracker access'));
  const hint = needTracker ? hintOf(state.skipped?.find((x) => x.step === 'fetch')?.reason) : null;
  state.questions = [...base, ...(needTracker ? [{ id: 'tracker-access', text: `give the plugin tracker access: name the targets in config.json, trust them with \`plangraph setup trust\`, and sign in to gh or the Atlassian tenant${hint === null ? '' : `; have Claude run \`${hint}\``}` }] : []), ...(counts.errata || counts.leads ? [{ id: 'conflicts', text: `${counts.errata} errata correction(s) to apply to the plan and ${counts.leads} possible conflict(s) to review (leads, not facts): plangraph status --findings conflict` }] : [])];
  state.failed = state.failed.filter((f) => f.step !== 'report');
  if (!state.done.includes('report') && !state.failed.length) state.done.push('report');
  saveCheckpoint(ctx.dir, state);
  const layers = completeness(ctx);
  for (const line of completenessLines(layers)) say(line);
  say(`gaps: ${gaps.length}`);
  for (const g of gaps) say(`- ${g}`);
  say(`questions: ${state.questions.length}`);
  if (state.questions.length) ctx.io.outBlock(fenceBlock('takeover-questions', [...state.questions].sort((a, b) => cmp(a.id, b.id)).map((q) => `${q.id}: ${q.text}`)));
  ctx.io.data?.({ census: rows ? summarize(rows).byRole : {}, counts, layers, done: state.done, failed: state.failed, skipped: state.skipped ?? [], gaps, questions: [...state.questions].sort((a, b) => cmp(a.id, b.id)) }, { next: [] });
  if (state.failed.length) return 1; // the failure line was printed before the report (the output cap would cut it from the end); a run that left steps undone is not an ok
  return 0;
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  'setup takeover': {
    run: takeover as never, positionals: [0, 0], writes: 'text', guard: 'none', // the format check is in takeoverRun: an older graph is rebuilt here, a newer or damaged one refused
    options: { from: { type: 'string' }, skip: { type: 'string', multiple: true }, exclude: { type: 'string', multiple: true, missing: '--exclude needs a folder (relative to the project folder) whose repositories are left out' }, 'no-fetch': B, plans: B, redo: B },
    summary: '[--from STEP] [--skip STEP] [--no-fetch] [--redo]: resumable pipeline (detect, scan, census, history, docs, plans, fetch, links, rules, trace, history-reqs, identities, baseline, build, check, map, docs-build, report) with checkpoints in cache/takeover.json (a finished run says so and runs nothing: --from STEP or --redo run again) and a gap report of every unknown plus the questions only the owner can answer',
  },
};
