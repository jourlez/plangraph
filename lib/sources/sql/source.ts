// The sql source: what uses a database object, read-only from the clones, no database, no network, no process of its own beyond the injected `git` (docs/sources/SQL.md).
//   data_object  one row per table, view, procedure, function, trigger, type, sequence and synonym of each configured database project (.sqlproj)
//   edge `uses`  module -> object (evidence sql_read, sql_write, sql_exec, sql_trigger, sql_foreign_key), and with `scanClients`, repository -> object from its code
//                (sql_read, sql_write, sql_exec, ef_mapping, name_literal; the evidence names the file)
// Units: one `project:<repo id>:<path>` per project and one `clients:<repo id>` per clone. What cannot be known (dynamic SQL, a name that resolves to nothing) is an open item.
import path from 'node:path';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import type { HistoryRowDraft, HistorySink, Lane, OpenItemDraft, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { planClones, readRefs, readTree } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { parseBatch } from '../git/parse.ts';
import type { TreeEntry } from '../git/parse.ts';
import { extOf, isSecretFile, isVendored } from '../git/paths.ts';
import { CODE_EXTS, codeUses } from './code.ts';
import { buildModel, namesOf, projectFiles } from './project.ts';
import type { Model, Names } from './project.ts';
import type { ObjectKind } from './refs.ts';

export interface SqlSourceOptions extends CloneOptions {
  /** Absolute paths of .sqlproj files inside the clones. */
  projects: readonly string[];
  /** The schema of an unqualified name (default `dbo`). */
  defaultSchema?: string;
  /** Also read the repositories' code for what it uses (default false: it reads every code file of every repository). */
  scanClients?: boolean;
  /** Code files read per repository (default 10000). */
  maxScanFiles?: number;
  /** A file over this many bytes is not read (default 8 MiB). */
  maxFileBytes?: number;
  /** Repository (its id or its name) -> the branch to read instead of the default branch. */
  branches?: Readonly<Record<string, string>>;
}

const SOURCE = 'sql', LANE: Lane = { system: SOURCE };
const PROJECT = 'project:', CLIENTS = 'clients:';
const CHUNK_FILES = 300, CHUNK_BYTES = 32 * 1024 * 1024;
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.[a-z]+$|Tests?\.cs$|\.Tests\//;
const FILES_PER_ACCESS = 3, NAMED = 10;
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const inside = (dir: string, file: string): string | null => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : null; };
const top = (m: ReadonlyMap<string, number>): string => [...m].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, NAMED).map(([k, n]) => `${k} (${n})`).join(', ');
const first = (l: readonly string[]): string => `${l.slice(0, NAMED).join(', ')}${l.length > NAMED ? `, and ${l.length - NAMED} more` : ''}`;

const decode = (b: Buffer): string | null => {
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString('utf16le');
  if (b.includes(0)) return null; // binary
  return b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3).toString('utf8') : b.toString('utf8');
};

interface Project { unit: string; key: string; repo?: string; model?: Model; problems: OpenItemDraft[]; errors: string[] }

export function createSqlSource(o: SqlSourceOptions): Source {
  const exec: GitExec = o.exec ?? nodeGitExec, defaultSchema = o.defaultSchema ?? 'dbo', maxScan = o.maxScanFiles ?? 10000, maxBytes = o.maxFileBytes ?? 8 * 1024 * 1024;
  const repos = new Map<string, RepoRef>(), projects = new Map<string, Project>();
  const branches = new Map(Object.entries(o.branches ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  let names: Names = namesOf([], defaultSchema);
  const ids = new Map<string, string[]>(); // object key -> the ids that hold it, one per project

  /** The texts of the given files by path: one `cat-file --batch` per chunk; a secret or binary file is left out. */
  async function texts(dir: string, entries: readonly TreeEntry[], failed: (message: string) => void): Promise<Map<string, string>> {
    const out = new Map<string, string>(), wanted = entries.filter((e) => !isSecretFile(e.path));
    for (let i = 0; i < wanted.length;) {
      const chunk: TreeEntry[] = []; let bytes = 0;
      while (i < wanted.length && chunk.length < CHUNK_FILES && (chunk.length === 0 || bytes + (wanted[i] as TreeEntry).size <= CHUNK_BYTES)) { const e = wanted[i++] as TreeEntry; chunk.push(e); bytes += e.size; }
      try {
        const blobs = parseBatch(await exec(dir, ['cat-file', '--batch'], { input: `${[...new Set(chunk.map((e) => e.oid))].join('\n')}\n`, maxBytes: 512 * 1024 * 1024 }));
        for (const e of chunk) { const b = blobs.get(e.oid), t = b === undefined ? null : decode(b); if (t !== null) out.set(e.path, t); }
      } catch (e) { failed(`files: ${String((e as Error).message).slice(0, 200)}`); }
    }
    return out;
  }

  /** The tree of the configured branch of a repository, else of its default branch; a string says why there is none. */
  async function treeOf(repo: RepoRef): Promise<TreeEntry[] | string> {
    const state = await readRefs(exec, repo.dir);
    if (!state.ok) return 'git could not list the refs of the clone';
    const { id, name } = repo.identity, key = [id, name].map((k) => k.toLowerCase()).find((k) => branches.has(k));
    let ref = state.treeRef;
    if (key !== undefined) {
      const want = branches.get(key) as string;
      ref = (state.refs.find((r) => r.kind === 'remote' && r.short === want) ?? state.refs.find((r) => r.kind === 'branch' && r.short === want))?.tip;
      if (ref === undefined) return `the branch ${want} of sources.sql.branches is not in the clone (fetch it)`;
    }
    return ref === undefined ? 'the repository has no commits' : readTree(exec, repo.dir, ref);
  }

  async function readProject(file: string): Promise<Project> {
    const home = [...repos.values()].map((r) => ({ r, rel: inside(r.dir, file) })).filter((x) => x.rel !== null).sort((a, b) => b.r.dir.length - a.r.dir.length)[0];
    const outside = `${path.basename(path.dirname(file))}/${path.basename(file)}`; // never the whole path: it names the machine's user
    const p: Project = { unit: `${PROJECT}${outside}`, key: outside, problems: [], errors: [] };
    const gap = (text: string, needs?: string): Project => { p.problems.push({ class: 'gap', subject: p.key, text, ...(needs ? { needs } : {}) }); return p; };
    if (!home) return gap('The database project is not inside a clone under the roots: not read.', 'a .sqlproj path inside a clone, or sources.sql.roots');
    const rel = home.rel as string;
    p.repo = home.r.identity.id; p.key = `${p.repo}:${rel}`; p.unit = `${PROJECT}${p.key}`;
    const tree = await treeOf(home.r);
    if (typeof tree === 'string') return gap(`The database project was not read: ${tree}.`);
    const entry = tree.find((e) => e.path === rel);
    if (!entry) return gap('The database project is not in the tree that was read.', 'the branch that holds it (sources.sql.branches) or a correct path');
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const xml = (await texts(home.r.dir, [entry], (m) => p.errors.push(m))).get(rel);
    if (xml === undefined) return p;
    const picked = projectFiles(xml, dir, tree.map((e) => e.path)), want = new Set(picked.files);
    const entries = tree.filter((e) => want.has(e.path));
    const large = entries.filter((e) => e.size > maxBytes);
    if (large.length) p.problems.push({ class: 'limit', subject: `${p.key}:large`, text: `${large.length} SQL file(s) over ${maxBytes} bytes were not read: ${first(large.map((e) => e.path))}.` });
    const found = await texts(home.r.dir, entries.filter((e) => e.size <= maxBytes), (m) => p.errors.push(m));
    if (p.errors.length) return p;
    p.model = buildModel([...found].map(([f, text]) => ({ path: f, text })), defaultSchema);
    if (picked.missing.length) p.problems.push({ class: 'gap', subject: `${p.key}:missing`, text: `The project lists ${picked.missing.length} file(s) that are not there: ${first(picked.missing)}.` });
    return p;
  }

  async function plan(): Promise<SourceUnit[]> {
    const found = o.roots.length ? await planClones(o, exec) : { repos: [] as RepoRef[], duplicates: [] as string[] };
    repos.clear(); projects.clear(); ids.clear();
    for (const r of found.repos) repos.set(r.identity.id, r);
    for (const file of [...new Set(o.projects)].sort(cmp)) { const p = await readProject(file); projects.set(p.unit, p); }
    const kinds = new Map<string, ObjectKind>();
    for (const p of projects.values()) for (const ob of p.model?.objects.values() ?? []) { kinds.set(ob.key, ob.kind); (ids.get(ob.key) ?? ids.set(ob.key, []).get(ob.key) as string[]).push(`${p.key}#${ob.key}`); }
    names = namesOf(kinds, defaultSchema);
    const units = [...projects.values()].map((p) => ({ id: p.unit, label: p.key }));
    if (o.scanClients && kinds.size) units.push(...[...repos.values()].map((r) => ({ id: `${CLIENTS}${r.identity.id}`, label: r.identity.name })));
    return units;
  }

  const blank = (unit: string): SourceRun => ({ source: SOURCE, unit, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] });
  async function put(run: SourceRun, sink: HistorySink, kind: string, rows: HistoryRowDraft[], seen: string): Promise<void> {
    if (!rows.length) return;
    const r = await sink.put(kind, rows, { seen, source: SOURCE, unit: run.unit, complete: false });
    run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
  }
  async function gone(sink: HistorySink, kind: string, prefix: string, keep: ReadonlySet<string>, seen: string): Promise<void> {
    const missing = (await sink.existingIds(kind, prefix, LANE)).filter((i) => !keep.has(i));
    if (missing.length) await sink.markGone(kind, missing, seen);
  }
  const edge = (from: string, to: string, evidence: Array<{ kind: string; ref: string; weight: number }>, confidence: 'declared' | 'deterministic' | 'inferred'): HistoryRowDraft => ({
    v: HISTORY_VERSION, kind: 'edge', id: `uses|${from}|${to}`, src: { system: SOURCE, tenant: 'local', native_id: evidence[0]?.ref ?? to }, type: 'uses', from, to, evidence, confidence, confidence_history: [],
  });

  async function loadProject(p: Project, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(p.unit), seen = ctx.now().toISOString(), m = p.model;
    run.openItems.push(...p.problems); run.errors.push(...p.errors);
    if (!m) { run.complete = false; run.unseen = () => true; return run; }
    const idOf = (key: string): string => `${p.key}#${key}`;
    const rows: HistoryRowDraft[] = [...m.objects.values()].sort((a, b) => cmp(a.key, b.key)).map((ob) => ({
      v: HISTORY_VERSION, kind: 'data_object', id: idOf(ob.key), src: { system: SOURCE, tenant: 'local', native_id: ob.key },
      database: p.key, schema: ob.schema, name: ob.name, full_name: `${ob.schema}.${ob.name}`, object_kind: ob.kind, ...(p.repo ? { repo: p.repo } : {}), file: ob.file,
    }));
    const edges = m.links.map((l) => edge(idOf(l.from), idOf(l.to), l.accesses.map((a) => ({ kind: a, ref: l.file, weight: 1 })), 'deterministic')).sort((a, b) => cmp(a.id, b.id));
    run.fetched = rows.length; run.expected = rows.length;
    const item = (cls: OpenItemDraft['class'], part: string, text: string, needs?: string): void => { run.openItems.push({ class: cls, subject: `${p.key}:${part}`, text, ...(needs ? { needs } : {}) }); };
    if (m.dynamic.length) item('unverified', 'dynamic', `${m.dynamic.length} module(s) run dynamic SQL, so what they read or write is not known: ${first(m.dynamic)}.`, 'a hand search of those modules');
    if (m.unresolved.size) item('gap', 'unresolved', `${m.unresolved.size} name(s) used by modules are not objects of the project: ${top(m.unresolved)}.`);
    if (m.crossDatabase) item('gap', 'cross-database', `${m.crossDatabase} reference(s) to another database or server were not followed.`);
    if (m.duplicates.length) item('conflict', 'duplicates', `${m.duplicates.length} object(s) are created by more than one file: ${first(m.duplicates)}.`);
    await put(run, sink, 'data_object', rows, seen);
    await put(run, sink, 'edge', edges, seen);
    await gone(sink, 'data_object', `${p.key}#`, new Set(rows.map((r) => r.id)), seen);
    await gone(sink, 'edge', `uses|${p.key}#`, new Set(edges.map((r) => r.id)), seen);
    return run;
  }

  async function loadClient(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repoId = unit.id.slice(CLIENTS.length), repo = repos.get(repoId), run = blank(unit.id), seen = ctx.now().toISOString();
    if (!repo) throw new Error(`sql source: unit ${unit.id} is not in the plan`);
    const notRead = (text: string): SourceRun => { run.openItems.push({ class: 'gap', subject: repoId, text }); run.complete = false; run.unseen = () => true; return run; };
    const tree = await treeOf(repo);
    if (typeof tree === 'string') return tree === 'the repository has no commits' ? run : notRead(`The code was not scanned for database use: ${tree}.`);
    const code = tree.filter((e) => CODE_EXTS.has(extOf(e.path)) && !isVendored(e.path) && !TEST_PATH.test(e.path)).sort((a, b) => cmp(a.path, b.path));
    const large = code.filter((e) => e.size > maxBytes), scan = code.filter((e) => e.size <= maxBytes);
    const limit = (part: string, text: string): void => { run.openItems.push({ class: 'limit', subject: `${repoId}:${part}`, text }); };
    if (large.length) limit('large', `${large.length} code file(s) over ${maxBytes} bytes were not scanned for database names: ${first(large.map((e) => e.path))}.`);
    if (scan.length > maxScan) limit('files', `${scan.length} code files; the first ${maxScan} by path were scanned for database names.`);
    const found = new Map<string, Map<string, string[]>>(), generic = new Map<string, number>(), unresolved = new Map<string, number>(); // object key -> access -> files
    const add = (into: Map<string, number>, from: ReadonlyMap<string, number>): void => { for (const [k, n] of from) into.set(k, (into.get(k) ?? 0) + n); };
    for (const [file, text] of await texts(repo.dir, scan.slice(0, maxScan), (m) => run.errors.push(m))) {
      const r = codeUses(text, extOf(file), names);
      add(generic, r.generic); add(unresolved, r.unresolved);
      for (const u of r.uses) {
        const byAccess = found.get(u.key) ?? found.set(u.key, new Map()).get(u.key) as Map<string, string[]>;
        const files = byAccess.get(u.access) ?? byAccess.set(u.access, []).get(u.access) as string[];
        if (files.length < FILES_PER_ACCESS) files.push(file);
      }
    }
    const edges: HistoryRowDraft[] = [];
    for (const [key, byAccess] of found) {
      const evidence = [...byAccess].sort((a, b) => cmp(a[0], b[0])).flatMap(([kind, files]) => files.map((ref) => ({ kind, ref, weight: 1 })));
      for (const to of ids.get(key) ?? []) edges.push(edge(repoId, to, evidence, byAccess.has('ef_mapping') ? 'declared' : 'inferred'));
    }
    edges.sort((a, b) => cmp(a.id, b.id));
    run.fetched = edges.length; run.expected = edges.length;
    if (unresolved.size) run.openItems.push({ class: 'gap', subject: `${repoId}:unresolved`, text: `${unresolved.size} name(s) the code uses as database objects are not in a database project: ${top(unresolved)}.` });
    if (generic.size) run.openItems.push({ class: 'unverified', subject: `${repoId}:generic`, text: `Names too common to link from a bare string: ${top(generic)}.`, needs: 'a hand search for these names' });
    await put(run, sink, 'edge', edges, seen);
    // an edge is marked gone only when everything that could have made it again was read
    const whole = run.errors.length === 0 && scan.length <= maxScan && [...projects.values()].every((p) => p.model);
    if (whole) await gone(sink, 'edge', `uses|${repoId}|`, new Set(edges.map((r) => r.id)), seen); else run.complete = false;
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    if (unit.id.startsWith(CLIENTS)) return loadClient(unit, sink, ctx);
    const p = projects.get(unit.id);
    if (!p) throw new Error(`sql source: unit ${unit.id} is not in the plan`);
    const run = await loadProject(p, sink, ctx);
    // a branch setting that names no repository is a typo nobody would notice: said once, with the first project
    if (p === projects.values().next().value) for (const key of branches.keys()) {
      if (![...repos.values()].some((r) => r.identity.id.toLowerCase() === key || r.identity.name.toLowerCase() === key)) run.openItems.push({ class: 'gap', subject: `sources.sql.branches:${key}`, text: 'sources.sql.branches names a repository that is not under the roots.' });
    }
    return run;
  }
  return { id: SOURCE, kinds: ['data_object', 'edge'], plan, load };
}
