// plangraph spec audit sample | record | report: the second-reader audit of the judge's accepted decisions (lib/spec/audit.ts). `sample` writes a sheet with no verdict and empty label
// columns; `record` reads the labelled sheet strictly and stores the labels in spec/audit.jsonl with the text fingerprints it was given; `report` computes the precision of "covered" and
// its Wilson 95% interval from the stored labels. Deterministic, offline. Sheet text, statement text and node text are untrusted: printed through oneLine, never in an error message.
import { oneLine } from '../../lib/sanitize.ts';
import { readCapped } from '../../lib/jsonl.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { refuseWrite } from '../../lib/planstore.ts';
import { auditReport, frozenToken, parseSheet, publishGate, renderSheet, sampleOrder } from '../../lib/spec/audit.ts';
import type { AuditError, AuditLabel, AuditReport } from '../../lib/spec/audit.ts';
import { readAuditLabels, writeAuditLabels } from '../../lib/spec/store.ts';
import { actorOf } from './flow-util.ts';
import { auditNow, covered, findReq, loadState } from './spec-io.ts';
import type { State } from './spec-io.ts';
import { fenceBlock, usage } from './shared.ts';
import { resolveSuccessor } from '../../lib/spec/coverage.ts';
import type { ReqCov } from '../../lib/spec/coverage.ts';
import type { AuditNow, SheetRow } from '../../lib/spec/audit.ts';
import type { CovReq } from '../../lib/spec/coverage.ts';
import type { Args, Ctx } from '../context.ts';

const MAX_SAMPLE = 1000, SHEET_BYTES = 2 * 1024 * 1024, STATES = ['covered', 'partial', 'specified', 'any'];
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rows a second reader sees for these statements: the statement, the accepted targets with their texts and the quotes the judge gave, and the frozen token. Never the judge's verdict. */
function sheetRows(st: State, byId: ReadonlyMap<string, ReqCov>, title: ReadonlyMap<string, string>, now: ReadonlyMap<string, AuditNow>, ids: readonly string[]): SheetRow[] {
  const summary = new Map(st.tickets.map((t) => [String(t.key), t.summary] as const)), nodeText = new Map([...st.project].map(([id, p]) => [id, p.text] as const));
  return ids.map((id) => {
    const r = byId.get(id) as ReqCov, ds = st.decisions.filter((d) => d.req === id && d.decision === 'accepted' && d.ticket !== '').sort((a, b) => cmp(a.ticket, b.ticket));
    return { id, module: title.get(r.module) ?? '', statement: r.text, nodes: ds.map((d) => `${d.ticket}: ${[(d.kind === 'requirement' ? nodeText : summary).get(d.ticket)].join('')}`), quotes: ds.flatMap((d) => (d.quote !== undefined ? [d.quote] : [])), frozen: frozenToken(id, now.get(id)?.stored ?? 'covered', now.get(id) ?? { fp: '', nodes: '', nfp: '' }) };
  });
}

async function specAuditSample(ctx: Ctx, args: Args<{ n?: number; seed?: number; module?: string; state?: string; format?: string; out?: string }>): Promise<number> {
  const v = args.values, state = v.state ?? 'covered', format = v.format ?? 'tsv';
  if (v.n === undefined || !Number.isInteger(v.n) || v.n < 1 || v.n > MAX_SAMPLE) throw usage(`spec audit sample needs --n N, a whole number from 1 to ${MAX_SAMPLE}`);
  if (v.seed !== undefined && (!Number.isSafeInteger(v.seed) || v.seed < 0)) throw usage('--seed must be a whole number, 0 or more');
  if (!STATES.includes(state)) throw usage(`--state: one of ${STATES.join(', ')}`);
  if (format !== 'tsv' && format !== 'json') throw usage('--format: tsv or json');
  if (v.out === undefined || v.out.trim() === '') throw usage('spec audit sample needs --out FILE: the sheet is written there (nothing else is written)');
  const st = loadState(ctx), { rows } = covered(ctx, st), now = auditNow(st, rows), byId = new Map(rows.map((r) => [r.id, r] as const)), title = new Map(st.modules.map((m) => [m.id, m.title] as const));
  let mod: string | null = null;
  if (v.module !== undefined) { const hits = st.modules.filter((m) => m.id === v.module || m.title === v.module); if (hits.length !== 1) throw usage('--module: no single spec module has that id or title (plangraph status --spec lists them)'); mod = (hits[0] as { id: string }).id; }
  const pool = [...now.keys()].filter((id) => { const r = byId.get(id); return r !== undefined && (state === 'any' || r.state === state) && (mod === null || r.module === mod); });
  const picked = sampleOrder(pool, v.seed ?? 1).slice(0, v.n);
  const sheet = sheetRows(st, byId, title, now, picked);
  try { writeAtomicSafe(v.out, renderSheet(sheet, format), { mode: 0o600 }); } catch (e) { refuseWrite(e); }
  ctx.io.out(`audit sheet: ${sheet.length} of ${pool.length} accepted statement(s) (state ${state}${mod !== null ? `, module ${oneLine(title.get(mod) ?? mod, 60)}` : ''}, seed ${v.seed ?? 1}) written to ${oneLine(v.out, 120)}; the label column is empty and the first judge's verdict is not in it`);
  ctx.io.out('next: a second reader fills label (covered, partial, not_covered or not_testable) and optionally missing; then plangraph spec audit record FILE --by NAME');
  ctx.io.data?.({ sampled: sheet.length, pool: pool.length, seed: v.seed ?? 1, state, ids: picked }, { next: ['plangraph spec audit record FILE --by NAME'] });
  return 0;
}

async function specAuditRecord(ctx: Ctx, args: Args<{ by?: string }>): Promise<number> {
  const file = args.positionals[1] as string;
  let text: string;
  try { text = readCapped(file, SHEET_BYTES, { follow: false }); } catch { throw usage('audit sheet: cannot read the file (a regular file, at most 2 MiB; a symlink is refused); nothing was written'); }
  let labels: ReturnType<typeof parseSheet>;
  try { labels = parseSheet(text); } catch (e) { throw usage(`${(e as AuditError).message}; nothing was written`); } // parseSheet throws AuditError only
  const st = loadState(ctx), { rows } = covered(ctx, st), now = auditNow(st, rows), by = actorOf(ctx, args.values.by), at = ctx.now().toISOString().slice(0, 10);
  const fresh: AuditLabel[] = [];
  for (const l of labels) {
    const cur = now.get(l.id);
    if (cur === undefined) throw usage(`audit sheet: row ${l.line} names a statement with no accepted decision (an id this graph does not hold, or one that is waived or informational); nothing was written`);
    // a drawn sheet carries the token of what the decision read then: read it back, and refuse a sheet whose statement text changed since
    const drawn = l.frozen === '' ? 'unfrozen' : (['covered', 'partial'] as const).find((x) => frozenToken(l.id, x, cur) === l.frozen);
    if (drawn === undefined) throw usage(`audit sheet: row ${l.line} was drawn from different statement or node texts or has a bad frozen token; draw the sample again; nothing was written`);
    fresh.push({ req: l.id, label: l.label, by, at, fp: cur.fp, nodes: cur.nodes, nfp: cur.nfp, stored: drawn, ...(l.note !== '' ? { note: l.note } : {}) });
  }
  const replaced = new Set(fresh.map((l) => l.req));
  writeAuditLabels(ctx.dir, [...readAuditLabels(ctx.dir).filter((l) => !(l.by === by && replaced.has(l.req))), ...fresh]);
  ctx.io.out(`recorded ${fresh.length} label(s) by ${by}; next: plangraph spec audit report`);
  ctx.io.data?.({ recorded: fresh.length, by }, { next: ['plangraph spec audit report'] });
  return 0;
}

const pc = (x: number | null): string => (x === null ? '-' : `${Math.round(x * 1000) / 10}%`);
function reportLines(r: AuditReport): string[] {
  const m = (k: 'covered' | 'partial' | 'unfrozen'): string => `${k}: ${(['covered', 'partial', 'not_covered', 'not_testable'] as const).map((c) => `${c} ${r.matrix[k][c]}`).join(', ')}`;
  return [`labels: ${r.labels} (stale ${r.stale}, statement gone ${r.orphaned}); by ${Object.entries(r.by).sort((a, b) => cmp(a[0], b[0])).map(([k, n]) => `${oneLine(k, 40)} ${n}`).join(', ') || '-'}`,
    `precision of covered (decisions that read as a full cover when labelled): ${r.covered}/${r.testable} testable = ${pc(r.precision)}; Wilson 95% interval ${pc(r.lo)} to ${pc(r.hi)}`,
    `over every label, whatever the decision read: ${r.all.covered}/${r.all.testable} testable = ${pc(r.all.precision)}; Wilson 95% interval ${pc(r.all.lo)} to ${pc(r.all.hi)}`, 'decision when the sample was drawn (rows) against label (columns)', `  ${m('covered')}`, `  ${m('partial')}`, ...(r.matrix.unfrozen.covered + r.matrix.unfrozen.partial + r.matrix.unfrozen.not_covered + r.matrix.unfrozen.not_testable > 0 ? [`  ${m('unfrozen')} (sheets not drawn by spec audit sample: read against the decisions as recorded, never counted toward the publish rule)`] : [])];
}
async function specAuditReport(ctx: Ctx, args: Args<{ by?: string }>): Promise<number> {
  const st = loadState(ctx), { rows } = covered(ctx, st), by = args.values.by === undefined ? undefined : actorOf(ctx, args.values.by);
  const r = auditReport(readAuditLabels(ctx.dir), auditNow(st, rows), by), gate = publishGate(r, st.cfg.audit);
  for (const l of reportLines(r)) ctx.io.out(l);
  if (!gate.publish) ctx.io.out(`NOT PUBLISHABLE: ${r.testable} labels of ${st.cfg.audit.minLabels}, lower bound ${pc(r.lo)}`);
  ctx.io.out(`publish rule: ${gate.publish ? 'met' : 'not met'}: ${gate.reason}`);
  ctx.io.data?.({ report: r, publish: gate.publish, reason: gate.reason, threshold: st.cfg.audit.threshold, min_labels: st.cfg.audit.minLabels }, { next: ['plangraph status --spec'] });
  return 0;
}

/** `spec audit sample | record SHEET | report`: one command, the first word picks the step. */
export async function specAudit(ctx: Ctx, args: Args<Record<string, never>>): Promise<number> {
  const [step, ...rest] = args.positionals, need = (n: number): void => { if (rest.length !== n) throw usage('usage: plangraph spec audit sample --n N --out FILE | record SHEET [--by NAME] | report [--by NAME]'); };
  if (step === 'sample') { need(0); return specAuditSample(ctx, args as never); }
  if (step === 'record') { need(1); return specAuditRecord(ctx, args as never); }
  if (step === 'report') { need(0); return specAuditReport(ctx, args as never); }
  throw usage('usage: plangraph spec audit sample --n N --out FILE | record SHEET [--by NAME] | report [--by NAME]');
}

// ---- spec rejudge --changed, spec label ----
const LABELS = ['covered', 'partial', 'not_covered', 'not_testable'];
const say = (ctx: Ctx, label: string, lines: string[]): void => { if (lines.length) ctx.io.outBlock(fenceBlock(label, lines)); };

/** `spec rejudge --changed`: the accepted decisions whose statement changed since they were made (the statement was edited, so it has a new id, or its text fingerprint differs from the one the decision stored), as the statement reads now. A statement already judged again is not listed. Read-only; the judge accepts or rejects the new statement with `spec accept` / `spec reject`. */
export async function specRejudge(ctx: Ctx, args: Args<{ changed?: boolean }>): Promise<number> {
  if (args.values.changed !== true) throw usage('usage: plangraph spec rejudge --changed');
  const st = loadState(ctx), live = new Map(st.reqs.map((r) => [r.id, r] as const)), made = st.decisions.filter((d) => d.decision === 'accepted' && d.ticket !== '');
  const fresh = new Set(made.filter((d) => live.has(d.req) && (d.fp === undefined || d.fp === live.get(d.req)?.fp)).map((d) => d.req)), by = new Map<string, { was: string; req: string; targets: string[] }>();
  for (const d of made) {
    const id = resolveSuccessor(d.req, st.replaced), r = live.get(id);
    if (r === undefined || r.strength === 'informational' || (id === d.req ? d.fp === undefined || d.fp === r.fp : fresh.has(id))) continue;
    const q = by.get(d.req) ?? { was: d.req, req: id, targets: [] };
    q.targets = [...new Set([...q.targets, d.ticket])].sort(); by.set(d.req, q);
  }
  const queue = [...by.values()].sort((a, b) => cmp(a.req, b.req) || cmp(a.was, b.was)).map((q) => { const r = live.get(q.req) as CovReq; return { ...q, module: r.module, line: r.line, statement: r.text }; });
  ctx.io.out(`rejudge queue: ${queue.length} decision(s) of ${made.length} whose statement changed since it was judged${queue.length > 0 ? '; read each, then plangraph spec accept REQ TARGET or plangraph spec reject REQ TARGET' : ''}`);
  say(ctx, 'rejudge', queue.map((q) => `${q.req} (was ${q.was}) line ${q.line}, targets ${q.targets.join(', ')}: ${oneLine(q.statement, 200)}`));
  ctx.io.data?.({ queue, total: made.length }, { next: queue.length > 0 ? ['plangraph spec accept REQ TARGET', 'plangraph spec reject REQ TARGET'] : [] });
  return 0;
}

/** Statements to label, stratified: one group per spec module (sorted), each in the deterministic sample order of the seed, taken in turn across the groups, so every module is read before one is read twice. */
export function stratified(groups: ReadonlyMap<string, readonly string[]>, seed: number, n: number): string[] {
  const lanes = [...groups].sort((a, b) => cmp(a[0], b[0])).map(([, ids]) => sampleOrder(ids, seed)), out: string[] = [];
  for (let i = 0; out.length < n && lanes.some((l) => i < l.length); i++) for (const l of lanes) if (out.length < n && i < l.length) out.push(l[i] as string);
  return out;
}

/** `spec label [--n N] [--seed S] [--by NAME]`: serve a stratified sample of accepted statements to label (no verdict). `spec label REQ --as covered|partial|not_covered|not_testable [--missing TEXT] [--frozen TOKEN] [--by NAME]`: record one label, with the fingerprints it was given, in spec/audit.jsonl. */
export async function specLabel(ctx: Ctx, args: Args<{ n?: number; seed?: number; as?: string; by?: string; frozen?: string; missing?: string }>): Promise<number> {
  const v = args.values, st = loadState(ctx), { rows } = covered(ctx, st), now = auditNow(st, rows), byId = new Map(rows.map((r) => [r.id, r] as const)), title = new Map(st.modules.map((m) => [m.id, m.title] as const));
  if (args.positionals.length === 1) {
    if (v.n !== undefined || v.seed !== undefined) throw usage('spec label REQ --as LABEL records one label; --n and --seed are for serving a sample (spec label --n N)');
    if (v.as === undefined || !LABELS.includes(v.as)) throw usage(`spec label REQ needs --as ${LABELS.join('|')}`);
    const req = findReq(st.reqs, args.positionals[0] as string), cur = now.get(req.id);
    if (cur === undefined) throw usage('that statement has no accepted decision to label (waived, informational or not accepted yet); nothing was written');
    if (v.frozen !== undefined && frozenToken(req.id, cur.stored, cur) !== v.frozen) throw usage('the decision or the texts changed since the sample was served (or a bad --frozen token); serve the sample again; nothing was written');
    const by = actorOf(ctx, v.by), label: AuditLabel = { req: req.id, label: v.as as AuditLabel['label'], by, at: ctx.now().toISOString().slice(0, 10), fp: cur.fp, nodes: cur.nodes, nfp: cur.nfp, stored: cur.stored, ...(v.missing !== undefined && v.missing.trim() !== '' ? { note: oneLine(v.missing, 500) } : {}) };
    writeAuditLabels(ctx.dir, [...readAuditLabels(ctx.dir).filter((l) => !(l.by === by && l.req === req.id)), label]);
    ctx.io.out(`recorded 1 label by ${by}; next: plangraph spec label (the next sample) or plangraph spec audit report`);
    ctx.io.data?.({ recorded: 1, by, req: req.id }, { next: ['plangraph spec label', 'plangraph spec audit report'] });
    return 0;
  }
  if (v.as !== undefined || v.frozen !== undefined || v.missing !== undefined) throw usage('--as, --frozen and --missing belong to spec label REQ --as LABEL');
  const n = v.n ?? 10, seed = v.seed ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > MAX_SAMPLE) throw usage(`--n: a whole number from 1 to ${MAX_SAMPLE}`);
  if (!Number.isSafeInteger(seed) || seed < 0) throw usage('--seed must be a whole number, 0 or more');
  const by = v.by === undefined ? null : actorOf(ctx, v.by), labelled = new Set(readAuditLabels(ctx.dir).filter((l) => { const c = now.get(l.req); return c !== undefined && c.fp === l.fp && c.nodes === l.nodes && c.nfp === l.nfp && (by === null || l.by === by); }).map((l) => l.req));
  const groups = new Map<string, string[]>();
  for (const id of now.keys()) if (!labelled.has(id) && byId.has(id)) { const m = (byId.get(id) as ReqCov).module; groups.set(m, [...(groups.get(m) ?? []), id]); }
  const pool = [...groups.values()].reduce((a, g) => a + g.length, 0), picked = stratified(groups, seed, n), items = sheetRows(st, byId, title, now, picked);
  ctx.io.out(`label queue: ${items.length} of ${pool} statement(s) still to label, one module at a time (seed ${seed}); the first judge's verdict is not shown`);
  say(ctx, 'label', items.flatMap((i) => [`${i.id} [${oneLine(i.module, 60)}] ${oneLine(i.statement, 400)}`, ...i.nodes.map((x) => `  node ${oneLine(x, 400)}`), ...i.quotes.map((x) => `  quote ${oneLine(x, 300)}`), `  frozen ${i.frozen}`]));
  ctx.io.data?.({ items, pool, seed }, { next: [`plangraph spec label ID --as ${LABELS.join('|')} [--missing TEXT] [--by NAME]`] });
  return 0;
}
