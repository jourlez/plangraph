// Companion tools: integrations (detection, files only), sp-ingest and sp-link (superpowers plans and ledgers: read-only on superpowers
// files; writes only plangraph JSONL, canonical, atomic, confined to the repo), record learning --from-wolf (one OpenWolf rule into learnings.jsonl).
// Errors of sp-ingest, sp-link and learn print one `error: ...` line and exit 2 (a refused write target: symlink, not a regular file or
// outside the repository, exits 4); nothing is written unless every file was computed, validated and pre-checked first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../../lib/planstore.ts';
import type { Kind } from '../../lib/planstore.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { storedKeys } from './drop.ts';
import { assertInside } from '../../lib/fsafe.ts';
import { readCapped } from '../../lib/jsonl.ts';
import { regexSafe } from '../../lib/regexsafe.ts';
import { planTrackMap } from '../../lib/integrations/keymap.ts';
import { trackMapOf, TRACK_MAP_ID_PATTERN } from '../../lib/link-suggest.ts';
import { checkRepoPath, makeGit } from '../../lib/gitsafe.ts';
import { PlangraphError } from '../errors.ts';
import { syncIndexAfterWrite } from '../db.ts';
import { rekey, RekeyError } from '../../lib/store2/rekey.ts';
import { verbose, usage, needBrain, refuseWrite, fenceBlock } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { BudgetItem } from '../../lib/integrations/detect.ts';
import type { IngestOpts } from '../../lib/integrations/superpowers.ts';
import type { RepoRule } from '../../lib/integrations/openwolf.ts';
/** What spErrors reads of a thrown value (an Error, an aggregated error with `total`, or anything else). */
interface ThrownLike { code?: unknown; message?: unknown; total?: unknown }
type Rec = Record<string, unknown>;

// ---- companion tools ----
async function integrations(ctx: Ctx, args: Args): Promise<number> {
  const { detectTools } = await import('../../lib/integrations/detect.ts'), out = ctx.io.out, v = verbose(args);
  const r = detectTools({ root: ctx.root, home: ctx.env.HOME || os.homedir(), env: ctx.env });
  const { ledgerLayoutOf } = await import('../../lib/integrations/superpowers.ts');
  // Evidence strings are `installed: KEY`, `enabled: KEY in LABEL`, `enabled, not installed: KEY in LABEL` (lib/integrations/detect.ts).
  const scope = (label: string) => (label.startsWith('project settings.local') ? 'local' : label.split(' ')[0]);
  const keysOf = (t: { evidence: string[] }, re: RegExp) => t.evidence.map((e: string) => re.exec(e)).filter(Boolean) as RegExpExecArray[]; // filter(Boolean) dropped the nulls
  for (const t of r.tools) {
    let line = `${oneLine(t.name, 40)}: `;
    const inst = keysOf(t, /^installed: (\S+)$/).map((m) => `installed ${oneLine(m[1])}`);
    const en = keysOf(t, /^enabled: (\S+) in (.+)$/).map((m) => `${oneLine(scope(m[2] as string), 20)} enables ${oneLine(m[1])}`); // group 2 is not optional: it is set in every match
    const notInst = keysOf(t, /^enabled, not installed: (\S+) in (.+)$/).map((m) => `${oneLine(m[1])} (${oneLine(scope(m[2] as string), 20)})`); // group 2 is not optional: it is set in every match
    const miss = notInst.length ? [`enabled but not installed: ${notInst.join(', ')}`] : [];
    if (t.state === 'absent') line += 'absent' + (miss.length ? ` (${miss.join('; ')})` : '');
    else if (t.name === 'openwolf' && t.state === 'protocol-only') line += 'rules only (hooks not registered)';
    else {
      line += oneLine(t.state, 20) + (t.version ? ` ${oneLine(t.version, 64)}` : '');
      // enabled: which key is installed and which layer enables it; any enabled key that is not the installed one is said separately
      if (t.state === 'enabled' || miss.length) line += ` (${[...inst, ...(t.state === 'enabled' ? en : []), ...miss].join('; ')})`;
    }
    out(line);
    if (t.name === 'superpowers' && t.state !== 'absent') out(`  ledger: ${ledgerLayoutOf(t.version).line}`);
    if (v) { for (const e of t.evidence) out(`  evidence: ${oneLine(e, 200)}`); for (const n of t.notes) out(`  note: ${oneLine(n, 200)}`); }
  }
  if (v) {
    out('connector hints (connectors cannot be detected from a shell; match these against your own tool list):');
    for (const h of r.connectorHints) out(`  ${oneLine(h.name, 40)}: ${oneLine(h.glob, 100)} (${oneLine(h.purpose, 100)})`);
    out(`always-on token budget, ${(r.budget.items[0] as BudgetItem).source}, not a live measurement:`); // detect always pushes the plangraph maintain card item, so items is never empty
    for (const i of r.budget.items) out(`  ${i.name} ${i.tokens}`);
    out(`  total ${r.budget.total}`);
  }
  return 0;
}

// ---- superpowers ----
/** Any failure of these commands becomes one `error:` line (the first line of the message, plus `(+N more)` for aggregated errors),
 * exit 2, as before; a refused write target exits 4. A typed PlangraphError keeps its message and exit code. */
export function spErrors(e: unknown): never {
  if (e instanceof PlangraphError) throw e;
  // A refused write target (symlink, not a regular file, outside the repository) is REFUSED (exit 4) per docs/CONTRACT.md.
  if ((e as ThrownLike | null | undefined)?.code === 'SYMLINK' || (e as ThrownLike | null | undefined)?.code === 'OUTSIDE_REPO') refuseWrite(e); // whatever was thrown: read with ?.
  const first = String((e as ThrownLike | null | undefined)?.message ?? e).split('\n')[0] as string; // whatever was thrown: read with ?.; split always returns at least one item
  if (/^refusing to write\b/.test(first)) throw new PlangraphError('REFUSED', oneLine(first, 300), { cause: e });
  throw new PlangraphError('DATA', oneLine(first, 300) + ((e as ThrownLike | null | undefined)?.total as number > 1 ? ` (+${(e as ThrownLike).total as number - 1} more)` : ''), { cause: e }); // unchecked: total of whatever was thrown is compared and subtracted as is (undefined > 1 is false), as before
}
// A superpowers file to READ outside the repository is a data error (exit 2), not a refused write: it is typed here so spErrors can map
// every remaining OUTSIDE_REPO (a write target) to REFUSED.
function readInside(root: string, p: string): string {
  try { return assertInside(root, p); } catch (e) { if ((e as ThrownLike | null | undefined)?.code === 'OUTSIDE_REPO') throw new PlangraphError('DATA', oneLine((e as Error).message, 300), { cause: e }); throw e; } // lib/fsafe.ts throws coded Errors
}
function spFile(ctx: Ctx, arg: string | undefined, what: string): { real: string; rel: string } {
  if (!arg || arg.startsWith('--')) throw new Error(`${what} path missing`);
  const real = readInside(ctx.root, path.resolve(ctx.cwd ?? process.cwd(), arg));
  return { real, rel: checkRepoPath(path.relative(fs.realpathSync.native(ctx.root), real).split(path.sep).join('/')) };
}
const spRead = (ctx: Ctx, kind: Kind, validate?: (r: Rec) => string | null) => openStore(ctx).readValidated(kind, { validate });
// A file the command reads and may then rewrite: a symlinked target is REFUSED (exit 4, nothing written) before it is read, instead of the
// read's own symlink refusal (exit 2), so the contract for write targets holds.
const spReadTarget = (ctx: Ctx, kind: Kind, validate?: (r: Rec) => string | null) => { openStore(ctx).precheck([kind]); return spRead(ctx, kind, validate); };
// next: [[kind, records, old records]]; validate every kind, then write only the ones whose canonical rows changed (one precheck of every target first).
// The link kind is written as a delta under the store lock: a link another writer (`ingest trace`) added or removed after this command read the
// links is kept as that writer left it, never replaced by the stale list. Tickets, edges, refs, xrefs and the link delta go in ONE transaction
// (writeChangedWithDelta), so a failure in the link step leaves none of them written; the schedule and findings are written after it, each
// in its own transaction (a crash between them leaves those two stale until the next run).
function spWrite(ctx: Ctx, next: Array<[Kind, Rec[], Rec[]]>): number {
  const links = next.find(([kind]) => kind === 'link');
  return openStore(ctx).writeChangedWithDelta(next.filter(([kind]) => kind !== 'link').map(([kind, rows, old]) => ({ kind, rows, old })), links && { kind: 'link', old: links[2], next: links[1] }, { validate: true });
}

/** A plan file whose key slug (its file name) an ingested plan at another path still in the repository already uses: the keys `sp:<slug>/<id>` of
 * the two would overwrite each other (two clones of one repository under one store, or two plans with one file name). Refused before anything is
 * written. A stored path that is gone (the plan was moved or renamed) or names the same file keeps today's behaviour: the keys follow the plan. */
function applyWas(ctx: Ctx, SP: typeof import('../../lib/integrations/superpowers.ts'), parsed: { slug: string }, newRel: string, wasArg: string): void {
  const was = normalized(checkRepoPath(normalized(wasArg))), oldEpic = `sp:${SP.planSlugOf(was)}`, newEpic = `sp:${parsed.slug}`;
  const tickets = storedKeys(openStore(ctx)), map = new Map<string, string>();
  if (!tickets.includes(oldEpic)) throw usage(`--was ${oneLine(was, 120)}: no stored plan ${oneLine(oldEpic, 120)}`);
  if (oldEpic !== newEpic) {
    if (tickets.some((k) => k === newEpic || k.startsWith(`${newEpic}/`))) throw usage(`${oneLine(newEpic, 120)} already holds tasks: --was moves the old plan's tickets onto a new key`);
    for (const k of tickets) { if (k === oldEpic) map.set(k, newEpic); else if (k.startsWith(`${oldEpic}/`)) map.set(k, `${newEpic}${k.slice(oldEpic.length)}`); }
  }
  rekey(ctx.dir, map, { alias: true, planPaths: new Map([[was, newRel]]) });
  ctx.io.out(`renamed ${oneLine(oldEpic, 120)} -> ${oneLine(newEpic, 120)}: ${map.size} tickets keep their schedule, links and evidence`);
}
function applyRenumber(ctx: Ctx, SP: typeof import('../../lib/integrations/superpowers.ts'), slug: string, file: string): void {
  const real = spFile(ctx, file, 'renumber map').real;
  let raw: unknown; try { raw = JSON.parse(SP.readSpFile(real, { max: 1 << 20 })); } catch { throw usage('--renumber needs a JSON object that maps old task ids to new ones, such as {"3":"4"}'); }
  const ID = /^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/, epic = `sp:${slug}`, have = new Set(storedKeys(openStore(ctx))), map = new Map<string, string>();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw usage('--renumber needs a JSON object that maps old task ids to new ones, such as {"3":"4"}');
  for (const [o, n] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof n !== 'string' || !ID.test(o) || !ID.test(n)) throw usage('--renumber ids are task ids such as 3 or 5.1');
    if (o === n) continue;
    const ok = `${epic}/${o}`, nk = `${epic}/${n}`;
    if (!have.has(ok) && have.has(nk)) continue; // already renumbered by an earlier run
    if (!have.has(ok)) throw usage(`--renumber: no stored task ${oneLine(ok, 120)}`);
    map.set(ok, nk);
  }
  if (!map.size) return;
  try { rekey(ctx.dir, map, { alias: false }); } catch (e) { if (e instanceof RekeyError) throw usage(oneLine(e.message, 200)); throw e; }
  ctx.io.out(`renumbered ${map.size} task${map.size === 1 ? '' : 's'} of ${oneLine(epic, 120)}`);
}
/** Refuses a plan whose tasks another file of the same key slug already holds. A ticket may also name plans of other slugs (`record link plan`): beside the ticket's own document such an entry is a link,
 *  not a rival. The epic row never names a document of its own, so only a plan of its slug counts there. A ticket without a document of its slug (`record rename`) keeps every entry as its own. */
function siblingPlan(ctx: Ctx, slug: string, rel: string, refs: readonly Rec[], slugOf: (plan: string) => string): void {
  const epic = `sp:${slug}`, here = normalized(rel);
  const real = (p: string): string | null => { try { return fs.realpathSync.native(path.resolve(ctx.root, checkRepoPath(p))); } catch { return null; } };
  const mine = real(rel), ofSlug = (plan: string): boolean => { try { return slugOf(plan) === slug; } catch { return false; } }; // a file name that cannot be a key has no slug
  for (const r of refs) {
    const k = String(r.key);
    if (k !== epic && !k.startsWith(`${epic}/`) || !Array.isArray(r.plans)) continue;
    const named = (r.plans as Array<{ plan?: unknown } | null>).map((e) => (typeof e?.plan === 'string' ? e.plan : '')), linksOthers = k === epic || named.some(ofSlug);
    for (const other of named) {
      if (!other || normalized(other) === here || linksOthers && !ofSlug(other)) continue;
      const o = real(other);
      if (o !== null && o !== mine) throw new PlangraphError('DATA', `plan ${oneLine(rel, 120)} and the ingested plan ${oneLine(other, 120)} have one file name, so one key slug (${oneLine(epic, 60)}): ingesting it would overwrite the other's tasks. Keep one store per repository, give one of the plans another file name, or remove the other copy; nothing was written`);
    }
  }
}
const WARN_SHOWN = 200; // plan or ledger warning lines in one -v fence (each one line, capped)
const normalized = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

type IngestArgs = Args<{ ledger?: string; owner?: string; sprint?: string; reassign?: boolean; was?: string; renumber?: string }>;

/** `ingest plan A.md B.md` or `ingest plan DIR`: several plans in one run, so the index is rebuilt once (the shell rebuilds it after every text-writing command). A directory gives its `*.md` files, not its sub-folders. A failing plan is reported and does not stop the rest; the others stay ingested. */
async function spIngest(ctx: Ctx, args: IngestArgs): Promise<number> {
  const base = ctx.cwd ?? process.cwd(), isDir = (p: string): boolean => { try { return fs.statSync(path.resolve(base, p)).isDirectory(); } catch { return false; } };
  const given = args.positionals;
  if (given.length <= 1 && !(given[0] !== undefined && isDir(given[0]))) return spIngestOne(ctx, args);
  const v = args.values;
  if (v.was !== undefined || v.renumber !== undefined || (v.ledger !== undefined && v.ledger !== 'none')) throw usage('--was, --renumber and --ledger FILE name one plan: give a single PLAN with them (--ledger none is fine in a batch)');
  const files: string[] = [];
  for (const g of given) {
    if (!isDir(g)) { files.push(g); continue; }
    const dir = path.resolve(base, g);
    const names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && /\.md$/i.test(d.name)).map((d) => d.name).sort();
    if (!names.length) throw usage(`${oneLine(g, 120)} holds no .md plan file`);
    for (const n of names) files.push(path.join(g, n));
  }
  let failed = 0;
  const uniq = [...new Set(files.map((f) => path.resolve(base, f)))], again = new Set<string>(), bad = new Set<string>();
  const one = async (f: string, first: boolean): Promise<void> => {
    const shown = oneLine(path.relative(base, f) || f, 160);
    try { await spIngestOne(ctx, { ...args, positionals: [f] } as IngestArgs, first ? again : undefined); } catch (e) { if (!bad.has(f)) failed++; bad.add(f); ctx.io.out(`error: ${shown}: ${oneLine(e instanceof Error ? e.message : String(e), 300)}`); }
  };
  for (const f of uniq) await one(f, true);
  // a plan may name a task of a plan that is read after it: those plans are read once more, now that every plan of the batch is stored
  const second = uniq.filter((f) => again.has(f) && !bad.has(f));
  if (second.length) { ctx.io.out(`second pass: ${second.length} plan${second.length === 1 ? '' : 's'} with a reference that the first pass could not resolve`); for (const f of second) await one(f, false); }
  ctx.io.out(`batch: ${uniq.length - failed} of ${uniq.length} plan${uniq.length === 1 ? '' : 's'} ingested${failed ? `, ${failed} failed` : ''}; the index is rebuilt once`);
  if (failed) { ctx.release?.(); if (failed < uniq.length) syncIndexAfterWrite(ctx.dir); throw new PlangraphError('DATA', `${failed} of ${uniq.length} plans failed (the rest were ingested)`, { hint: 'fix the plans named above and run the same command again' }); }
  return 0;
}

/** `again` (a batch's first pass): a plan with an UNRESOLVED reference is added to it and those warnings are left for the second pass to print. */
async function spIngestOne(ctx: Ctx, args: IngestArgs, again?: Set<string>): Promise<number> {
  const v = args.values, out = ctx.io.out, V = verbose(args);
  try {
    const SP = await import('../../lib/integrations/superpowers.ts');
    const [planArg] = args.positionals;
    if (!planArg) throw usage('usage: plangraph ingest plan PLAN|DIR [PLAN...] [--ledger FILE|none] [--owner NAME --sprint N] [--reassign] [--was OLDPATH] [--renumber MAP.json]');
    if ((v.owner !== undefined) !== (v.sprint !== undefined)) throw usage('--owner and --sprint go together (seeding a schedule needs both)');
    needBrain(ctx);
    const plan = spFile(ctx, planArg, 'plan');
    const parsed = SP.parsePlan(SP.readSpFile(plan.real, { max: SP.LIMITS.planBytes }), plan.rel);
    if (v.was !== undefined) applyWas(ctx, SP, parsed, plan.rel, v.was);
    if (v.renumber !== undefined) applyRenumber(ctx, SP, parsed.slug, v.renumber);
    const lo = v.ledger; if (lo !== undefined && (!lo || lo.startsWith('--'))) throw usage('--ledger needs a file path or none');
    let files = ([] as string[]); const discovery = ([] as string[]); // an empty list of this element type
    if (lo && lo !== 'none') files = [spFile(ctx, lo, 'ledger').real];
    else if (!lo) {
      let worktrees = ([] as string[]); try { worktrees = makeGit(ctx.root)('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)); } catch { /* not a git repo */ } // an empty list of this element type
      // superpowers names a ledger directory after the plan file, never after the shortened key slug of a long name
      const found = SP.findLedgers(ctx.root, { planSlug: path.posix.basename(plan.rel).replace(/\.md$/i, ''), planPath: plan.rel, worktrees, warnings: discovery });
      const perPlan = found.filter((f) => f.layout === 'per-plan');
      files = (perPlan.length ? perPlan : found).map((f) => readInside(f.root, f.path));
    }
    const ledger = SP.mergeLedgers(files.map((f) => SP.parseLedger(SP.readSpFile(f, { max: SP.LIMITS.ledgerBytes }), f)));
    const owner = v.owner, sprintArg = v.sprint;
    if (owner !== undefined && (!owner || owner.startsWith('--') || owner.length > 80 || oneLine(owner, 80) !== owner)) throw usage('--owner needs a plain name (at most 80 characters)');
    if (sprintArg !== undefined && !/^\d{1,4}$/.test(sprintArg)) throw usage('--sprint needs a whole number');
    const names: Record<'tickets' | 'edges' | 'findings' | 'refs' | 'schedule' | 'links' | 'xrefs', Kind> = { tickets: 'ticket', edges: 'edge', findings: 'finding', refs: 'ref', schedule: 'schedule', links: 'link', xrefs: 'xref' };
    const existing = Object.fromEntries(Object.entries(names).map(([k, kind]) => [k, spReadTarget(ctx, kind)]));
    siblingPlan(ctx, parsed.slug, plan.rel, existing.refs as Rec[], SP.planSlugOf);
    const gone = (epic: string): boolean => { const ps = (existing.refs as Rec[]).filter((r) => String(r.key) === epic || String(r.key).startsWith(`${epic}/`)).flatMap((r) => (Array.isArray(r.plans) ? (r.plans as Array<{ plan?: unknown }>) : [])).map((p) => String(p?.plan ?? '')).filter(Boolean); return ps.length > 0 && ps.every((p) => !fs.existsSync(path.resolve(ctx.root, p))); };
    const sus = SP.findRenamedPlan(parsed, existing.tickets as Rec[], gone);
    if (sus) throw new PlangraphError('DATA', `${oneLine(parsed.slug, 60)}: ${sus.matched} of ${sus.total} task titles match ${oneLine(sus.epic, 120)}, whose plan file is gone (renamed?)`, { hint: 're-run with --was PATH_OF_THE_OLD_FILE to keep its tickets, or restore that file to keep both plans' });
    const r = SP.ingestPlan({ plan: parsed, ledger, existing: { ...existing, repos: spRead(ctx, 'repo'), marks: (await import('../../lib/plan-marks.ts')).marksOf(spRead(ctx, 'meta')) }, reassign: Boolean(v.reassign), owner, sprint: sprintArg !== undefined ? +sprintArg : undefined } as IngestOpts); // ingestPlan destructures owner and sprint without defaults: undefined and absent read the same
    spWrite(ctx, Object.entries(names).map(([k, kind]) => [kind, r[k as keyof typeof names], existing[k]] as [Kind, Rec[], Rec[]])); // k is a key of names; ingestPlan returns one record list per name
    const p = r.report, n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`, extra: string[] = [];
    const marks = (await import('./plan-state.ts')).applyPlanStates(ctx, p.states, p.restored, new Map([...(await import('../../lib/plan-slots.ts')).statedSlots(parsed)].map(([id, s]) => [`${p.key}/${id}`, s]))); // after the write: the marked tasks leave the plan as record drop would take them out
    const out1 = marks.dropped.length, back1 = marks.restored.length, keysOf = (ks: readonly string[]): string => ks.map((k) => ident(k, 120)).join(', ');
    if (out1) extra.push(`took ${n(out1, 'task')} out of the plan (the text marks ${out1 === 1 ? 'it' : 'them'} removed, cancelled or parked)`);
    if (back1) extra.push(`restored ${n(back1, 'task')} whose mark is gone (run the same command again to read ${back1 === 1 ? 'its' : 'their'} links)`);
    if (marks.moved) extra.push(`moved ${n(marks.moved, 'link')} to the task a removed one was merged into`);
    if (marks.unmoved) extra.push(`${n(marks.unmoved, 'link')} could not move (plangraph check lists ${marks.unmoved === 1 ? 'it' : 'them'})`);
    if (p.unclassified) extra.push(`${n(p.unclassified, 'unclassified ledger line')} (first: line ${p.firstUnclassified})`);
    if (p.removed) extra.push(`removed ${n(p.removed, 'task')} no longer in the plan`);
    if (p.orphanSchedule) extra.push(`${n(p.orphanSchedule, 'schedule row')} for removed tasks left in place`);
    if (p.seeded) extra.push(`scheduled ${n(p.seeded, 'task')}`);
    if (p.moved) extra.push(`moved ${n(p.moved, 'task')} to the sprint the plan names`);
    if (p.links) extra.push(`${n(p.links, 'link')} (touches, satisfies)`);
    if (p.xrefs) extra.push(`${n(p.xrefs, 'xref')} (tracked_by)`);
    if (p.warnings.length) extra.push(n(p.warnings.length, 'warning') + (V ? '' : ' (-v lists them)'));
    out(`ingested ${oneLine(p.key, 120)}: ${p.tasks} tasks, ${p.edges} edges, ${p.findings} findings${p.ledger || lo !== undefined || V ? `, ${p.statuses} statuses from ledger` : ''}${p.ledger || (lo === undefined && !V) ? '' : ` (${lo === 'none' ? '--ledger none' : 'no ledger found'}: ${p.kept ? `kept the previous impl_status of ${n(p.kept, 'task')}` : 'no impl_status set'}; plan checkboxes are never read as progress)`}${extra.length ? `; ${extra.join('; ')}` : ''}`);
    if (out1) out(`out of the plan: ${keysOf(marks.dropped)}`);
    if (back1) out(`restored: ${keysOf(marks.restored)}`);
    for (const x of marks.ignored) out(`mark ignored: ${ident(x.key, 120)} stays in the plan (${x.why})`);
    for (const x of marks.left) { // not moved back by itself: a link of the text is read again from its plan, one recorded by hand is the owner's to move
      const [c, pr] = x.producer === x.now ? [x.consumer, x.was] : [x.was, x.producer];
      out(`link not moved back: ${ident(x.consumer, 120)} needs ${ident(x.producer, 120)} (it was a link of ${ident(x.was, 120)}${x.stated ? '; its plan states it: ingest that plan again' : x.now === null ? '' : `; to move it: plangraph record link needs ${ident(c, 120)} ${ident(pr, 120)}, then plangraph record link needs ${ident(x.consumer, 120)} ${ident(x.producer, 120)} --remove`})`);
    }
    for (const x of p.problems) out(`${x.code} ${oneLine(x.key, 120)}: ${oneLine(x.detail, 300)}`);
    for (const w of discovery) out(`warning: ${oneLine(w, 300)}`);
    if (p.seededWithPoints && owner !== undefined && sprintArg !== undefined) out(`warning: seeded ${n(p.seeded, 'task')} for ${oneLine(owner, 80)} in sprint ${+(sprintArg as string)}: ${n(p.seededPoints, 'story point')} (capacity is not checked here)`); // seeded only when --sprint was given
    // Parser warnings quote plan and ledger text: untrusted, so printed only inside a fence (research section 6.3).
    // A task hidden inside an HTML comment, or a **Assignee:**, **Points:**, ... value that was not recorded, is silent data loss: those warnings are always shown (with the task and the value); the rest only with -v.
    // A reference that made no link is lost work order: always shown too (a count is never enough to find it).
    const unresolved = p.planWarnings.some((w) => w.includes('UNRESOLVED'));
    if (again && unresolved) again.add(planArg); // as the batch names it, not the resolved path (a symlinked folder)
    const kept = again && unresolved ? p.planWarnings.filter((w) => !w.includes('UNRESOLVED')) : p.planWarnings;
    const shownPlan = V ? kept : kept.filter((w) => /swallows a task heading| value not recorded|names a duration|\(no edge|UNRESOLVED| is not a mark: | names no other task /.test(w));
    if (shownPlan.length) ctx.io.outBlock(fenceBlock('sp-plan', [...shownPlan.slice(0, WARN_SHOWN).map((x) => oneLine(x, 400)), ...(shownPlan.length > WARN_SHOWN ? [`... and ${shownPlan.length - WARN_SHOWN} more`] : [])])); // fenceBlock gives the fence its nonce
    if (V && p.ledgerWarnings.length) ctx.io.outBlock(fenceBlock('sp-ledger', p.ledgerWarnings.slice(0, WARN_SHOWN).map((x) => oneLine(x, 400))));
  } catch (e) { spErrors(e); }
  return 0;
}

// `sp-link SP_TICKET --track JIRA_KEY`: one tracked_by xref (xrefs.jsonl row, sys jira) from an sp: ticket to the Jira ticket it tracks, so the two
// are one work item and DOUBLE_PLACED_WORK can tell when both are scheduled. It reads and writes xrefs.jsonl only.
export async function spTrack(ctx: Ctx, key: string, jira: string, tasks: string | undefined, planArg: string | undefined): Promise<void> {
  if (planArg !== undefined || tasks !== undefined) throw usage('--track takes the sp: ticket and the Jira key only (no PLAN, no --tasks): plangraph record link plan sp:SLUG/N --track ABC-123');
  needBrain(ctx);
  if (!/^sp:[A-Za-z0-9][A-Za-z0-9._:/-]{0,115}$/.test(key) || key.includes('..')) throw usage('--track needs an sp: ticket (sp:SLUG/N) as the first argument');
  if (!/^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/.test(jira)) throw usage('--track needs a Jira key such as ABC-123');
  if (!spRead(ctx, 'ticket').some((t) => t.key === key)) throw usage(`unknown ticket ${oneLine(key, 120)}: not in tickets.jsonl`);
  const xrefs = spReadTarget(ctx, 'xref'), jiraSys = (r: Rec) => String(r.sys).split(':')[0] === 'jira';
  if (xrefs.some((r) => r.type === 'ticket' && r.id === key && r.sys === 'jira' && r.xid === jira)) { ctx.io.out(`${oneLine(key, 120)} already tracks ${jira}, nothing written`); return; }
  const mine = xrefs.find((r) => r.type === 'ticket' && r.id === key && jiraSys(r));
  if (mine) throw usage(`${oneLine(key, 120)} already tracks ${oneLine(String(mine.xid), 60)}: one work item is one Jira ticket (edit xrefs.jsonl to change it)`);
  const other = xrefs.find((r) => r.type === 'ticket' && r.sys === 'jira' && r.xid === jira);
  if (other) throw usage(`${jira} is already tracked by ${oneLine(String(other.id), 120)}: one Jira ticket is one work item (edit xrefs.jsonl to change it)`);
  spWrite(ctx, [['xref', [...xrefs, { type: 'ticket', id: key, sys: 'jira', xid: jira }], xrefs]]);
  ctx.io.out(`linked ${oneLine(key, 120)} to ${jira} (tracked_by): keep only one of the two placed in the schedule`);
}

// `record link plan --track-map FILE --id-pattern RE [--epic-pattern RE] [--write]`: link many plan tickets to Jira keys from a map file the repository
// already has ({ "<id>": "<KEY>" }). The patterns (group 1 and 2 of the id pattern are the plan slug and the task id, group 1 of the epic pattern the slug)
// carry the repository's own id convention; nothing is built in. Dry run unless --write. A task split in Jira links its first key and reports the rest.
const MAP_BYTES = 16 << 20, MAP_ENTRIES = 200000, SHOWN = 20;
const groupsOf = (re: RegExp): number => (new RegExp(`${re.source}|`).exec('') as RegExpExecArray).length - 1;
function compile(src: string, flag: string, groups: number, words: string): RegExp {
  if (!src || src.length > 300 || !regexSafe(src)) throw usage(`${flag} is invalid or uses a construct that can backtrack for a long time (write a class such as [^#]+ in place of .+ before another group: ^T:([^#]+)#(\\d+)$)`);
  const re = new RegExp(src);
  if (groupsOf(re) < groups) throw usage(`${flag} needs ${words}`);
  return re;
}
async function spTrackMap(ctx: Ctx, v: { 'track-map'?: string; 'from-links'?: boolean; 'id-pattern'?: string; 'epic-pattern'?: string; write?: boolean; tasks?: string; track?: string }, positionals: readonly string[]): Promise<void> {
  if (positionals.length) throw usage('--track-map takes no ticket and no PLAN: plangraph record link plan --track-map FILE --id-pattern RE [--epic-pattern RE] [--write]');
  if (v.tasks !== undefined || v.track !== undefined) throw usage('--track-map and --from-links cannot be combined with --tasks or --track');
  const fromLinks = v['from-links'] === true;
  if (fromLinks && (v['track-map'] !== undefined || v['id-pattern'] !== undefined || v['epic-pattern'] !== undefined)) throw usage('--from-links takes no map file and no patterns (it reads the tracker issues the plan already holds): plangraph record link plan --from-links [--write]');
  if (!fromLinks && v['id-pattern'] === undefined) throw usage('--track-map needs --id-pattern RE (group 1 is the plan slug, group 2 the task id of an id in the file, for example ^T:([^#]+)#(\\d+)$)');
  const id = compile(fromLinks ? TRACK_MAP_ID_PATTERN : (v['id-pattern'] as string), '--id-pattern', 2, 'two capture groups: the plan slug and the task id'), epic = v['epic-pattern'] === undefined ? undefined : compile(v['epic-pattern'], '--epic-pattern', 1, 'one capture group: the plan slug');
  needBrain(ctx);
  let parsed: unknown;
  if (fromLinks) parsed = trackMapOf((await import('./check-links.ts')).linkReport(ctx));
  else {
    const file = spFile(ctx, v['track-map'] as string, 'track map');
    try { parsed = JSON.parse(readCapped(file.real, MAP_BYTES)); } catch (e) { throw usage(e instanceof SyntaxError ? `${oneLine(file.rel, 120)} is not valid JSON` : `cannot read the track map ${oneLine(file.rel, 120)}`); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw usage('the track map must be a JSON object { "<id>": "<KEY>" }');
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAP_ENTRIES) throw usage(`the track map has more than ${MAP_ENTRIES} entries`);
  if (entries.some(([, k]) => typeof k !== 'string')) throw usage('every value in the track map must be a string (a Jira key)');
  const xrefs = spReadTarget(ctx, 'xref'), tickets = new Set(spRead(ctx, 'ticket').map((t) => String(t.key)));
  // the plan file name behind each key slug (the key shortens a long file name), read from the tasks' plan references
  const names = new Map<string, string[]>();
  for (const r of spRead(ctx, 'ref')) {
    const slug = /^sp:([^/]+)\//.exec(String(r.key))?.[1], plans = Array.isArray(r.plans) ? r.plans : [];
    if (slug) for (const p of plans) { const f = p && typeof p === 'object' && typeof (p as { plan?: unknown }).plan === 'string' ? path.basename((p as { plan: string }).plan, '.md') : ''; if (f) names.set(slug, [...new Set([...(names.get(slug) ?? []), f])]); }
  }
  const plan = planTrackMap({ entries: entries as [string, string][], id, epic, tickets, xrefs, names });
  ctx.io.out(`track-map: ${plan.add.length} to link, ${plan.already} already linked, ${plan.extra.length} extra part(s) of a split task, ${plan.missing.length} not in the plan, ${plan.conflicts.length} conflicts, ${plan.ignored} ignored, ${plan.badKey} not a Jira key`);
  const shown = [...plan.extra.map((x) => `extra part ${x.ticket} also ${x.key}`), ...plan.missing.map((x) => `not in the plan ${x.id} ${x.key}`), ...plan.conflicts.map((x) => `conflict ${x.key}: ${x.why}`)];
  if (shown.length) ctx.io.outBlock(fenceBlock('track-map', shown.slice(0, SHOWN).map((x) => oneLine(x, 240))));
  if (shown.length > SHOWN) ctx.io.out(`${shown.length - SHOWN} more not shown`);
  if (!plan.add.length) return;
  if (!v.write) { ctx.io.out(`dry run: nothing written; add --write to link ${plan.add.length}`); return; }
  spWrite(ctx, [['xref', [...xrefs, ...plan.add.map((a) => ({ type: 'ticket', id: a.ticket, sys: 'jira', xid: a.key }))], xrefs]]);
  ctx.io.out(`linked ${plan.add.length} (tracked_by): keep only one of each pair placed in the schedule`);
}

async function spLink(ctx: Ctx, args: Args<{ tasks?: string; track?: string; 'track-map'?: string; 'from-links'?: boolean; 'id-pattern'?: string; 'epic-pattern'?: string; write?: boolean }>): Promise<number> {
  const v = args.values;
  try {
    if (v['track-map'] !== undefined || v['from-links'] === true) { await spTrackMap(ctx, v as never, args.positionals); return 0; }
    if (v.track !== undefined) {
      if (!args.positionals[0] || !v.track || v.track.startsWith('--')) throw usage('usage: plangraph record link plan sp:SLUG/N --track ABC-123');
      await spTrack(ctx, args.positionals[0], v.track, v.tasks, args.positionals[1]);
      return 0;
    }
    const SP = await import('../../lib/integrations/superpowers.ts'), { planSection, DEFAULT_HEADING } = await import('../../lib/stale.ts');
    const [key, planArg] = args.positionals;
    if (!key || !planArg) throw usage('usage: plangraph record link plan TICKET PLAN [--tasks 1,3] | plangraph record link plan sp:SLUG/N --track ABC-123');
    needBrain(ctx);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(key) || key.includes('..')) throw usage('invalid ticket key');
    if (!spRead(ctx, 'ticket').some((t) => t.key === key)) throw usage(`unknown ticket ${key}: not in tickets.jsonl`);
    const plan = spFile(ctx, planArg, 'plan'), text = SP.readSpFile(plan.real, { max: SP.LIMITS.planBytes });
    const parsed = SP.parsePlan(text, plan.rel), ids = parsed.tasks.map((t) => t.id);
    const want = v.tasks !== undefined ? [...new Set(String(v.tasks || '').split(',').map((x) => x.trim()).filter(Boolean))] : ids;
    if (!want.length) throw usage('--tasks needs a comma-separated list of task ids');
    for (const id of want) if (!ids.includes(id)) throw usage(`task ${oneLine(id, 20)} is not in the plan`);
    const heading = (ctx.config().ref_heading || DEFAULT_HEADING) as string, unmatched = want.filter((id) => !planSection(text, id, heading)).length; // config text: planSection refuses a non-string (compileHeading)
    // refs.jsonl is read with its validator plus one rule of sp-link's own: every entry of "plans" is an object (a data error names the line)
    const { validators } = await import('../../lib/schema.ts'), refsRule = validators['refs.jsonl'] as (r: Rec) => string | null;
    const plansRule = (r: Rec) => refsRule(r) ?? (Array.isArray(r.plans) && r.plans.some((x) => x === null || typeof x !== 'object' || Array.isArray(x)) ? '"plans" must be a list of objects' : null);
    const refs = spReadTarget(ctx, 'ref', plansRule), prev = refs.find((r) => r.key === key) || { key, plans: [], files: {} };
    const have = (id: string) => ((prev.plans || []) as Array<{ plan?: unknown; task?: unknown }>).some((x) => x.plan === plan.rel && String(x.task) === id); // plansRule: plans is absent, null or a list of objects
    const rec = { ...prev, plans: [...((prev.plans || []) as unknown[]), ...want.filter((id) => !have(id)).map((id) => ({ plan: plan.rel, task: id }))] };
    spWrite(ctx, [['ref', [...refs.filter((r) => r.key !== key), rec], refs]]);
    ctx.io.out(`linked ${oneLine(key, 120)} to ${oneLine(plan.rel, 200)}: ${want.length} task${want.length === 1 ? '' : 's'}${unmatched ? `; ${unmatched} not matched by ref_heading (plangraph check --stale cannot fingerprint them)` : ''}`);
  } catch (e) { spErrors(e); }
  return 0;
}


// `record split --from FILE [--files inherit|none] [--write]`: split plan tasks so that one plan task is one tracker issue. FILE is a JSON list of
// {"task": "sp:SLUG/N", "parts": [{"title", "points", "jira", "steps": [from, to]}]}. With "steps" on every part, the steps move to the part that covers them and each part lists the files its own steps name. The plan documents are rewritten (lib/split-plan.ts), each plan is ingested again, and the new
// parts get a schedule row like their task, an edge of kind `split` from every consumer of the task, and the tracker key each part names. A dry run unless --write.
async function spSplit(ctx: Ctx, args: Args<{ from?: string; 'from-tracker'?: boolean; files?: string; write?: boolean }>): Promise<number> {
  const v = args.values;
  try {
    if (v['from-tracker'] === true && v.from !== undefined) throw usage('give --from FILE or --from-tracker, not both');
    if (v['from-tracker'] !== true && (v.from === undefined || v.from === '' || v.from.startsWith('--'))) throw usage('usage: plangraph record split --from FILE | --from-tracker [--files inherit|none] [--write]');
    if (v.files !== undefined && v.files !== 'inherit' && v.files !== 'none') throw usage('--files is inherit (each part lists the task\'s files) or none');
    needBrain(ctx);
    const SP = await import('../../lib/integrations/superpowers.ts'), { splitPlanText, partId } = await import('../../lib/split-plan.ts'), { splitEdges } = await import('../../lib/split-edges.ts');
    let raw: unknown;
    if (v['from-tracker'] === true) {
      const { splitsFromTracker } = await import('../../lib/split-from-tracker.ts'), { newestObs, sysName } = await import('./tracker-obs.ts'), { scanHistory } = await import('../../lib/history/shards.ts');
      const linkedTo = new Map<string, string>(); for (const x of spReadTarget(ctx, 'xref')) if (x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira' && String(x.id).includes('/')) linkedTo.set(String(x.xid), String(x.id));
      const text = new Map<string, string>(); try { scanHistory(ctx.dir, 'work_item_detail', (r) => { const k = String(r.id ?? '').replace(/^jira:/, ''); if (typeof r.description === 'string') text.set(k, r.description); }); } catch { /* no history tier: no step ranges */ }
      const issues = [...newestObs(ctx).values()].filter((o) => sysName(o.sys) === 'jira').map((o) => ({ key: o.xid, title: String(o.fields.title ?? o.fields.summary ?? ''), parent: String(o.fields.parent ?? ''), points: typeof o.fields.story_points === 'number' ? o.fields.story_points : null, description: text.get(o.xid) ?? '' }));
      const built = splitsFromTracker(issues, linkedTo);
      for (const sk of built.skipped.slice(0, 5)) ctx.io.out(`skipped ${oneLine(sk, 160)}`);
      if (built.skipped.length > 5) ctx.io.out(`${built.skipped.length - 5} more skipped`);
      raw = built.items;
    } else { try { raw = JSON.parse(SP.readSpFile(spFile(ctx, v.from as string, 'split list').real, { max: 8 << 20 })); } catch { throw usage('--from needs a JSON list of {"task": "sp:SLUG/N", "parts": [{"title", "points", "jira"}]}'); } }
    if (!Array.isArray(raw)) throw usage('--from needs a JSON list');
    const JIRA = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/, refs = spRead(ctx, 'ref'), planOf = new Map<string, string>();
    for (const r of refs) { const p = Array.isArray(r.plans) ? (r.plans as Array<{ plan?: unknown; task?: unknown }>)[0] : undefined; if (p !== undefined && typeof p.plan === 'string') planOf.set(String(r.key), p.plan); }
    const byPlan = new Map<string, Array<{ id: string; key: string; parts: Array<{ title: string; points: number | null; jira: string | null; steps?: [number, number] }> }>>();
    for (const it of raw as Rec[]) {
      const key = String(it.task ?? ''), plan = planOf.get(key), m = /^sp:[^/]+\/(.+)$/.exec(key);
      if (plan === undefined || m === null) throw usage(`${oneLine(key, 120)} is not a plan task with a plan document (record link plan)`);
      const parts = (Array.isArray(it.parts) ? it.parts : []).map((p: Rec) => ({ title: String(p.title ?? '').trim(), points: typeof p.points === 'number' && Number.isFinite(p.points) && p.points >= 0 ? p.points : null, jira: typeof p.jira === 'string' && JIRA.test(p.jira) ? p.jira : null, ...(Array.isArray(p.steps) && p.steps.length === 2 && p.steps.every((n: unknown) => Number.isSafeInteger(n)) ? { steps: [p.steps[0], p.steps[1]] as [number, number] } : {}) }));
      if (parts.length < 2 || parts.some((p) => p.title === '')) throw usage(`${oneLine(key, 120)} needs at least two parts, each with a title`);
      (byPlan.get(plan) ?? byPlan.set(plan, []).get(plan) as Array<never>).push({ id: m[1] as string, key, parts } as never);
    }
    const texts = new Map<string, string>(); let tasks = 0, parts = 0;
    for (const [plan, items] of byPlan) {
      const f = spFile(ctx, plan, 'plan'), r = splitPlanText(SP.readSpFile(f.real, { max: SP.LIMITS.planBytes }), f.rel, items.map((i) => ({ id: i.id, parts: i.parts })), { files: v.files === 'none' ? 'none' : 'inherit' });
      texts.set(f.real, r.text); tasks += items.length; parts += items.reduce((a, i) => a + i.parts.length - 1, 0);
    }
    if (!v.write) { ctx.io.out(`${tasks} task(s) in ${byPlan.size} plan(s) would become ${tasks + parts} tasks (${parts} new); dry run, nothing written; add --write`); ctx.io.data?.({ tasks, newParts: parts, plans: byPlan.size, written: false }, { next: [] }); return 0; }
    for (const [real, text] of texts) fs.writeFileSync(real, text);
    for (const plan of byPlan.keys()) await spIngest(ctx, { values: {}, positionals: [plan] } as never);
    const edges = spReadTarget(ctx, 'edge'), xrefs = spReadTarget(ctx, 'xref'), sched = spReadTarget(ctx, 'schedule');
    const newX: Rec[] = [], newS: Rec[] = [], jiraRow = (x: Rec): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';
    const claimed = new Set(xrefs.filter(jiraRow).map((x) => String(x.xid))), hasX = new Set(xrefs.filter(jiraRow).map((x) => String(x.id)));
    const partsOf = new Map<string, string[]>();
    for (const items of byPlan.values()) for (const it of items) {
      const slug = it.key.slice(0, it.key.length - it.id.length - 1), parent = sched.find((s) => s.key === it.key && s.version === 'current');
      partsOf.set(it.key, it.parts.map((_, n) => `${slug}/${partId(it.id, n + 1)}`));
      it.parts.forEach((p, n) => {
        const key = `${slug}/${partId(it.id, n + 1)}`;
        if (p.jira !== null && !claimed.has(p.jira) && !hasX.has(key)) { newX.push({ type: 'ticket', id: key, sys: 'jira', xid: p.jira }); claimed.add(p.jira); hasX.add(key); }
        if (n > 0 && parent !== undefined && !sched.some((s) => s.key === key && s.version === 'current')) newS.push({ version: 'current', key, owner: parent.owner, sprint: parent.sprint });
      });
    }
    // the dependencies, part by part: the tracker's "blocks" links say which part of a producer a consumer waits for; with none, every part (lib/split-edges.ts)
    const issueOf = new Map<string, string>(); for (const x of [...xrefs, ...newX]) if (jiraRow(x) && !issueOf.has(String(x.id))) issueOf.set(String(x.id), String(x.xid));
    const blocks = new Set<string>(), { scanHistory } = await import('../../lib/history/shards.ts');
    try { scanHistory(ctx.dir, 'edge', (r) => { if (r.type === 'blocks') blocks.add(`${String(r.from).replace(/^jira:/, '')}>${String(r.to).replace(/^jira:/, '')}`); }); } catch { /* no history tier: no link narrows a need */ }
    const closedKeys = new Set<string>(); { const { newestObs } = await import('./tracker-obs.ts'), { closedStatuses } = await import('../../lib/frozen.ts'), st = closedStatuses(ctx.config()), byIssue = new Map([...newestObs(ctx).values()].map((o) => [o.xid, String(o.fields.status ?? '')] as const)); for (const [k, i] of issueOf) if (st.has(byIssue.get(i) ?? '')) closedKeys.add(k); }
    const ep = splitEdges(edges as never, partsOf, issueOf, blocks, closedKeys), newEdges = ep.add as Rec[], keptEdges = [...ep.keep, ...ep.add] as Rec[];
    spWrite(ctx, [['edge', keptEdges, edges], ['xref', [...xrefs, ...newX], xrefs], ['schedule', [...sched, ...newS], sched]]);
    const reopenedKeys = new Set(spRead(ctx, 'ticket').filter((t) => typeof t.reopened === 'string' && t.reopened !== '').map((t) => String(t.key))), stillReopened = [...byPlan.values()].flat().filter((it) => reopenedKeys.has(it.key)).map((it) => it.key);
    if (stillReopened.length) ctx.io.out(`${stillReopened.length} split task(s) carry a reopening whose reason may have been the split itself (${stillReopened.slice(0, 3).map((k) => oneLine(k, 60)).join(', ')}${stillReopened.length > 3 ? ', ...' : ''}): read each with plangraph ticket KEY and remove it with plangraph record reopen KEY --undo when the split settles it`);
    ctx.io.out(`split ${tasks} task(s) into ${tasks + parts} (${parts} new): ${newX.length} tracker key(s) linked, ${newS.length} schedule row(s), ${newEdges.length} edge(s) of kind split (${ep.drop.length} whole-task edge(s) replaced); run plangraph maintain build, then plangraph check`);
    ctx.io.data?.({ tasks, newParts: parts, xrefs: newX.length, schedule: newS.length, edges: newEdges.length, written: true }, { next: ['plangraph maintain build'] });
  } catch (e) { spErrors(e); }
  return 0;
}


// `record retitle --from FILE [--write]`: give plan tasks new titles. FILE is a JSON object {"sp:SLUG/ID": "title"}. The heading line of each task is rewritten in its plan
// document (lib/retitle-plan.ts) and each plan is ingested again; ids, bodies, files and links do not move. A dry run unless --write.
async function spRetitle(ctx: Ctx, args: Args<{ from?: string; write?: boolean }>): Promise<number> {
  const v = args.values;
  try {
    if (v.from === undefined || v.from === '' || v.from.startsWith('--')) throw usage('usage: plangraph record retitle --from FILE [--write]');
    needBrain(ctx);
    const SP = await import('../../lib/integrations/superpowers.ts'), { retitlePlanText } = await import('../../lib/retitle-plan.ts');
    let raw: unknown; try { raw = JSON.parse(SP.readSpFile(spFile(ctx, v.from, 'title list').real, { max: 16 << 20 })); } catch { throw usage('--from needs a JSON object {"sp:SLUG/ID": "title"}'); }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw usage('--from needs a JSON object {"sp:SLUG/ID": "title"}');
    const planOf = new Map<string, string>();
    for (const r of spRead(ctx, 'ref')) { const p = Array.isArray(r.plans) ? (r.plans as Array<{ plan?: unknown }>)[0] : undefined; if (p !== undefined && typeof p.plan === 'string') planOf.set(String(r.key), p.plan); }
    const byPlan = new Map<string, Map<string, string>>();
    for (const [key, title] of Object.entries(raw as Rec)) {
      const plan = planOf.get(key), m = /^sp:[^/]+\/(.+)$/.exec(key);
      if (plan === undefined || m === null || typeof title !== 'string') throw usage(`${oneLine(key, 120)} is not a plan task with a plan document`);
      (byPlan.get(plan) ?? byPlan.set(plan, new Map()).get(plan) as Map<string, string>).set(m[1] as string, title);
    }
    const texts = new Map<string, string>(); let changed = 0;
    for (const [plan, titles] of byPlan) { const f = spFile(ctx, plan, 'plan'), r = retitlePlanText(SP.readSpFile(f.real, { max: SP.LIMITS.planBytes }), f.rel, titles); if (r.changed > 0) { texts.set(f.real, r.text); changed += r.changed; } }
    if (!v.write) { ctx.io.out(`${changed} title(s) would change in ${texts.size} plan(s); dry run, nothing written; add --write`); ctx.io.data?.({ changed, plans: texts.size, written: false }, { next: [] }); return 0; }
    for (const [real, text] of texts) fs.writeFileSync(real, text);
    const rels = [...byPlan.keys()].filter((plan) => texts.has(spFile(ctx, plan, 'plan').real));
    for (const plan of rels) await spIngest(ctx, { values: {}, positionals: [plan] } as never);
    ctx.io.out(`retitled ${changed} task(s) in ${texts.size} plan(s); run plangraph maintain build, then plangraph check --conformance`);
    ctx.io.data?.({ changed, plans: texts.size, written: true }, { next: ['plangraph maintain build'] });
  } catch (e) { spErrors(e); }
  return 0;
}

// ---- OpenWolf: read-through only; the only write is one record into plangraph's own learnings.jsonl, printed fenced ----
const LEARN_USAGE = 'usage: plangraph record learning --from-wolf <handle|"text">';
async function learn(ctx: Ctx, args: Args<{ 'from-wolf'?: string }>): Promise<number> {
  const arg = args.values['from-wolf'];
  if (arg === undefined || !arg || arg.startsWith('--')) throw usage(LEARN_USAGE);
  needBrain(ctx);
  try {
    const W = await import('../../lib/integrations/openwolf.ts'), r = W.readWolfFile(ctx.root, 'cerebrum.md'); if (!r.ok) throw usage((r.warning as string)); // a failed read carries its warning
    const list = W.repoRuleList(W.parseCerebrum(r.text), { all: true }); let entry: (typeof list)[number]; // every handle `rules --repo [--all]` can show
    if (/^\d+$/.test(arg.trim())) throw usage('a position number is not accepted (positions shift): use the handle from `plangraph status --rules --wolf` or the exact text');
    if (/^w[0-9a-f]{6}$/.test(arg)) {
      const hits = list.filter((e) => e.handle === arg);
      if (!hits.length) throw usage('no repo rule has that handle (run `plangraph status --rules --wolf`)');
      if (hits.length > 1) throw usage('that handle matches more than one repo rule: promote by its exact text');
      entry = hits[0] as RepoRule; // hits.length is 1: both other cases threw above
    } else {
      const want = oneLine(arg, 2000), hits = list.filter((e) => oneLine(e.text, 2000) === want || (e.date && oneLine(`${e.date} ${e.text}`, 2000) === want));
      if (!hits.length) throw usage('no repo rule has exactly that text (run `plangraph status --rules --wolf`)');
      if (hits.length > 1) throw usage('that text matches more than one repo rule (nothing written)');
      entry = hits[0] as RepoRule; // hits.length is 1: both other cases threw above
    }
    const text = oneLine(entry.text, 500), old = spReadTarget(ctx, 'learning');
    if (old.some((x) => typeof x.text === 'string' && oneLine(x.text, 500) === text)) { ctx.io.out('already present, nothing written'); return 0; }
    let n = 0; for (const x of old) { const m = /^W-(\d{1,9})$/.exec(String(x.id)); if (m) n = Math.max(n, +(m[1] as string)); } // group 1 is not optional: it is set in every match
    const rec = { id: `W-${n + 1}`, kind: 'rule', topic: 'repo', text, why: '', source: 'openwolf:cerebrum' };
    spWrite(ctx, [['learning', [...old, rec], old]]);
    ctx.io.out(`copied repo rule ${oneLine(entry.handle, 20)} to learnings.jsonl as ${oneLine(rec.id, 20)} (kind rule, topic repo, source openwolf:cerebrum); run \`plangraph maintain build\``);
    ctx.io.outBlock(W.fenceWolf('wolf-cerebrum', text).split('\n'));
  } catch (e) { spErrors(e); }
  return 0;
}


export const commands: CommandMap = {
  integrations: { run: integrations, positionals: [0, 0], guard: 'none', summary: 'which companion tools are installed or active (files only)' },
  'ingest plan': {
    run: spIngest, positionals: [0, Infinity], writes: 'text', summary: 'superpowers plan or a folder of plans (one index rebuild) + ledger -> tickets, edges, findings, refs (read-only on superpowers files)',
    options: { ledger: { type: 'string', missing: '--ledger needs a file path or none' }, owner: { type: 'string', missing: '--owner needs a plain name (at most 80 characters)' }, sprint: { type: 'string', missing: '--sprint needs a whole number' }, reassign: { type: 'boolean' }, was: { type: 'string', missing: '--was needs the path of the old plan file' }, renumber: { type: 'string', missing: '--renumber needs a JSON file that maps old task ids to new ones' } },
  },
  'record split': { run: spSplit as never, positionals: [0, 0], writes: 'text', options: { from: { type: 'string', missing: '--from needs a JSON file in the repository' }, 'from-tracker': { type: 'boolean' }, files: { type: 'string', missing: '--files is inherit or none' }, write: { type: 'boolean' } }, summary: '--from FILE | --from-tracker [--files inherit|none] [--write]: split plan tasks (--from-tracker builds the list from the tracker issues titled `<title> (part n of m)`, with the step ranges their text names) so that one plan task is one tracker issue (FILE lists {task, parts: [{title, points, jira}]}); rewrites the plan documents, ingests them again, links each part to its tracker key, copies the schedule and adds a split edge from every consumer; a dry run unless --write' },
  'record retitle': { run: spRetitle as never, positionals: [0, 0], writes: 'text', options: { from: { type: 'string', missing: '--from needs a JSON file in the repository' }, write: { type: 'boolean' } }, summary: '--from FILE [--write]: give plan tasks new titles (FILE is {"sp:SLUG/ID": "title"}); rewrites the heading line in each plan document and ingests it again; a dry run unless --write' },
  'record link plan': { run: spLink, positionals: [0, 2], writes: 'text', options: { tasks: { type: 'string', missing: '--tasks needs a comma-separated list of task ids' }, track: { type: 'string', missing: '--track needs a Jira key such as ABC-123' }, 'track-map': { type: 'string', missing: '--track-map needs a JSON file in the repository' }, 'from-links': { type: 'boolean' }, 'id-pattern': { type: 'string', missing: '--id-pattern needs a regular expression' }, 'epic-pattern': { type: 'string', missing: '--epic-pattern needs a regular expression' }, write: { type: 'boolean' } }, summary: 'point a ticket at superpowers plan tasks (refs.plans, fingerprinted by `plangraph check --stale`); --track JIRA_KEY records the Jira ticket an sp: ticket tracks (an xref); --track-map FILE --id-pattern RE [--epic-pattern RE] [--write] does it in bulk from an id-to-key map file (dry run unless --write); --from-links [--write] does it from the matches `check --links` lists, with no map file' },
  'record learning': { run: learn, positionals: [0, 0], writes: 'text', guard: 'strict', options: { 'from-wolf': { type: 'string', missing: LEARN_USAGE } }, summary: 'copy ONE repo rule from .wolf/cerebrum.md into learnings.jsonl' },
};

