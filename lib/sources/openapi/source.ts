// The openapi source: API contracts and who uses them, read-only, no network, no process of its own beyond the injected `git`.
//   api_operation  one row per operation of each configured contract: an OpenAPI document (JSON), an AsyncAPI document (JSON), a protobuf .proto file or a GraphQL schema (lib/sources/openapi/contracts.ts):
//                  method, path template (or rpc path, channel address, Type.field), operation id, tags, deprecated, spec title, version, servers
//   edge `uses`    repository -> operation, from (a) a Kiota lock file in the repository (`kiota-lock.json`, declared by the lock: its include and exclude patterns pick the operations)
//                  and (b) with `scanClients`, a string literal in the repository's code that calls the operation's path (lib/sources/openapi/match.ts; confidence `inferred`: a heuristic, the evidence names the file)
//                  A document may name its provider, the repository that serves it; `aspnetRoutes` reads a provider's routes from its C# (lib/sources/openapi/aspnet.ts).
// Units: `specs` (the documents) and one `clients:<repo id>` per clone. Nothing is evaluated; every document and file is untrusted data.
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { planClones, readBlobs, readRefs, readTree } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { extOf, hasControl, isVendored } from '../git/paths.ts';
import type { TreeEntry } from '../git/parse.ts';
import { aspnetRoutes } from './aspnet.ts';
import { isHttpMethod, parseContract } from './contracts.ts';
import { routeMatcher } from './match.ts';
import { kiotaOps, normalizePath, parseKiotaLock } from './parse.ts';
import type { ApiOp, ApiSpec } from './parse.ts';

export interface OpenapiSourceOptions extends CloneOptions {
  /** The contract documents: an absolute path, or a path with the repository that serves it and the prefix its clients leave out. */
  specs: readonly (string | { path: string; provider?: string; stripPrefix?: string })[];
  /** Repositories whose ASP.NET routes are read from their C# files (default none). */
  aspnetRoutes?: readonly { provider: string; stripPrefix?: string }[];
  /** Also read the repositories' code for string literals that end with an operation path (default false: it reads every code file of every repository). */
  scanClients?: boolean;
  /** Code files read per repository when scanning (default 3000). */
  maxScanFiles?: number;
}

const SOURCE = 'openapi';
const SPECS_UNIT = 'specs', CLIENT_PREFIX = 'clients:';
const MAX_SPEC_BYTES = 32 * 1024 * 1024, MAX_CODE_BYTES = 2 * 1024 * 1024, MAX_ROUTE_FILES = 20_000, CHUNK_FILES = 300, CHUNK_BYTES = 32 * 1024 * 1024;
const CODE_EXTS = new Set(['cs', 'vb', 'fs', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'java', 'kt', 'py', 'go', 'rb', 'php', 'swift', 'rs', 'scala', 'dart', 'html', 'htm']);
// a test project's routes are not the application's; only files that can declare a route or a constant are parsed
const TEST_PATH = /(^|\/)([Tt]ests?|[^/]*[._-][Tt]ests?|[^/]*Tests)\/|Tests\.cs$/;
const ROUTE_TEXT = /\[\s*(Http[A-Z]|Route|ApiController|Area)|class\s+\w*Controller|const\s+string|\.Map(Get|Post|Put|Delete|Patch|Group)\b/;
const STATIC_UNIT = 'aspnet-routes';
// a test or a page of the documentation that names a path does not call it
const NOT_A_CALLER = /(^|\/)([Tt]ests?|e2e|__tests__|__mocks__|docs|\.[^/]*|[^/]*[._-][Tt]ests?|[^/]*Tests)\/|[._](test|spec)\.[cm]?[jt]sx?$|Tests\.cs$|(^|\/)test_[^/]*\.py$|_test\.(go|py)$/;
const pathKey = (p: string): string => normalizePath(p).toLowerCase();
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const inside = (dir: string, file: string): boolean => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

/** `repo` owns the operations; `provider` is set when the configuration says who serves them, and that repository is not read for callers. */
interface LoadedSpec { key: string; repo?: string | undefined; provider?: string | undefined; strip?: string | undefined; spec: ApiSpec }
const opId = (specKey: string, o: ApiOp): string => `${specKey}#${o.method.toUpperCase()} ${o.path}`;

export function createOpenapiSource(o: OpenapiSourceOptions): Source {
  const exec: GitExec = o.exec ?? nodeGitExec, maxScan = o.maxScanFiles ?? 3000;
  const byId = new Map<string, RepoRef>();
  let specs: LoadedSpec[] = [];
  const problems: OpenItemDraft[] = [];
  let routesMissed = false;

  /** The clone a configuration names, by id or by name; an open item when there is none or more than one. */
  function provider(named: string): RepoRef | undefined {
    const want = named.toLowerCase(), hits = [...byId.values()].filter((r) => r.identity.id === want || r.identity.name.toLowerCase() === want);
    if (hits.length === 1) return hits[0];
    problems.push({ class: 'gap', subject: named, text: hits.length ? 'More than one clone has this name; name the provider by its repository id.' : 'The provider is not a clone under the roots: no repository is recorded as serving these operations.', needs: 'the repository name or id in sources.openapi' });
    return undefined;
  }

  /** The files of `entries` with their text, read in bounded chunks; a chunk git cannot read is reported. */
  async function* texts(dir: string, entries: readonly TreeEntry[], failed: (e: Error) => void): AsyncGenerator<[TreeEntry, string]> {
    for (let i = 0; i < entries.length;) {
      const chunk: TreeEntry[] = []; let bytes = 0;
      while (i < entries.length && chunk.length < CHUNK_FILES && (chunk.length === 0 || bytes + (entries[i] as TreeEntry).size <= CHUNK_BYTES)) { const e = entries[i] as TreeEntry; i++; chunk.push(e); bytes += e.size; }
      let read: Map<string, string>;
      try { read = await readBlobs(exec, dir, chunk); } catch (e) { failed(e as Error); continue; }
      for (const e of chunk) { const t = read.get(e.oid); if (t !== undefined) yield [e, t]; }
    }
  }

  async function treeOf(repo: RepoRef): Promise<TreeEntry[] | undefined> {
    const state = await readRefs(exec, repo.dir);
    return state.ok && state.treeRef ? readTree(exec, repo.dir, state.treeRef) : undefined;
  }

  /** The routes a provider declares, without those a document already names for it. */
  async function readRoutes(want: { provider: string; stripPrefix?: string }): Promise<void> {
    const repo = provider(want.provider), tree = repo ? await treeOf(repo) : undefined;
    if (!repo || !tree) { routesMissed = true; return; }
    const id = repo.identity.id, sources: string[] = [];
    const all = tree.filter((e) => extOf(e.path) === 'cs' && !isVendored(e.path) && !hasControl(e.path) && !TEST_PATH.test(e.path)).sort((a, b) => cmp(a.path, b.path));
    const files = all.filter((e) => e.size <= MAX_CODE_BYTES).slice(0, MAX_ROUTE_FILES);
    if (files.length < all.length) problems.push({ class: 'limit', subject: id, text: `${all.length - files.length} C# file(s) were not read for routes (over 2 MiB, or past the first ${MAX_ROUTE_FILES}).` });
    for await (const [, t] of texts(repo.dir, files, (e) => { routesMissed = true; problems.push({ class: 'gap', subject: id, text: `C# files could not be read for routes: ${e.message.slice(0, 200)}` }); })) if (ROUTE_TEXT.test(t)) sources.push(t);
    const r = aspnetRoutes(sources);
    if (r.unknown) problems.push({ class: 'gap', subject: id, text: `${r.unknown} route(s) could not be read from the C# text and were left out (an unknown constant, or a route group from another file).` });
    if (r.truncated) problems.push({ class: 'limit', subject: id, text: 'More than 5000 routes; 5000 were loaded.' });
    const named = new Set(specs.filter((s) => s.repo === id).flatMap((s) => s.spec.ops.map((o) => `${o.method} ${pathKey(o.path)}`)));
    specs.push({ key: `${id}:${STATIC_UNIT}`, repo: id, provider: id, strip: want.stripPrefix, spec: { servers: [], truncated: r.truncated, ops: r.ops.filter((o) => !named.has(`${o.method} ${pathKey(o.path)}`)) } });
  }

  async function readSpecs(): Promise<void> {
    const p = o.roots.length ? await planClones(o, exec) : { repos: [] as RepoRef[], duplicates: [] as string[] };
    byId.clear(); for (const r of p.repos) byId.set(r.identity.id, r);
    specs = []; problems.length = 0; routesMissed = false;
    const wanted = new Map(o.specs.map((s) => (typeof s === 'string' ? { path: s } : s)).map((s) => [s.path, s]));
    for (const file of [...wanted.keys()].sort(cmp)) {
      const entry = wanted.get(file) as { path: string; provider?: string; stripPrefix?: string };
      let st: fs.Stats;
      try { st = fs.lstatSync(file); } catch { problems.push({ class: 'gap', subject: file, text: 'The OpenAPI document does not exist or cannot be read.', needs: 'a correct path in sources.openapi.specs' }); continue; }
      if (!st.isFile() || st.size > MAX_SPEC_BYTES) { problems.push({ class: 'gap', subject: file, text: 'Not a regular file, or over 32 MiB: not read.' }); continue; }
      const { result: r } = parseContract(file, fs.readFileSync(file, 'utf8'));
      if (!r.ok) { problems.push({ class: 'gap', subject: file, text: `Not read: ${r.error}.`, needs: 'the document as JSON (OpenAPI, AsyncAPI), a .proto file or a GraphQL schema' }); continue; }
      if (r.spec.duplicates) problems.push({ class: 'gap', subject: file, text: `${r.spec.duplicates} operation(s) repeat the method and path of another and were left out.` });
      if (r.spec.truncated) problems.push({ class: 'limit', subject: file, text: 'More than 5000 operations; the first 5000 by path were loaded.' });
      const home = p.repos.find((rp) => inside(rp.dir, file)), key = `${home ? home.identity.id : 'local/specs'}:${home ? path.relative(home.dir, file).split(path.sep).join('/') : file}`;
      const served = entry.provider === undefined ? undefined : provider(entry.provider)?.identity.id;
      specs.push({ key, repo: entry.provider === undefined ? home?.identity.id : served, provider: served, strip: entry.stripPrefix, spec: r.spec });
    }
    for (const want of o.aspnetRoutes ?? []) await readRoutes(want);
  }

  async function plan(): Promise<SourceUnit[]> {
    await readSpecs();
    return [{ id: SPECS_UNIT, label: 'OpenAPI documents' }, ...(specs.length ? [...byId.values()].map((r) => ({ id: `${CLIENT_PREFIX}${r.identity.id}`, label: r.identity.name })) : [])];
  }

  const blank = (unit: string): SourceRun => ({ source: SOURCE, unit, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] });
  async function put(run: SourceRun, sink: HistorySink, kind: string, rows: HistoryRowDraft[], seen: string): Promise<void> {
    if (!rows.length) return;
    const r: PutResult = await sink.put(kind, rows, { seen, source: SOURCE, unit: run.unit, complete: false });
    run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
  }
  async function gone(sink: HistorySink, kind: string, prefix: string, keep: ReadonlySet<string>, seen: string): Promise<void> {
    const missing = (await sink.existingIds(kind, prefix, { system: SOURCE })).filter((i) => !keep.has(i)); // only its own rows: other sources write `uses` edges from the same repository
    if (missing.length) await sink.markGone(kind, missing, seen);
  }

  async function loadSpecs(sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(SPECS_UNIT), seen = ctx.now().toISOString();
    run.openItems.push(...problems);
    const rows: HistoryRowDraft[] = [];
    for (const s of specs) for (const op of s.spec.ops) {
      const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'api_operation', id: opId(s.key, op), src: { system: SOURCE, tenant: 'local', native_id: `${op.method.toUpperCase()} ${op.path}` }, spec: s.key, method: op.method.toUpperCase(), path: op.path };
      if (op.operationId) row.operation_id = op.operationId;
      if (op.summary) row.summary = op.summary;
      if (op.tags) row.tags = op.tags;
      if (op.deprecated) row.deprecated = true;
      if (s.spec.title) row.spec_title = s.spec.title;
      if (s.spec.version) row.spec_version = s.spec.version;
      if (s.spec.servers.length) row.servers = s.spec.servers;
      if (s.repo) row.repo = s.repo;
      rows.push(row);
    }
    run.fetched = rows.length; run.expected = rows.length;
    await put(run, sink, 'api_operation', rows, seen);
    const keep = new Set(rows.map((r) => r.id));
    for (const prefix of new Set([...specs.map((s) => s.key.slice(0, s.key.indexOf(':') + 1)), 'local/specs:'])) await gone(sink, 'api_operation', prefix, new Set([...keep].filter((i) => i.startsWith(prefix))), seen);
    // routes of a provider that is no longer read: their rows have no document whose folder would name them
    if (!routesMissed) {
      const old = (await sink.existingIds('api_operation', '')).filter((i) => i.includes(`:${STATIC_UNIT}#`) && !keep.has(i));
      if (old.length) await sink.markGone('api_operation', old, seen);
    }
    return run;
  }

  async function loadClient(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repoId = unit.id.slice(CLIENT_PREFIX.length), repo = byId.get(repoId), run = blank(unit.id), seen = ctx.now().toISOString();
    if (!repo) throw new Error(`openapi source: unit ${unit.id} is not in the plan`);
    const tree = await treeOf(repo);
    if (!tree) return run;
    const ops = specs.flatMap((s) => s.spec.ops.filter((op) => isHttpMethod(op.method)).map((op) => ({ s, op, id: opId(s.key, op) }))); // consumers are read for the HTTP formats only
    const edges = new Map<string, HistoryRowDraft>();
    const link = (to: string, kind: 'kiota_lock' | 'route_literal', ref: string, confidence: 'declared' | 'inferred'): void => {
      const id = `uses|${repoId}|${to}`, prior = edges.get(id);
      if (prior) { const ev = prior.evidence as Array<{ kind: string; ref: string; weight: number }>; if (ev.length < 5 && !ev.some((e) => e.ref === ref)) ev.push({ kind, ref, weight: 1 }); if (confidence === 'declared') prior.confidence = 'declared'; return; }
      edges.set(id, { v: HISTORY_VERSION, kind: 'edge', id, src: { system: SOURCE, tenant: 'local', native_id: ref }, type: 'uses', from: repoId, to, evidence: [{ kind, ref, weight: 1 }], confidence, confidence_history: [] });
    };
    // Kiota locks: small files, always read
    const locks = tree.filter((e) => /(^|\/)kiota-lock\.json$/i.test(e.path) && e.size <= 1024 * 1024);
    for (const [oid, text] of await readBlobs(exec, repo.dir, locks)) {
      const lock = parseKiotaLock(text), entry = locks.find((e) => e.oid === oid);
      if (!lock || !entry) continue;
      for (const i of kiotaOps(lock, ops.map((x) => x.op))) link((ops[i] as { id: string }).id, 'kiota_lock', entry.path, 'declared');
    }
    // route literals: opt-in, bounded
    if (o.scanClients) {
      const called = ops.filter((x) => x.s.provider !== repoId), match = routeMatcher(called.map((x) => ({ path: x.op.path, strip: x.s.strip })));
      const code = tree.filter((e) => CODE_EXTS.has(extOf(e.path)) && !isVendored(e.path) && !hasControl(e.path) && !NOT_A_CALLER.test(e.path)).sort((a, b) => cmp(a.path, b.path));
      const large = code.filter((e) => e.size > MAX_CODE_BYTES), files = code.filter((e) => e.size <= MAX_CODE_BYTES);
      if (large.length) run.openItems.push({ class: 'limit', subject: repoId, text: `${large.length} code file(s) over 2 MiB were not scanned for API paths: ${large.slice(0, 3).map((e) => e.path).join(', ')}.` });
      if (files.length > maxScan) run.openItems.push({ class: 'limit', subject: repoId, text: `${files.length} code files; the first ${maxScan} by path were scanned for API paths (sources.openapi.max_scan_files).` });
      const hits: Array<[number, string]> = [], declaring: string[] = [];
      for await (const [e, t] of texts(repo.dir, called.length ? files.slice(0, maxScan) : [], (err) => run.errors.push(`files: ${err.message.slice(0, 200)}`))) {
        if (o.aspnetRoutes?.length && extOf(e.path) === 'cs' && ROUTE_TEXT.test(t)) declaring.push(t);
        for (const k of match(t)) hits.push([k, e.path]);
      }
      // a path this repository serves itself is a call to itself, not to the application that happens to have the same path
      const own = new Set<string>();
      for (const op of [...specs.filter((s) => s.provider === repoId).flatMap((s) => s.spec.ops), ...aspnetRoutes(declaring).ops]) { const p = pathKey(op.path); own.add(p); for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) own.add(p.slice(0, i)); }
      for (const [k, file] of hits) { const x = called[k] as (typeof called)[number]; if (!own.has(pathKey(x.op.path))) link(x.id, 'route_literal', file, 'inferred'); }
    }
    const list = [...edges.values()].sort((a, b) => cmp(a.id, b.id));
    run.fetched = list.length; run.expected = list.length;
    await put(run, sink, 'edge', list, seen);
    // only this source's links: another source also records what a repository uses
    const old = (await sink.existingIds('edge', `uses|${repoId}|`, { system: SOURCE })).filter((i) => !edges.has(i));
    if (old.length) await sink.markGone('edge', old, seen);
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    return unit.id === SPECS_UNIT ? loadSpecs(sink, ctx) : loadClient(unit, sink, ctx);
  }
  return { id: SOURCE, kinds: ['api_operation', 'edge'], plan, load };
}
