// lib/secrets/scrub.ts: removes the secrets a graph already holds (plangraph maintain scrub). The history tier and the local caches are rewritten; the plan
// tier is text in git, so it is only reported. A dry run reads the same and writes nothing. No removed value is ever returned or printed.
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { dataLines, readDataCapped } from '../jsonl.ts';
import { contentHash, shardText } from '../history/envelope.ts';
import { listHistoryFiles, shardRows } from '../history/shards.ts';
import { withTxn } from '../store2/txn.ts';
import { redactRow, redactText, type Known } from './redact.ts';

export interface ScrubHit { where: string; kind: string; id: string; rule: string }
export interface ScrubResult {
  /** Secrets found in the history tier and the caches: removed when `write`, else what would be. */
  hits: ScrubHit[];
  files: number;
  /** Found in the plan tier (tracked text): a person changes these, at the source. */
  plan: ScrubHit[];
}

const MAX_FILE = 64 * 1024 * 1024;
const PLAN_DIRS = ['nodes', 'schedules', 'events', 'runs'], PLAN_FILES = ['config.json', 'history.jsonl', 'meta.jsonl'];

/** Every regular file under `dir` (none when it is missing). A link is not followed. */
function filesUnder(dir: string): string[] {
  let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return ents.flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : [])).sort();
}

/** The `x` a changed row keeps, for what its shorter text no longer shows. */
export type Keep = (kind: string, row: Readonly<Record<string, unknown>>) => Record<string, unknown> | undefined;

function scrubHistory(root: string, write: boolean, out: ScrubResult, known: Known, keep?: Keep): void {
  for (const f of listHistoryFiles(root)) {
    let changed = false;
    const rows = shardRows(root, f.kind, f.rel).map((row) => {
      const r = redactRow(f.kind, row, known);
      if (!r.findings.length) return row;
      changed = true;
      for (const x of r.findings) out.hits.push({ where: f.rel, kind: x.kind, id: x.id, rule: x.rule });
      const body = { ...r.row } as Record<string, unknown>, x = keep?.(f.kind, row);
      if (x !== undefined) body.x = x;
      delete body.h; delete body.h_content; // the hash of the text as it was would let a guess at the removed value be checked: the next read of the source writes it again
      return { ...body, h: contentHash(body) };
    });
    if (!changed) continue;
    out.files++;
    if (write) withTxn(root, (tx) => { tx.write(f.rel, shardText(rows)); });
  }
}

/** A cache file: JSON Lines or one JSON document. A line that does not parse is read as text. Read and written a line at a time, so its size does not matter. */
function scrubCache(root: string, write: boolean, out: ScrubResult, known: Known): void {
  for (const file of filesUnder(path.join(root, 'cache'))) {
    if (!/\.jsonl?$/.test(file)) continue;
    const where = path.relative(root, file).replaceAll('\\', '/');
    const clean = (line: string): { text: string; rules: string[] } => {
      if (line === '') return { text: line, rules: [] };
      let value: unknown; try { value = JSON.parse(line); } catch { value = line; }
      const r = redactRow('cache', { id: where, value }, known), rules = r.findings.map((x) => x.rule);
      return { text: rules.length === 0 ? line : typeof value === 'string' ? (r.row.value as string) : JSON.stringify(r.row.value), rules };
    };
    let found = false;
    for (const line of dataLines(file)) for (const rule of clean(line).rules) { found = true; out.hits.push({ where, kind: 'cache', id: where, rule }); }
    if (!found) continue;
    out.files++;
    if (!write) continue;
    writeAtomicSafe(file, (function* () {
      let batch = '', between = '';
      for (const line of dataLines(file)) {
        batch += between + clean(line).text; between = '\n';
        if (batch.length >= 1 << 20) { yield batch; batch = ''; }
      }
      yield batch;
    })(), { root, mode: 0o600 });
  }
}

function scanPlan(root: string, out: ScrubResult): void {
  for (const file of [...PLAN_DIRS.flatMap((d) => filesUnder(path.join(root, d))), ...PLAN_FILES.map((n) => path.join(root, n))]) {
    let text: string; try { text = readDataCapped(file, MAX_FILE); } catch { continue; } // missing, or not a file the store would read
    const where = path.relative(root, file).replaceAll('\\', '/');
    for (const rule of redactText(text).rules) out.plan.push({ where, kind: 'plan', id: where, rule });
  }
}

/** `beforeWrite` runs once, before the first file is changed, and only when something was found. */
export function scrubGraph(root: string, { write, beforeWrite, keep }: { write: boolean; beforeWrite?: () => void; keep?: Keep }): ScrubResult {
  const out: ScrubResult = { hits: [], files: 0, plan: [] };
  // first pass over everything, writing nothing: a value identified in the last file is also removed from the first one
  const known: Known = new Map(), found: ScrubResult = { hits: [], files: 0, plan: [] };
  scrubHistory(root, false, found, known);
  scrubCache(root, false, found, known);
  if (write && found.hits.length > 0) beforeWrite?.();
  scrubHistory(root, write, out, known, keep);
  scrubCache(root, write, out, known);
  scanPlan(root, out);
  return out;
}
