// The symbols source: declarations read from SCIP index files (https://github.com/scip-code/scip) that the owner or CI produced. plangraph never runs an indexer and never starts a process
// of its own beyond the injected `git` (used to name the clone an index lies in). Language-neutral: the reader (scip.ts) and the classifier (classify.ts) know the format, not a language.
//   symbol  one row per declared type, method or term that is not local (a `local N` symbol is private to its file), parameters and type parameters left out;
//           members (anything inside a type, a method or a term) only with `members: true`
//   edge    `implements`, symbol -> symbol, between symbols of the same index (an in-index `is_implementation` relationship: extends or implements)
// Units: one per index file, plus `indexes` for files that could not be used. An index whose content (and settings) did not change since the last full read is skipped.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HISTORY_VERSION } from '../../history/kinds.ts';
import { sanitizeText } from '../../sanitize.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { planClones } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import type { Watermarks } from '../git/watermark.ts';
import { hasControl } from '../git/paths.ts';
import { classifyParsed, parseSymbol, plainName } from './classify.ts';
import type { SymbolKind } from './classify.ts';
import { ScipError, readScip } from './scip.ts';
import type { ScipLimits, ScipStats } from './scip.ts';

export interface SymbolsSourceOptions extends CloneOptions {
  /** Absolute paths of SCIP index files. */
  indexes: readonly string[];
  /** Symbol rows kept per index (default 200000); more is cut and reported as an open item. */
  maxSymbols?: number;
  /** Also keep members: symbols inside a type, a method or a term (default false). */
  members?: boolean;
  watermarks?: Watermarks;
  full?: boolean;
  /** Largest index file read, in bytes (default 256 MiB). */
  maxIndexBytes?: number;
  limits?: Partial<ScipLimits>;
}

const SOURCE = 'symbols';
const INDEXES_UNIT = 'indexes', LOCAL = 'local/indexes';
const DEFAULT_MAX_SYMBOLS = 200_000, DEFAULT_MAX_BYTES = 256 * 1024 * 1024, MAX_ID = 1000, MAX_IMPLEMENTS = 20, DOC_CHARS = 300, BATCH = 5000;
const cmp = (a: string, b: string): number => (a < b ? -1 : 1);
const RANK: Readonly<Record<SymbolKind, number>> = { type: 0, method: 1, term: 2 };
const inside = (dir: string, file: string): boolean => { const r = path.relative(dir, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
/** A document path that stays inside the project: relative, no `..` segment, no control character. */
const safePath = (p: string): boolean => p !== '' && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !hasControl(p) && !p.split(/[\\/]/).includes('..');

interface Entry { key: string; file: string; size: number; repo?: string }
interface Cand { symbol: string; kind: SymbolKind; name: string; member: boolean; file?: string; language: string; enclosing: string; doc: string; targets: Set<string> }

export function createSymbolsSource(o: SymbolsSourceOptions): Source & { unchanged(unit: string): boolean } {
  const exec: GitExec = o.exec ?? nodeGitExec, maxSymbols = o.maxSymbols ?? DEFAULT_MAX_SYMBOLS, maxBytes = o.maxIndexBytes ?? DEFAULT_MAX_BYTES, members = o.members === true;
  let entries = new Map<string, Entry>();
  const problems: OpenItemDraft[] = [], skippedUnits = new Set<string>();

  async function plan(): Promise<SourceUnit[]> {
    const p = o.roots.length ? await planClones(o, exec) : { repos: [] as RepoRef[], duplicates: [] as string[] };
    entries = new Map(); problems.length = 0; skippedUnits.clear();
    for (const file of [...new Set(o.indexes)].sort(cmp)) {
      let st: fs.Stats;
      try { st = fs.lstatSync(file); } catch { problems.push({ class: 'gap', subject: file, text: 'The SCIP index file does not exist or cannot be read.', needs: 'a correct path in sources.symbols.indexes, or a fresh index from the indexer' }); continue; }
      if (!st.isFile()) { problems.push({ class: 'gap', subject: file, text: 'Not a regular file (a link or a folder is not read).' }); continue; }
      if (st.size > maxBytes) { problems.push({ class: 'limit', subject: file, text: `The index is ${st.size} bytes, over ${maxBytes}: not read.`, needs: 'an index of a smaller project or solution' }); continue; }
      const home = p.repos.find((r) => inside(r.dir, file)), key = `${home ? home.identity.id : LOCAL}:${home ? path.relative(home.dir, file).split(path.sep).join('/') : file}`;
      if (key.includes('#') || key.includes('|') || hasControl(key)) { problems.push({ class: 'gap', subject: file, text: 'The path contains "#", "|" or a control character: not read.', needs: 'a copy of the index at a plainer path' }); continue; }
      entries.set(key, { key, file, size: st.size, ...(home ? { repo: home.identity.id } : {}) });
    }
    const units = [...entries.values()].sort((a, b) => cmp(a.key, b.key)).map((e) => ({ id: e.key, label: e.key.slice(e.key.indexOf(':') + 1) }));
    return o.indexes.length ? [{ id: INDEXES_UNIT, label: 'SCIP index files' }, ...units] : units;
  }

  const blank = (unit: string): SourceRun => ({ source: SOURCE, unit, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] });
  async function put(run: SourceRun, sink: HistorySink, kind: string, rows: HistoryRowDraft[], seen: string): Promise<void> {
    for (let i = 0; i < rows.length; i += BATCH) {
      const r: PutResult = await sink.put(kind, rows.slice(i, i + BATCH), { seen, source: SOURCE, unit: run.unit, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    }
  }
  async function gone(sink: HistorySink, kind: string, prefix: string, keep: ReadonlySet<string>, seen: string): Promise<void> {
    const missing = (await sink.existingIds(kind, prefix)).filter((i) => !keep.has(i));
    if (missing.length) await sink.markGone(kind, missing, seen);
  }

  async function loadIndex(e: Entry, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const run = blank(e.key), seen = ctx.now().toISOString(), gap = (text: string, needs?: string): SourceRun => { run.openItems.push({ class: 'gap', subject: e.file, text, ...(needs ? { needs } : {}) }); return run; };
    let buf: Buffer;
    try { buf = fs.readFileSync(e.file); } catch { return gap('The SCIP index file could not be read.', 'a correct path and read access'); }
    if (buf.length > maxBytes) return gap(`The index is ${buf.length} bytes, over ${maxBytes}: not read.`);
    const mark = `sha256:${createHash('sha256').update(buf).digest('hex')}|${maxSymbols}|${members ? 'members' : 'top'}`, wmKey = `symbols:${e.key.length <= 380 ? e.key : createHash('sha256').update(e.key).digest('hex')}`;
    if (!o.full && (await o.watermarks?.get(wmKey)) === mark) { skippedUnits.add(e.key); return run; }

    const cands = new Map<string, Cand>(), stats: ScipStats = { documents: 0, symbols: 0, droppedSymbols: 0, droppedDocuments: false };
    let metadata = false, tooLongIds = 0, unparsed = 0;
    try {
      for (const ev of readScip(buf, o.limits ?? {}, stats)) {
        if (ev.type === 'metadata') { metadata = true; continue; }
        const d = ev.document, file = safePath(d.relativePath) ? d.relativePath : undefined, language = d.language.replace(/[^\x21-\x7e]/g, '').slice(0, 64);
        for (const s of d.symbols) {
          if (s.symbol.startsWith('local ')) continue;
          if (hasControl(s.symbol) || s.symbol.includes('\ufffd')) continue;
          const parsed = parseSymbol(s.symbol);
          if (parsed === null) { unparsed++; continue; }
          const c = classifyParsed(parsed);
          if (c === null || (c.member && !members)) continue;
          if (`${e.key}#${s.symbol}`.length > MAX_ID) { tooLongIds++; continue; }
          const prior = cands.get(s.symbol), targets = s.relationships.filter((r) => r.isImplementation && !r.symbol.startsWith('local ') && r.symbol !== s.symbol && !hasControl(r.symbol)).map((r) => r.symbol);
          if (prior) { // the same symbol in more than one document (a partial class, a merged declaration): the first path wins, targets are united
            if (file !== undefined && (prior.file === undefined || cmp(file, prior.file) < 0)) prior.file = file;
            for (const t of targets) prior.targets.add(t);
            if (prior.doc === '' && s.documentation !== '') prior.doc = s.documentation;
            continue;
          }
          cands.set(s.symbol, { symbol: s.symbol, kind: c.kind, name: s.displayName !== '' && !hasControl(s.displayName) ? s.displayName : c.name, member: c.member, ...(file !== undefined ? { file } : {}), language, enclosing: hasControl(s.enclosingSymbol) ? '' : s.enclosingSymbol, doc: s.documentation, targets: new Set(targets) });
        }
      }
    } catch (err) {
      if (!(err instanceof ScipError)) throw err;
      return gap(`Not a readable SCIP index: ${err.message}. Nothing was changed.`, 'a fresh index from the indexer (the file may be truncated or not a SCIP index)');
    }
    if (stats.documents === 0 && !metadata) return gap('The file holds no SCIP documents and no metadata. Nothing was changed.', 'a fresh index from the indexer');
    if (stats.documents === 0) return gap('The index has no documents (the indexer found no source files). Nothing was changed.', 'an index of a project with source files');

    const all = [...cands.values()].sort((a, b) => RANK[a.kind] - RANK[b.kind] || cmp(a.symbol, b.symbol));
    const kept = all.slice(0, maxSymbols), keptSet = new Set(kept.map((c) => c.symbol));
    const id = (symbol: string): string => `${e.key}#${symbol}`;
    const rows: HistoryRowDraft[] = [], edges = new Map<string, HistoryRowDraft>();
    for (const c of kept) {
      const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'symbol', id: id(c.symbol), src: { system: SOURCE, tenant: 'local', native_id: c.symbol.slice(0, 300) }, index: e.key, symbol: c.symbol, symbol_kind: c.kind };
      if (c.name !== '') row.name = c.name.slice(0, 200);
      if (c.member) row.member = true;
      if (c.file !== undefined) row.file = c.file;
      if (e.repo !== undefined) row.repo = e.repo;
      if (c.enclosing !== '') row.enclosing = c.enclosing;
      if (c.language !== '') row.language = c.language;
      const impl: string[] = [];
      for (const t of [...c.targets].sort(cmp)) {
        if (impl.length >= MAX_IMPLEMENTS) break;
        if (keptSet.has(t)) {
          impl.push(t);
          const eid = `implements|${id(c.symbol)}|${id(t)}`;
          if (eid.length <= 1024) edges.set(eid, { v: HISTORY_VERSION, kind: 'edge', id: eid, src: { system: SOURCE, tenant: 'local', native_id: c.symbol.slice(0, 300) }, type: 'implements', from: id(c.symbol), to: id(t), evidence: [{ kind: 'scip_relationship', ref: c.file ?? e.key, weight: 1 }], confidence: 'deterministic', confidence_history: [] });
        } else impl.push(plainName(t));
      }
      if (impl.length) row.implements = [...new Set(impl)];
      const doc = sanitizeText(c.doc.replace(/\s+/g, ' ').trim(), { max: DOC_CHARS });
      if (doc !== '') row.documentation = doc;
      rows.push(row);
    }
    run.fetched = rows.length; run.expected = all.length;
    if (all.length > maxSymbols) run.openItems.push({ class: 'limit', subject: e.file, text: `${all.length} symbols; the first ${maxSymbols} (types first, then by name) were kept. The rest are not in the graph.`, needs: 'a higher sources.symbols.max_symbols, or an index of a smaller project' });
    const dropped = stats.droppedSymbols + tooLongIds;
    if (dropped > 0 || stats.droppedDocuments) run.openItems.push({ class: 'limit', subject: e.file, text: `${dropped} symbol records over the size caps were dropped${stats.droppedDocuments ? ' and the documents past the cap were not read' : ''}.` });
    if (unparsed > 0) run.openItems.push({ class: 'unverified', subject: e.file, text: `${unparsed} symbol strings did not follow the SCIP symbol grammar and were ignored.` });

    await put(run, sink, 'symbol', rows, seen);
    const list = [...edges.values()].sort((a, b) => cmp(a.id, b.id));
    await put(run, sink, 'edge', list, seen);
    await gone(sink, 'symbol', `${e.key}#`, new Set(rows.map((r) => r.id)), seen);
    await gone(sink, 'edge', `implements|${e.key}#`, new Set(edges.keys()), seen);
    await o.watermarks?.set(wmKey, mark);
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    if (unit.id === INDEXES_UNIT) { const run = blank(INDEXES_UNIT); run.openItems.push(...problems); return run; }
    const e = entries.get(unit.id);
    if (!e) throw new Error(`symbols source: unit ${unit.id} is not in the plan`);
    return loadIndex(e, sink, ctx);
  }
  return { id: SOURCE, kinds: ['symbol', 'edge'], plan, load, unchanged: (unit) => skippedUnits.has(unit) };
}
