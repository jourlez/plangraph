// Which operations a client's code calls: its string literals against the operation paths, with parameters folded to `{}` and letter case ignored. A heuristic, not a
// parser. Pure. The index is a map, so the cost grows with the literals of a file and not with the number of operations.
import { normalizePath, specificEnough } from './parse.ts';

export interface RouteTarget { path: string; /** the leading part of the path that clients leave out, such as `/api` */ strip?: string | undefined }

const LITERAL = /(["'`])((?:\\.|(?!\1)[^\n\\]){2,300}?)\1/g;
/** A quoted path with no white space in it (an interpolation may hold any): an apostrophe in the text of a page cannot swallow the quote that opens one. */
const PATH_LITERAL = /(["'`])((?:\$\{[^{}\n]{0,120}\}|[^"'`\s\\<>$\/]|\$(?!\{)){0,300}\/(?:\$\{[^{}\n]{0,120}\}|[^"'`\s\\<>$]|\$(?!\{)){0,300})\1/g;
const MAX_LITERALS = 2000;
/** A path is matched when two of its segments are fixed words: fewer matches page addresses and other unrelated strings. */
const fixedEnough = (norm: string): boolean => norm.split('/').filter((s) => s !== '' && s !== '{}').length >= 2;

/** The literals of `source` that hold a path, each folded, lower case and starting with `/`. A literal that ends with `/` or with an interpolation that is no segment of its own (a query string) is read both ways. */
function literalsOf(source: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string): void => {
    if (!raw.includes('/') || out.size >= MAX_LITERALS) return;
    const n = normalizePath(raw).toLowerCase(), l = n.startsWith('/') ? n : `/${n}`;
    out.add(l);
    if (l.length > 2 && l.endsWith('{}') && !l.endsWith('/{}')) out.add(l.slice(0, -2));
    if (/[^/]\/(?:[?#].*)?$/.test(raw)) out.add(`${l}/{}`);
  };
  for (const re of [LITERAL, PATH_LITERAL]) for (const m of source.matchAll(re)) add(m[2] as string);
  return out;
}

/** The index of `targets` once, then the targets one source text calls (ascending). A literal that ends with a whole path wins; only a literal that matches none is read as one that leaves the prefix out, and then from its start. */
export function routeMatcher(targets: readonly RouteTarget[]): (source: string) => number[] {
  const whole = new Map<string, number[]>(), short = new Map<string, number[]>();
  const add = (m: Map<string, number[]>, k: string, i: number): void => { const l = m.get(k); if (l) l.push(i); else m.set(k, [i]); };
  targets.forEach((t, i) => {
    const n = normalizePath(t.path).toLowerCase(), strip = t.strip?.toLowerCase();
    if (specificEnough(t.path) && fixedEnough(n)) add(whole, n, i);
    if (strip !== undefined && n.startsWith(`${strip}/`)) { const rest = n.slice(strip.length); if (fixedEnough(rest)) add(short, rest, i); }
  });
  return (source) => {
    const hit = new Set<number>();
    for (const l of literalsOf(source)) {
      let found = false;
      for (let at = 0; at >= 0; at = l.indexOf('/', at + 1)) { const t = whole.get(l.slice(at)); if (t) { found = true; for (const i of t) hit.add(i); } }
      if (found) continue;
      const bare = l.startsWith('/{}/') ? l.slice(3) : l; // `${base}/orders/list`
      for (const i of short.get(bare) ?? []) hit.add(i);
    }
    return [...hit].sort((a, b) => a - b);
  };
}
