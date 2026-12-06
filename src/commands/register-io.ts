// `plangraph ingest registers FILE...`: the command side of lib/ingest/register.ts (pure). Reads the named files (inside the repository), writes
// open items (nodes/openitem, the shape `open-items` uses: key, kind, owner, due_sprint, status, text, source, closed_at) and `affects` links
// (why: register) from an item to the criteria its row names. Document text is untrusted: every printed line is one line, fenced, and a
// problem type shows at most PER_TYPE lines without -v or --json (as `ingest trace` does).
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { readRegisterFormat } from '../../lib/ingest/formats.ts';
import { parseRegister, mergeRegisters, resolveRegisterRefs } from '../../lib/ingest/register.ts';
import type { RegItem, RegProblem } from '../../lib/ingest/register.ts';
import { needBrain, usage, fenceBlock, sayBadConfig } from './shared.ts';
import { readDoc } from './ingest.ts';
import type { Ctx, Args } from '../context.ts';

export { REGISTER_KIND } from '../../lib/openitems.ts';
import { REGISTER_KIND } from '../../lib/openitems.ts';
const ORDER = ['UNREADABLE_ROW', 'UNKNOWN_STATUS', 'AMBIGUOUS_ID', 'DUPLICATE_SOURCE', 'UNRESOLVED_REF', 'AMBIGUOUS_REF'], PER_TYPE = 10, SCREEN = 40;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
type Row = Record<string, unknown>;

const line = (p: RegProblem): string => `${p.code} ${oneLine(path.posix.basename(p.file), 100)}${p.line ? `:${p.line}` : ''}${p.ref ? ` ${oneLine(p.ref, 40)}` : ''}${p.detail ? ` ${oneLine(p.detail, 100)}` : ''}`;

/**
 * The stored row of an item, merged over the old one (closed_by, close_note and any field a person added stay). The owner: the register's own owner
 * is kept as `owner_src: register`; an owner that is stored without that mark was set by a person and is never overwritten. A close date is set once;
 * an item that reopens loses closed_at, closed_by and close_note (as `open-items --reopen` does).
 */
function rowOf(it: RegItem, old: Row | undefined, today: string): Row {
  const personOwner = old !== undefined && str(old.owner) !== '' && str(old.owner) !== 'unassigned' && old.owner_src !== 'register';
  const r: Row = { ...(old ?? {}), key: it.ref, kind: REGISTER_KIND, due_sprint: typeof old?.due_sprint === 'number' ? old.due_sprint : null, status: it.status === 'done' ? 'done' : 'open', text: it.text, source: 'manual', area: it.area, doc: it.file, status_text: it.status_text };
  if (personOwner) r.owner = old?.owner;
  else if (it.owner) { r.owner = it.owner; r.owner_src = 'register'; }
  else r.owner = str(old?.owner) || 'unassigned';
  if (it.status === 'done') r.closed_at = old?.status === 'done' && str(old.closed_at) ? old.closed_at : today; // 'manual': a register item is not derived from findings, so `open-items --write` keeps it
  else { delete r.closed_at; delete r.closed_by; delete r.close_note; }
  return r;
}

export async function registers(ctx: Ctx, args: Args<{ prune?: boolean; verbose?: boolean; json?: boolean }>): Promise<number> {
  const files = args.positionals.slice(1);
  if (!files.length) throw usage('usage: plangraph ingest registers FILE [FILE...]');
  if (args.values.prune) throw usage('--prune goes with `ingest requirements DOC`');
  needBrain(ctx);
  const store = openStore(ctx), problems: RegProblem[] = [], docs: Array<{ file: string; items: RegItem[] }> = [], rf = readRegisterFormat(ctx.config());
  sayBadConfig(ctx, rf.bad); // once per run: the key name only, the default is used
  for (const f of [...new Set(files)]) {
    const { rel, text } = readDoc(ctx, f), r = parseRegister(text, rel, rf.fmt);
    docs.push({ file: rel, items: r.items });
    problems.push(...r.problems);
  }
  const m = mergeRegisters(docs);
  problems.push(...m.problems);
  const tickets = new Set([...store.readKind('ticket', { defaults: false }), ...store.readKind('ref', { defaults: false })].map((t) => str(t.key)).filter(Boolean));
  const stored = new Map(store.readKind('openitem', { defaults: false }).filter((r) => r.kind === REGISTER_KIND).map((r) => [str(r.key), r as Row] as const));
  const idsOf = new Map(docs.map((d) => [d.file, new Set(d.items.map((i) => i.ref))] as const));
  const storedIds = (doc: string): Set<string> => new Set([...stored.values()].filter((r) => r.doc === doc).map((r) => str(r.key)));
  const subset = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size > 0 && a.size < b.size && [...a].every((x) => b.has(x));
  const dup = new Map<string, number>();
  const items = m.items.filter((i) => {
    if (tickets.has(i.ref)) { problems.push({ code: 'AMBIGUOUS_ID', file: i.file, ref: i.ref, detail: 'also a ticket key' }); return false; } // an id that is also a ticket key would block that ticket: ambiguous, no guess
    const was = stored.get(i.ref), prior = str(was?.doc);
    if (!was || !prior || prior === i.file || !fs.existsSync(path.resolve(ctx.root, prior))) return true; // a stored document that is gone was moved: the item follows the file
    const mine = idsOf.get(i.file) ?? new Set<string>(), theirs = storedIds(prior);
    if (subset(theirs, mine)) { dup.set(i.file, (dup.get(i.file) ?? 0) + 1); return false; } // the incoming file is the merged copy of the stored one: the part stays
    if (subset(mine, theirs)) return true; // the stored copy was the merged one: the part wins
    problems.push({ code: 'AMBIGUOUS_ID', file: i.file, ref: i.ref, detail: `also in ${prior}; stored row kept` });
    return false;
  });
  for (const [file, n] of [...dup].sort((a, b) => (a[0] < b[0] ? -1 : 1))) problems.push({ code: 'DUPLICATE_SOURCE', file, detail: `${n} id(s) also in stored parts` });
  const reqs = store.readKind('requirement', { defaults: false }).filter((r) => r.status !== 'dropped' && str(r.id)).map((r) => ({ id: str(r.id), ...(typeof r.ref === 'string' ? { ref: r.ref } : {}), ...(typeof r.source === 'string' ? { source: r.source } : {}) }));
  const res = resolveRegisterRefs(items, reqs);
  problems.push(...res.problems);

  const existing = stored;
  const today = ctx.now().toISOString().slice(0, 10), c = { created: 0, changed: 0, same: 0 }, rows: Row[] = [];
  for (const it of items) {
    const old = existing.get(it.ref), row = rowOf(it, old, today);
    const same = old !== undefined && JSON.stringify(Object.entries(row).sort()) === JSON.stringify(Object.entries(old).filter(([, v]) => v !== undefined).sort());
    if (!old) c.created++; else if (same) c.same++; else c.changed++;
    if (!same) rows.push(row);
  }
  if (rows.length) store.addRows('openitem', rows, { precheck: true });

  // the links of these items are replaced: an item that no longer names a criterion loses its link
  const ids = new Set(items.map((i) => `${i.ref}|${REGISTER_KIND}`));
  const old = store.readKind('link', { defaults: false }) as Row[];
  const mine = (l: Row): boolean => l.rel === 'affects' && l.from_type === 'openitem' && (l.attrs as { why?: unknown } | undefined)?.why === 'register' && ids.has(str(l.from));
  const next = old.filter((l) => !mine(l));
  const seen = new Set<string>();
  for (const l of res.links) { const from = `${l.from}|${REGISTER_KIND}`, k = `${from}\u0000${l.to}`; if (seen.has(k)) continue; seen.add(k); next.push({ from, from_type: 'openitem', rel: 'affects', to: l.to, to_type: 'requirement', attrs: { why: 'register' } }); }
  const before = JSON.stringify(old.map((l) => JSON.stringify(l)).sort()), after = JSON.stringify(next.map((l) => JSON.stringify(l)).sort());
  if (before !== after) store.writeDelta('link', old, next, { validate: true });

  const closed = items.filter((i) => i.status === 'done').length;
  ctx.io.out(`ingested ${items.length} register item(s) from ${docs.length} document(s) (created ${c.created}, changed ${c.changed}, same ${c.same}; ${closed} closed, ${items.length - closed} open); ${seen.size} affects link(s)`);
  const all = Boolean(args.values.verbose || args.values.json), groups = new Map<string, string[]>(ORDER.map((t) => [t, []]));
  for (const p of problems) groups.get(p.code)?.push(line(p));
  for (const g of groups.values()) g.sort();
  const sizes = [...groups.values()].map((g) => g.length).filter(Boolean);
  let cut = Infinity;
  if (!all) { cut = 1; for (let b = PER_TYPE; b > 1; b--) if (2 + sizes.reduce((n, k) => n + Math.min(k, b) + (k > b ? 1 : 0), 0) <= SCREEN - 1) { cut = b; break; } }
  const shown = [...groups.values()].flatMap((g) => g.slice(0, cut));
  if (shown.length) ctx.io.outBlock(fenceBlock('ingest-registers', shown)); // paths and ids come from documents: fenced
  for (const [t, g] of groups) if (g.length > cut) ctx.io.out(`... ${g.length - cut} more ${t} (-v prints all)`);
  return 0;
}
