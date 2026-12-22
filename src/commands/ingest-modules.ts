// plangraph ingest modules [--cochange] [--dry-run] [--repo ID]: derive the product modules of the project from the tracked files of its repository
// (workspace manifests, CODEOWNERS, directories, with --cochange files that change together) into modules.jsonl, and say what was found. An edited row of
// modules.jsonl is the owner's and stays. Reads git through lib/gitsafe.ts only (no script, no package manager); repository text is untrusted data.
import fs from 'node:fs';
import path from 'node:path';
import { oneLine } from '../../lib/sanitize.ts';
import { openStore } from '../../lib/planstore.ts';
import { ticketKeys } from '../../lib/graph/github.ts';
import { slugOf } from '../../lib/graph/repo.ts';
import { filesByKey, readCommitFacts } from '../../lib/modules/evidence.ts';
import { commitFilesForKeys } from './evidence-io.ts';
import { cloneIds, workspaceRepos } from './workspace-repos.ts';
import { deriveModules } from '../../lib/modules/derive.ts';
import { linkTickets } from '../../lib/modules/links.ts';
import { mergeModules, readModules, writeModules } from '../../lib/modules/store.ts';
import { canonFile } from '../../lib/store.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { newestObs, obsFor, sysName } from './tracker-obs.ts';
import type { Obs } from './tracker-obs.ts';
import { isRepoDir, readRepo } from './repo.ts';
import { needBrain, precheckTargets, refuseWrite, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Opts = { cochange?: boolean; 'dry-run'?: boolean; repo?: string };
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const MAX_EVIDENCE_FILES = 300;
/** The merged pull requests of the github cache with their changed files: Jira key -> files. The key comes from the stored `keys`, else from title and branch. */
function prFilesByKey(observed: ReadonlyMap<string, Obs>): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const o of observed.values()) {
    if (sysName(o.sys) !== 'github' || o.fields.state !== 'merged') continue;
    const names = Object.keys(o.fields).filter((k) => k === 'files' || /^files_\d+$/.test(k)).sort((a, b) => (Number(a.slice(6)) || 1) - (Number(b.slice(6)) || 1));
    const files = names.flatMap((k) => str(o.fields[k]).split('\n').filter(Boolean));
    if (!files.length) continue;
    const keys = str(o.fields.keys) ? str(o.fields.keys).split(',') : ticketKeys(`${str(o.fields.branch)}\n${str(o.fields.title)}`, null);
    for (const k of keys) { const s = out.get(k) ?? new Set<string>(); for (const f of files) s.add(f); out.set(k, s); }
  }
  return new Map([...out].map(([k, s]) => [k, [...s].sort().slice(0, MAX_EVIDENCE_FILES)]));
}

/** What each ticket tells about its module: declared files (the `ref` rows), the files of the commits and merged pull requests that carry the key of its Jira link, and that link's components. */
function ticketFacts(ctx: Ctx, store: ReturnType<typeof openStore>, commitFiles: ReadonlyMap<string, string[]>): TicketFact[] {
  const rows = store.readKind('ticket', { defaults: false }), files = new Map<string, string[]>(), jira = new Map<string, { sys: string; xid: string }>();
  for (const r of store.readKind('ref', { defaults: false })) if (r.files !== null && typeof r.files === 'object' && !Array.isArray(r.files)) files.set(str(r.key), Object.keys(r.files as Record<string, unknown>).sort());
  for (const x of store.readKind('xref', { defaults: false })) if (x.type === 'ticket' && sysName(str(x.sys)) === 'jira' && !jira.has(str(x.id))) jira.set(str(x.id), { sys: str(x.sys), xid: str(x.xid) });
  const observed = newestObs(ctx), prFiles = prFilesByKey(observed);
  const epicOf = new Map(rows.map((t) => [str(t.key), str(t.epic)] as const)), epics = new Set(rows.map((t) => str(t.epic)).filter(Boolean));
  return rows.map((t) => str(t.key)).filter((k) => k && !epics.has(k) && !(k.startsWith('sp:') && !k.includes('/'))).sort().map((key) => {
    const j = jira.get(key), o = j ? obsFor(observed, j.sys, j.xid) : null;
    return { key, epic: epicOf.get(key) ?? '', files: files.get(key) ?? [], components: str(o?.fields.components).split(',').map((c) => c.trim()).filter(Boolean), commitFiles: (j && commitFiles.get(j.xid)) || [], prFiles: (j && prFiles.get(j.xid)) || [] };
  });
}
type TicketFact = { key: string; epic: string; files: string[]; components: string[]; commitFiles: string[]; prFiles: string[] };

async function modules(ctx: Ctx, args: Args<Opts>): Promise<number> {
  const { cochange, repo } = args.values, dry = Boolean(args.values['dry-run']);
  if (repo !== undefined && !REPO_ID.test(repo)) throw usage('--repo: an id of letters, digits and . _ : - (at most 64)');
  needBrain(ctx);
  const store = openStore(ctx);
  const repos = store.readKind('repo', { defaults: false }).map((r) => String(r.id));
  const want = repo === undefined ? undefined : repo.startsWith('repo:') ? repo : `repo:${repo}`;
  if (want !== undefined && !repos.includes(want)) throw usage(`unknown repository ${oneLine(want, 80)}: not in repos.jsonl (run plangraph ingest repos first)`);
  // the project repository, and every clone below the folder under its own id; a clone's paths and module ids carry its folder and name, so two repositories never share a module
  const clones = want === undefined ? [...cloneIds(workspaceRepos(ctx.root, ctx.dir).repos)].map(([dir, id]) => ({ dir, id: `repo:${slugOf(id)}`, slug: slugOf(id) ?? id, rel: `${path.relative(ctx.root, dir).split(path.sep).join('/')}/` })).filter((c) => repos.includes(c.id)) : [];
  const rootId = want ?? (repos.length === 1 ? repos[0] : repos.find((r) => r === `repo:${slugOf(path.basename(ctx.root))}`)) ?? '';
  if (!isRepoDir(ctx.root) && !clones.length) throw usage('the project folder is not a git repository');
  const targets = [...(isRepoDir(ctx.root) ? [{ dir: ctx.root, id: rootId, slug: '', rel: '' }] : []), ...clones];
  const people = new Set(store.readKind('person', { defaults: false }).map((p) => p.id).filter((i): i is string => typeof i === 'string'));
  const commits = readCommitFacts(ctx);
  const derived = targets.flatMap((t) => {
    let scan: ReturnType<typeof readRepo>;
    try { scan = readRepo(t.dir); } catch { throw usage('cannot read the repository'); }
    const manifests = new Map(scan.files.flatMap((f) => (f.text === undefined ? [] : [[f.path, f.text] as const])));
    const codeowners = ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'].map((p) => manifests.get(p) ?? '').join('\n');
    const mods = deriveModules({ repo: t.id, paths: scan.paths, manifests, codeowners, people, ...(cochange && t.rel === '' ? { commits } : {}) });
    if (t.rel === '') return mods;
    // a repository with no sub-module of its own is one product module of the workspace
    if (!mods.length && scan.paths.length) return [{ id: `mod:${t.slug}`, name: t.slug, paths: [`${t.rel}**`], source: 'directory' as const, conf: 'medium' as const, owners: [], repo: t.id }];
    return mods.map((m) => ({ ...m, id: m.id.replace(/^mod:/, `mod:${t.slug}-`), paths: m.paths.map((p) => `${t.rel}${p}`) }));
  });
  const cloneFiles = new Map<string, string[]>(); // the files of each clone's commits that name a tracked key, listed with the clone's folder
  if (clones.length) {
    const keys = new Set(store.readKind('xref', { defaults: false }).filter((x) => x.type === 'ticket').map((x) => str(x.xid)));
    for (const c of clones) for (const [k, fl] of commitFilesForKeys(c.dir, keys).byKey) cloneFiles.set(k, [...(cloneFiles.get(k) ?? []), ...fl.map((f) => `${c.rel}${f}`)]);
  }
  const merged = mergeModules(readModules(ctx.dir), derived);
  const by = (s: string): number => derived.filter((m) => m.source === s).length;
  const kept = merged.filter((m) => m.source === 'owner').length, stale = merged.filter((m) => m.stale === true).length;
  if (!dry) writeModules(ctx.dir, merged);
  const cfg = (ctx.config() as { modules?: { components?: unknown } }).modules?.components;
  const componentMap = cfg !== null && typeof cfg === 'object' && !Array.isArray(cfg) ? Object.fromEntries(Object.entries(cfg).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
  const map = linkTickets({ modules: merged.filter((m) => m.stale !== true), tickets: ticketFacts(ctx, store, new Map([...filesByKey(commits), ...cloneFiles])), componentMap });
  if (!dry) {
    const f = path.join(ctx.dir, 'cache', 'module-links.jsonl');
    precheckTargets(ctx, [f]);
    try { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); writeAtomicSafe(f, canonFile(map.links as unknown as Array<Record<string, unknown>>, { order: ['key', 'module', 'conf', 'why', 'spans', 'also'], id: (r: Record<string, unknown>) => String(r.key) } as never), { root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }
  }
  ctx.io.out(`modules: ${derived.length} derived (manifest ${by('manifest')}, codeowners ${by('codeowners')}, directory ${by('directory')}, cochange ${by('cochange')}), ${kept} kept from the owner, ${stale} stale; ${dry ? 'dry run, nothing written' : 'review .plangraph/modules.jsonl'}`);
  const c = map.coverage;
  ctx.io.out(`module links: ${c.mapped} of ${c.tickets} tickets mapped at medium confidence or better (${c.pct}%), ${c.low} low-confidence, ${c.unknown} unknown, ${c.spans} span several modules`);
  if (dry) for (const m of derived) ctx.io.out(`${m.id} ${m.source} ${m.conf}${m.owners.length ? ` ${m.owners.join(',')}` : ''}`);
  return 0;
}

export const commands: CommandMap = {
  'ingest modules': {
    run: modules as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { cochange: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, repo: { type: 'string' } },
    summary: 'derive product modules from manifests, CODEOWNERS and directories',
  },
};
