// The settings source: one repository per unit. It reads the settings files and the code of the default branch of a clone for the NAMES of settings
// (lib/settings/names.ts) and writes
//   setting  one row per name
//   edge     repo -> setting `declares` (a settings file, an env example, compose, a Dockerfile, Bicep) and `reads` (code), with the files as evidence
// Read-only. No value is read into a row, an open item or an error; a secret file (.env, keys, secrets.json) is never opened.
import { HISTORY_VERSION } from '../../history/kinds.ts';
import { settingFileKind, settingNames } from '../../settings/names.ts';
import { planClones, readBlobs, readRefs, readTree } from '../git/access.ts';
import type { CloneOptions, RepoRef } from '../git/access.ts';
import { nodeGitExec } from '../git/exec.ts';
import type { GitExec } from '../git/exec.ts';
import { baseName, isSecretFile, isVendored } from '../git/paths.ts';
import type { Watermarks } from '../git/watermark.ts';
import type { HistoryRowDraft, HistorySink, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';

export interface SettingsSourceOptions extends CloneOptions {
  watermarks?: Watermarks;
  full?: boolean;
  /** Files read per repository (default 20000). */
  maxFiles?: number;
}

const SOURCE = 'settings';
/** Raised when a reader changes, so that an unchanged clone is read again. */
const READER = 1;
const MAX_BYTES = 1024 * 1024, CHUNK_FILES = 300, CHUNK_BYTES = 32 * 1024 * 1024, MAX_EVIDENCE = 5, NAMED = 10;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** An example of a `.env` file is the one secret-looking name that is read. */
const readable = (p: string): boolean => { const kind = settingFileKind(p); return kind !== null && !isVendored(p) && (kind === 'env' || !isSecretFile(p)) && !/(^|\/)wwwroot\/lib\//.test(p); };
const named = (list: readonly string[]): string => `${list.slice(0, NAMED).join(', ')}${list.length > NAMED ? ` and ${list.length - NAMED} more` : ''}`;

export function createSettingsSource(o: SettingsSourceOptions): Source & { unchanged(unit: string): boolean } {
  const exec: GitExec = o.exec ?? nodeGitExec, maxFiles = o.maxFiles ?? 20000;
  const byId = new Map<string, RepoRef>(), skipped = new Set<string>();

  async function plan(_ctx?: SourceContext, only?: readonly string[]): Promise<SourceUnit[]> {
    const p = await planClones(o, exec, { only, marks: o.watermarks, prefix: 'settings-clone:' });
    byId.clear(); skipped.clear();
    for (const r of p.repos) byId.set(r.identity.id, r);
    return p.repos.map((r) => ({ id: r.identity.id, label: r.identity.name }));
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const repo = byId.get(unit.id);
    if (!repo) throw new Error(`settings source: unit ${unit.id} is not in the plan`);
    const { dir, identity } = repo, repoId = identity.id, seen = ctx.now().toISOString();
    const run: SourceRun = { source: SOURCE, unit: repoId, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const state = await readRefs(exec, dir), wmKey = `settings:${repoId}`;
    if (!state.ok) { run.errors.push('refs: git could not list the refs of the clone'); return run; }
    if (!state.treeRef && state.refs.length) { run.openItems.push({ class: 'gap', subject: repoId, text: 'The clone has tags but no branch, so setting names were not read.' }); return run; }
    const mark = state.treeRef ? `${state.treeRef},#${READER}.${maxFiles}` : undefined;
    if (mark !== undefined && !o.full && (await o.watermarks?.get(wmKey)) === mark) { skipped.add(repoId); return run; }
    const tree = state.treeRef ? await readTree(exec, dir, state.treeRef) : [];
    let partial = state.treeRef !== undefined && !tree.length;
    if (partial) run.errors.push('tree: the file list of the default branch could not be read');
    let files = tree.filter((e) => readable(e.path)).sort((a, b) => cmp(a.path, b.path));
    const big = files.filter((e) => e.size > MAX_BYTES).map((e) => e.path);
    files = files.filter((e) => e.size <= MAX_BYTES);
    if (big.length) run.openItems.push({ class: 'limit', subject: repoId, text: `${big.length} file(s) over ${MAX_BYTES / 1024} KB were not read for setting names: ${named(big)}.` });
    if (files.length > maxFiles) {
      // the settings files are few and say the most, so they are kept whatever the cap
      files.sort((a, b) => Number(settingFileKind(a.path) === 'code') - Number(settingFileKind(b.path) === 'code') || cmp(a.path, b.path));
      run.openItems.push({ class: 'limit', subject: repoId, text: `${files.length} files; ${maxFiles} were read for setting names, so a read in the others is not seen.`, needs: `sources.settings.max_files raised to ${files.length} or more` });
      files = files.slice(0, maxFiles);
      partial = true;
    }

    const found = new Map<string, Map<string, Set<string>>>([['declares', new Map()], ['reads', new Map()]]), unreadable: string[] = [];
    let refused = 0;
    for (let i = 0; i < files.length;) {
      const chunk: typeof files = [];
      for (let bytes = 0; i < files.length && chunk.length < CHUNK_FILES && bytes < CHUNK_BYTES; i++) { const e = files[i] as (typeof files)[number]; chunk.push(e); bytes += e.size; }
      let texts = new Map<string, string>();
      try { texts = await readBlobs(exec, dir, chunk, (p) => settingFileKind(p) === 'env'); } catch { partial = true; run.errors.push('files: git could not read some files'); }
      for (const e of chunk) {
        const text = texts.get(e.oid);
        if (text === undefined) continue;
        run.fetched++;
        const r = settingNames(e.path, text);
        refused += r.refused;
        if (r.unreadable) unreadable.push(e.path);
        for (const [type, names] of [['declares', r.declares], ['reads', r.reads]] as const) for (const n of names) {
          const m = found.get(type) as Map<string, Set<string>>;
          (m.get(n) ?? m.set(n, new Set()).get(n) as Set<string>).add(e.path);
        }
      }
    }
    if (unreadable.length) run.openItems.push({ class: 'gap', subject: `settings-unreadable:${repoId}`, text: `${unreadable.length} settings file(s) are not readable JSON, so their names are not in the graph: ${named(unreadable)}.` });
    if (refused) run.openItems.push({ class: 'limit', subject: `settings-refused:${repoId}`, text: `${refused} key(s) look like a value (an id, a token or a host name) and were not taken as setting names.` });

    const rows = new Map<string, HistoryRowDraft>(), edges: HistoryRowDraft[] = [], src = { system: SOURCE, tenant: identity.org ?? identity.host };
    for (const [type, names] of found) for (const [name, paths] of names) {
      const id = `setting:${name}`, sorted = [...paths].sort(cmp);
      rows.set(id, { v: HISTORY_VERSION, kind: 'setting', id, src: { system: SOURCE }, name });
      edges.push({ v: HISTORY_VERSION, kind: 'edge', id: `${type}|${repoId}|${id}`, src, type, from: repoId, to: id, confidence: 'deterministic', confidence_history: [],
        evidence: sorted.slice(0, MAX_EVIDENCE).map((p) => ({ kind: baseName(p).endsWith('.json') ? 'settings_file' : 'file', ref: p, weight: 1 })) });
    }
    const put = async (kind: string, list: HistoryRowDraft[]): Promise<void> => {
      if (!list.length) return;
      const r: PutResult = await sink.put(kind, list.sort((a, b) => cmp(a.id, b.id)), { seen, source: SOURCE, unit: repoId, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    };
    await put('setting', [...rows.values()]);
    await put('edge', edges);
    if (partial) return run;
    const keep = new Set(edges.map((e) => e.id));
    for (const type of found.keys()) {
      const missing = (await sink.existingIds('edge', `${type}|${repoId}|`, { system: SOURCE })).filter((i) => !keep.has(i));
      if (missing.length) await sink.markGone('edge', missing, seen);
    }
    if (mark !== undefined) await o.watermarks?.set(wmKey, mark);
    return run;
  }

  return { id: SOURCE, kinds: ['setting', 'edge'], plan, load, unchanged: (unit) => skipped.has(unit) };
}
