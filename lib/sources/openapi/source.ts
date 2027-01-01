// The openapi source: API contracts and who uses them, read-only, no network, no process of its own beyond the injected `git`.
//   api_operation  one row per operation of each configured contract: an OpenAPI document (JSON), an AsyncAPI document (JSON), a protobuf .proto file or a GraphQL schema (lib/sources/openapi/contracts.ts):
//                  method, path template (or rpc path, channel address, Type.field), operation id, tags, deprecated, spec title, version, servers
//   edge `uses`    repository -> operation, from (a) a Kiota lock file in the repository (`kiota-lock.json`, declared by the lock: its include and exclude patterns pick the operations)
//                  and (b) with `scanClients`, a string literal in the repository's code that ends with the operation's path (confidence `inferred`: a heuristic, the evidence names the file)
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
import { isHttpMethod, parseContract } from './contracts.ts';
import { kiotaOps, literalMatches, normalizePath, parseKiotaLock, specificEnough } from './parse.ts';
import type { ApiOp, ApiSpec } from './parse.ts';

export interface OpenapiSourceOptions extends CloneOptions {
  /** Absolute paths of OpenAPI documents (JSON). */
  specs: readonly string[];
  /** Also read the repositories' code for string literals that end with an operation path (default false: it reads every code file of every repository). */
  scanClients?: boolean;
  /** Code files read per repository when scanning (default 3000). */
  maxScanFiles?: number;
}

const SOURCE = 'openapi';
const SPECS_UNIT = 'specs', CLIENT_PREFIX = 'clients:';
const MAX_SPEC_BYTES = 32 * 1024 * 1024, MAX_CODE_BYTES = 256 * 1024, CHUNK_FILES = 300, CHUNK_BYTES = 32 * 1024 * 1024;
const CODE_EXTS = new Set(['cs', 'vb', 'fs', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'java', 'kt', 'py', 'go', 'rb', 'php', 'swift', 'rs', 'scala', 'dart']);
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const inside = (dir: string, file: string): boolean => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

interface LoadedSpec { key: string; file: string; repo?: string; spec: ApiSpec }
const opId = (specKey: string, o: ApiOp): string => `${specKey}#${o.method.toUpperCase()} ${o.path}`;

export function createOpenapiSource(o: OpenapiSourceOptions): Source {
  const exec: GitExec = o.exec ?? nodeGitExec, maxScan = o.maxScanFiles ?? 3000;
  const byId = new Map<string, RepoRef>();
  let specs: LoadedSpec[] = [];
  const problems: OpenItemDraft[] = [];

  async function readSpecs(): Promise<void> {
    const p = o.roots.length ? await planClones(o, exec) : { repos: [] as RepoRef[], duplicates: [] as string[] };
    byId.clear(); for (const r of p.repos) byId.set(r.identity.id, r);
    specs = []; problems.length = 0;
    for (const file of [...new Set(o.specs)].sort(cmp)) {
      let st: fs.Stats;
      try { st = fs.lstatSync(file); } catch { problems.push({ class: 'gap', subject: file, text: 'The OpenAPI document does not exist or cannot be read.', needs: 'a correct path in sources.openapi.specs' }); continue; }
      if (!st.isFile() || st.size > MAX_SPEC_BYTES) { problems.push({ class: 'gap', subject: file, text: 'Not a regular file, or over 32 MiB: not read.' }); continue; }
      const { result: r } = parseContract(file, fs.readFileSync(file, 'utf8'));
      if (!r.ok) { problems.push({ class: 'gap', subject: file, text: `Not read: ${r.error}.`, needs: 'the document as JSON (OpenAPI, AsyncAPI), a .proto file or a GraphQL schema' }); continue; }
      if (r.spec.duplicates) problems.push({ class: 'gap', subject: file, text: `${r.spec.duplicates} operation(s) repeat the method and path of another and were left out.` });
      if (r.spec.truncated) problems.push({ class: 'limit', subject: file, text: 'More than 5000 operations; the first 5000 by path were loaded.' });
      const home = p.repos.find((rp) => inside(rp.dir, file)), key = `${home ? home.identity.id : 'local/specs'}:${home ? path.relative(home.dir, file).split(path.sep).join('/') : file}`;
      specs.push({ key, file, ...(home ? { repo: home.identity.id } : {}), spec: r.spec });
    }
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
    return run;
  }

  async function loadClient(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repoId = unit.id.slice(CLIENT_PREFIX.length), repo = byId.get(repoId), run = blank(unit.id), seen = ctx.now().toISOString();
    if (!repo) throw new Error(`openapi source: unit ${unit.id} is not in the plan`);
    const state = await readRefs(exec, repo.dir);
    if (!state.ok || !state.treeRef) return run;
    const tree = await readTree(exec, repo.dir, state.treeRef);
    const ops = specs.flatMap((s) => s.spec.ops.filter((op) => isHttpMethod(op.method)).map((op) => ({ s, op, id: opId(s.key, op) }))); // consumers are read for the HTTP formats only
    const norm = ops.map((x) => normalizePath(x.op.path)), usable = ops.map((x) => specificEnough(x.op.path));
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
      const files = tree.filter((e) => CODE_EXTS.has(extOf(e.path)) && e.size <= MAX_CODE_BYTES && !isVendored(e.path) && !hasControl(e.path)).sort((a, b) => cmp(a.path, b.path));
      if (files.length > maxScan) run.openItems.push({ class: 'limit', subject: repoId, text: `${files.length} code files; the first ${maxScan} by path were scanned for API paths.` });
      const scan = files.slice(0, maxScan);
      for (let i = 0; i < scan.length;) {
        const chunk: typeof scan = []; let bytes = 0;
        while (i < scan.length && chunk.length < CHUNK_FILES && (chunk.length === 0 || bytes + (scan[i] as { size: number }).size <= CHUNK_BYTES)) { const e = scan[i] as (typeof scan)[number]; i++; chunk.push(e); bytes += e.size; }
        let texts: Map<string, string>;
        try { texts = await readBlobs(exec, repo.dir, chunk); } catch (e) { run.errors.push(`files: ${String((e as Error).message).slice(0, 200)}`); continue; }
        for (const e of chunk) { const t = texts.get(e.oid); if (t === undefined) continue; for (const k of literalMatches(t, ops.map((x) => x.op), norm, usable)) link((ops[k] as { id: string }).id, 'route_literal', e.path, 'inferred'); }
      }
    }
    const list = [...edges.values()].sort((a, b) => cmp(a.id, b.id));
    run.fetched = list.length; run.expected = list.length;
    await put(run, sink, 'edge', list, seen);
    await gone(sink, 'edge', `uses|${repoId}|`, new Set(edges.keys()), seen);
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    return unit.id === SPECS_UNIT ? loadSpecs(sink, ctx) : loadClient(unit, sink, ctx);
  }
  return { id: SOURCE, kinds: ['api_operation', 'edge'], plan, load };
}
