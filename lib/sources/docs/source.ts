// The docs source: one repository per unit. It reads the documents of a clone (README, CLAUDE.md and other agent instructions, docs/**, plans, specs, ADRs,
// runbooks) from the object store of the default branch, through the injected GitExec, and writes
//   doc   one row per markdown file: kind, title, headings, size, last change, ticket keys and repositories it names, capped text, hash of the full content
//   edge  doc -> work item `documents` (a ticket key written in the text)
// Read-only. A secret file (.env, keys, certificates) is never read. A secret found in a text is removed before the text is hashed, cut or stored, and reported as an open item.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { HISTORY_VERSION, MAX_ROW_BYTES } from '../../history/kinds.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { planClones, readBlobs, readRefs, readTree } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec, tryText } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { isoOf, ticketKeys } from '../git/parse.ts';
import { repoIdentity } from '../git/remote.ts';
import type { Watermarks } from '../git/watermark.ts';
import { baseName, hasControl, isSecretFile } from '../git/paths.ts';
import { capBytes } from '../git/source.ts';
import { redactText } from '../../secrets/redact.ts';
import { docFacts, docKindOf, isDocPath } from './classify.ts';
import type { DocKind } from './classify.ts';

export interface DocsSourceOptions extends CloneOptions {
  watermarks?: Watermarks;
  full?: boolean;
  tracker?: string;
  projects?: readonly string[];
  /** Bytes of text kept per document (default 200000). A longer document keeps its start and is marked `docs.truncated`. */
  maxTextBytes?: number;
  /** Documents per repository (default 2000). */
  maxDocs?: number;
  /** The kinds whose text is stored (default all). The others keep title, headings and references. */
  textKinds?: readonly DocKind[];
  /** Read the last change of each document from the log (default true; the log walks the history of the markdown files). */
  lastModified?: boolean;
  /** Absolute paths of extra files outside any clone (a checklist, an exported page): read from disk as one unit `local/files`. Regular files only; a symlink, a secret file or a file over 4 MiB gets no text. */
  files?: readonly string[];
  /** the name a file of `files` is stored under (its id and path), by its absolute path: without one the id holds the path of this machine */
  aliases?: ReadonlyMap<string, string>;
}

const SOURCE = 'docs';
const FILES_UNIT = 'local/files';
const TEXT_FILE = /\.(md|mdx|markdown|txt)$/i;
const MAX_READ = 4 * 1024 * 1024; // a document over this size gets a row without text
const CHUNK_FILES = 300, CHUNK_BYTES = 32 * 1024 * 1024;
const cmp = (a: string, b: string): number => (a < b ? -1 : 1); // only ever called on unique keys (tree paths, map keys)
/** How many paths or folders an open item about a cut names; the count is always the whole number. */
const NAMED = 10;
const named = (list: readonly string[]): string => `${list.slice(0, NAMED).join(', ')}${list.length > NAMED ? ` and ${list.length - NAMED} more` : ''}`;
const textCut = (subject: string, paths: readonly string[]): OpenItemDraft => ({ class: 'limit', subject: `docs-text:${subject}`, text: `${paths.length} document(s) have only the start of their text stored: ${named(paths)}.`, needs: 'sources.docs.max_text_bytes raised' });
/** The folders (two levels) that hold most of the paths, each with its count. */
function folders(paths: readonly string[]): string[] {
  const n = new Map<string, number>();
  for (const p of paths) { const f = p.split('/').slice(0, -1).slice(0, 2).join('/') || '.'; n.set(f, (n.get(f) ?? 0) + 1); }
  return [...n].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).map(([f, c]) => `${f} (${c})`);
}

const REPO_URL = /https?:\/\/(?:[A-Za-z0-9-]+@)?(?:dev\.azure\.com\/[^\s)>\]"'`]+?\/_git\/[^\s)>\]"'`?#/]+|github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/g;

export function createDocsSource(o: DocsSourceOptions): Source & { duplicates(): readonly string[] } {
  const exec: GitExec = o.exec ?? nodeGitExec;
  const tracker = o.tracker ?? 'jira', maxText = o.maxTextBytes ?? 200_000, maxDocs = o.maxDocs ?? 2000, textKinds = o.textKinds ? new Set<string>(o.textKinds) : undefined;
  const projects = o.projects ? new Set(o.projects.map((p) => p.toUpperCase())) : undefined;
  const byId = new Map<string, RepoRef>();
  let dups: string[] = [];

  async function plan(_ctx?: SourceContext, only?: readonly string[]): Promise<SourceUnit[]> {
    const repoIds = only?.filter((id) => id !== FILES_UNIT); // the extra files are not a clone: asked for alone, no clone is named at all
    const p = only !== undefined && only.length > 0 && repoIds?.length === 0 ? { repos: [] as RepoRef[], duplicates: [] as string[] } : await planClones(o, exec, { only: repoIds, marks: o.watermarks, prefix: 'docs-clone:' });
    byId.clear();
    for (const r of p.repos) byId.set(r.identity.id, r);
    dups = p.duplicates;
    const units = p.repos.map((r) => ({ id: r.identity.id, label: r.identity.name }));
    return o.files?.length ? [...units, { id: FILES_UNIT, label: 'extra files' }] : units;
  }

  /** The `local/files` unit: each configured file read from disk, one doc row each (id `local/files:<absolute path>`), ticket keys as `documents` edges. */
  async function loadFiles(sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const seen = ctx.now().toISOString(), run: SourceRun = { source: SOURCE, unit: FILES_UNIT, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const rows: HistoryRowDraft[] = [], edges = new Map<string, HistoryRowDraft>();
    for (const file of [...new Set(o.files ?? [])].sort(cmp)) {
      const name = o.aliases?.get(file) ?? file, id = `${FILES_UNIT}:${name}`;
      let st: fs.Stats;
      try { st = fs.lstatSync(file); } catch { run.openItems.push({ class: 'gap', subject: id, text: 'The file does not exist or cannot be read.', needs: 'a correct path in sources.docs.files' }); run.excluded.push(id); continue; }
      if (!st.isFile()) { run.openItems.push({ class: 'gap', subject: id, text: 'Not a regular file (a link or a folder is not read).' }); run.excluded.push(id); continue; }
      if (!TEXT_FILE.test(file) || isSecretFile(file) || hasControl(file)) { run.openItems.push({ class: 'gap', subject: id, text: 'Not a text document (.md, .mdx, .markdown, .txt), or a secret file.' }); run.excluded.push(id); continue; }
      const src = { system: SOURCE, tenant: 'local', native_id: name };
      const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'doc', id, src, repo: FILES_UNIT, path: name, doc_kind: docKindOf(file), size: st.size, last_modified: st.mtime.toISOString() };
      const x: Record<string, unknown> = {};
      if (st.size > MAX_READ) { run.openItems.push({ class: 'limit', subject: id, text: `The file is ${st.size} bytes, over ${MAX_READ}; its text was not read.` }); x['docs.truncated'] = true; row.title = baseName(name); }
      else {
        const cleaned = redactText(fs.readFileSync(file, 'utf8')), full = cleaned.text, f = docFacts(full), keys = ticketKeys(full, { projects }, 50);
        row.title = f.title ?? baseName(name).replace(/\.(md|mdx|markdown|txt)$/i, '');
        row.headings = f.headings;
        if (keys.length) row.refs = { work_items: keys.map((k) => `${tracker}:${k}`) };
        row.h_content = `sha256:${createHash('sha256').update(full).digest('hex')}`;
        let cap = maxText, t = capBytes(full, cap);
        row.text = t.text;
        while (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES && cap > 1024) { cap = Math.floor(cap / 2); t = capBytes(full, cap); row.text = t.text; }
        if (t.cut) { x['docs.truncated'] = true; run.openItems.push(textCut(id, [name])); }
        const hints = [...new Set(cleaned.rules)];
        if (hints.length) { x['docs.secret_hints'] = hints; run.openItems.push({ class: 'unverified', subject: id, text: `The text held ${hints.join(', ')}. It was removed before storing.`, needs: 'a person to rotate the value if it is real, and to take it out of the file' }); }
        for (const k of keys) { const eid = `documents|${id}|${tracker}:${k}`; edges.set(eid, { v: HISTORY_VERSION, kind: 'edge', id: eid, src, type: 'documents', from: id, to: `${tracker}:${k}`, evidence: [{ kind: 'doc_text', ref: name, weight: 1 }], confidence: 'deterministic', confidence_history: [] }); }
      }
      if (Object.keys(x).length) row.x = x;
      rows.push(row);
    }
    run.fetched = rows.length; run.expected = o.files?.length ? new Set(o.files).size : 0;
    for (const [kind, list] of [['doc', rows], ['edge', [...edges.values()].sort((a, b) => cmp(a.id, b.id))]] as const) {
      if (!list.length) continue;
      const r: PutResult = await sink.put(kind, [...list], { seen, source: SOURCE, unit: FILES_UNIT, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    }
    const keep = new Set(rows.map((r) => r.id)), keepE = new Set(edges.keys());
    const gone = async (kind: string, prefix: string, k: ReadonlySet<string>): Promise<void> => { const missing = (await sink.existingIds(kind, prefix)).filter((i) => !k.has(i)); if (missing.length) await sink.markGone(kind, missing, seen); };
    await gone('doc', `${FILES_UNIT}:`, keep); await gone('edge', `documents|${FILES_UNIT}:`, keepE);
    return run;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    if (unit.id === FILES_UNIT) return loadFiles(sink, ctx);
    const repo = byId.get(unit.id);
    if (!repo) throw new Error(`docs source: unit ${unit.id} is not in the plan`);
    const { dir, identity } = repo, repoId = identity.id, seen = ctx.now().toISOString();
    const run: SourceRun = { source: SOURCE, unit: repoId, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const put = async (kind: string, rows: HistoryRowDraft[]): Promise<void> => {
      if (!rows.length) return;
      const r: PutResult = await sink.put(kind, rows, { seen, source: SOURCE, unit: repoId, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    };
    const open = (item: OpenItemDraft): void => { run.openItems.push(item); };
    let partial = false;

    const state = await readRefs(exec, dir), wmKey = `docs:${repoId}`;
    if (!state.ok) { run.errors.push('refs: git could not list the refs of the clone'); return run; }
    if (!state.treeRef && state.refs.length) { open({ class: 'gap', subject: repoId, text: 'The clone has tags but no branch, so documents were not read.' }); return run; }
    if (state.treeRef && !o.full && (await o.watermarks?.get(wmKey)) === state.treeRef) return run; // the default branch is where it was: nothing to read
    const tree = state.treeRef ? await readTree(exec, dir, state.treeRef) : [];
    if (state.treeRef && !tree.length) { partial = true; run.errors.push('tree: the file list of the default branch could not be read'); }
    let entries = tree.filter((e) => isDocPath(e.path)).sort((a, b) => cmp(a.path, b.path));
    if (entries.length > maxDocs) {
      const left = entries.slice(maxDocs).map((e) => e.path);
      open({ class: 'limit', subject: repoId, text: `${entries.length} documents; the first ${maxDocs} by path were loaded, ${left.length} left out, starting at ${left[0]}. Left out by folder: ${named(folders(left))}.`, needs: `sources.docs.max_docs raised to ${entries.length} or more` });
      entries = entries.slice(0, maxDocs);
      partial = true;
    }

    // last change per path: one log over the markdown files, newest first
    const changed = new Map<string, number>();
    if (entries.length && o.lastModified !== false && state.treeRef) {
      const text = await tryText(exec, dir, ['-c', 'core.quotepath=false', 'log', '--no-color', '--format=%x01%ct', '--name-only', state.treeRef, '--', '*.md', '*.mdx', '*.markdown']);
      if (text === null) open({ class: 'gap', subject: repoId, text: 'The last change of the documents could not be read; last_modified is left out.' });
      else for (const block of text.split('\x01').slice(1)) {
        const lines = block.split('\n'), t = Number(lines[0]);
        if (Number.isSafeInteger(t)) for (const p of lines.slice(1)) if (p && !(changed.get(p) as number >= t)) changed.set(p, t);
      }
    }

    // read in chunks so one call never holds the whole set
    const texts = new Map<string, string>();
    for (let i = 0; i < entries.length;) {
      let bytes = 0;
      const chunk = [] as typeof entries;
      while (i < entries.length && chunk.length < CHUNK_FILES && (chunk.length === 0 || bytes + (entries[i] as { size: number }).size <= CHUNK_BYTES)) {
        const e = entries[i] as (typeof entries)[number];
        i++;
        if (e.size > MAX_READ) continue;
        chunk.push(e); bytes += e.size;
      }
      try { for (const [k, v] of await readBlobs(exec, dir, chunk)) texts.set(k, v); } catch (e) { partial = true; run.errors.push(`files: ${String((e as Error).message).slice(0, 200)}`); }
    }

    const rows: HistoryRowDraft[] = [], edges = new Map<string, HistoryRowDraft>(), cutTexts: string[] = [];
    for (const e of entries) {
      const id = `${repoId}:${e.path}`, kind = docKindOf(e.path), raw = texts.get(e.oid), cleaned = raw === undefined ? undefined : redactText(raw), full = cleaned?.text, src = { system: SOURCE, tenant: identity.org ?? identity.host, native_id: e.path, ...(identity.url ? { url: identity.url } : {}) };
      const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'doc', id, src, repo: repoId, path: e.path, doc_kind: kind, size: e.size };
      const when = changed.get(e.path);
      if (when !== undefined) row.last_modified = isoOf(when);
      const x: Record<string, unknown> = {};
      if (full === undefined) {
        if (e.size > MAX_READ) { open({ class: 'limit', subject: id, text: `The document is ${e.size} bytes, over ${MAX_READ}; its text was not read.` }); x['docs.truncated'] = true; }
        row.title = baseName(e.path).replace(/\.(md|mdx|markdown)$/i, '');
      } else {
        const f = docFacts(full), keys = ticketKeys(full, { projects }, 50), repos = new Set<string>();
        for (const m of full.matchAll(REPO_URL)) { const r = repoIdentity(m[0].replace(/[.,;:!]+$/, ''), '').id; if (r !== repoId && !r.startsWith('local/')) repos.add(r); if (repos.size >= 20) break; }
        row.title = f.title ?? baseName(e.path).replace(/\.(md|mdx|markdown)$/i, '');
        row.headings = f.headings;
        if (keys.length || repos.size) row.refs = { ...(keys.length ? { work_items: keys.map((k) => `${tracker}:${k}`) } : {}), ...(repos.size ? { repos: [...repos].sort() } : {}) };
        row.h_content = `sha256:${createHash('sha256').update(full).digest('hex')}`;
        if (!textKinds || textKinds.has(kind)) {
          let cap = maxText, t = capBytes(full, cap);
          row.text = t.text;
          while (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES && cap > 1024) { cap = Math.floor(cap / 2); t = capBytes(full, cap); row.text = t.text; }
          if (t.cut) { x['docs.truncated'] = true; cutTexts.push(e.path); }
        }
        const hints = [...new Set(cleaned?.rules)];
        if (hints.length) { x['docs.secret_hints'] = hints; open({ class: 'unverified', subject: id, text: `The text held ${hints.join(', ')}. It was removed before storing.`, needs: 'a person to rotate the value if it is real, and to take it out of the file' }); }
        for (const k of keys) { const eid = `documents|${id}|${tracker}:${k}`; edges.set(eid, { v: HISTORY_VERSION, kind: 'edge', id: eid, src, type: 'documents', from: id, to: `${tracker}:${k}`, evidence: [{ kind: 'doc_text', ref: e.path, weight: 1 }], confidence: 'deterministic', confidence_history: [] }); }
      }
      if (Object.keys(x).length) row.x = x;
      rows.push(row);
    }
    if (cutTexts.length) open(textCut(repoId, cutTexts));
    run.fetched = rows.length;
    run.expected = entries.length;

    await put('doc', rows);
    await put('edge', [...edges.values()].sort((a, b) => cmp(a.id, b.id)));

    if (!partial) {
      const gone = async (kind: string, prefix: string, keep: ReadonlySet<string>): Promise<void> => {
        const missing = (await sink.existingIds(kind, prefix)).filter((i) => !keep.has(i));
        if (missing.length) await sink.markGone(kind, missing, seen);
      };
      await gone('doc', `${repoId}:`, new Set(rows.map((r) => r.id)));
      await gone('edge', `documents|${repoId}:`, new Set(edges.keys()));
      if (o.watermarks && state.treeRef) await o.watermarks.set(wmKey, state.treeRef);
    }
    return run;
  }

  return { id: SOURCE, kinds: ['doc', 'edge'], plan, load, duplicates: () => dups };
}
