// The files of the spec feature, all text, one JSON object per line in canonical order, written atomically and never through a symlink:
//   spec/modules.jsonl      (committed) the modules of each document: id, doc, title, level, parent, stage, line, expected, code_module (owner-set)
//   spec/decisions.jsonl    (committed) what the owner or the skill decided: accepted, rejected or waived, per requirement and ticket
//   spec/audit.jsonl       (committed) the labels a second reader gave to accepted decisions: statement, label, who, when, the text fingerprints it was given
//   cache/spec-proposals.jsonl (derived, git-ignored) the ranked candidates of `spec propose`; regenerated freely, never authoritative
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { parseJsonl, presentDataFile, readDataCapped } from '../jsonl.ts';
import { canonFile } from '../store.ts';
import type { AuditLabel } from './audit.ts';

type Row = Record<string, unknown>;
const MAX_BYTES = 16 * 1024 * 1024;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isStr = (v: unknown): v is string => typeof v === 'string';
const optStr = (r: Row, k: string): string | null => (r[k] !== undefined && !isStr(r[k]) ? `"${k}" must be a string` : null);

export interface SpecModule { id: string; doc: string; title: string; level: number; parent: string; stage: string; line: number; expected?: true; code_module?: string }
/** `ticket` names a plan ticket, or, with `kind` `requirement`, a project requirement (the bridge); `fp` and `tfp` are the fingerprints of the spec statement and of the project requirement's text when it was accepted */
export interface SpecDecision { req: string; ticket: string; decision: 'accepted' | 'rejected' | 'waived'; covers: 'full' | 'partial' | ''; by: string; at: string; why: string; kind?: 'requirement'; fp?: string; tfp?: string;
  /** what the judge said it relied on: a verbatim excerpt of the target's text (checked when recorded), and how sure it was; absent on rows of earlier versions (read as `medium`) */
  quote?: string; confidence?: 'low' | 'medium' | 'high' }
/** `cited`: the target names the statement's lines in its own text (`cite` says which lines, and whether the statement holds the whole range: `exact`, or only meets it: `range`) */
export interface Proposal { req: string; ticket: string; kind?: 'requirement'; score: number; signals: string[]; conf: 'cited' | 'high' | 'medium' | 'low'; rank: number; ambiguous?: true; cite?: { from: number; to: number; kind: 'exact' | 'range' }; fp_req: string; fp_ticket: string }

interface FileSpec { file: string; order: string[]; sort: (r: Row) => string; problem: (r: Row) => string | null; mode: number }
const MODULES: FileSpec = {
  file: 'spec/modules.jsonl', order: ['id', 'doc', 'title', 'level', 'parent', 'stage', 'line', 'expected', 'code_module'], mode: 0o644, sort: (r) => String(r.id),
  problem: (r) => (!isStr(r.id) || !/^smod:[a-z0-9][a-z0-9._:-]{0,119}$/.test(r.id) ? '"id" is not a spec module id' : !isStr(r.doc) ? '"doc" must be a string' : !isStr(r.title) ? '"title" must be a string' : !Number.isSafeInteger(r.level) ? '"level" must be a whole number' : !Number.isSafeInteger(r.line) ? '"line" must be a whole number' : (optStr(r, 'parent') ?? optStr(r, 'stage') ?? optStr(r, 'code_module'))),
};
const DECISIONS: FileSpec = {
  file: 'spec/decisions.jsonl', order: ['req', 'ticket', 'kind', 'decision', 'covers', 'by', 'at', 'why', 'fp', 'tfp', 'confidence', 'quote'], mode: 0o644, sort: (r) => `${String(r.req)}\u0000${String(r.ticket)}\u0000${String(r.decision)}`,
  problem: (r) => (!isStr(r.req) || r.req === '' ? '"req" must be a requirement id' : !isStr(r.ticket) ? '"ticket" must be a string' : !['accepted', 'rejected', 'waived'].includes(r.decision as string) ? '"decision" must be accepted, rejected or waived' : !['full', 'partial', ''].includes(r.covers as string) ? '"covers" must be full, partial or empty' : r.kind !== undefined && r.kind !== 'requirement' ? '"kind" must be requirement' : r.confidence !== undefined && !['low', 'medium', 'high'].includes(r.confidence as string) ? '"confidence" must be low, medium or high' : (optStr(r, 'by') ?? optStr(r, 'at') ?? optStr(r, 'why') ?? optStr(r, 'fp') ?? optStr(r, 'tfp') ?? optStr(r, 'quote'))),
};
const AUDIT: FileSpec = {
  file: 'spec/audit.jsonl', order: ['req', 'label', 'by', 'at', 'stored', 'fp', 'nodes', 'nfp', 'note'], mode: 0o644, sort: (r) => `${String(r.req)}\u0000${String(r.by)}\u0000${String(r.at)}`,
  problem: (r) => (!isStr(r.req) || r.req === '' ? '"req" must be a requirement id' : !['covered', 'partial', 'not_covered', 'not_testable'].includes(r.label as string) ? '"label" must be covered, partial, not_covered or not_testable' : !['covered', 'partial', 'unfrozen'].includes(r.stored as string) ? '"stored" must be covered, partial or unfrozen' : !isStr(r.by) || !isStr(r.at) || !isStr(r.fp) || !isStr(r.nodes) || !isStr(r.nfp) ? '"by", "at", "fp", "nodes" and "nfp" must be strings' : optStr(r, 'note')),
};
const PROPOSALS: FileSpec = {
  file: 'cache/spec-proposals.jsonl', order: ['req', 'ticket', 'kind', 'rank', 'score', 'conf', 'signals', 'ambiguous', 'cite', 'fp_req', 'fp_ticket'], mode: 0o600, sort: (r) => `${String(r.req)}\u0000${String(1000 + Number(r.rank))}\u0000${String(r.ticket)}`,
  problem: (r) => (!isStr(r.req) || !isStr(r.ticket) ? '"req" and "ticket" must be strings' : !(typeof r.score === 'number' && Number.isFinite(r.score)) ? '"score" must be a number' : !['cited', 'high', 'medium', 'low'].includes(r.conf as string) ? '"conf" must be cited, high, medium or low' : !Array.isArray(r.signals) ? '"signals" must be a list' : null),
};

function read(dir: string, s: FileSpec): Row[] {
  const f = path.join(dir, s.file);
  if (!presentDataFile(f)) return [];
  return parseJsonl(readDataCapped(f, MAX_BYTES), s.file, { validate: s.problem });
}
function write(dir: string, s: FileSpec, rows: readonly Row[]): void {
  const f = path.join(dir, s.file), text = canonFile(rows, { file: s.file, order: s.order, sets: [], defaults: {}, id: s.sort, sort: s.sort } as never);
  if (text === '' && !fs.existsSync(f)) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  writeAtomicSafe(f, text, { root: dir, mode: s.mode });
}

export const readSpecModules = (dir: string): SpecModule[] => read(dir, MODULES) as unknown as SpecModule[];
export const writeSpecModules = (dir: string, rows: readonly SpecModule[]): void => write(dir, MODULES, rows as unknown as Row[]);
/** What a decision is about: the statement and the target. A waiver and a `complete` mark have no target, so the kind of decision tells them apart. */
const identity = (r: { req: string; ticket: string; kind?: string; decision: string }): string => `${r.req}\u0000${r.ticket}\u0000${r.kind ?? ''}\u0000${r.ticket === '' ? r.decision : ''}`;
/** The decisions with the latest one per statement and target kept: the later `at` wins, and among equal days the later row of the file. A file written by an earlier version may hold several. */
export function latestDecisions(rows: readonly SpecDecision[]): SpecDecision[] {
  const out = new Map<string, SpecDecision>();
  for (const r of rows) { const k = identity(r), old = out.get(k); if (old === undefined || r.at >= old.at) out.set(k, r); }
  return [...out.values()];
}
export const readSpecDecisions = (dir: string): SpecDecision[] => latestDecisions(read(dir, DECISIONS) as unknown as SpecDecision[]);
export const writeSpecDecisions = (dir: string, rows: readonly SpecDecision[]): void => write(dir, DECISIONS, rows as unknown as Row[]);
export const readAuditLabels = (dir: string): AuditLabel[] => read(dir, AUDIT) as unknown as AuditLabel[];
export const writeAuditLabels = (dir: string, rows: readonly AuditLabel[]): void => write(dir, AUDIT, rows as unknown as Row[]);
export const readProposals = (dir: string): Proposal[] => read(dir, PROPOSALS) as unknown as Proposal[];
export const writeProposals = (dir: string, rows: readonly Proposal[]): void => write(dir, PROPOSALS, rows as unknown as Row[]);

/** The modules of `doc` replaced by `fresh`; an owner-set `code_module` of a row that keeps its id stays. Rows of other documents are untouched. */
export function mergeSpecModules(existing: readonly SpecModule[], doc: string, fresh: readonly SpecModule[]): SpecModule[] {
  const old = new Map(existing.filter((m) => m.doc === doc).map((m) => [m.id, m] as const));
  const next = fresh.map((m) => { const o = old.get(m.id); return o?.code_module !== undefined && o.code_module !== '' ? { ...m, code_module: o.code_module } : m; });
  return [...existing.filter((m) => m.doc !== doc), ...next].sort((a, b) => cmp(a.id, b.id));
}
/** Records one decision: it replaces any earlier decision about the same statement and target (an acceptance, then a rejection, then an acceptance again leaves one row). */
export function addDecision(rows: readonly SpecDecision[], d: SpecDecision): SpecDecision[] {
  const k = identity(d);
  return [...rows.filter((r) => identity(r) !== k), d];
}
