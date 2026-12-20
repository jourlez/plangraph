// Audit preparation and Jira: stale refs-update units bundle jira-pull jira-text jira-import.
// Git runs through execFile argv (no shell) with checked refs and repo paths. Untrusted text (summaries, findings, plan sections, Jira
// text) reaches a bundle only inside <untrusted> fences, with every piece bounded. Only jira-pull and jira-text (without --from-json)
// reach the network, through ctx.tracker() (lib/tracker.ts).
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { openStore } from '../../lib/planstore.ts';
import { writeProofs } from '../../lib/proof.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { effectiveStatuses, trackerStatuses, reopenedAt, reopenStands, verifiedAt } from './done-source.ts';
import { oneLine, sanitizeText, fence, guardOutput, ident } from '../../lib/sanitize.ts';
import { writeAtomicSafe, assertInside } from '../../lib/fsafe.ts';
import { checkRef, checkRepoPath, gitBytes } from '../../lib/gitsafe.ts';
import { CUR, KEY_RE, isTicketKey, MAX_DATA, needBrain, usage, dataError, readJiraInput, readJsonInput, loadJiraSnap, jiraErrors, refuseWrite, fenceLines } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import { parseSnapshotJsonl, snapshotToJsonl } from '../../lib/tracker.ts';
import type { Snapshot, RawIssue, RawImport, PullOptions } from '../../lib/tracker.ts';
import type { Trust } from '../jira-tenant.ts';
import type { JiraSettings } from '../jira-tenant.ts';
import type { GitDepsExtra, JiraSnapEntry, StaleOpts } from '../../lib/stale.ts';
/** The options that select the stale inputs (stale, refs-update, units). */
type StaleValues = { ref?: string; jira?: string; full?: boolean };

/** A git failure (bad or unknown ref, not a repository) is a DATA error with the first line of git's message, sanitized. */
function gitErrors(e: unknown, ctx?: Ctx): never {
  if (e instanceof TypeError && /^invalid git ref|^invalid repo path|^ref_heading/.test(e.message)) throw usage(oneLine(e.message, 200));
  if (e && typeof e === 'object' && 'status' in e && 'stderr' in e) {
    const first = String(e.stderr || '').split('\n').find((l) => l.trim()) || 'git failed';
    if (ctx && noCommitYet(ctx)) throw dataError('this repository has no commit yet, so there is nothing to compare with', 'commit once, or pass --ref REF');
    throw dataError(`git: ${oneLine(first, 200)}`, 'check --ref and that this is a git repository');
  }
  throw e;
}

// ---- fingerprints: what each verdict was based on, and what changed since ----
/** True in a git repository whose HEAD names no commit yet (false outside a repository, so that failure keeps its own message). */
function noCommitYet(ctx: Ctx): boolean {
  try { ctx.git('rev-parse', '--is-inside-work-tree'); } catch { return false; }
  try { ctx.git('rev-parse', '--verify', '--quiet', 'HEAD'); return false; } catch { return true; }
}

async function staleSetup(ctx: Ctx, args: Args<StaleValues>) {
  needBrain(ctx);
  const S = await import('../../lib/stale.ts'), { loadModel } = await import('../../lib/model.ts');
  const cfg = ctx.config(), model = loadModel(ctx.dir, { config: cfg }), v = args.values;
  let ref: string; try { ref = S.resolveRef(cfg as { default_ref?: unknown }, v.ref); } catch (e) { gitErrors(e, ctx); } // config.json's default_ref sits in PlanConfig's index signature: lib/model.ts does not name it (concern)
  const jira = (v.jira !== undefined ? await loadJiraSnap(v.jira) : undefined) as Record<string, JiraSnapEntry> | undefined; // every LegacyIssue field fits the looser JiraSnapEntry (the interface only lacks an implicit index signature)
  const [stored, linkRows, xrefRows] = openStore(ctx).readKinds(['requirement', 'link', 'xref'], { defaults: false }) as [Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>[]]; // one array per kind asked
  // 2.7.0: the specs on disk, not only what the last `ingest requirements` stored: each source spec is re-read and parsed in memory and its text
  // laid over the stored rows of the same id (nothing written). `specsChanged`: specs whose ids no longer match the store (the callers that judge
  // or stamp criteria refuse with exit 1).
  const { overlaySpecs, criteriaOptsOf } = await import('../../lib/ingest/requirements.ts'), { MAX_DOC_BYTES } = await import('../../lib/ingest/adr.ts');
  const readSpec = (file: string): string | null => { try { return readCapped(assertInside(ctx.root, path.join(ctx.root, checkRepoPath(file))), MAX_DOC_BYTES + 1); } catch { return null; } }; // a stored source is data: a repo path inside the root, else not read
  const { rows: reqRows, changed: specsChanged } = overlaySpecs(stored, readSpec, criteriaOptsOf((cfg as { requirements?: unknown }).requirements));
  const criteria = reqRows.some((r) => typeof r.ref === 'string' && r.ref !== ''); // a project without criteria gets no `fp_reqs` stamps at all (no churn)
  const deps = { ...S.gitDeps(ctx.root, ref, { jira } as GitDepsExtra), ...(criteria ? { reqTexts: S.reqTextDep(reqRows, linkRows) } : {}) }; // a fresh instance per command: it caches git reads; gitDeps reads `extra.jira || null`, so an undefined jira acts as an absent one. reqTexts: the criteria each ticket satisfies (the `reqs` input, 2.4.0)
  const sopts = { ref, heading: cfg.ref_heading, rulesVersion: cfg.rules_version, full: Boolean(v.full) } as StaleOpts; // ref_heading is config text: computeStale uses `heading || DEFAULT_HEADING` and compileHeading refuses a non-string (StaleOpts.heading should be unknown, concern)
  return { S, model, cfg, ref, jira, deps, sopts, reqRows, linkRows, xrefRows, specsChanged, edits: textEdits(stored, reqRows, linkRows, model.refs as unknown as Record<string, unknown>[] | undefined) };
}
/** Criteria whose text on disk differs from the stored text under the same id (`stored` and `rows` are the same rows, the second laid over with the spec text), the spec files they sit in,
 *  and the tickets that satisfy them with no `fp_reqs` stamp (no refs row, or a row from before 2.4.0): for those there is no earlier text to compare with, so a text edit selects nothing. */
function textEdits(stored: readonly Record<string, unknown>[], rows: readonly Record<string, unknown>[], links: readonly Record<string, unknown>[], refs: readonly Record<string, unknown>[] | undefined): { criteria: number; files: number; unstamped: number } {
  const changed = new Set<string>(), files = new Set<string>();
  rows.forEach((r, i) => {
    const o = stored[i] as Record<string, unknown>;
    if (typeof r.id === 'string' && r.status !== 'dropped' && (r.text !== o.text || JSON.stringify(r.acceptance ?? null) !== JSON.stringify(o.acceptance ?? null))) { changed.add(r.id); if (typeof r.source === 'string') files.add(r.source.split('#')[0] as string); }
  });
  const stamped = new Set((refs ?? []).filter((x) => x.fp_reqs !== undefined && typeof x.key === 'string').map((x) => x.key as string)), unstamped = new Set<string>();
  for (const l of links) if (l.rel === 'satisfies' && l.to_type === 'requirement' && typeof l.to === 'string' && changed.has(l.to) && typeof l.from === 'string' && !stamped.has(l.from)) unstamped.add(l.from);
  return { criteria: changed.size, files: files.size, unstamped: unstamped.size };
}
/** The line that says why no ticket was selected although a spec text changed, or null when it is no reason (nothing changed, or every affected ticket has a stamp). */
const noStampLine = (e: { criteria: number; files: number; unstamped: number }): string | null => (e.criteria > 0 && e.unstamped > 0
  ? `no tickets selected: ${e.criteria} criterion(s) changed text in ${e.files} spec file(s) since ingest requirements, but ${e.unstamped} ticket(s) that satisfy them have no criteria stamp, so there is no earlier text to compare with: run \`plangraph record fingerprints --reqs\` to stamp them with the text as it is now (the edit will then not show as stale), or audit them by name with --keys` : null);
/** The refusal when a spec's ids no longer match the stored ones: the line, then the spec files (repo paths from the store: data). */
function specsChangedLines(ctx: Ctx, files: readonly string[]): number {
  ctx.io.out('spec changed ids: run ingest requirements');
  for (const f of files.slice(0, 20)) ctx.io.out(`  ${ident(f, 200)}`);
  if (files.length > 20) ctx.io.out(`  ... ${files.length - 20} more`);
  return 1;
}
async function stale(ctx: Ctx, args: Args<StaleValues & { list?: boolean; impact?: boolean; verbose?: boolean }>): Promise<number> {
  const { S, model, ref, jira, deps, sopts, reqRows, linkRows, xrefRows, specsChanged, edits } = await staleSetup(ctx, args);
  let lines: string[] = [];
  try {
    const res = S.computeStale(model, model.refs, deps, sopts);
    const txt = S.formatStale(res, { list: Boolean(args.values.list), json: false, commit: deps.commit(ref), jiraChecked: !!jira });
    lines = String(txt).replace(/\n+$/, '').split('\n');
    ctx.io.outBlock(lines);
    const why = res.stale.length === 0 ? noStampLine(edits) : null; // a text edit that no stamp can be compared with is not an all-clear
    if (why !== null) { lines.push(why); ctx.io.out(why); }
  } catch (e) { gitErrors(e, ctx); }
  { // 2.7.1: `ingest requirements` says ID_SCHEME_CHANGED for the ref-less R-<6hex> nodes an older build stored for a document it now reads; `check --stale` says it too, in one line
    const { isOldScheme, sourceStem } = await import('../../lib/ingest/requirements.ts');
    const live = new Set(reqRows.filter((r) => typeof r.ref === 'string' && r.status !== 'dropped' && typeof r.source === 'string').map((r) => sourceStem(r.source as string)));
    const older = reqRows.filter((r) => isOldScheme(r) && live.has(sourceStem(r.source as string))).length;
    if (older) { const l = `ID_SCHEME_CHANGED: ${older} older requirement node(s) (ids R-<6hex>, no refs) beside criteria of the same documents: run ingest requirements DOC --prune, then ingest trace`; lines.push(l); ctx.io.out(l); }
  }
  if (specsChanged.length && !args.values.impact) { specsChangedLines(ctx, specsChanged); } // the stale count above compares criteria by id: an id that moved is not compared, so the count is not an all-clear
  if (!args.values.impact) return 0;
  if (specsChanged.length) return specsChangedLines(ctx, specsChanged); // criteria under new ids cannot be compared with their stamps
  // --impact: the change-impact report, read-only. Exit 1 when a ticket needs review (a negative answer a CI job can gate on) or no ticket has a criteria stamp (nothing can be told apart), 0 when none needs review
  const { changeImpact } = await import('../../lib/impact.ts'), { impactLines } = await import('./impact-io.ts');
  const report = changeImpact({ refs: model.refs as unknown as Record<string, unknown>[], requirements: reqRows, links: linkRows, xrefs: xrefRows, epicOf: (k) => model.tickets.get(k)?.epic || undefined, consumers: (k) => model.cons.get(k) ?? [] }); // refs rows passed lib/schema's refs check on load; cons leaves ignored link kinds out
  const { ticketFactsOf } = await import('./tracker-obs.ts');
  const out = impactLines(report, ticketFactsOf(ctx, model, xrefRows, [...report.tickets.map((t) => t.key), ...report.downstream.map((d) => d.key)]), Boolean(args.values.verbose));
  for (const l of out.head) ctx.io.out(l);
  if (out.block.length) ctx.io.outBlock(out.block);
  for (const l of out.tail) ctx.io.out(l);
  // P0-5: a changed spec line no tracked requirement owns is listed, never silent
  const { untrackedSpecLines } = await import('../../lib/spec-untracked.ts'), { makeGit } = await import('../../lib/gitsafe.ts');
  // a line is owned when a requirement that some ticket satisfies names it: the report above covers those; a criterion no ticket cites has no ticket to name
  const cited = new Set(linkRows.filter((l) => l.rel === 'satisfies' && l.to_type === 'requirement' && typeof l.to === 'string').map((l) => l.to as string));
  const owned = new Map<string, Set<string>>(); // per spec file: `CA1` names a different criterion in every spec
  for (const r of reqRows) if (typeof r.id === 'string' && cited.has(r.id) && typeof r.source === 'string') { const f = r.source.split('#')[0] ?? '', set = owned.get(f) ?? new Set<string>(); for (const k of [r.id, r.ref]) if (typeof k === 'string' && k !== '') set.add(k); owned.set(f, set); }
  const files = [...new Set(reqRows.map((r) => (typeof r.source === 'string' ? r.source.split('#')[0] ?? '' : '')).filter((f) => f !== ''))];
  const untracked = untrackedSpecLines(makeGit(ctx.root), ref, files, owned);
  const shown = untracked.slice(0, 20).map((u) => `not tracked: ${ident(u.file, 200)}: ${ident(u.text, 160)}`);
  if (untracked.length > 20) shown.push(`not tracked: ... ${untracked.length - 20} more changed spec line(s)`);
  if (shown.length) ctx.io.outBlock(shown);
  ctx.io.data?.({ lines: [...lines, ...out.head, ...out.block, ...out.tail, ...shown], impact: out.data }, { next: [] }); // `lines` as without --impact, plus the new `impact` object
  return !report.stamped || report.tickets.length ? 1 : 0; // no stamp at all: the question cannot be answered, and an exit 0 would read as an all-clear
}
/** `record fingerprints --from-cache`: the tracker cache's status of each linked ticket goes into the fingerprint snapshot (a ticket's jira_status, the rows `record schedule tracker --status` writes), so a checkout without the cache agrees with the one that fetched. */
/** The tracker's newest status of each linked ticket goes into the plan's snapshot (a ticket's jira_status); a reopened ticket keeps the owner's word. Returns the number of tickets changed (the text is written). */
export function syncStatusFromTracker(ctx: Ctx): number {
  needBrain(ctx);
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Array<Record<string, unknown>>, updated = new Map<string, string>(), tracker = trackerStatuses(ctx, { updated }), reopened = reopenedAt(ctx), verified = verifiedAt(ctx), closedSt = closedStatuses(ctx.config());
  let changed = 0;
  const next = tickets.map((t) => {
    const key = String(t.key), s = tracker.get(key);
    if (s === undefined) return t;
    if (reopenStands(reopened.get(key), updated.get(key))) { // the owner reopened it after the tracker's last change: the snapshot stays open and no done marker closes it for the solver
      if (t.jira_status === 'To Do' && t.impl_status !== 'done') return t;
      changed++; const { impl_status: _gone, ...rest } = t; return { ...rest, jira_status: 'To Do' };
    }
    if (verified.has(key) && reopenStands(verified.get(key), updated.get(key)) && !closedSt.has(s)) { // the code was verified as built after the tracker's last change: the snapshot stays Done until the tracker catches up
      if (t.jira_status === 'Done') return t;
      changed++; return { ...t, jira_status: 'Done' };
    }
    if (t.jira_status === s) return t;
    changed++; return { ...t, jira_status: oneLine(s, 80) };
  });
  if (changed) store.writeChangedWithDelta([{ kind: 'ticket', rows: next, old: tickets }], undefined, { validate: true });
  return changed;
}
/** `record fingerprints --from-cache`: the tracker cache's status of each linked ticket goes into the fingerprint snapshot (a ticket's jira_status, the rows `record schedule tracker --status` writes), so a checkout without the cache agrees with the one that fetched. */
function fromCache(ctx: Ctx, args: Args<StaleValues & { reqs?: boolean; 'from-cache'?: boolean }>): number {
  if (args.positionals.length || args.values.reqs || args.values.jira !== undefined || args.values.ref !== undefined || args.values.full) throw usage('--from-cache takes no key and no other option');
  const changed = syncStatusFromTracker(ctx);
  ctx.io.out(`fingerprint snapshot: jira_status set from the tracker cache for ${changed} ticket(s)${changed ? '; run `plangraph maintain build`' : ''}`);
  return 0;
}
/** A status that says "not started": a `flow done` recorded with evidence outranks it (a snapshot that never moved is the usual way a built task stays open). */
const NOT_STARTED = new Set(['', 'to do', 'todo', 'open', 'backlog', 'new']);
/** `record fingerprints --from-flow`: a task whose newest flow event is `done` (recorded with evidence) and whose status is empty or not started gets jira_status Done in the snapshot, so status, forecast and the solver see it closed
 *  (a task no tracker knows can only be closed this way). A started or closed status is never overridden: the tracker keeps the word on those. */
export function syncStatusFromFlow(ctx: Ctx): number {
  needBrain(ctx);
  const last = new Map<string, string>();
  for (const e of readEvents(ctx.dir)) last.set(e.task, e.to); // sorted by (at, seq): the last write per task is its newest event
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Array<Record<string, unknown>>, closed = closedStatuses(ctx.config());
  let changed = 0;
  const done: string[] = [];
  const next = tickets.map((t) => {
    const key = String(t.key), cur = typeof t.jira_status === 'string' ? t.jira_status : '';
    if (last.get(key) !== 'done' || closed.has(cur) || !NOT_STARTED.has(cur.trim().toLowerCase())) return t;
    changed++; done.push(key); return { ...t, jira_status: 'Done' };
  });
  if (changed) { store.writeChangedWithDelta([{ kind: 'ticket', rows: next, old: tickets }], undefined, { validate: true }); const at = new Date().toISOString(); writeProofs(store, done.map((k) => ({ task: k, kind: 'flow_done' as const, at, reason: 'a flow done with evidence was recorded' }))); }
  return changed;
}
function fromFlow(ctx: Ctx, args: Args<StaleValues & { reqs?: boolean; 'from-cache'?: boolean; 'from-flow'?: boolean }>): number {
  if (args.positionals.length || args.values.reqs || args.values.jira !== undefined || args.values.ref !== undefined || args.values.full || args.values['from-cache']) throw usage('--from-flow takes no key and no other option');
  const changed = syncStatusFromFlow(ctx);
  ctx.io.out(`jira_status Done set from a recorded flow done for ${changed} ticket(s)${changed ? '; run `plangraph maintain build`' : ''}`);
  return 0;
}
/** `record reopen KEY... --reason TEXT [--undo]`: the tracker says Done but the work cannot be found (the code was searched for and is not there): the ticket is open in the plan, with the reason kept on the ticket,
 *  and no later tracker sync (`record schedule tracker --status`, `record fingerprints --from-cache`) puts Done back. `--undo` removes the reopening. The tracker itself is never written. */
/** Sets the given tickets open in the plan (or, with `undo`, removes the reopening), with the reason kept on the ticket and as a proof record. Throws a data error for a key the plan does not hold. */
export function applyReopen(ctx: Ctx, keys: readonly string[], reason: string, undo: boolean): void {
  needBrain(ctx);
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Array<Record<string, unknown>>, have = new Set(tickets.map((t) => String(t.key)));
  const missing = keys.filter((k) => !have.has(k));
  if (missing.length) throw dataError(`no such ticket: ${missing.map((k) => ident(k, 120)).join(', ')}`);
  const hit = new Set(keys);
  const next = tickets.map((t) => {
    if (!hit.has(String(t.key))) return t;
    if (undo) { const { reopened: _gone, ...rest } = t; return rest; }
    return { ...t, jira_status: 'To Do', reopened: `${reason} (${new Date().toISOString().slice(0, 10)})` };
  });
  store.writeChangedWithDelta([{ kind: 'ticket', rows: next, old: tickets }], undefined, { validate: true });
  const at = new Date().toISOString();
  writeProofs(store, keys.map((k) => ({ task: k, kind: undo ? 'reopen_undone' as const : 'reopened' as const, at, reason: undo ? 'reopening removed' : reason })));
}
async function reopen(ctx: Ctx, args: Args<{ reason?: string; undo?: boolean; unfound?: boolean; cascade?: boolean }>): Promise<number> {
  if (args.values.unfound) { // the Done tasks `check --done` calls not_found: no keys, no reason (it records its own)
    if (args.positionals.length || args.values.reason !== undefined || args.values.undo) throw usage('--unfound takes no key, no --reason and no --undo');
    return (await import('./check-done.ts')).reopenUnfound(ctx, args.values.cascade === true);
  }
  if (args.values.cascade) throw usage('--cascade goes with --unfound');
  const keys = args.positionals, reason = oneLine(args.values.reason ?? '', 300);
  if (!keys.length) throw usage('record reopen needs one or more ticket keys (or --unfound)');
  if (!args.values.undo && reason === '') throw usage('record reopen needs --reason TEXT: say what was searched and not found');
  applyReopen(ctx, keys, reason, args.values.undo === true);
  ctx.io.out(`${args.values.undo ? 'reopening removed for' : 'reopened'} ${keys.length} ticket(s); run \`plangraph maintain build\``);
  return 0;
}
/** `record verify KEY... --evidence TEXT [--undo]`: the code of these tasks was read and is built and merged, so they are Done in the plan whatever the tracker still says. The evidence is kept as a
 *  `code_verified` proof; until the tracker catches up (a later change to the issue wins) the status refresh keeps them Done, and `record tracker sync` moves the issue to Done. `--undo` writes a reopening instead. */
function verify(ctx: Ctx, args: Args<{ evidence?: string; undo?: boolean }>): number {
  const keys = args.positionals, evidence = oneLine(args.values.evidence ?? '', 300);
  if (!keys.length) throw usage('record verify needs one or more ticket keys');
  if (args.values.undo) { applyReopen(ctx, keys, 'the verification was withdrawn', false); ctx.io.out(`verification withdrawn for ${keys.length} ticket(s); run \`plangraph maintain build\``); return 0; }
  if (evidence === '') throw usage('record verify needs --evidence TEXT: say what was read and where it is merged');
  needBrain(ctx);
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Array<Record<string, unknown>>, have = new Set(tickets.map((t) => String(t.key)));
  const missing = keys.filter((k) => !have.has(k));
  if (missing.length) throw dataError(`no such ticket: ${missing.map((k) => ident(k, 120)).join(', ')}`);
  const hit = new Set(keys);
  const next = tickets.map((t) => { if (!hit.has(String(t.key))) return t; const { reopened: _gone, ...rest } = t; return { ...rest, jira_status: 'Done' }; });
  store.writeChangedWithDelta([{ kind: 'ticket', rows: next, old: tickets }], undefined, { validate: true });
  const at = new Date().toISOString();
  let commit: string | undefined; // the commit the code was read at: later commits to the task's files make the verification stale (`check --done -v`)
  try { const h = gitBytes(ctx.root, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 10000, stderr: 'ignore' }).toString('utf8').trim(); if (/^[0-9a-f]{7,64}$/.test(h)) commit = h; } catch { /* no repository or no commit: the verification carries no commit and is never called stale */ }
  writeProofs(store, keys.map((k) => ({ task: k, kind: 'code_verified' as const, at, reason: evidence, ...(commit ? { commit } : {}) })));
  ctx.io.out(`verified ${keys.length} ticket(s) as built; run \`plangraph maintain build\``);
  return 0;
}
async function refsUpdate(ctx: Ctx, args: Args<StaleValues & { reqs?: boolean; 'from-cache'?: boolean; 'from-flow'?: boolean }>): Promise<number> {
  if (args.values['from-flow']) return fromFlow(ctx, args);
  if (args.values['from-cache']) return fromCache(ctx, args);
  const keys = args.positionals.filter(isTicketKey);
  // keys given but none is a ticket key: an error with nothing written, never "all tickets" (an empty list means all only when no key was given)
  if (args.positionals.length && !keys.length) throw usage(noKeys(args.positionals.length));
  const { S, model, ref, deps, sopts, specsChanged } = await staleSetup(ctx, args);
  if (specsChanged.length) return specsChangedLines(ctx, specsChanged); // stamping now would record the old ids: nothing written
  let r: ReturnType<typeof S.refsUpdate>, commit: string;
  const reqsOnly = Boolean(args.values.reqs);
  try { commit = deps.commit(ref); r = S.refsUpdate(model, model.refs, deps, { ...sopts, commit }, keys.length ? keys : null, reqsOnly); } catch (e) { gitErrors(e, ctx); }
  if (reqsOnly) { // the requirement baseline alone: audit freshness untouched, an existing stamp never overwritten
    if (r.stamped.length) openStore(ctx).writeKind('ref', r.rows, { precheck: true });
    const had = (model.refs ?? []).filter((x) => (x as { fp_reqs?: unknown }).fp_reqs !== undefined).length;
    ctx.io.out(`criteria stamp added to ${r.stamped.length} ticket(s) at ${oneLine(commit, 64)} (ref ${oneLine(ref, 200)}), ${had} already stamped; audit freshness unchanged${r.stamped.length ? '; run `plangraph maintain build`' : ''}`);
    if (r.skipped.length) ctx.io.out(`no refs row: ${r.skipped.slice(0, 20).map((x) => oneLine(x, 80)).join(' ')}${r.skipped.length > 20 ? ` +${r.skipped.length - 20} more` : ''}`);
    return 0;
  }
  openStore(ctx).writeKind('ref', r.rows, { precheck: true });
  const first = r.stamped.length; // rows stamped before 2.4.0 that only got their first criteria stamp (nothing else in them changed)
  ctx.io.out(`refs.jsonl updated for ${r.updated?.length ?? keys.length ?? '?'} tickets at ${oneLine(commit, 64)} (ref ${oneLine(ref, 200)})${first ? `, criteria stamp added to ${first} more` : ''}; run \`plangraph maintain build\``);
  return 0;
}

// ---- Jira (read-only) ----
/** The tenant decision of this project: throws bad_config for an unknown auth.mode before any credential helper runs. The Trust it mints is
 * what every networked tracker member requires. */
async function jiraTrust(ctx: Ctx): Promise<{ cfg: JiraSettings; trust: Trust; notes: string[] }> {
  const T = await import('../jira-tenant.ts');
  const committed = ctx.config().jira as JiraSettings | undefined; // config.json's jira block: PlanConfig does not type it (concern)
  try { const t = T.resolveTenant(committed, ctx.root, ctx.env); return { cfg: t.jira, trust: t.trust, notes: [T.sourceLine(t)].filter((l): l is string => l !== null) }; } catch (e) { return jiraErrors(e); }
}
/** A file the user named as output (snapshot, text dir): written atomically, a symlink refused; not confined to the repository. Mode 0600:
 * Jira data stays private to the user on a shared host. */
function writeOutput(file: string, text: string): void {
  try { writeAtomicSafe(file, text, { mode: 0o600 }); } catch (e) { refuseWrite(e); }
}
function readSnapshotText(file: string): string {
  try { return readCapped(file, MAX_DATA); } catch { throw dataError(`cannot read the snapshot ${oneLine(path.basename(file), 80)}`, 'check the --out path'); }
}
async function jiraPull(ctx: Ctx, args: Args<{ out?: string; full?: boolean }>): Promise<number> {
  const out = args.values.out, full = Boolean(args.values.full);
  if (!out) throw usage('needs --out <file.jsonl>');
  const { cfg, trust, notes } = await jiraTrust(ctx), tracker = ctx.tracker();
  for (const l of notes) ctx.io.out(l); // which source decides the site and query of this pull, and an old registry entry that is not read
  let previous = null;
  if (!full && fs.existsSync(out)) { try { previous = parseSnapshotJsonl(readSnapshotText(out)); } catch { previous = null; } }
  let r: Awaited<ReturnType<typeof tracker.pull>>;
  try { r = await tracker.pull(trust, { jql: cfg.jql, previous, full, sprintField: cfg.sprint_field, fullReconcileEvery: cfg.full_reconcile_every } as PullOptions); } catch (e) { jiraErrors(e); } // pull destructures with defaults, so an undefined sprintField or fullReconcileEvery acts as an absent one
  ctx.io.out(r.summary);
  if (!r.ok) return 2; // never write a partial snapshot
  writeOutput(out, snapshotToJsonl(r.snapshot));
  // what the snapshot keeps, so nobody reads a missing sprint or story point as "none": those come from `ingest fetch` (cache/jira.jsonl)
  const named = (ctx.config().jira as { tenant?: unknown } | undefined)?.tenant, label = typeof named === 'string' && (await import('../jira-tenant.ts')).isAliasName(named) ? named : 'ALIAS';
  const savedLine = `plangraph ingest saved --sys jira ${oneLine(out, 200)} --tenant ${label} merges this snapshot into that cache: the status, summary, assignee and links it holds replace the cached ones, the sprint and story points it does not hold stay as ingest fetch stored them (${label === 'ALIAS' ? 'use the alias jira.tenant names, so the issues stay one observation' : `jira.tenant names ${label}, the label ingest fetch files under`})`;
  const sprints = r.snapshot.issues.some((i) => i.sprint !== undefined), points = r.snapshot.issues.some((i) => i.story_points !== undefined);
  ctx.io.out(`snapshot fields: key, summary, status, assignee, updated, resolutiondate, issuelinks${sprints ? ', sprint' : ''}${points ? ', story points' : ''}${sprints && points ? '' : `; ${[sprints ? '' : 'sprint', points ? '' : 'story points'].filter(Boolean).join(' and ')} come from plangraph ingest fetch (cache/jira.jsonl)`}; ${savedLine}`);
  return 0;
}
async function jiraImport(ctx: Ctx, args: Args<{ out?: string }>): Promise<number> {
  const out = args.values.out, files = args.positionals;
  if (!files.length || !out) throw usage('usage: plangraph ingest jira import FILE... --out snapshot.jsonl');
  try {
    let snap = fs.existsSync(out) ? parseSnapshotJsonl(readSnapshotText(out)) : null, imported = 0, dropped = 0; const changed = new Set<string>();
    for (const f of files) {
      const input = readJiraInput(f, MAX_DATA, 'issue file'), shot = input !== null && typeof input === 'object' && !Array.isArray(input) && (input as { schema?: unknown }).schema === 1 && 'meta' in input; // the snapshot `ingest jira pull --out` writes is a valid input
      const r = shot ? ctx.tracker().importSnapshot(snap, input as { issues?: unknown }, { now: ctx.now }) : ctx.tracker().importIssues(snap, input as RawImport, { sprintField: ((ctx.config().jira as JiraSettings | undefined)?.sprint_field), now: ctx.now }); // the importer tests every field; jira block as above; no tenant (and no auth.mode check) is needed offline
      snap = r.snapshot; imported += r.imported; dropped += r.dropped; for (const k of r.changedKeys) changed.add(k);
    }
    writeOutput(out, snapshotToJsonl((snap as Snapshot))); // files is not empty (checked above), so the loop set snap
    ctx.io.out(`imported ${imported} issue(s) from ${files.length} file(s) (changed ${changed.size}, dropped ${dropped}); snapshot now ${(snap as Snapshot).issues.length} issues, ${(snap as Snapshot).meta.complete === true ? 'complete' : 'partial'}`); // set by the loop, as above
  } catch (e) { jiraErrors(e); }
  return 0;
}
async function jiraText(ctx: Ctx, args: Args<{ out?: string; 'from-json'?: string }>): Promise<number> {
  const out = args.values.out, from = args.values['from-json'];
  const keys = args.positionals.filter((a) => KEY_RE.test(a));
  if (!keys.length || !out) throw usage('usage: plangraph ingest jira text KEY... --out DIR [--from-json FILE]');
  try {
    if (from !== undefined) {
      const snap = (() => { try { return parseSnapshotJsonl(readSnapshotText(from)); } catch { return null; } })(); // the file `ingest jira import --out` writes (JSONL, line 1 {schema, meta})
      // one answer for both inputs: a key the export does not hold has no text to write (nothing written for it, named after the run); none held is a negative answer
      const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
      let issueOf: (k: string) => unknown;
      if (snap) {
        issueOf = (k) => { const i = snap.issues.find((x) => x.key === k); return i ? { fields: { summary: i.summary, status: { name: i.status }, updated: i.updated } } : undefined; }; // a snapshot keeps no description or comments
      } else {
        const j = readJsonInput(from, 'issue file', undefined, { expect: 'expected the Jira issue JSON (one issue, an array, or {KEY: issue}) or the snapshot written by `plangraph ingest jira import --out FILE`' }) as Record<string, unknown> | null;
        // the export is a map KEY -> issue, a list of issues (an array, {issues:[..]}, the connector's {issues:{nodes:[..]}}, {nodes:[..]}) or one issue (`fields`, and a
        // `key` when it names itself)
        const iss = isObj(j?.issues) ? (j.issues as Record<string, unknown>).nodes : j?.issues;
        const rows = [Array.isArray(j) ? j : null, Array.isArray(iss) ? iss : null, Array.isArray(j?.nodes) ? j.nodes : null].find((x): x is unknown[] => x !== null);
        issueOf = (k) => {
          if (isObj(j) && Object.hasOwn(j, k)) return j[k];
          if (rows) return rows.find((r) => isObj(r) && r.key === k);
          return isObj(j) && 'fields' in j && (typeof j.key !== 'string' || j.key === k) ? j : undefined;
        };
      }
      const found = keys.filter((k) => issueOf(k) !== undefined), missing = keys.filter((k) => issueOf(k) === undefined);
      if (found.length) fs.mkdirSync(out, { recursive: true });
      for (const k of found) writeOutput(path.join(out, `${k}.txt`), ctx.tracker().renderIssue(k, issueOf(k) as RawIssue)); // an object: checked in issueOf; renderIssue tests every field
      if (found.length) ctx.io.out(`wrote ${found.length} files`);
      if (missing.length) ctx.io.out(`not found in the export, nothing written: ${missing.map((k) => oneLine(k, 60)).join(', ')}`);
      return found.length ? 0 : 1;
    }
    fs.mkdirSync(out, { recursive: true });
    const { trust } = await jiraTrust(ctx);
    for (const k of keys) {
      let text: string;
      try { text = await ctx.tracker().fetchIssueText(trust, k); } catch (e) { if (e instanceof Error && e.name === 'JiraError' && (e as { code?: unknown }).code === 'not_found') throw dataError(`issue ${oneLine(k, 60)} not found: Jira answered 404 (no such issue, or this account cannot see it)`, 'check the key'); throw e; }
      writeOutput(path.join(out, `${k}.txt`), text);
    }
  } catch (e) { jiraErrors(e); }
  ctx.io.out(`wrote ${keys.length} files to ${oneLine(out, 200)}`);
  return 0;
}

// ---- audit preparation: bundles and units, so agents read one prepared file instead of exploring ----
// Bounds per ticket: summary 300 chars, 50 findings of 500 chars, plan sections 20000 chars each, 50 file names, Jira text 32000 chars
// (read capped at 1 MiB). A bundle on stdout takes at most 100 keys (`plangraph maintain units` writes larger sets to files).
const isLink = (f: string): boolean => { try { return fs.lstatSync(f).isSymbolicLink(); } catch { return false; } };
const MAX_TEXT = 1024 * 1024, MAX_BUNDLE_KEYS = 100, MAX_FINDINGS = 50, MAX_FILES = 50, PLAN_CHARS = 20000, JIRA_CHARS = 32000;
async function bundler(ctx: Ctx, args: Args<{ ref?: string; text?: string }>): Promise<(key: string) => string> {
  const { compileHeading } = await import('../../lib/gitsafe.ts'), { planSection, DEFAULT_HEADING } = await import('../../lib/stale.ts');
  const d = ctx.db(), heading = (ctx.config().ref_heading || DEFAULT_HEADING) as string, textDir = args.values.text; // config text: compileHeading below refuses a non-string
  let ref: string;
  try { ref = checkRef(args.values.ref ?? 'HEAD'); compileHeading(heading); } catch (e) { gitErrors(e, ctx); }
  const shownRef = oneLine(ref, 200), w = (x: unknown, n = 60) => oneLine(x, n);
  return (key: string) => {
    const k = oneLine(key, 120); // keys can come from data (units --stale): one sanitized line in every header
    const t = d.get('SELECT * FROM ticket WHERE key=?', key) as Record<string, unknown> | undefined; if (!t) return `# ${k}: not in the plan\n`; // row or none; read through w() and oneLine()
    const s = d.get(`SELECT owner,sprint FROM schedule WHERE ${CUR} AND key=?`, key) as { owner: unknown; sprint: unknown } | undefined; // the columns this SELECT names
    let md = `\n\n=============== TICKET ${k} | ${w(t.sp, 20)} SP | plan ${s ? `S${s.sprint} ${w(s.owner)}` : 'n/a'} | earlier verdict ${w(t.verdict, 40)}\n`;
    const needs = d.all(`SELECT e.producer,e.kind,s.sprint,s.owner FROM edge e LEFT JOIN schedule s ON s.key=e.producer AND s.${CUR} WHERE e.consumer=? ORDER BY s.sprint`, key) as Array<Record<string, unknown>>; // the columns this SELECT names
    md += `Needs (producer, plan position, kind): ${needs.map((n) => `${w(n.producer, 120)} S${n.sprint}/${w(n.owner)}[${w(n.kind, 40)}]`).join('; ') || 'none'}\n`;
    const fs_ = d.all('SELECT kind,text FROM finding WHERE key=?', key) as Array<{ kind: unknown; text: unknown }>; // the columns this SELECT names
    const lines = [`Summary: ${oneLine(t.summary ?? '', 300)}`, ...fs_.slice(0, MAX_FINDINGS).map((f) => `Finding [${w(f.kind, 40)}]: ${oneLine(f.text, 500)}`)];
    md += `${fenceLines(`ticket:${key}`, lines)}\n`;
    if (fs_.length > MAX_FINDINGS) md += `... ${fs_.length - MAX_FINDINGS} more findings (plangraph status --findings KIND)\n`;
    const r = d.get('SELECT * FROM ref WHERE key=?', key) as { plans: string; files: string } | undefined; // build stores both as JSON text (PREP)
    if (r) {
      for (const p of JSON.parse(r.plans) as Array<{ plan?: unknown; task?: unknown }>) { // unchecked: iterated without Array.isArray (pre-existing)
        const label = `${w(p.plan, 200)} task ${w(p.task, 40)}`;
        try {
          const text = ctx.git('show', '--end-of-options', `${ref}:${checkRepoPath(p.plan)}`);
          const sec = planSection(text, p.task, heading);
          md += `\n--- PLAN ${label} ---\n${sec ? fence('plan', sec, { src: `plan:${p.plan}`, max: PLAN_CHARS }) : '(section not found)'}\n`;
        } catch { md += `\n--- PLAN ${label}: file not readable at ${shownRef} ---\n`; }
      }
      const files = Object.keys(JSON.parse(r.files));
      if (files.length) md += `\nFiles it modifies: ${files.slice(0, MAX_FILES).map((f) => w(f, 200)).join(', ')}${files.length > MAX_FILES ? ` (+${files.length - MAX_FILES} more)` : ''}\n`;
    }
    if (textDir !== undefined && KEY_RE.test(key)) { // a key from data never builds a path; the file must stay inside --text
      const f = path.join(textDir, `${key}.txt`);
      if (fs.existsSync(f) || isLink(f)) {
        let txt = null; try { assertInside(textDir, f); txt = readCapped(f, MAX_TEXT); } catch { /* reported below */ }
        md += txt === null ? `\n--- JIRA TEXT ${k}: not readable (not a regular file, or over 1 MiB) ---\n` : `\n--- JIRA TEXT ${k} ---\n${fence('jira', txt, { src: `jira:${key}`, max: JIRA_CHARS })}\n`;
      }
    }
    return md;
  };
}
const noKeys = (given: number): string => given ? `none of the ${given} given keys is a ticket key (a Jira key such as ABC-123 or an sp: key such as sp:SLUG/2)` : 'no ticket keys: name them as arguments or with --keys A,B (a Jira key such as ABC-123 or an sp: key such as sp:SLUG/2)';
async function bundle(ctx: Ctx, args: Args<{ ref?: string; text?: string }>): Promise<number> {
  const keys = [...new Set(args.positionals.filter(isTicketKey))];
  if (!keys.length) throw usage(noKeys(args.positionals.length));
  if (keys.length > MAX_BUNDLE_KEYS) throw usage(`bundle takes at most ${MAX_BUNDLE_KEYS} keys (got ${keys.length}); use \`plangraph maintain units\` for larger sets`);
  const text = await bundler(ctx, args);
  ctx.io.raw(keys.map(text).join('')); // prepared text, bounded per ticket and by the key cap; not cut by the 40-line output bound
  return 0;
}
async function units(ctx: Ctx, args: Args<StaleValues & { keys?: string; 'keys-file'?: string; stale?: boolean; 'open-producers'?: boolean; size?: number; text?: string; out?: string; 'tokens-per-unit'?: number }>): Promise<number> {
  const v = args.values; let keys: string[] = [], staleCount = -1; // staleCount: the full stale set, set only when --open-producers narrowed it
  if (v['open-producers'] && !v.stale) throw usage('--open-producers narrows the --stale set: add --stale');
  if (v.keys !== undefined) keys = v.keys.split(',').map((x: string) => x.trim()).filter(Boolean);
  else if (v['keys-file'] !== undefined) {
    let raw: string; try { raw = readCapped(v['keys-file'], MAX_DATA); } catch { throw dataError(`cannot read ${sanitizeText(path.basename(v['keys-file']), { max: 80 })}`, 'check the --keys-file path'); }
    keys = raw.split(/\s+/).filter(Boolean);
  } else if (v.stale) {
    const { S, model, jira, deps, sopts, specsChanged, edits } = await staleSetup(ctx, args);
    if (specsChanged.length) return specsChangedLines(ctx, specsChanged); // not "0 tickets -> 0 units": the criteria cannot be compared, so no set of stale tickets can be told (nothing written)
    try {
      const res = S.computeStale(model, model.refs, deps, sopts);
      const done = new Set(jira ? Object.keys(jira).filter((k) => (jira[k] as JiraSnapEntry).status === 'Done') : []); // k comes from Object.keys(jira)
      keys = S.staleKeys(res, done).sort();
    } catch (e) { gitErrors(e, ctx); }
    const why = keys.length === 0 ? noStampLine(edits) : null;
    if (why !== null) { ctx.io.out(why); return 1; } // not "0 tickets -> 0 units": the question could not be answered (nothing written)
    if (v['open-producers']) { // keep the tickets with at least one producer that is not done (doneIn: the one definition of done); a producer outside the plan never blocks (as blockersOf)
      const { doneIn, modelSource } = await import('../../lib/graph/blockers.ts'), { closedStatuses } = await import('../../lib/frozen.ts');
      const src = modelSource(model), closed = closedStatuses(model.config), statuses = (jira ?? Object.fromEntries([...effectiveStatuses(ctx)].filter(([, e]) => e.status !== '').map(([k, e]) => [k, { status: e.status }]))) as Record<string, { status?: unknown }>; // the snapshot's status wins over the stored one, as in blockersOf; without a snapshot the one definition of done (lib/done.ts) stands in for it
      staleCount = keys.length;
      const finished = (p: string): boolean => { const t = src.ticket(p); if (t === null) return true; if (doneIn(src, p, { statuses: statuses ?? null, closed }) !== null) return true; const st = statuses && Object.hasOwn(statuses, p) ? statuses[p]?.status : t.jira_status; return typeof st === 'string' && closed.has(st); }; // a plan task is also finished when its linked tracker ticket is closed (doneIn judges a plan task by impl_status alone)
      keys = keys.filter((k) => (model.prods.get(k) ?? []).some((p) => !finished(p)));
    }
  } else throw usage('give --keys, --keys-file or --stale');
  const given = keys.length;
  keys = keys.filter(isTicketKey); // ticket keys only, as bundle: a key from data or a file never becomes a path
  if (given && !keys.length) throw usage(noKeys(given)); // all rejected: say why; nothing selected (nothing stale) is an honest 0
  const out = v.out; if (!out) throw usage('--out <dir> is required');
  const text = await bundler(ctx, args);
  fs.mkdirSync(out, { recursive: true });
  const size = v.size ?? 5, list = ([] as Array<{ id: string; keys: string[] }>); // an empty list of this element type
  for (let i = 0; i < keys.length; i += size) {
    const id = `u${String(list.length + 1).padStart(3, '0')}`, g = keys.slice(i, i + size);
    writeOutput(path.join(out, `${id}.md`), guardOutput(`# Unit ${id}: tickets to audit\n${g.map(text).join('')}`)); // a file agents read
    writeOutput(path.join(out, `${id}.in.json`), JSON.stringify(g)); list.push({ id, keys: g });
  }
  writeOutput(path.join(out, 'units.json'), JSON.stringify(list));
  const per = v['tokens-per-unit'] ?? 130000;
  if (staleCount >= 0) ctx.io.out(`${keys.length} of ${staleCount} stale tickets have an open producer: ${list.length} units`);
  ctx.io.out(`${keys.length} tickets -> ${list.length} units in ${oneLine(out, 200)}. Cost preview: ${list.length} units x ${per.toLocaleString()} tokens (measured on a large project) = about ${(list.length * per / 1e6).toFixed(1)} million tokens. Nothing was sent anywhere.${list.length === 0 ? ' Nothing was selected: no ticket is stale (plangraph check --stale says what is checked), or --keys named none.' : ''}`);
  return 0;
}

const B = { type: 'boolean' }, S = { type: 'string' };
export const commands: CommandMap = {
  stale: { run: stale, positionals: [0, 0], options: { ref: S, jira: S, list: B, full: B, impact: B }, summary: 'which verdicts no longer match their inputs (plan text, files, Jira, links, rules)' },
  'record reopen': { run: reopen as never, positionals: [0, Infinity], writes: 'text', guard: 'strict', options: { reason: S, undo: B, unfound: B, cascade: B }, summary: 'KEY... --reason TEXT [--undo] | --unfound [--cascade]: a ticket the tracker calls Done whose work cannot be found stays open in the plan, with the reason kept; tracker syncs do not put Done back; nothing is written to the tracker' },
  'record verify': { run: verify as never, positionals: [1, Infinity], writes: 'text', guard: 'strict', options: { evidence: S, undo: B }, summary: 'KEY... --evidence TEXT [--undo]: tasks whose code was read and is built and merged are Done in the plan; the tracker is moved by record tracker sync' },
  'record fingerprints': { run: refsUpdate, positionals: [0, Infinity], writes: 'text', guard: 'strict', options: { ref: S, jira: S, full: B, reqs: B, 'from-cache': B, 'from-flow': B }, summary: 'record fresh input fingerprints in refs.jsonl (all tickets, or the keys given); --reqs: only the criteria stamp on rows without one; --from-cache: tracker cache statuses into the snapshot; --from-flow: a recorded `flow done` closes a task whose status is empty or not started' },
  units: { run: units, positionals: [0, 0], writes: 'file', options: { keys: S, 'keys-file': S, stale: B, 'open-producers': B, jira: S, ref: S, full: B, size: { type: 'integer', min: 1, max: 1000 }, text: S, out: S, 'tokens-per-unit': { type: 'integer', min: 0, max: 100000000 } }, summary: 'audit units (bundles plus input lists) for agents' },
  bundle: { run: bundle, positionals: [0, Infinity], guard: 'none', options: { ref: S, text: S }, summary: 'one ticket per section: row, plan task text, needs with positions, findings, Jira text' },
  'ingest jira pull': { run: jiraPull, positionals: [0, 0], writes: 'file', guard: 'none', options: { out: S, full: B }, summary: 'read-only Jira snapshot (delta by default; credentials from env, 1Password or keychain)' },
  'ingest jira text': { run: jiraText, positionals: [0, Infinity], writes: 'file', guard: 'none', options: { out: S, 'from-json': S }, summary: 'full description and comments of tickets as text files (read-only)' },
  'ingest jira import': { run: jiraImport, positionals: [0, Infinity], writes: 'file', guard: 'none', options: { out: S }, summary: 'merge issue JSON fetched elsewhere into a snapshot (no credentials, no network)' },
};
