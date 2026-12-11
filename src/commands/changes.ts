// `status --versions` and `status --changes`: what a re-plan changed. The rows come from the index (every version of the schedule), the headers from the schedule text.
// Default output keeps the untrusted-text rules (keys and names through ident, reasons fenced); --plain strips markup (lib/plain.ts) and quotes; --tracker prints a list
// for a person to apply in the tracker. Nothing here writes anywhere.
import { readScheduleHeaders } from '../../lib/store2/batches.ts';
import { diffSchedules, pickBaseline, versionList } from '../../lib/changes.ts';
import type { ScheduleDiff, SlotRow, VersionInfo } from '../../lib/changes.ts';
import { plainText } from '../../lib/plain.ts';
import { fenceInline, ident, oneLine } from '../../lib/sanitize.ts';
import { usage } from './shared.ts';
import type { Ctx } from '../context.ts';

interface Facts { rows: Map<string, Array<{ key: string; owner: string; sprint: number }>>; sp: Map<string, number>; title: Map<string, string>; person: Map<string, string>; tracker: Map<string, string> }
function facts(ctx: Ctx): Facts {
  const d = ctx.db(), rows: Facts['rows'] = new Map(), sp = new Map<string, number>(), title = new Map<string, string>(), person = new Map<string, string>(), tracker = new Map<string, string>();
  for (const r of d.all('SELECT version,key,owner,sprint FROM schedule') as Array<{ version: string; key: string; owner: unknown; sprint: unknown }>) {
    if (!rows.has(r.version)) rows.set(r.version, []);
    if (typeof r.owner === 'string' && r.owner !== '' && Number.isInteger(r.sprint)) (rows.get(r.version) as Array<{ key: string; owner: string; sprint: number }>).push({ key: r.key, owner: r.owner, sprint: r.sprint as number });
  }
  for (const t of d.all('SELECT key,sp,summary FROM ticket') as Array<{ key: string; sp: unknown; summary: unknown }>) { if (typeof t.sp === 'number') sp.set(t.key, t.sp); if (typeof t.summary === 'string' && t.summary !== t.key) title.set(t.key, t.summary); }
  for (const p of d.all('SELECT id,name FROM person') as Array<{ id: string; name: unknown }>) if (typeof p.name === 'string' && p.name !== '') person.set(p.id, p.name);
  for (const x of d.all("SELECT id,xid FROM xref WHERE type='ticket' AND (sys='jira' OR sys LIKE 'jira:%') ORDER BY id,xid") as Array<{ id: string; xid: string }>) if (!tracker.has(x.id)) tracker.set(x.id, x.xid);
  return { rows, sp, title, person, tracker };
}
const slots = (f: Facts, version: string): SlotRow[] => (f.rows.get(version) ?? []).map((r) => ({ ...r, ...(f.sp.has(r.key) ? { sp: f.sp.get(r.key) as number } : {}) }));
const day = (v: VersionInfo): string => (v.at === '' ? 'unknown' : v.at.slice(0, 10));
const versionLine = (v: VersionInfo): string => `${ident(v.name, 60)}  ${day(v)}  ${v.by === '' ? '-' : ident(v.by, 40)}  ${v.reason === '' ? '-' : fenceInline(v.reason, 80)}`;
const info = (v: VersionInfo) => ({ name: oneLine(v.name, 60), at: v.at, by: oneLine(v.by, 40), reason: oneLine(v.reason, 200), parent: oneLine(v.parent, 60) });

export async function versionsView(ctx: Ctx): Promise<number> {
  const f = facts(ctx), headers = readScheduleHeaders(ctx.dir), list = versionList([...new Set([...f.rows.keys(), ...headers.map((h) => h.name)])], headers);
  ctx.io.out(`versions: ${list.length} (oldest first)`);
  for (const v of list) ctx.io.out(versionLine(v));
  ctx.io.data?.({ versions: list.map((v) => ({ ...info(v), current: v.name === 'current' })) }, { next: [] });
  return list.length ? 0 : 1;
}

export async function changesView(ctx: Ctx, o: { since?: unknown; tracker?: unknown; plain?: unknown; verbose?: boolean }): Promise<number> {
  if (o.tracker && o.plain) throw usage('--tracker and --plain are two forms of one view: pick one');
  if (o.since !== undefined && (typeof o.since !== 'string' || o.since === '' || o.since.length > 200)) throw usage('--since needs a version name or a date (YYYY-MM-DD)');
  const f = facts(ctx), headers = readScheduleHeaders(ctx.dir), list = versionList([...new Set([...f.rows.keys(), ...headers.map((h) => h.name)])], headers);
  const base = pickBaseline(list, o.since as string | undefined);
  if ('error' in base) throw usage(base.error);
  const d = diffSchedules(slots(f, base.name), slots(f, 'current')), cur = list.find((v) => v.name === 'current') as VersionInfo, from = list.find((v) => v.name === base.name) as VersionInfo;
  const now = new Map(slots(f, 'current').map((r) => [r.key, r])), key = (k: string) => ident(k, 120), who = (x: string) => ident(x, 60), cap = o.verbose ? 200 : 20, capKeys = o.verbose ? 50 : 10;
  ctx.io.data?.({
    since: info(from), until: info(cur), versions: list.slice(list.indexOf(from)).map(info), counts: { moved: d.moved.length, added: d.added.length, removed: d.removed.length },
    endBefore: d.endBefore, endAfter: d.endAfter, perOwner: d.perOwner,
    moved: d.moved.slice(0, 200).map((m) => ({ key: oneLine(m.key, 120), from: m.from, to: m.to })),
    added: d.added.slice(0, 200).map((k) => ({ key: oneLine(k, 120), owner: oneLine((now.get(k) as SlotRow).owner, 60), sprint: (now.get(k) as SlotRow).sprint })),
    removed: d.removed.slice(0, 200).map((k) => oneLine(k, 120)),
    truncated: d.moved.length > 200 || d.added.length > 200 || d.removed.length > 200,
  }, { next: [] });
  if (o.tracker) return trackerForm(ctx, f, d, o.verbose === true);
  if (o.plain) return plainForm(ctx, f, d, from, cur);
  const out = ctx.io.out;
  out(`changes: ${ident(base.name, 60)} -> current`);
  const shown = list.slice(list.indexOf(from)), vcap = o.verbose ? shown.length : 10;
  for (const v of shown.slice(0, vcap)) out(`  ${versionLine(v)}`);
  if (shown.length > vcap) out(`  ... ${shown.length - vcap} more (-v)`);
  out(`tickets: ${d.moved.length} moved, ${d.added.length} added, ${d.removed.length} removed`);
  out(`end sprint: ${d.endBefore} -> ${d.endAfter}`);
  const owners = Object.entries(d.perOwner);
  if (owners.length) out(`points per owner: ${owners.slice(0, 12).map(([x, v]) => `${who(x)} ${v.before} -> ${v.after}`).join(', ')}${owners.length > 12 ? `, +${owners.length - 12} more` : ''}`);
  if (d.moved.length) {
    out(`moved (${d.moved.length}):`);
    for (const m of d.moved.slice(0, cap)) out(`  ${key(m.key)} ${m.from.owner !== m.to.owner ? `${who(m.from.owner)} S${m.from.sprint} -> ${who(m.to.owner)} S${m.to.sprint}` : `${who(m.from.owner)} S${m.from.sprint} -> S${m.to.sprint}`}`);
    if (d.moved.length > cap) out(`  ... ${d.moved.length - cap} more (-v)`);
  }
  if (d.added.length) out(`added (${d.added.length}): ${d.added.slice(0, capKeys).map((k) => `${key(k)} ${who((now.get(k) as SlotRow).owner)} S${(now.get(k) as SlotRow).sprint}`).join(', ')}${d.added.length > capKeys ? `, +${d.added.length - capKeys} more (-v)` : ''}`);
  if (d.removed.length) out(`removed (${d.removed.length}): ${d.removed.slice(0, capKeys).map(key).join(', ')}${d.removed.length > capKeys ? `, +${d.removed.length - capKeys} more (-v)` : ''}`);
  return 0;
}

// The tracker list: one line per changed ticket that has a Jira key, sorted by key. Tracker keys are untrusted text: ident.
function trackerForm(ctx: Ctx, f: Facts, d: ScheduleDiff, verbose: boolean): number {
  const out = ctx.io.out, cur = new Map(slots(f, 'current').map((r) => [r.key, r])), lines: Array<[string, string]> = [];
  let without = 0;
  const add = (k: string, text: (x: string) => string) => { const x = f.tracker.get(k); if (x === undefined) without++; else lines.push([x, text(ident(x, 60))]); };
  for (const m of d.moved) add(m.key, (x) => `${x} ${[m.from.sprint !== m.to.sprint ? `sprint ${m.from.sprint} -> ${m.to.sprint}` : '', m.from.owner !== m.to.owner ? `owner ${ident(m.from.owner, 60)} -> ${ident(m.to.owner, 60)}` : ''].filter(Boolean).join(', ')}`);
  for (const k of d.added) add(k, (x) => `${x} new in the plan: sprint ${(cur.get(k) as SlotRow).sprint}, owner ${ident((cur.get(k) as SlotRow).owner, 60)}`);
  for (const k of d.removed) add(k, (x) => `${x} left the plan`);
  lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  out(lines.length ? `tracker moves (${lines.length}): the plan changed these linked tickets; make the same change in Jira by hand or with the Atlassian connector (plangraph never writes to Jira)` : 'tracker moves (0): nothing to change in Jira');
  const cap = verbose ? 1000 : 100;
  for (const [, l] of lines.slice(0, cap)) out(l);
  if (lines.length > cap) out(`... ${lines.length - cap} more (-v)`);
  if (without) out(`${without} changed ticket${without === 1 ? ' has' : 's have'} no tracker key (not listed)`);
  return 0;
}

// The client form: titles and display names, no keys, no fence, no markup. Every piece of text goes through plainText and is quoted.
function plainForm(ctx: Ctx, f: Facts, d: ScheduleDiff, from: VersionInfo, cur: VersionInfo): number {
  const out = ctx.io.out, now = new Map(slots(f, 'current').map((r) => [r.key, r])), q = (s: string) => `"${plainText(s, 80).replaceAll('"', "'")}"`;
  const title = (k: string) => (f.title.has(k) && plainText(f.title.get(k), 80) !== '' ? q(f.title.get(k) as string) : '"untitled task"');
  const name = (o: string) => plainText(f.person.get(o) ?? o, 40);
  out(`Plan changes: ${plainText(from.name, 60)} to ${plainText(cur.name, 60)}`);
  if (!d.moved.length && !d.added.length && !d.removed.length) out('Nothing changed.');
  else out(d.endBefore === d.endAfter ? `Delivery still ends in sprint ${d.endAfter}.` : `Delivery ends in sprint ${d.endAfter} (was sprint ${d.endBefore}).`);
  const cap = 20, more = (n: number) => (n > cap ? [`- ... and ${n - cap} more`] : []);
  if (d.moved.length) {
    out(`Moved (${d.moved.length}):`);
    for (const m of d.moved.slice(0, cap)) {
      const who = m.from.owner !== m.to.owner ? `${name(m.from.owner)} to ${name(m.to.owner)}` : name(m.to.owner);
      out(m.from.sprint !== m.to.sprint ? `- ${title(m.key)}: sprint ${m.from.sprint} to sprint ${m.to.sprint} (${who})` : `- ${title(m.key)}: ${who}`);
    }
    for (const l of more(d.moved.length)) out(l);
  }
  if (d.added.length) { out(`Added (${d.added.length}):`); for (const k of d.added.slice(0, cap)) { const r = now.get(k) as SlotRow; out(`- ${title(k)}: sprint ${r.sprint} (${name(r.owner)})`); } for (const l of more(d.added.length)) out(l); }
  if (d.removed.length) { out(`Removed (${d.removed.length}):`); for (const k of d.removed.slice(0, cap)) out(`- ${title(k)}`); for (const l of more(d.removed.length)) out(l); }
  if (cur.reason !== '' && plainText(cur.reason, 200) !== '') out(`Reason: ${plainText(cur.reason, 200)}`);
  return 0;
}
