// plangraph record size FILE and plangraph record audit DIR: the two supported ways to write what an estimate and an audit produce.
// `record size` gives story points to tickets that have none, from a JSON object {KEY: points} (an estimate by the owner or an agent; a ticket that
// already has points is never changed). `record audit` loads the final verdict of every ticket that `maintain units` agents audited: DIR holds
// uNNN.out.json (first pass) and uNNN.out-v.json (re-verify, which wins). Both read one bounded regular file or folder, write only the named
// fields of tickets that exist, and never touch Jira. Run `plangraph maintain build` after either.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { withLock } from '../../lib/store.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { isTicketKey, usage, dataError, needBrain } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX = 8 * 1024 * 1024;
const VERDICTS = new Set(['READY', 'BLOCKED', 'EXTERNAL', 'UNSURE']);
type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const json = (file: string, what: string): unknown => {
  try { return JSON.parse(readCapped(file, MAX, { follow: false })); } catch { throw dataError(`cannot read ${what} ${oneLine(path.basename(file), 80)} as JSON (a regular file under ${MAX / 1024 / 1024} MB)`); }
};

/** One writer at a time for `record size` and `record audit`: the decision "this ticket has no points yet" is taken from rows read inside the lock, so six parallel runs leave one value. The lock file sits beside the store's own (.txn/lock), which store.writeDelta and store.addRows take inside it. */
function exclusive<T>(ctx: Ctx, fn: () => T): T {
  const base = path.join(ctx.dir, '.txn');
  fs.mkdirSync(base, { recursive: true });
  return withLock(path.join(base, 'record-data.lock'), fn, { retries: 1500, waitMs: 20 });
}

function size(ctx: Ctx, args: Args<{ 'dry-run'?: boolean }>): number {
  needBrain(ctx);
  const file = args.positionals[0] as string, dry = Boolean(args.values['dry-run']);
  const j = json(file, 'the sizes file');
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw usage('the sizes file must be a JSON object {"KEY": points}');
  return exclusive(ctx, () => {
    const store = openStore(ctx), old = store.readKind('ticket', { defaults: false }) as Row[];
    const byKey = new Map(old.map((r) => [str(r.key), r]));
    const next: Row[] = [], skipped: string[] = [];
    for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
      const row = byKey.get(k);
      if (!isTicketKey(k) || !row) { skipped.push(`${oneLine(k, 60)} (not a ticket)`); continue; }
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 100 || Math.round(v * 1e4) / 1e4 !== v) { skipped.push(`${oneLine(k, 60)} (not a size)`); continue; }
      if (typeof row.sp === 'number' && row.sp > 0) { skipped.push(`${oneLine(k, 60)} (already ${row.sp})`); continue; }
      next.push({ ...row, sp: v });
    }
    if (!dry && next.length) store.writeDelta('ticket', next.map((n) => byKey.get(str(n.key)) as Row), next);
    ctx.io.out(`${dry ? 'would size' : 'sized'} ${next.length} ticket${next.length === 1 ? '' : 's'}; skipped ${skipped.length}${skipped.length ? `: ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ` +${skipped.length - 8} more` : ''}` : ''}${!dry && next.length ? '; run `plangraph maintain build`' : ''}`);
    ctx.io.data?.({ sized: next.map((n) => str(n.key)), skipped: skipped.length, dryRun: dry }, { next: [] });
    return 0;
  });
}

/** The blockers of one audit row as {key, need} pairs, and how many entries were not objects with a non-empty string `key` (null, a string, a number, an object without a key). */
function blockersOf(r: Row): { ok: Array<{ key: string; need: string }>; bad: number } {
  const ok: Array<{ key: string; need: string }> = []; let bad = 0;
  if (!Array.isArray(r.blockers)) return { ok, bad };
  for (const b of r.blockers as unknown[]) { if (b !== null && typeof b === 'object' && !Array.isArray(b) && typeof (b as Row).key === 'string' && (b as Row).key !== '') ok.push({ key: (b as Row).key as string, need: str((b as Row).need) }); else bad++; }
  return { ok, bad };
}

function audit(ctx: Ctx, args: Args<{ 'dry-run'?: boolean; edges?: boolean }>): number {
  needBrain(ctx);
  const dir = args.positionals[0] as string, dry = Boolean(args.values['dry-run']);
  let names: string[];
  try { if (!fs.statSync(dir).isDirectory()) throw new Error('not a directory'); names = fs.readdirSync(dir).sort(); } catch { throw dataError(`${oneLine(path.basename(dir), 80)} is not a readable directory of audit results`); }
  const final = new Map<string, string>(), blockers = new Map<string, Array<{ key: string; need: string }>>(), badByKey = new Map<string, number>();
  const list = (f: string): Row[] => { const j = json(path.join(dir, f), 'an audit file'); return Array.isArray(j) ? (j.filter((x) => x && typeof x === 'object') as Row[]) : []; };
  const take = (r: Row, verdict: string): void => { const b = blockersOf(r); final.set(str(r.key), verdict); blockers.set(str(r.key), b.ok); badByKey.set(str(r.key), b.bad); };
  for (const n of names) if (/^u\d+\.out\.json$/.test(n)) for (const r of list(n)) if (str(r.key) !== '' && VERDICTS.has(str(r.verdict))) take(r, str(r.verdict));
  for (const n of names) if (/^u\d+\.out-v\.json$/.test(n)) for (const r of list(n)) { const v = str(r.verdict) === 'CAVEAT_RESOLVED_READY' ? 'READY' : str(r.verdict); if (str(r.key) !== '' && VERDICTS.has(v)) take(r, v); }
  if (!final.size) throw dataError('no verdict found: the folder holds no uNNN.out.json with READY, BLOCKED, EXTERNAL or UNSURE verdicts');
  return exclusive(ctx, () => {
    const store = openStore(ctx), old = store.readKind('ticket', { defaults: false }) as Row[];
    const before: Row[] = [], next: Row[] = [];
    for (const r of old) { const v = final.get(str(r.key)); if (v && (r.verdict !== v || r.verdict_source !== 'audit')) { before.push(r); next.push({ ...r, verdict: v, verdict_source: 'audit' }); } }
    const known = new Set(old.map((r) => str(r.key))), missing = [...final.keys()].filter((k) => !known.has(k)).length;
    if (!dry && next.length) store.writeDelta('ticket', before, next);
    let edgesAdded = 0, skippedLoops = 0, skippedBlockers = 0;
    if (args.values.edges) { // a blocker an audit named is a dependency the plan did not have: one `needs` edge per pair, only between tickets of the plan, never to itself, never twice, never one that closes a loop
      const stored = store.readKind('edge', { defaults: false }) as Row[], have = new Set(stored.map((e) => `${str(e.consumer)}\u0000${str(e.producer)}`));
      const needs = new Map<string, Set<string>>(); // consumer -> producers, stored edges first, then the edges this run adds
      const link = (c: string, p: string): void => { const s = needs.get(c) ?? new Set<string>(); s.add(p); needs.set(c, s); };
      for (const e of stored) link(str(e.consumer), str(e.producer));
      const reaches = (from: string, to: string): boolean => { // does `from` need `to`, directly or through other tickets
        const seen = new Set([from]), stack = [from];
        while (stack.length) { const u = stack.pop() as string; if (u === to) return true; for (const p of needs.get(u) ?? []) if (!seen.has(p)) { seen.add(p); stack.push(p); } }
        return false;
      };
      const rows: Row[] = [];
      for (const [k, bs] of blockers) {
        skippedBlockers += badByKey.get(k) ?? 0;
        for (const b of bs) {
          const id = `${k}\u0000${b.key}`;
          if (!b.key || b.key === k || !known.has(k) || !known.has(b.key) || have.has(id)) continue;
          if (reaches(b.key, k)) { skippedLoops++; continue; } // k needs b.key, and b.key already needs k
          have.add(id); link(k, b.key);
          rows.push({ consumer: k, producer: b.key, kind: 'audit_needs', note: oneLine(b.need || 'named by an audit', 160) });
        }
      }
      edgesAdded = rows.length;
      if (!dry && rows.length) store.addRows('edge', rows, { precheck: true });
    }
    const c: Record<string, number> = {}; for (const v of final.values()) c[v] = (c[v] ?? 0) + 1;
    const skips = [skippedBlockers ? `skipped ${skippedBlockers} malformed blocker${skippedBlockers === 1 ? '' : 's'}` : '', skippedLoops ? `skipped ${skippedLoops} edge${skippedLoops === 1 ? '' : 's'} that would close a loop` : ''].filter(Boolean);
    const changed = !dry && (next.length > 0 || edgesAdded > 0);
    ctx.io.out(`${dry ? 'would load' : 'verdicts loaded for'} ${next.length} ticket${next.length === 1 ? '' : 's'} (${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(', ')}); ${missing} audited key${missing === 1 ? '' : 's'} not in the plan${args.values.edges ? `; ${dry ? 'would add' : 'added'} ${edgesAdded} needs edge${edgesAdded === 1 ? '' : 's'}${skips.length ? `; ${skips.join('; ')}` : ''}` : ''}${changed ? `; ${!dry && next.length ? 'run `plangraph record fingerprints` for these tickets, then ' : 'run '}\`plangraph maintain build\`` : ''}`);
    ctx.io.data?.({ loaded: next.length, counts: c, notInPlan: missing, edges: edgesAdded, skippedBlockers, skippedLoops, dryRun: dry }, { next: [] });
    return 0;
  });
}


export const commands: CommandMap = {
  'record size': { run: size as never, positionals: [1, 1], writes: 'text', guard: 'strict', options: { 'dry-run': { type: 'boolean' } }, summary: 'FILE [--dry-run]: give story points to tickets that have none, from a JSON object {KEY: points}; a ticket that already has points is never changed' },
  'record audit': { run: audit as never, positionals: [1, 1], writes: 'text', guard: 'strict', options: { 'dry-run': { type: 'boolean' }, edges: { type: 'boolean' } }, summary: 'DIR [--edges] [--dry-run]: load the final verdict (READY, BLOCKED, EXTERNAL, UNSURE) of every ticket audited by `maintain units` agents; the re-verify file wins; --edges also records each blocker an audit named as a needs edge' },
};
