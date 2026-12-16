// The catalog source: what teams and tools have already declared about how repositories relate, read-only, no network, no code run, no process of its own beyond the injected `git`.
//   <repo id>     one unit per clone: its Backstage descriptors (`catalog-info.yaml`) and its CODEOWNERS, from the default branch tree
//                   edge `in`    entity -> repository, entity -> system (spec.system), entity -> parent component (spec.subcomponentOf), API -> the component that provides it
//                   edge `uses`  component -> API (consumesApis), entity -> entity (dependsOn)
//                   edge `owns`  owner -> entity (spec.owner), owner -> repository (CODEOWNERS, the last matching rule wins)
//   local/files   descriptor files named in `files` (outside the clones, or inside: then they also tie to that clone)
//   sbom          CycloneDX JSON files: `sbom` paths and the SBOM files committed in the clones; package rows, `pins` edges repository -> package, `uses` edges package -> package
//   edge_files    JSON Lines edge files (lib/sources/catalog/edges.ts): relations exported by other tools, read as they are written
// Every edge from here has confidence `declared` (a file said so) unless an edge file says `inferred`. A source never marks another source's rows gone: sweeps are by lane (`src.system` and `src.native_id`).
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import type { HistoryRowDraft, HistorySink, Lane, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { planClones, readBlobs, readRefs, readTree } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { baseName, hasControl, isVendored } from '../git/paths.ts';
import { CODEOWNERS_PATHS, ownerKind, ownership } from './codeowners.ts';
import { entityId, parseCatalogInfo } from './descriptor.ts';
import type { Entity, EntityRef } from './descriptor.ts';
import { parseEdgeLines } from './edges.ts';
import { parseCycloneDx } from './sbom.ts';

export interface CatalogSourceOptions extends CloneOptions {
  /** Absolute paths of descriptor files (Backstage YAML) outside the clones. */
  files?: readonly string[];
  /** Absolute paths of CycloneDX JSON files. */
  sbom?: readonly string[];
  /** Absolute paths of edge files (JSON Lines, lib/sources/catalog/edges.ts). */
  edgeFiles?: readonly string[];
}

const SOURCE = 'catalog';
export const FILES_UNIT = 'local/files', SBOM_UNIT = 'sbom', EDGES_UNIT = 'edge_files';
const MAX_DESCRIPTOR_BYTES = 1024 * 1024, MAX_SBOM_BYTES = 32 * 1024 * 1024, MAX_EDGE_FILE_BYTES = 16 * 1024 * 1024, MAX_PATHS = 100_000, MAX_DESCRIPTORS = 50, MAX_TREE_SBOMS = 5;
const DESCRIPTOR = /^catalog-info\.ya?ml$/i, TREE_SBOM = /(^|\/)(bom\.json|[^/]+\.(cdx|bom)\.json)$/i;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const inside = (dir: string, file: string): boolean => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

type Evidence = { kind: string; ref: string; weight: number };
const blank = (unit: string): SourceRun => ({ source: SOURCE, unit, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] });

/** Edges of one lane, merged by id: evidence is joined (at most five, sorted), `declared` wins over `inferred`. */
class EdgeSet {
  readonly rows = new Map<string, HistoryRowDraft>();
  readonly lane: Lane;
  constructor(lane: Lane) { this.lane = lane; }
  add(type: string, from: string, to: string, ev: Evidence, confidence: 'declared' | 'inferred' = 'declared'): void {
    const id = `${type}|${from}|${to}`, prior = this.rows.get(id);
    if (prior) {
      const list = prior.evidence as Evidence[];
      const known = list.find((e) => e.kind === ev.kind && e.ref === ev.ref);
      if (known) known.weight = Math.max(known.weight, ev.weight); else if (list.length < 5) { list.push(ev); list.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.ref, b.ref)); }
      if (confidence === 'declared') prior.confidence = 'declared';
      return;
    }
    this.rows.set(id, { v: HISTORY_VERSION, kind: 'edge', id, src: { system: SOURCE, tenant: 'local', native_id: this.lane.native_id as string }, type, from, to, evidence: [ev], confidence, confidence_history: [] });
  }
  list(): HistoryRowDraft[] { return [...this.rows.values()].sort((a, b) => cmp(a.id, b.id)); }
}

export function createCatalogSource(o: CatalogSourceOptions): Source {
  const exec: GitExec = o.exec ?? nodeGitExec;
  const byId = new Map<string, RepoRef>(), declaredIn = new Map<string, string>();
  let repos: RepoRef[] = [];

  async function plan(): Promise<SourceUnit[]> {
    const p = o.roots.length ? await planClones(o, exec) : { repos: [] as RepoRef[], duplicates: [] as string[] };
    repos = p.repos; byId.clear(); declaredIn.clear();
    for (const r of repos) byId.set(r.identity.id, r);
    const units: SourceUnit[] = repos.map((r) => ({ id: r.identity.id, label: r.identity.name }));
    if (o.files?.length) units.push({ id: FILES_UNIT, label: 'descriptor files' });
    if (o.sbom?.length || repos.length) units.push({ id: SBOM_UNIT, label: 'CycloneDX SBOMs' });
    if (o.edgeFiles?.length) units.push({ id: EDGES_UNIT, label: 'edge files' });
    return units;
  }

  async function put(run: SourceRun, sink: HistorySink, kind: string, rows: HistoryRowDraft[], seen: string): Promise<void> {
    if (!rows.length) return;
    const r: PutResult = await sink.put(kind, rows, { seen, source: SOURCE, unit: run.unit, complete: false });
    run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
  }
  /** Marks gone the edges of this lane that the load no longer returns. */
  async function sweep(sink: HistorySink, lane: Lane, keep: ReadonlySet<string>, seen: string, filter: (id: string) => boolean = () => true): Promise<void> {
    const missing = (await sink.existingIds('edge', '', lane)).filter((i) => !keep.has(i) && filter(i));
    if (missing.length) await sink.markGone('edge', missing, seen);
  }
  const home = (file: string): RepoRef | undefined => repos.find((r) => inside(r.dir, file));
  const relIn = (r: RepoRef, file: string): string => path.relative(r.dir, file).split(path.sep).join('/');

  /** The edges of the entities of one descriptor file. */
  function descriptorEdges(set: EdgeSet, run: SourceRun, unit: string, file: string, text: string, repoId: string | undefined): number {
    const parsed = parseCatalogInfo(text);
    for (const p of parsed.problems) run.openItems.push({ class: 'gap', subject: repoId ?? file, text: `${file}: ${p}.`, needs: 'a descriptor in the Backstage format, with the YAML features this reader supports (docs/sources/CATALOG.md)' });
    const ev = (e: Entity, field: string): Evidence => ({ kind: 'catalog_info', ref: `${file}#${e.id}${field}`.slice(0, 300), weight: 1 });
    for (const e of parsed.entities) {
      const prior = declaredIn.get(e.id);
      if (prior !== undefined && prior !== unit) run.openItems.push({ class: 'conflict', subject: e.id, text: `${e.id} is declared in more than one place (${prior} and ${unit}); the relations of both are kept.` });
      declaredIn.set(e.id, unit);
      if (repoId) set.add('in', e.id, repoId, ev(e, ''));
      if (e.owner) set.add('owns', `owner:${e.owner}`, e.id, ev(e, '.spec.owner'));
      const to = (r: EntityRef): string => entityId(r);
      if (e.system) set.add('in', e.id, to(e.system), ev(e, '.spec.system'));
      if (e.subcomponentOf) set.add('in', e.id, to(e.subcomponentOf), ev(e, '.spec.subcomponentOf'));
      for (const a of e.providesApis) set.add('in', to(a), e.id, ev(e, '.spec.providesApis'));
      for (const a of e.consumesApis) set.add('uses', e.id, to(a), ev(e, '.spec.consumesApis'));
      for (const d of e.dependsOn) set.add('uses', e.id, to(d), ev(e, '.spec.dependsOn'));
    }
    return parsed.entities.length;
  }

  async function loadRepo(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repoId = unit.id, repo = byId.get(repoId), run = blank(unit.id), seen = ctx.now().toISOString();
    if (!repo) throw new Error(`catalog source: unit ${unit.id} is not in the plan`);
    const state = await readRefs(exec, repo.dir);
    if (!state.ok || !state.treeRef) return run;
    const tree = await readTree(exec, repo.dir, state.treeRef);
    if (!tree.length) { run.errors.push('tree: the file list of the default branch could not be read'); return run; }
    const files = tree.filter((e) => !isVendored(e.path));
    const lane: Lane = { system: SOURCE, native_id: `repo:${repoId}` }, set = new EdgeSet(lane);
    let partial = false;

    // descriptors
    const descriptors = files.filter((e) => DESCRIPTOR.test(baseName(e.path)) && e.size <= MAX_DESCRIPTOR_BYTES).sort((a, b) => cmp(a.path, b.path));
    const tooBig = files.filter((e) => DESCRIPTOR.test(baseName(e.path)) && e.size > MAX_DESCRIPTOR_BYTES);
    if (tooBig.length) run.openItems.push({ class: 'limit', subject: repoId, text: `${tooBig.length} descriptor file(s) over 1 MiB were not read (first: ${tooBig[0]?.path}).` });
    if (descriptors.length > MAX_DESCRIPTORS) run.openItems.push({ class: 'limit', subject: repoId, text: `${descriptors.length} descriptor files; the first ${MAX_DESCRIPTORS} by path were read.` });
    const want = descriptors.slice(0, MAX_DESCRIPTORS);
    // CODEOWNERS: the first of GitHub's three places that exists
    const ownFile = CODEOWNERS_PATHS.map((p) => files.find((e) => e.path === p)).find((e): e is NonNullable<typeof e> => e !== undefined);
    let texts = new Map<string, string>();
    try { texts = await readBlobs(exec, repo.dir, [...want, ...(ownFile && ownFile.size <= 1 << 20 ? [ownFile] : [])]); } catch (e) { partial = true; run.errors.push(`files: ${String((e as Error).message).slice(0, 200)}`); }
    for (const d of want) { const t = texts.get(d.oid); if (t !== undefined) descriptorEdges(set, run, repoId, d.path, t, repoId); }

    // CODEOWNERS
    let gitOwned = new Set<string>();
    if (ownFile && ownFile.size > 1 << 20) run.openItems.push({ class: 'limit', subject: repoId, text: `${ownFile.path} is over 1 MiB and was not read.` });
    const ownText = ownFile ? texts.get(ownFile.oid) : undefined;
    if (ownFile && ownText !== undefined) {
      const paths = files.map((e) => e.path).sort(cmp);
      if (paths.length > MAX_PATHS) run.openItems.push({ class: 'limit', subject: repoId, text: `${paths.length} files; the first ${MAX_PATHS} by path were matched against CODEOWNERS.` });
      const own = ownership(ownText, paths.slice(0, MAX_PATHS));
      if (!own.complete) { partial = true; run.openItems.push({ class: 'limit', subject: repoId, text: `${ownFile.path}: matching stopped at its work limit; the owners found so far are written, the counts are partial.` }); }
      gitOwned = new Set((await sink.existingIds('edge', 'owns|', { system: 'git' })).filter((i) => i.endsWith(`|${repoId}`)));
      for (const s of own.owners) {
        const k = ownerKind(s.owner);
        if (!k) { run.openItems.push({ class: 'gap', subject: repoId, text: `${ownFile.path}: "${s.owner.slice(0, 60)}" is not an owner GitHub accepts (an email, @login or @org/team).` }); continue; }
        const from = k.kind === 'team' ? k.id : ctx.person({ system: 'git', ...(k.kind === 'email' ? { email: k.email } : { login: k.login }) });
        if (gitOwned.has(`owns|${from}|${repoId}`)) continue; // the git source reads the same file for people and keeps those edges
        const top = s.patterns.slice(0, 5);
        for (const p of top) set.add('owns', from, repoId, { kind: 'codeowners', ref: `${ownFile.path}:${p.pattern}`.slice(0, 300), weight: p.files });
      }
    }

    const list = set.list();
    run.fetched = list.length; run.expected = list.length;
    await put(run, sink, 'edge', list, seen);
    if (!partial) await sweep(sink, lane, new Set(set.rows.keys()), seen);
    return run;
  }

  async function loadFiles(sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(FILES_UNIT), seen = ctx.now().toISOString(), lane: Lane = { system: SOURCE, native_id: 'files' }, set = new EdgeSet(lane);
    let ok = true;
    for (const file of [...new Set(o.files ?? [])].sort(cmp)) {
      const text = readRegular(file, MAX_DESCRIPTOR_BYTES, run, 'descriptor file');
      if (text === undefined) { ok = false; continue; }
      const h = home(file);
      descriptorEdges(set, run, FILES_UNIT, h ? `${h.identity.id}:${relIn(h, file)}` : file, text, h?.identity.id);
    }
    const list = set.list();
    run.fetched = list.length; run.expected = list.length;
    await put(run, sink, 'edge', list, seen);
    if (ok) await sweep(sink, lane, new Set(set.rows.keys()), seen);
    return run;
  }

  /** The text of a regular file, or undefined with an open item (a link, a folder, a missing path or a file over `max`). */
  function readRegular(file: string, max: number, run: SourceRun, what: string): string | undefined {
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch { run.openItems.push({ class: 'gap', subject: file, text: `The ${what} does not exist or cannot be read.`, needs: `a correct path in sources.catalog` }); return undefined; }
    if (!st.isFile() || st.size > max) { run.openItems.push({ class: 'gap', subject: file, text: `Not a regular file, or over ${max / 1024 / 1024} MiB: not read.` }); return undefined; }
    try { return fs.readFileSync(file, 'utf8'); } catch { run.openItems.push({ class: 'gap', subject: file, text: `The ${what} cannot be read.` }); return undefined; }
  }

  async function loadSbom(sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(SBOM_UNIT), seen = ctx.now().toISOString(), lane: Lane = { system: SOURCE, native_id: 'sbom' }, set = new EdgeSet(lane);
    let complete = true;
    const docs: Array<{ ref: string; repo?: string; text: string; tree?: true }> = [];
    for (const file of [...new Set(o.sbom ?? [])].sort(cmp)) {
      const text = readRegular(file, MAX_SBOM_BYTES, run, 'SBOM file');
      if (text === undefined) { complete = false; continue; }
      const h = home(file);
      docs.push({ ref: h ? relIn(h, file) : file, ...(h ? { repo: h.identity.id } : {}), text });
    }
    for (const r of repos) {
      const state = await readRefs(exec, r.dir);
      if (!state.ok) { complete = false; continue; }
      if (!state.treeRef) continue;
      const tree = await readTree(exec, r.dir, state.treeRef);
      if (!tree.length) { complete = false; run.errors.push(`${r.identity.id}: the file list of the default branch could not be read`); continue; }
      const found = tree.filter((e) => TREE_SBOM.test(e.path) && !isVendored(e.path) && !hasControl(e.path) && e.size <= MAX_SBOM_BYTES).sort((a, b) => cmp(a.path, b.path));
      if (found.length > MAX_TREE_SBOMS) run.openItems.push({ class: 'limit', subject: r.identity.id, text: `${found.length} SBOM-like files; the first ${MAX_TREE_SBOMS} by path were read.` });
      const take = found.slice(0, MAX_TREE_SBOMS);
      let blobs = new Map<string, string>();
      try { blobs = await readBlobs(exec, r.dir, take); } catch (e) { complete = false; run.errors.push(`${r.identity.id}: ${String((e as Error).message).slice(0, 200)}`); }
      for (const e of take) { const t = blobs.get(e.oid); if (t !== undefined) docs.push({ ref: e.path, repo: r.identity.id, text: t, tree: true }); }
    }
    const gitPins = new Set(await sink.existingIds('edge', 'pins|', { system: 'git' })), gitPkgs = new Set(await sink.existingIds('package', '', { system: 'git' }));
    const pkgRows = new Map<string, HistoryRowDraft>();
    const seenDoc = new Set<string>();
    for (const d of docs) {
      const r = parseCycloneDx(d.text);
      if (!r.ok) {
        if (!(d.tree && /^not a CycloneDX/.test(r.error))) run.openItems.push({ class: 'gap', subject: d.repo ?? d.ref, text: `${d.ref}: not read: ${r.error}.`, needs: 'a CycloneDX JSON document' });
        continue;
      }
      const key = `${d.repo ?? ''}\n${d.ref}`;
      if (seenDoc.has(key)) continue;
      seenDoc.add(key);
      const { bom } = r;
      if (bom.truncated) run.openItems.push({ class: 'limit', subject: d.repo ?? d.ref, text: `${d.ref}: over the component or dependency limit; the first were read.` });
      if (bom.withoutPurl) run.excluded.push(`${d.ref}: ${bom.withoutPurl} component(s) without a package URL`);
      if (bom.services) run.excluded.push(`${d.ref}: ${bom.services} service entr${bom.services === 1 ? 'y' : 'ies'} noted, not stored`);
      for (const p of bom.packages) {
        if (!gitPkgs.has(p.id) && !pkgRows.has(p.id)) pkgRows.set(p.id, { v: HISTORY_VERSION, kind: 'package', id: p.id, src: { system: SOURCE, native_id: p.id }, ecosystem: p.ecosystem, name: p.name });
        if (d.repo) { const k = `pins|${d.repo}|${p.id}`; if (!gitPins.has(k)) set.add('pins', d.repo, p.id, { kind: 'sbom', ref: `${d.ref}@${p.version ?? ''}`.slice(0, 300), weight: 1 }); }
      }
      for (const [a, b] of bom.pairs) set.add('uses', a, b, { kind: 'sbom', ref: 'cyclonedx', weight: 1 });
    }
    const list = set.list(), pkgs = [...pkgRows.values()].sort((a, b) => cmp(a.id, b.id));
    run.fetched = list.length + pkgs.length; run.expected = run.fetched;
    await put(run, sink, 'package', pkgs, seen);
    await put(run, sink, 'edge', list, seen);
    if (complete && run.errors.length === 0) await sweep(sink, lane, new Set(set.rows.keys()), seen);
    return run;
  }

  async function loadEdgeFiles(sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(EDGES_UNIT), seen = ctx.now().toISOString(), lane: Lane = { system: SOURCE, native_id: 'edge_file' }, set = new EdgeSet(lane);
    let ok = true;
    for (const file of [...new Set(o.edgeFiles ?? [])].sort(cmp)) {
      const text = readRegular(file, MAX_EDGE_FILE_BYTES, run, 'edge file');
      if (text === undefined) { ok = false; continue; }
      const r = parseEdgeLines(text);
      if (r.refused) run.openItems.push({ class: 'gap', subject: file, text: `${r.refused} line(s) of the edge file were refused: ${r.problems.slice(0, 5).join('; ')}.`, needs: 'the edge file format of docs/sources/CATALOG.md' });
      if (r.truncated) { ok = false; run.openItems.push({ class: 'limit', subject: file, text: 'More than 20000 edges in the file; the first 20000 were read.' }); }
      for (const e of r.rows) set.add(e.type, e.from, e.to, { kind: e.source, ref: e.evidence === '' ? 'edge_file' : e.evidence, weight: 1 }, e.confidence);
    }
    const list = set.list();
    run.fetched = list.length; run.expected = list.length;
    await put(run, sink, 'edge', list, seen);
    if (ok) await sweep(sink, lane, new Set(set.rows.keys()), seen);
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    return unit.id === FILES_UNIT ? loadFiles(sink, ctx) : unit.id === SBOM_UNIT ? loadSbom(sink, ctx) : unit.id === EDGES_UNIT ? loadEdgeFiles(sink, ctx) : loadRepo(unit, sink, ctx);
  }
  return { id: SOURCE, kinds: ['edge', 'package'], plan, load };
}
