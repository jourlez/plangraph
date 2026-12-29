// Shared by the flow commands: the model and extras loaded once, the actor id, and the dry replay of one event before it is appended.
// The replay puts the candidate event after every stored one and reads the findings lib/flow/state.ts raises for it, so a writer refuses
// exactly what deriveState would reject (BAD_TRANSITION, DOUBLE_CLAIM) and never a rule of its own.
import crypto from 'node:crypto';
import { oneLine } from '../../lib/sanitize.ts';
import { loadExtras } from '../../lib/extras.ts';
import type { Extras } from '../../lib/extras.ts';
import { appendEvent, nextPosition } from '../../lib/store2/batches.ts';
import { deriveAll, deriveState } from '../../lib/flow/state.ts';
import type { FlowFinding } from '../../lib/flow/state.ts';
import { depsFromModel } from '../../lib/flow/deps.ts';
import { PlangraphError } from '../errors.ts';
import { unknownLine } from './context.ts';
import { resolveKey } from './resolve-key.ts';
import { modelFromDb, needBrain, usage, indexKind } from './shared.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import type { Model } from '../../lib/model.ts';
import type { Ctx } from '../context.ts';

export interface Loaded { model: Model; extras: Extras }
export function loadFlow(ctx: Ctx): Loaded {
  needBrain(ctx);
  const model = modelFromDb(ctx);
  return { model, extras: loadExtras(ctx, { model, index: indexKind(ctx) }) };
}

/** `--by`, else the git user name hashed to `u` + 8 hex. Never an email, never the name itself. */
export function actorOf(ctx: Ctx, by: unknown): string {
  if (typeof by === 'string') {
    if (!by.trim()) throw usage('--by is empty: give a person id (a-z 0-9 _ -), or leave --by out to record the hash of your git user.name');
    const a = by.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(a)) throw usage('--by must be 1 to 40 characters of a-z 0-9 _ - (a person id, not a name or an email)');
    return a;
  }
  let name = '';
  try { name = String(ctx.git('config', 'user.name')).trim(); } catch { /* no git or no name */ }
  return `u${crypto.createHash('sha256').update(name || 'unknown').digest('hex').slice(0, 8)}`;
}

const EVIDENCE = /^[a-z][a-z0-9_-]{0,19}:\S[^\n]{0,198}$/;
export function evidenceOf(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String);
  for (const e of list) if (!EVIDENCE.test(e)) throw usage(`--evidence must be KIND:VALUE such as pr:org/repo#12 or test:suite, got ${oneLine(e, 60)}`);
  return list;
}

function needTask(model: Model, key: string, more = ''): void {
  if (!model.tickets.has(key)) throw new PlangraphError('DATA', `unknown task ${oneLine(key, 80)}${more}`, { hint: 'plangraph flow next lists the tasks' });
}

/** The plan ticket the owner meant by `raw`: a plan key as it is, a tracker key through the xref that tracks it (said once: `PRJ-1 is tracked by sp:p/3`).
 * Exit 2 for a key neither names. A plan key needs no index query: the flow commands keep their way of reading the model. */
export function resolveTask(ctx: Ctx, model: Model, raw: string): string {
  if (model.tickets.has(raw)) return raw;
  const r = resolveKey(ctx, raw);
  if (r.key === null || !model.tickets.has(r.key)) { needTask(model, raw, r.fetched.length ? `; ${unknownLine(r).replace(/^unknown ticket [^;]*; /, '')}` : ''); return raw; }
  ctx.io.out(`${oneLine(raw, 60)} is tracked by ${oneLine(r.key, 120)}`);
  return r.key;
}

/** What flow events say about tasks: `done`, or held (claimed, in_progress, in_review) with the actor of the event that put it there. Other states are absent.  `model`: pass one built from the text when this run already wrote plan text, which leaves the index stale. */
export function flowMarks(ctx: Ctx, keys: readonly string[], model?: Model): Map<string, { state: string; by: string }> {
  const out = new Map<string, { state: string; by: string }>();
  if (!keys.length) return out;
  needBrain(ctx);
  // the events are the only extra a mark needs: loading them all (loadExtras) parses every node file, on a large plan seconds per command
  const events = readEvents(ctx.dir).map((e) => ({ ...e, evidence: Array.isArray(e.evidence) ? e.evidence.filter((x): x is string => typeof x === 'string') : [] }));
  if (!events.length) return out;
  const st = deriveAll(keys, events, depsFromModel(model ?? modelFromDb(ctx)));
  for (const k of keys) {
    const state = st.get(k)?.state;
    if (state !== 'done' && state !== 'claimed' && state !== 'in_progress' && state !== 'in_review') continue;
    const last = events.filter((e) => e.task === k && e.to === state).sort((a, b) => cmp(`${a.at}#${String(a.seq).padStart(8, '0')}`, `${b.at}#${String(b.seq).padStart(8, '0')}`)).pop();
    out.set(k, { state, by: last?.by ?? '' });
  }
  return out;
}
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Thrown by checkEvent when the event would change nothing: `flow done` on a task that is already done. Never reaches the owner; writeEvent turns it into a no-op line. */
class AlreadyDone extends Error {}

/** Throws exit 2 when the event would be an illegal transition or a double claim; returns the state before it. The probe sits where appendEvent would put the event (`now` is the clock it will use). */
function checkEvent(model: Model, extras: Extras, key: string, e: { to: string; by: string; evidence: string[]; force?: boolean }, now: Date): string {
  const deps = depsFromModel(model);
  // the state with the producers' own events counted: a producer finished by an event no longer blocks (deriveState alone would still say blocked)
  const producers = deps.openDeps(key), all = deriveAll([key, ...producers], extras.events, deps);
  const before = (all.get(key) as { state: string }).state, open = producers.filter((p) => all.get(p)?.state !== 'done');
  if (e.to === 'done' && before === 'done') throw new AlreadyDone(); // a repeat changes nothing, so it is no event (forced or not)
  if (!e.force) {
    // leaving `done` reopens finished work: the state machine allows it, the writer asks for --force so a stray `flow progress` cannot do it
    if (before === 'done') throw new PlangraphError('DATA', `REOPEN ${oneLine(key, 80)}: already done; moving it to ${oneLine(e.to, 20)} reopens it`, { hint: 'pass --force to reopen a finished task' });
    const hint = 'finish the producers first, or pass --force to override';
    const why = open.length ? `producers not done: ${open.slice(0, 5).map((p) => oneLine(p, 80)).join(', ')}${open.length > 5 ? ` and ${open.length - 5} more` : ''}` : 'an open gate (verdict, open item or finding)';
    if ((e.to === 'claimed' || e.to === 'in_progress') && before === 'blocked') throw new PlangraphError('DATA', `BLOCKED ${oneLine(key, 80)}: cannot be ${e.to === 'claimed' ? 'claimed' : 'started'} while blocked (${why})`, { hint });
    if (e.to === 'done' && !['claimed', 'in_progress', 'in_review'].includes(before)) throw new PlangraphError('DATA', `NOT_CLAIMED ${oneLine(key, 80)}: done needs the task claimed by the same actor first (state is ${before})`, { hint: 'plangraph flow claim KEY --by WHO, or pass --force' });
    if (e.to === 'done' && open.length) throw new PlangraphError('DATA', `BLOCKED ${oneLine(key, 80)}: cannot be done while ${why}`, { hint });
  }
  const pos = nextPosition(extras.events, now), where = `${pos.at}#${pos.seq}`;
  const probe = { at: pos.at, seq: pos.seq, actor: 'zzz', task: key, to: e.to, by: e.by, evidence: e.evidence, ...(e.force ? { force: true } : {}) };
  const mine = (f: FlowFinding): boolean => f.key === key && new RegExp(` at ${where}(?!\\d)`).test(f.detail); // `where` holds only digits and - : T Z #
  const bad = deriveState(key, [...extras.events, probe], deps).findings.find((f) => mine(f) && (f.code === 'BAD_TRANSITION' || f.code === 'DOUBLE_CLAIM'));
  if (bad) {
    const held = /\(held by ([a-z0-9_-]{1,40});/.exec(bad.detail);
    const dc = bad.code === 'DOUBLE_CLAIM' ? /^(\S+) claimed at \S+ while (\S+) holds it$/.exec(bad.detail) : null; // the lib text names the event position; the owner reads who holds the task
    const detail = bad.code === 'DOUBLE_CLAIM' ? (dc ? `${oneLine(dc[1] as string, 40)} cannot claim it: ${oneLine(dc[2] as string, 40)} holds it (pass --force to take it over)` : oneLine(bad.detail.replace(where, 'now'), 160)) : `${before} -> ${oneLine(e.to, 20)} is not allowed${held ? ` (held by ${oneLine(held[1] as string, 40)}; pass --by ${oneLine(held[1] as string, 40)} to move it as the holder, or --force to take it over)` : before === 'ready' && e.to === 'done' ? ' (claim it first: plangraph flow claim KEY --by WHO)' : ''}`;
    throw new PlangraphError('DATA', `${bad.code} ${oneLine(key, 80)}: ${detail}`);
  }
  return before;
}

export function writeEvent(ctx: Ctx, args: { key: string; to: string; by: unknown; evidence?: string[]; note?: unknown; force?: unknown }): number {
  const { model, extras } = loadFlow(ctx);
  const tracked = args.key, key = resolveTask(ctx, model, args.key);
  args = { ...args, key };
  const actor = actorOf(ctx, args.by), evidence = args.evidence ?? [], force = args.force === true;
  const now = ctx.now();
  const noop = (): number => {
    ctx.io.data?.({ task: args.key, from: 'done', to: 'done', by: actor, written: false, ...(tracked === key ? {} : { tracked }) }, { next: [] });
    ctx.io.out(`${oneLine(args.key, 80)} already done (nothing written; evidence of a repeat is not added)`);
    return 0;
  };
  let before: string;
  try { before = checkEvent(model, extras, args.key, { to: args.to, by: actor, evidence, force }, now); } catch (e) { if (e instanceof AlreadyDone) return noop(); throw e; }
  const note = typeof args.note === 'string' && args.note ? oneLine(args.note, 200) : undefined;
  // the same rule again under the store lock, over the events on disk at that moment: two agents claiming one task cannot both pass it
  const guard = (seen: readonly { evidence?: unknown }[]): void => { before = checkEvent(model, { ...extras, events: seen.map((e) => ({ ...e, evidence: Array.isArray(e.evidence) ? e.evidence.map(String) : [] })) as Extras['events'] }, args.key, { to: args.to, by: actor, evidence, force }, now); };
  try { appendEvent(ctx.dir, actor, { task: args.key, to: args.to, by: actor, ...(evidence.length ? { evidence } : {}), ...(note ? { note } : {}), ...(force ? { force: true } : {}) }, { now, guard }); } catch (e) { if (e instanceof AlreadyDone) return noop(); throw e; } // a concurrent done won the lock first
  ctx.io.data?.({ task: args.key, from: before, to: args.to, by: actor, ...(tracked === key ? {} : { tracked }) }, { next: [] });
  ctx.io.out(`${oneLine(args.key, 80)} ${before} -> ${args.to} by ${actor}`);
  if (typeof args.by !== 'string' || !args.by.trim()) ctx.io.out(`${actor} is a hash of your git user.name (never the name or the email): pass --by PERSON to record a person id the plan knows`);
  return 0;
}
