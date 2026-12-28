// Renames ticket and epic keys everywhere they are stored, in one pass (docs/FORMAT.md; Task 13 of the launch audit). See the table in the plan for the places.
import path from 'node:path';
import { presentDataFile, readDataCapped } from '../jsonl.ts';
import { marksOf, renameMarks, renameNote, withMarks } from '../plan-marks.ts';
import { canonFile, parseJsonlText, SCHEMAS } from '../store.ts';
import type { Schema } from '../store.ts';
import { nodeUri, parseNodeUri } from '../graph/uri.ts';
import { currentVersion, eventFiles, readSchedule, runFiles, setCurrent, writeSchedule } from './batches.ts';
import { nodePath } from './layout.ts';
import { listKinds, listNodeFiles, loadRaw } from './nodes.ts';
import { canon, formatPg } from './pg.ts';
import type { Node } from './pg.ts';
import { withTxn } from './txn.ts';
import { fingerprintFiles } from './fingerprints.ts';

export interface RekeyOptions { alias?: boolean; dryRun?: boolean; planPaths?: ReadonlyMap<string, string> }
export interface RekeyResult { nodes: number; scheduleRows: number; events: number; evidence: number; findings: number }
export class RekeyError extends Error {
  readonly code: 'UNKNOWN' | 'EXISTS' | 'DUPLICATE';
  constructor(code: 'UNKNOWN' | 'EXISTS' | 'DUPLICATE', message: string) { super(message); this.code = code; }
}
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const KEYED = new Set(['ticket', 'epic']); // node directories whose id is a ticket or epic key

export function rekey(root: string, map: ReadonlyMap<string, string>, opts: RekeyOptions = {}): RekeyResult {
  const res: RekeyResult = { nodes: 0, scheduleRows: 0, events: 0, evidence: 0, findings: 0 };
  const newKeys = [...map.values()];
  if (new Set(newKeys).size !== newKeys.length) throw new RekeyError('DUPLICATE', 'two keys are renamed to one key');
  const mapKey = (k: string): string => map.get(k) ?? k;
  const mapOpen = (id: string): string => { const i = id.lastIndexOf('|'); return i < 0 ? id : `${mapKey(id.slice(0, i))}${id.slice(i)}`; };
  const mapTo = (to: string): string => {
    if (map.has(to)) return map.get(to) as string;
    if (to.startsWith('pg:')) { const u = parseNodeUri(to); if (u && KEYED.has(u.type) && map.has(u.id)) return nodeUri(u.type, map.get(u.id) as string); }
    return to;
  };
  const mapLink = (l: unknown): unknown => {
    if (!isObj(l) || typeof l.to !== 'string') return l;
    const to = mapTo(l.to), note = isObj(l.attrs) && typeof l.attrs.note === 'string' ? l.attrs.note : null, next = note === null ? null : renameNote(note, map);
    return to === l.to && next === note ? l : { ...l, to, ...(next !== note ? { attrs: { ...(l.attrs as Record<string, unknown>), note: next } } : {}) };
  };
  // the ticket row a tombstone keeps (`record drop`): it is restored only when its key is the key of its node
  const mapDropped = (text: string): string => { try { const r = JSON.parse(text) as unknown; return isObj(r) ? JSON.stringify({ ...r, ...(typeof r.key === 'string' ? { key: mapKey(r.key) } : {}), ...(typeof r.epic === 'string' ? { epic: mapKey(r.epic) } : {}) }) : text; } catch { return text; } };
  function rewrite(kind: string, n: Node): Node {
    const o: Node = { ...n };
    if (Array.isArray(o.links)) o.links = (o.links as unknown[]).map(mapLink);
    if (kind === 'ticket' && typeof o.dropped_row === 'string') o.dropped_row = mapDropped(o.dropped_row);
    if (Array.isArray(o.xrefs)) o.xrefs = (o.xrefs as unknown[]).map((x) => (isObj(x) && x.sys !== 'alias' && typeof x.xid === 'string' && map.has(x.xid) ? { ...x, xid: map.get(x.xid) } : x));
    if (kind === 'ticket' && typeof o.epic === 'string' && map.has(o.epic)) o.epic = map.get(o.epic);
    if (isObj(o.fp_prods)) o.fp_prods = Object.fromEntries(Object.entries(o.fp_prods).map(([k, v]) => [mapKey(k), v]));
    if (opts.planPaths && Array.isArray(o.plans)) o.plans = (o.plans as unknown[]).map((p) => (isObj(p) && typeof p.plan === 'string' && opts.planPaths?.has(p.plan) ? { ...p, plan: opts.planPaths.get(p.plan) } : p));
    return o;
  }

  // pre-checks, before anything is written
  const have = new Set<string>();
  for (const k of KEYED) for (const abs of listNodeFiles(root, k)) { const r = loadRaw(root, abs); if ('node' in r) have.add(`${k}\0${r.node.id}`); }
  const hasKey = (key: string): boolean => have.has(`ticket\0${key}`) || have.has(`epic\0${key}`);
  for (const [o, n] of map) {
    if (!hasKey(o) && !hasKey(n)) throw new RekeyError('UNKNOWN', `no ticket ${o.slice(0, 120)}`);
    if (hasKey(o) && hasKey(n) && !map.has(n)) throw new RekeyError('EXISTS', `${n.slice(0, 120)} already exists`);
  }

  const apply = (tx: { write(rel: string, text: string): void; remove(rel: string): void }): void => {
    const rel = (abs: string): string => path.relative(root, abs).split(path.sep).join('/');
    const writes: Array<{ rel: string; text: string }> = [], removes: string[] = [];
    for (const kind of listKinds(root)) {
      for (const abs of listNodeFiles(root, kind)) {
        const r = loadRaw(root, abs);
        if ('problem' in r || abs !== nodePath(root, kind, r.node.id)) continue; // damaged or misplaced: check reports it, rekey never touches it
        const id = kind === 'openitem' ? mapOpen(r.node.id) : KEYED.has(kind) ? mapKey(r.node.id) : r.node.id;
        let n = rewrite(kind, r.node);
        const moved = id !== r.node.id;
        if (moved && kind === 'ticket' && opts.alias) { const xs = (Array.isArray(n.xrefs) ? n.xrefs : []) as unknown[]; if (!xs.some((x) => isObj(x) && x.sys === 'alias' && x.xid === r.node.id)) n = { ...n, xrefs: [...xs, { sys: 'alias', xid: r.node.id }] }; }
        const text = formatPg({ ...n, id });
        if (!moved && text === r.text) continue;
        if (moved) removes.push(rel(abs));
        writes.push({ rel: rel(nodePath(root, kind, id)), text });
        res.nodes++;
      }
    }
    for (const p of removes) tx.remove(p);      // removals first: in a chain the new path of one node is the old path of another
    for (const w of writes) tx.write(w.rel, w.text);
    const metaFile = path.join(root, 'meta.jsonl'); // the marks of the tasks a plan text took out (lib/plan-marks.ts)
    if (presentDataFile(metaFile)) {
      const rows = parseJsonlText(readDataCapped(metaFile, 64 << 20), 'meta.jsonl'), was = marksOf(rows), now = renameMarks(was, map);
      if (now !== was) tx.write('meta.jsonl', canonFile(withMarks(rows, now) as typeof rows, SCHEMAS['meta.jsonl'] as Schema));
    }
    for (const f of eventFiles(root)) {          // events: rewrite `task`, keep every other line as it is
      const lines = readDataCapped(path.join(root, f.rel), 64 << 20).split('\n'); let hit = 0;
      const next = lines.map((line) => { try { const row = JSON.parse(line) as unknown; if (isObj(row) && typeof row.task === 'string' && map.has(row.task)) { hit++; return canon({ ...row, task: map.get(row.task) }); } } catch { /* a bad line stays */ } return line; });
      if (hit) { tx.write(f.rel, next.join('\n')); res.events += hit; }
    }
    for (const [kind, name] of [['evidence', 'evidence'], ['findings', 'findings']] as const) {
      for (const f of runFiles(root, kind)) {
        let hit = 0;
        const rows = f.rows.map(({ row, raw }) => (typeof row.key === 'string' && map.has(row.key) ? (hit++, canon({ ...row, key: map.get(row.key) })) : raw));
        if (!hit) continue;
        tx.write(f.rel, `${[...new Set(rows)].sort().join('\n')}\n`); // run files are sorted and de-duplicated
        res[name] += hit;
      }
    }
  };
  if (opts.dryRun) { apply({ write() {}, remove() {} }); } else withTxn(root, (tx) => apply(tx));

  if (!opts.dryRun) {
    // the fingerprint rows follow, in place: `key` and the producer keys of fp_prods are rewritten in every file (history rows included), lines sorted and de-duplicated
    const writes: Array<{ rel: string; text: string }> = [];
    for (const rel of fingerprintFiles(root)) {
      let hit = false;
      const lines = readDataCapped(path.join(root, rel), 64 << 20).split('\n').filter(Boolean).map((line) => {
        try {
          const row = JSON.parse(line) as unknown;
          if (!isObj(row)) return line;
          const prods = isObj(row.fp_prods) && Object.keys(row.fp_prods).some((k) => map.has(k)), moved = typeof row.key === 'string' && map.has(row.key);
          if (!prods && !moved) return line;
          hit = true;
          return canon({ ...row, ...(moved ? { key: map.get(row.key as string) } : {}), ...(prods ? { fp_prods: Object.fromEntries(Object.entries(row.fp_prods as Record<string, unknown>).map(([k, v]) => [mapKey(k), v])) } : {}) });
        } catch { return line; } // a bad line stays
      });
      if (hit) writes.push({ rel, text: `${[...new Set(lines)].sort().join('\n')}\n` });
    }
    if (writes.length) withTxn(root, (tx) => { for (const w of writes) tx.write(w.rel, w.text); });
  }

  const cur = currentVersion(root);
  if (cur !== null) {
    const rows = readSchedule(root, cur).filter((r) => r.k !== 'version'); // a version header (Task 15) is not a data row
    const next = rows.map((r) => (typeof r.key === 'string' && map.has(r.key) ? { ...r, key: map.get(r.key) } : r));
    res.scheduleRows = next.filter((r, i) => r !== rows[i]).length;
    if (res.scheduleRows && !opts.dryRun) { const v = writeSchedule(root, next); if (currentVersion(root) !== v) setCurrent(root, v); }
  }
  return res;
}
