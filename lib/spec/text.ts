// Text helpers of the spec reader: cleaning, folding, hashing, sentence splitting. Pure, no I/O, no language knowledge (the lexicon holds that).
import { createHash } from 'node:crypto';

// C0 and C1 controls (but tab and line feed), bidi and zero-width marks, line and paragraph separators, the byte order mark
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** The document as the reader sees it: NFC (so a decomposed accent equals a composed one), `\r\n` and lone `\r` as line breaks, no control or bidi character. */
export const cleanDoc = (text: string): string => text.normalize('NFC').replace(/\r\n?/g, '\n').replace(CTRL, '');
/** Lower case with accents removed (`Deberá` is `debera`): what every lexicon entry and every comparison uses. */
export const fold = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** The words of a text, folded: runs of letters and digits. */
export const words = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Folded words joined by one space: the identity of a statement (re-wrapping, punctuation, bullets and case do not change it). */
export const norm = (s: string): string => words(s).join(' ');
export const sha = (s: string, n: number): string => createHash('sha256').update(s).digest('hex').slice(0, n);
/** A short ASCII slug (at most 40 characters). */
export const slug = (s: string): string => fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'x';
export const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A text on one line, whitespace folded. */
export const oneSpace = (s: string): string => s.replace(/\s+/g, ' ').trim();

const CLOSERS = new Set(['"', "'", ')', ']', '»', '”', '’']);
const OPENERS = /[\p{Lu}\p{N}"“(\[«•●○▪◦*-]/u; // what may start a sentence in any language; a language adds its own marks (the lexicon's `sentence_openers`)
const TERMINATORS = new Set(['.', '?', '!', ';', '…']);
/** Splits a text into sentences at `. ? ! ;` followed by white space and, for a full stop, a capital, digit or opening mark. A full stop after an
 * abbreviation (`abbr`, folded, without the stop), after a single letter, or after a list number at the start of a sentence does not split.
 * One pass, linear. Each sentence carries the offset where it starts in `text`. */
export function splitSentences(text: string, abbr: ReadonlySet<string>, openers = ''): { text: string; start: number }[] {
  const out: { text: string; start: number }[] = [];
  let start = 0;
  const push = (end: number): void => {
    const raw = text.slice(start, end), t = raw.trim();
    if (t) out.push({ text: t, start: start + (raw.length - raw.trimStart().length) });
  };
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i] as string;
    if (!TERMINATORS.has(c)) continue;
    let j = i + 1;
    while (j < n && CLOSERS.has(text[j] as string)) j++;
    if (j >= n || !/\s/.test(text[j] as string)) continue; // inside a token (`3.1`, `a.b`) or the end of the text
    let k = j;
    while (k < n && /\s/.test(text[k] as string)) k++;
    if (k >= n) continue;
    if (c === '.') {
      let p = i;
      while (p > 0 && /[\p{L}\p{N}.]/u.test(text[p - 1] as string)) p--;
      const prev = fold(text.slice(p, i));
      if (abbr.has(prev) || /^\p{L}$/u.test(prev) || (/^\d+$/.test(prev) && text.slice(start, p).trim() === '')) continue;
      if (!OPENERS.test(text[k] as string) && !openers.includes(text[k] as string)) continue;
    }
    push(j);
    start = k;
    i = k - 1;
  }
  push(n);
  return out;
}

/** A text as a quote is compared: NFC and white space collapsed to single spaces, nothing else (case, accents and punctuation count). */
export const quoteForm = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();
/** True when `quote` is a non-empty, exact excerpt of `text` once both are in quote form. */
export const quotes = (text: string, quote: string): boolean => { const q = quoteForm(quote); return q !== '' && quoteForm(text).includes(q); };
