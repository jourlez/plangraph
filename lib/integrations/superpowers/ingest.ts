// lib/integrations/superpowers/ingest.ts: ingestPlan: a parsed plan and ledger into plan records. Pure.
import { replacedEdges } from '../../split-edges.ts';
import { oneLine } from '../../sanitize.ts';
import { mergeTarget, movedNote } from '../../plan-marks.ts';
import type { Edge, ScheduleRow, Ticket } from '../../model.ts';
import type { PlanRef, RefsRow } from '../../stale.ts';
import { touchesFor } from '../../graph/touches.ts';
import { RELATIONS } from '../../graph/files.ts';
import type { GraphRow, IngestOpts, IngestResult, PlanMarks, SpFinding, SpProblem, SpRecords, SpTask } from './common.ts';
import type { ConsumesRef } from './consumes.ts';
import { EDGE_KIND, LEDGER_KINDS, LIMITS, PLAN_KINDS, fail, jiraXref, ledgerNamesPlan, lt, normPlan } from './common.ts';
import { consumedSymbols, planTaskKey, producedSymbols } from './plan.ts';

// A path of `needs` edges (consumer to producer) from one key to another, as the list of keys from `from` to `to`, or null.
function edgePath(edges: readonly Edge[], from: string, to: string): string[] | null {
  const next = new Map<string, string[]>(); for (const e of edges) (next.get(e.consumer) ?? next.set(e.consumer, []).get(e.consumer) as string[]).push(e.producer);
  const prev = new Map<string, string>([[from, '']]), queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i] as string;
    if (k === to) { const out: string[] = []; for (let c: string = to; c !== ''; c = prev.get(c) as string) out.unshift(c); return out; }
    for (const n of next.get(k) ?? []) if (!prev.has(n)) { prev.set(n, k); queue.push(n); }
  }
  return null;
}
/** Pairs of tasks of two different plans that list the same file and have no `needs` edge between the two plans: a suggestion to add an
 * `**Extends:**` line, never written. One per pair of plans (the first shared file, in key order). */
export function suggestExtends(refs: ReadonlyArray<{ key: string; files?: Record<string, unknown> | null }>, edges: ReadonlyArray<{ consumer: string; producer: string; kind?: string | null }>): Array<{ file: string; a: string; b: string }> {
  const epicOf = (k: string): string => k.slice(0, k.indexOf('/')), byFile = new Map<string, string[]>();
  for (const r of refs) if (r.key.startsWith('sp:') && r.key.includes('/')) for (const f of Object.keys(r.files ?? {})) (byFile.get(f) ?? byFile.set(f, []).get(f) as string[]).push(r.key);
  const linked = new Set(edges.filter((e) => e.consumer.startsWith('sp:') && e.producer.startsWith('sp:')).flatMap((e) => [`${epicOf(e.consumer)}\u0000${epicOf(e.producer)}`, `${epicOf(e.producer)}\u0000${epicOf(e.consumer)}`]));
  const out: Array<{ file: string; a: string; b: string }> = [], seen = new Set<string>();
  for (const f of [...byFile.keys()].sort(lt)) {
    const ks = (byFile.get(f) as string[]).sort(lt);
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      const a = ks[i] as string, b = ks[j] as string, pair = `${epicOf(a)}\u0000${epicOf(b)}`;
      if (epicOf(a) === epicOf(b) || linked.has(pair) || seen.has(pair)) continue;
      seen.add(pair); out.push({ file: f, a, b });
    }
  }
  return out;
}

// ---------- records ----------

// ingestPlan({ plan, ledger, existing, owner, sprint }) -> { tickets, edges, findings, refs, schedule, report }: the FULL desired content
// of each file (records not owned by this plan are passed through unchanged). Pure. Throws SpIngestError (and so nothing may be written)
// on a foreign ledger, a ledger line naming an unknown task, or task renumbering relative to the stored ingest.
// existing = { tickets, edges, findings, refs, schedule } as plain record arrays. owner/sprint seed schedule rows only when owner is given.
export function ingestPlan({ plan, ledger = null, existing = {}, owner, sprint, reassign = false, satisfies = (RELATIONS as readonly string[]).includes('satisfies') }: IngestOpts = {} as IngestOpts): IngestResult { // every caller passes plan
  const ex: SpRecords = { tickets: [], edges: [], findings: [], refs: [], schedule: [], links: [], xrefs: [], ...existing };
  const epic = `sp:${plan.slug}`, keyOf = (id: string): string => `${epic}/${id}`;
  const owned = (k: unknown): boolean => k === epic || String(k).startsWith(epic + '/');
  // a task dropped with `record drop` has a tombstone (a refs row in state dropped) and no ticket: the document may still hold its section, and re-reading the document must not bring it back
  const tombstoned = new Set(ex.refs.filter((r) => (r as { state?: unknown }).state === 'dropped').map((r) => String(r.key)));
  const inDocument = new Set(plan.tasks.map((t) => t.id)); // the ledger may still name a dropped task
  // the marks of the text (src/commands/plan-state.ts applies them after this ingest is written): the marked tasks, and the tasks with a stored mark that the text no longer carries
  const marks: PlanMarks = (existing as { marks?: PlanMarks }).marks ?? new Map();
  const states = plan.tasks.flatMap((t) => (t.state ? [{ key: keyOf(t.id), ...t.state }] : [])), restored = plan.tasks.filter((t) => !t.state && marks.has(keyOf(t.id))).map((t) => keyOf(t.id));
  const inText = plan.tasks; // with the dropped tasks: what they produce is still named by the text of others
  if (tombstoned.size) plan = { ...plan, tasks: plan.tasks.filter((t) => !tombstoned.has(keyOf(t.id))) };
  const ids = new Set(plan.tasks.map((t) => t.id)), order = new Map(inText.map((t, i) => [t.id, i]));
  const errors: string[] = [];
  if (ledger) {
    if (ledger.plan && !ledgerNamesPlan(ledger.plan, plan.path)) errors.push(`foreign ledger: it names plan ${oneLine(ledger.plan, 80)}, not ${oneLine(plan.path, 80)}`);
    for (const id of ledger.mentioned) if (!inDocument.has(id)) errors.push(`ledger names unknown task ${oneLine(id, LIMITS.idChars)}`);
  }
  // renumbering: an old key now carries a different title while another new key carries the old title
  const oldTitle = new Map(ex.tickets.filter((t) => String(t.key).startsWith(epic + '/')).map((t) => [String(t.key).slice(epic.length + 1), t.summary ?? '']));
  const newByTitle = new Map<string, string>(); for (const t of plan.tasks) if (!newByTitle.has(t.title)) newByTitle.set(t.title, t.id);
  for (const t of plan.tasks) {
    const was = oldTitle.get(t.id);
    if (was === undefined || was === t.title) continue;
    const moved = newByTitle.get(was);
    if (moved && moved !== t.id) errors.push(`renumbered: ${keyOf(moved)} was ${keyOf(t.id)} (re-ingest refused; edges, schedule and refs would move)`);
  }
  if (errors.length) throw fail(errors);

  const warnings = [...plan.warnings]; // plan-derived; ledger warnings are kept apart (they are printed in their own fence)
  const status = new Map((ledger?.entries || []).map((e) => [e.task, e.status]));
  const prevTickets = new Map(ex.tickets.map((t) => [t.key, t]));

  // tickets
  const mkTicket = (key: string, summary: string, ep: string, points: number | null | undefined): Ticket => {
    const prev: Partial<Ticket> = prevTickets.get(key) || {};
    const r: Ticket = { jira_status: '', verdict: '', ...prev, key, summary, epic: ep, sp: points ?? prev.sp ?? null, verdict_source: prev.verdict_source || 'sp-ingest' };
    return r;
  };
  // the epic only groups its tasks: it carries no story points, and a null sp would make the solver refuse the whole plan
  const tickets = [mkTicket(epic, plan.header.title || plan.slug, '', 0)];
  for (const t of plan.tasks) {
    const r = mkTicket(keyOf(t.id), t.title, epic, t.points);
    if (t.due) r.due = t.due; else delete r.due;
    if (t.lag) r.lag = t.lag; else delete r.lag; // kept on the ticket so a link added later (tracker, by hand) carries it too
    if (ledger) r.impl_status = status.get(t.id) || 'todo'; // a ledger without a line for the task: not started
    // no ledger: impl_status stays whatever the last ingest recorded (a workspace deleted after the final review must not reset progress)
    tickets.push(r);
  }

  // edges: explicit `Task M` references in Consumes, and exact backticked names produced by exactly one earlier task
  const producers = new Map<string, string[]>();
  for (const t of inText) for (const s of producedSymbols(t.produces)) { if (!producers.has(s)) producers.set(s, []); (producers.get(s) as string[]).push(t.id); } // set on the same line
  const pairs = new Map<string, { c: string; p: string; names: Set<string>; refs: Set<string> }>();
  const addEdge = (c: string, p: string, why: { kind: 'names' | 'refs'; v: string }) => { const k = `${c}\u0000${p}`; if (!pairs.has(k)) pairs.set(k, { c, p, names: new Set(), refs: new Set() }); (pairs.get(k) as { names: Set<string>; refs: Set<string> })[why.kind].add(why.v); }; // set on the same line
  // A reference may name an earlier or a later task; one that would close a loop with the links made before it is not made. The links are made in this order: the stored ones this plan did not write,
  // the explicit references (in document order), the references to other plans, and last the links read from backticked names, which are only inferred.
  const keys = new Set(tickets.map((t) => t.key));
  const known = new Set([...ex.tickets.map((t) => String(t.key)), ...keys]);
  const viaXref = new Map<string, string>(); for (const x of ex.xrefs) if (jiraXref(x)) viaXref.set(String(x.xid), String(x.id));
  for (const t of inText) if (t.ticket && !ids.has(t.id) && !viaXref.has(t.ticket)) viaXref.set(t.ticket, keyOf(t.id));
  for (const t of plan.tasks) if (t.ticket) viaXref.set(t.ticket, keyOf(t.id));
  // One rule for every form of a reference (`Task N`, `sp:SLUG/ID`, a tracker key, a backticked name; Consumes and Extends): it names a stored task, by its key or its tracker key. A task that is out of the plan
  // stands for the live task it was merged into; with none, the link is kept on the removed task itself, so `check` fails (NEEDS_DROPPED) until the text names live work or drops the reference.
  const back = new Set(restored), isLive = (k: string): boolean => known.has(k) || back.has(k); // a task this load brings back is live again
  const keyFor = (ref: string): string | null => { const to = known.has(ref) || tombstoned.has(ref) ? ref : viaXref.get(ref); return to !== undefined && (known.has(to) || tombstoned.has(to)) ? to : null; };
  const viaDropped = new Map<string, { id: string; from: string; what: string; note: string; lag: number | undefined }>(); // references to a dropped task, linked after the live ones; one per task and dropped task
  const outOfPlan = (t: SpTask, from: string, what: string, note: string): void => { const k = `${t.id}\u0000${from}`; if (!viaDropped.has(k)) viaDropped.set(k, { id: t.id, from, what, note, lag: t.lag }); };
  const projects = new Set<string>(); for (const k of [...known, ...viaXref.keys()]) { const m = /^([A-Z][A-Z0-9_]{0,23})-\d{1,9}$/.exec(k); if (m) projects.add(m[1] as string); } // group 1 is not optional
  // a reference that resolves to a task of this plan (a tracker key its `**Ticket:**` names) is that task
  const ownId = (ref: string): string | null => { const to = known.has(ref) ? ref : viaXref.get(ref), id = to?.startsWith(`${epic}/`) ? to.slice(epic.length + 1) : ''; return ids.has(id) ? id : null; };
  const depsOf = (t: SpTask): ConsumesRef[] => (t.deps ?? t.refs.map((ref) => ({ kind: 'task' as const, ref, why: '' }))).map((d) => { const own = d.kind === 'key' ? ownId(d.ref) : null; return own === null ? d : { ...d, kind: 'task', ref: own }; });
  const warn = (w: string): void => { if (!warnings.includes(w)) warnings.push(w); }; // one text may name a task in two ways
  const foreign = ex.edges.filter((e) => !(owned(e.consumer) && e.kind === EDGE_KIND && !tombstoned.has(e.consumer)));
  const replaced = replacedEdges(ex.edges), live = (e: { consumer: string; producer: string }): boolean => !replaced.has(`${e.consumer}>${e.producer}`); // a split task's edge was replaced by edges between its parts (record split): the document still names the whole task
  const needs = new Map<string, Set<string>>(), link = (c: string, p: string): void => { const set = needs.get(c) ?? new Set<string>(); set.add(p); needs.set(c, set); };
  for (const e of foreign) link(e.consumer, e.producer);
  const reaches = (from: string, to: string): boolean => { const seen = new Set([from]), stack = [from]; while (stack.length) { const u = stack.pop() as string; if (u === to) return true; for (const p of needs.get(u) ?? []) if (!seen.has(p)) { seen.add(p); stack.push(p); } } return false; };
  // false: the link would close a loop. One that is already there adds nothing, and one a split replaced is never written.
  const tryLink = (c: string, p: string): boolean => {
    const consumer = keyOf(c), producer = keyOf(p);
    if (!live({ consumer, producer }) || needs.get(consumer)?.has(producer)) return true;
    if (reaches(producer, consumer)) return false;
    link(consumer, producer); return true;
  };
  for (const t of plan.tasks) for (const d of depsOf(t)) {
    const r = d.ref;
    if (d.kind === 'unsure') {
      const task = ids.has(r) || /^\d/.test(r);
      if (r !== t.id && !depsOf(t).some((o) => o.kind !== 'unsure' && o.ref === r) && (task || r.startsWith('sp:') || projects.has(r.slice(0, r.indexOf('-'))))) warn(`task ${t.id}: Consumes may also name ${task ? 'Task ' : ''}${oneLine(r, 80)} (no edge: write ${task ? '`Task` before each task it needs' : 'it in a part of its own'})`);
      continue;
    }
    if (d.kind !== 'task' || r === t.id) continue;
    if (!ids.has(r) && tombstoned.has(keyOf(r))) { outOfPlan(t, keyOf(r), `Consumes names Task ${oneLine(r, LIMITS.idChars)}`, d.why ? `Task ${r} (${d.why})` : `Task ${r}`); continue; }
    if (!ids.has(r)) { warn(`task ${t.id}: Consumes names Task ${oneLine(r, LIMITS.idChars)}, which is not in this plan (no edge)`); continue; }
    if (!tryLink(t.id, r)) { warn(`task ${t.id}: Consumes names Task ${r}, which already needs Task ${t.id} (no edge: it would close a loop)`); continue; }
    addEdge(t.id, r, { kind: 'refs', v: d.why ? `Task ${r} (${d.why})` : `Task ${r}` });
  }
  // the solver schedules by points and blockers: a title that names a wait (`72-hour soak`, `60-day stabilisation`) with no `**Lag:**` would be squeezed into the sprints of its neighbours
  for (const t of plan.tasks) if (!t.lag && /\b\d{1,4}[- ]?(?:hour|day|week|month)s?\b/i.test(t.title)) warnings.push(`task ${t.id}: its title names a duration and it has no **Lag:** (whole sprints after what it consumes); the schedule does not wait for it`);
  const lagOf = new Map(plan.tasks.flatMap((t) => (t.lag ? [[t.id, t.lag] as const] : [])));
  // Extends: a task builds on a task of another plan or on a tracker key. A key resolves through a stored node, else the xref table (a
  // tracked_by xref names the plan task that tracks it); otherwise it is UNRESOLVED, a warning with no edge.
  const crossEdges: Edge[] = [];
  for (const t of plan.tasks) for (const ref of t.extends ?? []) {
    const to = keyFor(ref);
    if (to === null) { warnings.push(`task ${t.id}: UNRESOLVED Extends ${oneLine(ref, 80)} (no such task or ticket; no edge)`); continue; }
    if (to === keyOf(t.id)) continue;
    if (tombstoned.has(to)) { outOfPlan(t, to, `Extends names ${oneLine(ref, 80)}`, 'Extends'); continue; }
    const own = ownId(ref);
    if (own !== null && !tryLink(t.id, own)) { warn(`task ${t.id}: Extends names Task ${own}, which already needs Task ${t.id} (no edge: it would close a loop)`); continue; }
    if (!crossEdges.some((e) => e.consumer === keyOf(t.id) && e.producer === to)) crossEdges.push({ consumer: keyOf(t.id), producer: to, kind: EDGE_KIND, note: 'Extends', ...(t.lag ? { lag: t.lag } : {}) });
  }
  // Consumes: the same two kinds of reference written in a task's Consumes text. A key-shaped token counts as a tracker key only when its project is one the plan or the store already names
  // (so `UTF-8` in a sentence is never a reference); a reference that names nothing known is UNRESOLVED, a warning with no edge.
  for (const t of plan.tasks) for (const d of depsOf(t)) {
    if (d.kind === 'task' || d.kind === 'unsure' || (d.kind === 'key' && !projects.has(d.ref.slice(0, d.ref.indexOf('-'))))) continue;
    const to = keyFor(d.kind === 'plan' ? planTaskKey(d.ref) : d.ref);
    if (to === null) { warnings.push(`task ${t.id}: UNRESOLVED Consumes ${oneLine(d.ref, 80)} (no such task or ticket; no edge)`); continue; }
    if (to === keyOf(t.id)) continue;
    if (tombstoned.has(to)) { outOfPlan(t, to, `Consumes names ${oneLine(d.ref, 80)}`, d.why || 'Consumes'); continue; }
    if (!crossEdges.some((e) => e.consumer === keyOf(t.id) && e.producer === to)) crossEdges.push({ consumer: keyOf(t.id), producer: to, kind: EDGE_KIND, note: oneLine(d.why || 'Consumes', LIMITS.note), ...(t.lag ? { lag: t.lag } : {}) });
  }
  for (const e of crossEdges) if (live(e)) link(e.consumer, e.producer);
  const linkDropped = (d: { id: string; from: string; what: string; note: string; lag: number | undefined }): void => {
    const consumer = keyOf(d.id), into = marks.get(d.from)?.into, target = isLive(d.from) ? d.from : mergeTarget(marks, isLive, d.from), has = (p: string): boolean => crossEdges.some((e) => e.consumer === consumer && e.producer === p);
    if (target === consumer || (target !== null && has(target))) return;
    // a link that would close a loop is not moved: it stays on the removed task, as a link that could not move (src/commands/plan-state.ts), so `check` reports it
    const loops = (p: string): boolean => live({ consumer, producer: p }) && reaches(p, consumer), producer = target === null || loops(target) ? d.from : target;
    if (target === null) warn(`task ${d.id}: ${d.what}, ${into !== undefined ? `merged into ${oneLine(into, 80)}, which is out of the plan too` : 'which is out of the plan'} (plangraph check reports the link)`);
    else if (producer !== target) warn(`task ${d.id}: ${d.what}, merged into ${oneLine(target, 80)}, which already needs Task ${d.id} (the link is not moved: it would close a loop)`);
    if (has(producer)) return;
    if (loops(producer)) { warn(`task ${d.id}: ${d.what}, which already needs Task ${d.id} (no edge: it would close a loop)`); return; }
    link(consumer, producer);
    crossEdges.push({ consumer, producer, kind: EDGE_KIND, note: producer === d.from ? oneLine(d.note, LIMITS.note) : movedNote(d.note, d.from, LIMITS.note), ...(d.lag ? { lag: d.lag } : {}) });
  };
  for (const d of viaDropped.values()) linkDropped(d);
  for (const t of plan.tasks) for (const s of consumedSymbols(t.consumes)) {
    const all = (producers.get(s) || []).filter((p) => p !== t.id && (order.get(p) as number) < (order.get(t.id) as number)); // producers are task ids, and every task id is in order
    const now = all.filter((p) => ids.has(p)), from = now.length ? now : all; // a live producer takes the place of a removed one
    if (from.length > 1 && (now.length || new Set(from.map((p) => mergeTarget(marks, isLive, keyOf(p)) ?? keyOf(p))).size > 1)) warnings.push(`task ${t.id}: ${oneLine(s, 40)} is produced by ${from.length} earlier tasks (no edge)`);
    else if (from.length && !now.length) { const p = from[0] as string; if (!viaDropped.has(`${t.id}\u0000${keyOf(p)}`)) linkDropped({ id: t.id, from: keyOf(p), what: `Consumes names ${oneLine(s, 40)} of Task ${p}`, note: s, lag: t.lag }); } // length checked above
    else if (from.length === 1) {
      if (tryLink(t.id, from[0] as string)) addEdge(t.id, from[0] as string, { kind: 'names', v: s }); // length checked above
      else warnings.push(`task ${t.id}: ${oneLine(s, 40)} is produced by Task ${from[0]}, which already needs Task ${t.id} (no edge: it would close a loop)`);
    }
  }
  const newEdges = [...pairs.values()].sort((a, b) => (order.get(a.c) as number) - (order.get(b.c) as number)).map((e): Edge => ({ consumer: keyOf(e.c), producer: keyOf(e.p), ...(lagOf.has(e.c) ? { lag: lagOf.get(e.c) as number } : {}), kind: EDGE_KIND, note: oneLine((e.names.size ? [...e.names] : [...e.refs]).sort(lt).join(', '), LIMITS.note) }));
  const written = [...newEdges.filter(live), ...crossEdges.filter((c) => live(c) && !newEdges.some((n) => n.consumer === c.consumer && n.producer === c.producer))];
  const restated = new Set(written.map((e) => `${e.consumer}>${e.producer}`)); // a pair the plan states replaces the link of another kind: one pair, one row
  // the task's own Lag holds for every link into it, whoever recorded it; a lag the document no longer states goes with it
  const inPlan = new Set(plan.tasks.map((t) => keyOf(t.id)));
  const relag = (e: Edge): Edge => {
    if (!inPlan.has(e.consumer)) return e;
    const lag = lagOf.get(e.consumer.slice(epic.length + 1)), was = (prevTickets.get(e.consumer) as { lag?: unknown } | undefined)?.lag;
    if (lag) return { ...e, lag };
    if (was === undefined || e.lag !== was) return e;
    const { lag: _gone, ...rest } = e;
    return rest as Edge;
  };
  const kept = foreign.filter((e) => !restated.has(`${e.consumer}>${e.producer}`));
  const edges: Edge[] = [...kept.map(relag), ...written];
  for (const c of crossEdges) {
    const path = edgePath(edges, c.producer, c.consumer);
    if (path) errors.push(`dependency cycle across plans: ${[c.consumer, ...path].map((k) => oneLine(k, 80)).join(' -> ')} (a reference of ${oneLine(c.consumer, 80)} to another plan closes it; re-ingest refused)`);
  }
  if (errors.length) throw fail(errors);

  // findings: plan kinds are recomputed; ledger kinds are kept (they survive the ledger's deletion) and new ones added
  const f = (key: string, kind: string, text: string): SpFinding => ({ key, kind, text });
  const planFindings = [...plan.globalConstraints.map((c) => f(epic, 'sp_constraint', c)), ...plan.reviewFocus.map((c) => f(epic, 'sp_review_focus', c))];
  const ledgerFindings = ledger ? [
    ...ledger.rulings.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_ruling', r.text)),
    ...ledger.parked.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_parked', r.text)),
    ...ledger.deferred.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_deferred', r.text)),
  ] : [];
  const seenF = new Set<string>(), findings: SpFinding[] = [];
  for (const x of [
    ...ex.findings.filter((x) => !(owned(x.key) && PLAN_KINDS.includes(x.kind)) && !(owned(x.key) && LEDGER_KINDS.includes(x.kind) && !keys.has(x.key))),
    ...planFindings, ...ledgerFindings,
  ]) {
    const id = owned(x.key) ? `${x.key}\u0000${x.kind}\u0000${x.text}` : null; // dedupe only this plan's records (counted as stored)
    if (id && seenF.has(id)) continue;
    if (id) seenF.add(id);
    findings.push(x);
  }

  // refs: files from Files lines (existing fingerprint values kept), one plans entry per task (existing entry object kept)
  const prevRefs = new Map(ex.refs.map((r) => [r.key, r]));
  const mkRef = (key: string, files: string[], planEntry: PlanRef | null, noFiles?: string): RefsRow => {
    const prev: Partial<RefsRow> = prevRefs.get(key) || {};
    const fm: Record<string, unknown> = {}; for (const p of files) fm[p] = prev.files && Object.hasOwn(prev.files, p) ? prev.files[p] : '';
    const others = (prev.plans || []).filter((x) => !(x && normPlan(x.plan) === normPlan(plan.path)));
    const mine = planEntry ? [(prev.plans || []).find((x) => x && normPlan(x.plan) === normPlan(plan.path) && String(x.task) === planEntry.task) || planEntry] : [];
    const row: RefsRow = { ...prev, key, plans: [...others, ...mine], files: fm };
    if (noFiles !== undefined && files.length === 0) row.nofiles = noFiles; else delete row.nofiles; // the plan text is the one source of the marker
    return row;
  };
  const newRefs = [mkRef(epic, plan.header.spec ? [plan.header.spec] : [], null), ...plan.tasks.map((t) => mkRef(keyOf(t.id), t.files, { plan: plan.path, task: t.id }, t.noFiles))];
  const refs = [...ex.refs.filter((r) => !owned(r.key) || tombstoned.has(String(r.key))), ...newRefs]; // a tombstone outlives every re-read

  // schedule: existing rows are never changed, except a task's own Assignee under --reassign. New rows: --owner with a sprint (as before), and a
  // task `Assignee` when a sprint is known (task Sprint, plan Sprint, --sprint); an Assignee without a sprint is UNPLACED_ASSIGNEE and no row.
  const schedule: ScheduleRow[] = [...ex.schedule];
  const scheduled = new Set(ex.schedule.filter((r) => (r.version ?? 'current') === 'current').map((r) => r.key));
  const problems: SpProblem[] = [];
  let seeded = 0, seededPoints = 0, seededWithPoints = 0, moved = 0;
  for (const t of plan.tasks) {
    const key = keyOf(t.id), sp = t.sprint ?? plan.links?.sprint ?? sprint ?? null;
    if (t.assignee) {
      const at = schedule.findIndex((r) => (r.version ?? 'current') === 'current' && r.key === key);
      if (at >= 0) {
        const row = schedule[at] as ScheduleRow;
        if (String(row.owner ?? '').toLowerCase() !== t.assignee.toLowerCase()) {
          if (!reassign) errors.push(`${key}: the plan names ${oneLine(t.assignee, 80)} but the schedule has ${oneLine(String(row.owner ?? ''), 80)} (re-ingest refused; pass --reassign to move it)`);
          else schedule[at] = { ...row, owner: t.assignee };
        }
        // --reassign: the plan text also wins on the sprint, when the task or the plan header names one (a --sprint default never moves a placed task)
        const named = t.sprint ?? plan.links?.sprint;
        if (reassign && named != null && Number((schedule[at] as ScheduleRow).sprint) !== named) { schedule[at] = { ...(schedule[at] as ScheduleRow), sprint: named }; moved++; }
      } else if (sp == null) problems.push({ code: 'UNPLACED_ASSIGNEE', key, detail: `${oneLine(t.assignee, 80)} has no sprint (give the task or the plan a **Sprint:**, or pass --sprint)` });
      else { schedule.push({ version: 'current', key, owner: t.assignee, sprint: sp }); seeded++; if (t.points != null) { seededPoints += t.points; seededWithPoints++; } }
    } else if (owner && sprint != null && !scheduled.has(key)) {
      schedule.push({ version: 'current', key, owner, sprint: t.sprint ?? plan.links?.sprint ?? sprint }); seeded++;
      if (t.points != null) { seededPoints += t.points; seededWithPoints++; }
    }
  }
  if (errors.length) throw fail(errors);

  // links and xrefs: tracked_by xref per Ticket (one to one), touches per Repo (conf 1, why plan), satisfies per Requirement, touches per Files line
  // (as `repo link --auto`: conf 0.7, why files). Plan-level fields attach to the epic. No node is created for a Jira key or a requirement.
  const planLink = (r: GraphRow): boolean => r.rel !== undefined && owned(r.from) && (r.attrs as { why?: unknown } | undefined)?.why === 'plan';
  // a task that is gone from the document (and has no tombstone) has no node: what names it goes too, which also frees its tracker key. This repairs a graph that already holds such rows.
  const orphan = (type: unknown, id: unknown): boolean => type === 'ticket' && String(id).startsWith(epic + '/') && !keys.has(String(id)) && !tombstoned.has(String(id));
  const links: GraphRow[] = ex.links.filter((l) => !(planLink(l) && (l.rel === 'touches' || l.rel === 'satisfies')) && !orphan(l.from_type, l.from) && !orphan(l.to_type, l.to));
  const xrefs: GraphRow[] = ex.xrefs.filter((x) => !orphan(x.type, x.id));
  const released = ex.xrefs.filter((x) => orphan(x.type, x.id)).map((x) => ({ key: String(x.id), sys: String(x.sys), xid: String(x.xid) }));
  const hasLink = (from: string, rel: string, to: string): boolean => links.some((l) => l.from === from && l.rel === rel && l.to === to);
  const addLink = (from: string, rel: string, to: string, to_type: string, attrs: Record<string, unknown>): void => { if (!hasLink(from, rel, to)) links.push({ from, from_type: 'ticket', rel, to, to_type, attrs }); };
  const jiraX = (x: GraphRow): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';
  const subjects: Array<{ key: string; ticket: string | null; repo: string | null; requirements: readonly string[] }> = [
    { key: epic, ticket: plan.links?.ticket ?? null, repo: plan.links?.repo ?? null, requirements: plan.links?.requirements ?? [] },
    ...plan.tasks.map((t) => ({ key: keyOf(t.id), ticket: t.ticket ?? null, repo: t.repo ?? null, requirements: t.requirements ?? [] })),
  ];
  for (const x of subjects) {
    if (x.ticket) {
      const mine = xrefs.find((r) => jiraX(r) && r.id === x.key), other = xrefs.find((r) => jiraX(r) && r.xid === x.ticket && r.id !== x.key);
      // a tracked_by xref is kept when the plan line changes or goes (no data loss): the message says how to change it
      if (other) problems.push({ code: 'XREF_DUPLICATE', key: x.key, detail: `${x.ticket} is already tracked by ${oneLine(String(other.id), 120)} (one Jira ticket is one work item; no xref written: remove the tracked_by xref of ${oneLine(String(other.id), 120)} in the plan store to change it)` });
      else if (mine && mine.xid !== x.ticket) problems.push({ code: 'XREF_DUPLICATE', key: x.key, detail: `already tracks ${oneLine(String(mine.xid), 60)}, not ${x.ticket} (one work item is one Jira ticket; no xref written: remove the tracked_by xref of ${oneLine(x.key, 120)} in the plan store to change it)` });
      else if (!mine) xrefs.push({ type: 'ticket', id: x.key, sys: 'jira', xid: x.ticket });
    }
    if (x.repo) addLink(x.key, 'touches', x.repo, 'repo', { conf: 1, why: 'plan' });
    if (x.requirements.length && !satisfies) warnings.push(`${x.key}: Requirements not linked (this format has no satisfies relation yet)`);
    else for (const r of x.requirements) addLink(x.key, 'satisfies', r, 'requirement', { why: 'plan' });
  }
  const repoIds = (ex.repos ?? []).map((r) => ({ id: String(r.id), paths: Array.isArray(r.paths) ? (r.paths as Array<{ glob: string; sub: string }>) : [] })).filter((r) => r.paths.length);
  if (repoIds.length) for (const t of plan.tasks) {
    if (!t.files.length) continue;
    const hit = new Set<string>();
    for (const h of touchesFor({ repos: repoIds, paths: t.files }).touches) if (h.possible !== true && h.sub !== undefined) hit.add(h.repo);
    for (const to of [...hit].sort(lt)) addLink(keyOf(t.id), 'touches', to, 'repo', { conf: 0.7, why: 'files' });
  }
  const orphanSchedule = [...scheduled].filter((k) => owned(k) && !keys.has(k)).length;

  const prevOwned = ex.tickets.filter((t) => owned(t.key)).map((t) => t.key);
  const out: IngestResult = {
    tickets: [...ex.tickets.filter((t) => !owned(t.key)), ...tickets],
    edges, findings, refs, schedule, links, xrefs,
    report: {
      key: epic, format: plan.format, tasks: plan.tasks.length, edges: newEdges.length,
      findings: findings.filter((x) => owned(x.key) && (PLAN_KINDS.includes(x.kind) || LEDGER_KINDS.includes(x.kind))).length,
      statuses: ledger ? plan.tasks.filter((t) => status.has(t.id)).length : 0, ledger: !!ledger,
      kept: ledger ? 0 : tickets.filter((t) => t.key !== epic && t.impl_status !== undefined).length, // previous impl_status left in place
      unclassified: ledger?.unclassified || 0, firstUnclassified: ledger?.firstUnclassified || 0,
      removed: prevOwned.filter((k) => !keys.has(k)).length, moved, seeded, seededPoints, seededWithPoints, orphanSchedule, released,
      links: links.filter((l) => owned(l.from)).length, xrefs: xrefs.filter((x) => owned(x.id)).length, problems,
      warnings: [...warnings, ...(ledger?.warnings || [])], planWarnings: warnings, ledgerWarnings: ledger?.warnings || [], states, restored,
    },
  };
  return out;
}

const titleKey = (s: unknown): string => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
/** The stored plan epic whose tasks the new plan probably renames (the rule of Task 13): at least 3 tasks, the new epic not stored, 80 percent of the task titles found among the old epic's, and the old plan file gone. */
export function findRenamedPlan(plan: { slug: string; tasks: ReadonlyArray<{ title: string }> }, tickets: ReadonlyArray<Record<string, unknown>>, oldPlanGone: (epic: string) => boolean): { epic: string; matched: number; total: number } | null {
  const total = plan.tasks.length, mine = `sp:${plan.slug}`;
  if (total < 3 || tickets.some((t) => t.key === mine)) return null;
  const byEpic = new Map<string, Set<string>>();
  for (const t of tickets) { const k = String(t.key), i = k.indexOf('/'); if (!k.startsWith('sp:') || i < 0) continue; const e = k.slice(0, i); const s = byEpic.get(e) ?? new Set<string>(); s.add(titleKey(t.summary)); byEpic.set(e, s); }
  let best: { epic: string; matched: number; total: number } | null = null;
  for (const [epic, titles] of [...byEpic].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (epic === mine || !oldPlanGone(epic)) continue;
    const matched = plan.tasks.filter((t) => titles.has(titleKey(t.title))).length;
    if (matched * 5 >= total * 4 && (!best || matched > best.matched)) best = { epic, matched, total };
  }
  return best;
}
