// Converts a graph directory written in the old layout (one JSONL file per kind) into the entity layout and stamps format.json as `init` does.
// Not a takeover: it reads the old files as they are (no validation, no repair) and removes each one once its rows are in the store. Used by the
// eval scaffolds and the test fixtures, which author old-layout files and need entity files before the first command.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRecords, writeFormat, FORMAT_VERSION } from '../store.ts';
import { KINDS, kindFile } from '../planstore.ts';
import type { Row } from '../planstore.ts';
import { EntityStore } from './entitystore.ts';
import { readStoreAt } from '../planstore.ts';
import { xidOk } from '../graph/files.ts';

/** Moves every old-layout file of `dir` (meta.jsonl stays a file in the entity layout) into entity files; a directory with no old file is only stamped, so the call is safe to repeat. */
/** now: the clock that names the month folder of the run files it writes (default: the wall clock). */
export function adoptOldLayout(dir: string, { now, track = true }: { now?: () => Date; track?: boolean } = {}): void {
  const entity = new EntityStore({ dir, root: dir, ...(now ? { now } : {}) }, { durable: false }); // a fixture conversion: no fsync per file
  const found = KINDS.filter((k) => k !== 'meta' && fs.existsSync(path.join(dir, kindFile(k))));
  const rows = new Map(found.map((k) => [k, readRecords(dir, kindFile(k), { defaults: false }) as Row[]]));
  const tickets = rows.get('ticket'); // format 6 stores no status: an old row that was Done keeps its closure as the done marker
  if (tickets) rows.set('ticket', tickets.map((t) => (t.jira_status === 'Done' && t.impl_status !== 'done' ? { ...t, impl_status: 'done' } : t)));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const nodes = found.filter((k) => !['schedule', 'evidence', 'finding', 'learning'].includes(k)); // kinds that live in node files: one pass over them
  entity.writeKinds(nodes.map((k) => [k, rows.get(k) as Row[]] as const));
  for (const k of found) { if (!nodes.includes(k)) entity.writeKind(k, rows.get(k) as Row[]); fs.rmSync(path.join(dir, kindFile(k))); }
  if (track && tickets) trackStatuses(dir, tickets);
}

/** Format 6 stores no status, and a fixture still says `jira_status: 'In Progress'` (or Closed, ...) to mean "the tracker calls it that": each such row gets a tracker issue (an xref row and an
 *  observation in cache/jira.jsonl) carrying that status, so the index derives the same word the old fixture stored. Done is the done marker (doneMarkers); `done: true` links a tracker issue that says Done instead (a task the tracker closed). A ticket may have other Jira links: the fixture's own is one more, and the first with a status wins. */
export function trackStatuses(dir: string, rows: readonly Row[], { done = false }: { done?: boolean } = {}): void {
  const want = rows.filter((t) => typeof t.jira_status === 'string' && t.jira_status !== '' && (done || t.jira_status !== 'Done') && typeof t.key === 'string');
  if (!want.length) return;
  const store = readStoreAt(dir), xrefs = store.readKind('xref', { defaults: false }) as Row[], file = path.join(dir, 'cache', 'jira.jsonl');
  const linked = new Set(xrefs.filter((x) => x.type === 'ticket' && x.sys === 'jira').map((x) => `${String(x.id)}\0${String(x.xid)}`));
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { /* no cache yet */ }
  const lines = text.split('\n').filter(Boolean), at = new Map(lines.map((l, i) => [String((JSON.parse(l) as Row).xid), i] as const)), add: Row[] = [];
  let touched = false;
  for (const t of want) {
    let xid = `FX-${String(t.key)}`; if (!xidOk(xid)) xid = `FX-${createHash('sha256').update(String(t.key)).digest('hex').slice(0, 12)}`; // a hostile key is no external id: a digest stands in; one tracker issue per ticket, named by the ticket key: the same fixture always reads the same
    if (!linked.has(`${String(t.key)}\0${xid}`)) add.push({ type: 'ticket', id: t.key, sys: 'jira', xid });
    const row = { sys: 'jira:fx', xid, type: 'ticket', seen: '2026-11-01', fields: { status: t.jira_status, summary: String(t.key) }, links: [], fp: '0123456789abcdef' }, line = JSON.stringify(row), i = at.get(xid);
    if (i === undefined) { at.set(xid, lines.length); lines.push(line); touched = true; } else if (lines[i] !== line) { lines[i] = line; touched = true; } // a later write of the same ticket changes its status: the observation follows
  }
  if (add.length) store.writeKind('xref', [...xrefs, ...add]);
  if (touched) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${lines.join('\n')}\n`); }
}
