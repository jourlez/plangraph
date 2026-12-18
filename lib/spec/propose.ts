// Candidate links between requirements and tickets: TF-IDF cosine over folded, stemmed words and word pairs, plus structural signals. A generator of
// candidates only: nothing here is a decision, and nothing is written. Deterministic (sorted terms, rounded scores, explicit tie-breaks). No model, no network.
// Rules that keep the output honest: a lexical score alone is never `high` unless the best candidate beats the next by a clear margin (a tie or near tie
// is `ambiguous`, with no top pick); a ticket proposed to many requirements loses a band; a ticket in another language than the document is capped at `low`
// unless a configured synonym joins the two texts.
import type { CiteHit } from './cite.ts';
import type { LinkConfig } from './config.ts';
import type { Lexicon } from './lexicon.ts';
import { guessLang, stemWord } from './lexicon.ts';
import type { Proposal } from './store.ts';
import { sha, words } from './text.ts';

export interface PropReq { id: string; text: string; lead?: string; module: string; moduleTitle: string; fp: string; lang: string }
export interface PropTicket { key: string; text: string; epic: string; codeModule: string }
export interface PropInput {
  reqs: readonly PropReq[]; tickets: readonly PropTicket[]; lexicons: ReadonlyMap<string, Lexicon>; cfg: Pick<LinkConfig, 'topK' | 'minScore' | 'high' | 'medium' | 'synonyms' | 'moduleMatch' | 'bridge' | 'prior'>;
  /** `req id`, NUL, `ticket key`: pairs not to propose (rejected, or already linked) */
  excluded: ReadonlySet<string>;
  /** spec module id -> code module id (owner-set) */
  codeModules: ReadonlyMap<string, string>;
  /** spec module id -> epics of the tickets already confirmed for requirements of that module */
  neighborEpics: ReadonlyMap<string, ReadonlySet<string>>;
  /** the statements the tickets (here: the project requirements) cite by line: they head the list as band `cited`, whatever the words say */
  cited?: readonly CiteHit[];
}
const BIGRAM = 0.6, GRAM = 0.35, BOOST = 0.1, MARGIN = 1.5, BROAD = 5, PRIOR_EPICS = 3, PRIOR_MIN = 0.1, PRIOR_FLOOR = 0.6, GRAM_N = 4, GRAM_MIN_WORD = 6;
const BAND = ['low', 'medium', 'high'] as const;

/** Terms of a text: folded words, synonym groups replaced by one group term, stop words dropped, suffixes stripped, then the word pairs. */
export function tokenize(text: string, lex: Lexicon | null, syn: ReadonlyMap<string, string>, grams = false): { terms: Map<string, number>; groups: Set<string> } {
  const out: string[] = [], groups = new Set<string>(), raw: string[] = [];
  for (const w of words(text)) {
    const g = syn.get(w);
    if (g !== undefined) { out.push(g); groups.add(g); continue; }
    if (lex !== null && lex.stop.has(w)) continue;
    if (w.length < 2 && !/\d/.test(w)) continue;
    out.push(stemWord(w, lex));
    if (grams && w.length >= GRAM_MIN_WORD && !/\d/.test(w)) raw.push(w);
  }
  const terms = new Map<string, number>();
  for (const t of out) terms.set(t, (terms.get(t) ?? 0) + 1);
  // the bridge between languages: character four-grams of the longer words, a weak signal (domain words often share stems: `reportes`, `reports`)
  for (const w of raw) for (let i = 0; i + GRAM_N <= w.length; i++) { const g = `#${w.slice(i, i + GRAM_N)}`; terms.set(g, (terms.get(g) ?? 0) + 1); }
  for (let i = 0; i + 1 < out.length; i++) { const b = `${out[i]}_${out[i + 1]}`; terms.set(b, (terms.get(b) ?? 0) + 1); }
  return { terms, groups };
}
const synonymMap = (groups: readonly (readonly string[])[]): Map<string, string> => {
  const m = new Map<string, string>();
  for (const [i, g] of groups.entries()) for (const term of g) for (const w of words(term)) if (!m.has(w)) m.set(w, `~g${i}`);
  return m;
};

/** For each group of `from`, the keys of `to` whose summed word terms are closest (cosine over tf-idf of the two collections together), at least `min`, at most `k`. */
function nearest(from: ReadonlyMap<string, Map<string, number>>, to: ReadonlyMap<string, Map<string, number>>, k: number, min: number): Map<string, Set<string>> {
  const df = new Map<string, number>(), all = [...from.values(), ...to.values()];
  for (const d of all) for (const t of d.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const vec = (d: Map<string, number>): { w: Map<string, number>; norm: number } => {
    const w = new Map<string, number>();
    let sq = 0;
    for (const t of [...d.keys()].sort()) { const v = (1 + Math.log(d.get(t) as number)) * Math.log(1 + all.length / (df.get(t) as number)); w.set(t, v); sq += v * v; }
    return { w, norm: Math.sqrt(sq) };
  };
  const tv = new Map([...to].map(([key, d]) => [key, vec(d)] as const));
  const out = new Map<string, Set<string>>();
  for (const [key, d] of [...from].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const me = vec(d), scored: [string, number][] = [];
    if (me.norm > 0) for (const [other, v] of tv) {
      if (v.norm === 0) continue;
      let dot = 0;
      for (const [t, x] of me.w) dot += x * (v.w.get(t) ?? 0);
      const c = dot / (me.norm * v.norm);
      if (c >= min) scored.push([other, c]);
    }
    out.set(key, new Set(scored.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, k).map((x) => x[0])));
  }
  return out;
}

export function propose(input: PropInput): Proposal[] {
  const { reqs, tickets, cfg } = input, syn = synonymMap(cfg.synonyms), all = [...input.lexicons.values()];
  const fallback = all[0] ?? null;
  const rt = reqs.map((r) => tokenize(`${r.text} ${r.lead ?? ''} ${r.moduleTitle}`, input.lexicons.get(r.lang) ?? null, syn, cfg.bridge));
  const tLang = tickets.map((t) => guessLang(t.text, all)), tt = tickets.map((t, i) => tokenize(t.text, (tLang[i] === null ? null : input.lexicons.get(tLang[i] as string)) ?? input.lexicons.get(reqs[0]?.lang ?? '') ?? fallback, syn, cfg.bridge));
  // module prior: the plan epics whose tickets read like the module's statements (aggregated per group, so one dense epic text meets one dense module text)
  const prior = ((): Map<string, Set<string>> => {
    if (!cfg.prior) return new Map();
    const mods = new Map<string, Map<string, number>>(), epics = new Map<string, Map<string, number>>();
    const add = (m: Map<string, Map<string, number>>, key: string, terms: ReadonlyMap<string, number>): void => {
      const cur = m.get(key) ?? new Map<string, number>();
      for (const [t, c] of terms) if (!t.startsWith('#') && !t.includes('_')) cur.set(t, (cur.get(t) ?? 0) + c);
      m.set(key, cur);
    };
    for (const [i, r] of reqs.entries()) if (r.module !== '') add(mods, r.module, (rt[i] as { terms: Map<string, number> }).terms);
    for (const [i, t] of tickets.entries()) if (t.epic !== '') add(epics, t.epic, (tt[i] as { terms: Map<string, number> }).terms);
    return nearest(mods, epics, PRIOR_EPICS, PRIOR_MIN);
  })();
  const df = new Map<string, number>();
  for (const d of [...rt, ...tt]) for (const t of d.terms.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const n = rt.length + tt.length;
  const weigh = (terms: Map<string, number>): { w: Map<string, number>; norm: number } => {
    const w = new Map<string, number>();
    let sq = 0;
    for (const t of [...terms.keys()].sort()) {
      const v = (1 + Math.log(terms.get(t) as number)) * Math.log(1 + n / (df.get(t) as number)) * (t.startsWith('#') ? GRAM : t.includes('_') ? BIGRAM : 1);
      w.set(t, v); sq += v * v;
    }
    return { w, norm: Math.sqrt(sq) };
  };
  const rw = rt.map((d) => weigh(d.terms)), tw = tt.map((d) => weigh(d.terms));
  const postings = new Map<string, [number, number][]>();
  for (const [i, d] of tw.entries()) for (const [t, v] of d.w) { const p = postings.get(t); if (p) p.push([i, v]); else postings.set(t, [[i, v]]); }

  type Cand = { req: number; ticket: number; score: number; signals: string[] };
  const per: Cand[][] = reqs.map((r, ri) => {
    const dots = new Map<number, number>(), me = rw[ri] as { w: Map<string, number>; norm: number };
    if (me.norm === 0) return [];
    for (const [t, v] of me.w) for (const [ti, tv] of postings.get(t) ?? []) dots.set(ti, (dots.get(ti) ?? 0) + v * tv);
    const found: Cand[] = [];
    for (const [ti, dot] of dots) {
      const tk = tickets[ti] as PropTicket, other = tw[ti] as { norm: number };
      if (other.norm === 0 || input.excluded.has(`${r.id}\u0000${tk.key}`)) continue;
      let score = dot / (me.norm * other.norm);
      const inPrior = tk.epic !== '' && (prior.get(r.module)?.has(tk.epic) ?? false);
      if (score < (inPrior ? cfg.minScore * PRIOR_FLOOR : cfg.minScore)) continue;
      const signals = ['lexical'];
      if (inPrior) { score += BOOST; signals.push('prior'); }
      if ([...(rt[ri] as { groups: Set<string> }).groups].some((g) => (tt[ti] as { groups: Set<string> }).groups.has(g))) signals.push('synonym');
      const code = input.codeModules.get(r.module);
      if (cfg.moduleMatch && code !== undefined && code !== '' && code === tk.codeModule) { score += BOOST; signals.push('module'); }
      if (tk.epic !== '' && input.neighborEpics.get(r.module)?.has(tk.epic)) { score += BOOST; signals.push('epic'); }
      found.push({ req: ri, ticket: ti, score, signals }); // a boost may take the score past 1: it ranks, it is not a probability
    }
    return found.sort((a, b) => b.score - a.score || ((tickets[a.ticket] as PropTicket).key < (tickets[b.ticket] as PropTicket).key ? -1 : 1)).slice(0, cfg.topK);
  });
  // how many requirements each ticket is proposed to: a broad ticket matches many things and proves little about any
  const spread = new Map<number, number>();
  for (const c of per) for (const x of c) spread.set(x.ticket, (spread.get(x.ticket) ?? 0) + 1);
  const rows: Proposal[] = [];
  for (const [ri, cands] of per.entries()) {
    const r = reqs[ri] as PropReq, top = cands[0], second = cands[1];
    const tie = top !== undefined && second !== undefined && Math.abs(top.score - second.score) < 1e-9;
    const margin = top === undefined || second === undefined || top.score >= MARGIN * second.score;
    for (const [rank, c] of cands.entries()) {
      const tk = tickets[c.ticket] as PropTicket, structural = c.signals.includes('module') || c.signals.includes('epic');
      let band = c.score >= cfg.high ? 2 : c.score >= cfg.medium ? 1 : 0;
      if (band === 2 && !structural && !(margin && rank === 0)) band = 1;
      if ((spread.get(c.ticket) as number) > BROAD) band = Math.max(0, band - 1);
      const lang = tLang[c.ticket];
      if (lang !== null && lang !== undefined && lang !== r.lang && !c.signals.includes('synonym')) band = 0;
      const ambiguous = tie && Math.abs((top as Cand).score - c.score) < 1e-9;
      if (ambiguous) band = 0;
      rows.push({ req: r.id, ticket: tk.key, rank: rank + 1, score: Math.round(c.score * 10000) / 10000, signals: c.signals, conf: BAND[band] as Proposal['conf'], ...(ambiguous ? { ambiguous: true as const } : {}), fp_req: r.fp, fp_ticket: sha(tk.text, 16) });
    }
  }
  return withCited(rows, input).sort((a, b) => (a.req < b.req ? -1 : a.req > b.req ? 1 : a.rank - b.rank));
}

/** The place a citation names, as the candidate shows it: `L1269` or `L1269-1270`. */
const placeOf = (h: { from: number; to: number }): string => `L${h.from}${h.to > h.from ? `-${h.to}` : ''}`;
/** Cited candidates first (an exact citation before a range one, a narrow range before a wide one), each with its lexical score when the words found it too; the lexical rows after them, renumbered. */
function withCited(rows: Proposal[], input: PropInput): Proposal[] {
  const hits = input.cited ?? [];
  if (hits.length === 0) return rows;
  const reqs = new Map(input.reqs.map((r) => [r.id, r] as const)), tickets = new Map(input.tickets.map((t) => [t.key, t] as const)), byReq = new Map<string, CiteHit[]>();
  for (const h of hits) if (reqs.has(h.req) && tickets.has(h.target) && !input.excluded.has(`${h.req}\u0000${h.target}`)) byReq.set(h.req, [...(byReq.get(h.req) ?? []), h]);
  if (byReq.size === 0) return rows;
  const out = rows.filter((r) => !byReq.has(r.req));
  for (const [id, list] of byReq) {
    const lexical = rows.filter((r) => r.req === id), by = new Map(lexical.map((r) => [r.ticket, r] as const));
    const cited = list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'exact' ? -1 : 1) || a.to - a.from - (b.to - b.from) || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
    const keys = new Set<string>();
    let rank = 0;
    for (const h of cited) {
      if (keys.has(h.target)) continue;
      keys.add(h.target);
      const lex = by.get(h.target), tk = tickets.get(h.target) as PropTicket;
      out.push({ req: id, ticket: h.target, rank: ++rank, score: lex?.score ?? 0, signals: [`cites ${placeOf(h)}`, h.kind, ...(lex !== undefined ? ['lexical'] : [])], conf: 'cited', cite: { from: h.from, to: h.to, kind: h.kind }, fp_req: (reqs.get(id) as PropReq).fp, fp_ticket: lex?.fp_ticket ?? sha(tk.text, 16) });
    }
    for (const r of lexical) if (!keys.has(r.ticket)) out.push({ ...r, rank: ++rank });
  }
  return out;
}
