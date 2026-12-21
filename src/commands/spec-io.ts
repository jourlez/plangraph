// plangraph spec ...: the spec-coverage commands (init, ingest, propose, accept, reject, waive, gaps) and the two views (`status --spec`, `check --spec`).
// Deterministic: no model, no network. Spec text, ticket text and config text are untrusted: printed through oneLine and inside fences. The only writes are
// requirement nodes and spec/modules.jsonl (ingest), links and spec/decisions.jsonl (accept, reject, waive), cache/spec-proposals.jsonl (propose) and
// config.json (init --write). Nothing is ever confirmed by the CLI on its own: accept is explicit, and a batch is a dry run until --apply.
import fs from 'node:fs';
import path from 'node:path';
import { oneLine } from '../../lib/sanitize.ts';
import { parseJsonl, presentDataFile, readCapped, readDataCapped } from '../../lib/jsonl.ts';
import { readHistory } from '../../lib/history/shards.ts';
import { openStore } from '../../lib/planstore.ts';
import { withDerivedStatus } from '../../lib/status-derive.ts';
import { readNodeKind, updateNodes } from '../../lib/ingest/write.ts';
import { parseRequirementsDoc, criteriaOptsOf } from '../../lib/ingest/requirements.ts';
import { checkRepoPath } from '../../lib/gitsafe.ts';
import { loadModel, readConfig } from '../../lib/model.ts';
import { readEvents } from '../../lib/store2/batches.ts';
import { taskFacts } from '../../lib/flow/rtm.ts';
import { specConfig } from '../../lib/spec/config.ts';
import type { SpecConfig } from '../../lib/spec/config.ts';
import { lexiconFor, shippedLangs } from '../../lib/spec/lexicon.ts';
import type { Lexicon } from '../../lib/spec/lexicon.ts';
import { resolveCites } from '../../lib/spec/cite.ts';
import type { CiteSpec, Span } from '../../lib/spec/cite.ts';
import { extractSpec } from '../../lib/spec/extract.ts';
import { planIngest } from '../../lib/spec/ingest.ts';
import { draftProfile } from '../../lib/spec/draft.ts';
import { byModule, coverage } from '../../lib/spec/coverage.ts';
import { DELIV_STATES, bounds, delivLists, statementState, ticketState } from '../../lib/spec/delivered.ts';
import type { Bounds, DelivLists, StatementVerdict, TicketVerdict } from '../../lib/spec/delivered.ts';
import { auditReport, publishGate } from '../../lib/spec/audit.ts';
import type { AuditNow } from '../../lib/spec/audit.ts';
import { deliveredInputs } from './spec-delivered.ts';
import type { DeliveredInputs } from './spec-delivered.ts';
import type { CovLink, CovReq, CovTicket, ReqCov } from '../../lib/spec/coverage.ts';
import { propose } from '../../lib/spec/propose.ts';
import type { PropReq, PropTicket } from '../../lib/spec/propose.ts';
import { addDecision, mergeSpecModules, readAuditLabels, readProposals, readSpecDecisions, readSpecModules, writeProposals, writeSpecDecisions, writeSpecModules } from '../../lib/spec/store.ts';
import type { Proposal, SpecDecision, SpecModule } from '../../lib/spec/store.ts';
import { norm, quoteForm, quotes, sha } from '../../lib/spec/text.ts';
import { specSourced } from '../../lib/spec/source.ts';
import { endDateOf } from './sprint-word.ts';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { actorOf } from './flow-util.ts';
import { fenceBlock, needBrain, sayBadConfig, usage, writeState } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { Node } from '../../lib/store2/pg.ts';

type Row = Record<string, unknown>;
const MAX_DOC_BYTES = 8 * 1024 * 1024, SHOWN = 40, MAX_SHOWN = 500, FULL_CAP = 20000;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const CONF = ['low', 'medium', 'high', 'cited'];
/** A text for the JSON output: as it is (a quote is checked against it), cut at a size no statement or ticket reaches. */
const capText = (s: string): string => (s.length > FULL_CAP ? s.slice(0, FULL_CAP) : s);

/** A file inside the repository, read capped: `arg` is resolved from `base`; anything that is not a regular file under the root is a usage error. */
function readInside(ctx: Ctx, base: string, arg: string): { rel: string; text: string } {
  const fail = (): never => { throw usage(`cannot read ${oneLine(arg, 80)}: not a file inside the repository`); };
  let real: string, root: string;
  try { real = fs.realpathSync.native(path.resolve(base, arg)); root = fs.realpathSync.native(ctx.root); } catch { return fail(); }
  const rel = path.relative(root, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail();
  let text: string;
  try { text = readCapped(real, MAX_DOC_BYTES); } catch { return fail(); }
  return { rel: rel.split(path.sep).join('/'), text };
}
const readConfigured = (ctx: Ctx, p: string): { rel: string; text: string } => { let safe: string; try { safe = checkRepoPath(p); } catch { throw usage('a spec document path in config.json is not a clean repository path'); } return readInside(ctx, ctx.root, safe); };

function lexicons(cfg: SpecConfig): Map<string, Lexicon> {
  const out = new Map<string, Lexicon>();
  for (const l of [...new Set([...shippedLangs(), ...Object.keys(cfg.extraLex)])].sort()) { const x = lexiconFor(l, cfg.extraLex); if (x !== null) out.set(l, x); }
  return out;
}

export interface State {
  cfg: SpecConfig; store: ReturnType<typeof openStore>; nodes: Node[]; reqs: CovReq[]; replaced: Map<string, string>; linkRows: Row[]; links: CovLink[];
  decisions: SpecDecision[]; modules: SpecModule[]; tickets: Row[];
  /** the lines each live statement spans in its document: what a citation is resolved against */
  spans: Span[];
  /** the project's own requirements (not read from a spec document, not dropped, not gone): the bridge between a tender statement and the tickets */
  project: Map<string, ProjectReq>;
}
interface ProjectReq { id: string; text: string; fp: string; tickets: string[]; /** the document the project wrote it in (the part of its `source` before the `#`): the pool it belongs to */ pool: string }
export function loadState(ctx: Ctx): State {
  needBrain(ctx);
  const cfg = specConfig(ctx.config());
  sayBadConfig(ctx, cfg.problems);
  const store = openStore(ctx), nodes = readNodeKind(ctx, 'requirement').filter((n) => typeof n.doc === 'string' && n.doc !== '');
  const live = nodes.filter((n) => n.status !== 'dropped' && n.gone !== true && ['mandatory', 'optional', 'informational'].includes(str(n.strength)));
  const reqs = live.map((n): CovReq => ({ id: n.id, module: str(n.module), stage: str(n.stage), line: Number(n.line) || 0, strength: str(n.strength), fp: str(n.fp), text: str(n.text), form: str(n.form) }));
  const spans = live.map((n): Span => { const line = Number(n.line) || 0; return { id: n.id, doc: str(n.doc), line, end: Math.max(line, Number(n.end) || 0) }; }).filter((s) => s.line > 0);
  const replaced = new Map(nodes.filter((n) => typeof n.superseded_by === 'string' && n.superseded_by !== '').map((n) => [n.id, n.superseded_by as string] as const));
  const linkRows = (store.readKind('link', { defaults: false }) as Row[]).filter((l) => l.rel === 'satisfies' && l.from_type === 'ticket' && l.to_type === 'requirement');
  const links = linkRows.map((l): CovLink => ({ from: str(l.from), to: str(l.to), attrs: l.attrs !== null && typeof l.attrs === 'object' && !Array.isArray(l.attrs) ? l.attrs as Row : {} }));
  const project = new Map<string, ProjectReq>();
  for (const n of readNodeKind(ctx, 'requirement')) if (!specSourced(n) && !(typeof n.doc === 'string' && n.doc !== '') && n.status !== 'dropped' && n.gone !== true && n.scope !== 'cross-cutting' && str(n.text) !== '') project.set(n.id, { id: n.id, text: str(n.text), fp: sha(norm(str(n.text)), 16), tickets: [], pool: str(n.source).split('#')[0] as string });
  for (const l of linkRows) { const p = project.get(str(l.to)); if (p !== undefined && !p.tickets.includes(str(l.from))) p.tickets.push(str(l.from)); }
  for (const p of project.values()) p.tickets.sort();
  return { cfg, store, nodes, reqs, replaced, linkRows, links, decisions: readSpecDecisions(ctx.dir), modules: readSpecModules(ctx.dir), tickets: withDerivedStatus(ctx.dir, store, store.readKind('ticket', { defaults: false }) as Array<Row & { key: string }>, closedStatuses(ctx.config())) as Row[], spans, project };
}
/** The marker, joiner and `to` words of every lexicon (a citation in a project requirement may be in another language than the document) and of the config, with the labels per document. */
function citeSpec(cfg: SpecConfig, lex: ReadonlyMap<string, Lexicon>): CiteSpec {
  const all = [...lex.values()], c = cfg.link.cite;
  return { markers: [...new Set([...all.flatMap((l) => l.citeMarkers), ...c.markers])], joiners: [...new Set([...all.flatMap((l) => l.citeJoiners), ...c.joiners])], to: [...new Set([...all.flatMap((l) => l.citeTo), ...c.to])], labels: new Map(Object.entries(c.labels)), docs: cfg.documents.map((d) => d.id) };
}
/** Plan tickets that are work (not epics, not plan epics): their keys. */
function taskTickets(rows: readonly Row[]): Row[] {
  const epics = new Set(rows.map((t) => str(t.epic)).filter(Boolean));
  return rows.filter((t) => { const k = str(t.key); return k !== '' && !epics.has(k) && !(k.startsWith('sp:') && !k.includes('/')); });
}
function ticketFacts(ctx: Ctx, rows: readonly Row[]): Map<string, CovTicket> {
  const model = loadModel(ctx.dir, { config: ctx.config() }), keys = rows.map((t) => str(t.key)).filter((k) => model.tickets.has(k));
  const events = readEvents(ctx.dir).map((e) => ({ ...e, evidence: Array.isArray(e.evidence) ? e.evidence.filter((x): x is string => typeof x === 'string') : [] }));
  const facts = taskFacts(model, events as never, keys), out = new Map<string, CovTicket>();
  for (const t of rows) {
    const key = str(t.key), f = facts.get(key);
    if (f === undefined) continue;
    const sprint = model.sched.get(key)?.sprint, end = typeof sprint === 'number' && Number.isInteger(sprint) && sprint > 0 ? endDateOf(ctx, sprint)?.end ?? null : null;
    out.set(key, { key, done: f.done || isClosed(model, key), proven: f.proven, ignored: f.ignored, flow: { state: f.state, done: f.done }, sp: typeof t.sp === 'number' && t.sp > 0 ? t.sp : null, sprintEnd: end });
  }
  return out;
}
const pendingOf = (reqs: readonly CovReq[], proposals: readonly Proposal[]): Set<string> => {
  const fp = new Map(reqs.map((r) => [r.id, r.fp] as const));
  return new Set(proposals.filter((p) => (p.conf === 'cited' || p.conf === 'high' || p.conf === 'medium') && p.ambiguous !== true && fp.get(p.req) === p.fp_req).map((p) => p.req));
};
export function covered(ctx: Ctx, st: State): { rows: ReqCov[]; facts: Map<string, CovTicket> } {
  const facts = ticketFacts(ctx, st.tickets), proposals = readProposals(ctx.dir);
  return { rows: coverage({ reqs: st.reqs, links: st.links, decisions: st.decisions, tickets: facts, pending: pendingOf(st.reqs, proposals), targets: new Map([...st.project].map(([id, p]) => [id, { fp: p.fp, tickets: p.tickets }] as const)), excludeFragments: st.cfg.excludeFragments }, st.replaced), facts };
}

export interface Delivered { lists: DelivLists; inputs: DeliveredInputs; tickets: Map<string, TicketVerdict>; statements: Map<string, StatementVerdict> }
/** The delivered state of every counted statement (lib/spec/delivered.ts), from the graph alone: tracker observations, plan status, flow facts, commits and pull requests of the history tier. */
export function deliveredOf(ctx: Ctx, st: State, rows: readonly ReqCov[], facts: ReadonlyMap<string, CovTicket>): Delivered {
  const lists = delivLists(st.cfg.delivered, closedStatuses(ctx.config())), counted = rows.filter((r) => r.state !== 'informational' && r.state !== 'waived' && r.state !== 'fragment');
  const inputs = deliveredInputs(ctx, new Set(counted.flatMap((r) => r.tickets)), st.tickets, st.store.readKind('xref', { defaults: false }) as Row[], facts, lists);
  const tickets = new Map([...inputs.tickets].map(([k, t]) => [k, ticketState(t, lists)] as const));
  const live = (k: string): boolean => { const f = facts.get(k); return f !== undefined && !f.ignored; };
  const statements = new Map(counted.map((r) => [r.id, statementState({ coverage: r.state, tickets: r.tickets, emptyNodes: r.via.filter((v) => !(st.project.get(v)?.tickets ?? []).some(live)).length }, tickets)] as const));
  return { lists, inputs, tickets, statements };
}
const sayBounds = (b: Bounds): string => (b.pctLower === null ? '-' : `${b.pctLower}% to ${b.pctUpper}%`);
/** A spec module named by id, a unique ending of its id, or its title (folded); null when none or several match. */
function findModule(mods: readonly SpecModule[], want: string): SpecModule | null {
  const hits = mods.filter((m) => m.id === want);
  if (hits.length === 1) return hits[0] as SpecModule;
  const w = norm(want), loose = mods.filter((m) => m.id.endsWith(`.${want}`) || m.id.endsWith(want) || norm(m.title) === w || norm(m.title).endsWith(` ${w}`));
  return loose.length === 1 ? loose[0] as SpecModule : null;
}
const needModule = (mods: readonly SpecModule[], want: string): SpecModule => findModule(mods, want) ?? ((): never => { throw usage(`--module ${oneLine(want, 60)}: no single spec module has that id or title (plangraph status --spec lists them)`); })();
export function findReq(reqs: readonly CovReq[], arg: string): CovReq {
  const a = arg.trim(), exact = reqs.filter((r) => r.id === a), pre = a.length >= 5 ? reqs.filter((r) => r.id.startsWith(a)) : [];
  const hit = exact.length === 1 ? exact : pre;
  if (hit.length === 1) return hit[0] as CovReq;
  throw usage(hit.length > 1 ? `${oneLine(a, 40)} names several requirements: give more of the id` : `${oneLine(a, 40)} is not a live spec requirement (plangraph spec gaps lists them)`);
}
function needTicket(st: State, key: string): Row {
  const t = taskTickets(st.tickets).find((x) => str(x.key) === key);
  if (t === undefined) throw usage(`${oneLine(key, 60)} is not a task ticket of the plan (use the plan key)`);
  return t;
}
/** What the second argument of accept and reject names: a project requirement of the bridge (an id, or a unique prefix of at least five characters), else a plan ticket. */
function needTarget(st: State, arg: string): { kind: 'requirement'; id: string; fp: string } | { kind: 'ticket'; id: string } {
  const a = arg.trim(), exact = st.project.get(a), pre = a.length >= 5 ? [...st.project.keys()].filter((k) => k.startsWith(a)) : [];
  if (exact !== undefined) return { kind: 'requirement', id: exact.id, fp: exact.fp };
  if (pre.length === 1 && !taskTickets(st.tickets).some((t) => str(t.key) === a)) { const p = st.project.get(pre[0] as string) as ProjectReq; return { kind: 'requirement', id: p.id, fp: p.fp }; }
  if (pre.length > 1) throw usage(`${oneLine(a, 40)} names several project requirements: give more of the id`);
  return { kind: 'ticket', id: str(needTicket(st, a).key) };
}
const day = (ctx: Ctx): string => ctx.now().toISOString().slice(0, 10);
const say = (ctx: Ctx, label: string, lines: string[]): void => { if (lines.length) ctx.io.outBlock(fenceBlock(label, lines)); };
const limitOf = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_SHOWN) : SHOWN);

// ---------------------------------------------------------------- init
export async function specInit(ctx: Ctx, args: Args<{ lang?: string; id?: string; write?: boolean }>): Promise<number> {
  needBrain(ctx);
  const [arg] = args.positionals as [string], { rel, text } = readInside(ctx, ctx.cwd ?? ctx.root, arg);
  const id = args.values.id ?? (rel.split('/').pop() ?? 'doc').replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) ?? 'doc';
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw usage('--id: 1 to 32 characters of a-z, 0-9 and -, starting with a letter or digit');
  if (args.values.lang !== undefined && !/^[a-z]{2,3}$/.test(args.values.lang)) throw usage('--lang: a language code such as en or es');
  const d = draftProfile(text, { id, path: rel, lang: args.values.lang });
  ctx.io.out(`draft profile for ${oneLine(rel, 100)} (id ${id}): would read ${d.stats.statements} statement(s) (mandatory ${d.stats.mandatory}, optional ${d.stats.optional}, informational ${d.stats.informational}) in ${d.stats.modules} module(s); ${d.stats.skipped} sentence(s) without a modal`);
  say(ctx, 'spec-profile', [oneLine(JSON.stringify(d.profile).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'), 4000)]); // one line, and an angle bracket as a JSON escape: the fence would turn it into a question mark
  for (const n of d.notes) ctx.io.out(oneLine(n, 300));
  ctx.io.data?.({ id, path: rel, profile: d.profile, notes: d.notes, stats: d.stats }, { next: ['plangraph spec init FILE --write', 'plangraph spec ingest'] });
  if (!args.values.write) { ctx.io.out('draft only: nothing written; show it to the owner, then add --write (writes spec.documents in config.json)'); return 0; }
  const file = path.join(ctx.dir, 'config.json');
  let cfg: Row;
  try { cfg = readConfig(file) as Row; } catch (e) { throw usage(`config.json is not readable (${oneLine((e as { code?: unknown }).code ?? 'unreadable', 40)}): nothing written`); }
  const sec = cfg.spec;
  if (sec !== undefined && (sec === null || typeof sec !== 'object' || Array.isArray(sec))) throw usage('spec in config.json is not an object: nothing written');
  const docs = (sec as Row | undefined)?.documents;
  if (docs !== undefined && !Array.isArray(docs)) throw usage('spec.documents in config.json is not a list: nothing written');
  if ((docs ?? []).some((x: unknown) => x !== null && typeof x === 'object' && (x as Row).id === id)) throw usage(`spec.documents already has a document with id ${id}: use --id for another, or edit config.json`);
  if ((docs ?? []).length >= 20) throw usage('spec.documents already holds 20 documents');
  writeState(ctx, file, `${JSON.stringify({ ...cfg, spec: { ...(sec as Row | undefined), documents: [...(docs ?? []), d.profile] } }, null, 2)}\n`);
  ctx.io.out(`wrote spec.documents entry ${id} to config.json; next: plangraph spec ingest`);
  return 0;
}

// ---------------------------------------------------------------- ingest
export async function specIngest(ctx: Ctx, args: Args<{ prune?: boolean; 'dry-run'?: boolean; skipped?: boolean; attributes?: boolean; fragments?: boolean }>): Promise<number> {
  needBrain(ctx);
  const cfg = specConfig(ctx.config()), dry = args.values['dry-run'] === true, prune = args.values.prune === true;
  sayBadConfig(ctx, cfg.problems);
  if (cfg.documents.length === 0) throw usage('no spec.documents in config.json: plangraph spec init FILE shows a draft profile, --write adds it');
  const want = args.positionals, picked = want.length === 0 ? cfg.documents : want.map((w) => cfg.documents.find((d) => d.id === w || d.path === w) ?? ((): never => { throw usage(`${oneLine(w, 60)} is not a spec document of config.json (by id or path)`); })());
  const lex = lexicons(cfg), popts = criteriaOptsOf((ctx.config() as { requirements?: unknown }).requirements);
  const runs = [...new Map(picked.map((d) => [d.id, d] as const)).values()].map((p) => {
    const { rel, text } = readConfigured(ctx, p.path);
    const reader = parseRequirementsDoc(text, rel, popts).nodes, r = extractSpec(text, p, lex.get(p.lang) ?? null, { reader });
    return { p, rel, r };
  });
  const many = runs.length > 1, lines: string[] = [];
  const exec = (existing: Node[], write: (n: Node) => void): { id: string; created: number; changed: number; same: number; gone: number; superseded: number; dropped: number }[] => {
    const out = [];
    for (const { p, r } of runs) {
      const plan = planIngest(existing, p.id, r.nodes, prune);
      for (const n of plan.writes) { write(n); const i = existing.findIndex((x) => x.id === n.id); if (i >= 0) existing[i] = n; else existing.push(n); }
      out.push({ id: p.id, created: plan.created, changed: plan.changed, same: plan.same, gone: plan.gone, superseded: plan.superseded, dropped: plan.dropped });
    }
    return out;
  };
  // the requirements on disk are read and rewritten under the store lock; a dry run only reads
  const done = dry ? exec([...readNodeKind(ctx, 'requirement')], () => undefined) : updateNodes(ctx, (t) => exec([...t.read('requirement')], (n) => { t.write('requirement', n); }));
  if (!dry) {
    let mods = readSpecModules(ctx.dir);
    for (const { p, r } of runs) mods = mergeSpecModules(mods, p.id, r.modules.map((m): SpecModule => ({ id: m.id, doc: m.doc, title: m.title, level: m.level, parent: m.parent, stage: m.stage, line: m.line, ...(m.expected ? { expected: true as const } : {}) })));
    writeSpecModules(ctx.dir, mods);
  }
  for (const [i, { p, r }] of runs.entries()) {
    const c = done[i] as (typeof done)[number], n = (s: string): number => r.counts[s] ?? 0;
    ctx.io.out(`${many ? `${p.id}: ` : ''}${dry ? 'would read' : 'read'} ${r.nodes.length} requirement(s) (mandatory ${n('mandatory')}, optional ${n('optional')}, informational ${n('informational')}; modal ${n('modal')}, infinitive ${n('infinitive')}, list ${n('lead-in-list')}, table ${n('table') + n('declarative')}, criteria ${n('criteria')}) in ${r.modules.length} module(s); created ${c.created}, changed ${c.changed}, same ${c.same}${c.gone ? `; gone ${c.gone}${c.superseded ? ` (${c.superseded} replaced by an edited statement: their links are suspect until confirmed again)` : ''}` : ''}${prune && c.dropped ? `; dropped ${c.dropped}` : ''}`);
    const byCode = new Map<string, number[]>();
    for (const pr of r.problems) byCode.set(pr.code, [...(byCode.get(pr.code) ?? []), pr.line ?? 0]);
    for (const [code, at] of [...byCode].sort((a, b) => cmp(a[0], b[0]))) lines.push(`${code} ${oneLine(p.id, 40)} x${at.length}${at.some((x) => x > 0) ? ` line ${at.filter((x) => x > 0).slice(0, 5).join(',')}${at.length > 5 ? ',...' : ''}` : ''}${code === 'DECLARED_EMPTY' ? ` ${r.problems.filter((x) => x.code === code).slice(0, 5).map((x) => `"${oneLine(x.detail ?? '', 60).replaceAll('"', "'")}"`).join(' ')}` : ''}`);
    const items = r.folds.reduce((a, f) => a + f.fields.length, 0);
    if (items > 0) ctx.io.out(`${items} attribute item(s) folded into ${r.folds.length} statement(s)${args.values.attributes ? '' : ' (--attributes lists them)'}`);
    if (args.values.attributes) say(ctx, 'spec-attributes', r.folds.slice(0, 200).map((f) => `${p.id}:${f.line} ${oneLine(f.text, 100)}: ${f.fields.map((x) => oneLine(x, 60)).join('; ').slice(0, 300)}`));
    const frags = r.nodes.filter((x) => x.form === 'fragment');
    if (frags.length > 0) ctx.io.out(`${frags.length} fragment(s) found (a list item with no verb, a heading or a name): waive candidates, counted as requirements until the owner waives them${cfg.excludeFragments ? ' (spec.fragments.exclude leaves them out of the percentages)' : ''}${args.values.fragments ? '' : ' (--fragments lists them)'}`);
    if (args.values.fragments) say(ctx, 'spec-fragments', frags.slice(0, 200).map((x) => `${p.id}:${String(x.line)} ${oneLine(x.text, 160)}`));
    if (r.skipped.length) ctx.io.out(`${r.skipped.length} sentence(s) without a modal were not read${args.values.skipped ? '' : ' (--skipped lists them)'}`);
    if (args.values.skipped) say(ctx, 'spec-skipped', r.skipped.slice(0, 200).map((s) => `${p.id}:${s.line} ${oneLine(s.text, 160)}`));
  }
  say(ctx, 'spec-ingest', lines);
  if (dry) ctx.io.out('dry run: nothing written');
  ctx.io.data?.({ documents: runs.map(({ p, r }, i) => ({ id: p.id, requirements: r.nodes.length, modules: r.modules.length, counts: r.counts, problems: r.problems.map((x) => x.code), ...(done[i] as object) })) }, { next: ['plangraph spec propose'] });
  return 0;
}

// ---------------------------------------------------------------- propose
/** Plan ticket key -> the words the history tier holds for its tracker issue (summary, labels, the summary of its epic, the description), which may be in the language of the specification. Nothing is read when there is no history. */
function historyText(ctx: Ctx, xrefs: readonly Row[]): Map<string, string> {
  const out = new Map<string, string>();
  let items: Row[], details: Row[];
  try { items = readHistory(ctx.dir, 'work_item'); details = readHistory(ctx.dir, 'work_item_detail'); } catch { return out; }
  const byKey = new Map(items.map((r) => [str(r.key), r] as const)), desc = new Map(details.map((r) => [str(r.id), str(r.description)] as const));
  const tracker = new Map<string, string>(); // plan key -> tracker key
  for (const x of xrefs) if (x.type === 'ticket' && /^jira(:|$)/.test(str(x.sys))) tracker.set(str(x.id), str(x.xid));
  const keys = new Set([...tracker.keys(), ...byKey.keys()]);
  for (const k of keys) {
    const it = byKey.get(tracker.get(k) ?? k);
    if (it === undefined) continue;
    const epic = byKey.get(str(it.epic).replace(/^[a-z]+:/, ''));
    const labels = Array.isArray(it.labels) ? it.labels.filter((x): x is string => typeof x === 'string').map((x) => x.replaceAll('-', ' ')).join(' ') : '';
    out.set(k, [str(it.summary), labels, str(epic?.summary), (desc.get(str(it.id)) ?? '').slice(0, 4000)].filter(Boolean).join(' '));
  }
  return out;
}
/** The plan's task tickets as the proposer reads them (and as a quote is checked): one text per ticket made of its summary, its epic's name, its description, labels and the tracker words of the history tier. */
function ticketView(ctx: Ctx, st: State): { epicName: Map<string, string>; tickets: PropTicket[] } {
  const tasks = taskTickets(st.tickets), epicName = new Map<string, string>();
  for (const e of st.store.readKind('epic', { defaults: false }) as Row[]) epicName.set(str(e.id), str(e.name));
  for (const t of st.tickets) epicName.set(str(t.key), epicName.get(str(t.key)) ?? str(t.summary));
  const codeOf = new Map<string, string>();
  const ml = path.join(ctx.dir, 'cache', 'module-links.jsonl');
  if (presentDataFile(ml)) for (const r of parseJsonl(readDataCapped(ml, 16 * 1024 * 1024), 'module-links.jsonl')) if (typeof r.key === 'string' && typeof r.module === 'string' && r.module !== '' && r.conf !== 'unknown') codeOf.set(r.key, r.module);
  const extra = st.cfg.link.history ? historyText(ctx, st.store.readKind('xref', { defaults: false }) as Row[]) : new Map<string, string>(); // the tracker's own words, when the history tier holds them
  const tickets: PropTicket[] = tasks.map((t) => ({ key: str(t.key), epic: str(t.epic), codeModule: codeOf.get(str(t.key)) ?? '', text: [str(t.summary), epicName.get(str(t.epic)) ?? '', str(t.description), str(t.text), Array.isArray(t.labels) ? t.labels.filter((x) => typeof x === 'string').join(' ') : '', extra.get(str(t.key)) ?? ''].filter(Boolean).join(' ') }));
  return { epicName, tickets };
}
interface PropOpts { module?: string; req?: string; top?: number; min?: string; limit?: number; full?: boolean }
export async function specPropose(ctx: Ctx, args: Args<PropOpts>): Promise<number> {
  const st = loadState(ctx), v = args.values;
  if (v.min !== undefined && !CONF.includes(v.min)) throw usage('--min: low, medium, high or cited');
  if (v.top !== undefined && !(v.top >= 1 && v.top <= 20)) throw usage('--top: 1 to 20');
  const { rows } = covered(ctx, st), byId = new Map(st.reqs.map((r) => [r.id, r] as const)), modOf = new Map(st.modules.map((m) => [m.id, m] as const));
  const only = v.req !== undefined ? findReq(st.reqs, v.req).id : null, mod = v.module !== undefined ? needModule(st.modules, v.module) : null;
  // a requirement is proposed for when no full link holds it: uncovered, pending or partial (a named one always)
  const targets = rows.filter((r) => (only === null ? r.state === 'uncovered' || r.state === 'pending' || r.state === 'partial' : r.id === only) && (mod === null || r.module === mod.id));
  const cfgDoc = new Map(st.cfg.documents.map((d) => [d.id, d.lang] as const)), nodeOf = new Map(st.nodes.map((n) => [n.id, n] as const));
  const reqs: PropReq[] = targets.map((r) => { const n = nodeOf.get(r.id) as Node; return { id: r.id, text: r.text, ...(typeof n.lead === 'string' ? { lead: n.lead } : {}), module: r.module, moduleTitle: modOf.get(r.module)?.title ?? '', fp: (byId.get(r.id) as CovReq).fp, lang: cfgDoc.get(str(n.doc)) ?? 'en' }; });
  const { epicName, tickets } = ticketView(ctx, st);
  const excluded = new Set<string>(), neighbor = new Map<string, Set<string>>();
  for (const d of st.decisions) if (d.decision === 'rejected' || (d.decision === 'accepted' && d.kind === 'requirement')) excluded.add(`${d.req}\u0000${d.ticket}`);
  const epicOfTicket = new Map(st.tickets.map((t) => [str(t.key), str(t.epic)] as const));
  for (const l of st.links) { const r = byId.get(l.to); excluded.add(`${l.to}\u0000${l.from}`); if (r !== undefined && l.attrs.why === 'spec-confirmed') { const s = neighbor.get(r.module) ?? new Set<string>(); const e = epicOfTicket.get(l.from); if (e) s.add(e); neighbor.set(r.module, s); } }
  const cfg = { ...st.cfg.link, ...(v.top !== undefined ? { topK: v.top } : {}) };
  const codeModules = new Map(st.modules.filter((m) => m.code_module !== undefined && m.code_module !== '').map((m) => [m.id, m.code_module as string]));
  const lex = lexicons(st.cfg), outTickets = propose({ reqs, tickets, lexicons: lex, cfg, excluded, codeModules, neighborEpics: neighbor });
  // the bridge: the project's own requirements (Spanish, detailed) as candidate targets; each carries the tickets that already satisfy it, with their epics as its own module words
  const epicLabel = (k: string): string => epicName.get(epicOfTicket.get(k) ?? '') ?? '';
  const bridge: PropTicket[] = [...st.project.values()].map((p) => {
    const eps = p.tickets.map((k) => epicOfTicket.get(k) ?? '').filter(Boolean), tally = new Map<string, number>();
    for (const e of eps) tally.set(e, (tally.get(e) ?? 0) + 1);
    const epic = [...tally].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))[0]?.[0] ?? '';
    return { key: p.id, epic: p.pool !== '' ? p.pool : epic, codeModule: '', text: [p.text, ...new Set(p.tickets.map(epicLabel).filter(Boolean))].join(' ') };
  });
  const bcfg = { ...cfg, topK: v.top ?? cfg.bridgeK, minScore: cfg.bridgeMin };
  const cited = st.cfg.link.cite.on ? resolveCites([...st.project.values()], st.spans, citeSpec(st.cfg, lex)) : [];
  const outTargets = bridge.length === 0 ? [] : propose({ reqs, tickets: bridge, lexicons: lex, cfg: bcfg, excluded, codeModules: new Map(), neighborEpics: new Map(), cited }).map((p): Proposal => ({ ...p, kind: 'requirement' }));
  const out = [...outTickets, ...outTargets].sort((a, b2) => cmp(a.req, b2.req) || (a.kind === undefined ? 0 : 1) - (b2.kind === undefined ? 0 : 1) || a.rank - b2.rank);
  const picked = new Set(reqs.map((r) => r.id));
  writeProposals(ctx.dir, [...readProposals(ctx.dir).filter((p) => !picked.has(p.req)), ...out]);
  const shown = out.filter((p) => v.min === undefined || (CONF.indexOf(p.conf) >= CONF.indexOf(v.min))), withCand = new Set(out.map((p) => p.req));
  const count = (rows: readonly Proposal[], c: string): number => new Set(rows.filter((p) => p.conf === c).map((p) => p.req)).size;
  const bands = (rows: readonly Proposal[]): string => `${new Set(rows.map((p) => p.req)).size} requirement(s): ${rows.some((p) => p.conf === 'cited') ? `cited ${count(rows, 'cited')}, ` : ''}high ${count(rows, 'high')}, medium ${count(rows, 'medium')}, low ${count(rows, 'low')}`;
  ctx.io.out(`proposed for ${withCand.size} of ${reqs.length} requirement(s) (${reqs.length - withCand.size} with no candidate); best band per requirement: against tickets ${bands(outTickets)}; against project requirements ${bands(outTargets)}; ambiguous ${out.filter((p) => p.ambiguous === true).length}; nothing is confirmed: spec accept REQ TICKET|PROJECT-REQUIREMENT [PROJECT-REQUIREMENT...] [--partial] [--quote TARGET=TEXT] records a decision, spec reject REQ TARGET remembers a no`);
  const tk = new Map(tickets.map((t) => [t.key, t] as const)), title = new Map(st.tickets.map((t) => [str(t.key), str(t.summary)] as const)), lines: string[] = [], max = limitOf(v.limit);
  // the human list is compact: a few project-requirement candidates per statement, texts cut; --full (or an explicit --top) lists them all, uncut. --json always carries everything.
  const full = v.full === true, cut = (n: number): number => (full ? FULL_CAP : n), perReq = full || v.top !== undefined ? Number.POSITIVE_INFINITY : cfg.topK;
  let nreq = 0, last = '', seen = 0, hidden = 0;
  for (const p of shown) {
    if (p.req !== last) { if (++nreq > max) break; last = p.req; seen = 0; const r = byId.get(p.req) as CovReq; lines.push(`${p.req} line ${r.line} [${oneLine(modOf.get(r.module)?.title ?? '(unplaced)', 60)}] ${r.strength}: ${oneLine(r.text, cut(200))}`); }
    if (p.kind === 'requirement') {
      if (++seen > perReq && p.conf !== 'cited') { hidden++; continue; } // a citation is always shown
      const t = st.project.get(p.ticket) as ProjectReq;
      lines.push(`  ${p.rank} requirement ${oneLine(p.ticket, 40)} ${p.score.toFixed(2)} ${p.conf}${p.ambiguous ? ' ambiguous' : ''} (${p.signals.join('+')}): ${oneLine(t.text, cut(160))}`);
      const shownKeys = full ? t.tickets : t.tickets.slice(0, 6);
      lines.push(`      reaches: ${t.tickets.length ? `${shownKeys.map((k) => (full ? `${oneLine(k, 40)} (${oneLine(title.get(k) ?? '', 120)})` : oneLine(k, 40))).join(full ? '; ' : ' ')}${shownKeys.length < t.tickets.length ? ` ... ${t.tickets.length} tickets` : ''}` : 'no ticket yet'}`);
    } else lines.push(`  ${p.rank} ${oneLine(p.ticket, 60)} ${p.score.toFixed(2)} ${p.conf}${p.ambiguous ? ' ambiguous' : ''} (${p.signals.join('+')}): ${oneLine(full ? (tk.get(p.ticket)?.text ?? '') : (tk.get(p.ticket)?.text ?? '').slice(0, 160), cut(160))}`);
  }
  say(ctx, 'spec-proposals', lines);
  const rest = new Set(shown.map((p) => p.req)).size - max;
  if (rest > 0) ctx.io.out(`omitted ${rest} requirement(s): --limit N (up to ${MAX_SHOWN}) or --module M narrows`);
  if (hidden > 0) ctx.io.out(`${hidden} more project-requirement candidate(s) are not listed (the first ${cfg.topK} per statement are): --full lists all of them uncut, --top K sets how many, --json carries them with their full texts`);
  const proposals = shown.map((p) => {
    if (p.kind === 'requirement') { const t = st.project.get(p.ticket) as ProjectReq; return { ...p, text: capText(t.text), pool: t.pool, tickets: t.tickets.map((k) => ({ key: k, title: title.get(k) ?? '' })) }; }
    return { ...p, title: title.get(p.ticket) ?? '', text: capText(tk.get(p.ticket)?.text ?? '') };
  });
  const statements = reqs.map((r) => { const c = byId.get(r.id) as CovReq; return { id: r.id, line: c.line, module: r.module, module_title: r.moduleTitle, strength: c.strength, text: capText(r.text), ...(r.lead !== undefined ? { lead: capText(r.lead) } : {}) }; });
  ctx.io.data?.({ proposals, requirements: reqs.length, statements }, { next: ['plangraph spec accept REQ TARGET [TARGET...] --quote TARGET=TEXT'] });
  return 0;
}

// ---------------------------------------------------------------- accept, reject, waive
type LinkRow = Row & { attrs?: Row };
const sameLink = (a: Row, from: string, to: string): boolean => a.from === from && a.to === to && a.rel === 'satisfies';
function writeLinks(ctx: Ctx, st: State, change: (all: LinkRow[]) => LinkRow[]): void {
  const old = st.store.readKind('link', { defaults: false }) as LinkRow[];
  st.store.writeDelta('link', old, change(old), { validate: true });
}
interface AcceptOpts { quote?: string[]; confidence?: string; partial?: boolean; complete?: boolean; 'suspect-ok'?: boolean; 'from-proposals'?: boolean; min?: string; module?: string; apply?: boolean; why?: string; by?: string }
const note = (v: unknown): string => oneLine(v ?? '', 200);
export async function specAccept(ctx: Ctx, args: Args<AcceptOpts>): Promise<number> {
  const st = loadState(ctx), v = args.values, [a0, ...targets] = args.positionals;
  if (v.confidence !== undefined && !CONF.includes(v.confidence)) throw usage('--confidence: low, medium or high');
  if (v['from-proposals']) return acceptBatch(ctx, st, args);
  if (a0 === undefined) throw usage('usage: plangraph spec accept REQ TICKET|PROJECT-REQUIREMENT [TARGET...] [--partial] [--quote TARGET=TEXT] [--confidence low|medium|high] [--why TEXT] | REQ --complete | REQ --suspect-ok | --from-proposals --min high [--module M] [--apply]');
  const req = findReq(st.reqs, a0), by = actorOf(ctx, v.by), at = day(ctx);
  if (v['suspect-ok']) {
    const mine = st.linkRows.filter((l) => st.reqs.some((r) => r.id === req.id) && resolveTo(str(l.to), st) === req.id && (str(l.to) !== req.id || ((l.attrs as Row | undefined)?.fp !== undefined && (l.attrs as Row).fp !== req.fp)));
    const chainD = st.decisions.filter((d) => d.kind === 'requirement' && d.decision === 'accepted' && resolveTo(d.req, st) === req.id && (d.req !== req.id || d.fp !== req.fp || d.tfp !== st.project.get(d.ticket)?.fp));
    if (chainD.length > 0) {
      let ds = st.decisions;
      for (const d of chainD) ds = addDecision(ds.filter((x) => x !== d), { ...d, req: req.id, fp: req.fp, ...(st.project.has(d.ticket) ? { tfp: st.project.get(d.ticket)?.fp as string } : {}), by, at });
      writeSpecDecisions(ctx.dir, ds);
    }
    if (mine.length === 0) { ctx.io.out(chainD.length ? `${req.id}: re-confirmed ${chainD.length} project requirement link(s) against the current texts` : `${req.id}: no suspect link`); return 0; }
    writeLinks(ctx, st, (all) => [...all.filter((l) => !mine.some((m) => sameLink(l, str(m.from), str(m.to)))), ...mine.map((m): LinkRow => ({ ...m, to: req.id, attrs: { ...((m.attrs as Row | undefined) ?? {}), why: 'spec-confirmed', fp: req.fp, by, at } }))]);
    ctx.io.out(`${req.id}: re-confirmed ${mine.length} link(s) against the current text`);
    return 0;
  }
  if (v.complete) {
    if (v.confidence === 'low') throw usage(LOW);
    writeSpecDecisions(ctx.dir, addDecision(st.decisions, { req: req.id, ticket: '', decision: 'accepted', covers: 'full', by, at, why: note(v.why), ...(v.confidence !== undefined ? { confidence: v.confidence as NonNullable<SpecDecision['confidence']> } : {}) }));
    ctx.io.out(`${req.id}: the linked tickets are marked complete for it (covered)`);
    return 0;
  }
  if (targets.length === 0) throw usage('usage: plangraph spec accept REQ TARGET [TARGET...] [--partial] [--quote TARGET=TEXT] [--why TEXT]');
  const confidence = (v.confidence ?? 'medium') as NonNullable<SpecDecision['confidence']>;
  if (confidence === 'low' && v.partial !== true) throw usage(LOW);
  const picked = [...new Set(targets)].map((raw) => ({ raw, target: needTarget(st, raw) }));
  const quoteOf = quotesByTarget(v.quote ?? [], picked.map((x) => x.raw));
  const view = quoteOf.size > 0 ? ticketView(ctx, st) : null;
  const items = picked.map(({ raw, target }) => {
    const quote = quoteOf.get(raw), text = target.kind === 'requirement' ? (st.project.get(target.id) as ProjectReq).text : (view?.tickets.find((t) => t.key === target.id)?.text ?? '');
    if (quote !== undefined && !quotes(text, quote)) throw usage(`--quote for ${oneLine(raw, 60)}: not an exact excerpt of its current text (checked after NFC and white-space collapse); nothing was written`);
    const tfp = target.kind === 'requirement' ? target.fp : quote !== undefined ? sha(text, 16) : undefined;
    return { req, ticket: target.id, partial: v.partial === true, bridge: target.kind === 'requirement', confidence, ...(tfp !== undefined ? { tfp } : {}), ...(quote !== undefined ? { quote: quoteForm(quote) } : {}) };
  });
  recordAccepts(ctx, st, items, note(v.why), by, at);
  for (const { raw, target } of picked) {
    const reach = target.kind === 'requirement' ? (st.project.get(target.id)?.tickets.length ?? 0) : 0;
    ctx.io.out(`accepted ${req.id} <- ${target.kind === 'requirement' ? `project requirement ${target.id} (reaches ${reach ? `${reach} ticket(s)` : 'no ticket yet: specified, not planned'}) ` : `${oneLine(raw, 60)} `}(${v.partial ? 'partial' : 'full'})`);
  }
  return 0;
}
const LOW = 'a low-confidence judgment cannot be recorded as a full acceptance: record the part it supports with --partial, or spec reject it; nothing was written';
/** The quote of each target from `--quote TARGET=TEXT` (the target spelled as in the command; with one target the `TARGET=` may be left out). At most one quote per target. */
function quotesByTarget(values: readonly string[], targets: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const value of values) {
    const hit = [...targets].sort((a, b) => b.length - a.length).find((t) => value.startsWith(`${t}=`)) ?? (targets.length === 1 ? targets[0] : undefined);
    if (hit === undefined) throw usage('--quote needs TARGET=TEXT, TARGET being one of the targets of the command as written');
    if (out.has(hit)) throw usage(`--quote: more than one quote for ${oneLine(hit, 60)}: one quote per target`);
    out.set(hit, value.startsWith(`${hit}=`) ? value.slice(hit.length + 1) : value);
  }
  return out;
}
const resolveTo = (id: string, st: State): string => { let cur = id; for (let i = 0; i < 10 && st.replaced.has(cur); i++) cur = st.replaced.get(cur) as string; return cur; };
/** Records accepted pairs with one write of the links and one of the decisions. A link the plan's own coverage line made is kept as it is. */
function recordAccepts(ctx: Ctx, st: State, items: readonly { req: CovReq; ticket: string; partial: boolean; bridge: boolean; tfp?: string; quote?: string; confidence?: NonNullable<SpecDecision['confidence']> }[], why: string, by: string, at: string): void {
  const fresh: LinkRow[] = [], replaced = new Set<string>();
  for (const { req, ticket, partial, bridge } of items) {
    if (bridge) continue; // a project requirement is recorded in the decision only: the chain reaches the tickets that satisfy it
    const held = st.linkRows.find((l) => sameLink(l, ticket, req.id));
    if (held && (held.attrs as Row | undefined)?.why === 'coverage') continue;
    replaced.add(`${ticket}\u0000${req.id}`);
    fresh.push({ from: ticket, from_type: 'ticket', rel: 'satisfies', to: req.id, to_type: 'requirement', attrs: { why: 'spec-confirmed', covers: partial ? 'partial' : 'full', fp: req.fp, by, at, ...(why !== '' ? { note: why } : {}) } });
  }
  if (fresh.length > 0) writeLinks(ctx, st, (all) => [...all.filter((l) => !replaced.has(`${str(l.from)}\u0000${str(l.to)}`) || l.rel !== 'satisfies'), ...fresh]);
  let decisions = st.decisions;
  for (const { req, ticket, partial, bridge, tfp, quote, confidence } of items) decisions = addDecision(decisions, { req: req.id, ticket, decision: 'accepted', covers: partial ? 'partial' : 'full', by, at, why, ...(bridge ? { kind: 'requirement' as const, fp: req.fp } : {}), ...(tfp !== undefined ? { tfp } : {}), ...(confidence !== undefined ? { confidence } : {}), ...(quote !== undefined ? { quote } : {}) });
  writeSpecDecisions(ctx.dir, decisions);
}
async function acceptBatch(ctx: Ctx, st: State, args: Args<AcceptOpts>): Promise<number> {
  const v = args.values;
  if (v.min === undefined || !CONF.includes(v.min)) throw usage('--from-proposals needs --min low|medium|high|cited');
  const mod = v.module !== undefined ? needModule(st.modules, v.module) : null, byId = new Map(st.reqs.map((r) => [r.id, r] as const)), tickets = new Set(taskTickets(st.tickets).map((t) => str(t.key)));
  const chosen = new Map<string, Proposal>(); let stale = 0;
  for (const p of readProposals(ctx.dir)) {
    const r = byId.get(p.req);
    if (r === undefined || !(p.kind === 'requirement' ? st.project.has(p.ticket) : tickets.has(p.ticket)) || p.ambiguous === true || CONF.indexOf(p.conf) < CONF.indexOf(v.min) || (p.conf === 'cited' && (v.min !== 'cited' || p.cite?.kind !== 'exact')) || (mod !== null && r.module !== mod.id)) continue;
    if (r.fp !== p.fp_req) { stale++; continue; }
    const have = chosen.get(p.req);
    if (have === undefined || (have.kind !== undefined && p.kind === undefined) || (have.kind === p.kind && p.rank < have.rank)) chosen.set(p.req, p); // a ticket candidate outranks a project requirement of the same band
  }
  const list = [...chosen.values()].sort((a, b) => cmp(a.req, b.req));
  say(ctx, 'spec-accept', list.slice(0, MAX_SHOWN).map((p) => `${p.req} <- ${p.kind === 'requirement' ? 'requirement ' : ''}${oneLine(p.ticket, 60)} ${p.conf} ${p.score.toFixed(2)}`));
  if (stale) ctx.io.out(`${stale} proposal(s) skipped: the requirement text changed since they were made (run spec propose again)`);
  if (!v.apply) { ctx.io.out(`dry run: ${list.length} pair(s) would be accepted as full; add --apply to record them (read the requirement and the ticket first: nothing here is a judgment)`); return 0; }
  const by = actorOf(ctx, v.by), at = day(ctx);
  recordAccepts(ctx, st, list.map((p) => ({ req: byId.get(p.req) as CovReq, ticket: p.ticket, partial: false, bridge: p.kind === 'requirement', ...(p.kind === 'requirement' ? { tfp: st.project.get(p.ticket)?.fp as string } : {}) })), note(v.why), by, at);
  ctx.io.out(`accepted ${list.length} pair(s)`);
  return 0;
}
export async function specReject(ctx: Ctx, args: Args<{ why?: string; by?: string }>): Promise<number> {
  const st = loadState(ctx), [a0, a1] = args.positionals as [string, string], req = findReq(st.reqs, a0), target = needTarget(st, a1), ticket = target.id, kind = target.kind === 'requirement' ? { kind: 'requirement' as const } : {};
  const held = target.kind === 'requirement' ? undefined : st.linkRows.find((l) => sameLink(l, ticket, req.id) && (l.attrs as Row | undefined)?.why === 'spec-confirmed');
  if (held) writeLinks(ctx, st, (all) => all.filter((l) => !sameLink(l, ticket, req.id)));
  writeSpecDecisions(ctx.dir, addDecision(st.decisions, { req: req.id, ticket, decision: 'rejected', covers: '', by: actorOf(ctx, args.values.by), at: day(ctx), why: note(args.values.why), ...kind }));
  ctx.io.out(`rejected ${req.id} <- ${oneLine(ticket, 60)}${held ? ' (its confirmed link was removed)' : ''}; it will not be proposed again`);
  return 0;
}
export async function specWaive(ctx: Ctx, args: Args<{ why?: string; undo?: boolean; by?: string }>): Promise<number> {
  const st = loadState(ctx), req = findReq(st.reqs, args.positionals[0] as string);
  if (args.values.undo) { writeSpecDecisions(ctx.dir, st.decisions.filter((d) => !(d.req === req.id && d.ticket === '' && d.decision === 'waived'))); ctx.io.out(`${req.id}: waiver removed`); return 0; }
  if (args.values.why === undefined || args.values.why.trim() === '') throw usage('spec waive needs --why TEXT: a waiver without a reason is not recorded');
  writeSpecDecisions(ctx.dir, addDecision(st.decisions, { req: req.id, ticket: '', decision: 'waived', covers: '', by: actorOf(ctx, args.values.by), at: day(ctx), why: note(args.values.why) }));
  ctx.io.out(`waived ${req.id}: left out of every percentage, listed with its reason`);
  return 0;
}

// ---------------------------------------------------------------- gaps and status
export async function specGaps(ctx: Ctx, args: Args<{ module?: string; limit?: number }>): Promise<number> {
  const st = loadState(ctx), { rows } = covered(ctx, st), mod = args.values.module !== undefined ? needModule(st.modules, args.values.module) : null, title = new Map(st.modules.map((m) => [m.id, m.title] as const));
  const gaps = rows.filter((r) => (r.state === 'uncovered' || r.state === 'pending' || r.state === 'partial' || r.state === 'specified') && (mod === null || r.module === mod.id)).sort((a, b) => cmp(a.module, b.module) || a.line - b.line || cmp(a.id, b.id));
  const max = limitOf(args.values.limit), n = (s: string): number => gaps.filter((g) => g.state === s).length;
  ctx.io.out(`${gaps.length} gap(s): no task ${n('uncovered')}, specified (in a project requirement no ticket satisfies) ${n('specified')}, pending ${n('pending')}, partial ${n('partial')}${gaps.some((g) => g.suspect) ? ` (${gaps.filter((g) => g.suspect).length} with a suspect link)` : ''}`);
  say(ctx, 'spec-gaps', gaps.slice(0, max).map((g) => `${g.id} line ${g.line} [${oneLine(title.get(g.module) ?? '(unplaced)', 50)}] ${g.state}${g.suspect ? ' suspect' : ''} ${g.strength}: ${oneLine(g.text, 160)}`));
  if (gaps.length > max) ctx.io.out(`omitted ${gaps.length - max}: --limit N (up to ${MAX_SHOWN}) or --module M narrows`);
  const frags = rows.filter((r) => r.fragment === true && r.state !== 'waived' && r.state !== 'informational' && (mod === null || r.module === mod.id)).sort((a, b) => cmp(a.module, b.module) || a.line - b.line || cmp(a.id, b.id));
  if (frags.length > 0) {
    ctx.io.out(`${frags.length} fragment(s) (waive?): headings or names, waive candidates: ${st.cfg.excludeFragments ? 'left out of the percentages (spec.fragments.exclude)' : 'counted as requirements until waived'}. spec waive REQ --why TEXT leaves one out for good`);
    say(ctx, 'spec-fragments', frags.slice(0, max).map((g) => `${g.id} line ${g.line} [${oneLine(title.get(g.module) ?? '(unplaced)', 50)}] fragment: ${oneLine(g.text, 160)}`));
    if (frags.length > max) ctx.io.out(`omitted ${frags.length - max} fragment(s): --limit N (up to ${MAX_SHOWN}) or --module M narrows`);
  }
  ctx.io.data?.({ gaps: gaps.map((g) => ({ id: g.id, line: g.line, module: g.module, state: g.state, suspect: g.suspect, strength: g.strength })), fragments: frags.map((g) => ({ id: g.id, line: g.line, module: g.module })) }, { next: ['plangraph spec propose'] });
  return 0;
}

export async function specStatus(ctx: Ctx, opts: { module?: string; stage?: string }): Promise<number> {
  const st = loadState(ctx);
  if (st.reqs.length === 0 && st.nodes.length === 0) { ctx.io.out(st.cfg.documents.length ? 'no spec requirements yet: run plangraph spec ingest' : 'no spec documents: plangraph spec init FILE shows a draft profile'); return 0; }
  const { rows, facts } = covered(ctx, st), proposals = readProposals(ctx.dir), pending = pendingOf(st.reqs, proposals);
  const mod = opts.module !== undefined ? needModule(st.modules, opts.module) : null;
  const deadlines = new Map(st.cfg.stages.map((s) => [`${s.doc ?? '*'}|${s.id}`, s.deadline] as const));
  let mods = byModule(rows, st.modules.map((m) => ({ id: m.id, doc: m.doc, title: m.title, stage: m.stage })), facts, deadlines);
  if (mod !== null) mods = mods.filter((m) => m.module === mod.id);
  if (opts.stage !== undefined) mods = mods.filter((m) => m.stage === opts.stage);
  const sum = (k: 'reqs' | 'covered' | 'partial' | 'specified' | 'bridged' | 'reaching' | 'finished' | 'uncovered' | 'pending' | 'waived' | 'informational' | 'fragment'): number => mods.reduce((a, m) => a + m[k], 0), countable = sum('reqs') - sum('waived');
  const unplaced = rows.filter((r) => r.module === '').length;
  const general = rows.filter((r) => r.module.endsWith(':general')).length; // statements before the first module marker: the `(general)` module
  const audit = auditReport(readAuditLabels(ctx.dir), auditNow(st, rows)), gate = publishGate(audit, st.cfg.audit), shown = new Set(mods.map((m) => m.module));
  const del = deliveredOf(ctx, st, rows, facts), isCounted = (r: ReqCov): boolean => r.state !== 'informational' && r.state !== 'waived' && r.state !== 'fragment';
  const bound = (rs: readonly ReqCov[]): Bounds => bounds(rs.filter(isCounted).map((r) => ({ verdict: del.statements.get(r.id) as StatementVerdict, covered: r.state === 'covered' })));
  const all = bound(rows.filter((r) => shown.has(r.module))), mark = gate.publish ? '' : '-ev';
  ctx.io.out(`spec: ${sum('reqs')} requirement(s) in ${mods.filter((m) => m.module !== '').length} module(s): covered ${sum('covered')}, partial ${sum('partial')}, specified ${sum('specified')}, pending ${sum('pending')}, no task ${sum('uncovered')}, waived ${sum('waived')}${sum('informational') ? `; ${sum('informational')} informational not counted` : ''}`);
  const pcCovered = countable ? Math.round((sum('covered') * 100) / countable) : null, label = gate.publish ? '% covered' : '% with evidence (unaudited)';
  ctx.io.out(`headline: ${label} ${pcCovered === null ? '-' : `${pcCovered}%`}; ${gate.publish ? '% delivered' : 'delivered with evidence (unaudited)'} ${sayBounds(all)} (lower bound: code evidence or proof only; upper bound: tracker done without code counts too)`);
  ctx.io.out(`${gate.publish ? 'audit' : 'not published as % covered or % delivered'}: ${gate.reason}`);
  ctx.io.out(`delivered states: ${DELIV_STATES.filter((x) => (all.states[x] ?? 0) > 0).map((x) => `${x} ${all.states[x]}`).join(', ') || 'none'}; unverified (done by the tracker or the plan, no code linked) ${all.unverified}${del.inputs.code.commits + del.inputs.code.pullRequests === 0 ? '; the graph holds no commit or pull request rows, so no statement can be code evidenced (no commit found means unverified, never not delivered)' : ''}`);
  ctx.io.out(`layers: tender ${countable}; with an accepted project requirement ${sum('bridged')}; reaching a ticket ${sum('reaching')}; done ${sum('finished')}`);
  ctx.io.out(`${sum('fragment') ? `fragments (waive?): ${sum('fragment')} headings or names, ${st.cfg.excludeFragments ? 'not counted (spec.fragments.exclude)' : 'counted until waived'} (plangraph spec gaps lists them); ` : ''}proposals waiting: ${pending.size}; general (before the first module): ${general}; unplaced: ${unplaced}; suspect links: ${rows.filter((r) => r.suspect).length}`);
  const pctOf = (x: number | null): string => (x === null ? '-' : `${x}%`);
  const per = new Map(mods.map((m) => [m.module, bound(rows.filter((r) => r.module === m.module))] as const));
  say(ctx, 'spec-status', mods.map((m) => `${oneLine(m.title, 60)} | reqs ${m.reqs} mandatory ${m.mandatory} covered ${m.covered} partial ${m.partial} specified ${m.specified} no-task ${m.uncovered} pending ${m.pending} waived ${m.waived}${m.fragment ? ` fragment ${m.fragment}` : ''} | layers ${m.reqs - m.waived} > ${m.bridged} > ${m.reaching} > ${m.finished} | covered${mark} ${pctOf(m.pctCovered)} done${mark} ${pctOf(m.pctDone)} delivered${mark} ${sayBounds(per.get(m.module) as Bounds)} | stage ${oneLine(m.stage || '-', 20)} deadline ${m.deadline ?? '-'} ready ${m.ready ?? '-'}${m.unplanned ? ` (${m.unplanned} unplanned)` : ''}${m.late === true ? ' LATE' : ''}`));
  const tiers = { history: 0, cache: 0, plan: 0, none: 0 }, dis = { plan_lags: 0, reopened: 0 };
  for (const v of del.tickets.values()) { tiers[v.tier]++; if (v.disagree !== null) dis[v.disagree]++; }
  ctx.io.data?.({ modules: mods.map((m) => ({ ...m, delivered: per.get(m.module) })), totals: { requirements: sum('reqs'), covered: sum('covered'), partial: sum('partial'), specified: sum('specified'), bridged: sum('bridged'), reaching: sum('reaching'), finished: sum('finished'), pending: sum('pending'), uncovered: sum('uncovered'), waived: sum('waived'), fragments: sum('fragment') },
    headline: { published: gate.publish, label, pct_covered: pcCovered, delivered_lower_pct: all.pctLower, delivered_upper_pct: all.pctUpper, reason: gate.reason }, delivered: { ...all, tickets: { by_tier: tiers, disagree: dis, with_revert: del.inputs.reverts }, code_rows: del.inputs.code }, audit,
    proposals_waiting: pending.size, general, unplaced }, { next: ['plangraph spec gaps', 'plangraph spec delivered'] });
  return 0;
}

/** What the decisions say about each statement that has an accepted one: its fingerprint, the accepted targets and their fingerprints, and whether the cover is full or partial (an audit label is stale when any of it changed). */
export function auditNow(st: State, rows: readonly ReqCov[]): Map<string, AuditNow> {
  const out = new Map<string, AuditNow>(), fp = new Map(st.reqs.map((r) => [r.id, r.fp] as const)), state = new Map(rows.map((r) => [r.id, r.state] as const));
  for (const id of new Set(st.decisions.filter((d) => d.decision === 'accepted' && d.ticket !== '').map((d) => d.req))) {
    const ds = st.decisions.filter((d) => d.req === id && d.decision === 'accepted' && d.ticket !== '').sort((a, b) => cmp(a.ticket, b.ticket));
    const stat = state.get(id);
    if (!fp.has(id) || stat === undefined || stat === 'waived' || stat === 'informational') continue;
    out.set(id, { fp: fp.get(id) as string, nodes: ds.map((d) => d.ticket).join(','), nfp: ds.map((d) => (d.kind === 'requirement' ? st.project.get(d.ticket)?.fp : d.tfp) ?? '').join(','), stored: ds.some((d) => d.covers === 'partial') ? 'partial' : 'covered' });
  }
  return out;
}

export async function specDelivered(ctx: Ctx, args: Args<{ module?: string; state?: string; limit?: number }>): Promise<number> {
  const st = loadState(ctx), { rows, facts } = covered(ctx, st), mod = args.values.module !== undefined ? needModule(st.modules, args.values.module) : null, want = args.values.state;
  if (want !== undefined && !(DELIV_STATES as readonly string[]).includes(want)) throw usage(`--state: one of ${DELIV_STATES.join(', ')}`);
  const del = deliveredOf(ctx, st, rows, facts), title = new Map(st.modules.map((m) => [m.id, m.title] as const)), max = limitOf(args.values.limit);
  const list = rows.filter((r) => del.statements.has(r.id) && (mod === null || r.module === mod.id) && (want === undefined || (del.statements.get(r.id) as StatementVerdict).state === want)).sort((a, b) => cmp(a.module, b.module) || a.line - b.line || cmp(a.id, b.id));
  const line = (r: ReqCov): string => {
    const v = del.statements.get(r.id) as StatementVerdict, ts = v.weakest.map((k) => { const t = del.tickets.get(k); return `${oneLine(k, 40)} ${t?.state ?? '?'} via ${t?.tier ?? '?'}${t?.disagree ? ` (${t.disagree})` : ''}: ${t?.why ?? ''}`; });
    return `${r.id} line ${r.line} [${oneLine(title.get(r.module) ?? '(unplaced)', 40)}] ${v.state}${ts.length ? ` <- ${ts.join('; ')}` : ''}: ${oneLine(r.text, 120)}`;
  };
  ctx.io.out(`${list.length} statement(s)${want !== undefined ? ` in state ${want}` : ''}; every state names the tickets that set it and where their status came from`);
  say(ctx, 'spec-delivered', list.slice(0, max).map(line));
  if (list.length > max) ctx.io.out(`omitted ${list.length - max}: --limit N (up to ${MAX_SHOWN}), --module M or --state S narrows`);
  ctx.io.data?.({ statements: list.slice(0, max).map((r) => { const v = del.statements.get(r.id) as StatementVerdict; return { id: r.id, line: r.line, module: r.module, state: v.state, tickets: v.weakest }; }), total: list.length }, { next: ['plangraph status --spec'] });
  return 0;
}

export async function specCheck(ctx: Ctx): Promise<number> {
  const st = loadState(ctx), lines: string[] = [];
  let bad = 0;
  for (const p of st.cfg.problems) { lines.push(oneLine(p, 120)); bad++; }
  const byId = new Map(st.reqs.map((r) => [r.id, r] as const)), tickets = new Set(st.tickets.map((t) => str(t.key)));
  for (const l of st.links) {
    if (l.attrs.why !== 'spec-confirmed') continue;
    const target = resolveTo(l.to, st), r = byId.get(target);
    if (r === undefined) { lines.push(`DANGLING_LINK ${oneLine(l.from, 60)} ${oneLine(l.to, 40)}`); bad++; } else if (target !== l.to || (typeof l.attrs.fp === 'string' && l.attrs.fp !== r.fp)) { lines.push(`SUSPECT_LINK ${oneLine(l.from, 60)} ${r.id} (the requirement text changed: read it, then spec accept ${r.id} --suspect-ok)`); bad++; }
  }
  const known = new Set(st.nodes.map((n) => n.id));
  const allReq = new Set(readNodeKind(ctx, 'requirement').map((n) => n.id));
  for (const d of st.decisions) {
    if (d.kind !== 'requirement' || d.decision !== 'accepted') continue;
    const id = resolveTo(d.req, st), r = byId.get(id), t = st.project.get(d.ticket);
    if (r === undefined || !allReq.has(d.ticket)) continue; // an orphan, reported below
    if (id !== d.req || (d.fp !== undefined && d.fp !== r.fp) || t === undefined || (d.tfp !== undefined && d.tfp !== t.fp)) { lines.push(`SUSPECT_LINK ${r.id} ${oneLine(d.ticket, 40)} (the statement or the project requirement changed: read both, then spec accept ${r.id} --suspect-ok)`); bad++; }
  }
  for (const d of st.decisions) if (!known.has(d.req) || (d.kind === 'requirement' ? !allReq.has(d.ticket) : d.ticket !== '' && !tickets.has(d.ticket))) { lines.push(`DECISION_ORPHAN ${oneLine(d.req, 40)} ${oneLine(d.ticket, 60)}`); bad++; }
  for (const m of st.modules) if (m.expected === true && !st.reqs.some((r) => r.module === m.id || r.module.startsWith(`${m.id}.`))) lines.push(`DECLARED_EMPTY ${oneLine(m.title, 80)}`);
  ctx.io.out(bad === 0 ? `spec: ok (${st.reqs.length} requirement(s), ${st.links.filter((l) => l.attrs.why === 'spec-confirmed').length} confirmed link(s))` : `spec: ${bad} problem(s)`);
  say(ctx, 'spec-check', lines);
  ctx.io.data?.({ problems: bad, lines }, { next: [] });
  return bad === 0 ? 0 : 1;
}
