// Output rendering for the plangraph CLI: everything an agent reads goes through here so it is small, stable and bounded.
// Pure functions: strings in, strings out. No console, no process, no clock.
// Guarantees: deterministic, no ANSI, no trailing spaces, no trailing blank lines.
import { capacityFor } from './capacity.ts';
import { frozenTest } from './frozen.ts';
import { sanitizeText, oneLine, fenceInline } from './sanitize.ts';
import { steerLine } from './steer.ts';
import type { Model } from './model.ts';

/** renderCard's meta: the source fingerprint, whether the index is stale, the plan dir as the repo names it. Other fields are ignored. */
export interface CardMeta { fp?: unknown; stale?: unknown; problems?: unknown; dir?: string; progress?: string; [extra: string]: unknown }
/** The model fields renderCard reads. */
export type CardModel = Pick<Model, 'tickets' | 'edges' | 'sched' | 'config'> & { findings?: Model['findings'] | null; capacity?: Model['capacity'] };

export const CARD_BUDGET = 250;

/** A plan epic id whose slug was shortened (lib/integrations/superpowers.ts planSlug: the first 38 characters of a long plan name, `-` and 8 hex digits of its hash). */
const SHORTENED_EPIC = /^sp:[^/\s]{29,}-([0-9a-f]{8})$/;
/** How a person is shown a plan epic whose id was shortened: `sp:...-65ce261d (Plan title)`, since the id alone no longer says which plan it is. The id stays what is stored and
 * what commands take; this is a label to read. `title` is the epic's title already made safe by the caller (fenced inline or one line). null when the id was not shortened or has no title: print the id as before. */
export function epicLabel(id: string, title: string): string | null {
  const m = SHORTENED_EPIC.exec(id);
  return m && title ? `sp:...-${m[1]} (${title})` : null;
}

// Token estimate used everywhere in the project: ceil(chars / 4). A convention, not a tokenizer: the real count of the current Claude
// tokenizer is UNVERIFIED for this output (test/token-calibration.json keeps factor 1.0 until count_tokens is run; docs/TOKENS.md).
/** Characters per token. 4 until `countTokens` in evals/ab/run.ts (EVAL_LIVE, owner API key) measures the real value; then set it here from `calibrate`. */
export const CHARS_PER_TOKEN = 4;
export const estTokens = (s: unknown): number => Math.ceil(String(s).length / CHARS_PER_TOKEN);

// Strip escape sequences and invisible/control characters (sanitizeText), trailing spaces/tabs on every line and trailing blank lines.
export const clean = (text: unknown): string => sanitizeText(text, { max: Infinity }).split('\n').map((l) => l.replace(/[ \t\r]+$/, '')).join('\n').replace(/\n+$/, '');

// Keep the first `limit` lines and replace the rest with ONE marker line stating exactly how many were dropped.
// marker may contain {n}; default '... {n} more'.
export function bound(lines: readonly string[], { limit = 20, marker = '... {n} more' }: { limit?: number; marker?: string } = {}): string[] {
  if (lines.length <= limit) return lines.slice();
  const n = lines.length - Math.max(0, limit);
  return [...lines.slice(0, Math.max(0, limit)), marker.replace('{n}', String(n))];
}

/** Consecutive keys that share the text before their last `/` (at least two of them) form one group with that prefix; every other key is a group of its own with prefix null.
 *  A key for which `safe` is false (one that must be fenced when printed) never joins a group. The keys are given in the order to print them (sorted). */
export function groupKeys(keys: readonly string[], safe: (key: string) => boolean = () => true): Array<{ prefix: string | null; keys: string[] }> {
  const out: Array<{ prefix: string | null; keys: string[] }> = [];
  const pre = (k: string): string | null => { const i = k.lastIndexOf('/'); return i > 0 && safe(k) ? k.slice(0, i) : null; };
  for (let i = 0; i < keys.length;) {
    const p = pre(keys[i] as string);
    let j = i + 1;
    if (p !== null) while (j < keys.length && pre(keys[j] as string) === p) j++;
    if (p !== null && j - i >= 2) out.push({ prefix: p, keys: keys.slice(i, j) as string[] });
    else for (let k = i; k < j; k++) out.push({ prefix: null, keys: [keys[k] as string] });
    i = j;
  }
  return out;
}

// The versioned machine format (v2). Keys are short and in a fixed order; compact JSON (no whitespace). `data` is the command's own
// structured answer ({ lines } for a command without a data builder), `ok`/`exit` repeat the exit code so a captured envelope is
// self-contained, `fresh` is { fp, built } (first 8 hex of the fingerprint of the text now / of the text the index was built from) or
// null when the command read no index, `next` holds 0-3 exact follow-up commands. Additive fields never bump `v`.
const ENVELOPE_VERSION = 2;
export const envelope = (command: string | undefined, data: unknown, { fresh = null, ok = true, exit = 0, next = [] }: { fresh?: unknown; ok?: boolean; exit?: number; next?: string[] } = {}): string => JSON.stringify({ v: ENVELOPE_VERSION, cmd: command ?? null, ok, exit, data, fresh, next });

// Truncate at a line boundary so that estTokens(result + '\n') <= maxTokens, ending with ONE marker `... N more lines`.
export function budget(text: unknown, maxTokens: number): { text: string; truncated: boolean; omitted: number } {
  const t = clean(text);
  if (estTokens(t + '\n') <= maxTokens) return { text: t, truncated: false, omitted: 0 };
  const lines = t.split('\n'), n = lines.length;
  const prefix: number[] = [0]; for (const l of lines) prefix.push((prefix[prefix.length - 1] as number) + l.length + 1); // prefix starts with one entry and only grows
  for (let k = n - 1; k >= 0; k--) {
    const marker = `... ${n - k} more lines`;
    if (Math.ceil(((prefix[k] as number) + marker.length + 1) / 4) <= maxTokens) return { text: clean(lines.slice(0, k).concat(marker).join('\n')), truncated: true, omitted: n - k }; // prefix has n + 1 entries and 0 <= k < n
  }
  return { text: clean(t.slice(0, Math.max(0, maxTokens * 4 - 1))), truncated: true, omitted: n };
}

// Verbosity convention: terse by default, `-v`/`--verbose` expanded, `--json` machine envelope. Returns the remaining args.
export function outputMode(argv: readonly string[]): { verbose: boolean; json: boolean; args: string[] } {
  const verbose = argv.includes('-v') || argv.includes('--verbose'), json = argv.includes('--json');
  return { verbose, json, args: argv.filter((a) => a !== '-v' && a !== '--verbose' && a !== '--json') };
}

// ---- session-start card ----
// Cache-stable: the card is a pure function of the model and the source fingerprint (no clock, no relative age, no mtime, no "?"), so
// the same data gives the same bytes in every session, resume and eval run (docs/research/ai-engineering.md 1.4). Usage guidance is not
// repeated here: `plangraph explain` owns it; the card ends with one fixed steer line (lib/steer.ts: use plangraph for plan questions, do not read
// the plan dir's JSONL). The only conditional line, STALE, is the last.
// Card fields (verdicts, owners, finding kinds) are data: one line each (no embedded newline can forge a card line), then cut, and each
// card line that lists them holds the list inside one inline <untrusted> fence (fenceInline); our labels and `none` stay outside.
const short = (s: unknown, n: number = 16): string => oneLine(s, 4000).slice(0, n);
const top = (entries: readonly string[], limit: number): string => bound(entries, { limit, marker: '+{n} more' }).join(', ');
export const CARD_STALE = 'STALE: index older than text, run `plangraph maintain build`';
/** The card identity: the first 8 hex digits of the source fingerprint (anything else in the input is dropped), or `unbuilt`. */
const cardId = (fp: unknown): string => String(fp ?? '').replace(/[^0-9a-f]/g, '').slice(0, 8) || 'unbuilt';

// renderCard(model, { fp, stale }, {maxTokens}) -> text (no trailing newline) with estTokens(text + '\n') <= maxTokens (default 250).
// fp: the source fingerprint of the text (src/db.ts); stale: true when the index no longer matches that text; dir: the plan dir as the
// repo names it (default `.plangraph`), printed in the steer line. Any other meta field (a clock, an mtime) is ignored. Lines carry a priority (lower = more important); when over budget the least important lines are
// dropped whole and one `... N lines omitted` line says so. Identity and size (priority 0) and STALE are never dropped (except by the
// final hard cut).
export function renderCard(model: CardModel, meta: CardMeta = {}, { maxTokens = CARD_BUDGET }: { maxTokens?: number } = {}): string {
  const lines: Array<{ p: number; text: string; i: number }> = []; const add = (p: number, text: string) => { if (text) lines.push({ p, text, i: lines.length }); };
  let first = Infinity, last = -Infinity; const people = new Set<string>();
  for (const s of model.sched.values()) {
    if (Number.isInteger(s.sprint)) { if ((s.sprint as number) < first) first = s.sprint as number; if ((s.sprint as number) > last) last = s.sprint as number; } // Number.isInteger is the check
    if (s.owner) people.add(s.owner);
  }
  const range = first <= last ? `S${first}-S${last}` : 'no sprints';
  add(0, `plangraph ${cardId(meta.fp)} | ${model.tickets.size} tickets, ${model.edges.length} links, ${range}, ${people.size} ${people.size === 1 ? 'person' : 'people'}`);
  if (typeof meta.progress === 'string') add(1, meta.progress); // computed by `maintain refresh` (lib/card-progress.ts); the card only prints it

  const vc = new Map<string, number>(); for (const t of model.tickets.values()) { const v = short(t.verdict || 'unrated', 20); vc.set(v, (vc.get(v) || 0) + 1); }
  const vs = [...vc].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([v, c]) => `${c} ${v}`);
  if (vs.length) add(1, 'verdicts: ' + fenceInline(top(vs, 5), 400));

  // the frozen-history rule (lib/frozen.ts), as in plangraph check: a cell is over cap only when it holds a free ticket with story points
  const frozen = frozenTest(model as Model), load = new Map<string, number>(), withFree = new Set<string>();
  for (const [k, s] of model.sched) { const id = s.owner + '\u0000' + s.sprint, sp = (model.tickets.get(k) || {}).sp || 0; load.set(id, (load.get(id) || 0) + sp); if (sp > 0 && model.tickets.has(k) && !frozen(k)) withFree.add(id); }
  const over: Array<{ o: string; sprint: number; x: number }> = [];
  for (const [id, sp] of load) { const [o, sprint] = id.split('\u0000') as [string, string]; const x = sp - capacityFor(o, +sprint, model.capacity ?? [], model.config); if (x > 0 && withFree.has(id)) over.push({ o, sprint: +sprint, x }); } // every load id joins an owner and a sprint
  over.sort((a, b) => b.x - a.x || (a.o < b.o ? -1 : a.o > b.o ? 1 : a.sprint - b.sprint));
  add(2, 'over cap: ' + (over.length ? fenceInline(top(over.map((r) => `${short(r.o)} S${r.sprint} +${r.x}`), 3), 400) : 'none'));

  // what can start now (the caller counts with lib/ready.ts; garbage or absent counts print nothing): the line an agent plans its first step from
  const wk = meta.work as Record<string, unknown> | undefined, n = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
  if (wk && typeof wk === 'object') {
    const d = n(wk.done), r = n(wk.ready), w = n(wk.waiting);
    if (d !== null && r !== null && w !== null) add(1, `work: ${d} done, ${r} can start now, ${w} cannot start yet`);
  }

  const fc = new Map<string, number>(); for (const f of model.findings || []) { const k = short(f.kind, 20); fc.set(k, (fc.get(k) || 0) + 1); }
  const fs = [...fc].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, c]) => `${k} ${c}`);
  if (fs.length) add(3, 'findings: ' + fenceInline(top(fs, 3), 400));
  add(4, steerLine(meta.dir));

  // STALE (when applicable) is appended after the budgeted body, so in the abnormal case only the tail differs.
  // The store line (problem files the readers skipped) goes first in the tail, so STALE stays the last line.
  const problems = Number.isSafeInteger(meta.problems) && (meta.problems as number) > 0 ? (meta.problems as number) : 0;
  const tail = (problems ? `\nstore: ${problems} problem files (run plangraph check)` : '') + (meta.stale === true ? `\n${CARD_STALE}` : '');
  const max = maxTokens - (tail ? estTokens(tail) : 0);
  const render = (ls: typeof lines) => ls.sort((a, b) => a.i - b.i).map((l) => l.text).join('\n');
  const all = render(lines.slice());
  if (estTokens(all + '\n') <= max) return clean(all + tail);
  const byPrio = lines.slice().sort((a, b) => a.p - b.p || a.i - b.i);
  const kept: typeof lines = [];
  for (let n = 0; n < byPrio.length; n++) {
    const cand = kept.concat(byPrio[n] as (typeof lines)[number]); const dropped = byPrio.length - cand.length; // n < byPrio.length (loop bound)
    const text = render(cand.slice()) + (dropped ? `\n... ${dropped} lines omitted` : '');
    if ((byPrio[n] as (typeof lines)[number]).p > 0 && estTokens(text + '\n') > max) break; // priority-0 lines are always kept; n < byPrio.length (loop bound)
    kept.push(byPrio[n] as (typeof lines)[number]); // n < byPrio.length (loop bound)
  }
  const dropped = byPrio.length - kept.length;
  return clean(budget(render(kept) + (dropped ? `\n... ${dropped} lines omitted` : ''), Math.max(1, max)).text + tail);
}

const INTENT_MAX_MODULES = 8;
export interface IntentData { progress: string | null; mods: ReadonlyArray<{ id: string; pct: number | null; pts: number; open: number }> | null; modules: number; scope: string | null; one: { id: string; pct: number | null; pts: number; open: number } | null }
const modLine = (m: { id: string; pct: number | null; pts: number; open: number }): string => `mod:${String(m.id).replace(/^mod:/, '').replace(/[^a-z0-9-]/gi, '?').slice(0, 40)} ${m.pct === null ? '?' : Math.round(m.pct)}% ${Math.round(m.pts)} pts, ${m.open} open`;
/** Fact lines for a progress, eta, scope or module question. Only numbers and fixed words; an enumeration (the modules) is complete (at most 8) or replaced by its exact total and the command. */
export function intentFacts(intent: 'progress' | 'eta' | 'scope' | 'module', d: IntentData): string[] {
  const out: string[] = [];
  if (intent === 'module') { if (d.one) out.push(modLine(d.one)); else if (d.progress) out.push(d.progress); return out; }
  if (intent === 'scope') { if (d.scope) out.push(d.scope); else if (d.progress) out.push(d.progress); return out; }
  if (d.progress) out.push(d.progress);
  if (intent === 'eta') { out.push('per module: plangraph forecast --by module'); return d.progress ? out : []; }
  if (d.modules > 0 && d.modules <= INTENT_MAX_MODULES && d.mods && d.mods.length === d.modules) out.push(...[...d.mods].sort((a, b) => b.open - a.open).map(modLine));
  else if (d.modules > INTENT_MAX_MODULES) out.push(`${d.modules} modules: plangraph status --modules`);
  return d.progress ? out : [];
}
