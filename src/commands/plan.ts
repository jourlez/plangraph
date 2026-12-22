// Plan mutation and safety: whatif schedule-load export build init doctor.
// Index writes open their own writable handle (src/db.ts openIndex, readOnly false); text writes are atomic and confined to the repo.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readCapped } from '../../lib/jsonl.ts';
import { openStore, kindFile } from '../../lib/planstore.ts';
import type { Kind } from '../../lib/planstore.ts';
import { oneLine, ident, sanitizeText } from '../../lib/sanitize.ts';
import { PlangraphError } from '../errors.ts';
import { buildIndex, openIndex, stampFingerprint, stampContent, sidecarsOf, INDEX_FILE, SIDECARS } from '../db.ts';
import { checkRepoPath } from '../../lib/gitsafe.ts';
import { NODE_FLOOR, nodeSupported } from '../floor.js';
import { claudeSnippet } from '../../lib/steer.ts';
import { hasAgentsBlock, planAgentsBlock } from './agents-block.ts';
import { resolveTenant, sourceLine, loadRegistry, repoKey, approveAlias, isAliasName, fetchDecision } from '../jira-tenant.ts';
import { siteTag } from '../../lib/tracker.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { initGraphRepo, excludeFromParent } from '../../lib/workspace.ts';
import { trustProblems } from '../../lib/fetch/trust.ts';
import { CUR, SEED, claudeSteer, tokenApprover, type Approver, dbFile, rel, verbose, usage, dataError, readJsonInput, modelFromDb, readItems, capOf, precheckTargets, writeState, refuseWrite, nextCommand, nextList, dataText } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Model, PlanRecord } from '../../lib/model.ts';
import type { JiraSettings } from '../jira-tenant.ts';
import type { MoveRequest } from '../../lib/whatif.ts';
import type { DetectedTool } from '../../lib/integrations/detect.ts';
import { diffSchedules, slotRowsOf } from '../../lib/changes.ts';
import { writeScheduleText, metaOf, printMoved } from './schedule-write.ts';
import type { ScheduleMeta } from './schedule-write.ts';
import type { IndexHandle } from '../db.ts';
import { withSprintNumber } from './sprint-word.ts';
import { hardenApplied } from './harden.ts';
import { carriedOver } from '../../lib/sprint-now.ts';
import { relPosix } from '../../lib/relpath.ts';
/** One row of a schedule file for schedule-load (checked field by field before use). */
interface SlotRow { item: string; owner: string; sprint: number }
type WhatifLib = typeof import('../../lib/whatif.ts');
/** The options of whatif (see `commands` below), as parse() gives them. */
type WhatifValues = { to?: string; sprint?: number; earlier?: boolean; 'owner-change'?: boolean; slip?: boolean; strict?: boolean; 'apply-plan'?: boolean; write?: boolean;
  relieve?: string; find?: boolean; repair?: boolean; reason?: string; by?: string };

// ---- reassignment safety ----
// --json data of a dry run: the move, the broken rules (bounded like the text), the repair suggestion; next: the --apply-plan dry run of
// the same move when one exists (allowed, or a repair was found) and the ticket in detail. Untrusted strings are one sanitized line.
const FLAGS = ['earlier', 'owner-change', 'slip', 'strict'] as const;
function whatifData(W: WhatifLib, r: ReturnType<WhatifLib['whatif']>, key: string, v: WhatifValues, limit: number) {
  const mv = r.ripple?.[0], g = r.suggestion, s = (x: unknown, n = 60) => oneLine(x ?? '', n);
  const data = {
    key: s(key, 120), ok: r.ok, ...(r.ok && r.unsized ? { capacity: 'unknown', unsized: r.unsized } : {}), to: mv ? { owner: ident(mv.to.owner, 60), sprint: mv.to.sprint } : null,
    reasons: r.reasons.slice(0, limit).map((x) => ({ code: s(x.code, 40), key: s(x.key, 120), detail: dataText(x.detail), ...(x.fix ? { fix: dataText(x.fix) } : {}), ...(x.warn ? { warn: true } : {}) })),
    more: Math.max(0, r.reasons.length - limit), ripple: (r.ripple || []).length,
    ...(r.touches ? { touches: dataText(r.touches) } : {}),
    suggestion: g ? (g.none ? { none: true } : { owner: s(g.owner), sprint: g.sprint, shifts: g.shifts, ownerChanges: g.ownerChanges, ...(g.flags ? { flags: g.flags } : {}) }) : null,
  };
  const known = !r.reasons.some((x) => x.code === 'UNKNOWN_TICKET');
  const repairable = (r.ok || (g && !g.none)) && !r.reasons.some((x) => W.HARD.has(x.code) || (x.code === 'BLOCKED' && !x.warn)) && (v.sprint === undefined || v.sprint >= 0);
  // a suggestion was searched with slip allowed: its --apply-plan runs the same search (--slip), or it would not find the same repair
  const need = (f: typeof FLAGS[number]) => v[f] || (f === 'slip' && !r.ok && g && !g.none);
  const apply = repairable ? nextCommand(['record', 'repair', [key], ...(v.to !== undefined ? ['--to', [v.to]] : []), ...(v.sprint !== undefined ? ['--sprint', String(v.sprint)] : []), ...FLAGS.filter(need).map((f) => `--${f}`), '--dry-run']) : null;
  return { data, next: nextList([apply, known ? nextCommand(['ticket', [key], '-v']) : null]) };
}
// --relieve PERSON --sprint N: a read-only search (lib/whatif.ts relieve) for the smallest valid set of single-ticket moves that brings that
// cell to <= cap; it prints the exact `plangraph try` dry-run command of each move and never writes (--to, --apply-plan, --write refused).
// Exit 0 when relief was found or none is needed, 1 when none was found or capacity is unknown (the cell holds unsized tickets). Names and keys are one sanitized line; commands are shell-safe.
function relieveCmd(ctx: Ctx, args: Args<WhatifValues>, W: WhatifLib, model: Model): number {
  const v = args.values, out = ctx.io.out, sprint = (v.sprint as number), s = (x: unknown, n = 60) => oneLine(x ?? '', n); // whatif checked --sprint before the call
  const person = W.resolvePerson(model, v.relieve as string); // whatif calls relieveCmd only when --relieve was given
  if (person === null) throw new PlangraphError('USAGE', '--relieve matches no single person in the plan (exact, case-insensitive or a unique first name)', { hint: `\`plangraph status --sprint ${sprint}\` lists its owners` });
  const r = W.relieve(model, { person, sprint }, { allowEarlier: Boolean(v.earlier), allowOwnerChange: Boolean(v['owner-change']) });
  const cmd = (m: ReturnType<WhatifLib['relieve']>['moves'][number]) => nextCommand(['try', [m.key], ...(m.to.owner !== m.from.owner ? ['--to', [m.to.owner]] : []), '--sprint', String(m.to.sprint)]);
  const limit = verbose(args) ? 100 : 15, keys = verbose(args) ? 50 : 5;
  for (const line of W.renderRelieve(r, { cmd, limit, keys, name: (x: unknown) => s(x), key: (x: unknown) => s(x, 120) })) out(line);
  const flags = (['earlier', 'owner-change'] as const).filter((f) => !v[f] && !(f === 'earlier' && sprint <= r.first)); // no earlier sprint than first_sprint
  const retry = flags.map((f) => nextCommand(['try', '--relieve', [person], '--sprint', String(sprint), ...FLAGS.filter((g) => v[g] && g !== 'strict').map((g) => `--${g}`), `--${f}`]));
  const rs = (a: ReturnType<WhatifLib['relieve']>['reasons']) => a.map((x) => ({ code: x.code, keys: x.keys.slice(0, 2000).map((k: unknown) => s(k, 120)), ...(x.code === 'NOT_ENOUGH' ? { freeable: x.freeable, needed: x.needed } : {}), ...(x.code === 'NO_ROOM' ? { room: x.room, needed: x.needed } : {}) }));
  ctx.io.data?.({
    relieve: { person: s(person), sprint }, status: r.status, load: r.load, cap: r.cap, after: r.after, ...(r.unsized ? { unsized: r.unsized, capacity: 'unknown' } : {}), slip: r.slip, ownerChanges: r.ownerChanges, order: r.order, searchComplete: r.searchComplete, budget: r.budget, nodes: r.nodes, allowed: r.allowed,
    moves: r.moves.map((m) => ({ key: s(m.key, 120), sp: m.sp, from: { owner: s(m.from.owner), sprint: m.from.sprint }, to: { owner: s(m.to.owner), sprint: m.to.sprint }, command: cmd(m) })), reasons: rs(r.reasons),
  }, { next: nextList(r.status === 'relief' ? r.moves.map(cmd) : r.status === 'no_relief' ? retry : []) });
  return r.status === 'no_relief' || (r.status === 'none_needed' && Boolean(r.unsized) && r.load <= r.cap) ? 1 : 0; // unsized tickets: capacity is unknown, which is not an OK
}

// record repair --relieve PERSON --sprint N: the moves `try --relieve` proposes for that cell, applied together (the verifier checks the result, as for one move).
// Exit 0 when relief was applied or none is needed, 1 when none was found (the reasons are printed as try --relieve prints them). --dry-run (v.write false) writes nothing.
async function relieveApply(ctx: Ctx, args: Args<WhatifValues>, W: WhatifLib, model: Model): Promise<number> {
  const v = args.values, out = ctx.io.out, sprint = v.sprint as number, s = (x: unknown, n = 60) => oneLine(x ?? '', n);
  const person = W.resolvePerson(model, v.relieve as string);
  if (person === null) throw new PlangraphError('USAGE', '--relieve matches no single person in the plan (exact, case-insensitive or a unique first name)', { hint: `\`plangraph status --sprint ${sprint}\` lists its owners` });
  const r = W.relieve(model, { person, sprint }, { allowEarlier: Boolean(v.earlier), allowOwnerChange: Boolean(v['owner-change']) });
  if (r.status === 'none_needed') { out(`nothing to relieve: ${s(person)} S${sprint} holds ${r.load} of cap ${r.cap}`); return r.unsized ? 1 : 0; }
  if (r.status === 'no_relief') { for (const line of W.renderRelieve(r, { cmd: () => null, name: (x: unknown) => s(x), key: (x: unknown) => s(x, 120) })) out(line); return 1; }
  out(`RELIEF: ${r.moves.length} move(s) bring ${s(person)} S${sprint} from ${r.load} to ${r.after} of cap ${r.cap}`);
  const first = (o: unknown) => oneLine(String(o).split(' ')[0], 40);
  for (const m of r.moves) out(`${s(m.key, 120)} ${first(m.from.owner)} S${s(m.from.sprint, 20)} > ${first(m.to.owner)} S${s(m.to.sprint, 20)}`);
  if (!v.write) { out(`(dry run: drop --dry-run to apply every move above and save the plan)`); return 0; }
  return commitMoves(ctx, W, model, r.moves, metaOf(ctx, v));
}

// --find: every slot KEY may move to with no violation anywhere (lib/whatif.ts findSlots), ranked; read-only, bounded (FIND_MAX tries).
// Exit 0 when at least one slot is valid, 1 when none (or the key is not in the plan). Names and keys are one sanitized line.
function findCmd(ctx: Ctx, args: Args<WhatifValues>, W: WhatifLib, model: Model, key: string, gate: { items: readonly PlanRecord[]; asOf: string }): number {
  const v = args.values, s = (x: unknown, n = 60) => oneLine(x ?? '', n);
  const r = W.findSlots(model, key, { allowEarlier: Boolean(v.earlier), allowOwnerChange: Boolean(v['owner-change']), strict: Boolean(v.strict), ...gate });
  const cmd = (x: ReturnType<WhatifLib['findSlots']>['slots'][number]) => nextCommand(['try', [key], ...(x.sameOwner ? [] : ['--to', [x.owner]]), '--sprint', String(x.sprint)]);
  for (const line of W.renderFind(r, { cmd, top: verbose(args) ? 20 : 5, name: (x: unknown) => s(x), key: (x: unknown) => s(x, 120) })) ctx.io.out(line);
  ctx.io.data?.({
    key: s(key, 120), status: r.status, from: r.from ? { owner: s(r.from.owner), sprint: r.from.sprint } : null, tried: r.tried, valid: r.valid, allowed: r.allowed, searchComplete: r.searchComplete,
    slots: r.slots.slice(0, 200).map((x) => ({ owner: s(x.owner), sprint: x.sprint, slip: x.slip, sameOwner: x.sameOwner, load: x.load, cap: x.cap, ...(x.unsized ? { unsized: x.unsized } : {}), ...(x.warn ? { warn: true } : {}), command: cmd(x) })),
    reasons: Object.fromEntries(Object.entries(r.reasons).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([c, n]) => [s(c, 40), n])),
  }, { next: nextList(r.slots.slice(0, 3).map(cmd)) });
  return r.status === 'found' ? 0 : 1;
}

async function whatif(ctx: Ctx, args: Args<WhatifValues>): Promise<number> {
  if ((args.values as { sprint?: unknown }).sprint === 'current') args = { ...args, values: withSprintNumber(ctx, args.values) as WhatifValues };
  const v = args.values, key = args.positionals[0];
  if (v.relieve !== undefined) {
    if (key !== undefined) throw usage(v.repair ? '--relieve takes no KEY: record repair --relieve NAME --sprint N' : 'try takes a KEY or --relieve NAME, not both');
    if (v.to !== undefined || (!v.repair && (v['apply-plan'] || v.write))) throw usage('--relieve is a dry run: --to, --apply-plan and --write are not supported (it prints the try command of each move)');
    if (v.sprint === undefined) throw usage('--relieve needs --sprint N');
  } else if (key === undefined) throw usage('try needs a KEY, or --relieve NAME --sprint N');
  if (v.find && (v.relieve !== undefined || v.to !== undefined || v.sprint !== undefined || v['apply-plan'] || v.write)) throw usage('--find is a dry run over every slot of KEY: --to, --sprint, --relieve, --apply-plan and --write are not supported (it prints the try command of each slot)');
  const W = await import('../../lib/whatif.ts'), model = modelFromDb(ctx), out = ctx.io.out;
  const mv = { key, to: v.to, sprint: v.sprint };
  // the schema refuses both at build time; an index built by an older version may still hold them, and whatif must not crash on bad data
  const badSprint = [...model.sched.values()].some((p) => p.sprint != null && !Number.isSafeInteger(p.sprint));
  if (badSprint || [...model.tickets.values()].some((t) => t.sp != null && !(Number.isFinite(t.sp) && t.sp >= 0))) {
    throw dataError('the index holds a sprint that is not a whole number or a negative sp', 'fix schedule.jsonl / tickets.jsonl, then `plangraph maintain build` (it names the line)');
  }
  const { items } = await readItems(ctx), asOf = ctx.now().toISOString().slice(0, 10);
  if (v.relieve !== undefined) return v.repair ? relieveApply(ctx, args, W, model) : relieveCmd(ctx, args, W, model);
  if (v.find) return findCmd(ctx, args, W, model, (key as string), { items, asOf }); // a KEY is required without --relieve (checked above)
  const o = { strict: Boolean(v.strict), allowEarlier: Boolean(v.earlier), allowOwnerChange: Boolean(v['owner-change']), allowSlip: Boolean(v.slip), items, asOf };
  if (!v['apply-plan']) {
    const r = W.whatif(model, mv as MoveRequest, o), limit = verbose(args) ? 50 : 8; // key is defined past the --relieve return (checked above); whatif reads to and sprint with != null and ??, so undefined reads as absent
    if (!r.reasons.some((x) => x.code === 'UNKNOWN_TICKET')) {
      const t = W.touchesLine((await import('../../lib/graph/views.ts')).graphReader(ctx.db(), items), mv.key as string); if (t) r.touches = t; // key is defined past the --relieve return
    }
    out(sanitizeText(W.renderWhatif(r, { limit }).replace(/\s+/g, ' ').trim(), { max: 4000 })); // one line: keys and owners from data cannot start a new line; owners that are free text come fenced from renderWhatif, and the output guard neutralizes any other tag
    const { data, next } = whatifData(W, r, mv.key as string, v, limit); ctx.io.data?.(data, { next }); // key is defined past the --relieve return (checked above)
    return r.ok && !r.unsized ? 0 : 1; // unsized tickets in the cell: capacity is unknown, which is not an OK (the exit try --relieve gives)
  }
  const r = W.proposeMove(model, mv as MoveRequest, o); // as for whatif above: key is defined here, to and sprint are read with != null and ??
  const why = (r.reasons || []).map((x) => dataText(x && x.code ? `${x.code} ${x.key || ''} ${x.detail || ''}`.trim() : String(x), 400));
  if (!r.ok) { out(`NO PLAN: ${why.join(' | ') || 'no repair found'}`); return 1; }
  out(`PLAN: ${r.moves.length} move(s), ${r.shifted} others shifted, ${r.ownerChanges} owner changes${r.searchComplete === false ? ' (search budget hit: not proven minimal)' : ''}`);
  const first = (o: unknown) => oneLine(String(o).split(' ')[0], 40);
  for (const m of r.moves) out(`${oneLine(m.key, 120)} ${first(m.from.owner)} S${oneLine(m.from.sprint, 20)} > ${first(m.to.owner)} S${oneLine(m.to.sprint, 20)}`);
  if (!v.write) { out(v.repair ? '(dry run: drop --dry-run to apply and save the plan)' : '(dry run: add --write to apply and save the plan)'); return 0; }
  return commitMoves(ctx, W, model, r.moves, metaOf(ctx, v));
}

/** Applies moves to the plan: verifier first (a move may not add a violation), then the index rows and the schedule text in one go, then the index is stamped as current. */
async function commitMoves(ctx: Ctx, W: WhatifLib, model: Model, moves: ReadonlyArray<{ key: string; from: { owner: string; sprint: number }; to: { owner: string; sprint: number } }>, meta: ScheduleMeta): Promise<number> {
  const V = await import('../../lib/verify.ts'), next = W.applyMoves(model.sched, moves);
  const before = new Set(V.verifyPlan(model).map((x) => x.code + x.key)), fresh = V.verifyPlan(model, next).filter((x) => !before.has(x.code + x.key));
  if (fresh.length) throw new PlangraphError('REFUSED', `refusing to write: the verifier found ${fresh.length} new violation(s)`);
  {
    using db = openIndex(dbFile(ctx), { readOnly: false });
    db.exec('BEGIN');
    try {
      const up = db.prepare(`UPDATE schedule SET owner=?, sprint=? WHERE ${CUR} AND key=?`);
      for (const m of moves) up.run(m.to.owner, m.to.sprint, m.key);
      writeScheduleText(ctx, indexRows(db, 'schedule', 'version,key'), meta); // the text and the index change together, or neither does
      stampContent(db); // a legitimate index write: the content digest follows it
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  stampFingerprint(dbFile(ctx), ctx.dir); // the text is now what the index holds: the next command is not stale
  ctx.io.out('written to the plan and saved as text');
  const d = diffSchedules(slotRowsOf(model, model.sched), slotRowsOf(model, next));
  printMoved(ctx, d);
  ctx.io.data?.({ written: true, moves: moves.map((m) => ({ key: oneLine(m.key, 120), from: m.from, to: m.to })), moved_sprint: d.moved.filter((x) => x.from.sprint !== x.to.sprint).length, moved_owner: d.moved.filter((x) => x.from.owner !== x.to.owner).length, moved_later: d.moved.filter((x) => x.to.sprint > x.from.sprint).length, end_before: d.endBefore, end_after: d.endAfter }, { next: [] });
  return 0;
}

// ---- keep the current plan under an archive name, load a new one: verified first, written as text, diff printed ----
// Refused (exit 4, nothing written, the archive name stays free): a schedule that moves a frozen ticket, breaks any rule of lib/verify.ts except CAPACITY and MINLOAD
// (HANDOFF, UNPLACED, UNKNOWN_TICKET, BEFORE_FIRST, SPRINT_CLOSED, CYCLE, CONFIG), or whose meta says `partial: true`. CAPACITY is a warning on stderr (owner decision: over-capacity is low priority).
async function scheduleLoad(ctx: Ctx, args: Args<{ meta?: string; reason?: string; by?: string }>): Promise<number> {
  const [file, archive] = args.positionals;
  if (args.positionals.length !== 2) throw usage('usage: plangraph maintain schedule FILE PREV [--meta FILE] [--reason TEXT]');
  if (!archive || archive === 'current' || archive.length > 200) throw usage('archive name must be non-empty, at most 200 characters and not "current"');
  const meta0 = metaOf(ctx, args.values);
  const parsed = readJsonInput(file as string, 'schedule file', undefined, { expect: 'expected a JSON array of {item, owner, sprint} (a schedules/*.jsonl file is the stored form, not an input)' });
  const obj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { schedule?: unknown }).schedule) ? parsed as { schedule: unknown[]; meta?: unknown } : null; // the solver's --format object
  const rows = obj ? obj.schedule : parsed;
  if (!Array.isArray(rows) || !rows.every((r: { item?: unknown; owner?: unknown; sprint?: unknown } | null) => r && typeof r === 'object' && typeof r.item === 'string' && typeof r.owner === 'string' && Number.isSafeInteger(r.sprint))) {
    throw dataError('schedule file must be a JSON array of {item, owner, sprint} (strings and a whole sprint number)');
  }
  const metaFile = args.values.meta ?? (obj ? undefined : fs.existsSync(`${file}.meta.json`) ? `${file}.meta.json` : undefined); // the solver writes <out>.meta.json beside --out
  const meta = metaFile !== undefined ? readJsonInput(metaFile, 'meta file') : obj?.meta;
  if (meta !== undefined && (meta === null || typeof meta !== 'object' || Array.isArray(meta))) throw dataError('meta file must be a JSON object');
  if ((meta as { partial?: unknown } | undefined)?.partial === true) throw new PlangraphError('REFUSED', 'refusing to load: the solver meta says partial: true (the run was cut short; the file is a mid-run snapshot)', { hint: 're-run plangraph-solve-run until it finishes, or load the final schedule' });
  // frozen history (lib/frozen.ts): a frozen ticket of the current plan keeps its slot; a schedule that moves or drops one is refused
  // before the index is opened for writing (no override flag: unfreeze the ticket in the data first)
  const F = await import('../../lib/frozen.ts'), at = new Map((rows as SlotRow[]).map((r) => [r.item, r])); // every row was checked above
  const model = modelFromDb(ctx);
  const moved = [...F.frozenSlots(model)].filter(([k, f]) => { const r = at.get(k); return !r || r.owner !== f.owner || r.sprint !== f.sprint; }).map(([k]) => k).sort();
  if (moved.length) throw new PlangraphError('REFUSED', `refusing to load: the schedule moves ${moved.length} frozen ticket${moved.length === 1 ? '' : 's'} (${moved.slice(0, 10).map((k) => oneLine(k, 60)).join(' ')}${moved.length > 10 ? ` +${moved.length - 10} more` : ''}); a frozen ticket keeps its slot`, { hint: '`plangraph check --independent FILE` lists each one (FROZEN_MOVED)' });
  // the verifier of `plangraph check --independent` runs on the candidate before anything is opened for writing
  const V = await import('../../lib/verify.ts'), { items } = await readItems(ctx);
  const cand = new Map((rows as SlotRow[]).map((r) => [r.item, { owner: r.owner, sprint: r.sprint }])) as Model['sched'];
  const found = V.verifyPlan(model, cand, { items }), broken = found.filter((x) => !x.warn && x.code !== 'CAPACITY' && x.code !== 'MINLOAD');
  const diff = diffSchedules(slotRowsOf(model, model.sched), slotRowsOf(model, cand));
  {
    using db = openIndex(dbFile(ctx), { readOnly: false });
    if ((db.get('SELECT COUNT(*) c FROM schedule WHERE version=?', archive) as { c: number }).c) throw usage(`archive name already used: ${oneLine(archive, 80)}`); // COUNT(*) returns one row
    const people = new Set((db.all("SELECT DISTINCT owner o FROM ticket WHERE owner<>''") as Array<{ o: unknown }>).map((r) => r.o)); // the columns this SELECT names
    const bad = [...new Set((rows as SlotRow[]).map((r) => r.owner))].filter((o) => people.size && !people.has(o)); // checked above
    if (bad.length) throw dataError(`schedule has owners that are not people in the plan: ${bad.slice(0, 10).map((o) => oneLine(o, 60)).join(', ')}${bad.length > 10 ? ` (+${bad.length - 10} more)` : ''}`);
    if (broken.length) { // after the archive-name and owner checks, so that their messages and exit codes (2) stay as they were
      const codes = new Map<string, number>(); for (const x of broken) codes.set(x.code, (codes.get(x.code) ?? 0) + 1);
      const f = broken[0] as (typeof broken)[number];
      throw new PlangraphError('REFUSED', `refusing to load: the schedule breaks ${broken.length} rule${broken.length === 1 ? '' : 's'} (${[...codes].slice(0, 5).map(([c, n]) => `${c} ${n}`).join(', ')}); first: ${f.code} ${oneLine(f.key, 120)} ${dataText(f.detail, 300)}`, { hint: '`plangraph check --independent FILE` lists each one' });
    }
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE schedule SET version=? WHERE ${CUR}`).run(archive);
      const ins = db.prepare("INSERT INTO schedule(version,key,owner,sprint) VALUES('current',?,?,?)");
      for (const r of rows as SlotRow[]) ins.run(r.item, r.owner, r.sprint); // checked above
      writeScheduleText(ctx, indexRows(db, 'schedule', 'version,key'), { ...meta0, archive }); // the text and the index change together, or neither does
      stampContent(db); // a legitimate index write: the content digest follows it
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); if (e instanceof PlangraphError) throw e; throw dataError(`schedule file could not be loaded: ${oneLine(String((e as Error).message).split('\n')[0], 160)}`); } // node:sqlite throws an Error
  }
  stampFingerprint(dbFile(ctx), ctx.dir); // the index now matches the text it just wrote
  const caps = found.filter((x) => x.code === 'CAPACITY');
  for (const x of caps.slice(0, 10)) ctx.io.err(`warning: CAPACITY ${oneLine(x.key, 80)} ${oneLine(x.detail, 40)}`);
  if (caps.length > 10) ctx.io.err(`warning: ... ${caps.length - 10} more person-sprints over cap`);
  ctx.io.out(`loaded as current; previous plan kept as ${oneLine(archive, 200)}; saved as text`);
  printMoved(ctx, diff);
  const carried = carriedOver(model); // the plan before the load: open tickets that sat in closed sprints (the candidate has none, verify refused it otherwise)
  if (carried.keys.length) ctx.io.out(`carried over: ${carried.keys.length} open ticket${carried.keys.length === 1 ? '' : 's'} (${carried.sp} SP) left closed sprints`);
  ctx.io.data?.({ loaded: true, carried_over: carried.keys.length, archive: oneLine(archive, 200), moved_sprint: diff.moved.filter((x) => x.from.sprint !== x.to.sprint).length, moved_owner: diff.moved.filter((x) => x.from.owner !== x.to.owner).length, moved_later: diff.moved.filter((x) => x.to.sprint > x.from.sprint).length, end_before: diff.endBefore, end_after: diff.endAfter, added: diff.added.length, removed: diff.removed.length, capacity_warnings: caps.length }, { next: [] });
  return 0;
}

/** The rows of one index table as the text stores them: NULL columns stay absent, `extra` holds the unknown fields and the exact values a column could not keep (src/db.ts rowOf). */
function indexRows(d: IndexHandle, table: string, order: string): Array<Record<string, unknown>> {
  return (d.all(`SELECT * FROM ${table} ORDER BY ${order}`) as Array<Record<string, unknown>>).map((row) => {
    const { extra, ...known } = row; const r: Record<string, unknown> = Object.create(null); // null-prototype: a stored "__proto__" key stays a plain key
    for (const [k, v] of Object.entries(known)) if (v !== null) r[k] = v;
    if (extra != null) { const o = JSON.parse(extra as string); for (const k of Object.keys(o)) Object.defineProperty(r, k, { value: o[k], enumerable: true, writable: true, configurable: true }); }
    return r;
  });
}

// ---- text <-> index ----
const EXPORT: Array<[Kind, string]> = [['ticket', 'key'], ['schedule', 'version,key'], ['edge', 'consumer,producer'], ['evidence', 'key,source,rowid'], ['finding', 'key,kind,text'], ['meta', 'k']];
async function exportText(ctx: Ctx, args: Args<{ 'dry-run'?: boolean }>): Promise<number> {
  const dry = Boolean(args.values['dry-run']), file = dbFile(ctx), store = openStore(ctx);
  store.precheck(EXPORT.map(([t]) => t)); // EXPORT names plan kinds, which are also TABLES' own table names
  const exported: Array<[Kind, Array<Record<string, unknown>>]> = [];
  {
    using d = openIndex(file, { readOnly: true, dir: ctx.dir });
    // A stale index means the text was edited after the build: exporting would silently overwrite those edits with the older index.
    // (schedule-load and whatif --write change only the index, so the fingerprint still matches and export goes ahead.)
    if (d.stale) throw new PlangraphError('STALE', 'the index is stale: the text files changed since it was built, and export would overwrite them', { hint: 'run `plangraph maintain build` first (it reads the text), then export' });
    for (const [t, order] of EXPORT) {
      const rows = indexRows(d, t, order);
      exported.push([t, rows]);
    }
  }
  // One line per kind: how many rows the index holds and how many differ from the stored text (a row that changed counts once; added and removed rows count too).
  const canon = (r: Record<string, unknown>): string => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));
  const lines = exported.map(([t, rows]) => {
    const was = new Map<string, number>(); for (const r of store.readKind(t, { defaults: false })) { const c = canon(r as Record<string, unknown>); was.set(c, (was.get(c) ?? 0) + 1); }
    let added = 0; for (const r of rows) { const c = canon(r), n = was.get(c) ?? 0; if (n) was.set(c, n - 1); else added++; }
    const removed = [...was.values()].reduce((a, b) => a + b, 0);
    return `${dry ? 'would rewrite' : 'rewrote'} ${t}: ${rows.length} rows (${Math.max(added, removed)} changed)`;
  });
  if (!dry) { for (const [t, rows] of exported) store.writeKind(t, rows); stampFingerprint(file, ctx.dir); } // the index is current with the text it just wrote: the next query is not stale
  for (const l of lines) ctx.io.out(l);
  ctx.io.out(dry ? '(dry run: nothing written; drop --dry-run to write the text)' : 'exported canonical text (learnings.jsonl and refs.jsonl are edited or generated separately)');
  return 0;
}

async function build(ctx: Ctx): Promise<number> {
  ctx.config(); // config.json is not an index source, but a bad one is refused here exactly as by every reader (exit 2)
  const noCache = !fs.existsSync(path.join(ctx.dir, 'cache')); // checked before the build: a fresh clone has the committed graph only
  ctx.release?.(); // Windows: no rename over an index this run still holds open
  const r = buildIndex(ctx);
  // `evidence rows` counts the evidence table, which is what `ticket` lists (reviewer verdicts). The refs of `flow done --evidence` live in flow events, not in the index (events are not an index source), so they are added in brackets, read as the flow commands do.
  const flowEvidence = (await import('../../lib/store2/batches.ts')).readEvents(ctx.dir).reduce((n, e) => n + (Array.isArray(e.evidence) ? e.evidence.length : 0), 0); // the event rows loadFlow reads (lib/extras.ts), without loading the model: a build stays a build
  ctx.io.out(`built ${rel(ctx, r.file)}: ${r.counts.ticket} tickets, ${r.counts.edge} links, ${r.counts.evidence} evidence rows${flowEvidence ? ` (${flowEvidence} from flow events)` : ''}, ${r.counts.finding} findings, ${r.counts.learning} learnings`);
  if (noCache) ctx.io.out('cache missing: committed graph only; run plangraph setup takeover');
  const damaged = (await import('../../lib/store2/check.ts')).buildProblemCache(ctx.dir); // files the readers skipped (the same count `setup doctor` and the card report), and the scan that `status` and `check` reuse: the build still succeeded, but its answers leave them out
  if (damaged) ctx.io.err(`warning: ${damaged} node file${damaged === 1 ? ' is' : 's are'} damaged; run plangraph check`);
  const { integrityOf, renderViolation } = await import('../../lib/graph/integrity.ts'); // the build above already refused a bad graph file (exit 2); a violation here is reported, never fatal
  for (const v of integrityOf(ctx.dir, ctx.config(), (await readItems(ctx)).items).violations) ctx.io.err(renderViolation(v));
  return 0;
}

// ---- set-up ----
const CONFIG = {
  _doc: 'Constraints for plangraph-solve and plangraph check. Capacity is points per person per sprint.',
  first_sprint: 1, end_sprint: 12, caps: { default: 40 }, min_per_sprint: {}, minimize_load_of: '', default_ref: 'HEAD', rules_version: 1, closed_statuses: ['Done'],
  frozen_statuses: ['Done'], ignore_link_kinds: [], time_limit_seconds: 300, workers: 8,
  stage_order: ['end_sprint', 'shortfall', 'load_of', 'peak_load', 'owner_changes'],
  ref_heading: '^#{2,3} Task {id}:', jira: { base_url: '', jql: '' },
};
// The plan dir's .gitignore lines: the derived cache, the index with the sidecar files SQLite may leave beside it (a committed journal is replayed
// into the index by SQLite; src/db.ts SIDECARS), and the transaction staging directory. A line counts as present when a line of the file equals it
// after trimming. The entity layout needs no git attribute, so none is written.
const IGNORE_LINES = Object.freeze(['cache/', 'plangraph.sqlite*', '.txn/']);
const missingIgnoreLines = (text: string) => { const have = new Set(text.split(/\r?\n/).map((l) => l.trim())); return IGNORE_LINES.filter((l) => !have.has(l)); };
// The live docs directory (docs.out, default docs/plangraph) is derived output: while docs.commit is not true it stays out of git. The line goes
// into the repository root .gitignore (the plan dir's own file cannot reach a sibling directory); an existing file keeps every user line.
function docsIgnoreLine(cfgFile: string): string | null {
  let c: { docs?: { out?: unknown; commit?: unknown } } = {};
  try { c = JSON.parse(readCapped(cfgFile, 1024 * 1024)) as typeof c; } catch { c = {}; }
  const d = c && typeof c === 'object' && c.docs && typeof c.docs === 'object' ? c.docs : {};
  if (d.commit === true) return null;
  const out = (typeof d.out === 'string' ? d.out : '').replace(/\/+$/, '');
  const p = out === '' ? 'docs/plangraph' : out;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || p === '.' || /[\0\r\n]/.test(p)) return null; // docs-build refuses it too
  return `/${p}/`;
}
/** Adds the docs line to the repository root .gitignore; returns the line when it wrote it (setup init prints it), else null. */
function ignoreDocsOut(ctx: Ctx, cfgFile: string): string | null {
  const line = docsIgnoreLine(cfgFile);
  if (!line) return null;
  const gi = path.join(ctx.root, '.gitignore'), old = fs.existsSync(gi) ? readCapped(gi, 1024 * 1024) : null;
  const bare = line.slice(1, -1), have = new Set((old ?? '').split(/\r?\n/).map((l) => l.trim()));
  if ([line, `${bare}/`, `/${bare}`, bare].some((l) => have.has(l))) return null;
  const eol = old !== null && old.includes('\r\n') ? '\r\n' : '\n';
  writeState(ctx, gi, `${old ?? ''}${old === null || old === '' || old.endsWith('\n') ? '' : eol}${line}${eol}`);
  return line;
}
/** `local`: the automatic local graph (src/commands/bootstrap.ts) writes the graph directory only: no line in the repository root .gitignore, no steer text. */
export async function init(ctx: Ctx, args: Args<{ agents?: boolean; workspace?: boolean; consent?: string }>, { local = false }: { local?: boolean } = {}): Promise<number> {
  const agents = Boolean(args.values.agents), workspace = Boolean(args.values.workspace), [named] = args.positionals;
  if (named !== undefined && !agents) throw usage('setup init: FILE is only valid with --agents');
  if (args.values.consent !== undefined && !workspace) throw usage('setup init: --consent belongs to --workspace');
  if (workspace) { // a workspace graph is its own git repository under <root>/.plangraph: every refusal and the consent gate (git init) come before the first write
    if (ctx.dir !== path.join(ctx.root, '.plangraph')) throw usage('setup init --workspace needs the default graph directory <workspace root>/.plangraph (no --dir, PLANGRAPH_DIR or .plangraphrc dir)');
  }
  const block = agents ? planAgentsBlock(ctx.root, named) : null; // every refusal comes before the first write
  const S = await import('../../lib/store.ts'), dir = ctx.dir, cfg = path.join(dir, 'config.json'), fmt = path.join(dir, S.FORMAT_FILE);
  precheckTargets(ctx, [fmt]); // a symlinked format.json (even a dangling one) is REFUSED (exit 4) before anything is written
  if (fs.existsSync(dir)) S.checkFormat(dir); // a newer directory is refused before anything is written
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') throw new PlangraphError('ENV', `cannot create ${rel(ctx, dir)} (${code}): the sandbox or the folder permissions block writes here`, { hint: 'allow writes to this folder (Claude Code: add it to the sandbox write list or run outside the sandbox), or use the init_workspace tool of the plangraph MCP server from the git root', cause: e });
    throw e;
  }
  const missing = (f: string) => !fs.existsSync(f), gi = path.join(dir, '.gitignore'), changes: string[] = [];
  const store = openStore(ctx), existing = !missing(cfg) || store.exists('ticket'); // a plangraph that was set up before: init must not read as a first set-up
  const rootIgnore = !local && !workspace; // the root .gitignore is a tracked file of the parent repository: a workspace init never touches it
  precheckTargets(ctx, rootIgnore ? [gi, path.join(ctx.root, '.gitignore')] : [gi]);
  if (missing(cfg)) writeState(ctx, cfg, `${JSON.stringify(CONFIG, null, 2)}\n`);
  const docsLine = rootIgnore ? ignoreDocsOut(ctx, cfg) : null; // printed below: everything init does not print, it did not do
  if (!store.exists('learning') && fs.existsSync(SEED)) store.writeText('learning', readCapped(SEED, 1024 * 1024));
  // Only ADD the lines init needs (cache, index and its SQLite sidecars, staging): every user line in an existing .gitignore stays, in order, byte for
  // byte; the missing lines are appended in IGNORE_LINES order with the file's own line ending; nothing is written when all are there.
  const old = missing(gi) ? null : readCapped(gi, 1024 * 1024);
  if (old === null) { writeState(ctx, gi, `${IGNORE_LINES.join('\n')}\n`); changes.push(`created .gitignore with ${IGNORE_LINES.join(', ')}`); }
  else {
    const add = missingIgnoreLines(old);
    if (add.length) {
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      writeState(ctx, gi, `${old}${old === '' || old.endsWith('\n') ? '' : eol}${add.map((l) => l + eol).join('')}`); changes.push(`added ${add.join(', ')} to .gitignore`);
    }
  }
  if (!store.exists('meta')) { store.writeKind('meta', []); changes.push(`created ${kindFile('meta')}`); } // the one plan file that stays a single file
  if (missing(fmt)) { try { S.writeFormat(dir, { format_version: S.FORMAT_VERSION, min_reader: S.FORMAT_VERSION, storage: 'entity' }); changes.push('created format.json'); } catch (e) { refuseWrite(e); } }
  if (existing) ctx.io.out(`already initialised: ${rel(ctx, dir)} (${changes.length ? changes.join('; ') : 'no changes'})`);
  else ctx.io.out(`initialised ${rel(ctx, dir)}: edit config.json, then fill the plan with \`plangraph setup takeover\` (an existing project) or \`plangraph ingest plan PLAN\` (a plan document), then \`plangraph maintain build\``);
  if (workspace) {
    let made: 'created' | 'present';
    try { made = initGraphRepo(ctx.dir, ctx.env); } catch (e) { throw usage(`setup init --workspace: ${oneLine(String((e as Error).message), 200)}`); }
    ctx.io.out(made === 'created' ? `created the graph repository (git init in ${rel(ctx, dir)}): every change to the graph is committed there automatically, never pushed` : `the graph repository is already there (${rel(ctx, dir)}/.git)`);
    const ex = excludeFromParent(ctx.root);
    ctx.io.out(ex === 'added' ? 'added /.plangraph/ to .git/info/exclude (local, not a tracked file)' : ex === 'present' ? '/.plangraph/ is already in .git/info/exclude' : ex === 'no-repo' ? 'the workspace root is not a git repository: nothing to exclude' : 'could not add /.plangraph/ to .git/info/exclude (.git is a file or a link, or its info folder is unsafe); nothing was written there');
  }
  if (docsLine) ctx.io.out(`added ${oneLine(docsLine, 200)} to .gitignore`); // the repository root one; docs.out is config text: one sanitized line
  if (block) {
    if (block.action !== 'unchanged') writeState(ctx, block.file, block.text);
    ctx.io.out(block.action === 'created' ? `wrote the plangraph block to ${block.label} (new file)` : block.action === 'appended' ? `wrote the plangraph block to ${block.label} (added at the end; the other lines are unchanged)` : block.action === 'updated' ? `updated the plangraph block in ${block.label}` : `${block.label} already has the current plangraph block (no changes)`);
    return 0;
  }
  if (local) return 0;
  // Print-only: plangraph never writes a repo's CLAUDE.md. Shown until a CLAUDE.md carries the steer.
  if (!claudeSteer(ctx).steered) {
    ctx.io.outBlock(["suggested lines for this repo's CLAUDE.md (printed only, nothing written):", ...claudeSnippet(rel(ctx, dir))]);
    if (!hasAgentsBlock(ctx.root)) ctx.io.out('to write the steer into AGENTS.md, run `plangraph setup init --agents`');
  }
  return 0;
}

// ---- doctor: data format, node, solver runtime; warnings never change the exit code ----
// `doctor --fix --alias NAME`: the user approves the alias for THIS repository, in one of two ways (src/commands/shared.ts consentGate):
// - `--consent TOKEN`: the person approved the Claude Code dialog and the plangraph consent hook appended a single-use token bound to
//   `alias NAME` and this folder (lib/consent/token.ts); no prompt. A token that is not valid refuses with exit 2, nothing written.
// - no token: outside Claude Code only (inside it, consentGate refuses even on a terminal), a terminal on stdin (an agent that follows a
//   printed hint has none) and a typed host; nothing is written before the confirmation. Without a terminal it refuses (exit 2).
// Returns false when the user did not confirm.
// The work itself takes an Approver (src/commands/shared.ts): the CLI passes the token or a terminal (tokenApprover), the MCP tool approve_alias
// (src/mcp-consent.ts) the person's answer to Claude Code's prompt (promptApprover); both run this function.
export async function approveAliasHere(ctx: Ctx, name: string, approve: Approver): Promise<boolean> {
  if (!isAliasName(name)) throw usage(`--alias needs an alias name (ALIAS_RE ^[a-z][a-z0-9_-]{0,31}$)`);
  // Every check that does not need the person's consent comes BEFORE the gate: the gate spends the consent token, and a token spent by a command that then refuses
  // for an alias it does not know or a folder that is no repository would leave the person with a dialog to answer again for nothing.
  const reg = loadRegistry(ctx.env), entry = Object.hasOwn(reg.aliases, name) ? reg.aliases[name] : undefined;
  if (!entry) throw usage(`alias ${name} is not defined in ${reg.file}; add it under "aliases" first (docs/JIRA.md, Keep the tenant out of the repository, portably)`);
  const key = repoKey(ctx.root);
  if (!key) throw usage(`alias ${name} can be approved only inside a git repository; this directory is not one`);
  const viaDialog = approve('doctor --fix --alias', consentAction('approve-alias', name), { elsewhere: 'The user approves an alias in an interactive terminal (docs/JIRA.md, Approving an alias)', route: { tool: 'approve_alias', input: { alias: name, folder: ctx.root }, terminal: `plangraph setup doctor --fix --alias ${name}` } });
  let host = ''; try { host = entry.base_url ? new URL(entry.base_url).host.toLowerCase() : String(entry.cloud_id || '').toLowerCase(); } catch { host = ''; }
  const expect = host || name;
  // already approved for this repository: the token above is spent, nothing is rewritten and no question is asked again (an approval is idempotent, as `setup trust` is)
  if (entry.repos?.includes(key)) { ctx.io.out(`alias ${name} is already approved for the repository ${oneLine(ctx.root, 200)}; nothing changed`); return true; }
  ctx.io.out(`approve alias ${name} for the repository ${oneLine(ctx.root, 200)}`);
  ctx.io.out(`alias ${name} points at ${host ? oneLine(host, 200) : '(no host: the credentials only)'}; approving lets this repository's ingest jira pull use the credentials you bound to it`);
  if (!viaDialog) {
    ctx.io.out(`type ${oneLine(expect, 200)} to approve, anything else to cancel:`);
    let typed = '';
    try { typed = String(ctx.stdin.readTty ? ctx.stdin.readTty(256) : ctx.stdin.readLine ? ctx.stdin.readLine(256) : ctx.stdin.read(256)).trim().toLowerCase(); } // the real stdin reads /dev/tty, never fd 0
    catch { throw usage('doctor --fix --alias could not open the terminal (/dev/tty) to read your answer; nothing was written'); }
    if (typed !== expect.toLowerCase()) { ctx.io.out(`alias ${name} not approved; nothing was written`); return false; }
  }
  try { approveAlias(ctx.env, name, key); } catch (e) { throw usage(oneLine(String((e as Error).message).split('\n')[0], 300)); } // a JiraError: its message names the file or the alias
  ctx.io.out(`alias ${name} approved for this repository`);
  return true;
}
async function doctor(ctx: Ctx, args: Args<{ fix?: boolean; alias?: string; consent?: string }>): Promise<number> {
  const S = await import('../../lib/store.ts'), out = ctx.io.out; let bad = 0;
  if (args.values.consent !== undefined && args.values.alias === undefined) throw usage('--consent goes with --fix --alias: plangraph setup doctor --fix --alias NAME');
  if (args.values.alias !== undefined) {
    if (!args.values.fix) throw usage('--alias goes with --fix: plangraph setup doctor --fix --alias NAME');
    if (!(await approveAliasHere(ctx, args.values.alias, tokenApprover(ctx, args.values.consent)))) return 1;
  }
  const f = S.readFormat(ctx.dir);
  ctx.config(); // a bad config.json is refused (exit 2) exactly as by every reader, after the data-format check
  out(fs.existsSync(ctx.dir) ? `data format v${f.format_version}; tool supports v${S.FORMAT_VERSION}` : 'no graph directory yet (run plangraph setup init)');
  try { S.checkFormat(ctx.dir); } catch (e) {
    if (!(e instanceof S.FormatError)) throw e;
    out(e.message); bad++; // the refusal every other command prints, and the exit code of a problem
  }
  const idx = trackedIndex(ctx);
  if (idx) { out(`tracked index: ${idx} is committed; untrack it with \`git rm --cached ${idx}\``); bad++; }
  doctorSidecars(ctx);
  const nodeOk = nodeSupported(process.versions.node);
  out(`node ${process.version}: ${nodeOk ? 'ok' : `too old (needs >= ${NODE_FLOOR})`}`); if (!nodeOk) bad++;
  const uv = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 10000 });
  out(`solver runtime: ${uv.status === 0 ? 'uv found (plangraph-solve-run will use it)' : 'uv not found (plangraph-solve-run falls back to a python3.10-3.14 venv)'}`);
  doctorJira(ctx);
  await doctorCodeIntel(ctx);
  for (const p of trustProblems(ctx.env || {})) out(`warning: trust source ignored: ${oneLine(p, 400)}`); // the personal trust file and the organisation allowlist (info only: paths and entry numbers, never content)
  await doctorGraph(ctx);
  await doctorWarnings(ctx);
  return bad ? 1 : 0;
}
// Graph files, info only (never changes the exit code): a duplicate id left by a merge is explained instead of refused; violations are counted and
// listed by `plangraph check`; nothing is printed for a directory without graph files.
async function doctorGraph(ctx: Ctx): Promise<void> {
  const out = ctx.io.out, { integrityOf } = await import('../../lib/graph/integrity.ts');
  let r: ReturnType<typeof integrityOf>;
  try { r = integrityOf(ctx.dir, ctx.config(), (await readItems(ctx)).items); } catch (e) {
    const dup = e instanceof Error && e.name === 'IngestError' ? String(e.message).split('\n').filter((l) => l.startsWith('DUPLICATE_NODE ')) : [];
    if (!dup.length) throw e;
    for (const l of dup) out(oneLine(l.slice('DUPLICATE_NODE '.length), 300));
    return;
  }
  if (r.violations.length) out(`graph integrity: ${r.violations.length} violation${r.violations.length === 1 ? '' : 's'}; run \`plangraph check\` to list them`);
  if (r.files.ext) out(`ext ignored ${r.files.ext}`);
  const cfg = ctx.config();
  listMore(out, r.files.capacity.filter((c) => c.sp > capOf(cfg, c.person)).map((c) => `warning: capacity.jsonl: ${oneLine(c.person, 60)} sprint ${c.sprint} has ${c.sp} sp, above the configured cap of ${capOf(cfg, c.person)}: a row only lowers a cap, so it changes nothing`), 5, (l) => l);
}
// Code intelligence, info only (never changes the exit code; no process, no network): for the languages the ingested repositories hold, says whether the language
// server binary the Claude Code plugin needs is on PATH, and which plugin to install when it is not (lib/code-intel.ts). Nothing is printed without ingested repositories.
async function doctorCodeIntel(ctx: Ctx): Promise<void> {
  const out = ctx.io.out;
  let langs: Record<string, number>[] = [];
  try {
    const { tableOf } = await import('../../lib/history/query-core.ts'), db = ctx.db();
    langs = (db.all(`SELECT json FROM ${tableOf('repo')} WHERE gone IS NULL`) as Array<{ json: unknown }>).map((r) => { try { const j = JSON.parse(String(r.json)) as { languages?: unknown }; return typeof j.languages === 'object' && j.languages !== null ? (j.languages as Record<string, number>) : {}; } catch { return {}; } });
  } catch { return; } // no index or no history tier: nothing to say
  if (!langs.length) return;
  const { langNeeds } = await import('../../lib/code-intel.ts'), dirs = String((ctx.env || {}).PATH ?? '').split(path.delimiter).filter(Boolean);
  const onPath = (bin: string): boolean => dirs.some((d) => { try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { return false; } });
  const needs = langNeeds(langs);
  if (!needs.length) return;
  out('code intelligence: language servers for the code in the ingested repositories (the Claude Code LSP tool needs the plugin and the binary)');
  for (const n of needs.slice(0, 8)) out(`  ${n.server.language}: ${n.files} files; ${n.server.binary} ${onPath(n.server.binary) ? 'found on PATH' : `not found on PATH; install it, then /plugin install ${n.server.plugin}@claude-plugins-official`}`);
}
// Jira status line, info only (never changes the exit code, no network, no process, no secret read or printed): says whether `plangraph ingest jira pull`
// is set up, so nobody has to guess. The Atlassian connector (MCP) is separate: `plangraph` never uses it, `plangraph setup doctor --integrations` cannot see it.
function doctorJira(ctx: Ctx): void {
  const out = ctx.io.out, env = ctx.env || {};
  let committed: JiraSettings | undefined; try { committed = ctx.config().jira as JiraSettings | undefined; } catch { return; /* a bad config is reported by the data checks */ } // config.json's jira block: PlanConfig does not type it
  let t: ReturnType<typeof resolveTenant>;
  try { t = resolveTenant(committed, ctx.root, env); } catch (e) {
    if (e instanceof Error && e.name === 'JiraError' && ['bad_config', 'bad_input'].includes((e as Error & { code: string }).code)) out(`jira: invalid config: ${oneLine(e.message, 160)}; \`plangraph ingest jira pull\` refuses it (fix config.json "jira" or your alias; see docs/JIRA.md)`); // a JiraError has a code
    return;
  }
  const { jira: j, tenant, mode, registry: reg, entry: e, allowGeneric } = t;
  const set = (k: string) => String(env[k] || '').trim() !== '';
  if (t.aliasProblem) out(`warning: ${oneLine(t.aliasProblem, 300)}; \`plangraph ingest jira pull\` refuses it`);
  const src = sourceLine(t); if (src !== null) out(oneLine(src, 700));
  { // the sandbox rule of `setup harden` is the control for the trust file; the consent hook is a courtesy prompt
    const applied = hardenApplied(ctx);
    if (applied === true) out('info: trust file: sandbox-protected by setup harden; a token in the environment stays readable by an agent');
    else if (applied === false) out('warning: trust file: not sandbox-protected: the consent hook cannot stop every way to write the trust file, the sandbox rule can; run plangraph setup harden --apply (docs/JIRA.md, "Optional hardening, measured"); a token in the environment stays readable by an agent');
    else out('info: Optional hardening, measured: a deny rule and a sandbox write block for the plangraph config directory (see docs/JIRA.md, "Optional hardening, measured"); a token in the environment stays readable by an agent');
  }
  if (!j.jql && !j.cloud_id && !j.base_url) { out('jira: not configured (config.json "jira" is empty): `plangraph ingest jira pull` is off; see docs/JIRA.md. The Atlassian connector is separate and `plangraph` never uses it'); return; }
  const tag = tenant ? siteTag(tenant) : '';
  let cred: string;
  if (!tenant) cred = 'tenant unknown (base_url or cloud_id missing)';
  else if (e) cred = `bound by registry (${e.token_env ? `${e.token_env} ${set(e.token_env) ? 'set' : 'MISSING'}` : e.op_ref ? 'op ref' : 'keychain'})`;
  else if (set(`JIRA_API_TOKEN__${tag}`) || set(`JIRA_OP_REF__${tag}`)) cred = `bound by env JIRA_*__${tag}`;
  else if (allowGeneric) cred = set('JIRA_EMAIL') && set('JIRA_API_TOKEN') ? 'generic env JIRA_EMAIL + JIRA_API_TOKEN set' : set('JIRA_OP_REF') ? 'generic env JIRA_OP_REF set' : 'no credentials in env (OS keychain not checked)';
  else cred = `NO credential bound to ${tenant}: add it to ${reg.file} or set JIRA_EMAIL__${tag} and JIRA_API_TOKEN__${tag}`;
  out(`jira: ${mode}, tenant ${tenant || '?'}${t.alias ? ` (alias ${t.alias})` : ''}, jql ${j.jql ? 'set' : 'missing'}, ${cred}`);
  if (tenant) out(`jira connector: use the Atlassian connector only if getAccessibleAtlassianResources lists ${tenant === (j.cloud_id || '').toLowerCase() ? `cloud id ${tenant}` : tenant}; otherwise use \`plangraph ingest jira pull\` (read-only) and make no Jira write`);
  // `ingest fetch` reads the same decision (src/jira-tenant.ts fetchDecision): when it would not read this site, say so and the command that fixes it
  try { const d = fetchDecision(committed, ctx.root, env); if (d.problem !== null && d.fix !== null) out(`jira fetch: off: ${oneLine(d.problem, 400)}; run: ${d.fix}`); } catch { /* reported above */ }
  for (const p of reg.problems) out(`warning: ${oneLine(p, 160)} (${reg.file})`);
}
// The index is derived and machine-local (init writes `*.sqlite` and its sidecar patterns to the plan dir's .gitignore): a committed one goes stale for everyone
// else and can be tampered with in a commit. Returns its repo-relative path when git tracks it, else '' (also outside a git repository).
// Literal pathspec, argv only: the plan dir name never acts as a glob or an option.
function trackedIndex(ctx: Ctx, name: string = INDEX_FILE): string {
  const relIdx = path.relative(ctx.root, path.join(ctx.dir, name)).split(path.sep).join('/');
  try { return ctx.git('--literal-pathspecs', 'ls-files', '-z', '--', checkRepoPath(relIdx)) ? oneLine(relIdx, 200) : ''; } catch { return ''; }
}
// Warnings only (the exit code is unchanged): a SQLite sidecar beside the index (every index command refuses it; `plangraph maintain build` removes a
// regular one), a committed sidecar (a journal in git is replayed by SQLite into whoever's index sits beside it, if plangraph did not refuse it),
// and a plangraph-dir .gitignore that lacks the sidecar lines (`plangraph setup init` appends them). Names come from constants, never from the directory.
function doctorSidecars(ctx: Ctx): void {
  const out = ctx.io.out, base = path.join(ctx.dir, INDEX_FILE), shown = (p: string) => oneLine(path.relative(ctx.root, p).split(path.sep).join('/'), 200);
  try { for (const [p] of sidecarsOf(base)) out(`warning: ${shown(p)}: a SQLite journal file beside the index; every index command refuses it until \`plangraph maintain build\` removes it`); } catch { /* unreadable: skip */ }
  for (const s of SIDECARS) { const t = trackedIndex(ctx, INDEX_FILE + s); if (t) out(`warning: tracked journal: ${t} is committed; untrack it with \`git rm --cached ${t}\``); }
  const gi = path.join(ctx.dir, '.gitignore');
  let text = null; try { text = readCapped(gi, 1024 * 1024, { follow: false }); } catch { /* missing or refused */ }
  if (text !== null && missingIgnoreLines(text).length) {
    out(`warning: ${shown(gi)} does not ignore the derived files (${IGNORE_LINES.join(', ')}): run \`plangraph setup init\` to add the missing lines`);
  }
}
const listMore = (out: (line: string) => void, found: string[], max: number, line: (x: string) => string): void => { for (const x of found.slice(0, max)) out(line(x)); if (found.length > max) out(`  ... and ${found.length - max} more`); };
// Files and JSON only, no process, no network.
async function doctorWarnings(ctx: Ctx): Promise<void> {
  const out = ctx.io.out, DIR = ctx.dir, ROOT = ctx.root;
  // Files the readers skip (a conflict marker, a bad line, a misplaced or duplicate node file): counted, listed by `plangraph check`.
  try { const n = (await import('../../lib/store2/check.ts')).problemFiles(DIR); if (n) out(`warning: store: ${n} problem files (run plangraph check)`); } catch { /* no graph directory yet */ }
  const strays: string[] = [];
  for (const d of [ROOT, path.join(ROOT, 'docs'), path.join(ROOT, '.claude')]) {
    try { for (const n of fs.readdirSync(d).sort()) if (n.endsWith('.original.md') && fs.lstatSync(path.join(d, n)).isFile()) strays.push(relPosix(ROOT, path.join(d, n))); } catch { /* absent */ }
  }
  listMore(out, strays, 5, (s) => `warning: stray file ${oneLine(s, 80)} (left by caveman-compress; delete it or restore it)`);
  const { detectTools } = await import('../../lib/integrations/detect.ts');
  const tools = Object.fromEntries(detectTools({ root: ROOT, home: ctx.env.HOME || os.homedir(), env: ctx.env }).tools.map((t) => [t.name, t])) as Record<'superpowers' | 'gitkraken' | 'openwolf', DetectedTool>; // without `names`, detectTools reports each of its five known tools, these three included
  const sp = tools.superpowers; if (sp.state !== 'absent') out(`superpowers: ${oneLine(sp.state, 20)}${sp.version ? ` ${oneLine(sp.version, 64)}` : ''}`);
  const gk = tools.gitkraken; if (gk.state !== 'absent') out(`gitkraken: ${oneLine(gk.state, 20)}${gk.version ? ` ${oneLine(gk.version, 64)}` : ''}: ${oneLine(gk.notes.find((n: string) => n.startsWith('logs every prompt')) ?? '', 200)}`);
  if (tools.openwolf.state === 'protocol-only') out('warning: openwolf: rules only: its hooks are not registered');
  // Info only (never a failure, never a write): a CLAUDE.md exists but does not steer plan questions to plangraph.
  // Info only: OpenWolf's STATUS.md carries a plangraph line that is not the one `plangraph maintain card --line` prints now (the handoff is older than the
  // data). Only when OpenWolf is active or protocol-only (disabled injects nothing); STATUS.md is read through readWolfFile (capped, no
  // symlink) and nothing from it is printed. Any failure (no plan data, an unreadable file) skips the check silently.
  if (tools.openwolf.state === 'active' || tools.openwolf.state === 'protocol-only') {
    try {
      const W = await import('../../lib/integrations/openwolf.ts'), st = W.readWolfFile(ROOT, 'STATUS.md'), seen = st.ok ? W.statusBrainLine(st.text) : null;
      if (seen !== null) { const { cardLineText } = await import('./queries.ts'); if (seen !== await cardLineText(ctx)) out('info: OpenWolf STATUS.md mentions an older plangraph line: run /handoff'); }
    } catch { /* no plan data or an unreadable file: nothing to compare */ }
  }
  { const { pluginOptionsLine } = await import('../../lib/integrations/plugin-options.ts'), po = pluginOptionsLine(ctx.env.HOME || os.homedir()); if (po) out(po); } // what settings.json stores for mcp, card and prompt_hook
  { const { automationLines } = await import('./doctor-automation.ts'); for (const l of await automationLines(ctx)) out(l); }
  const cs = claudeSteer(ctx); if (cs.exists && !cs.steered) out('info: CLAUDE.md does not steer plan questions to plangraph: `plangraph setup init` prints a 3-line snippet to add (nothing is written)');
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  whatif: { run: whatif, positionals: [0, 1], writes: 'index', options: { to: { type: 'string' }, sprint: { type: 'integer', words: ['current'] }, earlier: B, 'owner-change': B, slip: B, strict: B, 'apply-plan': B, write: B, relieve: { type: 'string' }, find: B, reason: { type: 'string', missing: '--reason needs a text of one line' }, by: { type: 'string', missing: '--by needs a person id (a-z 0-9 _ -)' } }, summary: 'dry run of one reassignment or move (exit 1 when unsafe); --apply-plan [--write] repairs; --relieve NAME --sprint N: fewest moves to get under cap; KEY --find: every valid slot, ranked (both read-only)' },
  'maintain schedule': { run: scheduleLoad as never, positionals: [0, 2], writes: 'text', guard: 'strict', options: { meta: { type: 'string' }, reason: { type: 'string', missing: '--reason needs a text of one line' }, by: { type: 'string', missing: '--by needs a person id (a-z 0-9 _ -)' } }, summary: 'FILE PREV [--meta FILE] [--reason TEXT]: verify the schedule FILE (handoff, placement, partial meta), keep the current plan under the archive name PREV, load FILE, save the text, print what moved' },
  'maintain export': { run: exportText as never, positionals: [0, 0], writes: 'text', guard: 'strict', options: { 'dry-run': B }, summary: 'index -> canonical text (stable order, diffable); --dry-run counts the rows each kind would rewrite and writes nothing' },
  'maintain build': { run: build, positionals: [0, 0], writes: 'index', summary: 'text -> index (atomic; stores the source fingerprint)' },
  'setup init': { run: init as never, positionals: [0, 1], options: { agents: B, workspace: B, consent: { type: 'string' } }, writes: 'text', guard: 'none', summary: '[--agents [FILE]] [--workspace]: create the graph directory, config, generic learnings and the entity-layout stamp; --agents also writes the plan-question steer into AGENTS.md (or FILE) between plangraph markers; --workspace makes <root>/.plangraph its own private git repository (git init, behind the approval dialog; --consent TOKEN is added by the consent hook), adds /.plangraph/ to the parent repository\'s local .git/info/exclude and commits every later change to the graph automatically, never pushing' },
  doctor: { run: doctor, positionals: [0, 0], guard: 'none', options: { fix: B, alias: { type: 'string' }, consent: { type: 'string' } }, summary: 'data format, node and solver runtime checks (exit 1 on a problem)' },
};
