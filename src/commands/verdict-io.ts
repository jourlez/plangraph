// plangraph record verdict CRITERION met|partial|missing|unverified [--file F[:L|:A-B][,F2...]] [--test T[,T2...]] --by REVIEWER [--note TEXT]
// plangraph status --verdicts (impl key `verdict table`): verdict counts per spec.
// Records what a reviewer reports and nothing else: no model call, no judgement. One append-only evidence node per verdict
// (nodes/evidence/..., kind `verdict`, linked to the criterion by `evidences`), written in one transaction under the store lock. The same
// verdict again (the reviewer's latest for that criterion, same status, file, test and note) writes nothing. Free text is fenced when printed.
import fs from 'node:fs';
import path from 'node:path';
import { oneLine, fenceInline } from '../../lib/sanitize.ts';
import { assertInside } from '../../lib/fsafe.ts';
import { readNodes, withNodes } from '../../lib/store2/nodes.ts';
import { refuseWrite } from '../../lib/planstore.ts';
import { cleanReviewer, countBySpec, splitRefs, foldAll, foldCriterion, NOTE_MAX, parseRepoRef, resolveCriterion, reviewerKey, scanVerdicts, verdictId, VERDICT_STATUSES } from '../../lib/flow/verdict.ts';
import { VERDICT_KIND } from '../../lib/flow/verdict-store.ts';
import type { VerdictRow, VerdictStatus } from '../../lib/flow/verdict.ts';
import { usage, dataError, fenceBlock } from './shared.ts';
import { PlangraphError } from '../errors.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

/** A repository path confined to `root`: no `..`, not absolute (parseRepoRef), and no symlink on the way, whether the target exists or not.
 * `mustExist` also requires a regular file. Returns the normalized `path[:line]` text. */
function confined(ctx: Ctx, raw: string, flag: string, mustExist: boolean): string {
  const p = parseRepoRef(raw);
  if ('error' in p) throw usage(`${flag}: ${p.error}`);
  const abs = path.resolve(ctx.root, p.path);
  let real: string;
  try { real = assertInside(ctx.root, abs); } catch { throw dataError(`${flag} ${oneLine(p.path, 120)} is outside the repository or goes through a symlink`); }
  const expected = path.join(fs.realpathSync.native(ctx.root), ...p.path.split('/'));
  if (real !== expected) {
    // a case-insensitive file system gives the real spelling back: the path typed in another case is not found as typed, it is not a symlink
    if (real.toLowerCase() === expected.toLowerCase()) throw dataError(`${flag} ${oneLine(p.path, 120)} not found as typed (the case differs from the file on disk)`, 'write the path exactly as the repository spells it');
    throw dataError(`${flag} ${oneLine(p.path, 120)} goes through a symlink`);
  }
  let st: fs.Stats | null = null;
  try { st = fs.lstatSync(abs); } catch { st = null; }
  if (st && st.isSymbolicLink()) throw dataError(`${flag} ${oneLine(p.path, 120)} is a symlink`);
  if (mustExist && !(st && st.isFile())) throw dataError(`${flag} ${oneLine(p.path, 120)} is not a file in the repository`, `the file must exist unless the verdict is missing`);
  return p.line === undefined ? p.path : p.lineEnd === undefined ? `${p.path}:${p.line}` : `${p.path}:${p.line}-${p.lineEnd}`;
}

/** One or several `F[:L]` / `F[:A-B]` values (comma or semicolon separated, at most 5), each confined to the repository; stored joined with `; `. A value that names one existing file (even with a comma in its name) is that one file. */
function confinedList(ctx: Ctx, raw: string, flag: string, mustExist: boolean): string {
  const s = splitRefs(raw, (whole) => { try { confined(ctx, whole, flag, true); return true; } catch { return false; } });
  if ('error' in s) throw usage(`${flag}: ${s.error}`);
  return s.parts.map((x) => confined(ctx, x, flag, mustExist)).join('; ');
}

const STANCE_MAX = 8, REVIEWER_SHOW = 40;
function stanceLines(f: ReturnType<typeof foldCriterion>): string[] {
  return f.stances.slice(0, STANCE_MAX).map((s) => `${fenceInline(s.by, REVIEWER_SHOW)} ${s.status}${s.status === 'met' && !s.test ? ' (no test)' : ''}`);
}
type V = { file?: string; test?: string; by?: string; note?: string };
function record(ctx: Ctx, args: Args<V>): number {
  const [input, status] = args.positionals as [string, string];
  if (!(VERDICT_STATUSES as readonly string[]).includes(status)) throw usage(`the verdict must be one of ${VERDICT_STATUSES.join(', ')}`);
  const v = status as VerdictStatus, { file, test, by: rawBy, note: rawNote } = args.values;
  if (rawBy === undefined || rawBy === '') throw usage('record verdict needs --by REVIEWER (a label, not an identity)');
  const cleaned = cleanReviewer(rawBy);
  if ('error' in cleaned) throw usage(cleaned.error);
  const by = cleaned.ok;
  const noFile = file === undefined || file === '';
  if (noFile && (v === 'met' || v === 'partial')) throw usage(`record verdict ${v} needs --file F[:LINE|:A-B], the file the verdict is about (--file is optional for missing and unverified)`);
  const note = (rawNote === undefined ? '' : oneLine(rawNote, NOTE_MAX)) || undefined; // a blank note is no note
  const fileText = noFile ? undefined : confinedList(ctx, file as string, '--file', v !== 'missing'), testText = test === undefined || test === '' ? undefined : confinedList(ctx, test, '--test', v !== 'missing');
  const reqs = readNodes(ctx.dir, 'requirement').nodes.map((n) => ({ id: n.id, ...(typeof n.ref === 'string' ? { ref: n.ref } : {}), ...(typeof n.source === 'string' ? { source: n.source } : {}) }));
  const r = resolveCriterion(reqs, input);
  if ('error' in r) {
    if (r.error === 'ambiguous') throw dataError(`${fenceInline(input, 80)} names more than one criterion: ${r.candidates.map((c) => fenceInline(c, 120)).join('; ')}`, 'name it as STEM:REF or by its node id');
    throw dataError(`no criterion ${fenceInline(input, 80)}`, 'run `plangraph ingest requirements SPEC.md` (the spec file that holds the criterion) to read its criteria');
  }
  const criterion = r.id;
  let written = false, damaged = 0, folded!: ReturnType<typeof foldCriterion>;
  try {
    withNodes(ctx.dir, (t) => {
      const scan = scanVerdicts(t.read(VERDICT_KIND)), key = reviewerKey(by), unreadable = readNodes(ctx.dir, VERDICT_KIND).problems.length;
      damaged = scan.dropped.length + unreadable;
      // a damaged node may be this reviewer's newest verdict: writing now could let an older one count again, so nothing is written
      const theirs = scan.dropped.filter((d) => d.by === undefined || reviewerKey(d.by) === key).length + unreadable;
      if (theirs) throw dataError(`${theirs} damaged verdict node${theirs === 1 ? '' : 's'} may be this reviewer's latest verdict: nothing written`, 'plangraph check names the files; repair or remove them first');
      const mine = scan.rows.filter((x) => x.criterion === criterion);
      const own = mine.filter((x) => reviewerKey(x.by) === key), last = own.reduce<VerdictRow | null>((a, x) => (a === null || x.n > a.n ? x : a), null);
      const same = last !== null && last.status === v && last.file === fileText && last.test === testText && last.note === note;
      const rows = mine;
      if (!same) {
        const n = (last?.n ?? 0) + 1, row = { criterion, by, n, status: v, ...(fileText ? { file: fileText } : {}), ...(testText ? { test: testText } : {}), ...(note ? { note } : {}) };
        const id = verdictId(row);
        t.write(VERDICT_KIND, { id, kind: 'verdict', ...row, at: ctx.now().toISOString(), links: [{ rel: 'evidences', to: criterion, to_type: 'requirement' }] });
        rows.push({ id, ...row });
        written = true;
      }
      folded = foldCriterion(rows);
    });
  } catch (e) { if (e instanceof PlangraphError) throw e; refuseWrite(e); }
  const shown = `${fenceInline(input, 80)} ${v} by ${fenceInline(by, REVIEWER_SHOW)}`;
  ctx.io.data?.({ criterion, status: v, by, written, state: folded.label, reviewers: folded.stances, ...(damaged ? { damaged } : {}) }, { next: [] });
  ctx.io.out(`${written ? 'recorded' : 'unchanged'} ${shown}`);
  ctx.io.out(`criterion is now ${folded.label}${folded.stances.length ? `: ${stanceLines(folded).join(', ')}` : ''}`);
  if (fileText) ctx.io.out(`file: ${fenceInline(fileText, 400)}`);
  if (testText) ctx.io.out(`test: ${fenceInline(testText, 400)}`);
  if (damaged) ctx.io.out(`damaged verdict nodes: ${damaged}`);
  if (note) ctx.io.outBlock(fenceBlock('verdict-note', [oneLine(note, NOTE_MAX)]));
  return 0;
}

const COLS = ['spec', 'criteria', 'met', 'partial', 'missing', 'unverified', 'disputed', 'not reviewed'] as const;
const SHOWN = 60, DISPUTED_SHOWN = 20;
function table(ctx: Ctx, args: Args): number {
  const nodes = readNodes(ctx.dir, 'requirement').nodes, asReq = (n: (typeof nodes)[number]) => ({ id: n.id, ...(typeof n.ref === 'string' ? { ref: n.ref } : {}), ...(typeof n.source === 'string' ? { source: n.source } : {}) });
  const reqs = nodes.map(asReq), criteria = nodes.filter((n) => n.scope !== 'cross-cutting').map(asReq); // cross-cutting rules are not criteria, as in ingest trace
  const read = readNodes(ctx.dir, VERDICT_KIND), scan = scanVerdicts(read.nodes), rows = scan.rows, folded = foldAll(rows), counts = countBySpec(criteria, folded);
  const known = new Set(reqs.map((q) => q.id)), orphaned = rows.filter((r) => !known.has(r.criterion)).length, damaged = scan.dropped.length + read.problems.length;
  const disputed = reqs.filter((q) => folded.get(q.id)?.state === 'disputed').map((q) => ({ id: q.id, ref: q.ref ?? '', reviewers: (folded.get(q.id) as ReturnType<typeof foldCriterion>).stances }));
  ctx.io.data?.({ specs: counts, disputed: disputed.map((d) => ({ criterion: d.id, reviewers: d.reviewers })), orphaned, damaged }, { next: [] });
  const tail = (): void => { if (orphaned) ctx.io.out(`orphaned verdicts: ${orphaned} (their criterion no longer exists)`); if (damaged) ctx.io.out(`damaged verdict nodes: ${damaged}`); };
  if (!counts.length) { ctx.io.out('no criterion'); tail(); return 0; }
  const cap = args.values.verbose ? counts.length : SHOWN, cell = (c: (typeof counts)[number]): string[] => [oneLine(c.spec, 60), c.criteria, c.met, c.partial, c.missing, c.unverified, c.disputed, c.notReviewed].map(String);
  ctx.io.out(COLS.join(' | '));
  for (const c of counts.slice(0, cap)) ctx.io.out(cell(c).join(' | '));
  if (counts.length > cap) ctx.io.out(`omitted ${counts.length - cap} specs, -v lifts the cap`);
  const total = counts.reduce((a, c) => ({ criteria: a.criteria + c.criteria, noTest: a.noTest + c.metNoTest }), { criteria: 0, noTest: 0 });
  ctx.io.out(`criteria ${total.criteria}; met without a test ${total.noTest}; met needs two different reviewers`);
  if (disputed.length) {
    ctx.io.out('disputed:');
    const lines = disputed.slice(0, DISPUTED_SHOWN).map((d) => `${oneLine(d.ref, 40)} ${d.reviewers.slice(0, STANCE_MAX).map((s) => `${oneLine(s.by, REVIEWER_SHOW)} ${s.status}`).join(', ')}`);
    ctx.io.outBlock(fenceBlock('verdict-disputed', lines));
    if (disputed.length > DISPUTED_SHOWN) ctx.io.out(`omitted ${disputed.length - DISPUTED_SHOWN} more disputed`);
  }
  tail();
  return 0;
}

export const commands: CommandMap = {
  'record verdict': {
    run: record as never, positionals: [2, 2], writes: 'text', guard: 'strict',
    options: { file: { type: 'string' }, test: { type: 'string' }, by: { type: 'string' }, note: { type: 'string' } },
    summary: 'CRITERION met|partial|missing|unverified [--file F[:L|:A-B]] [--test T] --by REVIEWER [--note TEXT]: record what a reviewer reports about one criterion; --file (F[:LINE|:A-B]; up to 5 values separated by "; " or ", ", or bare ; or , when no value has a space; a value that names one existing file is that file; same for --test) is required for met and partial only (append-only; met counts after two different reviewers; no model call)',
  },
  'verdict table': {
    run: table as never, positionals: [0, 0], writes: 'none', guard: 'soft',
    summary: 'verdict counts per spec: criteria, met, partial, missing, unverified, disputed, not reviewed',
  },
};
