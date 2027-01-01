// The git source: one repository per unit. It reads a clone (any folder, through the injected GitExec) and writes drafts of the history kinds
//   repo        identity from the remote url, default branch, tags, contributors, branch counts, languages, build facts, direct packages, CODEOWNERS, submodules, README text
//   commit_ref  every commit header (author and committer through ctx.person, dates, subject, ticket keys, files and lines changed; no diffs)
//   package     one row per package a manifest names
//   edge        commit -> work item `references` (key in the message or in the name of the branch the commit is only on), person `owns` repo (CODEOWNERS),
//               repo `pins` package (a manifest names it)
// Read-only: the only git commands are log, rev-list, for-each-ref, ls-tree, cat-file, config. Nothing reaches a network. File contents are read from the
// object store (the default branch's tip), never from the working copy, so an unpushed edit or a checked-out feature branch changes nothing.
// A file named .env, a key or certificate, or an appsettings file is never read (the path of a settings file is recorded, its values never).
import { parseCodeowners } from '../../graph/repo.ts';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import { MAX_ROW_BYTES } from '../../history/kinds.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { docIds } from '../docs/classify.ts';
import { nodeGitExec, tryText } from './exec.ts';
import type { GitExec } from './exec.ts';
import { planClones, readBlobs, readRefs, readTree } from './access.ts';
import type { CloneOptions, RefState, RepoRef } from './access.ts';
import { isLockfile, isManifest, scanManifests } from './manifests.ts';
import type { PackageFact } from './manifests.ts';
import { AGG_FORMAT, isoOf, isSha, LOG_FORMAT, parseAgg, parseLog, ticketKeys } from './parse.ts';
import type { AggCommit, RawCommit, StatsMode } from './parse.ts';
import { extOf, isSettingsFile, isVendored } from './paths.ts';
import type { RepoIdentity } from './remote.ts';
import { MARK_MAX } from './watermark.ts';
import type { Watermarks } from './watermark.ts';
import { createHash } from 'node:crypto';
import { redactText } from '../../secrets/redact.ts';
import { availableParallelism } from 'node:os';

export interface GitSourceOptions extends CloneOptions {
  /** Where the last-read refs are remembered (default none: every load reads the whole history). */
  watermarks?: Watermarks;
  /** Read the whole history even when a watermark exists. */
  full?: boolean;
  /** The tracker the ticket keys belong to (default `jira`): a key `ACME-5` is the work item `jira:ACME-5`. */
  tracker?: string;
  /** The tracker's project keys. Given, only these are keys (and branch names may be lower case); not given, any `ABC-123` shape except known false positives. */
  projects?: readonly string[];
  /** What to read of each commit's change: `lines` (files, insertions and deletions; default; diffs every file, so it is by far the slowest part of a big history), `files` (only files_changed, from a tree comparison: about ten times faster) or `none`. */
  stats?: StatsMode;
  /** Clones read at the same time (default: the machine's cores, at most 6). */
  concurrency?: number;
  /** Rows per write (default 5000). */
  batchSize?: number;
  /** Characters of the README kept on the repo row (default 16384). */
  readmeBytes?: number;
}
export interface GitSource extends Source {
  /** Clones skipped by the last plan because another clone has the same repository id. */
  duplicates(): readonly string[];
}

const SOURCE = 'git';
const CAPS = { contributors: 500, tags: 500, packages: 3000, codeowners: 500, docs: 2000, manifests: 400, manifestBytes: 256 * 1024, subs: 100, dirs: 100, languages: 30, keysPerCommit: 20, bodyScan: 16 * 1024 };
const STALE_MS = 90 * 86400_000;
/** An unchanged clone is read again after this long anyway: the age of its branches (`stale_90d`) moves with time. */
const REREAD_MS = 7 * 86400_000;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** At most `n` bytes of `s`, cut at a character boundary. */
export function capBytes(s: string, n: number): { text: string; cut: boolean } {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= n) return { text: s, cut: false };
  return { text: b.subarray(0, n).toString('utf8').replace(/�+$/, ''), cut: true };
}
const dropCredentials = (url: string): string => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1').slice(0, 500);

function srcOf(id: RepoIdentity, nativeId: string, url?: string): HistoryRowDraft['src'] {
  return { system: SOURCE, tenant: id.org ?? id.host, native_id: nativeId, ...(url ? { url } : {}) };
}
function commitUrl(id: RepoIdentity, sha: string): string | undefined {
  return id.url && (id.host === 'azure-devops' || id.host === 'github') ? `${id.url}/commit/${sha}` : undefined;
}

interface Edge { type: string; from: string; to: string; evidence: Array<{ kind: string; ref: string; weight: number }>; confidence: 'declared' | 'deterministic' | 'inferred' }
function edgeRow(e: Edge, src: HistoryRowDraft['src']): HistoryRowDraft {
  const evidence = [...e.evidence].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.ref, b.ref));
  return { v: HISTORY_VERSION, kind: 'edge', id: `${e.type}|${e.from}|${e.to}`, src, type: e.type, from: e.from, to: e.to, evidence, confidence: e.confidence, confidence_history: [] };
}

export function createGitSource(o: GitSourceOptions): GitSource {
  const exec: GitExec = o.exec ?? nodeGitExec;
  const tracker = o.tracker ?? 'jira', stats: StatsMode = o.stats ?? 'lines', batch = Math.max(1, o.batchSize ?? 5000), readmeBytes = o.readmeBytes ?? 16384;
  const projects = o.projects ? new Set(o.projects.map((p) => p.toUpperCase())) : undefined;
  const byId = new Map<string, RepoRef>();
  let dups: string[] = [];

  async function plan(_ctx?: SourceContext, only?: readonly string[]): Promise<SourceUnit[]> {
    const p = await planClones(o, exec, { only, marks: o.watermarks, prefix: 'git-clone:' });
    byId.clear();
    for (const r of p.repos) byId.set(r.identity.id, r);
    dups = p.duplicates;
    return p.repos.map((r) => ({ id: r.identity.id, label: r.identity.name }));
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repo = byId.get(unit.id);
    if (!repo) throw new Error(`git source: unit ${unit.id} is not in the plan`);
    const { dir, identity } = repo, repoId = identity.id, seen = ctx.now().toISOString();
    const run: SourceRun = { source: SOURCE, unit: repoId, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const put = async (kind: string, rows: HistoryRowDraft[], complete = false): Promise<void> => {
      if (!rows.length && !complete) return;
      const r: PutResult = await sink.put(kind, rows, { seen, source: SOURCE, unit: repoId, complete });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
      if (r.trimmed) open({ class: 'limit', subject: repoId, text: 'Some months hold more commit detail than one history file takes; the largest commits there are stored without their file paths.' });
    };
    const open = (item: OpenItemDraft): void => { if (!run.openItems.some((i) => i.subject === item.subject && i.text === item.text)) run.openItems.push(item); };
    let partial = false; // a phase failed: nothing of this unit may be marked gone and the watermark does not move

    const state: RefState = await readRefs(exec, dir);
    if (!state.ok) { run.errors.push('refs: git could not list the refs of the clone'); return run; } // nothing is known, so nothing is written or marked gone
    const commitTips = [...new Set(state.refs.map((r) => r.tip))].sort();

    const wmKey = `git:${repoId}`;
    const shallow = (await tryText(exec, dir, ['rev-parse', '--is-shallow-repository']))?.trim() === 'true';
    // ---------- nothing changed ----------
    // The mark is the tips read, then `#digest.time` (no commit id, so it is not read as one): every ref with its tip, the default branch and the options
    // that shape the rows. The same digest means the same rows, so nothing of the repository is read again for a week.
    const digest = createHash('sha256').update(JSON.stringify([HISTORY_VERSION, stats, tracker, projects ? [...projects].sort() : null, readmeBytes, state.defaultBranch ?? '', shallow, state.refs.map((r) => `${r.name} ${r.tip}`).sort()])).digest('hex');
    let old = o.full ? undefined : await o.watermarks?.get(wmKey);
    // the mark lives in the git-ignored cache and the rows in the tracked history: rows that were reverted or cleaned away make the mark worthless
    if (old !== undefined && commitTips.length && !(await sink.existingIds('commit_ref', `${repoId}@`)).length) old = undefined;
    const [seenDigest, readAt] = (old?.split(',').find((t) => t.startsWith('#'))?.slice(1) ?? '').split('.');
    if (seenDigest === digest && ctx.now().getTime() - Number(readAt) < REREAD_MS) { run.expected = 0; return run; }
    const people = new Map<string, string>();
    const personOf = (name: string, email: string): string => {
      const k = `${name}\0${email}`;
      let id = people.get(k);
      if (id === undefined) { id = ctx.person({ system: 'git', ...(name ? { name } : {}), ...(email ? { email } : {}) }); people.set(k, id); }
      return id;
    };

    // ---------- commits ----------
    const oldTips = old ? old.split(',').filter(isSha) : [];
    const stdin = (): string => `${[...commitTips, ...oldTips.map((t) => `^${t}`)].join('\n')}\n`;
    const logArgs = (fmt: string, mode: StatsMode): string[] => ['log', '--no-color', '-M', ...(mode === 'lines' ? ['--numstat'] : mode === 'files' ? ['--name-only'] : []), `--format=${fmt}`, '--stdin'];

    let commits: RawCommit[] = [], agg: AggCommit[] | undefined, incremental = false, logOk = true;
    const emptyRepo = commitTips.length === 0;
    if (shallow) run.complete = false; // the authors before the cut are not seen
    if (shallow) open({ class: 'limit', subject: repoId, text: 'The clone is shallow: commits before the cut are not here, so counts and contributors cover only the part cloned.', needs: 'git fetch --unshallow in the clone' });
    if (!emptyRepo) {
      const read = async (useOld: boolean): Promise<void> => {
        const input = useOld ? stdin() : `${commitTips.join('\n')}\n`;
        const expected = Number((await tryText(exec, dir, ['rev-list', '--count', '--stdin'], { input }))?.trim());
        const parse = async (mode: StatsMode): Promise<RawCommit[]> => [...parseLog((await exec(dir, logArgs(LOG_FORMAT, mode), { input })).toString('utf8'), mode)];
        if (stats !== 'none') {
          try { commits = await parse(stats); }
          catch (e) {
            commits = await parse('none'); // when this fails too, the error is the caller's
            open({ class: 'limit', subject: repoId, text: `The commit log with file statistics could not be read (${String((e as Error).message).slice(0, 80)}); commits have no files_changed, insertions or deletions.` });
          }
        } else commits = await parse('none');
        if (Number.isFinite(expected)) run.expected = expected;
      };
      try { await read(oldTips.length > 0); incremental = oldTips.length > 0; }
      catch (e) {
        if (oldTips.length) { try { await read(false); } catch (e2) { partial = true; logOk = false; run.errors.push(`commit log: ${String((e2 as Error).message).slice(0, 200)}`); } }
        else { partial = true; logOk = false; run.errors.push(`commit log: ${String((e as Error).message).slice(0, 200)}`); }
        if (oldTips.length && !partial) open({ class: 'gap', subject: repoId, text: 'The last read refs are no longer in the clone (history was rewritten); the whole history was read again.' });
      }
      if (incremental) {
        try { agg = [...parseAgg((await exec(dir, ['log', '--no-color', `--format=${AGG_FORMAT}`, '--stdin'], { input: `${commitTips.join('\n')}\n` })).toString('utf8'))]; }
        catch (e) { partial = true; logOk = false; run.errors.push(`aggregate log: ${String((e as Error).message).slice(0, 200)}`); }
      }
    }
    run.fetched = commits.length;

    // ---------- branch tickets: commits that are only on a branch whose name carries a ticket key ----------
    const branchKeys = new Map<string, { keys: string[]; ref: string }>();
    if (state.treeRef && commits.length) {
      const named = state.refs.filter((r) => r.kind !== 'tag' && r.short !== state.defaultBranch && !r.name.endsWith('/HEAD')).map((r) => ({ r, keys: ticketKeys(r.short, { projects }) })).filter((x) => x.keys.length);
      if (named.length) {
        const text = await tryText(exec, dir, ['log', '--no-color', '--source', '--branches', '--remotes', '--format=%H%x1f%S', '--not', state.treeRef]);
        if (text === null) { partial = true; run.errors.push('branch tickets: the branch log could not be read'); }
        else {
          // `%S` names the ref as git was given it: `feature/x` for a local branch, `origin/feature/x` for a remote-tracking one
          const byRef = new Map(named.map((x) => [x.r.name.replace(/^refs\/(heads|remotes)\//, ''), { keys: x.keys, ref: x.r.short }]));
          for (const line of text.split('\n')) { const [sha, ref] = line.split('\x1f'); const k = ref ? byRef.get(ref.replace(/^refs\/(heads|remotes)\//, '')) : undefined; if (sha && k) branchKeys.set(sha, k); }
        }
      }
    }

    // ---------- commit rows and edges ----------
    const commitRows: HistoryRowDraft[] = [], edgeRows = new Map<string, HistoryRowDraft>();
    const aggAll: AggCommit[] = agg ?? commits.map((c) => ({ sha: c.sha, name: c.authorName, email: c.authorEmail, at: c.at }));
    for (const c of commits) {
      const id = `${repoId}@${c.sha}`, author = personOf(c.authorName, c.authorEmail), committer = personOf(c.committerName, c.committerEmail);
      const body = c.body.replace(/\s+$/, ''), nl = body.indexOf('\n'), subject = (nl < 0 ? body : body.slice(0, nl)).trim().slice(0, 2000);
      const text = capBytes(body, CAPS.bodyScan).text, fromText = ticketKeys(text, { projects }, CAPS.keysPerCommit), bk = branchKeys.get(c.sha);
      const all = [...new Set([...fromText, ...(bk?.keys ?? [])])].sort().slice(0, CAPS.keysPerCommit), src = srcOf(identity, c.sha, commitUrl(identity, c.sha));
      const x: Record<string, unknown> = {};
      if (committer !== author) x['git.committer'] = committer;
      if (c.ct && c.ct !== c.at) x['git.committed'] = isoOf(c.ct);
      if (c.parents.length > 1) x['git.parents'] = c.parents;
      commitRows.push({
        v: HISTORY_VERSION, kind: 'commit_ref', id, src, repo: repoId, sha: c.sha, date: isoOf(c.at), author, subject, work_items: all.map((k) => `${tracker}:${k}`),
        ...(c.files === undefined ? {} : { files_changed: c.files, insertions: c.insertions, deletions: c.deletions }), ...(c.paths === undefined ? {} : { paths: c.paths }), ...(Object.keys(x).length ? { x } : {}),
      });
      for (const k of all) {
        const ev: Edge['evidence'] = [];
        if (fromText.includes(k)) ev.push({ kind: 'commit_key', ref: c.sha, weight: 1 });
        if (bk?.keys.includes(k)) ev.push({ kind: 'branch_name', ref: bk.ref, weight: 1 });
        const e = edgeRow({ type: 'references', from: id, to: `${tracker}:${k}`, evidence: ev, confidence: 'deterministic' }, src);
        edgeRows.set(e.id, e);
      }
    }

    // ---------- repository aggregates ----------
    const byYear: Record<string, number> = {}, contrib = new Map<string, { commits: number; first: number; last: number }>();
    let firstAt = Infinity, newest: AggCommit | undefined;
    const tipSha = state.refs.find((r) => r.short === state.defaultBranch && r.kind !== 'tag')?.tip;
    let tipFound: AggCommit | undefined;
    for (const a of aggAll) {
      const y = isoOf(a.at).slice(0, 4);
      byYear[y] = (byYear[y] ?? 0) + 1;
      const p = personOf(a.name, a.email), cur = contrib.get(p);
      if (cur) { cur.commits++; if (a.at < cur.first) cur.first = a.at; if (a.at > cur.last) cur.last = a.at; } else contrib.set(p, { commits: 1, first: a.at, last: a.at });
      if (a.at < firstAt) firstAt = a.at;
      if (!newest || a.at > newest.at || (a.at === newest.at && a.sha > newest.sha)) newest = a;
      if (a.sha === tipSha) tipFound = a;
    }
    const topContrib = [...contrib].sort((a, b) => b[1].commits - a[1].commits || cmp(a[0], b[0]));
    if (topContrib.length > CAPS.contributors) open({ class: 'limit', subject: repoId, text: `${topContrib.length} contributors; the repo row lists the ${CAPS.contributors} with the most commits.` });
    const lastC = tipFound ?? newest;

    // ---------- tree ----------
    let build = { frameworks: [] as string[], sdk_versions: [] as string[], package_managers: [] as string[], lockfiles: [] as string[] };
    let packages: PackageFact[] = [], languages: Record<string, number> = {}, topDirs: string[] = [], docs: string[] = [], readme: string | undefined, settings: string[] = [];
    let codeowners: Array<{ pattern: string; owners: string[] }> = [], codeownersFile = '', submodules: Array<Record<string, unknown>> = [];
    if (!state.treeRef && !emptyRepo) open({ class: 'gap', subject: repoId, text: 'The clone has tags but no branch, so files (manifests, CODEOWNERS, documents) were not read.' });
    if (state.treeRef) {
      const tree = await readTree(exec, dir, state.treeRef);
      if (!tree.length) { partial = true; run.errors.push('tree: the file list of the default branch could not be read'); }
      const files = tree.filter((e) => !isVendored(e.path));
      const ext = new Map<string, number>();
      for (const e of files) { const x = extOf(e.path); if (x) ext.set(x, (ext.get(x) ?? 0) + 1); }
      languages = Object.fromEntries([...ext].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, CAPS.languages));
      topDirs = [...new Set(files.filter((e) => e.path.includes('/')).map((e) => e.path.slice(0, e.path.indexOf('/'))))].sort().slice(0, CAPS.dirs);
      settings = files.filter((e) => isSettingsFile(e.path)).map((e) => e.path).sort();
      docs = docIds(repoId, files.map((e) => e.path));
      if (docs.length > CAPS.docs) { open({ class: 'limit', subject: repoId, text: `${docs.length} documents; the repo row lists ${CAPS.docs}.` }); docs = docs.slice(0, CAPS.docs); }
      const manifests = files.filter((e) => isManifest(e.path) && e.size <= CAPS.manifestBytes).sort((a, b) => a.path.length - b.path.length || cmp(a.path, b.path));
      const tooBig = files.filter((e) => isManifest(e.path) && e.size > CAPS.manifestBytes);
      if (tooBig.length) open({ class: 'limit', subject: repoId, text: `${tooBig.length} manifest file(s) over ${CAPS.manifestBytes / 1024} KB were not read (first: ${tooBig[0]?.path}).` });
      if (manifests.length > CAPS.manifests) open({ class: 'limit', subject: repoId, text: `${manifests.length} manifest files; the ${CAPS.manifests} nearest the root were read.` });
      const ownFile = ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'].map((p) => files.find((e) => e.path === p)).find(Boolean);
      const readmeEntry = files.find((e) => /^readme(\.(md|markdown|txt|rst))?$/i.test(e.path));
      const mods = files.find((e) => e.path === '.gitmodules');
      const want = [...manifests.slice(0, CAPS.manifests), ...[ownFile, mods].filter((e): e is NonNullable<typeof e> => !!e && e.size <= 1 << 20), ...(readmeEntry && readmeEntry.size <= 4 << 20 ? [readmeEntry] : [])];
      let texts = new Map<string, string>();
      try { texts = await readBlobs(exec, dir, want); } catch (e) { partial = true; run.errors.push(`files: ${String((e as Error).message).slice(0, 200)}`); }
      const manifestTexts = new Map<string, string>();
      for (const e of manifests.slice(0, CAPS.manifests)) { const t = texts.get(e.oid); if (t !== undefined) manifestTexts.set(e.path, t); }
      const facts = scanManifests(manifestTexts, files.filter((e) => isLockfile(e.path)).map((e) => e.path).sort());
      build = facts.build; packages = facts.packages;
      if (packages.length > CAPS.packages) { open({ class: 'limit', subject: repoId, text: `${packages.length} direct dependencies; the repo row lists ${CAPS.packages}.` }); packages = packages.slice(0, CAPS.packages); }
      if (ownFile) { const t = texts.get(ownFile.oid); if (t !== undefined) { codeownersFile = ownFile.path; codeowners = parseCodeowners(t).slice(0, CAPS.codeowners); } }
      if (readmeEntry) { const t = texts.get(readmeEntry.oid); if (t !== undefined) readme = capBytes(redactText(t).text, readmeBytes).text; } // removed before the cut, which could leave half a secret
      const gm = mods ? texts.get(mods.oid) : undefined;
      if (gm) {
        let cur: Record<string, unknown> | null = null;
        for (const raw of gm.split('\n').slice(0, 2000)) {
          const line = raw.trim(), h = /^\[submodule\s+"([^"]{1,200})"\]$/.exec(line);
          if (h) { cur = { name: h[1] }; submodules.push(cur); continue; }
          const kv = /^(path|url)\s*=\s*(.{1,500})$/.exec(line);
          if (cur && kv) cur[kv[1] as string] = kv[1] === 'url' ? dropCredentials(kv[2] as string) : kv[2];
        }
        submodules = submodules.slice(0, CAPS.subs);
      }
    }

    // ---------- repo row ----------
    const now = ctx.now().getTime();
    const names = new Map<string, number>();
    for (const r of state.refs) if (r.kind !== 'tag' && !r.name.endsWith('/HEAD')) names.set(r.short, Math.max(names.get(r.short) ?? 0, r.date));
    const tags = state.refs.filter((r) => r.kind === 'tag').map((r) => r.short).sort();
    if (tags.length > CAPS.tags) open({ class: 'limit', subject: repoId, text: `${tags.length} tags; the repo row lists ${CAPS.tags}.` });
    const x: Record<string, unknown> = {};
    if (settings.length) x['git.settings_files'] = settings;
    if (codeownersFile) x['git.codeowners_file'] = codeownersFile;
    const row: HistoryRowDraft = {
      v: HISTORY_VERSION, kind: 'repo', id: repoId, src: srcOf(identity, identity.name, identity.url), host: identity.host,
      ...(identity.org ? { org: identity.org } : {}), ...(identity.project ? { project: identity.project } : {}), name: identity.name, ...(identity.url ? { url: identity.url } : {}),
      ...(state.defaultBranch ? { default_branch: state.defaultBranch } : {}),
      ...(logOk ? { commit_count: aggAll.length, ...(Number.isFinite(firstAt) ? { first_commit: isoOf(firstAt) } : {}),
        ...(lastC ? { last_commit: { sha: lastC.sha, date: isoOf(lastC.at), author: personOf(lastC.name, lastC.email) } } : {}),
        contributors: topContrib.slice(0, CAPS.contributors).map(([person, c]) => ({ person, commits: c.commits, first: isoOf(c.first), last: isoOf(c.last) })), commits_by_year: byYear } : {}),
      branches: { count: names.size, stale_90d: [...names.values()].filter((d) => d * 1000 < now - STALE_MS).length },
      languages, build, packages: packages.map((p) => ({ ecosystem: p.ecosystem, name: p.name, ...(p.spec ? { spec: p.spec } : {}), scope: p.scope, file: p.file })),
      codeowners, docs, tags: tags.slice(0, CAPS.tags), top_level_dirs: topDirs, submodules,
      ...(readme !== undefined ? { readme_text: readme } : {}), ...(Object.keys(x).length ? { x } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES) { delete row.readme_text; open({ class: 'limit', subject: repoId, text: 'The repo row was over the row size cap; the README text was left out.' }); }

    // ---------- package rows and pins and owns edges ----------
    const pkgRows = new Map<string, HistoryRowDraft>(), pins = new Map<string, Set<string>>(), owns = new Map<string, Set<string>>();
    const repoSrc = srcOf(identity, identity.name, identity.url), add = (m: Map<string, Set<string>>, k: string, ref: string): void => { (m.get(k) ?? m.set(k, new Set()).get(k) as Set<string>).add(ref); };
    for (const p of packages) {
      const name = p.name, pid = `${p.ecosystem}:${name}`;
      pkgRows.set(pid, { v: HISTORY_VERSION, kind: 'package', id: pid, src: { system: SOURCE, native_id: pid }, ecosystem: p.ecosystem, name });
      add(pins, pid, `${p.file}@${p.spec ?? ''}`);
    }
    for (const rule of codeowners) for (const owner of rule.owners) {
      const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(owner) ? owner : undefined, login = /^@[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/.test(owner) ? owner.slice(1) : undefined;
      if (!email && !login) continue; // a team (@org/team) is not a person
      add(owns, ctx.person({ system: 'git', ...(email ? { email } : { login: login as string }) }), `${codeownersFile}:${rule.pattern}`);
    }
    const declared = (type: string, from: (k: string) => string, to: (k: string) => string, m: Map<string, Set<string>>): HistoryRowDraft[] =>
      [...m].map(([k, refs]) => edgeRow({ type, from: from(k), to: to(k), evidence: [...refs].map((ref) => ({ kind: 'declared', ref, weight: 1 })), confidence: 'declared' }, repoSrc));
    const pinRows = declared('pins', () => repoId, (k) => k, pins), ownRows = declared('owns', (k) => k, () => repoId, owns);

    // ---------- write ----------
    await put('repo', [row], true);
    await put('package', [...pkgRows.values()].sort((a, b) => cmp(a.id, b.id)));
    for (let i = 0; i < commitRows.length; i += batch) await put('commit_ref', commitRows.slice(i, i + batch));
    const edges = [...edgeRows.values(), ...pinRows, ...ownRows].sort((a, b) => cmp(a.id, b.id));
    for (let i = 0; i < edges.length; i += batch) await put('edge', edges.slice(i, i + batch));

    // ---------- what the source no longer has ----------
    const gone = async (kind: string, prefix: string, keep: ReadonlySet<string>, filter?: (id: string) => boolean, lane?: { system: string }): Promise<void> => {
      const missing = (await sink.existingIds(kind, prefix, lane)).filter((i) => !keep.has(i) && (!filter || filter(i)));
      if (missing.length) await sink.markGone(kind, missing, seen);
    };
    if (!partial) {
      await gone('edge', `pins|${repoId}|`, new Set(pinRows.map((e) => e.id)), undefined, { system: SOURCE }); // only its own: the catalog source also writes pins and owns edges
      await gone('edge', 'owns|', new Set(ownRows.map((e) => e.id)), (i) => i.endsWith(`|${repoId}`), { system: SOURCE });
      if (!incremental && !emptyRepo) {
        await gone('commit_ref', `${repoId}@`, new Set(commitRows.map((r) => r.id)));
        await gone('edge', `references|${repoId}@`, new Set([...edgeRows.keys()]));
      } else if (emptyRepo) {
        await gone('commit_ref', `${repoId}@`, new Set());
        await gone('edge', `references|${repoId}@`, new Set());
      }
      if (o.watermarks) {
        const mark = [...commitTips, `#${digest}.${ctx.now().getTime()}`].join(',');
        if (mark.length > MARK_MAX) open({ class: 'limit', subject: repoId, text: `${commitTips.length} ref tips are too many to remember, so every run reads the whole history of this repository.` });
        await o.watermarks.set(wmKey, mark);
      }
    }
    run.excluded = [];
    return run;
  }

  const concurrency = Math.max(1, o.concurrency ?? Math.min(6, availableParallelism()));
  return { id: SOURCE, kinds: ['repo', 'commit_ref', 'package', 'edge'], concurrency, plan, load, duplicates: () => dups };
}
