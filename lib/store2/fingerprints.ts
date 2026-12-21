// The volatile audit stamps of ticket and epic nodes (docs/FORMAT.md section 11): runs/fingerprints/<yyyy-mm>/<bh8>.jsonl, one file per branch and month.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readDataCapped } from '../jsonl.ts';
import { branchHash } from './batches.ts';
import { canon } from './pg.ts';
import { withTxn } from './txn.ts';
import type { Txn } from './txn.ts';

const FP_DIR = 'runs/fingerprints';
export const VOLATILE_REF: readonly string[] = Object.freeze(['audited_at', 'fp_files', 'fp_links', 'fp_prods', 'fp_reqs', 'jira_updated', 'rules']);
/** Stored stamps of a ticket: none since format 6. The status is derived at index-build time from the tracker (lib/status-derive.ts), so a ticket row never carries it. */
export const VOLATILE_TICKET: readonly string[] = Object.freeze([]);
/** Ticket fields that are derived and never stored: a write drops them, a node that holds one is a schema problem (`check`). */
export const DERIVED_TICKET: readonly string[] = Object.freeze(['jira_status']);
export type FpRow = Record<string, unknown> & { at: string; key: string; kind: 'ref' | 'ticket' };
type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const MONTH = /^\d{4}-\d{2}$/, NAME = /^[0-9a-f]{8}\.jsonl$/, AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const sha8 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
export const isoSecond = (d: Date): string => new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const ls = (dir: string): string[] => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };

/** Relative paths of every fingerprint file, sorted. */
export function fingerprintFiles(root: string): string[] {
  const out: string[] = [];
  for (const m of ls(path.join(root, FP_DIR))) { if (!MONTH.test(m)) continue; for (const n of ls(path.join(root, FP_DIR, m))) if (NAME.test(n)) out.push(`${FP_DIR}/${m}/${n}`); }
  return out;
}
const sig = new Map<string, { s: string; rows: FpRow[] }>();
function rowsOf(root: string, rel: string): FpRow[] {
  const abs = path.join(root, rel);
  let st: fs.Stats; try { st = fs.lstatSync(abs); } catch { return []; }
  if (!st.isFile()) return [];
  const s = `${st.size}:${st.mtimeMs}:${st.ino}:${st.ctimeMs}`, hit = sig.get(abs);
  if (hit && hit.s === s) return hit.rows;
  const rows: FpRow[] = [];
  let text = ''; try { text = readDataCapped(abs, 64 << 20); } catch { text = ''; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { const r = JSON.parse(line) as unknown; if (isObj(r) && typeof r.at === 'string' && AT.test(r.at) && typeof r.key === 'string' && (r.kind === 'ref' || r.kind === 'ticket')) rows.push(r as FpRow); } catch { /* a bad line is skipped; check reports it */ }
  }
  sig.set(abs, { s, rows });
  return rows;
}
/** The winning row of every (kind, key): greatest `at`, then file path, then line (ascending, last wins). */
export function readFingerprints(root: string): Map<string, FpRow> {
  const all: Array<{ r: FpRow; rel: string; i: number }> = [];
  for (const rel of fingerprintFiles(root)) rowsOf(root, rel).forEach((r, i) => { all.push({ r, rel, i }); });
  all.sort((a, b) => (a.r.at < b.r.at ? -1 : a.r.at > b.r.at ? 1 : a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : a.i - b.i));
  const out = new Map<string, FpRow>();
  for (const { r } of all) out.set(`${r.kind}\0${r.key}`, r);
  return out;
}
const cmp3 = (a: readonly string[], b: readonly string[]): number => (a[0] as string).localeCompare(b[0] as string) || (a[1] as string).localeCompare(b[1] as string);
/** A ref row as node part + row fields: the stable part keeps `plans` without `fp`; the volatile fields and the `plan_fp` triples go to the row. */
export function splitRef(ref: Rec): { stable: Rec; fields: Rec } {
  const stable: Rec = {}, fields: Rec = {};
  for (const [k, v] of Object.entries(ref)) { if (VOLATILE_REF.includes(k)) { if (v !== undefined) fields[k] = v; } else if (k !== 'plans' || !Array.isArray(v)) stable[k] = v; } // a plans value that is not a list stays as it is: the schema check names it
  if (Array.isArray(ref.plans)) {
    const fp: string[][] = [];
    stable.plans = (ref.plans as unknown[]).map((p) => { if (!isObj(p)) return p; const { fp: f, ...rest } = p; if (typeof f === 'string') fp.push([String(p.plan), String(p.task), f]); return rest; });
    if (fp.length) fields.plan_fp = fp.sort(cmp3);
  }
  return { stable, fields };
}
/** The ref row a reader sees: the stable part plus the winning row's fields (the row replaces every volatile field; no row: the part as it is). */
export function joinRef(stable: Rec, row: FpRow | undefined): Rec {
  if (!row) return stable;
  const out: Rec = { ...stable };
  for (const k of VOLATILE_REF) if (row[k] !== undefined) out[k] = row[k];
  const fp = new Map<string, unknown>();
  if (Array.isArray(row.plan_fp)) for (const t of row.plan_fp as unknown[]) if (Array.isArray(t) && t.length === 3) fp.set(`${t[0]}\0${t[1]}`, t[2]);
  if (Array.isArray(out.plans)) out.plans = (out.plans as unknown[]).map((p) => (isObj(p) && fp.has(`${p.plan}\0${p.task}`) ? { ...p, fp: fp.get(`${p.plan}\0${p.task}`) } : p));
  return out;
}
/** The volatile content of a row (everything but at, key, kind), as one comparable string. */
export const rowFields = (r: FpRow | undefined): string => (r && r.gone !== true ? canon(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'at' && k !== 'key' && k !== 'kind'))) : '{}');

/** Stage `rows` into this branch's file of the month of `opts.now`, inside the caller's transaction: the file's rows are read, the (kind, key) pairs replaced, the lines sorted. */
export function stageFingerprints(root: string, tx: Txn, rows: readonly FpRow[], opts: { now: Date; branch?: string }): void {
  if (!rows.length) return;
  const rel = `${FP_DIR}/${isoSecond(opts.now).slice(0, 7)}/${branchHash(root, opts.branch)}.jsonl`, keep = new Map<string, string>();
  for (const r of rowsOf(root, rel)) keep.set(`${r.kind}\0${r.key}`, canon(r));
  for (const r of rows) keep.set(`${r.kind}\0${r.key}`, canon(r));
  tx.write(rel, `${[...keep.values()].sort().join('\n')}\n`);
}

/** Collapse every fingerprint file into one: the winning row of each pair that is not `gone` and whose key is in `live`. */
export function compactFingerprints(root: string, live: ReadonlySet<string>, now: Date = new Date()): { files: number; rows: number } {
  const rels = fingerprintFiles(root);
  if (!rels.length) return { files: 0, rows: 0 };
  const keep = [...readFingerprints(root).values()].filter((r) => r.gone !== true && live.has(r.key));
  const body = keep.length ? `${keep.map((r) => canon(r)).sort().join('\n')}\n` : '';
  const month = keep.length ? keep.map((r) => r.at.slice(0, 7)).sort().at(-1) as string : isoSecond(now).slice(0, 7); // newest month among the kept rows
  const rel = `${FP_DIR}/${month}/${sha8(body)}.jsonl`;
  if (rels.length === 1 && rels[0] === rel) return { files: 1, rows: keep.length };
  withTxn(root, (tx) => { for (const r of rels) if (r !== rel) tx.remove(r); if (keep.length) tx.write(rel, body); });
  return { files: keep.length ? 1 : 0, rows: keep.length };
}
