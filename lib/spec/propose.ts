// Candidate links between requirements and tickets: TF-IDF cosine over folded, stemmed words and word pairs, plus structural signals. A generator of
// candidates only: nothing here is a decision, and nothing is written. Deterministic (sorted terms, rounded scores, explicit tie-breaks). No model, no network.
// Rules that keep the output honest: a lexical score alone is never `high` unless the best candidate beats the next by a clear margin (a tie or near tie
// is `ambiguous`, with no top pick); a ticket proposed to many requirements loses a band; a ticket in another language than the document is capped at `low`
// unless a configured synonym joins the two texts.
import type { LinkConfig } from './config.ts';
import type { Lexicon } from './lexicon.ts';
import { guessLang } from './lexicon.ts';
import type { Proposal } from './store.ts';
import { sha, words } from './text.ts';

export interface PropReq { id: string; text: string; lead?: string; module: string; moduleTitle: string; fp: string; lang: string }
export interface PropTicket { key: string; text: string; epic: string; codeModule: string }
export interface PropInput {
  reqs: readonly PropReq[]; tickets: readonly PropTicket[]; lexicons: ReadonlyMap<string, Lexicon>; cfg: Pick<LinkConfig, 'topK' | 'minScore' | 'high' | 'medium' | 'synonyms' | 'moduleMatch'>;
  /** `req id`, NUL, `ticket key`: pairs not to propose (rejected, or already linked) */
  excluded: ReadonlySet<string>;
  /** spec module id -> code module id (owner-set) */
  codeModules: ReadonlyMap<string, string>;
  /** spec module id -> epics of the tickets already confirmed for requirements of that module */
  neighborEpics: ReadonlyMap<string, ReadonlySet<string>>;
}
const BIGRAM = 0.6, BOOST = 0.1, MARGIN = 1.5, BROAD = 5, MIN_STEM = 4;
const BAND = ['low', 'medium', 'high'] as const;

/** Terms of a text: folded words, synonym groups replaced by one group term, stop words dropped, suffixes stripped, then the word pairs. */
export function tokenize(text: string, lex: Lexicon | null, syn: ReadonlyMap<string, string>): { terms: Map<string, number>; groups: Set<string> } {
  const out: string[] = [], groups = new Set<string>();
  for (const w of words(text)) {
    const g = syn.get(w);
    if (g !== undefined) { out.push(g); groups.add(g); continue; }
    if (lex !== null && lex.stop.has(w)) continue;
    if (w.length < 2 && !/\d/.test(w)) continue;
    let t = w;
    if (lex !== null) for (const s of lex.suffixes) if (t.length - s.length >= MIN_STEM && t.endsWith(s)) { t = t.slice(0, -s.length); break; }
    out.push(t);
  }
  const terms = new Map<string, number>();
  for (const t of out) terms.set(t, (terms.get(t) ?? 0) + 1);
  for (let i = 0; i + 1 < out.length; i++) { const b = `${out[i]}_${out[i + 1]}`; terms.set(b, (terms.get(b) ?? 0) + 1); }
  return { terms, groups };
}
const synonymMap = (groups: readonly (readonly string[])[]): Map<string, string> => {
  const m = new Map<string, string>();
  for (const [i, g] of groups.entries()) for (const term of g) for (const w of words(term)) if (!m.has(w)) m.set(w, `~g${i}`);
  return m;
};

export function propose(input: PropInput): Proposal[] {
  const { reqs, tickets, cfg } = input, syn = synonymMap(cfg.synonyms), all = [...input.lexicons.values()];
  const fallback = all[0] ?? null;
  const rt = reqs.map((r) => tokenize(`${r.text} ${r.lead ?? ''} ${r.moduleTitle}`, input.lexicons.get(r.lang) ?? null, syn));
  const tLang = tickets.map((t) => guessLang(t.text, all)), tt = tickets.map((t, i) => tokenize(t.text, (tLang[i] === null ? null : input.lexicons.get(tLang[i] as string)) ?? input.lexicons.get(reqs[0]?.lang ?? '') ?? fallback, syn));
  const df = new Map<string, number>();
  for (const d of [...rt, ...tt]) for (const t of d.terms.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const n = rt.length + tt.length;
  const weigh = (terms: Map<string, number>): { w: Map<string, number>; norm: number } => {
    const w = new Map<string, number>();
    let sq = 0;
    for (const t of [...terms.keys()].sort()) {
      const v = (1 + Math.log(terms.get(t) as number)) * Math.log(1 + n / (df.get(t) as number)) * (t.includes('_') ? BIGRAM : 1);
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
      if (score < cfg.minScore) continue;
      const signals = ['lexical'];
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
  return rows.sort((a, b) => (a.req < b.req ? -1 : a.req > b.req ? 1 : a.rank - b.rank));
}
