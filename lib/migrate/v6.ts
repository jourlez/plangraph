// Step 5 -> 6 (docs/FORMAT.md section 11, docs/STABILITY.md): the contract step of the node model. The tracker owns a task's status, so the plan stops storing a copy:
//   - `jira_status` leaves the ticket rows of runs/fingerprints/ (and any ticket node that still holds one inline);
//   - `owner` and `sprint` leave the ticket nodes (the proposed placement lives in schedules/, the tracker's own in the tracker; no writer of the two on a ticket exists).
// Status is derived when the index is built (lib/status-derive.ts), from the tracker observations through the xref join, the owner's reopening and a done marker. A task whose
// stored Done the tracker does not confirm (a flow `done` with evidence, a task with no tracker issue) gets the done marker (`impl_status: done`) in its node, so it stays closed.
// `prepare` reads the graph once (read-only); `verify` refuses, before anything is written, a migration that would change the set of tickets or a task's status.
import path from 'node:path';
import { readConfig } from '../model.ts';
import { closedStatuses } from '../frozen.ts';
import { readStoreAt } from '../planstore.ts';
import { readFingerprints } from '../store2/fingerprints.ts';
import { canon, formatPg, parsePg } from '../store2/pg.ts';
import type { Node } from '../store2/pg.ts';
import { deriveStatuses, newestObservations, reopenStands, reopenedMap, trackerStatusesOf, verifiedMap } from '../status-derive.ts';
import type { GraphView } from './steps.ts';

type Rec = Record<string, unknown>;
const FP = /^runs\/fingerprints\/\d{4}-\d{2}\/[0-9a-f]{8}\.jsonl$/, TICKET = /^nodes\/ticket\/[0-9a-f]{2}\/[^/]+\.pg$/;
const NODE_DROPS = ['jira_status', 'owner', 'sprint'];

interface Ctx6 {
  /** key -> the stored status being dropped (the winning fingerprint row, else an inline value); only non-empty ones. */
  snapshot: Map<string, string>;
  tracker: Map<string, string>;
  updated: Map<string, string>;
  reopened: Map<string, string>;
  verified: Map<string, string>;
  closed: Set<string>;
  /** Tasks that get the done marker: stored closed, not confirmed by the tracker, not reopened. */
  markers: Set<string>;
}

function readCtx(dir: string): Ctx6 {
  const store = readStoreAt(dir), tickets = store.readKind('ticket', { defaults: false }) as Rec[], fp = readFingerprints(dir);
  const snapshot = new Map<string, string>(), text = new Map<string, unknown>();
  for (const t of tickets) {
    const key = String(t.key), row = fp.get(`ticket\0${key}`), stored = row && row.gone !== true && typeof row.jira_status === 'string' ? row.jira_status : typeof t.jira_status === 'string' ? t.jira_status : '';
    if (stored.trim() !== '') snapshot.set(key, stored);
    text.set(key, t.reopened);
  }
  let config = {}; try { config = readConfig(path.join(dir, 'config.json')); } catch { /* a bad config: the default closed set */ }
  const closed = closedStatuses(config), updated = new Map<string, string>();
  const tracker = trackerStatusesOf(newestObservations(dir), store.readKind('xref') as Rec[], updated), reopened = reopenedMap(store, text), verified = verifiedMap(store);
  const before = deriveStatuses({ tickets: tickets.map((t) => ({ key: String(t.key), impl_status: t.impl_status })), tracker, updated, reopened, verified, closed }), markers = new Set<string>();
  for (const [key, snap] of snapshot) {
    if (reopenStands(reopened.get(key), updated.get(key)) || !closed.has(snap) || closed.has((before.get(key) ?? { status: '' }).status)) continue;
    markers.add(key);
  }
  return { snapshot, tracker, updated, reopened, verified, closed, markers };
}

const lines = (text: string): string[] => text.split('\n').filter((l) => l !== '');

/** The fingerprint file without the stored status: a ticket row loses `jira_status` and is dropped when nothing else is left (a `gone` row stays); every other row is kept as it is. */
function fingerprintText(text: string): string {
  let changed = false;
  const out: string[] = [];
  for (const line of lines(text)) {
    let r: unknown; try { r = JSON.parse(line); } catch { out.push(line); continue; }
    if (r === null || typeof r !== 'object' || Array.isArray(r) || (r as Rec).kind !== 'ticket' || (r as Rec).jira_status === undefined) { out.push(line); continue; }
    const { jira_status: _gone, ...rest } = r as Rec;
    changed = true;
    if (Object.keys(rest).some((k) => k !== 'at' && k !== 'key' && k !== 'kind') || rest.gone === true) out.push(canon(rest));
  }
  return changed ? (out.length ? `${out.sort().join('\n')}\n` : '') : text;
}

/** The ticket node without owner, sprint and an inline status; with the done marker when the task needs one. */
function nodeText(rel: string, text: string, markers: ReadonlySet<string>): string {
  const p = parsePg(text, rel);
  if ('problem' in p) return text;
  const n: Node = { ...p.node };
  let changed = false;
  for (const f of NODE_DROPS) if (n[f] !== undefined) { delete n[f]; changed = true; }
  if (markers.has(n.id) && n.impl_status !== 'done') { n.impl_status = 'done'; changed = true; }
  return changed ? formatPg(n) : text;
}

const ticketNodes = (v: GraphView): Map<string, Node> => {
  const out = new Map<string, Node>();
  for (const rel of v.files) { if (!TICKET.test(rel)) continue; const p = parsePg(v.read(rel), rel); if (!('problem' in p)) out.set(p.node.id, p.node); }
  return out;
};

export const STATUS_CONTRACT = {
  select: (rel: string): boolean => FP.test(rel) || TICKET.test(rel),
  transform: (rel: string, text: string, ctx?: unknown): string => (FP.test(rel) ? fingerprintText(text) : nodeText(rel, text, (ctx as Ctx6).markers)),
  prepare: (dir: string): unknown => readCtx(dir),
  verify(before: GraphView, after: GraphView, ctx: unknown): string[] {
    const c = ctx as Ctx6, was = ticketNodes(before), now = ticketNodes(after), problems: string[] = [];
    for (const id of was.keys()) if (!now.has(id)) problems.push(`ticket ${id} would disappear`);
    for (const id of now.keys()) if (!was.has(id)) problems.push(`ticket ${id} would appear`);
    const tickets = [...now.values()].map((n) => ({ key: n.id, impl_status: n.impl_status })), derived = deriveStatuses({ tickets, tracker: c.tracker, updated: c.updated, reopened: c.reopened, verified: c.verified, closed: c.closed });
    for (const [key, snap] of c.snapshot) {
      const d = derived.get(key);
      if (!d) continue;
      const stands = reopenStands(c.reopened.get(key), c.updated.get(key));
      if (stands) { if (c.closed.has(d.status)) problems.push(`${key}: reopened, but would read ${d.status}`); continue; }
      if (c.closed.has(snap) && !c.closed.has(d.status)) problems.push(`${key}: stored ${snap} would read ${d.status || 'nothing'}`);
      else if (c.tracker.has(key) && d.status !== snap) problems.push(`${key}: stored ${snap}, the tracker says ${d.status}`);
    }
    return problems;
  },
};
