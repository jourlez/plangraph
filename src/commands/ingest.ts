// plangraph ingest git [--repo ID] [--since DAYS] [--full]: mine git history into cache/git.jsonl (module facts) and cache/git.cursor,
// both 0600 and git-ignored caches. ingest links [--repo ID]: touches links from commit messages and pull request observations. ingest docs
// [PATH...] and ingest requirements DOC [--prune]: decision and requirement nodes from documents. ingest trace [--dry-run]: satisfies links
// (why coverage) from plan task coverage to requirement criteria. ingest census: a role per file into cache/census.json. The one writer command of ingest: every subcommand writes (trace --dry-run
// does not; --dry-run is refused for every other subcommand). Prints summary lines and codes, never history or document text; a path or key
// that comes from data or a document name is printed inside a fence.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped, parseJsonl } from '../../lib/jsonl.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { specSourced } from '../../lib/spec/source.ts';
import { needBrain, usage, identityMapOf } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Node } from '../../lib/store2/pg.ts';

type Opts = { as?: string; repo?: string; spec?: string; since?: number; full?: boolean; prune?: boolean; 'dry-run'?: boolean; strict?: boolean; exclude?: string[]; verbose?: boolean; json?: boolean }; // verbose and json: the global options
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const MAX_DOC_READ = 1024 * 1024;
const MAX_LINES = 20;
const SHIFTED_SHOWN = 5; // REF_SHIFTED lines per document; the rest are counted
const DOC_DIRS = ['docs/adr', 'docs/decisions', 'doc/adr', 'adr'];

async function git(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const { repo, since, full } = args.values;
  if (args.positionals.length !== 1) throw usage('usage: plangraph ingest git [--repo ID] [--since DAYS] [--full]');
  if (repo !== undefined && !REPO_ID.test(repo)) throw usage('--repo: an id of letters, digits and . _ : - (at most 64)');
  needBrain(ctx);
  const { ingestGit } = await import('../../lib/history/git.ts'); // loaded on first use: the miner is not on the start-up path
  const { pseudonymKey } = await import('../../lib/history/key.ts');
  const pk = pseudonymKey(ctx.env); // the key behind the author refs; a run-only key is explained once
  if (pk.note !== null) ctx.io.err(`warning: ${pk.note}`);
  const res = await ingestGit(ctx, { ...(repo !== undefined ? { repo } : {}), ...(since !== undefined ? { since } : {}), ...(full ? { full: true } : {}), identity: identityMapOf(ctx), key: pk.key });
  ctx.io.out(`ingested ${res.written} modules from ${res.commits} commits (${res.incremental ? 'incremental' : since !== undefined ? `since ${res.windowDays} days` : 'full'})`);
  return 0;
}

// ---- links ----
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const sorted = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const slugOfName = (n: string): string => n.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

async function links(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length !== 1) throw usage('usage: plangraph ingest links [--repo ID]');
  const { repo } = args.values;
  if (repo !== undefined && !REPO_ID.test(repo)) throw usage('--repo: an id of letters, digits and . _ : - (at most 64)');
  needBrain(ctx);
  const store = openStore(ctx);
  const repos = store.readKind('repo', { defaults: false }).map((r) => ({ id: str(r.id), github: Array.isArray(r.github) ? r.github.filter((g): g is string => typeof g === 'string') : [] })).filter((r) => r.id);
  const tickets = new Set([...store.readKind('ticket', { defaults: false }), ...store.readKind('ref', { defaults: false })].map((t) => str(t.key)).filter(Boolean));
  const want = repo === undefined ? undefined : repo.startsWith('repo:') ? repo : `repo:${repo}`;
  const slug = path.basename(ctx.root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  // no --repo: every clone below the project folder (and the project repository) is read, each under its own id
  const { workspaceRepos, cloneIds } = await import('./workspace-repos.ts');
  const clones = want === undefined ? [...cloneIds(workspaceRepos(ctx.root, ctx.dir).repos)].map(([dir, id]) => ({ dir, id: `repo:${slugOfName(id)}` })).filter((c) => repos.some((r) => r.id === c.id)) : [];
  const own = want ?? (repos.length === 1 ? repos[0]?.id : repos.find((r) => r.id === `repo:${slug}`)?.id);
  const target = own ?? clones[0]?.id;
  if (!target) throw usage(repos.length ? 'several repositories in repos.jsonl: name one with --repo ID' : 'no repository in repos.jsonl: run `plangraph ingest repos` first, or name one with --repo ID');
  if (!repos.some((r) => r.id === target)) throw usage(`unknown repository ${oneLine(target, 80)}: not in repos.jsonl`);

  const cfg = ctx.config() as { project_keys?: unknown; history?: { window_days?: unknown } };
  const fromCfg = Array.isArray(cfg.project_keys) ? cfg.project_keys.filter((k): k is string => typeof k === 'string') : [];
  // A tracker key (PRJ-123) cited in a commit is a plan task through the xref that names it (the lowest plan key wins, as resolveKey does); its prefix is a key prefix too.
  const tracked = new Map<string, string>();
  for (const x of store.readKind('xref', { defaults: false })) {
    const id = str(x.id), xid = str(x.xid);
    if (x.type !== 'ticket' || !id || !xid || !tickets.has(id)) continue;
    const o = tracked.get(xid);
    if (o === undefined || id < o) tracked.set(xid, id);
  }
  const keys = new Set([...(fromCfg.length ? fromCfg : [...tickets].map((k) => k.replace(/-\d+$/, ''))), ...[...tracked.keys()].map((k) => k.replace(/-\d+$/, ''))]);
  const win = Number.isSafeInteger(cfg.history?.window_days) && (cfg.history?.window_days as number) > 0 ? (cfg.history?.window_days as number) : 365;

  const { readLinkCommits } = await import('../../lib/history/git.ts');
  const { linkTickets } = await import('../../lib/history/link.ts');
  const { obsProblem } = await import('../../lib/graph/provider.ts');
  const since = new Date(ctx.now().getTime() - win * 86400000);
  const sources = [...(own !== undefined || !clones.length ? [{ dir: ctx.root, id: target }] : []), ...clones.filter((c) => c.id !== own)];
  const commits: Array<Awaited<ReturnType<typeof readLinkCommits>>[number] & { repo: string }> = [];
  for (const src of sources) for (const c of await readLinkCommits({ root: src.dir }, { since })) commits.push({ ...c, repo: src.id });
  const prs: Array<{ number: number; repo?: string; branch?: string; title?: string; body?: string; merged?: boolean }> = [];
  const gh = path.join(ctx.dir, 'cache', 'github.jsonl');
  let ghText = ''; try { ghText = readCapped(gh, 64 * 1024 * 1024, { follow: false }); } catch { /* no cache yet */ }
  const prRepo = new Map<number, string>();
  for (const r of parseJsonl(ghText, 'cache/github.jsonl', { validate: obsProblem })) {
    if (r.type !== 'x-github.pr') continue;
    const m = /^([^#]+)#(\d+)$/.exec(str(r.xid)), f = (r.fields ?? {}) as Record<string, unknown>;
    if (!m) continue;
    const number = Number(m[2]), own = repos.find((x) => x.github.includes(m[1] as string))?.id;
    prRepo.set(number, own ?? target);
    prs.push({ number, repo: own ?? target, branch: str(f.branch), title: str(f.title), ...(typeof f.body === 'string' ? { body: f.body } : {}), merged: f.state === 'merged' });
  }
  const res = linkTickets(commits, prs, keys, { repo: target });

  const old = store.readKind('link', { defaults: false });
  const has = (from: string, to: string): boolean => old.some((l) => l.rel === 'touches' && l.from === from && l.to === to);
  const add = [] as Array<Record<string, unknown>>;
  let unknown = 0, already = 0;
  const planKey = (k: string): string | undefined => (tickets.has(k) ? k : tracked.get(k));
  for (const l of res.links) {
    const key = planKey(l.key);
    if (key === undefined) { unknown++; continue; }
    if (has(key, l.repo) || add.some((a) => a.from === key && a.to === l.repo)) { already++; continue; }
    const why = oneLine([...l.sources, ...l.prs.map((n) => `pr ${n}`)].join('+'), 60);
    add.push({ from: key, from_type: 'ticket', rel: 'touches', to: l.repo, to_type: 'repo', attrs: { conf: Math.round(l.conf * 100) / 100, why } });
  }
  if (add.length) store.addRows('link', add, { precheck: true }); // a delta under the store lock: a link another writer added meanwhile is kept
  const lows = res.low.filter((l) => planKey(l.key) !== undefined);
  unknown += res.low.length - lows.length;
  const { linkEvidence } = await import('../../lib/history/link.ts');
  const cited = commits.filter((c) => linkEvidence({ commit: c.message }, keys).length > 0).length;
  ctx.io.out(`linked ${add.length} new, ${already} already linked to ${sources.length > 1 ? `${sources.length} repositories` : oneLine(target, 80)} from ${commits.length} commits and ${prs.length} pull requests`);
  ctx.io.out(`${cited} of ${commits.length} commits cite a ticket key`);
  for (const l of lows.slice(0, MAX_LINES)) ctx.io.out(`LOW_CONF ${oneLine(l.key, 40)} ${oneLine(l.repo, 80)} ${Math.round(l.conf * 100) / 100} (${l.sources.join('+')})`);
  if (lows.length > MAX_LINES) ctx.io.out(`truncated ${lows.length - MAX_LINES} LOW_CONF line(s)`);
  if (unknown) ctx.io.out(`${unknown} key(s) not in the plan skipped`);
  return 0;
}

// ---- documents ----
/** A document the user named, as a repo-relative posix path and its text. Outside the repository, a URL, a symlink leaving it or a non-file is a usage error. */
export function readDoc(ctx: Ctx, arg: string): { rel: string; text: string } {
  const base = ctx.cwd ?? ctx.root;
  const fail = (): never => { throw usage(`cannot read ${oneLine(arg, 80)}: not a file inside the repository`); };
  let real: string, root: string;
  try { real = fs.realpathSync.native(path.resolve(base, arg)); root = fs.realpathSync.native(ctx.root); } catch { return fail(); }
  const rel = path.relative(root, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail();
  let text: string;
  try { text = readCapped(real, MAX_DOC_READ); } catch { return fail(); }
  return { rel: rel.split(path.sep).join('/'), text };
}
function docFiles(ctx: Ctx, args: string[]): string[] {
  const base = ctx.cwd ?? ctx.root, out: string[] = [];
  const list = args.length ? args : DOC_DIRS.filter((d) => fs.existsSync(path.resolve(ctx.root, d)));
  for (const a of list) {
    const abs = path.resolve(args.length ? base : ctx.root, a);
    let isDir = false; try { isDir = fs.statSync(abs).isDirectory(); } catch { /* reported by readDoc */ }
    if (isDir) out.push(...fs.readdirSync(abs).filter((n) => n.endsWith('.md')).sort().map((n) => path.join(abs, n)));
    else out.push(abs);
  }
  return [...new Set(out)];
}
const adrNumber = (source: unknown): number | null => { const m = /^(?:adr[-_ ]?)?0*(\d+)/i.exec(path.posix.basename(str(source))); return m ? Number(m[1]) : null; };
const linkKey = (l: unknown): string => JSON.stringify(l);

async function docs(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.values.prune) throw usage('--prune goes with `ingest requirements DOC`');
  needBrain(ctx);
  const { parseAdrDoc } = await import('../../lib/ingest/adr.ts');
  const { updateNodes } = await import('../../lib/ingest/write.ts');
  const { looksLikeDecisionsList, looksLikeAdr } = await import('../../lib/ingest/decisions.ts'), dfmt = (await import('../../lib/ingest/formats.ts')).readDecisionFormat(ctx.config()).fmt;
  const as = args.values.as;
  if (as !== undefined && as !== 'decisions-list' && as !== 'adr') throw usage('--as: decisions-list or adr (it overrides the content test for every file named)');
  const lists: Array<{ rel: string; text: string }> = []; // decisions-made lists (ids from config decisions.id_pattern): src/commands/decisions-io.ts
  const say: string[] = [], parsed: Array<{ node: Node; supersededBy?: { adr: string; link: { rel: string; to: string } } | undefined }> = [];
  for (const file of docFiles(ctx, args.positionals.slice(1))) {
    const { rel, text } = readDoc(ctx, file);
    if (as === 'decisions-list' || (as === undefined && !looksLikeAdr(text) && looksLikeDecisionsList(text, dfmt))) { lists.push({ rel, text }); continue; }
    const r = parseAdrDoc(text, rel);
    for (const p of r.problems) say.push(`${p.code} ${oneLine(rel, 100)}`);
    if (r.node) parsed.push({ node: r.node, supersededBy: r.supersededBy });
  }
  const next = new Map<string, Node>(), missing = new Set<string>(), c = { created: 0, changed: 0, same: 0 };
  updateNodes(ctx, (t) => { // the decisions on disk are read and rewritten under the store lock
    const existing = new Map(t.read('decision').map((n) => [n.id, n] as const)), supers: Array<{ adr: string; link: { rel: string; to: string } }> = [];
    for (const { node, supersededBy } of parsed) {
      const old = existing.get(node.id);
      next.set(node.id, old?.links ? { ...node, links: old.links } : node);
      if (supersededBy) supers.push(supersededBy);
    }
    const all = [...existing.values(), ...next.values()];
    for (const s of supers) {
      const n = Number(/(\d+)$/.exec(s.adr)?.[1]);
      const tgt = all.map((x) => next.get(x.id) ?? x).find((x) => adrNumber(x.source) === n && x.id !== s.link.to);
      if (!tgt) { missing.add(s.adr); continue; }
      const cur = (next.get(tgt.id) ?? tgt) as Node, ls = Array.isArray(cur.links) ? cur.links as unknown[] : [];
      if (!ls.some((l) => linkKey(l) === linkKey(s.link))) next.set(tgt.id, { ...cur, links: [...ls, s.link] });
    }
    for (const n of [...next.values()].sort((a, b) => sorted(a.id, b.id))) c[t.write('decision', n)]++;
  });
  if (next.size || !lists.length) ctx.io.out(`ingested ${next.size} decision(s) (created ${c.created}, changed ${c.changed}, same ${c.same})`);
  for (const l of say.slice(0, MAX_LINES)) ctx.io.out(l);
  for (const a of [...missing].sort()) ctx.io.out(`SUPERSEDER_MISSING ${oneLine(a, 20)}`);
  if (lists.length) (await import('./decisions-io.ts')).ingestDecisionLists(ctx, lists);
  return 0;
}

// ---- errata and rules ---- (src/commands/errata-io.ts, rules-io.ts)
async function errata(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length < 2) throw usage('usage: plangraph ingest errata [--as tables] FILE [FILE...]');
  if (args.values.as !== undefined && args.values.as !== 'tables') throw usage('--as: tables (errata table rows only, no candidate leads)');
  needBrain(ctx);
  return (await import('./errata-io.ts')).ingestErrata(ctx, [...new Map(args.positionals.slice(1).map((a) => readDoc(ctx, a)).map((d) => [d.rel, d] as const)).values()], { tablesOnly: args.values.as === 'tables' });
}
async function rules(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length < 2) throw usage('usage: plangraph ingest rules FILE [FILE...]');
  needBrain(ctx);
  return (await import('./rules-io.ts')).ingestRules(ctx, [...new Map(args.positionals.slice(1).map((a) => readDoc(ctx, a)).map((d) => [d.rel, d] as const)).values()]);
}

/** The `requirements` section of config.json; config text: only strings count, the parsers validate and cap them (a bad pattern falls back to the default). */
function requirementsConfig(ctx: Ctx): { criteria_heading?: unknown; id_pattern?: unknown; coverage_labels?: unknown } {
  const sec = (ctx.config() as { requirements?: unknown }).requirements;
  return sec !== null && typeof sec === 'object' && !Array.isArray(sec) ? sec as { criteria_heading?: unknown; id_pattern?: unknown; coverage_labels?: unknown } : {};
}
/** `BAD_CONFIG requirements.<key>` for each pattern key set to something other than a string (the default is used): the key name only, never the value. */
const badConfig = (rc: Record<string, unknown>, keys: readonly string[]): string[] => keys.filter((k) => rc[k] !== undefined && typeof rc[k] !== 'string').map((k) => `BAD_CONFIG requirements.${k}`);

/** Whether writing criterion `ref` of document `rel` over the stored requirement `old` (same id) would overwrite another requirement.
 * Another ref is always a clash. The same ref from another document is a clash while that document is still in the repository (two specs
 * with the same H1 title); when it is gone the document was moved and the node follows it. A dropped node may be taken over. A path that
 * names the same file as `rel` (a case-only rename on a case-insensitive file system, where the old spelling still exists) is not a clash. */
function criterionClash(rel: string, old: Node, ref: string, inRepo: (file: string) => boolean, sameFile: (a: string, b: string) => boolean): boolean {
  if (old.ref !== ref) return true;
  if (old.status === 'dropped' || typeof old.source !== 'string') return false;
  const file = old.source.split('#')[0] as string;
  return file !== rel && inRepo(file) && !sameFile(file, rel);
}

async function requirements(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length < 2) throw usage('usage: plangraph ingest requirements DOC [DOC...] [--prune]');
  needBrain(ctx);
  const { parseRequirementsDoc, criteriaOptsOf, isOldScheme, sourceStem } = await import('../../lib/ingest/requirements.ts');
  const { updateNodes } = await import('../../lib/ingest/write.ts');
  const { checkRepoPath } = await import('../../lib/gitsafe.ts');
  const { fenceBlock } = await import('./shared.ts');
  // several documents share one read of the stored requirements and one write; a document named twice is read once
  const docs = [...new Map(args.positionals.slice(1).map((a) => readDoc(ctx, a)).map((d) => [d.rel, d] as const)).values()];
  const o = requirementsConfig(ctx);
  // A stored source is untrusted text: a path that is not a clean repo path counts as present (a clash), never probed outside the root.
  const inRepo = (file: string): boolean => { try { return fs.existsSync(path.resolve(ctx.root, checkRepoPath(file))); } catch { return true; } };
  // Two repo paths name one file when their real paths are equal (realpathSync.native gives the spelling on disk); any error: not the same file.
  const real = (file: string): string => fs.realpathSync.native(path.resolve(ctx.root, checkRepoPath(file)));
  const sameFile = (a: string, b: string): boolean => { try { return real(a) === real(b); } catch { return false; } };
  const popts = criteriaOptsOf(o); // criteria_heading, id_pattern and extra: the same options check --stale --impact re-reads the specs with
  const runs = docs.map(({ rel, text }) => ({ rel, r: parseRequirementsDoc(text, rel, popts), c: { created: 0, changed: 0, same: 0 }, ids: new Set<string>(), clashes: [] as string[], gone: [] as Node[], older: [] as Node[], moved: 0, shifted: [] as string[], refused: false }));
  updateNodes(ctx, (t) => { // the requirements on disk are read once and rewritten under the store lock
    const existing = new Map(t.read('requirement').map((n) => [n.id, n] as const));
    for (const run of runs) {
      const { rel, r, c, ids, clashes } = run;
      const mine = (n: Node): boolean => typeof n.source === 'string' && (n.source === rel || n.source.startsWith(`${rel}#`));
      // an older store held this document under ref-less R-<6hex> ids (a copy with another path, same file stem): writing the new ids beside them would double every criterion, so without --prune nothing of this document is written
      run.older = [...existing.values()].filter((n) => isOldScheme(n) && !mine(n) && sourceStem(n.source as string) === sourceStem(rel));
      if (run.older.length && !args.values.prune) { run.refused = true; continue; }
      // an H1 change gives the criteria new ids: the refs this document already holds under another id (same document, not dropped)
      const before = new Map<string, string>(), oldText = new Map<string, string>(); // ref -> id, and the text before this run (REF_SHIFTED)
      for (const n of existing.values()) if (mine(n) && typeof n.ref === 'string' && n.status !== 'dropped') { before.set(n.ref, n.id); if (typeof n.text === 'string') oldText.set(n.ref, n.text); }
      // a criterion whose new text is the old text of another ref of this document: criteria were inserted or renumbered (the nodes are still updated)
      // a text that two old refs shared (`TBD`) points at neither: not reported
      const byText = new Map<string, string | null>();
      for (const [ref, txt] of [...oldText].sort((a, b) => sorted(a[0], b[0]))) byText.set(txt, byText.has(txt) ? null : ref);
      for (const n of r.nodes) { if (typeof n.ref !== 'string' || typeof n.text !== 'string' || oldText.get(n.ref) === n.text) continue; const was = byText.get(n.text); if (typeof was === 'string' && was !== n.ref) run.shifted.push(`${n.ref}\u0000${was}`); }
      let crit = 0, fresh = 0;
      for (const n of r.nodes) {
        const old = existing.get(n.id);
        if (old && typeof n.ref === 'string' && criterionClash(rel, old, n.ref, inRepo, sameFile)) { clashes.push(`ID_COLLISION ${oneLine(rel, 100)} ${oneLine(n.ref, 64)}`); continue; }
        ids.add(n.id);
        if (typeof n.ref === 'string') { crit++; if (!old) { fresh++; const was = before.get(n.ref); if (was !== undefined && was !== n.id) run.moved++; } }
        const merged: Node = old ? { ...old, ...n, status: old.status === 'dropped' || old.status === undefined ? 'proposed' : old.status } : n;
        if (old && n.acceptance === undefined) delete merged.acceptance;
        delete merged.gone; // back in the document
        c[t.write('requirement', merged)]++;
        existing.set(merged.id, merged);
      }
      if (run.moved && fresh * 2 > crit) { clashes.push(`ID_CHANGED ${oneLine(rel, 100)} ${run.moved}: run ingest requirements ${oneLine(rel, 100)} --prune, then ingest trace`); run.shifted = []; } else run.moved = 0; // new ids: nothing shifted in place
      run.gone = [...existing.values()].filter((n) => mine(n) && !ids.has(n.id) && n.status !== 'dropped');
      // a criterion the document no longer holds is kept (a ticket may cite it) but marked `gone`: `check --stale` then sees the criterion as removed from the tickets that cite it, as it sees a dropped one
      if (!args.values.prune) for (const n of run.gone) if (n.gone !== true) { const d = { ...n, gone: true }; t.write('requirement', d); existing.set(n.id, d); }
      // an older store: ref-less R-<6hex> nodes sourced from another copy of this document (same file stem, e.g. .plangraph/cache/reqs/<stem>.md); never matched by source, so never pruned above
      if (args.values.prune) for (const n of run.older) { const d = { ...n, status: 'dropped' }; t.write('requirement', d); existing.set(n.id, d); }
      if (args.values.prune) for (const n of run.gone) { const d = { ...n, status: 'dropped' }; t.write('requirement', d); existing.set(n.id, d); }
    }
  });
  const bad = badConfig(o, ['criteria_heading', 'id_pattern']), many = runs.length > 1;
  for (const [i, { rel, r, c, ids, clashes, gone, older, shifted, refused }] of runs.entries()) {
    if (refused) { ctx.io.out(`ID_SCHEME_CHANGED: ${older.length} older requirement node(s) for ${oneLine(rel, 100)} (ids R-<6hex>, no refs): nothing of this document was written, since the new ids would double them; run ingest requirements ${oneLine(rel, 100)} --prune (writes the new ids and drops the older nodes), then ingest trace`); continue; }
    // several documents: each summary names its document (sanitized, one line); one document prints as before
    ctx.io.out(`${many ? `${oneLine(rel, 100)}: ` : ''}ingested ${ids.size} requirement(s) (created ${c.created}, changed ${c.changed}, same ${c.same})`);
    if (i === 0) for (const l of bad) ctx.io.out(l); // once per run, the key name only
    // problem lines carry the document path (a name the caller chose, possibly from data): fenced, as ingest trace does
    // NOT_TRACKED (2.7.0): one `not tracked:` line per heading whose id-shaped lines no tracked kind reads, so an edit there is never silent
    const untracked = (r.untracked ?? []).flatMap((p) => (p.untracked ? [p.untracked] : []));
    const sh = shifted.sort(sorted), lines = [...r.problems.map((p) => `${p.code} ${oneLine(rel, 100)}${p.ref === undefined ? '' : ` ${oneLine(p.ref, 64)}`}`), ...clashes,
      ...untracked.map((u) => `not tracked: ${oneLine(rel, 100)}: ${u.count} rows under "${oneLine(u.heading || '(no heading)', 80).replaceAll('"', "'")}" (${oneLine(u.first, 16)}..${oneLine(u.last, 16)})`),
      ...sh.slice(0, SHIFTED_SHOWN).map((x) => { const [a, b] = x.split('\u0000'); return `REF_SHIFTED ${oneLine(rel, 100)} ${oneLine(a, 64)} ${oneLine(b, 64)}`; })];
    if (lines.length) ctx.io.outBlock(fenceBlock('ingest-requirements', lines));
    if (sh.length > SHIFTED_SHOWN) ctx.io.out(`... ${sh.length - SHIFTED_SHOWN} more REF_SHIFTED`);
    if (older.length) ctx.io.out(`dropped ${older.length} older requirement node(s) (ids R-<6hex>, no refs); run ingest trace`);
    if (args.values.prune) { if (gone.length) ctx.io.out(`dropped ${gone.length}`); } else if (gone.length) ctx.io.out(`${gone.length} requirement(s) missing from the document, kept (run with --prune to drop them)`);
  }
  if (runs.some((x) => x.refused)) return 4;
  if (many && !runs.some((x) => x.r.criteriaHeading)) ctx.io.out('hint: no document has a criteria heading (default: "Acceptance criteria" or "Criterios de aceptación", optionally numbered); set requirements.criteria_heading in .plangraph/config.json for another heading');
  return 0;
}

// ---- trace ----
type LinkRow = Record<string, unknown> & { from?: unknown; from_type?: unknown; rel?: unknown; to?: unknown; to_type?: unknown; attrs?: unknown };
// A ref as printed: a spec-qualified one (`gadget-rules:CA66`) keeps its qualifier, so its cap is wider than a bare ref's.
const showRef = (r: string): string => { const c = r.lastIndexOf(':'); return c > 0 ? `${oneLine(r.slice(0, c), 100)}:${oneLine(r.slice(c + 1), 40)}` : oneLine(r, 40); }; // a ref has no ':', a URL qualifier may
// Problem lines of `ingest trace`, grouped by type in this order. Without -v or --json each type that occurs shows at most PER_TYPE lines (fewer
// when needed to keep every type and its `... N more TYPE` line within the SCREEN lines of plain output: src/cli.ts OUTPUT_LIMIT); -v and --json show all.
/** The problem types `ingest trace --strict` fails on: a coverage ref that links nothing (`UNRESOLVED`, `AMBIGUOUS`, `DROPPED_REF`), a ref
 *  linked two ways (`MIXED_REF`), or a plan that names a spec with no stored criteria (`SPEC_UNKNOWN`). Notes in parentheses, coverage lines
 *  without ids, unread table rows, orphans and the evidence lines are reported but never fail: they are not a wrong or missing link. */
const STRICT_FAILS = ['UNRESOLVED', 'AMBIGUOUS', 'DROPPED_REF', 'MIXED_REF', 'SPEC_UNKNOWN'] as const;
const PROBLEM_ORDER = ['AMBIGUOUS', 'UNRESOLVED', 'DROPPED_REF', 'NOTE_REF', 'MIXED_REF', 'SPEC_UNKNOWN', 'NO_REFS', 'PLAN_MISSING', 'PLAN_UNREADABLE', 'TABLE_ROW', 'NO_EVIDENCE', 'UNBUILT', 'ORPHAN', 'CITED', 'INFERRED', 'ALIAS_CONFLICT'], PER_TYPE = 10, SCREEN = 40;
const ALSO_SHOWN = 3, ORPHAN_STEMS = 10, ORPHAN_MAX = 5000, ORPHAN_MENTIONS = 3; // stems named on an UNRESOLVED hint; stems on the `orphans by spec` line
/** The most lines per type (at most PER_TYPE, at least 1) such that the fence (2 lines), the shown lines and one `more` line per cut type fit in `room`. */
function problemBudget(sizes: number[], room: number): number {
  if (room === Infinity) return Infinity;
  for (let b = PER_TYPE; b > 1; b--) if (2 + sizes.reduce((n, k) => n + Math.min(k, b) + (k > b ? 1 : 0), 0) <= room) return b;
  return 1;
}
const coverageLink = (l: LinkRow): boolean => l.rel === 'satisfies' && l.from_type === 'ticket' && (l.attrs as { why?: unknown } | undefined)?.why === 'coverage';

async function trace(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length !== 1) throw usage('usage: plangraph ingest trace [--dry-run] [--strict]');
  if (args.values.prune) throw usage('--prune goes with `ingest requirements DOC`');
  needBrain(ctx);
  const SP = await import('../../lib/integrations/superpowers.ts');
  const { resolveTrace } = await import('../../lib/ingest/trace.ts');
  const { checkRepoPath } = await import('../../lib/gitsafe.ts');
  const { assertInside } = await import('../../lib/fsafe.ts');
  const { fenceBlock } = await import('./shared.ts');
  const store = openStore(ctx);
  const [ticketRows, refRows, reqRows] = store.readKinds(['ticket', 'ref', 'requirement'], { defaults: false });
  const tickets = new Set((ticketRows ?? []).map((t) => str(t.key)).filter(Boolean));
  const asReq = (r: Record<string, unknown>): { id: string; ref?: string; source?: string; scope?: string; aliases?: string[] } => ({ id: str(r.id), ...(typeof r.ref === 'string' ? { ref: r.ref } : {}), ...(typeof r.source === 'string' ? { source: r.source } : {}), ...(r.scope === 'cross-cutting' ? { scope: 'cross-cutting' } : {}) });
  const liveReqs = (reqRows ?? []).filter((r) => r.status !== 'dropped' && str(r.id) && !specSourced(r)).map(asReq);
  // cross-cutting rules (scope, `ingest rules`) are constraints, not criteria a task covers: never resolved, counted or an orphan; printed on their own line
  const crossCutting = liveReqs.filter((r) => r.scope === 'cross-cutting'), requirements = liveReqs.filter((r) => r.scope !== 'cross-cutting');
  const dropped = (reqRows ?? []).filter((r) => r.status === 'dropped' && str(r.id) && typeof r.ref === 'string' && !specSourced(r)).map(asReq); // DROPPED_REF only, never linked
  // plan path -> [ticket key, task id]: each plan is read and parsed once
  const byPlan = new Map<string, Array<[string, string]>>();
  for (const r of refRows ?? []) {
    const key = str(r.key);
    if (!tickets.has(key) || !Array.isArray(r.plans)) continue;
    for (const e of r.plans as unknown[]) {
      const plan = str((e as { plan?: unknown } | null)?.plan), task = (e as { task?: unknown } | null)?.task;
      if (!plan || (typeof task !== 'string' && typeof task !== 'number')) continue;
      const list = byPlan.get(plan);
      if (list) list.push([key, String(task)]); else byPlan.set(plan, [[key, String(task)]]);
    }
  }
  // without the config key the default labels are read in their bold form only (`**Covers:** CA1`); the plain forms need the owner's list
  const rc = requirementsConfig(ctx), idp = rc.id_pattern, cl = SP.coverageLabels(rc.coverage_labels === undefined ? [] : rc.coverage_labels);
  { // `Alias: X` in a criterion's text (lib/ingest/alias.ts): the same criterion under another ref
    const { aliasesOf } = await import('../../lib/ingest/alias.ts'), textOf = new Map((reqRows ?? []).map((r) => [str(r.id), r.text] as const));
    for (const q of requirements) { const t = textOf.get(q.id); const a = typeof t === 'string' && q.ref !== undefined && /alias|also\s+known|tambi/i.test(t) ? aliasesOf(t, q.ref, typeof idp === 'string' && SP.idPatternUsable(idp) ? idp : undefined) : []; if (a.length) q.aliases = a; }
  }
  const planOpts = { ...(typeof idp === 'string' ? { idPattern: idp } : {}), ...(cl.labels.length ? { coverageLabels: cl.labels } : {}), ...(rc.coverage_labels === undefined ? { boldLabels: SP.DEFAULT_COVERAGE_LABELS } : {}) };
  const lineTasks: Array<{ key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]; labels?: Record<string, string[]>; stems?: Record<string, string[]> }> = [];
  const tasks: Array<{ key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]; labels?: Record<string, string[]>; stems?: Record<string, string[]> }> = [], read = new Set<string>(), failed = new Set<string>(), noRefs: string[] = [], say: string[] = [];
  const notes: Array<{ key: string; ref: string }> = [], planLines: string[] = []; // plan paths and keys come from stored data: printed inside the fence
  // a spec a plan names that holds no stored criteria (SPEC_UNKNOWN, once per plan and spec: a path counted from another root, or not ingested)
  const specOfSource = (src: string): string => { const i = src.indexOf('#'); return i < 0 ? src : src.slice(0, i); };
  const withCriteria = new Set(requirements.filter((r) => r.ref !== undefined && r.source !== undefined).map((r) => specOfSource(r.source as string)));
  const named = new Set<string>(), planTexts = new Map<string, string>(), planSpecs = new Map<string, string[]>(); // plan path -> its text and the specs it names, for the ORPHAN mentions
  say.push(...badConfig(rc, ['id_pattern'])); // once per run: a non-string id_pattern, the default is used
  if (typeof idp === 'string' && !SP.idPatternUsable(idp)) say.push('BAD_PATTERN requirements.id_pattern'); // once per run: the default is used; never the config text
  for (const b of cl.bad) say.push(`BAD_LABEL ${b}`); // once per run, before any plan is read; the entry's position (`#3`), never its config text
  for (const plan of [...byPlan.keys()].sort(sorted)) {
    let parsed: ReturnType<typeof SP.parsePlan>;
    try {
      const abs = path.resolve(ctx.root, checkRepoPath(plan));
      if (!fs.existsSync(abs)) { planLines.push(`PLAN_MISSING ${oneLine(plan, 200)}`); for (const [key] of byPlan.get(plan) ?? []) failed.add(key); continue; }
      const text = SP.readSpFile(assertInside(ctx.root, abs), { max: SP.LIMITS.planBytes });
      planTexts.set(plan, text);
      parsed = SP.parsePlan(text, plan, planOpts);
      planSpecs.set(plan, parsed.specPaths);
    } catch { planLines.push(`PLAN_UNREADABLE ${oneLine(plan, 200)}`); for (const [key] of byPlan.get(plan) ?? []) failed.add(key); continue; }
    const byId = new Map(parsed.tasks.map((t) => [t.id, t] as const)), mine = byPlan.get(plan) ?? [];
    for (const sp of parsed.specPaths) named.add(sp);
    if (mine.some(([, id]) => byId.get(id)?.coverage.length)) {
      const first = mine.map(([k]) => k).sort(sorted)[0] as string, slash = first.lastIndexOf('/'), epic = first.startsWith('sp:') && slash > 0 ? first.slice(0, slash) : first;
      for (const sp of parsed.specPaths) if (!withCriteria.has(sp)) planLines.push(`SPEC_UNKNOWN ${oneLine(epic, 80)} ${oneLine(sp, 200)}`);
    }
    const tbl = new Map<string, string[]>(); // task id -> refs from the plan's coverage tables
    for (const row of parsed.tableCoverage.rows) tbl.set(row.task, [...(tbl.get(row.task) ?? []), ...row.refs.map((r) => (row.stem ? `${row.stem}:${r}` : r))]); // a row naming its spec qualifies its refs
    for (const ln of parsed.tableCoverage.unreadable) planLines.push(`TABLE_ROW ${oneLine(plan.slice(plan.lastIndexOf('/') + 1), 80)}:${ln} ${parsed.tableCoverage.why?.[ln] ?? 'NO_TASK'}`);
    for (const [key, id] of mine) {
      read.add(key);
      const t0 = byId.get(id), extra = tbl.get(id) ?? [];
      const t = t0 && extra.length ? { ...t0, coverage: [...new Set([...t0.coverage, ...extra])].sort() } : t0;
      if (t && (t.coverage.length || t.enabling)) {
        const entry = { key, plan, coverage: t.coverage, enabling: t.enabling, specPaths: parsed.specPaths, ...(t.coverageSpecs ? { labels: t.coverageSpecs } : {}), ...(t.coverageWords ? { stems: t.coverageWords } : {}) };
        tasks.push(entry);
        if (t0 && (t0.coverage.length || t0.enabling)) lineTasks.push({ ...entry, coverage: t0.coverage }); // what the task's own lines say, without the tables
      }
      else if (t?.noRefs) noRefs.push(key);
      for (const ref of t?.noteRefs ?? []) notes.push({ key, ref });
    }
  }
  // every plan of the ticket was read: its earlier coverage links are replaced, so a task that lost its coverage loses its links. A ticket with
  // a plan that could not be read keeps its earlier links (the new ones from its readable plans are still added).
  const traced = new Set([...read].filter((k) => !failed.has(k)));
  for (const k of [...new Set(noRefs)].sort(sorted)) planLines.push(`NO_REFS ${oneLine(k, 80)}`);
  tasks.sort((a, b) => sorted(a.key, b.key));
  const res = resolveTrace({ tasks, requirements, dropped });
  // a link only a coverage table gives (not the task's own lines) is marked `via: table`: it says the task is listed for the criterion, not that the task claims it
  lineTasks.sort((a, b) => sorted(a.key, b.key));
  const fromLines = new Set(resolveTrace({ tasks: lineTasks, requirements, dropped }).links.map((l) => `${l.from}\u0000${l.to}`));
  const viaTable = new Set(res.links.map((l) => `${l.from}\u0000${l.to}`).filter((x) => !fromLines.has(x)));

  // the link kind as it will be: earlier coverage links of the traced tickets dropped, the resolved ones added (a pair another link already holds is kept as is)
  const old = store.readKind('link', { defaults: false }) as LinkRow[];
  const next = old.filter((l) => !(coverageLink(l) && traced.has(str(l.from))));
  const held = new Set(next.filter((l) => l.rel === 'satisfies' && l.from_type === 'ticket').map((l) => `${str(l.from)}\u0000${str(l.to)}`));
  // code evidence: does a file the task lists cite the criterion's ref? (report only; the link gets `evidence: true` when it does)
  const { findEvidence } = await import('../../lib/ingest/evidence.ts');
  const refOf = new Map(requirements.map((r) => [r.id, r.ref] as const)), filesByKey = new Map<string, string[]>();
  for (const r of refRows ?? []) { const f = (r as { files?: unknown }).files; if (f !== null && typeof f === 'object' && !Array.isArray(f)) filesByKey.set(str(r.key), Object.keys(f as object).sort(sorted)); }
  const ev = findEvidence({ root: ctx.root, links: res.links.flatMap((l) => { const ref = refOf.get(l.to); return ref ? [{ from: l.from, to: l.to, ref }] : []; }), filesOf: (k) => filesByKey.get(k) ?? [] });
  // the same criteria over every file of the repository (code, test, doc) and files inferred from commits for tasks that list none (src/commands/evidence-io.ts)
  const repoRep = res.links.length ? await (await import('./evidence-io.ts')).repoEvidence(ctx, { criteria: requirements.filter((r): r is typeof r & { ref: string } => r.ref !== undefined), covered: new Set(res.links.map((l) => l.to)), links: res.links, refOf: new Map([...refOf].flatMap(([k, v]) => (v ? [[k, v] as [string, string]] : []))), listedBy: filesByKey, show: showRef, clean: oneLine }) : null;
  for (const l of res.links) if (!held.has(`${l.from}\u0000${l.to}`)) next.push({ from: l.from, from_type: 'ticket', rel: 'satisfies', to: l.to, to_type: 'requirement', attrs: { why: 'coverage', ...(viaTable.has(`${l.from}\u0000${l.to}`) ? { via: 'table' } : {}), ...(ev.linkHits.has(`${l.from}\u0000${l.to}`) ? { evidence: true } : {}) } });
  // the denominator: the requirements that carry a ref (criteria, what trace can link) when there is one, else every requirement as before
  const counted = requirements.some((r) => r.ref !== undefined) ? requirements.filter((r) => r.ref !== undefined) : requirements;
  const live = new Set(counted.map((r) => r.id)), covered = new Set(next.filter((l) => l.rel === 'satisfies' && l.from_type === 'ticket' && l.to_type === 'requirement' && live.has(str(l.to))).map((l) => str(l.to)));
  // the change from `old` to `next` is applied to the links as they are under the store lock (writeDelta), so a link another writer
  // (`ingest plan`) added or removed after `old` was read survives; unchanged rows write nothing
  const nextIds = new Set(next.map((l) => `${str(l.from)}\u0000${str(l.to)}\u0000${str(l.rel)}\u0000${str(l.from_type)}`));
  const gone = old.filter((l) => coverageLink(l) && !nextIds.has(`${str(l.from)}\u0000${str(l.to)}\u0000${str(l.rel)}\u0000${str(l.from_type)}`));
  // a removed link whose criterion is no longer a live criterion (an H1 or id change, a dropped or deleted criterion) is told apart from one whose label or table is no longer read
  const liveIds = new Set(requirements.map((r) => r.id)), removed = gone.length, noTarget = gone.filter((l) => !liveIds.has(str(l.to))).length;
  const why = noTarget === removed ? 'their criteria are no longer stored or are dropped: an H1 or id change, or a removed criterion' : noTarget ? `${noTarget} to criteria no longer stored or dropped; ${removed - noTarget} whose labels or table headers are no longer read; see requirements.coverage_labels` : 'labels or table headers no longer read; see requirements.coverage_labels';
  if (!args.values['dry-run']) store.writeDelta('link', old, next, { validate: true });

  ctx.io.out(`traced ${res.links.length} link(s), ${res.unresolved.length} unresolved, ${res.ambiguous.length} ambiguous; covered ${covered.size} of ${counted.length} requirement(s)`);
  if (requirements.length && requirements.every((r) => r.ref === undefined)) ctx.io.out('hint: the stored requirements have no criteria refs (an older graph): run plangraph ingest requirements docs/specs/*.md, or plangraph setup takeover'); // a fresh clone of an older committed graph: nothing can be covered until the refs exist
  if (removed) ctx.io.out(`${args.values['dry-run'] ? 'would remove' : 'removed'} ${removed} stale coverage link(s) (${why})`);
  if (args.values['dry-run']) ctx.io.out('dry run: nothing written'); // after the summary and the removal line: callers and tests read those first
  if (crossCutting.length) ctx.io.out(`cross-cutting rules: ${crossCutting.length} (constraints on all work, not counted in covered ${covered.size} of ${counted.length})`);
  if (viaTable.size) { const lineCovered = new Set(res.links.filter((l) => !viaTable.has(`${l.from}\u0000${l.to}`)).map((l) => l.to)); ctx.io.out(`tables: ${viaTable.size} link(s) come only from coverage tables (marked via: table), ${new Set(res.links.filter((l) => viaTable.has(`${l.from}\u0000${l.to}`) && !lineCovered.has(l.to)).map((l) => l.to)).size} of them to criteria no task line covers`); }
  { const c = [...ev.perCriterion.values()]; if (c.length) ctx.io.out(`evidence: ${c.filter((x) => x === 'cited').length} of ${c.length} covered criteria are cited in files their tasks list (${c.filter((x) => x === 'uncited').length} not cited, ${c.filter((x) => x === 'unbuilt').length} not built yet, ${c.filter((x) => x === 'nofiles').length} with no files listed)${repoRep?.summary ?? ''}`); else if (repoRep) ctx.io.out(`evidence: ${repoRep.summary.slice(2)}`); }
  say.push(...(repoRep?.cuts ?? [])); // a cut repository scan is said, never silent
  if (!requirements.length || (named.size > 0 && ![...named].some((sp) => withCriteria.has(sp)))) say.unshift('hint: no criteria are stored for the specs the plans name: run plangraph ingest requirements on those specs first');
  const orphans = new Map<string, number>(); // stem of the source file -> criteria nobody covers
  // a requirement without a source names no spec: left out of the line (it is still counted in T and not in C)
  for (const r of counted) if (!covered.has(r.id) && r.source !== undefined) { const f = specOfSource(r.source), b = f.slice(f.lastIndexOf('/') + 1), st = /\.md$/i.test(b) ? b.slice(0, -3) : b; if (st) orphans.set(st, (orphans.get(st) ?? 0) + 1); }
  if (orphans.size) {
    const top = [...orphans].sort((a, b) => b[1] - a[1] || sorted(a[0], b[0]));
    say.unshift(`orphans by spec: ${top.slice(0, ORPHAN_STEMS).map(([st, n]) => `${oneLine(st, 60)} ${n}`).join(', ')}${top.length > ORPHAN_STEMS ? `, ... ${top.length - ORPHAN_STEMS} more` : ''}`);
  }
  const head = say.slice(0, MAX_LINES);
  for (const l of head) ctx.io.out(l);
  notes.sort((a, b) => sorted(a.key, b.key) || sorted(a.ref, b.ref));
  const groups = new Map<string, string[]>(PROBLEM_ORDER.map((t) => [t, []] as [string, string[]]));
  const once = new Set<string>(); // a key with two plan paths gives the same line twice: printed once
  const put = (l: string): void => { if (once.has(l)) return; once.add(l); groups.get(l.slice(0, l.indexOf(' ')))?.push(l); }; // every line starts with one of PROBLEM_ORDER
  for (const l of planLines) put(l);
  for (const u of res.unresolved) {
    if (u.dropped) { put(`DROPPED_REF ${oneLine(u.key, 80)} ${showRef(u.ref)}`); continue; } // counted with the unresolved in the summary
    const a = u.also ?? [], hint = a.length ? ` (also in ${a.slice(0, ALSO_SHOWN).map((x) => oneLine(x, 60)).join(', ')}${a.length > ALSO_SHOWN ? ', ...' : ''}: write ${a.length === 1 ? oneLine(a[0], 60) : '<stem>'}:${showRef(u.ref)})` : '';
    put(`UNRESOLVED ${oneLine(u.key, 80)} ${showRef(u.ref)}${hint}`);
  }
  for (const a of res.aliasConflicts) put(`ALIAS_CONFLICT ${showRef(a.alias)} (criteria ${a.criteria.slice(0, 5).map((c) => oneLine(c, 80)).join(', ')}${a.criteria.length > 5 ? ', ...' : ''}): not used`); // claimed twice, or a real criterion's ref
  for (const m of res.mixed) put(`MIXED_REF ${oneLine(m.key, 80)} ${showRef(m.ref)} ${oneLine(m.stem, 60)}`);
  for (const a of res.ambiguous) put(`AMBIGUOUS ${oneLine(a.key, 80)} ${showRef(a.ref)} (candidates ${a.candidates.slice(0, 5).map((c) => oneLine(c, 80)).join(', ')}${a.candidates.length > 5 ? ', ...' : ''})`);
  for (const n of notes) put(`NOTE_REF ${oneLine(n.key, 80)} ${showRef(n.ref)}`); // a ref named only inside ( ... ) on a coverage line: not linked
  // one ORPHAN line per uncovered criterion: where its id is mentioned in the plans (report only, never a link). One pass per plan over a single
  // whole-word alternation of the uncovered refs, so the cost does not grow with the number of criteria.
  const uncovered = counted.filter((r) => r.ref !== undefined && !covered.has(r.id) && r.source !== undefined).slice(0, ORPHAN_MAX);
  let namedOrphans = 0; // orphans a plan that names their spec mentions: the hint below
  if (uncovered.length) {
    const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const refs = [...new Set(uncovered.map((r) => r.ref as string))].sort((a, b) => b.length - a.length);
    const re = new RegExp(`(?<![A-Za-z0-9_-])(?:${refs.map(esc).join('|')})(?![A-Za-z0-9_])`, 'g');
    // ref -> plan path -> its first mention lines; a mention counts for a criterion only in a plan that names the criterion's spec, the rest
    // are listed apart (the id may belong to another spec)
    const seen = new Map<string, Map<string, number[]>>();
    for (const [plan, text] of [...planTexts].sort((a, b) => sorted(a[0], b[0]))) {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string;
        if (line.length > 4000) continue;
        for (const m of line.matchAll(re)) { const byPlan = seen.get(m[0]) ?? new Map<string, number[]>(), at = byPlan.get(plan) ?? []; if (at.length < ORPHAN_MENTIONS && !at.includes(i + 1)) at.push(i + 1); byPlan.set(plan, at); seen.set(m[0], byPlan); }
      }
    }
    const fmt = (m: Map<string, number[]>, keep: (plan: string) => boolean): string[] => [...m].filter(([pl]) => keep(pl)).flatMap(([pl, at]) => at.map((n) => `${pl.slice(pl.lastIndexOf('/') + 1)}:${n}`)).slice(0, ORPHAN_MENTIONS).map((x) => oneLine(x, 80));
    for (const r of uncovered) {
      const f = specOfSource(r.source as string), b = f.slice(f.lastIndexOf('/') + 1), st = /\.md$/i.test(b) ? b.slice(0, -3) : b, m = seen.get(r.ref as string) ?? new Map<string, number[]>();
      const mine = fmt(m, (pl) => (planSpecs.get(pl) ?? []).includes(f)), other = fmt(m, (pl) => !(planSpecs.get(pl) ?? []).includes(f));
      if (mine.length) namedOrphans++;
      put(`ORPHAN ${showRef(r.ref as string)} ${oneLine(st, 60)} (${mine.length ? `mentioned ${mine.join(', ')}` : other.length ? `no plan naming this spec mentions it; other plans, maybe another spec's id: ${other.join(', ')}` : 'no plan mentions it'})`);
    }
  }
  const reqById = new Map(requirements.map((r) => [r.id, r] as const));
  for (const [id, keys] of [...ev.uncitedTasks].sort((a, b) => sorted(refOf.get(a[0]) ?? '', refOf.get(b[0]) ?? ''))) {
    const r = reqById.get(id), f = r?.source ? specOfSource(r.source) : '', b = f.slice(f.lastIndexOf('/') + 1), st = /\.md$/i.test(b) ? b.slice(0, -3) : b;
    put(`${ev.perCriterion.get(id) === 'unbuilt' ? 'UNBUILT' : 'NO_EVIDENCE'} ${showRef(refOf.get(id) ?? id)} ${oneLine(st, 60)} (tasks ${[...new Set(keys)].sort(sorted).slice(0, 3).map((k) => oneLine(k, 60)).join(', ')}${new Set(keys).size > 3 ? ', ...' : ''})`);
  }
  const all = Boolean(args.values.verbose || args.values.json);
  if (all) for (const l of repoRep?.verbose ?? []) put(l); // per criterion: the files that cite it by class; per task: inferred files
  const used = 3 + (!args.values['dry-run'] && removed ? 1 : 0) + (crossCutting.length ? 1 : 0) + head.length;
  const cut = problemBudget([...groups.values()].map((g) => g.length).filter(Boolean), all ? Infinity : SCREEN - used);
  const shown = [...groups.values()].flatMap((g) => g.slice(0, cut));
  if (counted.length) { // 2.7.1: the label setting in use, and the hint when plans name many criteria the setting does not link
    const { coverageLabelsLine, orphanHint } = await import('../../lib/ingest/coverage-hint.ts'), hint = orphanHint(namedOrphans, counted.length, rc.coverage_labels, 'are named in plan text but not linked');
    ctx.io.out(coverageLabelsLine(rc.coverage_labels));
    if (hint) ctx.io.out(hint);
  }
  if (shown.length) ctx.io.outBlock(fenceBlock('ingest-trace', shown)); // refs come from plan text: fenced
  for (const [t, g] of groups) if (g.length > cut) ctx.io.out(`... ${g.length - cut} more ${t} (-v prints all)`);
  if (!args.values.strict) return 0;
  // --strict (CI): exit 1 when a coverage ref links nothing or links twice; the output above is unchanged and the reason goes to stderr
  const bad = STRICT_FAILS.flatMap((t) => { const n = groups.get(t)?.length ?? 0; return n ? [`${t} ${n}`] : []; });
  if (!bad.length) return 0;
  ctx.io.err(`strict: reference problems (${bad.join(', ')}): exit 1`);
  return 1;
}

// ---- census ----
// Every file of the repository gets a role (lib/ingest/census.ts); the rows are rebuilt on each run into the derived cache cache/census.json,
// and only that file is written (no plan data), so the command is safe to repeat: the same tree gives the same bytes.
async function census(ctx: Ctx, args: Args<Opts>): Promise<number> {
  if (args.positionals.length !== 1) throw usage('usage: plangraph ingest census');
  if (args.values.prune) throw usage('--prune goes with `ingest requirements DOC`');
  needBrain(ctx);
  const C = await import('./census-io.ts'), L = await import('../../lib/ingest/census.ts');
  const files = C.listFiles(ctx.root, C.cachePaths(ctx).rel), rfs = C.repoFs(ctx.root);
  // the repositories below the project folder are part of the workspace: each file is listed under its folder (`group/repo/src/a.ts`), so plans and documents there are seen
  const { workspaceRepos } = await import('./workspace-repos.ts');
  for (const dir of workspaceRepos(ctx.root, ctx.dir, args.values.exclude ?? []).repos) {
    const rel = path.relative(ctx.root, dir).split(path.sep).join('/'), prefix = Buffer.from(`${rel}/`);
    for (const f of C.listFiles(dir, C.cachePaths(ctx).rel)) files.push({ ...f, path: `${rel}/${f.path}`, raw: Buffer.concat([prefix, f.raw]) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const mentions = C.readMentions(openStore(ctx), new Set(files.map((f) => f.path)));
  const { fenceBlock } = await import('./shared.ts'), CL = await import('../../lib/ingest/classify.ts'), docSets = CL.readDocumentSets((ctx.config() as { documents?: unknown }).documents), headOf = C.headReader(ctx.root, files, rfs);
  const built = L.buildCensus({ files, headOf, mentions: new Map([...mentions].map(([p, m]) => [p, { criteria: m.criteria.length, tasks: m.tasks.length, decisions: m.decisions.length }])) });
  const rows = CL.refineCensus(built, docSets.sets, headOf); // mined follows the classifier: true only for a kind a reader in this build reads
  C.writeCensus(ctx, rows);
  const s = C.printCensus(ctx, rows, Boolean(args.values.verbose || args.values.json));
  // the documents key: BAD_CONFIG once (the key name only, no overrides used), and DOCUMENTS_UNUSED for an entry that matches no file; under --json both ride in the data envelope
  const unused = CL.unusedSets(docSets.sets, rows.map((r) => r.path)).map((u) => `DOCUMENTS_UNUSED ${oneLine(u.path, 200)} ${u.kind}`);
  if (docSets.bad) ctx.io.out('BAD_CONFIG documents');
  if (unused.length) ctx.io.outBlock?.(fenceBlock('census-documents', unused)); // config text: fenced
  ctx.io.data?.({ ...(docSets.bad ? { badConfig: ['documents'] } : {}), ...(unused.length ? { documentsUnused: unused } : {}), total: s.total, byRole: s.byRole, unaccounted: s.unaccounted.map((u) => ({ path: oneLine(u.path, 200), why: oneLine(u.why, 80) })), noRole: s.noRole.map((p) => oneLine(p, 200)) });
  return 0;
}

async function ingest(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const [sub] = args.positionals;
  if (sub === undefined) throw usage('ingest needs a subcommand: git|links|docs|requirements|registers|trace|census|history-reqs|errata|rules');
  if (args.values['dry-run'] && sub !== 'trace') throw usage('--dry-run goes with `ingest trace` only: the other ingest subcommands have no dry run');
  if (args.values.strict && sub !== 'trace') throw usage('--strict goes with `ingest trace` only: it fails the trace on reference problems');
  if (sub === 'git') return git(ctx, args);
  if (sub === 'links') return links(ctx, args);
  if (sub === 'docs') return docs(ctx, args);
  if (sub === 'requirements') return requirements(ctx, args);
  if (sub === 'trace') return trace(ctx, args);
  if (sub === 'census') return census(ctx, args);
  if (sub === 'history-reqs') return (await import('./history-io.ts')).historyReqs(ctx, args);
  if (sub === 'registers') return (await import('./register-io.ts')).registers(ctx, args);
  if (sub === 'errata') return errata(ctx, args);
  if (sub === 'rules') return rules(ctx, args);
  throw usage(`usage: plangraph ingest git|links|docs|requirements|registers|trace|census|history-reqs|errata|rules (unknown subcommand ${oneLine(sub, 20)}); ingest plan, ingest jira pull|import|text, ingest fetch, ingest saved and ingest repos are separate commands: plangraph explain ingest`);
}

export const commands: CommandMap = {
  ingest: {
    run: ingest as never, positionals: [0, Infinity], writes: 'text', guard: 'strict',
    options: { exclude: { type: 'string', multiple: true, missing: '--exclude needs a folder whose repositories are left out' }, as: { type: 'string' }, repo: { type: 'string' }, since: { type: 'integer', min: 1, max: 36500 }, full: { type: 'boolean' }, prune: { type: 'boolean' }, spec: { type: 'string' }, 'dry-run': { type: 'boolean', with: 'trace' }, strict: { type: 'boolean', with: 'trace' } },
    summary: 'git [--repo ID] [--since DAYS] [--full]: mine git history into local module facts (cache/git.jsonl, 0600), a shallow clone is refused; links [--repo ID]: touches links from commit and pull request ticket keys (conf >= 0.5, lower as LOW_CONF); docs [PATH...] [--as decisions-list|adr]: decision nodes from ADRs (--as overrides the content test that tells a decisions-made list from an ADR); requirements DOC [DOC...] [--prune]: requirement nodes from documents; registers FILE...: open items and affects links from decision register tables; trace [--dry-run] [--strict] (the only dry run of ingest; --strict exits 1 on UNRESOLVED, AMBIGUOUS, DROPPED_REF, MIXED_REF or SPEC_UNKNOWN): satisfies links from plan task coverage to requirement criteria; census: a role for every file of the repository (spec, plan, code, test, config, generated, vendored, ...), counts per role and `unaccounted: N`, stored in the derived cache cache/census.json; errata FILE...: one conflict finding per errata row (E1 | spec line | correction) plus unresolved candidates; rules FILE...: cross-cutting rule requirements (RULE-n); docs also reads decisions-made lists (K1, D3); history-reqs [CRITERION [--spec STEM]] [--since DAYS]: revisions of every criterion from git history of the spec files into cache/req-history.json (added, reworded, moved, renumbered, removed), or one criterion\'s table',
  },
};
